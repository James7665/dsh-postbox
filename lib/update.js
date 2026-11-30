// lib/update.js — 插件自更新(M4 · 学自 @xmanrui/dsh-im 的更新器契约)。
//
// 为什么需要:opencode2dsh 2026-10-15 那次升级暴露出问题 —— Desktop 的插件管理器
// 里**没有更新按钮**,只能手工 pnpm。本模块让 mailbox 自己能检查/安装新版本。
//
// 契约照搬 dsh-im(它踩过的坑都写在注释里):
//   1. 三个动作 `status` / `check` / `install`,install 必须带 `checkId`(确认票据,带 TTL)
//      —— 防止「查到新版」和「真的去装」之间隔太久,装到一个已经不是当初查到的版本。
//   2. **绝不自己重启**:装完只报 `restart-required`,重启交给 Host/用户。
//      4.24.1 之前它的历史任务会永久堵住后续安装,所以这里「恢复状态一律从当前安装推导,
//      不信任持久化的标记」。
//   3. **安装锁 + pid**:一个 profile 同时只允许一个安装作业;过期/死进程的锁可接管。
//   4. **装前只快照清单文件**(package.json / pnpm-lock.yaml / pnpm-workspace.yaml),
//      「绝不备份凭据或整个 home」。
//   5. **装后必须校验**:重新 inspect,installedVersion 必须等于目标版本,否则 verify-failed。
//   6. **注册表载荷只用于取版本号,绝不据此决定执行什么命令** —— 固定包名 + 固定安装命令。
//   7. 元数据抓取有体积上限与超时;错误码走白名单,内部细节不外泄。
//
// 与 dsh-im 的关键差异:本插件是**零依赖**(junction 装法导致 bare specifier 解析不到),
// 所以这里自带一个够用的 semver 子集(严格校验 + 比较 + 简单的 range 判定),
// 不引 semver 包。
//
// ⚠️ 关于 mailbox 自己的安装形态:当前 profile 用 `link:` 把它链到一个**非 git** 的本地目录,
//    这种形态没有上游可更新。本模块会如实报 `source-install`,并在 config.update.source
//    显式配置了 `npm:<pkg>` 或 `github:<owner>/<repo>` 后才真正可用。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

export const PACKAGE_NAME = "dsh-postbox";

/** 可外泄的错误码白名单(其余一律归 update-failed,不把内部细节漏出去)。 */
export const PUBLIC_ERRORS = new Set([
  "update-failed", "bad-request", "check-failed", "invalid-release", "check-expired",
  "installation-changed", "update-busy", "install-failed", "verify-failed",
  "state-unavailable", "interrupted", "disposed", "source-install", "unknown-source",
  "unsupported-source", "registry-check-failed", "install-timeout", "install-interrupted",
  "invalid-version", "no-source", "history-unchanged",
]);

const ACTIVE_STATES = new Set(["installing", "verifying"]);
const JOB_STATES = new Set([...ACTIVE_STATES, "restart-required", "completed", "failed", "interrupted"]);
const MAX_METADATA_BYTES = 256 * 1024;
const SNAPSHOT_FILES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
const NO_LOCK = Symbol("no update lock");

export function updateError(code) {
  return Object.assign(new Error(code), { code });
}

// ---------------------------------------------------------------- semver 子集
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/** 严格校验:必须是 x.y.z(可选 -prerelease / +build),不带前导 v、不带范围符。 */
export function isValidSemver(v) {
  return typeof v === "string" && SEMVER_RE.test(v) && !v.startsWith("v");
}

function parseSemver(v) {
  const m = SEMVER_RE.exec(v);
  if (!m) return null;
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [], build: m[5] ?? "",
  };
}

function cmpPrerelease(a, b) {
  // 语义:有 prerelease 的版本**小于**同号 release;逐个标识比较,数字 < 字符串
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { const d = Number(x) - Number(y); if (d) return d < 0 ? -1 : 1; continue; }
    if (nx !== ny) return nx ? -1 : 1;      // 数字标识符 < 字母标识符
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 严格 semver 比较:仅接受两个合法版本号。 */
export function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) throw updateError("invalid-version");
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  return cmpPrerelease(pa.prerelease, pb.prerelease);
}

