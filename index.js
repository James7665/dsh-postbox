// dsh-postbox — 通用个人邮箱 Host 插件(Outlook/Hotmail)。
//
// 纯 Node 零依赖实现:OAuth2 设备码流 + IMAP(XOAUTH2) + SMTP(STARTTLS/XOAUTH2)。
// 支持多账户,细节可配置;只给**通用**邮件客户端能力,不做行业/流程定制。
//
// 分三层理解:
//   · 工具层(6 个基础工具 + mailbox_notify):对模型暴露的能力面
//   · 常驻层(watcher):轮询归档 + 通知 + 每日汇总(单实例锁保证不重复)
//   · 配置层:cordis config(部署层,改完要重启) ⊕ <dataDir>/settings.json
//     (用户运行时层,**改完下一轮生效,不用重启**)
//
// 工具面(对模型):
//   mailbox_auth   设备码授权(两段式:device → complete)、status、signout
//   mailbox_folders 列文件夹(带未读数/UID 信息)
//   mailbox_list   列邮件信封(最近 N 封 / 未读 / 日期范围)
//   mailbox_read   读一封:正文(截断)+ 附件清单,可落盘附件
//   mailbox_search 按发件人/主题/日期/未检索
//   mailbox_send   发信(纯文本/HTML/附件),主备服务器兜底
//   mailbox_notify  通知渠道与运行时设置(status/targets/set-target/set/off/on/reset)
//   mailbox_update   插件自更新(status/check/install/reset,装完需手动重启)
//
// 细节配置走 patch 的 config(见 cordis.patch.yml 注释);默认值在 lib/config.js。
// **用户运行时层**(改完免重启的字段)在 <dataDir>/settings.json,见 lib/settings.js。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
// ⚠️ DEFAULT_SCOPES 曾在这里漏掉(2026-10-17 真机踩坑):persistAccounts 引用了它,
// 加载不炸、每次添加账号才炸 ReferenceError —— 离线测试没真跑那条路径,一直没被发现。
import { resolveTop, pickAccount, checkImStateSync, DEFAULTS, DEFAULT_CLIENT_ID, DEFAULT_AUTHORITY, DEFAULT_SCOPES, ARCHIVE_MODES, tokenSlug, dedupeFolders } from "./lib/config.js";
import { defineTool } from "./lib/tool.js";
import {
  deviceCodeStart, deviceCodePoll,
  writeToken, deleteToken, readToken, getAccessToken, tokenStatus,
} from "./lib/oauth.js";
import { ImapClient } from "./lib/imap.js";
import { sendMail } from "./lib/smtp.js";
import { parseMime, buildMessage, saveAttachments } from "./lib/mime.js";
import { openStore, modeFlags } from "./lib/store.js";
import { reindexArchive, Watcher } from "./lib/sync.js";
import { buildM4Tools, buildWriteTools, runArchiveSearch } from "./lib/tools-m4.js";
import { makeLlmWorker } from "./lib/llm.js";
import { Notifier, resolveImTarget, buildDailyDigestText, normalizeFilter } from "./lib/notify.js";
import { scoreMessage } from "./lib/importance.js";
// 命名空间导入:这里只借两个纯函数(验证码抽取/HTML 清洗),
// 顺便避免 host-settings.test 的「lib 导出名必须在 import 名单里」静态看守
// 把 top.dailyDigest 这类**同名配置键**误判成漏 import。
import * as digestLib from "./lib/digest.js";
import { createLogger } from "./lib/log.js";
import {
  createUpdateService, inspectRuntime, gtSemver,
  PACKAGE_NAME, PUBLIC_ERRORS as UPDATE_PUBLIC_ERRORS,
} from "./lib/update.js";
import {
  SettingsStore, applySettings, diffLive, expandPatch, normalizeSettings,
  SETTINGS_FIELDS, STRUCTURAL_FIELDS,
} from "./lib/settings.js";
import {
  createHostSettings, migrateLegacyFile, resolveSources, sourceLabel,
  MAILBOX_NS, VOLATILE_KEY,
} from "./lib/host-settings.js";
import { makeBridgeHandlers, makeBridgeRoutes, MAILBOX_BRIDGE_PREFIX } from "./lib/bridge.js";

export const name = "mailbox";
export const inject = ["tools"];

/** 本插件的版本(自更新要用:runningVersion)。
 *  从自己的 package.json 读,不硬编码 —— 硬编码的话每次发包都可能忘记改,
 *  而版本号错了会让「更新到哪里」整个判断失效。 */
export const PKG_VERSION = (() => {
  for (const dir of [path.dirname(fileURLToPath(import.meta.url))]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (typeof pkg.version === "string") return pkg.version;
    } catch { /* 读不到就往下走 */ }
  }
  return "0.0.0";
})();

// ---- 行级 config schema ----
// 为什么用真 schemastery(2026-10-15 勘误,ROADMAP §2.4 / 内部复核记录(不随包发布)):
// 宿主 **配置页只认 `Config` 里 `.volatile()` 节点的子树** —— dsh-settings 的 schema()
// 要求 `"toJSON" in Config`,volatileForm()/isVolatilePath() 还要读节点上的 `dict` / `meta`。
// 自造 facade(lib/schema.js)三样都没有 ⇒ 宿主看不见本插件,配置页不可能出现。
// 依赖解析:`profile` 用 link: 把本包链到源码目录,ESM bare-specifier 从源码目录向上走**不到**
// profile 的 node_modules —— 所以依赖装在本包自己的 `node_modules/`(与 link: 安装不冲突)。
//   `mailbox/node_modules/@deepseek-ai/schemastery` = 3.18.4(与宿主同版本;profile 那份是
//   3.18.2 且**没有** `.volatile()`,别用)。
// 跨副本安全:宿主只按结构判断(`meta.volatile` / `dict` / `~standard.vendor` / `toJSON()`),
// volatile 引用的协议符号是 `Symbol.for('cosmokit.volatile.write')`,与实例身份无关。
import Schema from "@deepseek-ai/schemastery";

const AccountSchema = Schema.object({
  email: Schema.string().required().description("邮箱地址,如 x@outlook.com"),
  alias: Schema.string().description("友好别名,工具里可用它指代账户"),
  clientId: Schema.string().description(`OAuth client id(默认 Thunderbird 公共: ${DEFAULT_CLIENT_ID})`),
  authority: Schema.string().description(`OAuth authority(默认 ${DEFAULT_AUTHORITY})`),
  scopes: Schema.array(Schema.string()).description("OAuth scope 列表"),
  imapHost: Schema.string().description(`IMAP 服务器(默认 ${DEFAULTS.imapHost})`),
  imapPort: Schema.number().description(`IMAP 端口(默认 ${DEFAULTS.imapPort})`),
  smtpHost: Schema.string().description(`SMTP 服务器(默认 ${DEFAULTS.smtpHost})`),
  smtpPort: Schema.number().description(`SMTP 端口(默认 ${DEFAULTS.smtpPort})`),
  defaultFolder: Schema.string().description(`默认文件夹(默认 ${DEFAULTS.defaultFolder})`),
  // 监控文件夹选项(2026-10-30):留空/缺省 = 只监控 defaultFolder(通常 INBOX);
  // 填了就**只**监控列出的这些(数据隔离:比如只看 INBOX + INBOX/Projects,Junk/其他子文件夹一概不碰)。
  // 文件夹名与 IMAP 一致(层级用 / 分隔)。schema 里必须显式声明:volatile 写入要过这道校验,
  // 缺了它宿主配置页/卡片写的 folders 会被丢弃或拒收。
  folders: Schema.array(Schema.string()).description("监控的文件夹列表(留空=只监控默认文件夹;如 [\"INBOX\",\"INBOX/Projects\"])"),
}).required();

/** 单个运行时字段 → schemastery 叶子。
 *  **字段表(SETTINGS_FIELDS)是唯一事实来源**:配置页的 volatile 节点由它派生,
 *  所以"卡片上能改什么"与"settings.json 能写什么"永远一致;加字段只改一处。 */
function runtimeLeaf(field) {
  switch (field.kind) {
    case "bool": return Schema.boolean().default(field.unset ?? true);
    case "int": {
      let s = Schema.number();
      if (typeof field.min === "number") s = s.min(field.min);
      if (typeof field.max === "number") s = s.max(field.max);
      return s.default(field.unset ?? 0);
    }
    case "mode": return Schema.union(ARCHIVE_MODES).default(field.unset ?? "metadata");
    case "enum": return Schema.union(field.options ?? []).default(field.unset ?? field.options?.[0]);
    case "list": return Schema.array(Schema.string()).default(field.unset ?? []);
    case "str": return Schema.string().default(field.unset ?? "");
    case "hhmm": return Schema.string().default(field.unset ?? "08:00");
    case "quiet": return Schema.string();          // 无默认:未设置时不出现在 volatile 快照里
    default: throw new Error(`SETTINGS_FIELDS 有未知 kind:"${field.kind}"(${field.path})`);
  }
}

/** 由 SETTINGS_FIELDS 的路径建嵌套对象树(leaf 由 runtimeLeaf 给)。
 *  `notify.dailyDigest.at` 这类多级路径要逐级建节点,不能拍平。 */
function buildRuntimeTree(fields) {
  const root = {};
  for (const field of fields) {
    const parts = String(field.path).split(".");
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      node[parts[i]] ??= { __children: {} };
      node = node[parts[i]].__children;
    }
    node[parts[parts.length - 1]] = { __leaf: field };
  }
  const toSchema = (node) => Schema.object(Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, value.__leaf ? runtimeLeaf(value.__leaf) : toSchema(value.__children)]),
  ));
  return toSchema(root);
}

export const Config = Schema.object({
  // ⚠️ **不可加 `.required()`**(M6.10 真机回归,2026-10-28):
  //   Schema 校验的是**部署层 config 本身**,在 apply() 之前执行 ——
  //   它看不到 volatile `runtime.accounts`。一旦标 required,「部署层留空、
  //   账号全放运行层」这种(推荐的)配法会在启动时直接失败:
  //       ValidationError: invalid config: $.accounts missing required value
  //   ⇒ 条目根本没激活("1 entry did not activate")。
  //   真正的「至少一个账号」由 resolveTop() 兜底(lib/config.js:90 抛
  //   "config.accounts 为空,至少配置一个邮箱"),而且它看得到合并后的结果
  //   (runtimeRawOf 先把运行层并进来,index.js:224-231)—— 那才是该报错的地方。
  accounts: Schema.array(AccountSchema).description("邮箱账户列表(部署层;留空则全部账号来自运行层 runtime.accounts)"),
  tokenDir: Schema.string().description("token 文件目录(默认 <DSH_PROFILE_DIR>/mailbox/tokens)"),
  attachDir: Schema.string().description("附件落盘根目录(默认 <DSH_PROFILE_DIR>/mailbox/attachments)"),
  attachMaxBytes: Schema.number().description(`单封邮件附件落盘上限(字节,默认 ${DEFAULTS.attachMaxBytes};填 0 表示不限制)`),
  bodyLimit: Schema.number().description(`正文截断字符数(默认 ${DEFAULTS.bodyLimit})`),
  // 运行层同名字段的部署层入口(两处都写时以运行层为准,见 lib/config.js 的 resolveTop)
  mail: Schema.object({
    bodyLimit: Schema.number().description("正文截断字符数(同顶层 bodyLimit;运行层可覆盖)"),
    attachMaxBytes: Schema.number().description("单封邮件附件落盘上限(字节,0 = 不限)"),
  }).description("收发与内容(可选;通常用运行层设置)"),
  // M4 自更新:更新源。不写则按安装形态自动推导(link 安装没有上游,会如实报 source-install)。
  //   "npm:@scope/name"     —— 从 npm registry 更新
  //   "github:owner/repo"   —— 从 GitHub releases 更新
  update: Schema.object({
    source: Schema.string().description('更新源,如 "npm:@scope/mailbox" 或 "github:owner/repo";留空按安装形态推导'),
  }).description("自更新设置(M4)"),
  // ⚠️ **恰好一个** `.volatile()` 节点(D15):宿主配置页读的就是它,子树 = 可编辑字段全集。
  // schemastery 的硬约束:volatile 必须是固定路径且**不得嵌套**("volatile fields require a fixed
  // object path without an enclosing volatile field"),所以只能标这一个节点,不能逐字段标。
  // 命名空间 = Loader 行 id(= cordis.patch.yml 里那行的 `id: mailbox`),由宿主决定,客户端硬写同一字面量。
  runtime: buildRuntimeTree(SETTINGS_FIELDS)
    .set('accounts', Schema.array(AccountSchema).description("免重启添加的邮箱账号(与部署层账号合并,以 email 为主键;同 email 的运行时层账号覆盖部署层)"))
    .volatile().description("运行时设置(宿主配置页 + mailbox_notify 共同编辑;改完免重启)"),
});

/** 读 volatile 引用:宿主给的是**稳定引用**(`{ get() }`);单测里可能直接给普通对象。 */
export function readRuntime(value) {
  if (value === undefined || value === null) return {};
  if (typeof value.get === "function") {
    try { return value.get() ?? {}; } catch { return {}; }
  }
  return typeof value === "object" ? value : {};
}

/** volatile `runtime` 快照 → `resolveTop()` 认得的形状。
 *  两者键名刻意不同:volatile 用**用户视角**路径(`watcher.pollIntervalSeconds`,
 *  与 SETTINGS_FIELDS 一致),`resolveTop` 用内部扁平键(`pollIntervalSeconds`)。
 *  历史坑见 lib/settings.js:40-43 —— 所以要显式映射,不能盲目展开。 */
export function runtimeToConfigLayer(rt) {
  if (!rt || typeof rt !== "object") return {};
  const out = {};
  if (rt.pollIntervalSeconds !== undefined) out.pollIntervalSeconds = rt.pollIntervalSeconds;
  if (rt.watcher && typeof rt.watcher === "object") {
    const { pollIntervalSeconds, ...rest } = rt.watcher;
    if (Object.keys(rest).length) out.watcher = rest;
    if (pollIntervalSeconds !== undefined && out.pollIntervalSeconds === undefined) out.pollIntervalSeconds = pollIntervalSeconds;
  }
  if (rt.archive && typeof rt.archive === "object") out.archive = rt.archive;
  // 2026-11-30:收发与内容(group `mail`)也进运行层 —— 正文截断/附件上限在调用时现取,能热生效
  if (rt.mail && typeof rt.mail === "object") out.mail = rt.mail;
  if (rt.notify && typeof rt.notify === "object") out.notify = rt.notify;
  if (rt.accounts && Array.isArray(rt.accounts)) out.accounts = rt.accounts;
  return out;
}

/** 日报队列的可读摘要(供 `mailbox_notify status` 回答"为什么没提醒")。
 *  实测场景:测试邮件评分为 0,阈值 60 ⇒ 只进日报、不即时推 —— 用户看不到任何东西,只能靠猜。 */
export function describeDigestQueue(rows = [], threshold = 60) {
  if (!Array.isArray(rows) || rows.length === 0) return "";
  const items = rows.slice(0, 4).map((r) => `uid ${r.uid} score ${r.score}`).join(" · ");
  const more = rows.length > 4 ? ` …共 ${rows.length} 封` : "";
  return `日报队列(低优先,到点合并发送):${items}${more}`
    + ` —— 当前阈值 ${threshold}:评分低于它的邮件**不会即时推**(想立刻收到就调低 notify.importanceThreshold,`
    + `或让邮件带"验证码/安全代码"(+70)之类特征)`;
}

/** Telegram bot token 形状:`<数字>:<35 位左右>`。用于识破"把 token 填进 botId"。 */
const TELEGRAM_TOKEN_RE = /^\d{6,}:[A-Za-z0-9_-]{20,}$/;

/**
 * 浮动栏「点开附件」的预览上限(B9 的姊妹条款)。
 * 面板走 HTTP JSON 传 base64,单封 10 MB 已经是 13 MB 抖动字符串;更大的文件应当
 * 用 `mailbox_read saveAttachments=true` 落盘后用系统应用打开,而不是塞进浏览器内存。
 */
