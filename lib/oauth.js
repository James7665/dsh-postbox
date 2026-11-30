// lib/oauth.js — OAuth2 设备码流 + 刷新 + token 存取。
//
// 协议参考(与本仓库 Python 版 outlook_agent/oauth.py 等价):
//   authority: https://login.microsoftonline.com/consumers/oauth2/v2.0
//   POST /devicecode {client_id, scope} → {device_code, user_code,
//       verification_uri, verification_uri_complete, expires_in, interval}
//   POST /token {client_id, grant_type: urn:ietf:params:oauth:grant-type:device_code,
//       device_code} → 轮询至 token / authorization_pending / slow_down /
//       expired_token / authorization_declined
//   refresh: POST /token {client_id, grant_type: refresh_token, refresh_token, scope}
//       — Microsoft 可能在响应里省略 refresh_token,此时保留旧值。
//
// token 文件: <tokenDir>/<tokenSlug(email)>.json,原子写(.tmp + rename),
// 字段: {email, client_id, access_token, refresh_token, expires_at(epoch), scope}。
// 与 Python 版共享同一目录时文件名/字段一致,可直接复用。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { tokenSlug } from "./config.js";

/** 测试注入点:默认走全局 fetch。只给离线测试用,生产路径不调用。 */
let fetchImpl = (...args) => globalThis.fetch(...args);
export function setFetchForTest(fn) {
  fetchImpl = typeof fn === "function" ? fn : (...args) => globalThis.fetch(...args);
}

async function postForm(url, form) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data };
}

/** 开始设备码流。返回 { userCode, verificationUri, expires, interval, state }。
 *  state 由调用方(工具层)持久化到 pendingDir,供 complete 阶段使用。 */
export async function deviceCodeStart(account) {
  const form = { client_id: account.clientId, scope: account.scopes.join(" ") };
  const { status, data } = await postForm(account.authority + "/devicecode", form);
  if (status !== 200) throw new Error(`devicecode ${status}: ${JSON.stringify(data)}`);
  return {
    userCode: data.user_code,
    verificationUri: data.verification_uri_complete ?? data.verification_uri,
    expires: data.expires_in,
    interval: data.interval,
    state: { deviceCode: data.device_code, account: account.email },
  };
}

/** 轮询一次 /token(device_code)。成功时返回 token 载荷;未授权返回 pending 状态。
 *  参数: { email, clientId, authority, scopes, deviceCode }(state 由工具层持久化)。 */
export async function deviceCodePoll(st) {
  const form = {
    client_id: st.clientId,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: st.deviceCode,
    scope: st.scopes.join(" "),
  };
  const { status, data } = await postForm(st.authority + "/token", form);
  if (data.access_token) {
    return {
      ok: true,
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_in: data.expires_in,
      scope: data.scope,
    };
  }
  if (status === 200) return { ok: false, reason: "pending" }; // 罕见但合法
  switch (data.error) {
    case "authorization_pending": return { ok: false, reason: "pending" };
    case "slow_down": return { ok: false, reason: "slow_down" };
    case "expired_token": return { ok: false, reason: "expired" };
    case "authorization_declined": return { ok: false, reason: "declined" };
    default: return { ok: false, reason: data.error ?? `http ${status}`, detail: data };
  }
}

/** 用 refresh_token 换新 access_token。响应缺 refresh_token 时保留旧值。 */
export async function refreshAccessToken(account, refreshToken) {
  const form = {
    client_id: account.clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: account.scopes.join(" "),
  };
  const { status, data } = await postForm(account.authority + "/token", form);
  if (!data.access_token) {
    throw new Error(`refresh 失败 ${status}: ${JSON.stringify(data)}`);
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? refreshToken,
    expires_in: data.expires_in,
    scope: data.scope ?? account.scopes.join(" "),
  };
}

// ---- token 文件读写 ------------------------------------------------------

export function tokenPath(top, account) {
  return path.join(top.tokenDir, tokenSlug(account.email));
}

export function readToken(top, account) {
  const p = tokenPath(top, account);
  if (!fs.existsSync(p)) return null;
  try {
    const t = JSON.parse(fs.readFileSync(p, "utf8"));
    hardenFileMode(p); // 老库里可能是 0644,读到就顺手收紧
    // 老装的 token 目录可能还是继承 ACL(实测 icacls 里一片 `(I)`),读到就顺手收紧一次
    hardenWindowsAcl(path.dirname(p));
    return t;
  } catch { return null; }
}

// 权限收紧(2026-11-29 B2):token 含 refresh_token,等同邮箱密码。
// POSIX 用 0600/0700;Windows 的 chmod 基本无效,额外用 icacls 断继承 + 只授本人,
// 每目录只做一次;失败只 warn(不阻断发信/收信)。
const aclDone = new Set();
const modeDone = new Set();

// icacls 的实际执行函数(测试可注入,便于验证「收紧失败要回滚」这条安全网)
let aclRunner = (args) => execFileSync("icacls", args, { stdio: "ignore", windowsHide: true, timeout: 5000 });
export function setAclRunnerForTest(fn) {
  aclRunner = typeof fn === "function"
    ? fn
    : (args) => execFileSync("icacls", args, { stdio: "ignore", windowsHide: true, timeout: 5000 });
}

function hardenDirMode(dir) {
  if (process.platform === "win32") return;
  if (modeDone.has(dir)) return;
  try { fs.chmodSync(dir, 0o700); modeDone.add(dir); } catch { /* best effort */ }
}

function hardenFileMode(p) {
  if (process.platform === "win32") return;
  if (modeDone.has(p)) return;
  try { fs.chmodSync(p, 0o600); modeDone.add(p); } catch { /* best effort */ }
}

