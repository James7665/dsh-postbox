// lib/config.js — 默认值与账户解析(纯数据,不碰网络)。
//
// 设计原则:Config 只做「校验与默认填充」,所有可调值集中在
// DEFAULTS,patch 里的 config 只写差异;两处保持一致。
//
// 运行时设置层(用户改完免重启的字段)不在这里,见 lib/settings.js。

import os from "node:os";
import path from "node:path";

// Thunderbird 公共 client id:个人邮箱(OAuth2 设备流)免注册可用。
// 有自己 Azure 应用时用 config.accounts[].clientId / authority 覆盖。
export const DEFAULT_CLIENT_ID = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
export const DEFAULT_AUTHORITY = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
export const DEFAULT_SCOPES = [
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "https://outlook.office.com/SMTP.Send",
  "offline_access",
];

export const DEFAULTS = {
  imapHost: "outlook.office365.com",
  imapPort: 993,
  smtpHost: "smtp-mail.outlook.com",
  smtpPort: 587,
  defaultFolder: "INBOX",
  bodyLimit: 4000,
  attachMaxBytes: 25 * 1024 * 1024,  // 单封附件落盘上限(B9);0 表示不限制
  // ---- watcher / 归档(M2) ----
  pollIntervalSeconds: 60,   // 低于 5 秒会被夹到 5
  maxBackoffSeconds: 1800,   // 连续失败时的退避上限
  maxMessagesPerCycle: 20,   // 单轮单文件夹最多抓几封,防止一次拉爆
  archiveMode: "metadata",   // online | metadata | full
  // B7(2026-11-30):元数据维护窗口(天)。服务器上早就没有的邮件(gone=1)、
  // 以及陈年通知,超过这个天数就从库里清掉,**连倒排词条一起**;清完顺手 VACUUM。
  // 以前只有 pruneRaw 删 .eml 文件,messages/tokens/message_tags 只增不减(库只涨不缩)。
  archiveMaintenanceDays: 180,
  notifyChannel: "auto",     // auto | im | local(见 lib/settings.js 的 notify.channel)
};
export const ARCHIVE_MODES = ["online", "metadata", "full"];
/** 通知方式白名单(config.js 与 settings.js 共用同一份,避免两处漂移)。 */
export const CHANNELS = ["auto", "im", "local"];

/** 默认 token/附件根:<DSH_PROFILE_DIR>/mailbox/{tokens,attachments}。
 *  (host-plugin.md:不要用 $DSH_PROFILE_DIR 猜「仓库」路径;这里是「自己的数据目录」,合理。) */
/** 取整数并夹到 [min,max];**只有 undefined/null/NaN/空串才用兜底**。
 *  为什么不用 `Number(v) || fallback`:当 0 是合法值时(如重要性阈值),
 *  `||` 会把它误判成"没填"并换成兜底值 —— 2026-10-16 真机 bug。 */
function intInRange(value, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function defaultDataDir() {
  const profileDir = process.env.DSH_PROFILE_DIR
    ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"), "profiles", process.env.DSH_PROFILE ?? "desktop");
  return profileDir;
}

/** 监控文件夹列表按「大小写不敏感」去重(保留首个书写形式,2026-10-30 需求)。
 *  Outlook/Exchange 的邮箱名匹配不区分大小写,"INBOX" 和 "inbox" 是同一个文件夹;
 *  重复项会让 watcher 对同一文件夹轮询两次(实时计数双倍)、网格冒出两个同义标签。
 *  空白项丢弃;非数组输入安全返回 []。 */
export function dedupeFolders(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (raw == null) continue;   // String(null)="null" 会混进真文件夹,先拦
    const f = String(raw).trim();
    if (!f) continue;
    const key = f.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(f); }
  }
  return out;
}

/** 解析顶层 config(已做默认填充)。
 * 返回 { accounts(含 folders), dataDir, tokenDir, attachDir, storeDir, bodyLimit,
 *        watcher, archive, pollIntervalSeconds, maxBackoffSeconds, maxMessagesPerCycle, … }。
 *
 * 注意:这只解析 **cordis config(部署层)**。用户运行时层由
 * `applySettings(top, settings, config)`(lib/settings.js)叠加,两者别混。 */
