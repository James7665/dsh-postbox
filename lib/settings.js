// lib/settings.js — 插件自己的「运行时设置层」(M3.3 / ROADMAP §2.3 阶段一)。
//
// 为什么要有这一层:此前 notify.botId/targetId、阈值、静音、日报时间全部写在
// cordis.patch.yml 里 → 用户每改一个字都要重启 DSH(这个会话就是卡在这里)。
//
// 学自 dsh-im 的做法:配置分两层:
//   · cordis config(patch.yml)= 管理员/部署层默认值:accounts、tokenDir、host/port 等**结构性**字段
//   · 本文件 = 用户运行时层:`<dataDir>/settings.json`,改完**下一轮(≤60s)生效,不用重启**
//
// 三条硬约束(全部来自 dsh-im 踩过的坑,它的 4.39.0  release notes 专门修过):
//   1. **逐字段校验 + 持久化** —— 它曾把 7 个设置字段存丢了,重载后全变 undefined。
//      这里每个字段都有校验器和 round-trip 测试(test/settings.test.mjs)。
//   2. **未知键绝不静默忽略** —— update() 走严格模式,写错字段名立刻报错并列出可用键;
//      否则用户以为设上了,其实什么都没发生。
//   3. **原子写** —— tmp + rename,绝不留下半个 JSON。
//
// 优先级:`settings.json` > cordis config > DEFAULTS(见 applySettings 返回的 sources)。

import fs from "node:fs";
import path from "node:path";
import { ARCHIVE_MODES, CHANNELS } from "./config.js";

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** 可配置项清单 —— 单一事实来源,normalizeSettings / applySettings / diffLive / 文档都从这里派生。 */
export const SETTINGS_FIELDS = [
  // ---- 通知(M3):这一批是用户最常改的,所以必须免重启 ----
  { path: "notify.enabled",             kind: "bool",  live: true },
  // 通知方式(2026-10-15 用户诉求):auto = 有 IM 通道就走 IM、否则只留痕(等价旧行为);
  //   im   = 必须走 dsh-im(没配目标时**只留痕并提示**,绝不卡水位);
  //   local= 明确"不进 IM",只在 DSH 内留痕(浮动栏 M6.4 展示)。
  { path: "notify.channel",             kind: "enum",  live: true, unset: "auto", options: CHANNELS },
  { path: "notify.botId",               kind: "str",   live: true, unset: "" },
  { path: "notify.targetId",             kind: "str",   live: true, unset: "" },
  { path: "notify.importanceThreshold", kind: "int",   live: true, min: 0, max: 100, unset: 60 },
  { path: "notify.batch",               kind: "int",   live: true, min: 1, unset: 5 },
  // 验证码是否明文出现在推送里(2026-11-30 用户诉求「加开关,默认给、可关掉」)。
  // 只影响「是否显示」,不影响分级:含验证码的邮件照样即时推,只是不显示那行 🔑。
  { path: "notify.includeCodes",         kind: "bool",  live: true, unset: true },
  { path: "notify.quietHours",          kind: "quiet", live: true, unset: null },
  { path: "notify.dailyDigest.enabled", kind: "bool",  live: true },
  { path: "notify.dailyDigest.at",      kind: "hhmm",  live: true, unset: "08:00" },
  { path: "notify.filter.skip",         kind: "list",  live: true, unset: [] },
  { path: "notify.filter.only",         kind: "list",  live: true, unset: [] },
  // ---- watcher / 归档:读的都是「每轮现取」的字段,所以也能免重启 ----
  { path: "watcher.enabled",            kind: "bool",  live: true, cfg: "watcher.enabled" },
  // ⚠️ top 上的键名与配置路径不一致:settings.json 里写 watcher.pollIntervalSeconds,
  //    resolveTop() 出来的是顶层 top.pollIntervalSeconds(历史原因)。所以必须显式给 top 路径,
  //    否则改间隔会写进一个没人读的角落,用户以为设了其实没生效。
  { path: "watcher.pollIntervalSeconds",kind: "int",   live: true, min: 5, unset: 60, cfg: "pollIntervalSeconds", top: "pollIntervalSeconds" },
  { path: "archive.mode",               kind: "mode",  live: true, unset: "metadata" },
  { path: "archive.snippet",            kind: "bool",  live: true, unset: true },
  { path: "archive.retentionDays",      kind: "int",   live: true, min: 0, unset: 0 },
  { path: "archive.maxBytes",           kind: "int",   live: true, min: 0, unset: 0 },
  // B7:元数据维护窗口(天)。0 = 不维护;默认 180 天。清的是「服务器上早就没有的邮件行
  // + 陈年通知 + 它们的倒排词条」,不动 .eml(那是 retentionDays 的事)。
  { path: "archive.maintenanceDays",    kind: "int",   live: true, min: 0, unset: 180 },
  // 2026-11-30 需求「可配置参数搬进配置页」:正文截断与附件上限原来只能在 cordis.patch.yml
  // 或工具参数里调,用户没法按自己习惯改。两者都在调用时从 top 现取,所以放运行层即可热生效。
  { path: "mail.bodyLimit",             kind: "int",   live: true, min: 200, max: 20000, unset: 4000, top: "bodyLimit" },
  { path: "mail.attachMaxBytes",        kind: "int",   live: true, min: 0, unset: 26214400, top: "attachMaxBytes" },
];