export function hardenWindowsAcl(dir) {
  if (process.platform !== "win32") return;
  // 逃生阀:测试用 MAILBOX_SKIP_ACL=1;真机可用 MAILBOX_TOKEN_ACL=inherit 关掉收紧。
  if (process.env.MAILBOX_SKIP_ACL === "1") return;
  if (process.env.MAILBOX_TOKEN_ACL === "inherit") return;
  if (aclDone.has(dir)) return;
  aclDone.add(dir); // 无论成败只尝试一次:失败时不刷日志,也不每次写 token 都重跑
  const user = process.env.USERNAME;
  if (!user) return;
  const who = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  const run = (args) => aclRunner(args);

  // 默认只**补一条本人显式授权**(幂等),不动继承链。
  // 2026-11-29 真机事故:`/inheritance:r` 会把**组** ACE 一起摘掉,而宿主进程恰恰是靠
  // Dev\CodexSandboxUsers 这类组拿到权限的 —— 收紧之后自己反而读不到 token,
  // 表现成「账户未授权」、账号被停泊 auth-error。断继承收益有限(目录本来就在用户
  // profile 下),风险却是整插件不可用,所以改成显式 opt-in。
  const strict = String(process.env.MAILBOX_TOKEN_ACL ?? "").toLowerCase() === "strict";
  try {
    run([dir, "/grant", `${who}:(OI)(CI)F`]);
    if (!strict) return;
    run([dir, "/inheritance:r"]);
    verifyDirReadable(dir); // strict 下必须立刻验证:读不到就说明摘掉了自己的权限
  } catch (e) {
    try { run([dir, "/inheritance:e"]); } catch { /* 回滚也失败就只能靠环境变量关掉 */ }
    console.warn(`[mailbox] token 目录 ACL 收紧已回滚(收紧后读不到,保持可用):${e?.code ?? e?.message ?? e}`);
  }
}

/** 收紧之后必须还能读 —— 读不到说明把宿主自己的权限也摘掉了。 */
function verifyDirReadable(dir) {
  fs.readdirSync(dir);
  const one = fs.readdirSync(dir).find((f) => f.endsWith(".json"));
  if (one) fs.readFileSync(path.join(dir, one), "utf8");
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenDirMode(dir);
  hardenWindowsAcl(dir);
}

export function writeToken(top, account, token) {
  const p = tokenPath(top, account);
  ensurePrivateDir(top.tokenDir);
  const payload = JSON.stringify({
    email: account.email,
    client_id: account.clientId,
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + (token.expires_in ?? 3599),
    scope: token.scope ?? account.scopes.join(" "),
  }, null, 2);
  // 2026-11-29 B1:临时名必须唯一。原来的固定 `<file>.tmp` 在并发刷新时
  // 会互相覆盖/抢先 rename,另一个 rename 拿不到源文件直接 ENOENT。
  const tmp = `${p}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    hardenFileMode(tmp);
    fs.renameSync(tmp, p); // 原子替换(同盘)
    hardenFileMode(p);
    // 写后回读:磁盘上读不回自己刚写的 access_token 就说明被截断/被抢写
    const back = JSON.parse(fs.readFileSync(p, "utf8"));
    if (back?.access_token !== token.access_token) throw new Error("token 写入校验失败(回读不一致)");
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 已被 rename 或本就不存在 */ }
    throw e;
  }
  return p;
}

export function deleteToken(top, account) {
  const p = tokenPath(top, account);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  return p;
}

/** 取一个可用 access_token:本地未过期直接给;过期/将过期(120s 余量)则刷新。
 *  刷新成功后用绝对 expires_at 写回(token record 的 expires_in 字段不可靠,
 *  避免二次写文件时把余量当全量再累加)。
 *
 *  2026-11-29 B1:同一账户的并发刷新必须合并成一个在途请求 —— 否则 watcher
 *  的多个文件夹 + 工具调用会同时拿着同一个 refresh_token 去换,既浪费配额,
 *  又因为 refresh_token 轮换(RFC 6749 §6 / Microsoft)而互相作废,表现为
 *  随机的 「A0002 NO: User is authenticated but not connected.」。 */
const inflight = new Map();

export function resetInflightForTest() {
  inflight.clear();
}

export async function getAccessToken(top, account) {
  const key = String(account?.email ?? account?.alias ?? "default");
  const running = inflight.get(key);
  if (running) return running;
  const task = (async () => {
    let t = readToken(top, account);
    if (!t?.access_token) throw new Error(`账户 ${account.alias} 未授权;先调用 mailbox_auth action=device`);
    const now = Math.floor(Date.now() / 1000);
    if (t.expires_at < now + 120) {
      const fresh = await refreshAccessToken(account, t.refresh_token);
      t = { ...t, ...fresh, expires_at: now + (fresh.expires_in ?? 3599) };
      writeToken(top, account, t);
    }
    return t.access_token;
  })().finally(() => { if (inflight.get(key) === task) inflight.delete(key); });
  inflight.set(key, task);
  return task;
}

/** 状态一览:每个账户的 token 新鲜度。 */
export function tokenStatus(top) {
  const now = Math.floor(Date.now() / 1000);
  return top.accounts.map((a) => {
    const t = readToken(top, a);
    if (!t?.access_token) return { alias: a.alias, email: a.email, authorized: false };
    const remain = Math.round(t.expires_at - now);
    return {
      alias: a.alias,
      email: a.email,
      authorized: true,
      expired: remain <= 0,
      remainSeconds: Math.max(0, remain),
      hasRefresh: !!t.refresh_token,
    };
  });
}