export function resolveTop(config = {}) {
  const profileDir = defaultDataDir();
  // dataDir 是「插件自己的数据根」:多 profile 想共用同一份归档/令牌时,
  // 在这里写绝对路径即可(默认按 profile 隔离)。
  const dataDir = config.dataDir ?? path.join(profileDir, "mailbox");
  const tokenDir = config.tokenDir ?? path.join(dataDir, "tokens");
  const attachDir = config.attachDir ?? path.join(dataDir, "attachments");
  const accounts = (config.accounts ?? []).map((a, i) => {
    const email = String(a.email ?? "").trim();
    if (!email) throw new Error(`accounts[${i}] 缺少 email`);
    const defaultFolder = a.defaultFolder ?? DEFAULTS.defaultFolder;
    // 2026-10-30 需求:大小写重复的文件夹(如 INBOX/inbox)去重合并,保留首个书写形式
    const folders = dedupeFolders(Array.isArray(a.folders) && a.folders.length ? a.folders : [String(defaultFolder ?? "")]);
    return {
      email,
      alias: a.alias ?? email,
      clientId: a.clientId ?? DEFAULT_CLIENT_ID,
      authority: (a.authority ?? DEFAULT_AUTHORITY).replace(/\/+$/, ""),
      scopes: a.scopes?.length ? a.scopes : DEFAULT_SCOPES,
      imapHost: a.imapHost ?? DEFAULTS.imapHost,
      imapPort: a.imapPort ?? DEFAULTS.imapPort,
      smtpHost: a.smtpHost ?? DEFAULTS.smtpHost,
      smtpPort: a.smtpPort ?? DEFAULTS.smtpPort,
      defaultFolder,
      folders,
    };
  });
  if (!accounts.length) throw new Error("config.accounts 为空,至少配置一个邮箱");

  const mode = String(config.archive?.mode ?? DEFAULTS.archiveMode).toLowerCase();
  if (!ARCHIVE_MODES.includes(mode)) {
    throw new Error(`archive.mode "${mode}" 非法;可选:${ARCHIVE_MODES.join(" / ")}`);
  }
  const interval = Math.max(5, Number(config.pollIntervalSeconds ?? DEFAULTS.pollIntervalSeconds) || DEFAULTS.pollIntervalSeconds);

  return {
    accounts,
    byAlias: new Map(accounts.map((a) => [a.alias, a])),
    byEmail: new Map(accounts.map((a) => [a.email, a])),
    dataDir,
    tokenDir,
    attachDir,
    storeDir: config.storeDir ?? dataDir,   // archive.db 与 eml/ 落在这里
    // 正文截断:运行层(mail.bodyLimit)优先,其次部署层顶层 bodyLimit(旧配法)
    bodyLimit: config.mail?.bodyLimit ?? config.bodyLimit ?? DEFAULTS.bodyLimit,
    // 附件上限:显式 0 = 不限制(与 archive.maxBytes 的约定一致);非法值退回默认
    attachMaxBytes: (() => {
      const v = config.mail?.attachMaxBytes ?? config.attachMaxBytes;
      if (v === 0) return 0;
      const n = Number(v ?? DEFAULTS.attachMaxBytes);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : DEFAULTS.attachMaxBytes;
    })(),
    pollIntervalSeconds: interval,
    maxBackoffSeconds: Math.max(interval, Number(config.maxBackoffSeconds ?? DEFAULTS.maxBackoffSeconds) || DEFAULTS.maxBackoffSeconds),
    maxMessagesPerCycle: Math.max(1, Number(config.maxMessagesPerCycle ?? DEFAULTS.maxMessagesPerCycle) || DEFAULTS.maxMessagesPerCycle),
    watcher: { enabled: config.watcher?.enabled !== false },
    archive: {
      mode,
      backfill: config.archive?.backfill === true,           // 默认不回补(D10)
      retentionDays: Math.max(0, Number(config.archive?.retentionDays ?? 0) || 0),
      maxBytes: Math.max(0, Number(config.archive?.maxBytes ?? 0) || 0),
      // B7:0 = 不维护(库会一直涨);显式 0 与「没写」要区分,所以用 `?? ` 再夹
      maintenanceDays: (() => {
        const raw = config.archive?.maintenanceDays;
        if (raw === 0 || raw === "0") return 0;
        const n = Number(raw ?? DEFAULTS.archiveMaintenanceDays);
        return Number.isFinite(n) && n > 0 ? Math.trunc(n) : DEFAULTS.archiveMaintenanceDays;
      })(),
      attachments: config.archive?.attachments === true,
      // 即便不落原文,也抓一次正文抽 snippet(不落盘):通知与浮动栏才有内容可看
      snippet: config.archive?.snippet !== false,
    },
    // M4.5:**能力开关**(不是运行时偏好)。注册工具发生在 apply() 阶段,
    // 热改会让"工具存不存在"在运行中变化 —— 所以它只在部署层(patch + 重启)生效。
    write: {
      enabled: config.write?.enabled === true,   // D13:默认关闭
    },
    // M7:LLM 语义(摘要/语义标签)。默认全关 = **零外送**;开了也要过隐私闸门(lib/llm.js)。
    // 兼容两种写法:新写法 llm.digest / llm.semantic;ROADMAP 里的 digest.llm / tags.semantic。
    llm: (() => {
      const guard = config.llm?.guard ?? config.llm ?? {};
      const digestSrc = config.llm?.digest ?? config.digest?.llm ?? {};
      const semSrc = config.llm?.semantic ?? config.tags?.semantic ?? {};
      const digest = {
        enabled: digestSrc.enabled === true,
        model: String(digestSrc.model ?? ""),
        provider: String(digestSrc.provider ?? ""),
        maxChars: Math.max(0, Number(digestSrc.maxChars ?? guard.maxChars ?? 1200) || 1200),
        maxPerRun: Math.max(1, Number(digestSrc.maxPerRun ?? 5) || 5),
      };
      const semantic = {
        enabled: semSrc.enabled === true,
        model: String(semSrc.model ?? ""),
        provider: String(semSrc.provider ?? ""),
        maxChars: Math.max(0, Number(semSrc.maxChars ?? guard.maxChars ?? 1200) || 1200),
        candidates: Array.isArray(semSrc.candidates) ? semSrc.candidates.map(String).filter(Boolean).slice(0, 40) : [],
        maxTags: Math.max(1, Math.min(6, Number(semSrc.maxTags ?? 3) || 3)),
      };
      return {
        digest,
        semantic,
        guard: {
          redact: guard.redact !== false,                                    // 默认脱敏
          excludeAccounts: Array.isArray(guard.excludeAccounts) ? guard.excludeAccounts.map(String) : [],
          excludeFolders: Array.isArray(guard.excludeFolders) ? guard.excludeFolders.map(String) : [],
          allowAttachments: guard.allowAttachments === true,                 // 默认永不外送附件
        },
        // 便捷门面:任一能力开着就是 true(工具文案/浮动栏/统计读它)
        enabled: digest.enabled || semantic.enabled,
      };
    })(),
    notify: {
      enabled: config.notify?.enabled !== false,
      // 通知方式(2026-10-15):auto=有 IM 走 IM / im=必须 IM / local=只在 DSH 内留痕
      channel: CHANNELS.includes(String(config.notify?.channel ?? "")) ? String(config.notify.channel) : DEFAULTS.notifyChannel,
      botId: String(config.notify?.botId ?? ""),
      targetId: String(config.notify?.targetId ?? ""),
      batch: Math.max(1, Number(config.notify?.batch ?? 5) || 5),
      // ⚠️ 不能用 `Number(v) || 60`:阈值 **0 是合法值**(=所有邮件都即时推),
      //    而 0 是 falsy ⇒ 会被悄悄换成 60。2026-10-16 真机踩过:用户在配置页把阈值改 0,
      //    日志显示"热应用:notify.importanceThreshold",邮件却仍按 60 进日报。
      importanceThreshold: intInRange(config.notify?.importanceThreshold, 0, 100, 60),
      quietHours: config.notify?.quietHours ? String(config.notify.quietHours) : null,
      // 决策 B:低优先不逐轮打扰,缓冲后每天在 digestAt 汇总一次
      dailyDigest: {
        enabled: config.notify?.dailyDigest?.enabled !== false,
        at: String(config.notify?.dailyDigest?.at ?? "08:00"),
      },
      filter: {
        skip: Array.isArray(config.notify?.filter?.skip) ? config.notify.filter.skip.map(String) : [],
        only: Array.isArray(config.notify?.filter?.only) ? config.notify.filter.only.map(String) : [],
      },
    },
    tags: {
      rules: (Array.isArray(config.tags?.rules) ? config.tags.rules : []).filter((r) => r && (r.from || r.subject)),
    },
    knownDomains: Array.isArray(config.knownDomains) ? config.knownDomains.map(String) : [],
  };
}

