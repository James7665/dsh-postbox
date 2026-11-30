// 自更新回归(M4 · 契约照搬 @xmanrui/dsh-im 的更新器)。
//
// 这里全离线:用假 fetch / 假 spawn / 临时 profile 目录,不联网、不真的装任何东西。
// 重点盯三件事:
//   1. **semver 子集**必须严格 —— 认不出的版本号/range 要拒,不能猜(否则会把不兼容的包装上);
//   2. **安装形态判定**要准:link 安装必须报 source-install,不能假装能更新;
//   3. **install 的护栏**:checkId 过期/被顶/失效都要拒,装完必须校验版本,且绝不自己重启。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const U = await import("../lib/update.js");

export const title = "自更新(semver/安装形态/更新护栏)";

const HERE = path.dirname(fileURLToPath(import.meta.url));
function tempDir(tag) {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), `mailbox-upd-${tag}-`)); }
  catch {
    const p = path.join(HERE, ".tmp-update");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, `${tag}-`));
  }
}

/** 造一个假 profile:<dir>/package.json + <dir>/node_modules/<pkg>/package.json */
function makeProfile(dir, { packageName, specifier, installedVersion, runningVersion = "0.1.0" } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "dsh-profile-desktop", private: true,
    dependencies: specifier ? { [packageName]: specifier } : {},
  }, null, 2));
  if (installedVersion) {
    const p = path.join(dir, "node_modules", packageName);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, "package.json"), JSON.stringify({ name: packageName, version: installedVersion }, null, 2));
  }
  return dir;
}

/** 关键:必须把 homeDir 指到临时目录。
 *  否则 inspectRuntime 默认用 os.homedir(),测试会把 state.json / before.json 写进
 *  **真实用户 home** —— 2026-10-15 实测踩过,在 C:\Users\<me>\updates\ 下留了三个脏目录。 */
function inspectIn(dir) {
  return (opts) => U.inspectRuntime({ ...opts, homeDir: dir, profileDir: opts?.profileDir ?? dir });
}

/** 造一个能用的 npm latest 响应体。 */
function npmPayload(name, version, { nodeRange = null } = {}) {
  return JSON.stringify({
    name, version,
    engines: nodeRange ? { node: nodeRange } : undefined,
    dist: {
      tarball: `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${version}.tgz`,
      integrity: `sha512-${"A".repeat(86)}==`,
    },
  });
}