export function gtSemver(a, b) { return compareSemver(a, b) > 0; }

/** range 支持:`*`、`>=x`、`>=x.y`、`>=x.y.z`(缺省段补 0)、`>`/`<=`/`<`/`=`,
 *  以及空格分隔的多个条件(AND)。
 *  不认识的形态一律抛 unsupported-range —— **宁可拒绝也不猜**(否则会把不兼容的包装上)。
 *  注意:`engines.node` 写 `">=22.19"`(两段)极其常见,所以必须容忍缺省补丁号。 */
export function satisfiesRange(version, range) {
  const v = parseSemver(version);
  if (!v) throw updateError("invalid-version");
  const spec = String(range ?? "*").trim();
  if (spec === "" || spec === "*" || spec === "x" || spec === "X") return true;
  for (const part of spec.split(/\s+/)) {
    const m = /^(>=|<=|>|<|=)?\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(part);
    if (!m) throw Object.assign(new Error(`unsupported range "${part}"`), { code: "unsupported-range" });
    const want = `${m[2]}.${m[3] ?? 0}.${m[4] ?? 0}${m[5] ? `-${m[5]}` : ""}`;
    if (!isValidSemver(want)) throw updateError("unsupported-range");
    const c = compareSemver(version, want);
    const op = m[1] ?? "=";
    const ok = op === ">=" ? c >= 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0
      : op === "<" ? c < 0 : c === 0;
    if (!ok) return false;
  }
  return true;
}

// ---------------------------------------------------------------- 安装形态识别
/** 读 profile 的 package.json 里本包的声明(决定它是 link / git / registry 装的)。 */
export function readProfileSpecifier(profileDir, packageName) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
    const spec = pkg?.dependencies?.[packageName];
    return typeof spec === "string" ? spec : null;
  } catch { return null; }
}

/** 从 codeload tarball URL 反解 `github:owner/repo`。 */
export function githubSourceFromSpecifier(spec) {
  const m = /codeload\.github\.com\/([^/]+)\/([^/]+)\/tar\.gz\//.exec(String(spec ?? ""));
  if (!m) return null;
  return `github:${m[1]}/${m[2].replace(/\.git$/, "")}`;
}

/** `link:` → link;codeload/github: → git;npm scope(含别名)或 semver range → registry。 */
export function kindOfSpecifier(spec) {
  if (!spec) return "unknown";
  if (spec.startsWith("link:")) return "link";
  if (spec.startsWith("github:") || /codeload\.github\.com/.test(spec)) return "git";
  if (/^npm:/.test(spec)) return "registry";
  if (/^\^|~|>=|\*/.test(spec)) return "registry";
  if (isValidSemver(spec)) return "registry";
  // npm scope 包名(`@scope/name`)或 npm 别名(`npm:@scope/name@1.2.3`)
  if (/^@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-~][a-z0-9-._~]*$/.test(spec)) return "registry";
  return "unknown";
}

/** 解析出**可执行**的更新源。返回 {kind, spec, packageName?, owner?, repo?, ref?} 或 null。 */
export function resolveSource({ configSource = "", environmentKind = "unknown", specifier = "" } = {}) {
  const raw = String(configSource ?? "").trim();
  if (raw) {
    if (raw.startsWith("npm:")) {
      const name = raw.slice(4).trim();
      if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name)) {
        throw updateError("unsupported-source");
      }
      return { kind: "registry", spec: raw, packageName: name };
    }
    const gh = /^github:([^/\s]+)\/([^/\s#]+)(?:#(.+))?$/.exec(raw);
    if (gh) return { kind: "git", spec: raw, owner: gh[1], repo: gh[2].replace(/\.git$/, ""), ref: gh[3] ?? null };
    throw updateError("unsupported-source");
  }
  // 未显式配置:尽量从安装形态推导
  if (environmentKind === "git") {
    const derived = githubSourceFromSpecifier(specifier);
    if (derived) return { kind: "git", spec: derived, owner: derived.slice(7).split("/")[0], repo: derived.split("/")[1], ref: null };
  }
  if (environmentKind === "registry") return { kind: "registry", spec: `npm:${PACKAGE_NAME}`, packageName: PACKAGE_NAME };
  // link / unknown:**没有上游**,如实报告
  return null;
}