/** 字段在 resolveTop() 结果里的实际路径(默认与配置路径相同)。 */
export function topPathOf(field) {
  return field.top ?? field.path;
}

/** 不在清单里的字段 = 结构性配置,只能写 cordis.patch.yml,改完必须重启。 */
export const STRUCTURAL_FIELDS = [
  "accounts", "dataDir", "tokenDir", "attachDir", "storeDir",
  "accounts[].clientId/authority/scopes", "accounts[].imapHost/imapPort/smtpHost/smtpPort",
  "maxBackoffSeconds", "maxMessagesPerCycle",
  "archive.backfill", "archive.attachments",
  "tags.rules", "knownDomains",
];

export class SettingsError extends Error {
  constructor(message) { super(message); this.name = "SettingsError"; this.code = "SETTINGS_INVALID"; }
}

// ---------------------------------------------------------------- 字段树
function buildTree(fields) {
  const root = { children: new Map(), field: null };
  for (const f of fields) {
    let node = root;
    for (const part of f.path.split(".")) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map(), field: null });
      node = node.children.get(part);
    }
    node.field = f;
  }
  return root;
}
const TREE = buildTree(SETTINGS_FIELDS);

// ---------------------------------------------------------------- 单字段校验
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const QUIET_RE = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*-\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/;

export function normalizeHhmm(value) {
  const s = String(value ?? "").trim();
  if (!HHMM_RE.test(s)) throw new SettingsError(`时间格式应为 HH:MM(如 "08:00"),收到 ${JSON.stringify(value)}`);
  return s;
}

function normalizeLeaf(field, value, at) {
  switch (field.kind) {
    case "bool":
      if (typeof value !== "boolean") throw new SettingsError(`${at} 应为 true/false,收到 ${typeof value}`);
      return value;
    case "str": {
      if (typeof value !== "string") throw new SettingsError(`${at} 应为字符串,收到 ${typeof value}`);
      const s = value.trim();
      return s;
    }
    case "int": {
      const n = Number(value);
      if (!Number.isFinite(n) || !Number.isInteger(n)) throw new SettingsError(`${at} 应为整数,收到 ${JSON.stringify(value)}`);
      if (field.min !== undefined && n < field.min) throw new SettingsError(`${at} 不能小于 ${field.min}(收到 ${n})`);
      if (field.max !== undefined && n > field.max) throw new SettingsError(`${at} 不能大于 ${field.max}(收到 ${n})`);
      return n;
    }
    case "list": {
      if (!Array.isArray(value)) throw new SettingsError(`${at} 应为字符串数组`);
      const out = [];
      for (const x of value) {
        if (typeof x !== "string") throw new SettingsError(`${at} 数组元素应为字符串`);
        const s = x.trim();
        if (s && !out.includes(s)) out.push(s);
      }
      return out;
    }
    case "quiet": {
      if (value === null || value === "") return null;
      if (typeof value !== "string" || !QUIET_RE.test(value)) {
        throw new SettingsError(`${at} 应为 "HH:MM-HH:MM"(如 "23:00-08:00")或 null,收到 ${JSON.stringify(value)}`);
      }
      return value.trim();
    }
    case "hhmm":
      return normalizeHhmm(value);
    case "mode": {
      const s = String(value ?? "").toLowerCase();
      if (!ARCHIVE_MODES.includes(s)) throw new SettingsError(`${at} 只能是 ${ARCHIVE_MODES.join(" / ")},收到 ${JSON.stringify(value)}`);
      return s;
    }
    case "enum": {
      const s = String(value ?? "");
      const options = field.options ?? [];
      if (!options.includes(s)) throw new SettingsError(`${at} 只能是 ${options.join(" / ")},收到 ${JSON.stringify(value)}`);
      return s;
    }
    default:
      throw new SettingsError(`${at} 有未知的校验类型 "${field.kind}"`);
  }
}