const MAX_ATTACH_PREVIEW = 10 * 1024 * 1024;
export function looksLikeBotToken(value) {
  return TELEGRAM_TOKEN_RE.test(String(value ?? "").trim());
}
/** 回显敏感值时只留头尾(日志/工具输出不该出现完整 token)。 */
export function maskSecret(value) {
  const s = String(value ?? "");
  return s.length <= 12 ? s : `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/** 把插件的 config(**含 volatile 引用**)摊平成 `resolveTop()` 认得的 raw 形状。
 *  volatile 节点用「用户视角」路径(`watcher.pollIntervalSeconds`),resolveTop 用内部扁平键,
 *  所以必须显式映射,不能盲目展开(历史坑见 lib/settings.js:40-43)。
 *
 * accounts 合并策略:部署层 `config.accounts` 与运行时层 `runtime.accounts` 以 email 为主键合并,
 * 运行时层同 email 的账号覆盖部署层,其余部署层账号保留。这样用户在配置页免重启添加的账号
 * 会与部署层账号并存,下一轮 watcher 即可抓取。 */
export function runtimeRawOf(pluginConfig) {
  const cfg = pluginConfig ?? {};
  const raw = { ...cfg, ...runtimeToConfigLayer(readRuntime(cfg.runtime)) };
  const deployed = Array.isArray(cfg.accounts) ? cfg.accounts : [];
  const runtime = Array.isArray(raw.accounts) ? raw.accounts : [];
  const byEmail = new Map();
  for (const a of deployed) byEmail.set(String(a.email), a);
  for (const a of runtime) byEmail.set(String(a.email), a);
  raw.accounts = byEmail.size ? [...byEmail.values()] : undefined;
  return raw;
}

/** 重新计算「生效配置」的**唯一入口**:摊平 volatile 层 → `resolveTop` → 叠 settings.json。
 *  ⚠️ 不要用 `applySettings(top, …)` 代替:`applySettings` 只叠 settings.json
 *  (`lib/settings.js:312-330`,它对 rawConfig 只做「来源标注」,不写值)——
 *  volatile 引用里的新值必须先过 `resolveTop` 才会进来。
 *  2026-10-16 真机 bug:改动前卡片改了 botId、内存 top 不变,日志只报「热应用 0 项」。 */
export function buildTop(pluginConfig, settings = {}) {
  const raw = runtimeRawOf(pluginConfig);
  return applySettings(resolveTop(raw), settings, raw);
}

// 待完成设备码流的暂存目录(工具两段式)。
function pendingDir() {
  const profileDir = process.env.DSH_PROFILE_DIR
    ?? path.join(process.env.DSH_HOME ?? path.join(process.env.HOME ?? "", ".dsh"), "profiles", process.env.DSH_PROFILE ?? "desktop");
  const dir = path.join(profileDir, "mailbox", "pending");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function pendingPath(alias) {
  return path.join(pendingDir(), `${String(alias).replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

// ---- 输出:文本 + 可选结构化字段 ----
function textOutput(extraProps) {
  return {
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        text: { type: "string" },
        ...(extraProps ?? {}),
      },
    },
    render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
  };
}