// ---------------------------------------------------------------- 运行时巡检
function pathsFor(homeDir, profileDir) {
  if (!homeDir || !profileDir || !path.isAbsolute(homeDir) || !path.isAbsolute(profileDir)) return null;
  const key = crypto.createHash("sha256").update(profileDir).digest("hex").slice(0, 24);
  const directory = path.join(homeDir, "updates", "mailbox", key);
  return {
    directory,
    state: path.join(directory, "state.json"),
    lock: path.join(directory, "install.lock"),
    backup: path.join(directory, "before.json"),
  };
}

export async function inspectRuntime({
  profileDir, homeDir = os.homedir(), packageName = PACKAGE_NAME,
  runningVersion = null, env = process.env,
} = {}) {
  if (!profileDir) throw updateError("state-unavailable");
  const specifier = readProfileSpecifier(profileDir, packageName);
  const environmentKind = kindOfSpecifier(specifier);
  let installedVersion = null;
  let packageValid = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, "node_modules", packageName, "package.json"), "utf8"));
    installedVersion = typeof pkg.version === "string" ? pkg.version : null;
    packageValid = isValidSemver(installedVersion ?? "");
  } catch { /* 没装 / 读不到:按未安装处理 */ }

  const profilePkgRaw = (() => { try { return fs.readFileSync(path.join(profileDir, "package.json"), "utf8"); } catch { return ""; } })();
  const installationKey = crypto.createHash("sha256").update(`${profileDir}\n${profilePkgRaw}`).digest("hex").slice(0, 24);

  return {
    profileDir, homeDir, profileName: path.basename(profileDir),
    environmentKind, specifier,
    installedVersion, runningVersion,
    packageValid,
    eligible: packageValid && environmentKind !== "link",
    installationKey,
    paths: pathsFor(homeDir, profileDir),
  };
}

// ---------------------------------------------------------------- 元数据抓取
/** 抓 npm latest。**只取版本号与装法**,校验很严:名字/语义/无预发布/integrity 格式/tarball 归属。 */
export async function fetchNpmRelease({ packageName, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  const registry = "https://registry.npmjs.org";
  let response;
  try {
    response = await fetchImpl(`${registry}/${encodeURIComponent(packageName).replace("%40", "@")}/latest`, {
      headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw updateError("check-failed");
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_METADATA_BYTES) throw updateError("invalid-release");
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > MAX_METADATA_BYTES) throw updateError("invalid-release");
      chunks.push(Buffer.from(chunk));
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const version = value?.version;
    // 预发布**不能**当稳定版推给用户(dsh-im 同规则:semver.prerelease(version) 即拒)
    if (value?.name !== packageName || !isValidSemver(version) || /-/.test(version)) {
      throw updateError("invalid-release");
    }
    const nodeRange = value.engines?.node;
    if (nodeRange !== undefined && typeof nodeRange !== "string") throw updateError("invalid-release");
    const tarball = value?.dist?.tarball, integrity = value?.dist?.integrity;
    if (typeof tarball !== "string" || typeof integrity !== "string"
      || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw updateError("invalid-release");
    let url;
    try { url = new URL(tarball); } catch { throw updateError("invalid-release"); }
    if (url.origin !== new URL(registry).origin || url.username || url.password || url.search || url.hash) {
      throw updateError("invalid-release");
    }
    return { version, nodeRange: nodeRange ?? "*", integrity, tarball: url.href };
  } catch (error) {
    if (error?.code === "invalid-release") throw error;
    if (error instanceof SyntaxError || error instanceof TypeError) throw updateError("invalid-release");
    throw updateError("check-failed");
  }
}

/** 抓 GitHub 最新 release(非预发布)。 */
export async function fetchGithubRelease({ owner, repo, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "dsh-mailbox-updater" },
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw updateError("check-failed");
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_METADATA_BYTES) throw updateError("invalid-release");
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > MAX_METADATA_BYTES) throw updateError("invalid-release");
      chunks.push(Buffer.from(chunk));
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value?.draft === true || value?.prerelease === true) throw updateError("invalid-release");
    const tag = String(value?.tag_name ?? "");
    const version = tag.replace(/^v/, "");
    if (!isValidSemver(version)) throw updateError("invalid-release");
    const tarball = typeof value?.tarball_url === "string" ? new URL(value.tarball_url) : null;
    if (!tarball || tarball.origin !== "https://api.github.com") throw updateError("invalid-release");
    return { version, tag, nodeRange: "*", tarball: tarball.href, source: `github:${owner}/${repo}` };
  } catch (error) {
    if (error?.code === "invalid-release") throw error;
    if (error instanceof SyntaxError || error instanceof TypeError) throw updateError("invalid-release");
    throw updateError("check-failed");
  }
}