/** 递归校验;lenient=true 时**跳过**未知键与不合法值(用于读盘,容忍手滑写错的字段),
 *  false 时一律报错(用于写入,绝不静默丢字段)。 */
function walk(node, input, at, out, lenient) {
  if (!isPlainObject(input)) throw new SettingsError(`${at || "(root)"} 应为对象`);
  for (const key of Object.keys(input)) {
    const child = node.children.get(key);
    const keyAt = at ? `${at}.${key}` : key;
    if (!child) {
      if (lenient) continue;
      const known = [...node.children.keys()].join(", ");
      throw new SettingsError(`${keyAt} 不是可配置项(可用:${known || "无"})`);
    }
    const v = input[key];
    if (child.field) {
      if (v === undefined) continue;
      let norm;
      try { norm = normalizeLeaf(child.field, v, keyAt); }
      catch (e) {
        if (lenient) continue;      // 读盘时坏值只丢这一项,别让整份设置失效
        throw e;
      }
      out[key] = norm;
    } else {
      if (!isPlainObject(out[key])) out[key] = {};
      walk(child, v, keyAt, out[key], lenient);
      if (!Object.keys(out[key]).length) delete out[key];
    }
  }
  return out;
}

/** 把「扁平点号键」的补丁摊成嵌套对象。
 *  `{"notify.botId":"x"}` 与 `{"notify":{"botId":"x"}}` 都接受 ——
 *  后者是规范写法,前者是给 LLM/命令行少打几个字符的便利形态。
 *  两者混用时以规范写法为先(点号键不会覆盖已显式声明的分支)。 */
export function expandPatch(patch = {}) {
  const out = {};
  for (const key of Object.keys(patch ?? {})) {
    if (!key.includes(".")) {
      if (isPlainObject(patch[key])) out[key] = expandPatch(patch[key]);
      else out[key] = patch[key];
      continue;
    }
    const parts = key.split(".");
    let cur = out;
    for (const p of parts.slice(0, -1)) {
      if (!isPlainObject(cur[p])) cur[p] = {};
      cur = cur[p];
    }
    cur[parts[parts.length - 1]] = patch[key];
  }
  return out;
}

/** 只做校验与形状规整;**不读盘不写盘**。
 *  @returns {{ok:true,value:object}|{ok:false,error:string}} */