export async function run(h) {
  // ---------------------------------------------------------------- semver 校验
  for (const v of ["1.2.3", "0.0.1", "10.20.30", "1.2.3-beta.1", "1.2.3+build.5", "1.2.3-rc.1+b.2"]) {
    h.check(`合法版本 ${v}`, U.isValidSemver(v));
  }
  for (const v of ["v1.2.3", "1.2", "1", "1.2.3.4", "latest", "^1.2.3", "1.2.x", " 1.2.3", "1.2.3 ", "", null, undefined, 123]) {
    h.check(`拒绝非法版本 ${JSON.stringify(v)}`, !U.isValidSemver(v));
  }

  // 比较:含 prerelease 的**小于**同号 release
  h.eq("1.2.3 > 1.2.3-beta.1", U.gtSemver("1.2.3", "1.2.3-beta.1"), true);
  h.eq("1.2.3-beta.1 < 1.2.3", U.gtSemver("1.2.3-beta.1", "1.2.3"), false);
  h.eq("主号优先", U.gtSemver("2.0.0", "1.99.99"), true);
  h.eq("次号优先", U.gtSemver("1.3.0", "1.2.99"), true);
  h.eq("补丁号优先", U.gtSemver("1.2.4", "1.2.3"), true);
  h.eq("相等不判大于", U.gtSemver("1.2.3", "1.2.3"), false);
  h.eq("两位 prerelease 比较", U.compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2") < 0, true);
  h.eq("数字标识 < 字母标识", U.compareSemver("1.0.0-1", "1.0.0-alpha") < 0, true);
  h.eq("短的 prerelease 更小", U.compareSemver("1.0.0-alpha", "1.0.0-alpha.1") < 0, true);
  // 给非法版本号必须抛,不能默默当成相等
  let threw = null;
  try { U.compareSemver("v1.2.3", "1.2.3"); } catch (e) { threw = e; }
  h.check("非法版本号抛错", threw?.code === "invalid-version", String(threw?.code));

  // range 判定
  h.check("星号恒真", U.satisfiesRange("24.21.0", "*"));
  h.check("空 range 恒真", U.satisfiesRange("24.21.0", ""));
  h.check(">= 满足", U.satisfiesRange("22.19.0", ">=22.19"));
  h.check(">= 不满足", !U.satisfiesRange("20.0.0", ">=22.19"));
  h.check("多条件 AND(都满足)", U.satisfiesRange("24.21.0", ">=22.19 <25"));
  h.check("多条件 AND(一个不满足)", !U.satisfiesRange("26.0.0", ">=22.19 <25"));
  // 认不出的 range 必须抛 unsupported-range(**宁可拒也不猜**)
  threw = null;
  try { U.satisfiesRange("24.21.0", "^22.19 || ^24"); } catch (e) { threw = e; }
  h.check("不支持的 range 抛错而非猜测", threw?.code === "unsupported-range", String(threw?.code));

  // ---------------------------------------------------------------- 安装形态判定
  h.eq("link: → link", U.kindOfSpecifier("link:C:/x/y"), "link");
  h.eq("github: → git", U.kindOfSpecifier("github:owner/repo"), "git");
  h.eq("codeload URL → git", U.kindOfSpecifier("https://codeload.github.com/o/r/tar.gz/abc"), "git");
  h.eq("npm scope → registry", U.kindOfSpecifier("@scope/name"), "registry");
  h.eq("caret range → registry", U.kindOfSpecifier("^1.2.3"), "registry");
  h.eq("精确版本 → registry", U.kindOfSpecifier("1.2.3"), "registry");
  h.eq("空 → unknown", U.kindOfSpecifier(""), "unknown");
  h.eq("无声明 → unknown", U.kindOfSpecifier(null), "unknown");

  // 从 codeload 反解 github 源
  h.eq("反解 github 源", U.githubSourceFromSpecifier("https://codeload.github.com/FishBottle7/opencode2dsh/tar.gz/235bcb42"),
    "github:FishBottle7/opencode2dsh");
  h.eq("非 codeload 反解不出", U.githubSourceFromSpecifier("npm:foo"), null);

  // 更新源解析
  h.eq("显式 npm: 优先", U.resolveSource({ configSource: "npm:@a/b", environmentKind: "link" }).kind, "registry");
  h.eq("显式 github: 优先", U.resolveSource({ configSource: "github:o/r", environmentKind: "link" }).spec, "github:o/r");
  h.eq("github: 可带 ref", U.resolveSource({ configSource: "github:o/r#v1.2.3" }).ref, "v1.2.3");
  h.eq("link 安装且未配置 → 无源", U.resolveSource({ configSource: "", environmentKind: "link" }), null);
  h.eq("unknown 安装且未配置 → 无源", U.resolveSource({ configSource: "", environmentKind: "unknown" }), null);
  h.eq("git 安装可从 specifier 推导源", U.resolveSource({
    configSource: "", environmentKind: "git",
    specifier: "https://codeload.github.com/o/r/tar.gz/abc",
  }).spec, "github:o/r");
  h.eq("registry 安装推导 npm 源", U.resolveSource({
    configSource: "", environmentKind: "registry", specifier: "^1.0.0",
  }).packageName, U.PACKAGE_NAME);
  // 形态非法的更新源必须拒
  threw = null;
  try { U.resolveSource({ configSource: "ftp://nope" }); } catch (e) { threw = e; }
  h.check("非法更新源抛错", threw?.code === "unsupported-source", String(threw?.code));
  threw = null;
  try { U.resolveSource({ configSource: "npm:Bad_Name" }); } catch (e) { threw = e; }
  h.check("非法 npm 包名抛错", threw?.code === "unsupported-source", String(threw?.code));

  // 装法:固定命令,版本只作为参数
  h.eq("registry 装法", U.installCommand({ kind: "registry", packageName: "@a/b" }, "1.2.3"),
    { cmd: "pnpm", args: ["add", "@a/b@1.2.3"] });
  h.eq("github 装法(默认 v 前缀)", U.installCommand({ kind: "git", owner: "o", repo: "r" }, "1.2.3"),
    { cmd: "pnpm", args: ["add", "github:o/r#v1.2.3"] });
  h.eq("github 装法(显式 ref 不重复加 v)", U.installCommand({ kind: "git", owner: "o", repo: "r", ref: "v1.2.3" }, "1.2.3"),
    { cmd: "pnpm", args: ["add", "github:o/r#v1.2.3"] });

  // ---------------------------------------------------------------- 运行时巡检
  {
    const dir = makeProfile(tempDir("link"), {
      packageName: U.PACKAGE_NAME, specifier: `link:${path.join(HERE, "..")}`, installedVersion: "0.1.0",
    });
    const env = await U.inspectRuntime({ profileDir: dir, homeDir: dir, runningVersion: "0.1.0" });
    h.eq("link 安装识别为 link", env.environmentKind, "link");
    h.eq("link 安装不可更新(eligible=false)", env.eligible, false);
    h.eq("装着的版本读到了", env.installedVersion, "0.1.0");
    h.check("packageValid 为 true", env.packageValid === true);
    h.check("state 目录已推导", env.paths?.state?.includes("updates"));
    h.check("installationKey 是 24 位十六进制", /^[0-9a-f]{24}$/.test(env.installationKey), env.installationKey);
  }  {
    const dir = makeProfile(tempDir("reg"), {
      packageName: U.PACKAGE_NAME, specifier: "^0.1.0", installedVersion: "0.1.0",
    });
    const env = await U.inspectRuntime({ profileDir: dir, homeDir: dir });
    h.eq("range 声明识别为 registry", env.environmentKind, "registry");
    h.eq("registry 安装可更新", env.eligible, true);
  }
  {
    // 没装(读不到 node_modules 里的包)→ 不算 valid,也不许更新
    const dir = makeProfile(tempDir("none"), { packageName: U.PACKAGE_NAME, specifier: "^1.0.0", installedVersion: null });
    const env = await U.inspectRuntime({ profileDir: dir, homeDir: dir });
    h.eq("未安装时 installedVersion 为 null", env.installedVersion, null);
    h.eq("未安装时不可更新", env.eligible, false);
  }

  // ---------------------------------------------------------------- 元数据抓取
  {
    const ok = (url, body, headers = {}) => ({
      ok: true, headers: new Map(Object.entries({ "content-length": String(body.length), ...headers })),
      body: (async function* () { yield Buffer.from(body); })(),
    });
    const r = await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ok("", npmPayload(U.PACKAGE_NAME, "0.2.0")) });
    h.eq("npm 抓取返回版本", r.version, "0.2.0");

    // 超大响应必须拒(谎报 content-length 超过 256 KB 上限)
    let e = null;
    try {
      await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ok("", npmPayload(U.PACKAGE_NAME, "0.2.0"), { "content-length": String(1024 * 1024) }) });
    } catch (err) { e = err; }
    h.check("超大元数据被拒", e?.code === "invalid-release", String(e?.code));

    // 名字不对 → invalid-release(拿别人的包装上来比什么都危险)
    e = null;
    try { await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ok("", npmPayload("@other/pkg", "9.9.9")) }); }
    catch (err) { e = err; }
    h.check("包名不匹配被拒", e?.code === "invalid-release", String(e?.code));

    // 预发布不能当稳定版推给用户
    e = null;
    try { await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ok("", npmPayload(U.PACKAGE_NAME, "1.0.0-beta.1")) }); }
    catch (err) { e = err; }
    h.check("预发布版本被拒", e?.code === "invalid-release", String(e?.code));

    // 损坏 JSON
    e = null;
    try { await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ok("", "{ 不是 json") }); }
    catch (err) { e = err; }
    h.check("损坏 JSON 被拒", e?.code === "invalid-release", String(e?.code));

    // HTTP 失败 → check-failed
    e = null;
    try { await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ({ ok: false, headers: new Map() }) }); }
    catch (err) { e = err; }
    h.check("HTTP 失败归为 check-failed", e?.code === "check-failed", String(e?.code));

    // node 范围不合法
    e = null;
    try { await U.fetchNpmRelease({ packageName: U.PACKAGE_NAME, fetchImpl: async () => ok("", npmPayload(U.PACKAGE_NAME, "0.2.0", { nodeRange: 42 })) }); }
    catch (err) { e = err; }
    h.check("node 范围非字符串被拒", e?.code === "invalid-release", String(e?.code));
  }
  {
    // GitHub:预发布/draft/坏 tag 都不能用
    const gh = (body) => ({ ok: true, headers: new Map([["content-length", String(body.length)]]), body: (async function* () { yield Buffer.from(body); })() });
    let e = null;
    try {
      await U.fetchGithubRelease({ owner: "o", repo: "r", fetchImpl: async () => gh(JSON.stringify({ tag_name: "v1.0.0-beta.1", prerelease: true, tarball_url: "https://api.github.com/x" })) });
    } catch (err) { e = err; }
    h.check("GitHub 预发布被拒", e?.code === "invalid-release", String(e?.code));
    e = null;
    try {
      await U.fetchGithubRelease({ owner: "o", repo: "r", fetchImpl: async () => gh(JSON.stringify({ tag_name: "not-a-version", tarball_url: "https://api.github.com/x" })) });
    } catch (err) { e = err; }
    h.check("GitHub 坏 tag 被拒", e?.code === "invalid-release", String(e?.code));
  }

  // ---------------------------------------------------------------- 服务:link 安装不能更新
  {
    const dir = makeProfile(tempDir("svc-link"), {
      packageName: U.PACKAGE_NAME, specifier: `link:${path.join(HERE, "..")}`, installedVersion: "0.1.0",
    });
    const svc = U.createUpdateService({ runningVersion: "0.1.0", inspect: inspectIn(dir) });
    const st = await svc.status({ profileDir: dir, source: "" });
    h.eq("link 安装 sourceInstall 标记为真", st.sourceInstall, true);
    h.eq("link 安装不能安装", st.canInstall, false);
    h.eq("link 安装运行版本读得到", st.runningVersion, "0.1.0");
    h.check("link 安装没有源", st.sourceSpec === null, String(st.sourceSpec));
    // check 必须明确报 source-install,并给出配置指引
    let e = null;
    try { await svc.check({ profileDir: dir, source: "" }); } catch (err) { e = err; }
    h.eq("check 报 source-install", e?.code, "source-install");
    h.check("source-install 带可操作提示", /update\.source/.test(String(e?.detail)), String(e?.detail));
    // 没有 checkId 时 install 必须拒
    e = null;
    try { await svc.install({ checkId: "nope", requestId: "r", configSource: { profileDir: dir } }); } catch (err) { e = err; }
    h.eq("无 checkId  install 被拒", e?.code, "check-expired");
    await svc.close();
  }

  // ---------------------------------------------------------------- 服务:完整安装流程(registry)
  {
    const dir = makeProfile(tempDir("svc-ok"), {
      packageName: U.PACKAGE_NAME, specifier: "^0.1.0", installedVersion: "0.1.0",
    });
    const spawned = [];
    // 假 spawn:记录命令,并按 setInstalled 模拟 pnpm 真的换了版本
    let setInstalled = () => {};
    const spawnImpl = (cmd, args) => {
      spawned.push({ cmd, args });
      setTimeout(() => setInstalled(), 0);
      return { stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { if (ev === "close") setTimeout(() => fn(0), 5); }, kill() {} };
    };
    setInstalled = () => makeProfile(dir, { packageName: U.PACKAGE_NAME, specifier: "^0.1.0", installedVersion: "0.2.0" });

    const fetchImpl = async () => ({
      ok: true, headers: new Map([["content-length", "100"]]),
      body: (async function* () { yield Buffer.from(npmPayload(U.PACKAGE_NAME, "0.2.0")); })(),
    });

    const svc = U.createUpdateService({
      runningVersion: "0.1.0", fetchImpl, spawnImpl, inspect: inspectIn(dir),
      confirmationTtlMs: 60_000, installTimeoutMs: 5_000,
    });

    // 1) status:还没查过 → 没有 latest
    const s0 = await svc.status({ profileDir: dir, source: "" });
    h.eq("未检查时 latestVersion 为空", s0.latestVersion, null);
    h.eq("未检查时装不了", s0.canInstall, false);

    // 2) check → 拿到 checkId
    const c = await svc.check({ profileDir: dir, source: "" });
    h.eq("check 到 0.2.0", c.latestVersion, "0.2.0");
    h.check("check 返回票据", typeof c.checkId === "string" && c.checkId.length > 0);
    h.eq("检查后可以安装", c.canInstall, true);

    // 3) install 一定要带对 checkId
    let e = null;
    try { await svc.install({ checkId: "wrong", requestId: "r", configSource: { profileDir: dir } }); } catch (err) { e = err; }
    h.eq("错的 checkId 被拒", e?.code, "check-expired");

    // 4) 真装
    const i = await svc.install({ checkId: c.checkId, requestId: "req-1", configSource: { profileDir: dir } });
    h.eq("安装作业进入 installing", i.job?.state, "installing");
    h.eq("目标版本正确", i.job?.targetVersion, "0.2.0");
    // 等假 spawn 落地
    await new Promise((r) => setTimeout(r, 60));
    h.eq("真的执行了 pnpm add", spawned.map((s) => s.args.join(" ")).join(" | "), "add dsh-postbox@0.2.0");
    const s1 = await svc.status({ profileDir: dir, source: "" });
    h.eq("装完进入 restart-required", s1.job?.state, "restart-required");
    h.eq("已装版本变成 0.2.0", s1.installedVersion, "0.2.0");
    h.eq("运行版本仍是 0.1.0(不自己重启)", s1.runningVersion, "0.1.0");
    h.eq("因此 blockedReason 是 pending-restart", s1.blockedReason, "pending-restart");
    // 装前快照只含清单文件,不含凭据
    const found = [];
    const walk = (p) => {
      for (const e2 of fs.readdirSync(p, { withFileTypes: true })) {
        const f = path.join(p, e2.name);
        if (e2.isDirectory()) walk(f); else found.push(path.basename(f));
      }
    };
    walk(path.join(dir, "updates"));
    h.check("更新目录只写 state/lock/backup 三类文件", found.length > 0 && found.every((n) => ["state.json", "install.lock", "before.json"].includes(n)), found.join(","));
    h.check("作业状态已落盘", found.includes("state.json"));

    // 5) restart-required 期间不能再装(update-busy)
    e = null;
    try { await svc.install({ checkId: c.checkId, requestId: "req-2", configSource: { profileDir: dir } }); } catch (err) { e = err; }
    h.eq("待重启期间拒绝再装", e?.code, "update-busy");

    // 6) reset 清掉本地记录
    const r = await svc.reset({ profileDir: dir, source: "" });
    h.check("reset 成功", r.ok === true);
    const s2 = await svc.status({ profileDir: dir, source: "" });
    h.eq("reset 后无作业", s2.job, null);
    await svc.close();
  }

  // ---------------------------------------------------------------- 服务:装完校验失败
  {
    const dir = makeProfile(tempDir("svc-verify"), {
      packageName: U.PACKAGE_NAME, specifier: "^0.1.0", installedVersion: "0.1.0",
    });
    // 假 spawn 什么都不改 → 装完 installedVersion 仍 0.1.0 ≠ 目标 → verify-failed
    const spawnImpl = () => ({ stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { if (ev === "close") setTimeout(() => fn(0), 5); }, kill() {} });
    const fetchImpl = async () => ({
      ok: true, headers: new Map([["content-length", "100"]]),
      body: (async function* () { yield Buffer.from(npmPayload(U.PACKAGE_NAME, "0.2.0")); })(),
    });
    const svc = U.createUpdateService({ runningVersion: "0.1.0", fetchImpl, spawnImpl, inspect: inspectIn(dir) });
    const c = await svc.check({ profileDir: dir, source: "" });
    await svc.install({ checkId: c.checkId, requestId: "r", configSource: { profileDir: dir } });
    await new Promise((r) => setTimeout(r, 60));
    const s = await svc.status({ profileDir: dir, source: "" });
    h.eq("版本没变 → verify-failed", s.job?.state, "failed");
    h.eq("verify-failed 的原因记下来", s.job?.message, "verify-failed");
    await svc.close();
  }

  // ---------------------------------------------------------------- 服务:pnpm 真失败
  {
    const dir = makeProfile(tempDir("svc-fail"), {
      packageName: U.PACKAGE_NAME, specifier: "^0.1.0", installedVersion: "0.1.0",
    });
    const spawnImpl = () => ({ stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { if (ev === "close") setTimeout(() => fn(1), 5); }, kill() {} });
    const fetchImpl = async () => ({
      ok: true, headers: new Map([["content-length", "100"]]),
      body: (async function* () { yield Buffer.from(npmPayload(U.PACKAGE_NAME, "0.2.0")); })(),
    });
    const svc = U.createUpdateService({ runningVersion: "0.1.0", fetchImpl, spawnImpl, inspect: inspectIn(dir) });
    const c = await svc.check({ profileDir: dir, source: "" });
    await svc.install({ checkId: c.checkId, requestId: "r", configSource: { profileDir: dir } });
    await new Promise((r) => setTimeout(r, 60));
    const s = await svc.status({ profileDir: dir, source: "" });
    h.eq("pnpm 退出码非 0 → failed", s.job?.state, "failed");
    h.eq("原因 install-failed", s.job?.message, "install-failed");
    // 失败不该影响已装版本
    h.eq("已装版本没被弄坏", s.installedVersion, "0.1.0");
    await svc.close();
  }

  // ---------------------------------------------------------------- 错误码白名单
  for (const code of ["source-install", "check-expired", "update-busy", "install-failed", "verify-failed"]) {
    h.check(`白名单含 ${code}`, U.PUBLIC_ERRORS.has(code));
  }
  h.check("白名单不含内部细节", !U.PUBLIC_ERRORS.has("ENOENT") && !U.PUBLIC_ERRORS.has("sha512-mismatch"));
  // 任何 updateError 都带 code
  const err = U.updateError("check-failed");
  h.eq("updateError 带 code", err.code, "check-failed");
  h.check("updateError 是 Error", err instanceof Error);
}