/** 统一的「装法」:固定命令,不把版本号拼进可执行路径以外的任何地方。 */
export function installCommand(source, version) {
  if (source.kind === "registry") return { cmd: "pnpm", args: ["add", `${source.packageName}@${version}`] };
  const ref = source.ref ? source.ref.replace(/^v?(?=\d)/, "v") : `v${version}`;
  return { cmd: "pnpm", args: ["add", `github:${source.owner}/${source.repo}#${ref}`] };
}

// ---------------------------------------------------------------- 状态存取
async function readJson(file, missing = null) {
  try {
    const st = await fs.promises.stat(file);
    if (st.size > 10 * 1024 * 1024) throw updateError("state-unavailable");
    return JSON.parse(await fs.promises.readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return missing;
    throw updateError("state-unavailable");
  }
}

async function writeJson(file, value) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(tmp, file);
  } catch { throw updateError("state-unavailable"); }
  finally { await fs.promises.unlink(tmp).catch((e) => { if (e?.code !== "ENOENT") throw updateError("state-unavailable"); }); }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; }
}

function publicJob(job) {
  if (!job) return null;
  const { id, state, targetVersion, previousVersion, message } = job;
  return { id, state, targetVersion: targetVersion ?? null, previousVersion: previousVersion ?? null, message: message ?? null, recoverable: job.recoverable === true };
}