export function normalizeSettings(raw = {}, { lenient = false, expand = false } = {}) {
  try {
    const input = expand ? expandPatch(raw) : raw;
    const value = walk(TREE, input ?? {}, "", {}, lenient);
    // 清掉空分支,保证「只设置了一个字段」不会凭空多出空对象
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

function mergeDeep(dst, src) {
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (isPlainObject(v)) { if (!isPlainObject(dst[k])) dst[k] = {}; mergeDeep(dst[k], v); }
    else dst[k] = v;
  }
  return dst;
}

// ---------------------------------------------------------------- 存取
export class SettingsStore {
  /** @param file `<dataDir>/settings.json` */
  constructor(file, { now = () => Date.now() } = {}) {
    this.file = String(file ?? "");
    this.value = {};
    this.rev = 0;          // 每次成功写入 +1;调用方据此判断缓存是否失效
    this.loaded = false;
    this.lastError = null;
    this.now = now;
    /** M6.1:非空 = 本文件已一次性迁移进宿主配置页(见 markImported)。 */
    this.importedTo = null;
  }

  /** M6.1:settings.json 已迁移进宿主配置页。
   *  ① **立刻清空内存层** —— 否则本进程内旧文件仍压住宿主同名字段,
   *     "迁移成功但值还是旧的"(真机会表现成:配置页改了,工具 status 不变);
   *  ② 之后**拒绝再写这个文件** —— 迁移后真相在宿主,再写私有文件就是重新制造第二份真相。 */
  markImported(renamedTo = null) {
    this.value = {};
    this.importedTo = renamedTo ?? this.file;
    this.rev += 1;
    return this;
  }

  /** 迁移后禁用私有写入(调用方会回落到宿主 / 明确报错,而不是静默分叉)。 */
  importedError() {
    return new SettingsError(
      `settings.json 已迁移到宿主配置页(${this.importedTo ?? this.file});请用宿主配置页或 mailbox_notify 修改`
    );
  }

  /** 读盘。文件不存在 / 损坏 / 含未知键 → 都当作空设置(绝不让插件起不来)。 */
  load() {
    this.loaded = true;
    this.lastError = null;
    let text = null;
    try { text = fs.readFileSync(this.file, "utf8"); }
    catch { return this.value; }                        // 没有文件:首次运行
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { this.lastError = `settings.json 解析失败(已忽略): ${e?.message ?? e}`; return this.value; }
    const r = normalizeSettings(parsed, { lenient: true });
    if (!r.ok) { this.lastError = `settings.json 含非法字段(已忽略): ${r.error}`; return this.value; }
    this.value = r.value;
    return this.value;
  }

  get() { return this.value; }

  /** 合并写入。严格校验:写错字段名/类型立刻失败并说明,绝不静默丢字段。
   *  落盘失败(只读目录、磁盘满、EACCES)一律转成 `{ok:false,error}` ——
   *  调用方(persistSettings)只判断 r.ok,抛出去会变成"配置页保存时崩一片"。 */
  update(patch = {}) {
    if (this.importedTo) return { ok: false, error: this.importedError().message };
    const r = normalizeSettings(patch, { lenient: false, expand: true });
    if (!r.ok) return { ok: false, error: r.error };
    if (!Object.keys(r.value).length) return { ok: false, error: "没有提供任何可配置项" };
    const next = mergeDeep(mergeDeep({}, this.value), r.value);
    try {
      this.write(next);
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
    this.value = next;
    this.rev += 1;
    return { ok: true, value: this.value, rev: this.rev, file: this.file };
  }

  /** 清空(回到完全由 cordis config 决定)。 */
  reset() {
    if (this.importedTo) return { ok: false, error: this.importedError().message };
    const before = JSON.stringify(this.value);
    try {
      this.write({});
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
    this.value = {};
    this.rev += 1;
    return { ok: true, changed: before !== "{}", rev: this.rev, file: this.file };
  }

  /** 原子写:tmp + rename。失败抛错(调用方决定怎么提示)。 */
  write(value) {
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, ...value }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 已丢 */ }
      throw new SettingsError(`写入 ${this.file} 失败: ${e?.message ?? e}`);
    }
  }
}

// ---------------------------------------------------------------- 分层叠加
function readPath(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split(".")) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** 浅拷贝 top,只替换会被叠加的子树 —— 绝不在原对象上改(调用方还要拿旧值做 diff)。 */
function cloneTop(top) {
  const out = { ...top };
  out.watcher = { ...top.watcher };
  out.archive = { ...top.archive };
  out.notify = { ...top.notify, dailyDigest: { ...top.notify.dailyDigest }, filter: { ...top.notify.filter } };
  return out;
}

/**
 * 把 settings 叠加到 resolveTop() 的结果上,并报告**每个值是谁说了算**。
 * @returns {{ top, sources: Object<string,"settings"|"config"|"default"> }}
 */
export function applySettings(top, settings = {}, rawConfig = {}) {
  const norm = normalizeSettings(settings, { lenient: true });
  const out = cloneTop(top);
  const sources = {};
  for (const f of SETTINGS_FIELDS) {
    const cfgPath = f.cfg ?? f.path;
    const fromSettings = readPath(norm.ok ? norm.value : {}, f.path);
    const fromConfig = readPath(rawConfig, cfgPath);
    if (fromSettings !== undefined) {
      writePath(out, topPathOf(f), fromSettings);
      sources[f.path] = "settings";
    } else if (fromConfig !== undefined) {
      sources[f.path] = "config";
    } else {
      sources[f.path] = "default";
    }
  }
  return { top: out, sources };
}

function writePath(obj, dotted, value) {
  const parts = dotted.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    // 中间节点不存在就建:topPathOf() 可能指向新的分组(2026-11-30 加 mail 组时踩过)
    if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

/** 哪些「可免重启生效」的字段变了。@returns {{path:string,value:any}[]}
 *  path 用**配置路径**(settings.json 里的写法),value 取叠加后的实际值。 */
export function diffLive(oldTop, newTop) {
  const out = [];
  for (const f of SETTINGS_FIELDS) {
    if (!f.live) continue;
    const a = readPath(oldTop, topPathOf(f)), b = readPath(newTop, topPathOf(f));
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: f.path, value: b });
  }
  return out;
}