function apply(ctx, config) {
  // ---- 三个来源合成一份「生效配置」 ----
  //  ① cordis 行 config(patch 手写:accounts/tokenDir/主机端口…)
  //  ② volatile `runtime`(宿主配置页写的;D15 —— 免重启)
  //  ③ settings.json(M3.3 私有层;M6.1 起降级为一次性迁移源)
  //  ①②由 runtimeRawOf 摊平后过 resolveTop;③由 applySettings 在之后叠加。
  //  ⚠️ 统一走 buildTop():早期版本在这里用 applySettings(top,…) 重算,volatile 新值进不来。
  const rawConfig = () => runtimeRawOf(config);

  let top;
  try {
    top = resolveTop(rawConfig());
  } catch (err) {
    // config 不合法时仍要注册「一个」工具让用户知道问题
    ctx.tools.register(defineTool({
      name: "mailbox_auth",
      description: "个人邮箱授权。当前 config 无法解析,先修复配置。",
      parameters: {},
      output: textOutput(),
      async execute() {
        return { text: `config 错误: ${err.message}` };
      },
    }));
    return () => {};
  }

  const single = top.accounts.length === 1;
  const accountParam = {
    type: "string",
    required: !single,
    description: single ? `唯一账户 ${top.accounts[0].alias}(自动使用)` : "账户 alias 或 email",
  };

  // ---- 早期日志出口 ----
  // logger(<dataDir>/mailbox.log)要到开库前后才建,但设置层/配置层在此之前就要记账。
  // log0 先打到 console(桌面版 stdout 不落盘,所以真正重要的行之后会由 log 重记一遍)。
  let log0 = (level, msg) => { try { (level === "error" ? console.error : console.log)(`[mailbox:${level}] ${msg}`); } catch { /* ignore */ } };

  // ---- 读宿主服务的公共姿势 ----
  // **必须**用 ctx.get(name):直接访问未注入的服务属性会抛
  //   `cannot get property "dshIm" without inject`
  // —— M2 首次真机启动就是死在这一行(而且当时没有日志,只能靠读库反推)。
  // 位置说明:定义在设置层之前,因为 M6.1 的 settings.json→宿主迁移(在 ctx.inject 回调里)
  // 也要用 probe;放在后面会踩 const 的 TDZ。
  const probe = (c, name) => {
    try {
      if (typeof c?.get === "function") return c.get(name) ?? null;  // cordis 官方:未提供时返回 undefined
      return c?.[name] ?? null;                                      // 兜底:非 cordis 上下文
    } catch { return null; }
  };
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}超时(${ms}ms)`)), ms)),
  ]);

  // ---- 运行时设置层(M3.3 · ROADMAP §2.3 阶段一) ----
  // 分层优先级:settings.json(用户,免重启) > cordis config(部署层,要重启) > DEFAULTS。
  // 这一层存在的理由:此前 notify.botId/targetId 只能写在 cordis.patch.yml,
  // 用户每改一个字都要重启 DSH —— 整个通知渠道就是卡在这里。
  const settingsStore = new SettingsStore(path.join(top.dataDir, "settings.json"));
  settingsStore.load();
  if (settingsStore.lastError) log0("warn", settingsStore.lastError);

  let layer = buildTop(config, settingsStore.get());
  top = layer.top;

  // ---- 宿主配置页适配层(M6.1) ----
  // 懒取服务:settings 可能比 apply() 晚就绪,所以传 getter 而不是快照。
  const hostSettings = createHostSettings({ getService: () => probe(ctx, "settings"), log: log0 });
  /** 宿主层是否**真的在服务本命名空间**(服务在 ≠ 本行被服务:mailbox 行没插进组合时是后者)。 */
  const hostState = () => {
    if (!hostSettings.available()) return { ok: false, reason: "no-settings-service" };
    return hostSettings.read();
  };

  /** 深合并(只用于把不同层拼成「用户视角的一份值」,不写回任何对象)。 */
  const deepAssign = (dst, src) => {
    for (const [k, v] of Object.entries(src ?? {})) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        if (!dst[k] || typeof dst[k] !== "object" || Array.isArray(dst[k])) dst[k] = {};
        deepAssign(dst[k], v);
      } else dst[k] = v;
    }
    return dst;
  };

  /** **生效的用户层**(宿主 volatile 子树 ⊕ settings.json 过渡层),只保留已知字段。
   *  与卡片里看到的是同一份来源,正是 M6.1 要消灭「页面改了、工具显示另一个值」的那份值。 */
  const effectiveSettings = () => {
    const merged = {};
    const st = hostState();
    if (st.ok) deepAssign(merged, st.runtime);
    deepAssign(merged, settingsStore.get());
    const n = normalizeSettings(merged, { lenient: true });
    return n.ok ? n.value : merged;
  };

  /** 每字段「谁说了算」,与**实际生效顺序**一致:
   *  settings.json(过渡) > 宿主配置页 > cordis 部署层 > 默认值。
   *  ⚠️ 不能直接用 layer.sources:它只认 settings/config/default,
   *  会把「用户刚在配置页改的值」标成 config,让用户以为没保存成功。 */
  const currentSources = () => {
    const st = hostState();
    return resolveSources({
      hostRuntime: st.ok ? st.user : {},
      fileLayer: settingsStore.get(),
      deploymentConfig: config ?? {},
    });
  };

  /**
   * M6.1:运行时设置的**唯一写入口**。
   *   · 宿主配置页在场且服务本命名空间 → 写宿主(唯一真相,改完免重启);
   *   · 否则退回 `settings.json`(精简组合/headless 没有配置页,私有层仍是唯一可行方案)。
   * 宿主写入失败(含 revision 冲突)**绝不回退写文件**:那会当场制造第二份真相,
   * 正是 M6.1 要消灭的东西。宁可让用户重试。
   */
  const persistSettings = async (section, { mode = "merge" } = {}) => {
    const st = hostState();
    if (st.ok) {
      const r = mode === "replace" ? await hostSettings.reset() : await hostSettings.update(section);
      if (r.ok) return { ok: true, via: "host" };
      return { ok: false, via: "host", reason: r.reason, error: r.error, conflict: !!r.conflict };
    }
    if (settingsStore.importedTo) {
      return {
        ok: false, via: "host", reason: "migrated",
        error: `settings.json 已迁移到宿主配置页(${settingsStore.importedTo}),但宿主 settings 服务当前不可用(${st.reason})`,
      };
    }
    const r = mode === "replace" ? settingsStore.reset() : settingsStore.update(section);
    if (!r.ok) return { ok: false, via: "file", reason: "invalid", error: r.error };
    return { ok: true, via: "file" };
  };

  // ============== 配置页免重启账号管理(与 M6.1 宿主配置页共享 runtime 节点) ==============

  /** 配置页:免重启添加/更新一个邮箱账号。写入运行时层 volatile `runtime.accounts`,
   *  与部署层 `config.accounts` 以 email 为主键合并,运行时层同 email 的覆盖部署层。
   *  写入后触发 loader/volatile-update → applySettingsChange → watcher 热更新账号列表。 */
  const persistAccounts = async (account) => {
    if (!account || !account.email) return { ok: false, reason: "missing-email" };
    const acc = {
      email: String(account.email).trim(),
      alias: String(account.alias ?? account.email).trim(),
      clientId: String(account.clientId ?? DEFAULT_CLIENT_ID),
      authority: String(account.authority ?? DEFAULT_AUTHORITY).replace(/\/+$/, ""),
      scopes: Array.isArray(account.scopes) && account.scopes.length ? account.scopes : DEFAULT_SCOPES,
      imapHost: String(account.imapHost ?? DEFAULTS.imapHost),
      imapPort: Number(account.imapPort ?? DEFAULTS.imapPort) || DEFAULTS.imapPort,
      smtpHost: String(account.smtpHost ?? DEFAULTS.smtpHost),
      smtpPort: Number(account.smtpPort ?? DEFAULTS.smtpPort) || DEFAULTS.smtpPort,
      defaultFolder: String(account.defaultFolder ?? DEFAULTS.defaultFolder),
      // 监控文件夹(2026-10-30):只在请求**带了**这个字段时才覆盖 ——
      // 旧表单/旧调用方没传 folders 时,不能把它抹掉(否则"改个别名"顺手把监控范围重置回默认)。
      // 2026-10-30 需求:落库前按大小写不敏感去重(保留首个书写形式),防止 INBOX/inbox 双轮询。
      ...(Array.isArray(account.folders)
        ? { folders: dedupeFolders(account.folders) }
        : {}),
    };
    if (!acc.email) return { ok: false, reason: "missing-email" };

    const st = hostState();
    const currentRuntime = st.ok ? st.runtime : {};
    const runtimeAccounts = Array.isArray(currentRuntime.accounts) ? [...currentRuntime.accounts] : [];
    const byEmail = new Map(runtimeAccounts.map((a) => [a.email, a]));
    // 请求没带 folders 且运行层里已有该账号 → 沿用旧值(同上:保住已配置的监控范围)
    if (!Array.isArray(account.folders) && Array.isArray(byEmail.get(acc.email)?.folders)) {
      acc.folders = byEmail.get(acc.email).folders;
    }
    byEmail.set(acc.email, acc);
    const nextAccounts = [...byEmail.values()];

    if (st.ok) {
      // ⚠️ 传**裸 section**,别再包 runtime: —— 适配器 update() 内部会做 toFormShape()
      //    包装,多包一层会写成 {runtime:{runtime:{accounts}}}:账号落进没人读的路径,
      //    响应却还是 ok:true(2026-10-17 离线端到端测试抓到的第二个真机坑)。
      const r = await hostSettings.update({ accounts: nextAccounts });
      if (!r.ok) return { ok: false, via: "host", reason: r.reason, error: r.error, conflict: !!r.conflict };
      await new Promise((res) => setTimeout(res, 0));
      applySettingsChange();
      return { ok: true, via: "host" };
    }
    if (settingsStore.importedTo) {
      return {
        ok: false, via: "host", reason: "migrated",
        error: `settings.json 已迁移到宿主配置页(${settingsStore.importedTo}),但宿主 settings 服务当前不可用(${st.reason})`,
      };
    }
    const r = settingsStore.update({ accounts: nextAccounts });
    if (!r.ok) return { ok: false, via: "file", reason: "invalid", error: r.error };
    applySettingsChange();
    return { ok: true, via: "file" };
  };

  /** 当前**运行时层**(volatile `runtime.accounts`)的账号;宿主不可用时退回 settings.json 过渡层。
   *  删除账号只动这一层 —— 部署层(cordis.patch.yml)那份删不掉,因为生效账号是并集
   *  (runtimeRawOf),少写一份运行时副本也去不掉部署层那一份。 */
  const runtimeAccountsNow = () => {
    const st = hostState();
    if (st.ok) return Array.isArray(st.runtime?.accounts) ? st.runtime.accounts : [];
    const file = settingsStore.get();
    return Array.isArray(file?.accounts) ? file.accounts : [];
  };

  /** 配置页:替换整个运行时层账号列表(用于删除账号)。写入后热应用,watcher 下一轮用新列表。 */
  const replaceRuntimeAccounts = async (accounts) => {
    const st = hostState();
    if (!st.ok) {
      return { ok: false, via: "host", reason: "no-settings-service" };
    }
    // 同 persistAccounts:传裸 section,适配器负责包 runtime —— 双重包装会让删除"假成功"
    const r = await hostSettings.update({ accounts });
    if (!r.ok) return { ok: false, via: "host", reason: r.reason, error: r.error, conflict: !!r.conflict };
    await new Promise((res) => setTimeout(res, 0));
    applySettingsChange();
    return { ok: true, via: "host" };
  };

  /** 配置页:账号 token 授权状态(哪些已授权,哪些还没,用于账号列表显示)。 */
  const accountTokenStatus = () => {
    try { return tokenStatus(top); } catch { return []; }
  };

  /** 配置页:为指定账号发起 OAuth2 设备码流(返回 userCode + 微软验证链接)。 */
  const authDevice = async (email) => {
    const acc = pickAccount(top, email);
    if (!acc) return { ok: false, reason: `unknown-account:${email}` };
    const r = await deviceCodeStart(acc);
    fs.writeFileSync(pendingPath(acc.alias), JSON.stringify({
      deviceCode: r.state.deviceCode, deviceCodeAccount: acc.email,
      clientId: acc.clientId, authority: acc.authority, scopes: acc.scopes,
      userCode: r.userCode, startedAt: Date.now(),
    }, null, 2));
    return { ok: true, userCode: r.userCode, verificationUri: r.verificationUri, expires: r.expires };
  };

  /** 配置页:完成 OAuth2 设备码流,写入本地 token。 */
  const authComplete = async (email) => {
    const acc = pickAccount(top, email) ?? top.accounts[0];
    const p = pendingPath(acc.alias);
    if (!fs.existsSync(p)) return { ok: false, reason: `no-pending:${acc.alias}` };
    const st = JSON.parse(fs.readFileSync(p, "utf8"));
    const res = await deviceCodePoll(st);
    if (!res.ok) {
      if (res.reason === "expired") fs.unlinkSync(p);
      return { ok: false, reason: res.reason, detail: res.detail };
    }
    fs.unlinkSync(p);
    writeToken(top, { email: st.deviceCodeAccount, clientId: st.clientId }, res);
    return { ok: true, email: st.deviceCodeAccount };
  };

  /** 写入目标 → 用户可读的一句话(让用户知道值到底落到哪)。 */
  const writeTargetText = (via) => (via === "host"
    ? `宿主配置页(命名空间 ${MAILBOX_NS},落 profile 的 cordis.patch.yml)`
    : `settings.json(${settingsStore.file})`);

  /** 宿主写入是异步提交进 volatile 引用的:等一拍再算 diff,
   *  避免「刚保存成功,日志却说热应用 0 项」这种自相矛盾的反馈(2026-10-16 真机踩过)。 */
  const settleTick = () => new Promise((r) => setTimeout(r, 0));
  const applyAfterWrite = async (via) => {
    let applied = applySettingsChange();
    if (via === "host" && !applied.diff.length) { await settleTick(); applied = applySettingsChange(); }
    return applied;
  };

  /** 写失败 → 一句能行动的话(冲突 / 服务不可用 / 已迁移,话术必须不同,否则用户只能猜)。 */
  const writeFailure = (w) => {
    if (w.conflict) {
      return "宿主拒绝了这次写入(revision 冲突:配置页或另一个入口刚改过同一字段)。"
        + "请先用 action=status 重新读取,再重试 —— 你的改动**没有**被写入,也**没有**退化成第二份配置文件(那正是 M6.1 要消灭的)。";
    }
    if (w.reason === "migrated") return w.error;
    if (w.reason === "invalid") return `设置未写入: ${w.error}`;
    return `写入失败(${w.reason ?? "error"}): ${w.error ?? "(无细节)"}`;
  };

  /** 设置变更 → 重算分层 + 热应用到运行中的 watcher/notifier/通道缓存。
   *  返回 { diff, sources };调用方负责把结果讲给用户听。
   *  每次都用 rawConfig() **重新读 volatile 引用** —— 宿主提交保存在同一个引用对象里,
   *  引用是不变的,里面的快照会变(get() 每次拿当前值)。 */
  const settingsListeners = [];
  let watcherRef = null;
  /** watcher 的**活**状态(桥与 status 都要看:为什么没在跑、有几个文件夹、是不是暂停了)。 */
  let storeRef = null;
  /** 归档库只开一次(同一个 promise):watcher 与 M4/M5 工具共用同一份连接。
   *  ⚠️ 必须**不依赖 watcher.enabled** —— 关掉轮询也要能查归档、打标签、存事实。 */
  let storePromise = null;
  const ensureStore = () => {
    if (!storePromise) {
      storePromise = openStore({ dir: top.storeDir, ...modeFlags(top.archive.mode) })
        .then((s) => {
          storeRef = s;
          log("info", `归档库就绪:${s.dbPath}(模式 ${top.archive.mode},schema v${s.schemaVersion})`);
          return s;
        })
        .catch((e) => { storePromise = null; throw e; });   // 失败可重试
    }
    return storePromise;
  };
  const watcherStateRef = { running: false, locked: false, paused: false, reason: "watcher 尚未启动", folders: 0 };

  /** 上一次检查的对外视图。桥(M6.3)、浮动栏(M6.4)、mailbox_stats 共用一份口径,
   *  免得三处各算一遍「抓了几封」算出三个数。 */
  const lastCheckView = () => {
    const t = watcherRef?.lastTick;
    if (!t) return null;
    const results = Array.isArray(t.results) ? t.results : [];
    return {
      at: t.now ?? null,
      fetched: results.reduce((n, r) => n + (r?.fetched ?? 0), 0),
      failures: t.failures ?? 0,
      folders: t.total ?? results.length,
      nextDelaySeconds: Math.round((t.nextDelayMs ?? 0) / 1000),
      paused: t.paused === true,
    };
  };

  // ---- M4/M5 工具依赖 ----
  // 用「取值函数」而不是快照:`top` 会被热应用替换,`log` 在 apply 后半段才生成
  // (这里直接用 log 会撞 TDZ),所以全部延迟到 execute 时才读。
  const m4Deps = {
    top: () => top,
    ensureStore,
    reindex: async () => reindexArchive(await ensureStore(), { log: (level, msg) => log(level, msg) }),
    watcherState: () => watcherStateRef,
    lastCheck: lastCheckView,
    /** 按需刷新服务器已读状态(mailbox_stats action=sync_seen);watcher 未起来 → 返回 null 由工具层解释 */
    syncSeen: async (opts) => {
      const w = watcherRef;
      if (!w || typeof w.syncStateNow !== "function") return null;
      return w.syncStateNow(opts ?? {});
    },
    // M7:语义工作器(延迟取值,LlmWorker 在 log 之后才建立)
    llm: () => llmWorker,
    now: () => Date.now(),
    log: (level, msg) => log(level, msg),
    /** 联网写操作(标记/移动)统一入口:连接 → 选中文件夹 → 跑 → 关连接。 */
    withClient: async (alias, folder, fn) => {
      const acc = pickAccount(top, alias) ?? top.accounts[0];
      const token = await getAccessToken(top, acc);
      const client = new ImapClient(acc, token);
      await client.connect();
      try {
        await client.open(folder || acc.defaultFolder);
        return await fn(client, acc);
      } finally { client.close(); }
    },
  };
  const applySettingsChange = () => {
    const before = top;
    // ⚠️ 必须走 buildTop(内部先 resolveTop 再叠 settings.json):
    //    只调 applySettings(before, …) 是**错的** —— 它只叠 settings.json,
    //    不会把 volatile 引用里的新值带进来。2026-10-16 真机暴露:日志报"热应用 0 项",
    //    卡片里改了 botId 但内存里的 top 没变(要重启才生效)。
    const after = buildTop(config, settingsStore.get());
    top = after.top;
    const diff = diffLive(before, top);
    // 账号列表/监控范围变化(增删 email 或改 folders):让 watcher 下一轮用新列表,不用重启
    const accountsChanged = accountsSig(before.accounts) !== accountsSig(top.accounts);
    for (const fn of settingsListeners) {
      try { fn(diff, top); } catch (e) { log0("warn", `运行时设置热应用失败: ${e?.message ?? e}`); }
    }
    // archive.mode 要同步改存储开关;其余 watcher 字段交给 applyRuntimeSettings
    if (watcherRef) {
      try { watcherRef.applyRuntimeSettings(diff); }
      catch (e) { log0("warn", `watcher 应用运行时设置失败: ${e?.message ?? e}`); }
      if (accountsChanged && typeof watcherRef.setAccounts === "function") {
        watcherRef.setAccounts(top.accounts);
        log("info", `watcher 账号列表/监控文件夹已热更新(${top.accounts.length} 个账号)`);
      }
      // 桥/浮动栏看到的状态也要跟着变(否则关掉开关后浮动栏还显示"运行中")
      watcherStateRef.paused = watcherRef.paused === true;
      watcherStateRef.reason = watcherStateRef.paused
        ? "watcher 已暂停(watcher.enabled=false)"
        : (watcherStateRef.locked ? null : watcherStateRef.reason);
    }
    return { diff, sources: after.sources };
  };

  /** 账号身份签名(email + 生效监控文件夹),用于判断 accounts 是否变化。
   *  2026-10-30 起含 folders:只改监控文件夹(不动 email)也要触发 setAccounts 热应用,
   *  否则用户改完文件夹要重启才生效。文件夹取与 tick 相同的归一化口径
   *  (folders 非空用 folders,否则 defaultFolder),两处口径不一致会出现"变了却没热应用"。 */
  function accountsSig(accounts) {
    return (accounts ?? [])
      .map((a) => `${a.email}[${(Array.isArray(a.folders) && a.folders.length ? a.folders : [a.defaultFolder]).join("|")}]`)
      .sort()
      .join(",");
  }

  // ---- 宿主配置页的保存怎么进来(M6.0) ----
  // 宿主把卡片里的保存提交进 volatile 引用后,会 emit **fiber 作用域**的
  // `loader/volatile-update`(cordis-plugin-loader src/config/entry.ts:189),且**不重挂 fiber**。
  // 监听它 → 重算分层 + 热应用,就是"改完立即生效"。
  // 拿不到事件总线(旧宿主/单测)也不影响正确性:下一次 readRuntime() 一样是新值。
  const onVolatileUpdate = () => {
    try {
      const { diff } = applySettingsChange();
      log0("info", `宿主配置页更新已热应用(${diff.length} 项)`);
    } catch (e) {
      log0("warn", `宿主配置页更新热应用失败: ${e?.message ?? e}`);
    }
  };
  try { if (typeof ctx.on === "function") ctx.on("loader/volatile-update", onVolatileUpdate); }
  catch { /* 事件总线不可用 → 静默(下轮读取仍生效) */ }

  // 声明"自带页面":dsh-settings 的 configure({auto:false}) —— 避免宿主再生成一份自动表单。
  // settings 服务缺席(headless/精简组合)时整段跳过,不影响工具与 watcher。
  //
  // M6.1:这里同时做 **settings.json → 宿主配置页的一次性迁移**(D15)。
  //   为什么必须是"一次性":两份可写真相必然漂移。迁移**成功后才**改名留档;
  //   失败(或宿主没服务本命名空间)就保留文件继续兜底 —— 绝不删用户数据。
  try {
    if (typeof ctx.inject === "function") {
      void Promise.resolve(ctx.inject(["settings"], async (sctx) => {
        try {
          if (typeof sctx.effect === "function") sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber));
          else sctx.settings.configure({ auto: false }, ctx.fiber);
        } catch (e) { log0("warn", `声明自带配置页失败: ${e?.message ?? e}`); }
        try {
          const legacyFile = settingsStore.file;
          if (!settingsStore.importedTo && legacyFile && fs.existsSync(legacyFile)) {
            const m = await migrateLegacyFile({
              host: hostSettings,
              file: legacyFile,
              legacyValue: settingsStore.get(),
              log: log0,
            });
            if (m.ok) {
              // 关键:内存层必须立刻清空。否则本进程内 settings.json 仍然压住同名字段,
              // "迁移完还是旧值"——用户会以为页面里的修改没生效。
              settingsStore.markImported(m.renamedTo);
              const applied = applySettingsChange();
              log0("info", `settings.json 迁移完成(${m.reason}),热应用 ${applied.diff.length} 项`);
            }
          }
        } catch (e) { log0("warn", `settings.json 迁移异常(已忽略): ${e?.message ?? e}`); }
      })).catch(() => { /* 没有 settings 服务 */ });
    }
  } catch { /* 同上 */ }

  // ---- mailbox_auth: 设备码授权 / 状态 / 登出 ----
  const authDispose = ctx.tools.register(defineTool({
    name: "mailbox_auth",
    description:
      "个人邮箱 OAuth2 授权管理。action=device: 发起设备码流,返回 microsoft.com 链接和验证码,交给用户;用户完成后调用 action=complete 领取 token。action=status: 各账户 token 新鲜度。action=signout: 删除本地 token。",
    parameters: {
      action: { type: "string", required: true, enum: ["device", "complete", "status", "signout"], description: "操作" },
      account: accountParam,
    },
    output: textOutput({
      userCode: { type: "string" },
      verificationUri: { type: "string" },
      statuses: { type: "array", items: { type: "object", additionalProperties: true } },
    }),
    async execute(args) {
      switch (args.action) {
        case "device": {
          const acc = pickAccount(top, args.account);
          const r = await deviceCodeStart(acc);
          fs.writeFileSync(pendingPath(acc.alias), JSON.stringify({
            deviceCode: r.state.deviceCode, deviceCodeAccount: acc.email,
            clientId: acc.clientId, authority: acc.authority, scopes: acc.scopes,
            userCode: r.userCode, startedAt: Date.now(),
          }, null, 2));
          return {
            text:
              `授权 ${acc.email}:\n` +
              `1. 打开 ${r.verificationUri}\n` +
              `2. 输入验证码 ${r.userCode}(约 ${r.expires} 秒内有效)\n` +
              `完成后调用 mailbox_auth(action="complete") 领取 token。`,
            userCode: r.userCode,
            verificationUri: r.verificationUri,
          };
        }
        case "complete": {
          const acc = pickAccount(top, args.account) ?? top.accounts[0];
          const p = pendingPath(acc.alias);
          if (!fs.existsSync(p)) return { text: `没有进行中的设备码流;先调用 action=device(${acc.alias})` };
          const st = JSON.parse(fs.readFileSync(p, "utf8"));
          const res = await deviceCodePoll(st);
          if (!res.ok) {
            if (res.reason === "pending" || res.reason === "slow_down") {
              return { text: `用户尚未完成授权(或服务器要求降速)。稍后重试 action=complete。${res.reason === "slow_down" ? " 已自动等待。" : ""}` };
            }
            if (res.reason === "expired") fs.unlinkSync(p);
            return { text: `授权${res.reason === "declined" ? "被拒绝" : "已过期"}: ${res.reason}${res.detail ? " " + JSON.stringify(res.detail) : ""}。可重新 action=device。` };
          }
          fs.unlinkSync(p);
          writeToken(top, { email: st.deviceCodeAccount, clientId: st.clientId }, res);
          return { text: `${st.deviceCodeAccount} 授权成功,token 已保存。` };
        }
        case "status": {
          const sts = tokenStatus(top);
          // 「方便拿到 token」的最后一公里:状态里直接给出 token 文件路径。
          // 原文只有本地 JSON 这一个来源(工具不回显 access_token,防止泄漏进对话上下文),
          // 不告诉路径的话,用户只能翻文档才知道文件在哪(2026-10-17 用户反馈)。
          return {
            text: sts.map((s) =>
              s.authorized
                ? `${s.alias}(${s.email}): ${s.expired ? "已过期,需刷新" : `有效(余 ${Math.round(s.remainSeconds / 60)} 分钟)`}`
                : `${s.alias}(${s.email}): 未授权`
            ).join("\n")
              + `\ntoken 目录:${top.tokenDir}(每账号一个 JSON:access_token/refresh_token/expires_at;access_token 只存文件,不经工具回显)`
              + `\n${sts.map((s) => `${s.alias} → ${path.join(top.tokenDir, tokenSlug(s.email))}`).join("\n")}`,
            statuses: sts.map((s) => ({ ...s, tokenFile: path.join(top.tokenDir, tokenSlug(s.email)) })),
          };
        }
        case "signout": {
          const sacc = pickAccount(top, args.account);
          deleteToken(top, sacc);
          return { text: `${sacc.email} 本地 token 已删除。` };
        }
      }
    },
  }));

  // ---- mailbox_folders ----
  const foldersDispose = ctx.tools.register(defineTool({
    name: "mailbox_folders",
    description: "列出账户的 IMAP 文件夹(名称/标志),并对每个文件夹取 MESSAGES/UNSEEN/UIDVALIDITY。只读。",
    parameters: {
      account: accountParam,
    },
    output: textOutput({ count: { type: "number" }, folders: { type: "array", items: { type: "object", additionalProperties: true } } }),
    async execute(args) {
      const acc = pickAccount(top, args.account);
      const token = await getAccessToken(top, acc);
      const client = new ImapClient(acc, token);
      await client.connect();
      try {
        const folders = await client.listFolders();
        const withInfo = [];
        for (const f of folders) {
          let st = {};
          try { st = await client.status(f.name); } catch { /* 部分文件夹可能不允许 STATUS */ }
          withInfo.push({ name: f.name, flags: f.flags, ...st });
        }
        return {
          text: withInfo.map((f) =>
            `${f.name} [${(f.flags ?? []).join(",")}] 共 ${f.messages ?? "?"} 封,未读 ${f.unseen ?? "?"},UIDVALIDITY ${f.uidvalidity ?? "?"}`).join("\n"),
          count: withInfo.length,
          folders: withInfo,
        };
      } finally { client.close(); }
    },
  }));

  // ---- mailbox_resync(2026-10-31)----
  const resyncDispose = ctx.tools.register(defineTool({
    name: "mailbox_resync",
    description: "重置账户(可选单文件夹)的同步水位并回填历史:下一轮轮询起把监控文件夹的全部邮件抓进本地库,≤重置时刻水位的邮件只入库不通知。用于让本地归档与邮箱内容保持一致。online 模式不落库,只重置水位。",
    parameters: {
      account: accountParam,
      folder: { type: "string", description: "只重置这一个文件夹(大小写不敏感);缺省 = 该账户全部已跟踪文件夹" },
    },
    output: textOutput({ count: { type: "number" }, reset: { type: "array", items: { type: "object", additionalProperties: true } } }),
    async execute(args) {
      const acc = pickAccount(top, args.account);
      const store = await ensureStore();
      const out = store.resetSyncState({ account: acc.email, folder: args.folder });
      log("info", `[${acc.email}] mailbox_resync: ${out.reset.map((r) => `${r.folder}(≤${r.mark})`).join(", ") || "(无已跟踪文件夹)"}`);
      return {
        text: out.reset.length
          ? `已重置 ${out.reset.length} 个文件夹的水位,下一轮轮询起回填历史:\n` +
            out.reset.map((r) => `- ${r.folder}:截止标记 uid≤${r.mark}(只入库不通知)`).join("\n") +
            `\n(每轮最多 ${Math.round(top.maxMessagesPerCycle ?? 20)} 封,分多轮补完;可在浮动栏/归档里看到进度)`
          : "该账户还没有已跟踪的文件夹(watcher 还没跑过第一轮),无需回填。",
        count: out.reset.length,
        reset: out.reset,
      };
    },
  }));

  // ---- mailbox_list ----
  const listDispose = ctx.tools.register(defineTool({
    name: "mailbox_list",
    description: "列文件夹里最近的邮件信封(主题/发件人/日期/已读)。默认 INBOX、最近 25 封。unreadOnly=true 只列未读;since/until 为 ISO 日期。只读。",
    parameters: {
      account: accountParam,
      folder: { type: "string", description: `默认 ${DEFAULTS.defaultFolder}` },
      limit: { type: "number", description: "最多列多少封,默认 25,上限 100" },
      unreadOnly: { type: "boolean", description: "只列未读" },
      since: { type: "string", description: "起始日期(ISO 8601,含当日)" },
      until: { type: "string", description: "截止日期(ISO 8601,不含当日)" },
    },
    output: textOutput({ total: { type: "number" }, mail: { type: "array", items: { type: "object", additionalProperties: true } } }),
    async execute(args) {
      const acc = pickAccount(top, args.account);
      const limit = Math.min(Math.max(parseInt(args.limit ?? 25, 10) || 25, 1), 100);
      const token = await getAccessToken(top, acc);
      const client = new ImapClient(acc, token);
      await client.connect();
      try {
        await client.open(args.folder || acc.defaultFolder);
        const uids = await client.uidSearch({
          unseen: args.unreadOnly ? true : undefined,
          since: args.since, until: args.until,
        });
        // 取最近的 limit 封:uids 升序,取尾部
        const slice = uids.slice(-limit).reverse();
        const envs = await client.fetchEnvelopes(slice);
        return {
          text: envs.map((e) =>
            e.error
              ? `uid=${e.uid} 取信封失败: ${e.error}`
              : `${e.seen ? "已读" : "未读"} uid=${e.uid} [${e.date ?? "?"}] ${e.from ?? "?"} | ${e.subject ?? "(无主题)"}`).join("\n") || "没有匹配邮件",
          total: uids.length,
          mail: envs,
        };
      } finally { client.close(); }
    },
  }));

  // ---- mailbox_read ----
  const readDispose = ctx.tools.register(defineTool({
    name: "mailbox_read",
    description: `读一封邮件的完整正文(截断 ${DEFAULTS.bodyLimit} 字符)与附件清单;saveAttachments=true 时把附件落到 attachDir。默认只读(**不**改服务器已读状态):只在列表/摘要里扫一眼不该把邮件变已读。\n` +
      `用户**明确要求查看某封邮件的内容/详情**时(例如"看看这封信说了什么""把验证码读出来"),应传 markSeen=true —— 这等于承认"我读了它",会把该封在服务器上标为已读,其他客户端也会同步看到已读;仅做筛选、摘要、批量处理时保持默认 false。`,
    parameters: {
      account: accountParam,
      uid: { type: "number", required: true, description: "邮件 uid(来自 mailbox_list/mailbox_search)" },
      folder: { type: "string", description: "邮件所在文件夹" },
      saveAttachments: { type: "boolean", description: "是否把附件写到本地(默认 false)" },
      markSeen: { type: "boolean", description: "读完是否标为已读(默认 false;开了就不会每次只读都改状态)" },
    },
    output: textOutput({
      uid: { type: "number" },
      subject: { type: "string" },
      from: { type: "string" },
      date: { type: "string" },
      messageId: { type: "string" },
      markedSeen: { type: "boolean" },
      attachments: { type: "array", items: { type: "object", additionalProperties: true } },
      saved: { type: "array", items: { type: "object", additionalProperties: true } },
    }),
    async execute(args) {
      const acc = pickAccount(top, args.account);
      const token = await getAccessToken(top, acc);
      const client = new ImapClient(acc, token);
      await client.connect();
      try {
        await client.open(args.folder || acc.defaultFolder);
        const raw = await client.fetchFull(args.uid);
        const parsed = parseMime(raw);
        const body = parsed.bodyText.slice(0, top.bodyLimit);
        const truncated = parsed.bodyText.length > top.bodyLimit;
        // 验证码直接提到抬头(2026-11-26):正文里 2FA 码常在第 300+ 字,用户不想翻
        const otp = digestLib.extractCode(digestLib.cleanText(parsed.bodyText), { subject: parsed.subject ?? "" });
        const otpLine = otp?.code
          ? `🔑 验证码 ${otp.code}${otp.ttlMinutes ? `(${otp.ttlMinutes} 分钟内有效)` : ""}\n`
          : "";
        let saved = [];
        if (args.saveAttachments && parsed.attachments.length) {
          // 只回清单(name/path/size/status):payload 是 Buffer,带进工具输出会变成
          // "value is not lossless JSON"(2026-11-30 真机踩到)
          saved = saveAttachments(parsed.attachments, top.attachDir, args.uid, { maxBytes: top.attachMaxBytes })
            .map((m) => ({ name: m.name, path: m.path, size: m.size, status: m.status }));
        }
        // 超上限的附件要明说,别让用户以为都存下来了
        const oversize = saved.filter((m) => m.status === "too-large");
        const savedLine = saved.length
          ? `\n已保存附件 ${saved.length - oversize.length}/${saved.length} 个到 ${path.dirname(saved[0].path)}` +
            (oversize.length ? `;跳过 ${oversize.length} 个(超过单封 ${Math.round((top.attachMaxBytes ?? 0) / 1024 / 1024)} MB 上限):` +
              oversize.map((m) => m.name).join("、") : "")
          : "";
        // R1(2026-11-29):已读状态双向 —— 默认不动,显式 markSeen 才回写服务器 + 本地
        let markedSeen = false;
        if (args.markSeen === true) {
          try {
            await client.setSeen(args.uid, true);
            markedSeen = true;
            const store = await ensureStore();
            const ref = { account: acc.email, folder: args.folder || acc.defaultFolder, uid: args.uid };
            if (store.getMessage(ref)) store.upsertMessage({ ...ref, seen: true });
          } catch (e) {
            log("warn", `标已读失败(不影响读信)uid=${args.uid}:${String(e?.message ?? e)}`);
          }
        }
        return {
          text:
            `uid=${args.uid} ${parsed.subject ?? ""}\n` +
            `From: ${parsed.from ?? "?"}\nDate: ${parsed.date ?? "?"}\n` + otpLine +
            (markedSeen ? "已在服务器标为已读\n" : "") + `\n` +
            (body || "(无正文)") + (truncated ? `\n…(正文已截断,共 ${parsed.bodyText.length} 字符)` : "") +
            (parsed.attachments.length ? `\n\n附件 ${parsed.attachments.length} 个:\n` +
              parsed.attachments.map((a) => ` - ${a.name} (${a.size} B, ${a.contentType})`).join("\n") : "") +
            savedLine,
          uid: args.uid,
          subject: parsed.subject ?? "",
          from: parsed.from ?? "",
          date: parsed.date ?? "",
          messageId: parsed.messageId ?? "",
          attachments: parsed.attachments.map((a) => ({ name: a.name, size: a.size, contentType: a.contentType })),
          saved,
          markedSeen,
        };
      } finally { client.close(); }
    },
  }));

  // ---- mailbox_search ----
  const searchDispose = ctx.tools.register(defineTool({
    name: "mailbox_search",
    description:
      "检索邮件。source=live(默认)直接查服务器 IMAP(快、看最新);source=archive 查本地归档(支持 q 关键词全文检索,可用范围取决于 archive.mode)。\n" +
      "live 支持 from/to/subject/text(正文任意位置)/since/until/unreadOnly —— 这些都是**服务端 SEARCH**,覆盖整个文件夹。" +
      "但如果条件里含中文,Outlook/Exchange 会拒绝服务端检索(实测 `A0004 BAD`),此时自动退化为「最近 200 封本地过滤」;" +
      "要全文找更早的中文邮件,用 source=archive + q。",
    parameters: {
      account: accountParam,
      folder: { type: "string", description: `默认 ${DEFAULTS.defaultFolder}` },
      from: { type: "string", description: "发件人(子串匹配)" },
      to: { type: "string", description: "收件人/抄送(子串匹配,仅 source=live)" },
      subject: { type: "string", description: "主题(子串匹配)" },
      text: { type: "string", description: "正文任意位置(IMAP TEXT;仅 source=live)。中文会退化为本地扫描最近 200 封" },
      since: { type: "string", description: "起始日期(ISO)" },
      until: { type: "string", description: "截止日期(ISO)" },
      unreadOnly: { type: "boolean", description: "只未读" },
      limit: { type: "number", description: "默认 25,上限 100" },
      source: { type: "string", enum: ["live", "archive"], description: "live=查服务器(默认);archive=查本地归档" },
      q: { type: "string", description: "关键词全文检索(仅 source=archive;live 用 text)" },
      tag: { type: "string", description: "标签过滤(仅 source=archive)" },
    },
    output: textOutput({ total: { type: "number" }, localScan: { type: "boolean" }, mail: { type: "array", items: { type: "object", additionalProperties: true } } }),
    async execute(args) {
      // ---- source=archive:本地归档(含关键词全文检索,M5) ----
      if ((args.source ?? "live") === "archive") {
        // text 在归档侧就是「全文」:没给 q 时直接当 q 用,别让调用方为两个名字困惑
        const r = await runArchiveSearch(m4Deps, args.q ? args : { ...args, q: args.text, text: undefined });
        // 本工具的输出 schema 只有 text/total/mail(additionalProperties:false)→ 只挑这几个
        return { text: r.text, total: r.total ?? 0, mail: r.mail ?? [] };
      }
      if (args.q) {
        return {
          text: "关键词全文检索只在 source=archive 下可用:服务器 IMAP 检索不支持任意词全文(它只能按发件人/主题/正文词/日期/未读)。\n请改用 mailbox_search(source=\"archive\", q=\"…\")(需要 archive.mode=metadata 或 full)。",
          total: 0, mail: [],
        };
      }
      if (args.tag) {
        return { text: "tag 过滤只在 source=archive 下可用(标签是本地元数据,服务器不知道)。", total: 0, mail: [] };
      }
      const acc = pickAccount(top, args.account);
      const limit = Math.min(Math.max(parseInt(args.limit ?? 25, 10) || 25, 1), 100);
      const token = await getAccessToken(top, acc);
      const client = new ImapClient(acc, token);
      await client.connect();
      try {
        await client.open(args.folder || acc.defaultFolder);
        const found = await client.uidSearch({
          unseen: args.unreadOnly, since: args.since, until: args.until,
          from: args.from, to: args.to, subject: args.subject, body: args.text,
        });
        const uids = Array.isArray(found) ? found : [];
        const localScan = found?.localScan === true;
        const slice = uids.slice(-limit).reverse();
        const envs = await client.fetchEnvelopes(slice);
        const note = localScan
          ? "\n(条件含中文,服务端不支持 → 只在最近 200 封里本地过滤;更早的全文请用 source=archive)"
          : "";
        return {
          text: (envs.length
            ? envs.map((e) => e.error ? `uid=${e.uid} 取信封失败: ${e.error}` : `uid=${e.uid} [${e.date ?? "?"}] ${e.from ?? "?"} | ${e.subject ?? "(无主题)"}${e.seen ? "" : " (未读)"}`).join("\n")
            : "0 命中") + note,
          total: uids.length,
          localScan,
          mail: envs,
        };
      } finally { client.close(); }
    },
  }));

  // ---- mailbox_send ----
  const sendDispose = ctx.tools.register(defineTool({
    name: "mailbox_send",
    description:
      "发信:to/cc/subject/body(纯文本),可选 html 正文与附件(路径数组,读本地文件)。" +
      "SMTP 走 STARTTLS+XOAUTH2,主服务器认证失败自动换备服务器。发信不可撤回,调用前确认收件人正确。\n" +
      "**回复某封邮件**时用 replyToUid(配合 folder)而不是自己拼收件人:工具会自动补 `Re: 主题`、" +
      "`In-Reply-To`/`References`(对方 Outlook 归到同一会话)、默认把原文逐行引用在正文末尾;" +
      "replyAll=true 时收件人取原 To+Cc 并去掉自己。此时 to/subject 可省略(从原信推导),body 写你新说的话即可。",
    parameters: {
      account: accountParam,
      to: { type: "array", items: { type: "string" }, description: "收件人列表(回复时可省略,从原信 From 推导)" },
      cc: { type: "array", items: { type: "string" }, description: "抄送" },
      bcc: { type: "array", items: { type: "string" }, description: "密送(不进头部,只进收件人)" },
      subject: { type: "string", description: "主题(回复时可省略,自动加 Re:)" },
      body: { type: "string", required: true, description: "纯文本正文(回复时写你新说的话,原文会另行引用)" },
      html: { type: "string", description: "HTML 正文(可选,与纯文本并列成 alternative)" },
      attachments: { type: "array", items: { type: "string" }, description: "本地文件路径数组" },
      // ---- R8(2026-11-30)回复链路 ----
      replyToUid: { type: "number", description: "要回复的那封邮件的 uid(与 folder 配套);给了它就自动补 Re:/In-Reply-To/References" },
      replyAll: { type: "boolean", description: "回复全部(原 To+Cc 去掉自己,默认 false 只回 From)" },
      quote: { type: "boolean", description: "是否在正文末尾引用原文(默认 true)" },
    },
    output: textOutput({
      server: { type: "string" },
      accepted: { type: "number" },
      messageId: { type: "string" },
      // B4(2026-11-29):是否已把同一份原文追加进「已发送」,以及落到了哪个文件夹
      appended: { type: "boolean" },
      sentFolder: { type: "string" },
      appendSource: { type: "string" },
      // R8:回复时的线程凭据,方便后续追问同一话题
      inReplyTo: { type: "string" },
      references: { type: "string" },
    }),
    async execute(args) {
      const acc = pickAccount(top, args.account);
      const token = await getAccessToken(top, acc);
      const attachments = (args.attachments ?? []).map((p) => ({
        name: path.basename(String(p)),
        payload: fs.readFileSync(String(p)),
      }));
      // ---- R8:回复模式先取原信,补线程头与收件人 ----
      let orig = null;
      let inReplyTo = null;
      let references = null;
      if (args.replyToUid !== undefined && args.replyToUid !== null) {
        const folder = args.folder || acc.defaultFolder;
        const client = new ImapClient(acc, token);
        await client.connect();
        try {
          await client.open(folder);
          orig = parseMime(await client.fetchFull(args.replyToUid));
        } finally { client.close(); }
        if (!orig.messageId) {
          // 没有 Message-ID 就串不进会话,但也不能因此发不出信:如实提示,照常发出
          log("warn", `原信 uid=${args.replyToUid} 没有 Message-ID,只能按新会话发送`);
        } else {
          inReplyTo = orig.messageId;
          references = orig.references ? `${orig.references} ${orig.messageId}` : orig.messageId;
        }
      }
      const derived = orig ? replyRecipients(orig, { self: acc.email, replyAll: args.replyAll === true }) : null;
      const toAddrs = (Array.isArray(args.to) && args.to.length ? args.to : derived?.to ?? []).filter(Boolean);
      const ccAddrs = Array.isArray(args.cc) ? args.cc : (derived?.cc ?? []);
      if (!toAddrs.length) {
        return {
          text: orig
            ? `没能从 uid=${args.replyToUid} 的 From 头里解析出收件人地址(${orig.from ?? "空"}),请显式传 to。`
            : "需要 to(收件人列表);或给 replyToUid 让工具从原信推导。",
        };
      }
      const subject = String(args.subject ?? "").trim() || (orig ? replySubject(orig.subject) : "");
      if (!subject) return { text: "需要 subject(主题);或给 replyToUid 自动生成 Re: 主题。" };
      const quoted = orig && args.quote !== false ? quoteOriginal(orig) : "";
      const bodyText = `${String(args.body ?? "")}${quoted}`;
      const raw = buildMessage({
        from: acc.email,
        to: toAddrs,
        cc: ccAddrs,
        bcc: args.bcc,
        subject,
        bodyText,
        bodyHtml: args.html,
        attachments,
        inReplyTo,
        references,
      });
      let lastErr;
      for (const host of uniqueServers(acc)) {
        try {
          const r = await sendMail({
            user: acc.email, token,
            host, port: acc.smtpPort,
            to: toAddrs, cc: ccAddrs, bcc: args.bcc,
            rawMime: raw.toString("utf8"),
          });
          const messageId = genIdFor(raw) ?? "";
          // B4(2026-11-29):把**同一份原文**追加进「已发送」。
          // 只是发送成功后的补充动作:失败不影响「已发出」这个事实,只在文本里提示。
          let appended = false, sentFolder = null, appendError = null, appendSource = "";
          try {
            const client = new ImapClient(acc, token);
            await client.connect();
            try {
              sentFolder = await client.findSentFolder();
              const exist = await client.findUidByMessageId(sentFolder, messageId);
              if (exist) {
                appended = true; // 已经有了(重试/兜底路径)→ 不重复追加
                appendSource = "message-id";
              } else {
                // Outlook/Exchange 收下 SMTP 的这封信后,会自己往「已发送」存一份,
                // 而且**重新生成 Message-ID**(2026-11-29 真机实测,延迟约 1~2 秒),
                // 所以只按 Message-ID 查重挡不住,先等它一会儿再按「主题+收件人+时间窗」找一遍。
                let dup = await client.findJustSent(sentFolder, {
                  subject, to: [...toAddrs, ...ccAddrs],
                }).catch(() => null);
                for (let i = 0; i < 3 && !dup; i += 1) {
                  await new Promise((res) => setTimeout(res, 500));
                  dup = await client
                    .findJustSent(sentFolder, { subject, to: [...toAddrs, ...ccAddrs] })
                    .catch(() => null);
                }
                if (dup) {
                  appended = true; // 服务器已自动保存 → 不再追加,否则 Sent 里会出现两份
                  appendSource = "server-autosave";
                } else {
                  await client.append(sentFolder, raw);
                  appended = true;
                  appendSource = "append";
                }
              }
            } finally {
              client.close();
            }
          } catch (e) {
            appendError = String(e?.message ?? e);
            log("warn", `已发出但未能存入「已发送」(${acc.email}):${appendError}`);
          }
          const note = !appended
            ? `\n⚠️ 已发出,但没能存进「已发送」:${appendError ?? "未知原因"}(收件人已收到,不影响发送)`
            : appendSource === "server-autosave"
              ? `\n「${sentFolder}」里已有服务器自动保存的副本,未重复追加`
              : appendSource === "message-id"
                ? `\n「${sentFolder}」里已有同一封(Message-ID 命中),未重复追加`
                : `\n已存入「${sentFolder}」${messageId ? `(Message-ID ${messageId})` : ""}`;
          const replyNote = inReplyTo ? `\n已作为回复发出(In-Reply-To: ${inReplyTo})` : "";
          return {
            text: `已发送到 ${r.accepted} 个收件人(${host}): ${toAddrs.join(", ")}${note}${replyNote}`,
            server: r.server, accepted: r.accepted,
            messageId,
            appended, sentFolder: sentFolder ?? "",
            appendSource,
            inReplyTo: inReplyTo ?? "",
            references: references ?? "",
          };
        } catch (e) {
          lastErr = e;
        }
      }
      return { text: `发信失败: ${String(lastErr?.message ?? lastErr)}` };
    },
  }));

  // ---- 读宿主服务的公共姿势见文件上部(probe / withTimeout,设置层之前) ----

  /** 分层后的当前值 + 每个值是谁说了算(与生效顺序一致,见 currentSources)。 */
  const layerRows = () => {
    const n = top.notify, w = top.watcher, a = top.archive, s = currentSources();
    return [
      `通知开关          notify.enabled              = ${n.enabled}   [${sourceLabel(s["notify.enabled"])}]`,
      `通知方式          notify.channel              = ${n.channel}   [${sourceLabel(s["notify.channel"])}]`,
      `投递机器人        notify.botId                = ${looksLikeBotToken(n.botId) ? `${maskSecret(n.botId)} ⚠️这是 token,不是 botId` : (n.botId || "(未填→自动发现)")}   [${sourceLabel(s["notify.botId"])}]`,
      `投递目标          notify.targetId             = ${n.targetId || "(未填→自动发现)"}   [${sourceLabel(s["notify.targetId"])}]`,
      `重要度阈值        notify.importanceThreshold  = ${n.importanceThreshold}   [${sourceLabel(s["notify.importanceThreshold"])}]`,
      `合并条数          notify.batch                = ${n.batch}   [${sourceLabel(s["notify.batch"])}]`,
      `验证码明文        notify.includeCodes         = ${n.includeCodes !== false}${n.includeCodes === false ? "(推送里不显示验证码)" : "(推送里显示 🔑 验证码)"}   [${sourceLabel(s["notify.includeCodes"])}]`,
      `静音时段          notify.quietHours           = ${n.quietHours ?? "(无)"}   [${sourceLabel(s["notify.quietHours"])}]`,
      `每日汇总开关      notify.dailyDigest.enabled = ${n.dailyDigest.enabled}   [${sourceLabel(s["notify.dailyDigest.enabled"])}]`,
      `每日汇总时间      notify.dailyDigest.at      = ${n.dailyDigest.at}   [${sourceLabel(s["notify.dailyDigest.at"])}]`,
      `跳过关键词        notify.filter.skip          = ${n.filter.skip.length ? n.filter.skip.join(", ") : "(无)"}   [${sourceLabel(s["notify.filter.skip"])}]`,
      `只看关键词        notify.filter.only          = ${n.filter.only.length ? n.filter.only.join(", ") : "(无)"}   [${sourceLabel(s["notify.filter.only"])}]`,
      `watcher 开关      watcher.enabled             = ${w.enabled}   [${sourceLabel(s["watcher.enabled"])}]`,
      `轮询间隔          watcher.pollIntervalSeconds = ${top.pollIntervalSeconds}s   [${sourceLabel(s["watcher.pollIntervalSeconds"])}]`,
      `归档模式          archive.mode                = ${a.mode}   [${sourceLabel(s["archive.mode"])}]`,
      `抓正文抽摘要      archive.snippet             = ${a.snippet}   [${sourceLabel(s["archive.snippet"])}]`,
      `原文保留天数      archive.retentionDays       = ${a.retentionDays}   [${sourceLabel(s["archive.retentionDays"])}]`,
      `原文大小上限      archive.maxBytes            = ${a.maxBytes}   [${sourceLabel(s["archive.maxBytes"])}]`,
      `元数据维护窗口    archive.maintenanceDays     = ${a.maintenanceDays}${a.maintenanceDays > 0 ? " 天" : "(关闭,库只增不减)"}   [${sourceLabel(s["archive.maintenanceDays"])}]`,
      `正文截断          mail.bodyLimit              = ${top.bodyLimit} 字符   [${sourceLabel(s["mail.bodyLimit"])}]`,
      `附件落盘上限      mail.attachMaxBytes         = ${top.attachMaxBytes > 0 ? `${Math.round(top.attachMaxBytes / 1048576)} MB` : "(不限)"}   [${sourceLabel(s["mail.attachMaxBytes"])}]`,
    ].join("\n");
  };

  // ---- 通道自测(2026-11-30):配置页「发测试消息」按钮与 mailbox_notify action=test 共用 ----
  // 以前这段逻辑只活在工具分支里,配置页想加个按钮就得复制一份 —— 复制就有分歧。
  // 这里返回结构化结果,工具负责渲染成中文段落,桥负责原样给前端。
  async function notifyTestCore({ top: t = top, im: imSvc = null, nowMs = Date.now() } = {}) {
    if (!imSvc) return { ok: false, code: "im-not-installed", message: "dshIm 服务未就绪,无法测试投递。" };
    if (looksLikeBotToken(t?.notify?.botId)) {
      return { ok: false, code: "bot-id-is-token", message: "notify.botId 里填的是 Telegram bot token,不是 dsh-im 的 bot id。" };
    }
    if (String(t?.notify?.channel ?? "") === "local") {
      return { ok: false, code: "local-only", message: "当前通知方式=local(只在 DSH 内留痕),不投递。" };
    }
    const resolved = await resolveImTarget(imSvc, { botId: t?.notify?.botId, targetId: t?.notify?.targetId, requireExisting: true });
    if (!resolved.ok) {
      return {
        ok: false, code: "no-target", reason: resolved.reason,
        candidates: (resolved.candidates ?? []).slice(0, 6).map((c) => `${c.botId}/${c.targetId}`),
        message: `找不到可投递目标(${resolved.reason})。`,
      };
    }
    const stamp = new Date(nowMs).toLocaleString();
    const text = `📬 mailbox 测试消息\n通道验证于 ${stamp}\nbot=${resolved.botId} target=${resolved.targetId}(来源 ${resolved.source})`;
    try {
      const res = await withTimeout(Promise.resolve(imSvc.send(resolved.botId, resolved.targetId, text)), 8000, "send");
      if (res && res.sent === false) {
        return { ok: false, code: "send-refused", botId: resolved.botId, targetId: resolved.targetId, stamp, message: `投递被拒:sent=false(目标 ${resolved.targetId})` };
      }
      return {
        ok: true, code: "sent", botId: resolved.botId, targetId: resolved.targetId,
        source: resolved.source, stamp,
        message: `测试消息已提交:bot=${resolved.botId} target=${resolved.targetId}(${stamp})`,
      };
    } catch (e) {
      return { ok: false, code: "send-failed", botId: resolved.botId, targetId: resolved.targetId, message: `测试投递失败: ${e?.message ?? e}` };
    }
  }

  // ---- mailbox_notify: 通知渠道 + 运行时设置(M3.3 阶段一) ----
  // 这就是「配置页」在 agentic harness 里的形态:用户通过对话完成配置,
  // 改完 **下一轮(≤60s)生效,不用重启 DSH**。
  const notifyDispose = ctx.tools.register(defineTool({
    name: "mailbox_notify",
    description:
      "邮件通知的配置入口。action=status:看当前配置与每个值的来源层(宿主配置页 / settings.json 过渡层 / cordis / 默认)、以及**最近一轮抓取与去向**;" +
      "action=targets:列出 dsh-im 里可用的投递目标(listBots→listTargets),多目标时列出来供选择;" +
      "action=test:立刻往已选目标发一条测试消息(验证通道,不必等真邮件);" +
      "action=set-target:选定 botId/targetId;**免重启**;action=set:批量设置任意可配置项(如 notify.channel 或改阈值);**免重启**;" +
      "action=off/on:只关/开通知(off 时进入只留痕模式,归档不受影响);" +
      "action=reset:清空用户覆盖,回到 cordis 部署层。写入目标是**宿主配置页**(M6.1:与设置→插件里的卡片是同一份真相;宿主没有 settings 服务时才退回 settings.json)。结构性字段(accounts/tokenDir/host/port)只能改 cordis.patch.yml 并重启。",
    parameters: {
      action: {
        type: "string", required: true,
        enum: ["status", "targets", "explain", "test", "set-target", "set", "off", "on", "reset"],
        description: "status 查看 / targets 列候选 / explain 解释某封邮件的评分 / test 发测试消息 / set-target 选定 / set 批量设置 / off 关 / on 开 / reset 清空",
      },
      uid: { type: "number", description: "邮件 uid(action=explain 用,从 mailbox_list 或日报队列里取)" },
      botId: { type: "string", description: "投递机器人 ID(action=set-target 用)" },
      targetId: { type: "string", description: "投递目标 ID(action=set-target 用)" },
      patch: { type: "object", additionalProperties: true, description: "要设置的字段对象,如 {\"notify.importanceThreshold\":70}" },
    },
    output: textOutput({
      state: { type: "string" },
      profile: { type: "string" },
      imInstalled: { type: "boolean" },
      settingsFile: { type: "string" },
      settings: { type: "object", additionalProperties: true },
      sources: { type: "object", additionalProperties: true },
      applied: { type: "array", items: { type: "object", additionalProperties: true } },
      writeTarget: { type: "string" },
      availableTargets: { type: "array", items: { type: "object", additionalProperties: true } },
      // targets:机器人数量(0 = 没接机器人;>0 但 availableTargets 为空 = 接了但还没有投递目标)
      bots: { type: "number" },
      delivered: { type: "boolean" },
      // explain:某封邮件的评分与判定结果
      // (2026-10-23:verdict 此前未声明,被 dsh-tools 0.2.1-rc.2 的输出校验整次拒掉)
      score: { type: "number" },
      threshold: { type: "number" },
      verdict: { type: "string" },
    }),
    async execute(args) {
      const im = probe(ctx, "dshIm");
      const base = checkImStateSync(top, ctx);
      const settingsFile = path.join(top.dataDir, "settings.json");

      switch (args.action) {
        case "status": {
          const hs = hostState();
          const lines = [
            `profile: ${base.profile}   IM 服务: ${base.imInstalled ? "已就绪" : "未就绪"}`,
            `通知状态: ${base.state}`,
            hs.ok
              ? `设置真相: 宿主配置页(命名空间 ${MAILBOX_NS} · volatile 节点 ${VOLATILE_KEY} · revision ${hs.revision}`
                + ` · 覆盖字段 ${hostSettings.overriddenPaths().size} 个 · 自带页面 ${hs.autoGenerate === false ? "已声明" : "未声明"})`
              : `设置真相: settings.json(宿主配置页不可用:${hostSettings.available() ? hs.reason : "没有 settings 服务"})`,
            settingsStore.importedTo
              ? `settings.json: 已迁移留档 → ${settingsStore.importedTo}`
              : `settings.json: ${settingsFile}(存在:${fs.existsSync(settingsFile) ? "是" : "否"} · 修订号 ${settingsStore.rev})`,
            "",
            layerRows(),
          ];
          // 最近一轮 watcher:用户问"为什么没提醒"时,这一行给出因果(抓了几封 / 去哪了)
          const tick = watcherRef?.lastTick;
          if (tick) {
            const fetched = (tick.results ?? []).reduce((n, r) => n + (r?.total ?? 0), 0);
            lines.push(
              "",
              `最近一轮:${tick.now ? new Date(tick.now).toLocaleString() : "(未知时间)"}`
              + ` · 抓取 ${fetched} 封 · 失败 ${tick.failures ?? 0}`
              + (tick.digest ? ` · 日报:${tick.digest.reason ?? "已发"}${tick.digest.count ? `(${tick.digest.count} 封)` : ""}` : "")
              + (tick.paused ? " · watcher 已暂停" : ""),
            );
          }
          // 本地痕迹:没有 IM 通道时,这是唯一能看见"有新邮件"的地方(浮动栏 M6.4 的数据源)
          try {
            const st = watcherRef?.store;
            if (st) {
              const recent = st.listNotices({ limit: 3 }) ?? [];
              lines.push(`本地留痕:${recent.length ? recent.map((n) => `[${n.kind}] ${n.title ?? n.body ?? ""}`.trim()).join(" · ") : "(暂无)"}`
                + ` · 日报积压 ${st.digestQueueSize()} 封(到点会汇总发送)`);
              // "为什么没提醒"的直接答案:把队列里的分数摊开给用户看
              const q = describeDigestQueue(st.listDigestQueue({ limit: 6 }) ?? [], top.notify.importanceThreshold);
              if (q) lines.push(q);
            }
          } catch { /* store 未就绪时忽略 */ }
          if (base.state === "pending-auto-discovery") {
            lines.push("", "⚠️ 未指定投递目标 ⇒ **不会有任何 IM 提醒**(邮件仍会入库/留痕)。",
              "   目标在 dsh-im 的「投递设置 → 新建目标」里创建(给机器人发消息不会自动创建);",
              "   建好后用 action=\"targets\" 看候选 → action=\"set-target\" 选定;action=\"test\" 可验证投递。");
          }
          // 已填目标 ≠ 目标存在:拿 dsh-im 的真实列表核一遍(2026-10-16:有人把展示名/token 填了进去)
          if (looksLikeBotToken(top.notify.botId)) {
            lines.push("", "🚫 `notify.botId` 里是 **Telegram bot token**(不是 dsh-im 的 bot id):",
              "   · 它现在**明文**存在 cordis.patch.yml 里,也会显示在配置页上;",
              "   · token 应该填在 **DSH → 设置 → IM机器人** 的接入表单里;",
              "   · 强烈建议去 @BotFather 用 `/revoke` 换一个新 token(旧的已落到配置文件与截图);",
              "   · 本字段留空(自动发现)或填 dsh-im 给出的 bot id。");
          }
          if (im) {
            try {
              const resolved = await withTimeout(
                Promise.resolve(resolveImTarget(im, { botId: top.notify.botId, targetId: top.notify.targetId, requireExisting: true })),
                5000, "resolveImTarget",
              );
              if (!resolved.ok) {
                const cands = (resolved.candidates ?? []).slice(0, 6).map((c) => `${c.botId}/${c.targetId}`).join(" · ");
                lines.push("", `⚠️ 当前填的目标在 dsh-im 里**找不到**(${resolved.reason})⇒ 通知发不出去,只会留痕。`,
                  cands ? `   真实候选:${cands}` : "   现在没有任何候选 —— 到 设置 → IM机器人 → 该机器人 →「投递设置」→「新建目标」建一个(给机器人发消息不会自动创建)。",
                  "   用 action=targets 看全部,再 action=set-target 选定;action=test 可直接验证投递。");
              } else {
                lines.push(`✅ 投递目标已核对:dsh-im 里存在 ${resolved.botId}/${resolved.targetId}(来源 ${resolved.source})`);
              }
            } catch (e) {
              lines.push("", `⚠️ 目标校验失败: ${e?.message ?? e}`);
            }
          }
          if (!base.imInstalled) {
            lines.push("", "⚠️ dshIm 未就绪:通知会退化为「只留痕」,归档与水位不受影响。", "   若已安装 @xmanrui/dsh-im,重启 DSH 后再看本状态。");
          }
          return { text: lines.join("\n"), state: base.state, profile: base.profile, imInstalled: base.imInstalled, settingsFile, settings: effectiveSettings(), sources: currentSources() };
        }

        case "explain": {
          // 解释"这封邮件为什么是这个分"(2026-10-16 用户要求:reasons 一直在算但从未暴露)
          const uid = Number(args.uid);
          if (!Number.isFinite(uid) || uid <= 0) {
            return { text: "需要 uid(正整数),例如 action=\"explain\" uid=1001。", state: base.state };
          }
          const st = watcherRef?.store;
          if (!st) return { text: "存储未就绪(需要 watcher 已启动)。", state: base.state };
          const msg = st.getMessage({ account: top.accounts[0]?.email ?? "", folder: "INBOX", uid });
          if (!msg) return { text: `未找到 uid=${uid}(可能还没入库,或不在 INBOX)。`, state: base.state };
          const scored = scoreMessage(msg, { rules: top.tags.rules, knownDomains: top.knownDomains });
          const threshold = top.notify.importanceThreshold;
          const verdict = scored.score >= threshold ? "即时推送" : "进日报缓冲";
          const lines = [
            `uid=${uid} · ${String(msg.subject ?? "(无主题)").slice(0, 60)}`,
            `评分:${scored.score}(阈值 ${threshold} ⇒ ${verdict})`,
          ];
          if (scored.reasons.length) {
            lines.push("", "命中项:");
            for (const r of scored.reasons) lines.push(`  · ${r}`);
          } else {
            lines.push("", "未命中任何加分项(验证码 +70 / 行动词 +25 / 附件 +10 / 规则标签 +20 / 已知域名 +15)。");
          }
          if (scored.promo) lines.push("", "⚠️ 疑似营销邮件(分数被压到 ≤20)。");
          return { text: lines.join("\n"), state: base.state, score: scored.score, threshold, verdict };
        }

        case "test": {
          // 验证投递通道是否真的能发出去(用户排错用:不用等真邮件)
          // 逻辑本体在 notifyTestCore —— 配置页的「发测试消息」按钮走同一条路径,避免两处分歧。
          const r = await notifyTestCore({ top, im });
          if (r.code === "bot-id-is-token") {
            return {
              text: "⛔ 先修配置:`notify.botId` 里填的是 **Telegram bot token**,而本字段要的是 **dsh-im 的 bot id**。\n"
                + "   · token 请填在 DSH → 设置 → IM机器人 的接入表单;然后 action=\"targets\" 会列出 botId/targetId;\n"
                + "   · 用 action=\"set-target\" 选定真实 id,再回来 action=\"test\";\n"
                + "   · 该 token 现已明文落盘,建议去 @BotFather `/revoke` 更换。",
              state: base.state, delivered: false,
            };
          }
          if (r.code === "im-not-installed") return { text: "dshIm 服务未就绪,无法测试投递。", state: "im-not-installed" };
          if (r.code === "local-only") {
            return { text: "当前通知方式=local(只在 DSH 内留痕),不投递。要真发消息请先 action=set 把 notify.channel 改成 auto 或 im。", state: base.state };
          }
          if (r.code === "no-target") {
            const cands = (r.candidates ?? []).join(" · ");
            return {
              text: `找不到可投递目标(${r.reason})。`
                + (cands ? `\n当前候选:${cands}` : "\n现在 dsh-im 里没有任何候选 —— 先到 设置 → IM机器人 接入一个机器人。"),
              state: base.state, delivered: false,
            };
          }
          if (r.code === "send-refused") return { text: `投递被拒:sent=false(目标 ${r.targetId})`, state: base.state };
          if (r.code === "send-failed") return { text: r.message, state: base.state, delivered: false };
          return { text: `✅ ${r.message}`, state: base.state, delivered: true };
        }

        case "targets": {
          if (!im || typeof im.listBots !== "function") {
            return { text: "dshIm 服务未就绪,拿不到目标列表。\n若已安装 @xmanrui/dsh-im,请重启 DSH 后用 action=status 确认 IM 服务为「已就绪」。", state: "im-not-installed", profile: base.profile, imInstalled: false, availableTargets: [] };
          }
          let bots = [];
          try { bots = (await withTimeout(Promise.resolve(im.listBots()), 5000, "listBots")) ?? []; }
          catch (e) { return { text: `列出机器人失败: ${e?.message ?? e}`, state: "error" }; }
          const rows = [];
          for (const b of bots) {
            const botId = typeof b === "string" ? b : (b?.botId ?? b?.id);
            if (!botId) continue;
            const botName = typeof b === "string" ? "" : (b?.name ?? "");
            let targets = [];
            try { targets = (await withTimeout(Promise.resolve(im.listTargets(botId)), 5000, `listTargets(${botId})`)) ?? []; }
            catch { continue; }
            for (const t of targets) {
              const tid = t?.targetId ?? t?.id;
              if (tid) rows.push({ botId, targetId: tid, name: t?.name ?? "", kind: t?.kind ?? "", botName });
            }
          }
          if (!rows.length) {
            // 2026-10-16:必须区分"没接机器人"与"接了但没有投递目标"——两者的下一步完全不同。
            // 实测教训:给机器人发消息**不会**创建投递目标;target 是 dsh-im 里的显式对象,
            // 要在面板的「投递设置 → 新建目标」里建,id 由 dsh-im 生成(形如 tgt_xxxx)。
            if (bots.length) {
              const names = bots.map((b) => (typeof b === "string" ? b : `@${String(b?.name ?? b?.botId ?? "").replace(/^@/, "")}`)).join(" · ");
              return {
                text: `机器人已接入(${bots.length} 个:${names}),但**还没有投递目标**(给机器人发消息不会自动创建)。\n`
                  + "  ① DSH → 设置 → IM机器人 → 选该机器人 → **「投递设置」** → 「新建目标」;\n"
                  + "  ② 从「已聊过的会话」里选一个(只支持已建立会话的私聊),保存;\n"
                  + "  ③ 目标 id 由 dsh-im 生成(形如 tgt_xxxx);回来重跑本命令或用配置页的「刷新 dsh-im 候选」下拉选择;\n"
                  + "  ④ action=\"test\" 验证投递(也可在 dsh-im 那边点「测试投递目标」)。",
                state: "no-targets", profile: base.profile, imInstalled: true, availableTargets: [], bots: bots.length,
              };
            }
            return {
              text: "dsh-im 里还没有接入任何机器人。\n请先到 DSH → 设置 → IM机器人 里接入一个(Telegram 需要 BotFather 的 token),再回来执行 action=targets。",
              state: "no-bots", profile: base.profile, imInstalled: true, availableTargets: [], bots: 0,
            };
          }
          const lines = [`可选投递目标 ${rows.length} 个:`, ""];
          rows.forEach((r, i) => {
            const label = [r.botName, r.name, r.kind].filter(Boolean).join(" · ");
            lines.push(`  ${i + 1}. botId="${r.botId}"  targetId="${r.targetId}"${label ? `  (${label})` : ""}`);
          });
          lines.push("", "选定后用 action=set-target 传入 botId/targetId,改完下一轮生效,不需要重启。");
          return { text: lines.join("\n"), state: "ok", profile: base.profile, imInstalled: true, availableTargets: rows };
        }

        case "set-target": {
          const botId = String(args.botId ?? "").trim();
          const targetId = String(args.targetId ?? "").trim();
          if (!botId || !targetId) return { text: "需要同时提供 botId 与 targetId。先用 action=targets 看可选列表。", state: "missing-args" };
          // 能验证就验证:避免把不存在的目标写进去,然后Notification 全都发不出去还不知道为什么
          if (im && typeof im.listTargets === "function") {
            try {
              const targets = (await withTimeout(Promise.resolve(im.listTargets(botId)), 5000, `listTargets(${botId})`)) ?? [];
              const hit = targets.find((t) => (t?.targetId ?? t?.id) === targetId);
              if (!hit) {
                const known = targets.map((t) => t?.targetId ?? t?.id).filter(Boolean).join(", ");
                return { text: `目标 "${targetId}" 不属于机器人 "${botId}"。该机器人可用目标:${known || "(无)"}`, state: "target-not-found" };
              }
            } catch (e) {
              // 验证失败不阻塞:也许只是 listTargets 暂时不可用。写进去,由后续投递结果说话
              log0("warn", `set-target 校验跳过(listTargets 失败): ${e?.message ?? e}`);
            }
          }
          const w = await persistSettings({ notify: { botId, targetId } });
          if (!w.ok) return { text: writeFailure(w), state: w.conflict ? "conflict" : "write-failed" };
          const applied = await applyAfterWrite(w.via);
          return {
            text: `已选定投递目标 ${botId}/${targetId},写入 ${writeTargetText(w.via)}。\n下一轮(≤${top.pollIntervalSeconds}s)生效,**不需要重启**。`,
            state: "configured", profile: base.profile, imInstalled: base.imInstalled,
            settingsFile, settings: effectiveSettings(), sources: currentSources(),
            applied: applied.diff, availableTargets: [{ botId, targetId }], writeTarget: w.via,
          };
        }

        case "set": {
          const patch = args.patch;
          if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
            return { text: `请用 patch 传一个对象,例如 {"notify.importanceThreshold":70}。可配置项:\n${SETTINGS_FIELDS.map((f) => `  ${f.path}`).join("\n")}`, state: "missing-args" };
          }
          // 扁平点号键与规范嵌套都接受,统一摊开(便利形态 ≠ 放松校验)
          const expanded = expandPatch(patch);
          // ① **先本地严格校验**:字段名/类型/范围错了就在本地拒掉,别拿脏值去打扰宿主
          //    (宿主也会校验,但它的话术是给开发者看的;用户需要的是"哪个字段、为什么")。
          const norm = normalizeSettings(expanded, { lenient: false, expand: true });
          if (!norm.ok) {
            return {
              text: `设置未写入: ${norm.error}\n可配置项(改完免重启):\n${SETTINGS_FIELDS.map((f) => `  ${f.path}`).join("\n")}\n结构性字段(需改 cordis.patch.yml 并重启):\n${STRUCTURAL_FIELDS.map((f) => `  ${f}`).join("\n")}`,
              state: "invalid",
            };
          }
          // ② 写唯一真相(M6.1:宿主配置页;没有 settings 服务才退回 settings.json)
          const w = await persistSettings(norm.value);
          if (!w.ok) {
            return {
              text: `${writeFailure(w)}\n可配置项(改完免重启):\n${SETTINGS_FIELDS.map((f) => `  ${f.path}`).join("\n")}\n结构性字段(需改 cordis.patch.yml 并重启):\n${STRUCTURAL_FIELDS.map((f) => `  ${f}`).join("\n")}`,
              state: w.reason === "invalid" ? "invalid" : (w.conflict ? "conflict" : "write-failed"),
            };
          }
          const applied = await applyAfterWrite(w.via);
          return {
            text: `已更新 ${applied.diff.length} 个字段 → 写入 ${writeTargetText(w.via)},下一轮(≤${top.pollIntervalSeconds}s)生效,**不需要重启**。\n变更:\n${applied.diff.map((d) => `  ${d.path} → ${JSON.stringify(d.value)}`).join("\n") || "  (无变化)"}`,
            state: "ok", profile: base.profile, imInstalled: base.imInstalled,
            settingsFile, settings: effectiveSettings(), sources: currentSources(), applied: applied.diff, writeTarget: w.via,
          };
        }

        case "off": {
          const w = await persistSettings({ notify: { enabled: false } });
          if (!w.ok) return { text: writeFailure(w), state: w.conflict ? "conflict" : "write-failed" };
          await applyAfterWrite(w.via);
          return { text: `通知已关闭(写入 ${writeTargetText(w.via)}):邮件仍会归档、水位照常推进,只不再推送(留痕与浮动栏展示保留)。\n用 action=on 重新开启。`, state: "disabled", profile: base.profile, imInstalled: base.imInstalled, settingsFile, settings: effectiveSettings(), writeTarget: w.via };
        }

        case "on": {
          const w = await persistSettings({ notify: { enabled: true } });
          if (!w.ok) return { text: writeFailure(w), state: w.conflict ? "conflict" : "write-failed" };
          await applyAfterWrite(w.via);
          return { text: `通知已开启(写入 ${writeTargetText(w.via)})。`, state: "enabled", profile: base.profile, imInstalled: base.imInstalled, settingsFile, settings: effectiveSettings(), writeTarget: w.via };
        }

        case "reset": {
          const before = effectiveSettings();
          const hadOverride = Object.keys(before).length > 0;
          const w = await persistSettings({}, { mode: "replace" });
          if (!w.ok) return { text: writeFailure(w), state: w.conflict ? "conflict" : "write-failed" };
          await applyAfterWrite(w.via);
          return {
            text: hadOverride
              ? `已清空用户覆盖(${writeTargetText(w.via)}),所有配置回到 cordis 层 / 默认值。`
              : "本来就是空的(没有任何用户覆盖),无需清理。",
            state: "reset", profile: base.profile, settingsFile, settings: effectiveSettings(), writeTarget: w.via,
          };
        }

        default:
          return { text: `未知 action:${args.action}`, state: "unknown-action" };
      }
    },
  }));


  // 三通道:console(开发时可见)+ cordis ctx.logger(宿主自有 sink)+ <dataDir>/mailbox.log
  const logFile = path.join(top.dataDir, "mailbox.log");
  const cordisLog = (() => { try { return typeof ctx.logger === "function" ? ctx.logger("mailbox") : null; } catch { return null; } })();
  const logger = createLogger({
    file: logFile,
    echo: (level, text) => {
      try { (level === "error" ? console.error : console.log)(text); } catch { /* 控制台不可用 */ }
      try { cordisLog?.[level]?.(text); } catch { /* 宿主 logger 不可用 */ }
    },
  });
  const log = (level, msg) => logger.log(level, msg);

  // ---- M7 语义工作器(LLM 摘要 + 语义标签)----
  // service 与 defaultSelection 都是**延迟取值**:插件跑在没有 LLM 的部署里也不会崩。
  const llmWorker = makeLlmWorker({
    top: () => top,
    store: () => storeRef,
    log,
    service: () => (typeof ctx.get === "function" ? ctx.get("llm") : ctx.llm) ?? null,
    defaultSelection: () => {
      const svc = typeof ctx.get === "function" ? ctx.get("agentDefaultModel") : ctx.agentDefaultModel;
      try { return svc?.currentSelection?.() ?? null; } catch { return null; }
    },
  });
  log("info", `LLM 语义:${llmWorker.describe()}`);

    // ---- mailbox_update: 自更新(M4) ----
  // 契约照搬 @xmanrui/dsh-im 的更新器:status / check / install 三段式,install 必须带
  // checkId(带 TTL 的确认票据),**绝不自己重启** —— 装完只报 restart-required。
  // 之所以要这个功能:2026-10-15 升级 opencode2dsh 时发现 Desktop 插件管理器里
  // **没有更新按钮**,只能手工 pnpm;本工具让 mailbox 自己能检查并安装新版本。
  /** dsh-tools 0.2.1-rc.2 起运行时按声明的 output schema 严格校验工具返回值:
   *  未声明字段与非声明类型的 null 都会让整次调用失败。snapshot() 在「未检查/未安装」
   *  时会给出一批 null —— 这里剔除而不是返回(声明侧只写非 null 类型,语义进 text)。 */
  const omitNull = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));

  const updateDispose = ctx.tools.register(defineTool({
    name: "mailbox_update",
    description:
      "插件自更新。action=status:看运行版本/已装版本/最新版本、安装形态与是否可更新;" +
      "action=check:查最新版并返回 checkId;**action=install:必须带上一步的 checkId**,才会执行 pnpm 安装;" +
      "action=reset:清掉卡住的本地更新记录(不影响已装版本)。" +
      "注意:① 安装由本工具完成,但**不会自动重启 DSH** —— 装完需手动重启才生效;" +
      "② 当前若是 link(源码)安装则没有上游,会如实返回 source-install,需先在 config 里配 update.source;" +
      "③ 安装前会快照 profile 的 package.json/pnpm-lock.yaml/pnpm-workspace.yaml。",
    parameters: {
      action: {
        type: "string", required: true, enum: ["status", "check", "install", "reset"],
        description: "status 查看 / check 检查新版本 / install 安装(需 checkId) / reset 清理本地更新记录",
      },
      checkId: { type: "string", description: "action=install 必填:上一步 check 返回的 checkId" },
    },
    output: textOutput({
      state: { type: "string" },
      runningVersion: { type: "string" },
      installedVersion: { type: "string" },
      latestVersion: { type: "string" },
      environmentKind: { type: "string" },
      sourceSpec: { type: "string" },
      canInstall: { type: "boolean" },
      checkId: { type: "string" },
      job: { type: "object", additionalProperties: true },
      stateDirectory: { type: "string" },
      // 2026-10-23:dsh-tools 0.2.1-rc.2 起运行时按本 schema 强制校验返回值
      // (additionalProperties:false ⇒ 未声明字段直接拒),snapshot()/wrap() 实际会
      // 返回以下字段,必须声明;它们的 null 值由 omitNull 在返回前剔除。
      profileName: { type: "string" },
      sourceInstall: { type: "boolean" },
      blockedReason: { type: "string" },
      checkedAt: { type: "number" },
      ok: { type: "boolean" },
      cleared: { type: "boolean" },
      directory: { type: "string" },
      error: { type: "string" },
      detail: { type: "string" },
    }),
    async execute(args) {
      const profileDir = process.env.DSH_PROFILE_DIR
        ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"), "profiles", process.env.DSH_PROFILE ?? "desktop");
      const cfgSource = String(config?.update?.source ?? "");
      const svc = createUpdateService({
        runningVersion: PKG_VERSION,
        log,
        inspect: (opts) => inspectRuntime({ ...opts, profileDir }),
      });

      const wrap = async (fn) => {
        try { return await fn(); }
        catch (e) {
          const code = UPDATE_PUBLIC_ERRORS.has(e?.code) ? e.code : "update-failed";
          const detail = e?.detail ? `\n${e.detail}` : "";
          const text = code === "source-install"
            ? `当前安装形态没有可更新的上游${detail}`
            : `自更新失败[${code}]${detail}`;
          return omitNull({ text, state: code, error: code, detail: e?.detail ?? null });
        }
      };

      switch (args.action) {
        case "status": {
          const s = await wrap(() => svc.status({ profileDir, source: cfgSource }));
          if (s.state && UPDATE_PUBLIC_ERRORS.has(s.state)) return s;
          const newer = s.latestVersion && s.runningVersion && gtSemver(s.latestVersion, s.runningVersion);
          const lines = [
            `包名            ${PACKAGE_NAME}`,
            `运行版本        ${s.runningVersion ?? "(未知)"}`,
            `已装版本        ${s.installedVersion ?? "(未安装)"}`,
            `最新版本        ${s.latestVersion ?? "(未检查,用 action=check)"}`,
            `安装形态        ${s.environmentKind}${s.sourceSpec ? ` · 更新源 ${s.sourceSpec}` : ""}`,
            `可更新          ${s.canInstall ? "是" : "否"}${s.blockedReason ? `(${s.blockedReason})` : ""}`,
            `更新作业        ${s.job ? `${s.job.state}${s.job.targetVersion ? ` → ${s.job.targetVersion}` : ""}${s.job.message ? ` (${s.job.message})` : ""}` : "(无)"}`,
          ];
          if (s.sourceInstall) {
            lines.push("", "⚠️ 这是 link(源码)安装 —— 没有上游可自动更新。", "   发布到 npm/GitHub 后,在 cordis.patch.yml 的 config 里写:");
            lines.push('     update: { source: "npm:@your-scope/mailbox" }   或   update: { source: "github:owner/repo" }');
          }
          if (s.blockedReason === "pending-restart") {
            lines.push("", `⏸ 已装上新版但**尚未重启 DSH**,所以运行版本仍是 ${s.runningVersion}。重启后生效。`);
          }
          if (s.blockedReason === "recovery-required") {
            lines.push("", "⚠️ 上一次更新被中断且状态存疑。确认当前安装没问题后,用 action=reset 清理记录再来。");
          }
          return omitNull({ ...s, state: "ok", text: lines.join("\n") });
        }

        case "check": {
          const s = await wrap(() => svc.check({ profileDir, source: cfgSource }));
          if (s.state && UPDATE_PUBLIC_ERRORS.has(s.state)) return s;
          const newer = s.latestVersion && s.runningVersion && gtSemver(s.latestVersion, s.runningVersion);
          const lines = [
            `运行版本 ${s.runningVersion ?? "?"} · 最新 ${s.latestVersion ?? "?"}`,
            newer ? "✅ 有新版本可用。" : "已是最新。",
            `安装形态 ${s.environmentKind}${s.sourceSpec ? ` · 更新源 ${s.sourceSpec}` : ""}`,
          ];
          if (newer && s.checkId) {
            lines.push("", `确认票据 ${s.checkId}(10 分钟内有效)`, '执行安装:mailbox_update(action="install", checkId="<上面的票据>")', "安装完成后**需手动重启 DSH** 才生效。");
          }
          return omitNull({ ...s, state: "ok", text: lines.join("\n") });
        }

        case "install": {
          if (!args.checkId) {
            return { text: "安装需要带上一步 check 返回的 checkId(确认票据,10 分钟内有效)。\n先执行 action=check。", state: "check-expired" };
          }
          const s = await wrap(() => svc.install({
            checkId: String(args.checkId), requestId: crypto.randomUUID(), configSource: { profileDir, source: cfgSource },
          }));
          if (s.state && UPDATE_PUBLIC_ERRORS.has(s.state)) return s;
          const job = s.job ?? {};
          const lines = [
            `更新作业:${job.state ?? "(未知)"}${job.targetVersion ? ` → ${job.targetVersion}` : ""}`,
            job.state === "restart-required"
              ? `✅ 已安装 ${job.targetVersion}。**请手动重启 DSH**,重启后运行版本才会变成新版本。`
              : job.state === "failed" || job.state === "interrupted"
                ? `❌ 更新未完成(${job.message ?? "未知原因"})。账户/归档/设置都不受影响;可 action=reset 后重试。`
                : "安装进行中,稍后用 action=status 查看结果。",
          ];
          return omitNull({ ...s, text: lines.join("\n") });
        }

        case "reset": {
          const s = await wrap(() => svc.reset({ profileDir, source: cfgSource }));
          if (s.state && UPDATE_PUBLIC_ERRORS.has(s.state)) return s;
          return omitNull({ ...s, state: "ok", text: s.cleared ? `已清理本地更新记录:${s.directory}` : "本来就没有更新记录。" });
        }

        default:
          return { text: `未知 action:${args.action}`, state: "unknown-action" };
      }
    },
  }));

  // ---- M4 工具面扩展(5 个)+ M4.5 写操作工具(默认不注册) ----
  // 写工具是**能力开关**:注册发生在 apply 阶段,热改变不了"工具存不存在",
  // 所以 write.enabled 只在部署层(patch + 重启)生效,这也是 D13 的本意。
  const m4Disposers = buildM4Tools(m4Deps).map((d) => ctx.tools.register(d));
  const writeDisposers = top.write.enabled
    ? buildWriteTools(m4Deps).map((d) => ctx.tools.register(d))
    : [];
  log("info", `工具面已注册:${9 + m4Disposers.length + writeDisposers.length} 个${writeDisposers.length ? "(含写操作 mark/move)" : "(写操作未启用:write.enabled=false)"}`);

  // logger 就位后,把早期 log0 的重要行补写进 mailbox.log(桌面版 stdout 不落盘)
  log0 = log;
  const settingsFile0 = path.join(top.dataDir, "settings.json");
  log("info", `插件加载:日志 ${logFile};数据目录 ${top.dataDir}`);
  log("info", `运行时设置层:${settingsFile0}(存在:${fs.existsSync(settingsFile0) ? "是" : "否,首次运行"};修订号 ${settingsStore.rev};免重启字段 ${SETTINGS_FIELDS.length} 个)`);
  const imBase = checkImStateSync(top, ctx);
  log("info", `当前 profile: ${imBase.profile} · IM 服务: ${imBase.imInstalled ? "已就绪" : "未就绪"} · 配置状态: ${imBase.state}${top.notify.botId && top.notify.targetId ? `(${top.notify.botId}/${top.notify.targetId})` : ""}`);

  // ---- 常驻 watcher(M2) ----
  // 用 ctx.inject(["timer"]) 等时钟服务就绪再起,而不是把 timer 写进模块级 inject —
  // 这样即使某个部署没有 timer 服务,工具仍然照常可用(软依赖)。
  let watcherHandle = null;
  if (top.watcher.enabled) {
    const bootWatcher = (scope) => {
      void (async () => {
        const store = await ensureStore();   // 与 M4/M5 工具共用同一个连接

        // ---- 通知通道(M3 / M3.3) ----
        // 1) 有 dshIm 就自动发现投递目标(用户没手填也能用已配置的);
        // 2) **无论有没有通道都先留痕**(notices 表)→ 输入框浮动栏作为兜底展示面;
        // 3) 低优先进「日报缓冲」,每天在 dailyDigest.at 汇总一次(决策 B);
        // 4) **所有 notify.* 字段运行时可变**:on/off、阈值、静音、日报、目标
        //    改完下一轮生效,不需要重启(settings.json 说了算)。
        // ⚠️ 整段包在 try/catch 里:**通知的任何问题都不允许拖垮 watcher**
        //    (M2 首次真机启动就是死在这里,而且因为没日志只能靠猜)

        // 留痕与通知开关无关:就算 notify.enabled=false,浮动栏也能看到有什么新邮件
        // (M6.7:返回 notice id,投递成功后由 Notifier 回写 delivered_at)
        const record = async ({ kind, account, folder, title, body, items }) =>
          store.addNotice({ kind, account, folder, title: title ?? null, body: body ?? null, items: items ?? null });

        // 这三可变引用放在外层:设置变更时要能改到它们
        let digester = null;      // { notifier, notify, digest } | null
        let channelCache = null;  // { im, botId, targetId } | false | null(要重新解析)

        /** 构造通知器。失败返回 null(调用方只记日志,绝不影响 watcher)。 */
        const buildNotifier = () => {
          // 投递目标**惰性解析**:本插件在 profile 的 bundles 里排在 @xmanrui/dsh-im **之前**,
          // 启动时 dshIm 往往还没被提供(ctx.get 对未激活的服务返回 undefined)。
          // 所以不在启动时定死通道,而是首次真要发通知时再找,并缓存结果。
          // 注意:失败**不缓存 false**(ambiguous/未就绪都保持 null),这样用户改完
          // 设置或 dshIm 稍后就绪,下一轮会重新探测 —— 不用重启。
          const ensureChannel = async () => {
            if (channelCache === false) return null;   // 已核实配置目标不存在:等设置变更再重试(原语义保留)
            // ⚠️ 2026-10-23 踩坑:profile 热升级 dsh-im(4.38.0→5.4.0)会**换代服务实例**,
            //    旧实例随旧纤维卸载了 bot 表,send 报 "Unknown bot"、水位卡住反复重发。
            //    所以服务对象**每次现取**,缓存只复用「同一实例」下解析过的 botId/targetId;
            //    实例换代 → 自动重新核对,无需重启 mailbox。
            const im = probe(ctx, "dshIm");
            if (!im) return null;                       // 还没就绪:不缓存失败,下次再试
            if (channelCache && channelCache.im === im) return channelCache;
            if (top.notify.botId && top.notify.targetId) {
              // ⚠️ 2026-10-16:过去这里**不校验就直接用**(填了就 configured)⇒ 用户把 Telegram bot token
              //    填进 botId 时,状态显示健康、实际每次都投递失败、水位被卡住反复重发。
              //    现在去 dsh-im 的真实列表里核对;核对不过就**当作没有通道**(只留痕),绝不 hard-fail。
              const verify = await withTimeout(
                Promise.resolve(resolveImTarget(im, { botId: top.notify.botId, targetId: top.notify.targetId, requireExisting: true })),
                5000, "IM 目标校验",
              ).catch((e) => ({ ok: false, reason: String(e?.message ?? e) }));
              if (verify.ok) {
                channelCache = { im, botId: verify.botId, targetId: verify.targetId };
                log("info", `通知通道就绪(配置目标):${channelCache.botId}/${channelCache.targetId}(来源 ${verify.source})`);
                return channelCache;
              }
              channelCache = false;   // settings 变更时会被清空重试
              const cands = (verify.candidates ?? []).slice(0, 6).map((c) => `${c.botId}/${c.targetId}${c.name ? `(${c.name})` : ""}`).join(" | ");
              log("warn", `配置的 IM 目标在 dsh-im 里**不存在**(${verify.reason})⇒ 通知只留痕。`
                + `请用 mailbox_notify(action="targets") 看真实候选${cands ? `;当前候选:${cands}` : "(现在没有任何候选:到 设置 → IM机器人 →「投递设置」→「新建目标」建一个)"}`);
              return null;
            }
            const r = await withTimeout(resolveImTarget(im, {}), 5000, "IM 目标发现");
            if (r.ok) {
              channelCache = { im, botId: r.botId, targetId: r.targetId };
              log("info", `通知通道就绪(自动选定):${channelCache.botId}/${channelCache.targetId}(来源 ${r.source})`);
              return channelCache;
            }
            if (r.reason === "ambiguous") {
              log("warn", `IM 里有多个投递目标,请用 mailbox_notify(action="targets") 看列表并选定;候选:${(r.candidates ?? []).map((c) => `${c.botId}/${c.targetId}${c.name ? `(${c.name})` : ""}`).join(" | ")}`);
              channelCache = null;   // 保持 null → 下一轮重新探测,用户选定后自动生效
            } else {
              channelCache = false;
              log("warn", `未找到可用的 IM 投递目标(${r.reason});通知只留痕(浮动栏可见)`);
            }
            return null;
          };

          const deliver = async ({ text }) => {
            // 通知方式=local:明确"不走 IM"。notify 路径更早就会短路,这里兜住**日报**路径。
            if (top.notify.channel === "local") {
              const e = new Error("通知方式=local:仅留痕");
              e.code = "NO_CHANNEL";
              throw e;
            }
            const ch = await ensureChannel();
            if (!ch) {
              const e = new Error("没有可用的 IM 投递通道");
              e.code = "NO_CHANNEL";
              throw e;
            }
            const res = await ch.im.send(ch.botId, ch.targetId, text);
            if (res && res.sent === false) throw new Error("dshIm 未接受投递");
          };

          const n = new Notifier({
            deliver,
            record,
            // M6.7:投递成功后回写 notices.delivered_at —— 以前投递成功只打日志,
            // delivered_at 永远 null,「待推通知」永远虚高(2026-10-30 实测:
            // 3 条早已推到 Telegram 的通知一直显示待推)。
            markDelivered: (id) => {
              try { store.markNotices({ ids: [Number(id)].filter(Boolean), deliveredAt: Date.now() }); }
              catch { /* 留痕表不可写时只影响统计,不影响通知主流程 */ }
            },
            // 传函数而不是值:卡片里改了通知方式要**立刻**生效,无需重建 Notifier
            channel: () => top.notify.channel,
            threshold: top.notify.importanceThreshold,
            batch: top.notify.batch,
            filter: top.notify.filter,
            quietHours: top.notify.quietHours,
            rules: top.tags.rules,
            knownDomains: top.knownDomains,
            queueBatched: top.notify.dailyDigest.enabled ? ((items) => store.queueDigest(items)) : null,
            // B3(2026-11-29):通知幂等账本 —— 投递失败不推进水位时,下一轮重抓同一批
            // 邮件也不会重复推送/重复留痕(schema v8 的 notice_ledger)。
            filterUnnotified: ({ account, folder, uids }) => store.notifiedUids(account, folder, uids),
            markNotified: ({ account, folder, uids, noticeId }) => store.markNotified(account, folder, uids, { noticeId }),
            // 2026-11-30 用户诉求:验证码默认给、可关掉。传函数 → 卡片里一改就生效;
            // 注意它只控制「推不推那行 🔑」,分级仍由 importance.js 的含码加分决定。
            includeCodes: () => top.notify.includeCodes !== false,
            log,
          });
          digester = {
            notifier: n,
            notify: (ev) => n.notify(ev),
            digest: async ({ items }) => {
              const text = buildDailyDigestText(items, { limit: 40 });
              if (!text) return { ok: true };
              const noticeId = Number(await record({ kind: "digest", title: `邮件日报(${items.length} 封)`, body: text })) || null;
              try {
                await deliver({ text });
                // M6.7:日报也回写 delivered_at(统计一致性;失败只影响统计)
                try { if (noticeId != null) store.markNotices({ ids: [noticeId], deliveredAt: Date.now() }); } catch { /* 忽略 */ }
                return { ok: true };
              }
              catch (e) {
                // 没有通道**不算发成功**:交给 sync 保留队列(否则这几封会在 08:00 无声消失)
                if (e?.code === "NO_CHANNEL") return { ok: true, noChannel: true };
                return { ok: false, error: String(e?.message ?? e) };
              }
            },
          };
          return digester;
        };

        if (top.notify.enabled) {
          try {
            digester = buildNotifier();
            log("info", "通知器就绪(通道将在首次通知时惰性解析)");
          } catch (e) {
            log("error", `通知初始化失败,已跳过通知(归档不受影响):${e?.stack ?? e?.message ?? e}`);
            digester = null;
          }
        } else {
          log("info", "通知已关闭(notify.enabled=false):只归档 + 留痕");
        }

        // watcher 收到的两个回调:**每次都看当前设置**,所以 on/off、阈值、日报
        // 全部可以免重启切换。没有通知器时返回 ok:true(只留痕)——
        // 绝不能因为没通道就把水位卡死。
        const onNewMessages = async (ev) => {
          try { return await digester.notify(ev); }
          catch (e) {
            log("warn", `通知异常(水位不推进): ${e?.message ?? e}`);
            return { ok: false, error: String(e?.message ?? e) };
          }
        };
        const onDailyDigest = async (ev) => {
          if (!top.notify.dailyDigest.enabled || !digester) return { ok: true, skipped: true };
          try { return await digester.digest(ev); }
          catch (e) {
            if (e?.code === "NO_CHANNEL") return { ok: true };
            return { ok: false, error: String(e?.message ?? e) };
          }
        };

        // ---- 运行时设置热应用(M3.3):settings.json 改了 → 立刻同步到通知器 ----
        settingsListeners.push((diff) => {
          // 投递目标变了(或通知开关变了)→ 通道缓存作废,下一轮重新解析
          if (diff.some((d) => d.path === "notify.botId" || d.path === "notify.targetId" || d.path === "notify.enabled")) {
            channelCache = null;
          }
          // 通知从关到开:boot 时没建通知器,这里补建
          if (top.notify.enabled && !digester) {
            try { digester = buildNotifier(); log("info", "通知已开启:通知器补建完成"); }
            catch (e) { log("error", `通知器补建失败: ${e?.message ?? e}`); digester = null; }
          }
          if (digester?.notifier) {
            const n = digester.notifier;
            n.threshold = top.notify.importanceThreshold;
            n.batch = top.notify.batch;
            n.quietHours = top.notify.quietHours;
            n.filter = normalizeFilter(top.notify.filter);
            n.queueBatched = top.notify.dailyDigest.enabled ? ((items) => store.queueDigest(items)) : null;
          }
          if (diff.length) log("info", `运行时设置热应用:${diff.map((d) => d.path).join(", ")}`);
        });


        // ---- 时钟:必须校验 API,拿不到就明确报错,而不是静默不启动 ----
        let scheduler;
        try {
          const t = probe(scope, "timer") ?? scope;
          if (typeof t?.timeout !== "function") throw new Error("timer 服务没有 timeout 方法");
          scheduler = { timeout: (fn, ms) => t.timeout(fn, ms) };
        } catch (e) {
          log("error", `watcher 未启动:${e?.message ?? e}`);
          return;
        }

        const watcher = new Watcher({
          accounts: top.accounts,
          store,
          tokenProvider: (acc) => getAccessToken(top, acc),
          archive: top.archive,
          pollIntervalSeconds: top.pollIntervalSeconds,
          maxBackoffSeconds: top.maxBackoffSeconds,
          maxMessagesPerCycle: top.maxMessagesPerCycle,
          onNewMessages,
          dailyDigest: top.notify.dailyDigest,
          onDailyDigest,
          // M7:每入库一封丢给语义工作器(**不 await**:内部自己排队/串行/限流)
          onIngested: (ref, msg) => llmWorker.enqueue(ref, msg),
          log,
        });
        log("info", `watcher 配置:账户 ${top.accounts.map((a) => `${a.email}[${a.folders.join(",")}]`).join(" ")};每 ${top.pollIntervalSeconds}s;模式 ${top.archive.mode};通知${top.notify.enabled ? "开" : "关"};日报${top.notify.dailyDigest.enabled ? `开(${top.notify.dailyDigest.at})` : "关"}`);
        watcherRef = watcher;   // 供 mailbox_notify 热应用运行时设置
        watcherHandle = watcher.start(scheduler);
        watcherStateRef.running = true;
        watcherStateRef.paused = watcher.paused === true;
        watcherStateRef.folders = top.accounts.reduce((n, a) => n + (a.folders?.length || 1), 0);
        watcherStateRef.locked = watcherHandle?.locked !== false;
        watcherStateRef.reason = watcherHandle?.locked === false
          ? `未取到单实例锁(pid ${watcherHandle?.holder?.pid ?? "?"} 正在跑?)`
          : (watcherStateRef.paused ? "watcher 已暂停(watcher.enabled=false)" : null);
        if (watcherHandle?.locked === false) log("warn", "watcher 未启动:未取得单实例锁(可能已有实例在跑)");
      })().catch((e) => log("error", `watcher 启动失败:${e?.stack ?? e?.message ?? e}`));
    };
    if (typeof ctx.inject === "function") {
      try { ctx.inject(["timer"], bootWatcher); }
      catch (e) { log("error", `watcher 未启动:注入 timer 失败:${e?.message ?? e}`); }
    } else if (ctx.timer) {
      bootWatcher(ctx);
    } else {
      log("warn", "watcher 未启动:timer 服务不可用(工具仍可用)");
    }
  } else {
    watcherStateRef.reason = "运行时开关已关闭(watcher.enabled=false)";
    watcherStateRef.paused = true;
  }

  // ---- M6.3:回环 HTTP 桥 ----
  // 浮动栏(M6.4)要用它读运行状态、点"检查"。webServer 缺席(精简组合)时整段跳过 ——
  // 桥只是**展示面**,不是功能本体:没有它,工具与 watcher 一模一样。
  //
  // 只在 webServer 服务出现后挂路由(ctx.inject),并用 effect 把注销挂在 fiber 上,
  // 这样插件卸载/重挂不会留下野路由。
  let bridgeDisposers = [];
  try {
    if (typeof ctx.inject === "function") {
      void Promise.resolve(ctx.inject(["webServer"], (bctx) => {
        if (!bctx?.webServer || typeof bctx.webServer.register !== "function") return;
        const handlers = makeBridgeHandlers({
          now: () => Date.now(),
          top: () => top,
          watcher: () => watcherRef,
          watcherState: () => watcherStateRef,
          store: () => storeRef,
          imReady: () => checkImStateSync(top, ctx).imInstalled === true,
          // 配置卡的候选下拉:直接读 dsh-im 的真实 bots/targets
          im: () => probe(ctx, "dshIm"),
          settingsTarget: () => (hostState().ok ? "host" : (settingsStore.importedTo ? "host" : "file")),
          // 配置页免重启账号管理
          persistAccounts,
          replaceRuntimeAccounts,
          // 配置卡「监控文件夹」多选框:真连 IMAP LIST 拿该账号的文件夹名
          // (mailbox_folders 工具同源逻辑;失败时桥回 folders-list-failed,卡片退回手输)
          foldersList: async (account) => {
            const acc = pickAccount(top, account);
            const token = await getAccessToken(top, acc);
            const client = new ImapClient(acc, token);
            await client.connect();
            // 2026-10-30 需求:服务器列表也按大小写不敏感去重,勾选框不出现同义重复项
            try { return dedupeFolders((await client.listFolders()).map((f) => f.name)); }
            finally { client.close(); }
          },
          // 重置水位回填历史(2026-10-31):把该账户(可选单文件夹)的水位清零并记
          // 「回填截止标记」,下一轮 tick 起把监控文件夹的全部历史抓进本地库 ——
          // ≤ 标记的邮件只入库不通知。是"本地库与邮箱内容保持一致"的入口。
          resync: async ({ account, folder } = {}) => {
            const acc = pickAccount(top, account);
            const out = storeRef.resetSyncState({ account: acc.email, folder });
            log("info", `[${acc.email}] 已重置水位(回填历史): ${out.reset.map((r) => `${r.folder}(≤${r.mark} 只入库不通知)`).join(", ") || "(该账户还没有已跟踪的文件夹)"}`);
            return out;
          },
          // 部署层账号在配置页删不掉(要去改 cordis.patch.yml + 重启):卡片据此显示来源、
          // 禁用「删除」的按钮,桥也据此拒绝假成功。
          deployedEmails: () => new Set(
            (Array.isArray(config?.accounts) ? config.accounts : [])
              .map((a) => String(a?.email ?? "").trim())
              .filter(Boolean)),
          runtimeAccounts: runtimeAccountsNow,
          accountTokenStatus,
          authDevice,
          authComplete,
          // 配置页「发测试消息」:与工具 action=test 共用一个实现,免得分出两套口径。
          notifyTest: async () => notifyTestCore({ top, im: probe(ctx, "dshIm") }),
          // 立刻检查:一轮完整 tick(含日报检查/保留策略),与定时轮次走同一条路径 ——
          // 不另写一套,免得"手动能抓、自动抓不到"这类分歧。
          check: async () => {
            const t = await watcherRef.tick();
            const results = Array.isArray(t?.results) ? t.results : [];
            return {
              at: t?.now ?? Date.now(),
              fetched: results.reduce((n, r) => n + (r?.fetched ?? 0), 0),
              failures: t?.failures ?? 0,
              folders: t?.total ?? results.length,
              nextDelaySeconds: Math.round((t?.nextDelayMs ?? 0) / 1000),
            };
          },
          // 标已读/未读(2026-11-29 需求):浮动栏里直接改**服务器**上的 \Seen,并同步本地归档。
          // 给了 uid = 只改这一封;没给 uid = 把该文件夹里所有未读一次标掉(一条 UID STORE 带 200 个)。
          markSeen: async ({ account, folder, uid = null, seen = true } = {}) => {
            const acc = pickAccount(top, account);
            const folderKey = String(folder || "").trim() || acc.defaultFolder || "INBOX";
            const token = await getAccessToken(top, acc);
            const client = new ImapClient(acc, token);
            await client.connect();
            let uids = [];
            try {
              await client.open(folderKey);
              if (uid == null) {
                uids = (await client.uidSearch({ unseen: true })) ?? [];
                let marked = 0;
                for (let i = 0; i < uids.length; i += 200) marked += await client.setSeenBulk(uids.slice(i, i + 200), seen);
                uids = marked > 0 ? uids.slice(0, marked) : [];
                if (marked === 0) return { account: acc.email, folder: folderKey, marked: 0, seen };
                // 本地归档跟着改;失败不影响服务器已生效的动作
                try { storeRef.syncSeenFlags(acc.email, folderKey, uids.map((u) => ({ uid: Number(u), seen }))); } catch { /* 归档未启用 */ }
                if (seen) { try { storeRef.ackNoticesForSeen(acc.email, folderKey); } catch { /* 同上 */ } }
                log("info", `[${acc.email}/${folderKey}] 浮动栏:已标${seen ? "已读" : "未读"} ${marked} 封`);
                return { account: acc.email, folder: folderKey, marked, seen };
              }
              await client.setSeen(uid, seen);
              uids = [uid];
              try { storeRef.syncSeenFlags(acc.email, folderKey, [{ uid: Number(uid), seen }]); } catch { /* 归档未启用 */ }
              if (seen) { try { storeRef.ackNoticesForUids(acc.email, folderKey, [Number(uid)]); } catch { /* 同上 */ } }
              log("info", `[${acc.email}/${folderKey}] 浮动栏:uid=${uid} 已标${seen ? "已读" : "未读"}`);
              return { account: acc.email, folder: folderKey, marked: 1, seen, uid };
            } finally {
              client.close();
            }
          },
          // 浮动栏点 📎:读这封的附件清单(只回名字/大小/类型,不落盘)。2026-11-29 需求。
          listAttachments: async ({ account, folder, uid } = {}) => {
            const acc = pickAccount(top, account);
            const folderKey = String(folder || "").trim() || acc.defaultFolder || "INBOX";
            const token = await getAccessToken(top, acc);
            const client = new ImapClient(acc, token);
            await client.connect();
            try {
              await client.open(folderKey);
              const parsed = parseMime(await client.fetchFull(Number(uid)));
              const attachments = (parsed.attachments ?? []).map((a, i) => ({
                index: i + 1,
                name: a.name,
                size: a.size,
                contentType: a.contentType || "application/octet-stream",
              }));
              return { account: acc.email, folder: folderKey, uid: Number(uid), attachments };
            } finally {
              client.close();
            }
          },
          // 浮动栏:取单个附件字节给浏览器直接打开(不写盘)。超过 10 MB 不传,提示走 mailbox_read 落盘。
          getAttachment: async ({ account, folder, uid, index } = {}) => {
            const acc = pickAccount(top, account);
            const folderKey = String(folder || "").trim() || acc.defaultFolder || "INBOX";
            const token = await getAccessToken(top, acc);
            const client = new ImapClient(acc, token);
            await client.connect();
            try {
              await client.open(folderKey);
              const parsed = parseMime(await client.fetchFull(Number(uid)));
              const list = parsed.attachments ?? [];
              const att = list[Number(index) - 1];
              if (!att) {
                throw Object.assign(new Error(`第 ${index} 个附件不存在(这封共 ${list.length} 个)`), { code: "no-such-attachment" });
              }
              const buf = Buffer.from(att.payload ?? []);
              if (buf.length > MAX_ATTACH_PREVIEW) {
                throw Object.assign(new Error(`附件 ${att.name} 约 ${(buf.length / 1048576).toFixed(1)} MB,超过面板预览上限 ${MAX_ATTACH_PREVIEW / 1048576} MB;用 mailbox_read saveAttachments=true 落盘后打开`), { code: "attachment-too-large" });
              }
              log("info", `[${acc.email}/${folderKey}] 浮动栏:打开附件 uid=${uid} #${index} ${att.name}(${buf.length} 字节)`);
              return {
                name: att.name,
                contentType: att.contentType || "application/octet-stream",
                size: buf.length,
                base64: buf.toString("base64"),
              };
            } finally {
              client.close();
            }
          },
        });
        bridgeDisposers = makeBridgeRoutes(handlers).map((route) => bctx.webServer.register(route));
        log("info", `邮件桥已挂载:${MAILBOX_BRIDGE_PREFIX}/status · ${MAILBOX_BRIDGE_PREFIX}/check · ${MAILBOX_BRIDGE_PREFIX}/mark-seen · ${MAILBOX_BRIDGE_PREFIX}/attachments · ${MAILBOX_BRIDGE_PREFIX}/notify-test(回环 + 同源,仅 POST)`);
        if (typeof bctx.effect === "function") {
          bctx.effect(() => () => {
            for (const d of bridgeDisposers) { try { d?.(); } catch { /* 已注销 */ } }
            bridgeDisposers = [];
          });
        }
      })).catch(() => { /* 没有 webServer 服务 */ });
    }
  } catch { /* 同上 */ }

  return () => {
    [authDispose, foldersDispose, listDispose, readDispose, searchDispose, sendDispose, notifyDispose, updateDispose]
      .forEach((d) => { if (typeof d === "function") d(); });
    for (const d of [...m4Disposers, ...writeDisposers]) { try { d?.(); } catch { /* 已注销 */ } }
    try { watcherHandle?.stop?.(); } catch { /* 已停 */ }
    for (const d of bridgeDisposers) { try { d?.(); } catch { /* 已注销 */ } }
  };
}