/** 按 alias(首选)或 email 定位账户。 */
export function pickAccount(top, ref) {
  if (!ref) return top.accounts.length === 1 ? top.accounts[0] : null;
  const key = String(ref);
  const hit = top.byAlias.get(key) ?? top.byEmail.get(key);
  if (!hit) {
    const known = top.accounts.map((a) => a.alias).join(", ");
    throw new Error(`未知账户 "${ref}";已配置: ${known}`);
  }
  return hit;
}

/** token 文件名:与旧版 Python 版约定一致(@ → _at_),可共享目录。 */
export function tokenSlug(email) {
  return `token_${email.replace(/@/g, "_at_")}.json`;
}

/** 检测当前 profile 名(desktop/web)。 */
export function detectProfile() {
  // DSH_PROFILE 优先;fallback: 从 DSH_PROFILE_DIR 推断
  const p = process.env.DSH_PROFILE;
  if (p) return p;
  const dir = process.env.DSH_PROFILE_DIR;
  if (dir) {
    const base = path.basename(dir);
    return ["desktop", "web"].includes(base) ? base : "desktop";
  }
  return "desktop";
}

/** 检查 IM 通道状态(同步版:只读已解析的配置,不联网)。
 *  异步候选发现用 notify.js 的 resolveImTarget(需要 dshIm 的 listBots)。
 *  @returns { profile, imInstalled, configured:{botId,targetId}, state, availableTargets:[] }
 *  state 语义:
 *    "disabled"                — notify.enabled=false,完全不发通知
 *    "configured"              — botId/targetId 已填,且 dshIm 已就绪
 *    "auto-discovered"         — botId/targetId 已填,但 dshIm 尚未就绪(bundles 加载顺序)
 *    "pending-auto-discovery"  — dshIm 已就绪但未填目标,需异步自动发现
 *    "im-not-installed"        — dshIm 服务未就绪(未安装或未激活)
 */
export function checkImStateSync(top, ctx) {
  const profile = detectProfile();
  const n = top.notify;
  const dshIm = ctx?.get?.("dshIm");   // cordis 官方非抛错入口
  const configured = {
    botId: String(n.botId ?? ""),
    targetId: String(n.targetId ?? ""),
  };

  // 1) 用户已禁用
  if (n.enabled === false) return { profile, imInstalled: !!dshIm, configured, state: "disabled", availableTargets: [] };

  // 2) 有明确配置 botId/targetId
  if (configured.botId && configured.targetId) {
    if (dshIm) return { profile, imInstalled: true, configured, state: "configured", availableTargets: [{ ...configured, source: "config" }] };
    // dshIm 还没就绪(bundles 加载顺序),但配置已填写
    return { profile, imInstalled: false, configured, state: "auto-discovered", availableTargets: [] };
  }

  // 3) 无明确配置:需要异步自动发现
  if (!dshIm) return { profile, imInstalled: false, configured, state: "im-not-installed", availableTargets: [] };

  // dshIm 可用但未配目标:标记为待自动发现(候选需异步获取)
  return { profile, imInstalled: true, configured, state: "pending-auto-discovery", availableTargets: [] };
}
