// OAuth 回归(B1/B2):刷新单飞 / 原子写与回读 / token 文件权限。
// 全部离线:fetch 用注入桩,不打真实 Microsoft 端点。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.MAILBOX_SKIP_ACL = "1"; // 离线测试不动真实 ACL(Windows 下 icacls 会被沙箱拒)

const { setFetchForTest, getAccessToken, writeToken, readToken, tokenPath, resetInflightForTest, hardenWindowsAcl, setAclRunnerForTest } =
  await import("../lib/oauth.js");

export const title = "OAuth(单飞/原子写/权限)";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function tempDir() {
  try {
    return fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-oauth-"));
  } catch {
    const p = path.join(HERE, ".tmp-oauth");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, "o-"));
  }
}

const cleanup = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ } };

const ACC = {
  email: "oauth@outlook.com",
  alias: "oauth",
  clientId: "cid",
  scopes: ["offline_access", "Mail.ReadWrite"],
  authority: "https://login.microsoftonline.com/consumers/oauth2/v2.0",
};

/** 假 token 端点:记录调用次数,可延迟、可失败。 */
function stubFetch({ delayMs = 0, status = 200 } = {}) {
  const calls = [];
  setFetchForTest(async (url, init) => {
    const n = calls.push({ url, body: String(init?.body ?? "") });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (status !== 200) {
      return { ok: false, status, text: async () => JSON.stringify({ error: "invalid_grant" }) };
    }
    return {
      ok: true,
      status,
      text: async () => JSON.stringify({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 }),
    };
  });
  return calls;
}