// ---------------------------------------------------------------- 服务主体
export function createUpdateService({
  runningVersion = null,
  nodeVersion = process.versions.node,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  checkTimeoutMs = 10_000,
  confirmationTtlMs = 10 * 60_000,
  installTimeoutMs = 15 * 60_000,
  inspect = inspectRuntime,
  log = () => {},
  spawnImpl = spawn,
} = {}) {
  let checked = null;
  let checking = null;
  let lastCheckAt = -Infinity;
  let activeJob = null;
  let activeTask = null;
  let abortController = null;
  let unsavedJob = null;
  let disposed = false;

  const assertActive = () => { if (disposed) throw updateError("disposed"); };

  /** 恢复状态一律**从当前安装推导**,不信任持久化标记(dsh-im 4.24.1 的教训)。 */
  async function readJob(environment) {
    const p = environment.paths;
    if (!p) return null;
    if (unsavedJob?.statePath === p.state) return unsavedJob.job;
    let job = await readJson(p.state);
    const lock = await readJson(p.lock, NO_LOCK);
    if (!job) {
      if (lock !== NO_LOCK) return { id: "locked", state: "interrupted", message: "recovery-required", targetVersion: null };
      return null;
    }
    if (!JOB_STATES.has(job.state) || typeof job.id !== "string" || !isValidSemver(job.targetVersion ?? "")) {
      throw updateError("state-unavailable");
    }
    job = { ...job, recoverable: false };
    const historical = job.id !== activeJob?.id;
    if (ACTIVE_STATES.has(job.state) && historical) {
      if (lock === NO_LOCK || lock?.id !== job.id || !processAlive(lock?.pid)) {
        job = { ...job, state: "interrupted", message: "recovery-required" };
      }
    }
    if (historical && !ACTIVE_STATES.has(job.state) && lock !== NO_LOCK) {
      return { ...job, state: "interrupted", message: "recovery-required" };
    }
    if (job.state === "restart-required" || job.state === "completed") {
      if (environment.installedVersion !== job.targetVersion || environment.packageValid !== true) {
        job = { ...job, state: "interrupted", message: "installation-changed" };
      } else {
        job = { ...job, state: environment.runningVersion === job.targetVersion ? "completed" : "restart-required" };
      }
    }
    if (historical && lock === NO_LOCK && ["failed", "interrupted"].includes(job.state)
      && environment.packageValid === true && environment.eligible === true
      && environment.installedVersion === environment.runningVersion) {
      return job.targetVersion === environment.runningVersion
        ? { ...job, state: "completed", message: "recovered" }
        : { ...job, recoverable: true };
    }
    return job;
  }

  function resolveSourceOrThrow(environment, configSource) {
    const source = resolveSource({ configSource, environmentKind: environment.environmentKind, specifier: environment.specifier });
    if (!source) {
      throw Object.assign(updateError("source-install"), {
        detail: `当前是 ${environment.environmentKind} 安装(声明:${environment.specifier ?? "无"}),没有可更新的上游。`
          + "发布到 npm 或 GitHub 后,在 config 里写 update.source=\"npm:<包名>\" 或 \"github:<owner>/<repo>\"。",
      });
    }
    return source;
  }

  async function fetchRelease(source) {
    if (source.kind === "registry") return fetchNpmRelease({ packageName: source.packageName, fetchImpl });
    return fetchGithubRelease({ owner: source.owner, repo: source.repo, fetchImpl });
  }

  function snapshot(environment, job, { latest = null, source = null } = {}) {
    let blockedReason = environment.blockedReason ?? null;
    if (job?.state === "interrupted" && !job.recoverable
      || (job?.state === "failed" && environment.installedVersion !== environment.runningVersion)) {
      blockedReason = "recovery-required";
    } else if (job?.state === "restart-required"
      || (environment.installedVersion && environment.installedVersion !== environment.runningVersion)) {
      blockedReason = "pending-restart";
    }
    const busy = ACTIVE_STATES.has(job?.state);
    const canInstall = Boolean(
      environment.eligible && !blockedReason && !busy
      && checked?.checkId && now() < checked.expiresAt
      && checked.installationKey === environment.installationKey
      && isValidSemver(environment.runningVersion ?? "")
      && latest && gtSemver(latest.version, environment.runningVersion),
    );
    return {
      runningVersion: environment.runningVersion,
      installedVersion: environment.installedVersion ?? null,
      latestVersion: latest?.version ?? null,
      profileName: environment.profileName ?? null,
      environmentKind: environment.environmentKind,
      sourceSpec: source?.spec ?? null,
      sourceInstall: environment.environmentKind === "link",
      canInstall,
      blockedReason,
      checkedAt: checked?.checkedAt ?? null,
      checkId: canInstall ? checked.checkId : null,
      job: publicJob(job),
    };
  }

  /** 统一取运行时环境,并把**本服务认定的运行版本**注入进去。
   *  (inspectRuntime 自己不知道运行版本;不注入的话 canInstall 永远为 false —— 踩过) */
  const environmentOf = async (configSource) => {
    const env = await inspect({ profileDir: configSource?.profileDir });
    return { ...env, runningVersion: runningVersion ?? env.runningVersion ?? null };
  };

  async function status(configSource) {
    assertActive();
    const env = await environmentOf(configSource);
    const source = (() => { try { return resolveSourceOrThrow(env, configSource?.source); } catch { return null; } })();
    const latest = checked?.release ?? null;
    return snapshot(env, await readJob(env), { latest, source });
  }

  async function check(configSource) {
    assertActive();
    if (checking) return checking;
    if (checked?.checkId && now() - lastCheckAt < 2_000) return status(configSource);
    lastCheckAt = now();
    checking = (async () => {
      try {
        const env = await environmentOf(configSource);
        const source = resolveSourceOrThrow(env, configSource?.source);
        const release = await fetchRelease(source);
        assertActive();
        // node 兼容性:**不满足就拒装**,而不是装完才发现跑不起来
        if (release.nodeRange && release.nodeRange !== "*") {
          let ok = false;
          try { ok = satisfiesRange(nodeVersion, release.nodeRange); }
          catch (e) { if (e?.code !== "unsupported-range") throw e; ok = true; }  // 认不出的 range 不拦
          if (!ok) throw Object.assign(updateError("check-failed"), { detail: `目标版本要求 node ${release.nodeRange},当前 ${nodeVersion}` });
        }
        checked = {
          release, source, checkId: crypto.randomUUID(),
          checkedAt: now(), expiresAt: now() + confirmationTtlMs,
          installationKey: env.installationKey, profileDir: env.profileDir,
        };
        return snapshot(env, await readJob(env), { latest: release, source });
      } catch (error) {
        if (checked) checked = { ...checked, checkId: null, expiresAt: 0 };
        throw error;
      } finally { checking = null; }
    })();
    return checking;
  }

  async function releaseLock(p, id) {
    const lock = await readJson(p.lock);
    if (lock?.id === id) await fs.promises.unlink(p.lock).catch(() => {});
  }

  /** 装前快照:**只存清单文件**,绝不碰凭据或整个 home。 */
  async function backupProfile(environment, p, job) {
    const files = {};
    for (const name of SNAPSHOT_FILES) {
      try {
        const st = await fs.promises.stat(path.join(environment.profileDir, name));
        if (st.size > 3 * 1024 * 1024) throw updateError("state-unavailable");
        files[name] = await fs.promises.readFile(path.join(environment.profileDir, name), "utf8");
      } catch (error) { if (error?.code !== "ENOENT") throw updateError("state-unavailable"); }
    }
    await writeJson(p.backup, { jobId: job.id, previousVersion: job.previousVersion, files });
  }

  const rememberUnsavedJob = (p) => {
    activeJob = { ...activeJob, state: "interrupted", message: "state-unavailable" };
    unsavedJob = { statePath: p.state, job: activeJob };
  };

  async function runInstall(p, job, originalEnvironment) {
    const deadline = AbortSignal.timeout(installTimeoutMs);
    try {
      const { cmd, args } = installCommand(job.source, job.targetVersion);
      await new Promise((resolve, reject) => {
        const child = spawnImpl(cmd, args, {
          cwd: originalEnvironment.profileDir,
          shell: process.platform === "win32",
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
        });
        let out = "";
        const onAbort = () => { try { child.kill("SIGTERM"); } catch { /* 已退出 */ } };
        if (AbortSignal.any) {
          const combined = AbortSignal.any([abortController.signal, deadline]);
          combined.addEventListener("abort", onAbort, { once: true });
        }
        child.stdout?.on("data", (b) => { out += String(b); if (out.length > 8000) out = out.slice(-8000); });
        child.stderr?.on("data", (b) => { out += String(b); if (out.length > 8000) out = out.slice(-8000); });
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(out) : reject(updateError(code === null ? "install-interrupted" : "install-failed"))));
      });
      if (disposed) throw updateError("interrupted");
      activeJob = { ...activeJob, state: "verifying", updatedAt: now() };
      await writeJson(p.state, activeJob);
      const after = await inspect({ profileDir: originalEnvironment.profileDir });
      if (after.profileDir !== originalEnvironment.profileDir || after.installationKey !== originalEnvironment.installationKey) {
        throw updateError("installation-changed");
      }
      if (after.installedVersion !== job.targetVersion || after.packageValid !== true) throw updateError("verify-failed");
      activeJob = { ...activeJob, state: "restart-required", message: null, updatedAt: now() };
      await writeJson(p.state, activeJob);
      log("info", `自更新完成:${job.previousVersion} → ${job.targetVersion}(需重启 DSH 生效)`);
    } catch (error) {
      const timedOut = deadline.aborted || error?.code === "install-timeout";
      const interrupted = disposed || abortController?.signal?.aborted
        || (!timedOut && ["interrupted", "install-interrupted"].includes(error?.code));
      activeJob = {
        ...activeJob,
        state: interrupted ? "interrupted" : "failed",
        message: interrupted ? "interrupted" : timedOut ? "install-timeout" : error?.code ?? "install-failed",
        updatedAt: now(),
      };
      log("warn", `自更新失败(${activeJob.message}):${job.previousVersion} → ${job.targetVersion}`);
      try { await writeJson(p.state, activeJob); }
      catch { rememberUnsavedJob(p); return; }
    }
    await releaseLock(p, job.id);
  }

  async function install({ checkId, requestId, configSource = {} }) {
    assertActive();
    const environment = await environmentOf(configSource);
    const previous = await readJob(environment);
    if (previous?.requestId === requestId) return snapshot(environment, previous, { latest: checked?.release, source: checked?.source });
    if (ACTIVE_STATES.has(previous?.state) || previous?.state === "restart-required") throw updateError("update-busy");
    const confirmation = checked;
    if (!confirmation || !checkId || confirmation.checkId !== checkId || now() >= confirmation.expiresAt) {
      throw updateError("check-expired");
    }
    if (environment.profileDir !== confirmation.profileDir || environment.installationKey !== confirmation.installationKey) {
      throw updateError("installation-changed");
    }
    if (!environment.eligible) throw updateError("source-install");
    const p = environment.paths;
    if (!p) throw updateError("state-unavailable");

    const job = {
      id: crypto.randomUUID(), requestId, state: "installing", message: null,
      targetVersion: confirmation.release.version,
      previousVersion: environment.installedVersion,
      source: confirmation.source,
      startedAt: now(), updatedAt: now(),
    };
    let locked = false;
    try {
      await fs.promises.mkdir(p.directory, { recursive: true, mode: 0o700 });
      const lock = await fs.promises.open(p.lock, "wx", 0o600);
      locked = true;
      try { await lock.writeFile(JSON.stringify({ id: job.id, pid: process.pid, startedAt: now() })); }
      finally { await lock.close(); }
      // 装之前再确认一次注册表给的还是同一个版本(防止隔太久目标漂移)
      const current = await fetchRelease(confirmation.source);
      if (current.version !== confirmation.release.version) throw updateError("check-expired");
      await backupProfile(environment, p, job);
      await writeJson(p.state, job);
      assertActive();
    } catch (error) {
      if (locked) await releaseLock(p, job.id);
      if (error?.code === "EEXIST") throw updateError("update-busy");
      if (typeof error?.code === "string" && error.code.startsWith("E")) throw updateError("state-unavailable");
      throw error;
    }
    activeJob = job;
    abortController = new AbortController();
    activeTask = runInstall(p, job, environment).catch(() => rememberUnsavedJob(p));
    return snapshot(environment, job, { latest: confirmation.release, source: confirmation.source });
  }

  /** 只清本地作业历史(不影响已安装版本)。用于把卡住的 recovery-required 放掉。 */
  async function reset(configSource = {}) {
    assertActive();
    const environment = await environmentOf(configSource);
    const p = environment.paths;
    if (!p) throw updateError("state-unavailable");
    // cleared 要说实话:目录本来不存在就不是"清理成功"
    const existed = fs.existsSync(p.directory);
    if (existed) {
      await fs.promises.rm(p.directory, { recursive: true, force: true }).catch((error) => {
        throw updateError("state-unavailable");
      });
    }
    return { ok: true, cleared: existed, directory: p.directory, runningVersion: environment.runningVersion };
  }

  async function close() {
    disposed = true;
    abortController?.abort();
    if (activeTask) await activeTask.catch(() => {});
  }

  return Object.freeze({ status, check, install, reset, close });
}