function uniqueServers(acc) {
  const seen = new Set();
  const out = [];
  for (const h of [acc.smtpHost, DEFAULTS.smtpHost, "smtp.office365.com"]) {
    if (h && !seen.has(h)) { seen.add(h); out.push(h); }
  }
  return out;
}

function genIdFor(rawMime) {
  const m = rawMime.toString("utf8").match(/Message-ID:\s*<([^>]+)>/i);
  return m ? m[1] : null;
}

// ---- R8(2026-11-30):回复链路辅助 ----
/** 从 `From: 张三 <a@b.com>` 里抠出地址;拿不到地址就原样返回(宁可发错也别静默丢收件人)。 */
export function addrOf(headerValue) {
  const s = String(headerValue ?? "").trim();
  if (!s) return "";
  const m = s.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (m) return m[1];
  const bare = s.match(/[^\s,;<"]+@[^\s,;>"]+/);
  return bare ? bare[0] : "";
}

/** 主题加 Re:(已经以 Re:/答复:/Re：开头就不重复加)。 */
export function replySubject(subject) {
  const s = String(subject ?? "").trim();
  if (!s) return "Re:";
  return /^(re|答复|回覆|回复)\s*[:：]/i.test(s) ? s : `Re: ${s}`;
}

/** 引用原文:保留「谁在什么时候写的」+ 逐行 `> `。只取前 limit 字符,别把整封信塞回去。 */
export function quoteOriginal(orig = {}, { limit = 2000 } = {}) {
  // 纯 HTML 的来信也别丢掉引用:退回剥过标签的正文,总比空引用好
  const body = String(orig.bodyText ?? "").trim() || (orig.html ? digestLib.cleanText(orig.html) : "");
  const clipped = String(body ?? "").replace(/\s+$/u, "");
  if (!clipped) return "";
  const who = String(orig.from ?? "").trim() || "对方";
  const when = String(orig.date ?? "").trim();
  const clip = clipped.length > limit ? `${clipped.slice(0, limit)}\n…(引用已截断)` : clipped;
  const lines = clip.split(/\r?\n/).map((l) => (l ? `> ${l}` : ">")).join("\n");
  return `\n\n--- 原始邮件 ---\n${who}${when ? ` 于 ${when} 写道:` : " 写道:"}\n${lines}`;
}

/** 回复收件人:replyAll 时取「原 To+Cc 去掉自己」,否则只回 From。
 *  自己发给自己的信(From 就是自己)退回「原 To 去掉自己」,否则会算出空收件人。 */
export function replyRecipients(orig = {}, { self = "", replyAll = false } = {}) {
  const me = String(self).toLowerCase();
  const split = (v) => String(v ?? "").split(/[,;]/).map((x) => addrOf(x)).filter(Boolean);
  const notMe = (a) => a.toLowerCase() !== me;
  let to = split(orig.from).filter(notMe);
  if (!to.length) to = split(orig.to).filter(notMe);
  if (!replyAll) return { to, cc: [] };
  const cc = [...split(orig.to), ...split(orig.cc)]
    .filter(notMe)
    .filter((a) => !to.some((t) => t.toLowerCase() === a.toLowerCase()));
  return { to, cc };
}

export { apply };