export async function run(h) {
  const dir = tempDir();
  const top = { tokenDir: dir };
  try {
    // ================================================================ 单飞
    {
      resetInflightForTest();
      const calls = stubFetch({ delayMs: 40 });
      writeToken(top, ACC, { access_token: "old", refresh_token: "rt0", expires_in: 0 }); // 立即过期
      h.check("已构造过期 token", readToken(top, ACC).expires_at <= Math.floor(Date.now() / 1000) + 120);

      const results = await Promise.all(Array.from({ length: 20 }, () => getAccessToken(top, ACC)));
      h.eq("并发 20 次只发 1 个 /token 请求", calls.length, 1);
      h.eq("20 个调用者共享同一个新 token", new Set(results).size, 1);
      h.eq("拿到的就是刷新回来的 token", results[0], "at-1");
      h.has("刷新请求带 refresh_token 授权类型", calls[0].body, "grant_type=refresh_token");

      const saved = readToken(top, ACC);
      h.eq("刷新结果已落盘(access_token)", saved.access_token, "at-1");
      h.eq("刷新结果已落盘(refresh_token 轮换)", saved.refresh_token, "rt-1");
      h.check("无 .tmp 残留", fs.readdirSync(dir).every((f) => !f.endsWith(".tmp")), JSON.stringify(fs.readdirSync(dir)));
    }

    // ================================================================ 失败不缓存
    {
      resetInflightForTest();
      writeToken(top, ACC, { access_token: "stale", refresh_token: "rt0", expires_in: 0 });
      const calls = stubFetch({ status: 400 });
      const err = await getAccessToken(top, ACC).then(() => null, (e) => e);
      h.check("刷新失败 → 抛错", Boolean(err), String(err?.message));
      h.has("错误里带端点状态", String(err?.message ?? ""), "400");
      h.eq("失败确实打了一次端点", calls.length, 1);

      const calls2 = stubFetch();
      const at = await getAccessToken(top, ACC);
      h.eq("失败后 inflight 已清空,可重试成功", at, "at-1");
      h.eq("重试只再打一次", calls2.length, 1);
    }

    // ================================================================ 不同账号不互相串
    {
      resetInflightForTest();
      const calls = stubFetch({ delayMs: 30 });
      const other = { ...ACC, email: "second@outlook.com", alias: "second" };
      writeToken(top, ACC, { access_token: "x", refresh_token: "r1", expires_in: 0 });
      writeToken(top, other, { access_token: "y", refresh_token: "r2", expires_in: 0 });
      const [a, b] = await Promise.all([getAccessToken(top, ACC), getAccessToken(top, other)]);
      h.eq("两个账号各自刷新一次(单飞按账号隔离)", calls.length, 2);
      h.check("两账号 token 不同", a !== b, `${a} / ${b}`);
      h.eq("第二个账号 token 落盘", readToken(top, other).access_token, b);
    }

    // ================================================================ 未登录
    {
      resetInflightForTest();
      setFetchForTest(null);
      const newcomer = { ...ACC, email: "nobody@outlook.com", alias: "nobody" };
      const err = await getAccessToken(top, newcomer).then(() => null, (e) => e);
      h.has("无 token 文件 → 提示先登录", String(err?.message ?? ""), "未授权");
      h.has("提示给出 mailbox_auth", String(err?.message ?? ""), "mailbox_auth");
    }

    // ================================================================ 原子写:唯一临时名 + 回读一致
    {
      const d2 = tempDir();
      const t2 = { tokenDir: d2 };
      try {
        const big = "a".repeat(2000);
        let consistent = true;
        for (let i = 0; i < 40; i += 1) {
          writeToken(t2, ACC, { access_token: `t${i}-${big}`, refresh_token: "r", expires_in: 3600 });
          const back = readToken(t2, ACC);
          if (!back || back.access_token !== `t${i}-${big}`) { consistent = false; break; }
        }
        h.check("连续 40 次整体重写始终可读(无半截 JSON)", consistent);
        h.eq("唯一临时名用完即清", fs.readdirSync(d2).length, 1);
        h.has("token 文件按 account 命名", fs.readdirSync(d2)[0], path.basename(tokenPath(t2, ACC)));
      } finally { cleanup(d2); }
    }

    // ================================================================ 权限(POSIX 断言;Windows 只断言走了收紧路径)
    {
      const d3 = tempDir();
      const t3 = { tokenDir: d3 };
      try {
        writeToken(t3, ACC, { access_token: "perm", refresh_token: "r", expires_in: 3600 });
        if (process.platform === "win32") {
          h.check("Windows: token 文件存在(ACL 由 icacls 尽力收紧)", fs.existsSync(tokenPath(t3, ACC)));
        } else {
          h.eq("token 文件 0600", fs.statSync(tokenPath(t3, ACC)).mode & 0o777, 0o600);
          h.eq("token 目录 0700", fs.statSync(d3).mode & 0o777, 0o700);
        }
      } finally { cleanup(d3); }
    }
    // ================================================================ ACL 收紧必须可回滚
    // 真机事故(2026-11-29):`/inheritance:r` 会连**组** ACE 一起摘掉,宿主进程靠
    // Dev\CodexSandboxUsers 这类组取权 → 收紧后自己读不到 token,表现成「账户未授权」。
    // 因此默认只补本人授权(幂等);断继承必须显式 MAILBOX_TOKEN_ACL=strict,且验证后可回滚。
    {
      const d4 = path.join(dir, "acl-default");
      fs.mkdirSync(d4, { recursive: true });
      fs.writeFileSync(path.join(d4, "tok.json"), "{}", "utf8");
      const calls = [];
      setAclRunnerForTest((args) => { calls.push(args.join(" ")); });
      delete process.env.MAILBOX_TOKEN_ACL;
      process.env.MAILBOX_SKIP_ACL = "";
      hardenWindowsAcl(d4);
      if (process.platform === "win32") {
        h.check("ACL 默认只给本人授权", calls.some((c) => /\/grant/.test(c)), calls.join(" | "));
        h.eq("ACL 默认不断继承(避免把组权限摘掉)", calls.some((c) => /\/inheritance:r/.test(c)), false);
      }

      // strict:显式要求断继承 → 收紧后必须验证可读
      const d5 = path.join(dir, "acl-strict");
      fs.mkdirSync(d5, { recursive: true });
      fs.writeFileSync(path.join(d5, "tok.json"), "{}", "utf8");
      const calls2 = [];
      setAclRunnerForTest((args) => { calls2.push(args.join(" ")); });
      process.env.MAILBOX_TOKEN_ACL = "strict";
      hardenWindowsAcl(d5);
      if (process.platform === "win32") {
        h.check("strict:先授权", calls2.some((c) => /\/grant/.test(c)), calls2.join(" | "));
        h.check("strict:再断继承", calls2.some((c) => /\/inheritance:r/.test(c)), calls2.join(" | "));
        h.eq("strict:验证通过就不回滚", calls2.some((c) => /\/inheritance:e/.test(c)), false);
      }

      // strict + 验证失败(目录不存在)→ 必须回滚继承
      const ghost = path.join(dir, "acl-ghost");
      const calls3 = [];
      setAclRunnerForTest((args) => { calls3.push(args.join(" ")); });
      process.env.MAILBOX_TOKEN_ACL = "strict";
      hardenWindowsAcl(ghost);
      if (process.platform === "win32") {
        h.check("strict:收紧后读不到就回滚继承", calls3.some((c) => /\/inheritance:e/.test(c)), calls3.join(" | "));
      }
      delete process.env.MAILBOX_TOKEN_ACL;

      // 逃生阀:显式 inherit 时一行命令都不发
      const d6 = path.join(dir, "acl-off");
      fs.mkdirSync(d6, { recursive: true });
      const calls4 = [];
      setAclRunnerForTest((args) => { calls4.push(args.join(" ")); });
      process.env.MAILBOX_TOKEN_ACL = "inherit";
      hardenWindowsAcl(d6);
      h.eq("MAILBOX_TOKEN_ACL=inherit 时不动 ACL", calls4.length, 0);
      delete process.env.MAILBOX_TOKEN_ACL;
      process.env.MAILBOX_SKIP_ACL = "1";
      setAclRunnerForTest(null);
    }
  } finally {
    setFetchForTest(null);
    resetInflightForTest();
    cleanup(dir);
  }
}
