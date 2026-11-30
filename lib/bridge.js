// lib/bridge.js — M6.3:回环(loopback)HTTP 桥。
//
// 为什么需要它:设置卡片走的是官方 apiproxy 的 settings.describe/mutate RPC,
// 但**页面里要显示运行时状态**(已经抓了多少、上次什么时候、有多少未读、有什么新邮件)
// 和**要触发动作**(立刻检查一次)时,官方 RPC 没有对应的服务面 —— 只能自己开两条路由。
//
// 信任模型(与 dsh-llm-proxy / opencode2dsh 的 ip-pool 桥一致,已在 DSH 0.2.0-rc.2 真机验证):
//   ① socket 对端必须是字面回环地址(127.0.0.1 / ::1 / ::ffff:127.0.0.1);
//   ② Host 头必须是**规范化**的回环权威(不接受 `localhost:19387.`、`127.0.0.1:0x50` 这类花活);
//   ③ 浏览器同源(Origin 存在时必须与 Host 相同,sec-fetch-site 不能是 cross-site);
//   ④ 一律 POST(避免被 <img>/<script> 之类的 GET 触达),JSON 体积上限 16KB。
// **任何一条不满足 → 403**,不给任何回显(不泄漏存在性)。
//
// 边界:这不是"认证"。它只挡 CSRF 与局域网访问;真正的信任来自"回环 socket"本身。
// 所以路由里**只**允许暴露运行状态与幂等的"立刻检查",不允许改配置、不允许读正文。
//
// 本文件零依赖(纯函数 + node:http 形状的对象),可离线测试。

/** 桥的路由前缀(与客户端 client.js 里的常量必须一致)。 */
export const MAILBOX_BRIDGE_PREFIX = "/api/mailbox";

/** JSON 请求体上限(触发一次检查的 body 只有几十字节,16KB 足够)。 */
export const MAX_JSON_BODY_BYTES = 16 * 1024;

/** 浮动栏默认/上限取几封"最近邮件"。 */
export const RECENT_DEFAULT = 5;
export const RECENT_MAX = 50;

// ------------------------------------------------------------------ 信任判定

/** socket 对端是否是字面回环地址。 */
export function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/** 主机名是否是字面回环权威(localhost / [::1] / 127.x.x.x)。 */
export function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = String(hostname).split(".");
  return parts.length === 4
    && parts[0] === "127"
    && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** 解析一个裸 Host 权威;非规范形态返回 undefined。 */
export function parseAuthority(authority) {
  if (typeof authority !== "string" || authority.trim() !== authority || authority === "") return undefined;
  const match = authority.startsWith("[")
    ? /^\[[^\]]+\](?::([0-9]+))?$/.exec(authority)
    : /^[^:@/?#\s]+(?::([0-9]+))?$/.exec(authority);
  if (match === null) return undefined;
  try {
    const url = new URL("http://" + authority);
    if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") return undefined;
    const rawPort = match[1];
    // "080" 这类前导零、超范围端口一律拒绝(消除同源判定的歧义面)
    if (rawPort !== undefined && (String(Number(rawPort)) !== rawPort || Number(rawPort) > 65535)) return undefined;
    return { url };
  } catch { return undefined; }
}

/** 浏览器同源标记(回环主机之间一律视为同源)。 */
export function isSameOriginRequest(request, hostUrl) {
  const headers = request?.headers ?? {};
  if (headers["sec-fetch-site"] === "cross-site") return false;
  const origin = headers.origin;
  if (origin === undefined) return true;          // 非浏览器(如我们自己的测试/CLI)
  try { return new URL(String(origin)).host === hostUrl.host; } catch { return false; }
}

/** 热路径信任判定:回环 socket + 规范化 Host + 同源。全部满足才 true。 */
export function isTrustedBridgeRequest(request) {
  if (!isLoopbackAddress(request?.socket?.remoteAddress)) return false;
  const host = request?.headers?.host;
  if (typeof host !== "string") return false;
  const parsed = parseAuthority(host);
  if (parsed === undefined) return false;
  if (parsed.url.host.toLowerCase() !== host.toLowerCase()) return false;   // 大小写/编码花活全部出局
  if (!isSameOriginRequest(request, parsed.url)) return false;
  return isLoopbackHostname(parsed.url.hostname);
}

/** 部署层账号集合(cordis.patch.yml 的 accounts)。取不到就当空集 —— 宁可多显示为
 *  runtime(可删),也不能因为取不到配置就把可删的账号误标成不可删。 */
function deployedSetOf(deps) {
  try {
    const s = deps.deployedEmails?.();
    return s instanceof Set ? s : new Set(Array.isArray(s) ? s : []);
  } catch { return new Set(); }
}

// ------------------------------------------------------------------ HTTP 管线

/** 写一个 JSON 响应。 */
export function writeJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/** 读 JSON 请求体;超限或解析失败 → undefined(调用方给 400)。 */
export async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) return undefined;
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ 状态视图

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 桥只认 `{ok:false, code, message}`:错误对象自带 code(如 no-such-attachment)就透传,否则用兜底码。 */
const apiMessage = (e) => String(e?.message ?? e);
const kindCode = (e, fallback) => (typeof e?.code === "string" && e.code ? e.code : fallback);

/**
 * 组装浮动栏/卡片要的那一份状态。
 * **纯函数**:所有活数据都由 deps 现取(绝不在闭包里缓存快照 —— 那样刷新按钮就失效了)。
 *
 * @param {object} deps
 *   now()            → 毫秒时间戳
 *   top()            → 生效的设置(notify/watcher/archive/pollIntervalSeconds…)
 *   watcher()        → Watcher 实例或 null
 *   watcherState()   → { running, locked, reason }
 *   store()          → store 实例或 null
 *   imReady()        → IM 通道是否就绪
 *   settingsTarget() → 'host' | 'file' | 'none'
 * @param {object} [opts]
 *   recentLimit      → 最近邮件条数(0 = 不取)
 *   account          → 账户过滤(非空字符串时 recent 只含该账户;空/缺省 = 全局列表)
 */
export function buildStatusView(deps, { recentLimit = RECENT_DEFAULT, account = "" } = {}) {
  const now = num(deps.now?.() ?? Date.now(), 0);
  const top = deps.top?.() ?? {};
  const watcher = deps.watcher?.() ?? null;
  const ws = deps.watcherState?.() ?? {};
  const store = deps.store?.() ?? null;
  const limit = Math.min(RECENT_MAX, Math.max(0, num(recentLimit, RECENT_DEFAULT)));
  // 账户过滤(客户端"账号切换"用):只认字符串;去掉首尾空白后为空 ⇒ 等同于不过滤
  const acct = typeof account === "string" ? account.trim() : "";
  const warnings = [];

  const view = {
    at: now,
    artifact: "mailbox",
    watcher: {
      enabled: top?.watcher?.enabled !== false,
      running: ws.running === true,
      locked: ws.locked !== false,
      reason: ws.reason ?? null,
      pollIntervalSeconds: num(top?.pollIntervalSeconds, 0),
      folders: ws.folders ?? 0,
    },
    lastCheck: null,
    counts: { messages: 0, unread: 0, notices: 0, noticesUnseen: 0, digestQueued: 0, tags: 0, facts: 0 },
    folders: [],
    accounts: [],
    recent: [],
    // 回显本次的账户过滤(客户端据此确认"现在看的是哪个账号");null = 全局列表
    recentAccount: acct ? acct : null,
    notify: {
      enabled: top?.notify?.enabled !== false,
      channel: top?.notify?.channel ?? "auto",
      botId: top?.notify?.botId ?? "",
      targetId: top?.notify?.targetId ?? "",
      targetReady: deps.imReady?.() === true,
    },
    settingsTarget: deps.settingsTarget?.() ?? "none",
    archiveMode: top?.archive?.mode ?? "metadata",
    // 2026-11-30 需求「连接状态搬进配置页」:每个「账户/文件夹」的同步健康 + 上次成功 + 最近错误。
    // 数据源是归档库的 sync_state(watcher 每轮写),配置卡据此显示"哪条链路正常/需要重新授权"。
    health: [],
    // 收发与内容的当前有效值(配置卡里显示"默认/已改"用;改值仍走运行层设置)
    mail: {
      bodyLimit: Number(top?.bodyLimit ?? 0),
      attachMaxBytes: Number(top?.attachMaxBytes ?? 0),
    },
    // 只在部署层生效的开关,配置卡只读回显(write.enabled=工具注册期读,LLM=worker 快照)
    readonly: {
      writeEnabled: top?.write?.enabled === true,
      llmSummary: top?.llm?.digest?.enabled === true,
      llmSemantic: top?.llm?.semantic?.enabled === true,
      updateSource: String(top?.update?.source ?? ""),
    },
    warnings,
  };

  // 多账户显示(2026-10-23):按账户聚合;配置里的账户**即使还没有归档邮件也要出现**(显示 0/0),
  // 否则"新加了邮箱"这件事在浮动栏/面板里完全不可见。冷启动(store 未就绪)也带着这份骨架。
  const accountRows = new Map();
  for (const a of (Array.isArray(top?.accounts) ? top.accounts : [])) {
    if (a?.email) accountRows.set(a.email, { account: a.email, alias: a.alias || a.email, messages: 0, unread: 0 });
  }

  // M6.7(2026-10-30):**服务器实时计数**。来源 = 最近一轮 watcher 的 runFolder 结果
  // (open 后同连接 STATUS:MESSAGES/UNSEEN)。尤其 online 模式(不落库)下本地归档
  // 永远停旧,这是唯一可信的数字源。有实时数的账户行直接覆盖(number+source:"live"),
  // 归档聚合只给**没有**实时数的账户兜底。冷启动/首轮未跑时 live.at=null,浮动栏退回报归档数。
  const liveByAccount = new Map();
  const liveFolders = [];
  const ltResults = Array.isArray(watcher?.lastTick?.results) ? watcher.lastTick.results : [];
  for (const r of ltResults) {
    if (!r || typeof r !== "object" || !r.live || !r.account) continue;
    const entry = {
      account: String(r.account),
      folder: String(r.folder ?? ""),
      total: num(r.live.total, 0),
      unread: r.live.unread == null ? null : num(r.live.unread, 0),
      at: num(r.live.at, 0),
    };
    liveFolders.push(entry);
    const acc = liveByAccount.get(entry.account) ?? { account: entry.account, messages: 0, unread: 0, unreadKnown: true, at: 0 };
    acc.messages += entry.total;
    if (entry.unread == null) acc.unreadKnown = false;
    else acc.unread += entry.unread;
    acc.at = Math.max(acc.at, entry.at);
    liveByAccount.set(entry.account, acc);
  }
  for (const live of liveByAccount.values()) {
    const prev = accountRows.get(live.account);
    // 分文件夹明细(2026-10-30 监控文件夹选项):给浮动栏画「INBOX 230/1 · Projects 78/18」用。
    // 只列**本轮真实轮询到**的文件夹(配置里配了但本轮失败/未跑的不掺进来)。
    const folders = liveFolders
      .filter((f) => f.account === live.account)
      .map((f) => ({ folder: f.folder, total: f.total, unread: f.unread, at: f.at }));
    accountRows.set(live.account, {
      account: live.account,
      alias: prev?.alias || live.account,
      messages: live.messages,
      unread: live.unread,
      source: "live",
      at: live.at || null,
      unreadKnown: live.unreadKnown !== false,
      folders,
    });
  }
  view.accounts = [...accountRows.values()];

  const liveKnown = liveFolders.length > 0 && liveFolders.every((f) => f.unread != null);
  view.live = {
    at: liveFolders.length ? Math.max(...liveFolders.map((f) => f.at)) : null,
    folders: liveFolders,
    counts: {
      messages: liveFolders.reduce((n, f) => n + f.total, 0),
      unread: liveFolders.reduce((n, f) => n + (f.unread ?? 0), 0),
      known: liveKnown,
    },
  };

  // 最近一轮(给"上次检查:xx 前"用;null 表示还没跑过)
  const lt = watcher?.lastTick ?? null;
  if (lt) {
    const results = Array.isArray(lt.results) ? lt.results : [];
    view.lastCheck = {
      at: num(lt.now, 0),
      agoSeconds: Math.max(0, Math.round((now - num(lt.now, now)) / 1000)),
      fetched: results.reduce((n, r) => n + num(r?.fetched, 0), 0),
      failures: num(lt.failures, 0),
      folders: num(lt.total, results.length),
      paused: lt.paused === true,
      nextDelaySeconds: Math.round(num(lt.nextDelayMs, 0) / 1000),
      error: results.find((r) => r?.error)?.error ?? null,
    };
  }

  if (!store) {
    if (top?.watcher?.enabled !== false && !ws.reason) warnings.push("归档库尚未就绪(首轮抓取还没开始?)");
    else if (ws.reason) warnings.push(`watcher 未运行:${ws.reason}`);
    return view;
  }

  try {
    const rows = store.stats();
    view.folders = rows.map((r) => ({
      account: r.account, folder: r.folder, total: r.total, unread: r.unread, newestTs: r.newestTs ?? null,
    }));
    view.counts.messages = rows.reduce((n, r) => n + num(r.total, 0), 0);
    view.counts.unread = rows.reduce((n, r) => n + num(r.unread, 0), 0);
    view.counts.notices = store.countNotices?.() ?? 0;
    view.counts.noticesUnseen = store.countNotices?.({ unseenOnly: true }) ?? 0;
    view.counts.digestQueued = store.digestQueueSize?.() ?? 0;
    view.counts.tags = store.countTags?.() ?? 0;
    view.counts.facts = store.countFacts?.() ?? 0;
    // 按账户聚合(多账户显示):归档行 → 账户级合计;不在配置里的账户照样保留。
    // ⚠️ 已有服务器实时数的账户(source:"live")**不叠加**归档数 —— 实时数就是
    // 服务器真相,叠上归档数(online 模式下是旧档)只会得到错误的合计。
    for (const r of rows) {
      const key = String(r.account ?? "");
      if (!key) continue;
      const row = accountRows.get(key) ?? { account: key, alias: key, messages: 0, unread: 0 };
      if (row.source !== "live") {
        row.messages += num(r.total, 0);
        row.unread += num(r.unread, 0);
      }
      accountRows.set(key, row);
    }
    view.accounts = [...accountRows.values()];
    // 同步健康:sync_state 里 watcher 每轮写的 health/last_ok_at/last_error(B5/R3/R4 的产物)
    try {
      view.health = (store.listSyncState?.() ?? []).map((s) => ({
        account: String(s.account ?? ""),
        alias: accountRows.get(String(s.account ?? ""))?.alias ?? String(s.account ?? ""),
        folder: String(s.folder ?? ""),
        health: String(s.health ?? "unknown"),
        lastOkAt: num(s.last_ok_at, 0),
        lastError: s.last_error ? String(s.last_error) : "",
        lastUid: num(s.last_uid, 0),
      }));
    } catch { view.health = []; }
  } catch (e) {
    warnings.push(`归档库统计失败:${e?.message ?? e}`);
  }

  if (limit > 0) {
    // M6.7:online 模式不落库 → 本地 messages 表是切换前遗留的旧档,列出来只会误导
    // (2026-10-30 用户反馈"数据标签是旧档"的另一半)。跳过列表并说明原因。
    if (String(view.archiveMode) === "online") {
      view.recentUnavailable = true;
      warnings.push("online 模式不落库:最近邮件列表不可用(计数为服务器实时)");
    } else try {
      // 过滤路径:store 按账户过滤(查不到就是空数组,不报错);不过滤路径保持原样(全局列表)
      const listArgs = acct ? { account: acct, limit, unreadOnly: false } : { limit, unreadOnly: false };
      view.recent = store.listMessages(listArgs).map((m) => ({
        account: m.account, alias: accountRows.get(String(m.account ?? ""))?.alias ?? m.account,
        folder: m.folder, uid: num(m.uid, 0),
        subject: m.subject ?? "(无主题)", from: m.from_addr ?? "", dateTs: m.date_ts ?? null,
        seen: m.seen === 1 || m.seen === true, hasAttachment: m.has_attachment === 1,
        importance: m.importance ?? null, snippet: m.snippet ?? null,
      }));
    } catch (e) {
      warnings.push(`最近邮件读取失败:${e?.message ?? e}`);
    }
  }

  // 未看通知留痕(2026-10-30):浮动栏徽标「📬 N 新」的 N 就是它,但 online 模式下
  // recent 列表不可用,用户展开面板看不到那 N 封是什么 —— 把留痕原文列出来。
  // 留痕在任何归档模式下都会写(notify 先 record 再 deliver),所以 online 也有数据。
  // 2026-10-30 二番改造:留痕带 items([{uid,subject,from}])时**按封展开**成行 ——
  // 用户要"选中邮件、看得见 subject/发件人、能继续追问";旧留痕没有 items 就退回单行(标题+正文)。
  try {
    if (store && typeof store.listNotices === "function") {
      const noticeRows = (store.listNotices({ limit: 10, unseenOnly: true }) ?? []);
      const expanded = [];
      for (const n of noticeRows) {
        const mails = Array.isArray(n.items) ? n.items : [];
        if (mails.length) {
          for (const m of mails.slice(0, 8)) {          // 单条留痕最多展开 8 封,别把面板撑爆
            expanded.push({
              id: Number(n.id), uid: Number(m?.uid) || null,
              subject: String(m?.subject ?? "") || String(n.title ?? ""),
              from: String(m?.from ?? "") || null,
              account: n.account ?? "", folder: n.folder ?? "",
              at: Number(n.created_at ?? 0), noticeTitle: String(n.title ?? ""),
            });
          }
        } else {
          expanded.push({
            id: Number(n.id), uid: null,
            subject: String(n.title ?? ""), from: null,
            account: n.account ?? "", folder: n.folder ?? "",
            at: Number(n.created_at ?? 0), noticeTitle: String(n.title ?? ""), body: String(n.body ?? ""),
          });
        }
        if (expanded.length >= 14) break;               // 总行数同样封顶
      }
      view.notices = expanded.slice(0, 14);
    }
  } catch { /* 留痕列表拿不到就空着,不影响计数 */ }

  return view;
}

// ------------------------------------------------------------------ 处理器

/**
 * 组装两个动作的处理器。
 * @param {object} deps 见 buildStatusView,外加:
 *   check() → Promise<{fetched,failures,folders,directories}>:立刻跑一轮(由 index.js 提供,带并发闸门)
 */
/**
 * 组装两个动作的处理器。
 * @param {object} deps 见 buildStatusView,外加:
 *   check() → Promise<{fetched,failures,folders,directories}>:立刻跑一轮(由 index.js 提供,带并发闸门)
 *   persistAccounts(account) → Promise<{ok,via,reason?}>:配置页免重启添加/更新账号
 *   authDevice(email) → Promise<{ok,userCode,verificationUri,expires,reason?}>:发起设备码流
 *   authComplete(email) → Promise<{ok,email,reason?}>:完成设备码流,写入 token
 */
export function makeBridgeHandlers(deps) {
  let inFlight = null;   // 并发闸门:两次"立刻检查"合并成一次(IMAP 会话很贵)

  return {
    async status(body = {}) {
      const limit = Number(body?.limit);
      // 账户过滤(客户端"账号切换"用):只认字符串,去掉首尾空白;非字符串/空白 ⇒ 不过滤
      const rawAccount = body?.account;
      const account = typeof rawAccount === "string" ? rawAccount.trim() : "";
      return { ok: true, value: buildStatusView(deps, { recentLimit: Number.isFinite(limit) ? limit : RECENT_DEFAULT, account }) };
    },

    /** 立刻检查一次(用户点浮动栏的"检查")。**幂等**:正在跑就复用同一次。 */
    async check(body = {}) {
      const ws = deps.watcherState?.() ?? {};
      const w = deps.watcher?.() ?? null;
      if (w == null) {
        return { ok: false, code: "watcher-not-running", message: ws.reason ?? "watcher 未运行(可能是没有 timer 服务、未取到单实例锁,或已关闭)" };
      }
      // 暂停态下 tick() 会直接短路(不抓邮件),所以直接如实拒绝,别让用户以为检查过了
      if (ws.paused === true || deps.top?.()?.watcher?.enabled === false) {
        return { ok: false, code: "watcher-paused", message: ws.reason ?? "watcher 已暂停(watcher.enabled=false):先打开再检查" };
      }
      if (inFlight) return { ok: true, value: { ...(await inFlight), deduplicated: true } };
      try {
        inFlight = Promise.resolve().then(() => deps.check?.() ?? {});
        const r = await inFlight;
        // ⚠️ 2026-10-27 修:`status` 此前用 `recentLimit: 0` 构建 ⇒ 返回的 recent 是**空数组**,
        // 客户端拿它覆盖视图时会先把列表清空再重拉一次(界面"闪一下"、且看不到本轮抓到了什么)。
        // 这里改成带上真实的最近邮件(默认条数),并显式回传本轮结果(tick 的 fetched/failures),
        // 让"立刻检查"能被用户看出**真的同步了**。
        const ws = deps.watcherState?.() ?? {};
        return {
          ok: true,
          value: {
            ...r,
            deduplicated: false,
            status: buildStatusView(deps, { recentLimit: RECENT_DEFAULT }),
            after: {
              at: r?.at ?? Date.now(),
              fetched: Number(r?.fetched ?? 0),
              failures: Number(r?.failures ?? 0),
              folders: Number(r?.folders ?? 0),
              watcherRunning: ws.running !== false,
            },
          },
        };
      } catch (e) {
        return { ok: false, code: "check-failed", message: String(e?.message ?? e) };
      } finally {
        inFlight = null;
      }
    },

    /** dsh-im 的**真实**候选(机器人 + 投递目标),给配置卡做下拉用。 */
    async targets() {
      const im = deps.im?.() ?? null;
      if (!im || typeof im.listBots !== "function") {
        return { ok: false, code: "im-not-ready", message: "dsh-im 服务未就绪(dshIm 还没提供或未安装)" };
      }
      let list = [];
      try { list = (await im.listBots()) ?? []; }
      catch (e) { return { ok: false, code: "list-bots-failed", message: String(e?.message ?? e) }; }
      const bots = [];
      const targets = [];
      for (const b of list) {
        const botId = typeof b === "string" ? b : (b?.botId ?? b?.id);
        if (!botId) continue;
        const name = typeof b === "string" ? "" : (b?.name ?? "");
        const username = typeof b === "string" ? "" : (b?.username ?? "");
        bots.push({ botId, name, username });
        let rows = [];
        try { rows = (await im.listTargets(botId)) ?? []; } catch { continue; }
        for (const t of rows) {
          const targetId = t?.targetId ?? t?.id;
          if (targetId) targets.push({ botId, targetId, name: t?.name ?? "", kind: t?.kind ?? "", botName: name });
        }
      }
      const botsWithoutTargets = bots.filter((b) => !targets.some((t) => t.botId === b.botId)).map((b) => b.botId);
      return { ok: true, value: { bots, targets, botsWithoutTargets } };
    },

    /** 标记留痕为已看(浮动栏的"标为已看")。body.ids 缺省 = 全部;给了 ids = 只标这几条。 */
    async ack(body = {}) {
      const st = deps.store?.();
      if (!st || typeof st.markNotices !== "function") {
        return { ok: false, code: "store-not-ready", message: "存储未就绪" };
      }
      // ids=[] 在 markNotices 里会退化成"全部"(where 拼接语义),这里显式拦下,别误标
      let ids = null;
      if (Array.isArray(body?.ids)) {
        ids = body.ids.map(Number).filter((n) => Number.isFinite(n));
        if (ids.length === 0) return { ok: true, value: { marked: 0, ids: [] } };
      }
      const marked = st.markNotices({ ids, seenAt: Date.now() });
      return { ok: true, value: { marked, ids } };
    },

    /**
     * 标已读/未读(2026-11-29 需求):面板里直接改**服务器**状态。
     * body = { account, folder?, uid?, seen? }  —— 给 uid = 只改这一封;不给 uid = 改整个文件夹的未读。
     * 客户端**不替用户做决定**:seen 缺省 true(标已读),显式 false 才是标未读。
     */
    async markSeen(body = {}) {
      const account = String(body?.account ?? "").trim();
      if (!account) return { ok: false, code: "missing-account", message: "缺少 account(邮箱地址或别名)" };
      if (typeof deps.markSeen !== "function") {
        return { ok: false, code: "not-supported", message: "本插件未暴露标已读能力" };
      }
      const uid = body?.uid == null ? null : Number(body.uid);
      if (uid != null && !Number.isFinite(uid)) return { ok: false, code: "bad-uid", message: "uid 不是数字" };
      const seen = body?.seen !== false;
      try {
        const value = await deps.markSeen({ account, folder: String(body?.folder ?? "").trim(), uid, seen });
        return { ok: true, value };
      } catch (e) {
        return { ok: false, code: "mark-seen-failed", message: String(e?.message ?? e) };
      }
    },

    /** 配置卡「监控文件夹」多选框的数据源:真连 IMAP LIST 拿该账号的文件夹名。 */
    async folders(body = {}) {
      const account = String(body?.account ?? "").trim();
      if (!account) return { ok: false, code: "missing-account", message: "缺少 account(邮箱地址或别名)" };
      if (typeof deps.foldersList !== "function") {
        return { ok: false, code: "not-supported", message: "本插件未暴露文件夹列表能力" };
      }
      try {
        return { ok: true, value: { folders: await deps.foldersList(account) } };
      } catch (e) {
        return { ok: false, code: "folders-list-failed", message: String(e?.message ?? e) };
      }
    },

    /** 重置水位回填历史(2026-10-31):本地库与邮箱内容对齐的入口。body={account, folder?}。 */
    async resync(body = {}) {
      const account = String(body?.account ?? "").trim();
      if (!account) return { ok: false, code: "missing-account", message: "缺少 account(邮箱地址或别名)" };
      if (typeof deps.resync !== "function") {
        return { ok: false, code: "not-supported", message: "本插件未暴露重置水位能力" };
      }
      try {
        return { ok: true, value: await deps.resync({ account, folder: body?.folder }) };
      } catch (e) {
        return { ok: false, code: "resync-failed", message: String(e?.message ?? e) };
      }
    },

    /** 配置页:列出当前生效的账号(不含敏感信息,如 clientId/scopes 不回显)。 */
    async accounts(body = {}) {
      const top = deps.top?.() ?? {};
      const list = Array.isArray(top.accounts) ? top.accounts : [];
      const tokenStatus = deps.accountTokenStatus?.() ?? [];
      const statusMap = new Map(tokenStatus.map((s) => [s.email, s]));
      const deployed = deployedSetOf(deps);
      return { ok: true, value: { accounts: list.map((a) => {
        const st = statusMap.get(a.email);
        return {
          email: a.email, alias: a.alias, imapHost: a.imapHost, imapPort: a.imapPort,
          smtpHost: a.smtpHost, smtpPort: a.smtpPort, defaultFolder: a.defaultFolder,
          // 监控文件夹(2026-10-30):卡片要展示当前监控范围,并在「编辑」时预填
          folders: Array.isArray(a.folders) ? a.folders : [],
          authorized: st?.authorized ?? false,
          remainSeconds: st?.remainSeconds ?? 0,
          // 来源:deploy = cordis.patch.yml(配置页**删不掉**,只能改文件 + 重启 DSH);
          // runtime = 运行时层(配置页可增删)。卡片据此显示来源并禁用「删除」。
          source: deployed.has(a.email) ? "deploy" : "runtime",
        };
      }) } };
    },

    /** 配置页:免重启添加/更新一个账号。body = { email, alias, imapHost, imapPort, smtpHost, smtpPort, defaultFolder, folders? }
     *  folders(2026-10-30):字符串数组,要监控的文件夹;**不传/空 = 沿用该账号已配置的监控范围**(没有则默认 INBOX)。 */
    async accountsPut(body = {}) {
      if (!deps.persistAccounts) {
        return { ok: false, code: "not-supported", message: "本插件未暴露账号写入能力(需宿主支持 runtime 配置)" };
      }
      try {
        const r = await deps.persistAccounts(body);
        if (!r.ok) return { ok: false, code: r.reason || "write-failed", message: r.error || r.reason };
        return { ok: true, via: r.via };
      } catch (e) {
        return { ok: false, code: "accounts-put-failed", message: String(e?.message ?? e) };
      }
    },

    /** 配置页:删除一个账号 —— **只能删运行时层账号**。
     *
     *  生效账号是「部署层 ∪ 运行时层」的并集(index.js 的 runtimeRawOf),所以对部署层
     *  账号写一份"少了它"的运行时列表是删不掉的:2026-10-17 实测传 accounts:[] 之后,
     *  生效账号依旧是 peer@example.org。旧实现因此假成功(提示已保存、刷新后账号
     *  又回来,且没有任何解释);现在明确拒绝,并说清该去改哪。 */
    async accountsDelete(body = {}) {
      const email = String(body?.email ?? "").trim();
      if (!email) return { ok: false, code: "missing-email", message: "缺少 email" };
      const top = deps.top?.() ?? {};
      const current = Array.isArray(top.accounts) ? top.accounts : [];
      if (!current.some((a) => a.email === email)) {
        return { ok: false, code: "not-found", message: `账号 ${email} 不在账号列表中` };
      }
      if (deployedSetOf(deps).has(email)) {
        return {
          ok: false,
          code: "deployed-account",
          message: `账号 ${email} 来自部署层(cordis.patch.yml 的 accounts),配置页删不掉;`
            + "请编辑该文件里的 accounts 后重启 DSH。",
        };
      }
      if (typeof deps.replaceRuntimeAccounts !== "function") {
        return { ok: false, code: "delete-not-supported", message: "删除账号需要宿主支持 runtime.accounts 覆盖写入" };
      }
      // 只过滤**运行时层**那一份:若拿生效列表去写,会把部署层账号复制进运行时层,
      // 变成两份同名账号(覆盖语义上无害,但会让来源显示变得没法解释)。
      let runtimeList = current;
      try { if (typeof deps.runtimeAccounts === "function") runtimeList = deps.runtimeAccounts() ?? []; }
      catch { /* 取不到运行时层 → 退回生效列表(等价于旧行为) */ }
      const next = runtimeList.filter((a) => a.email !== email);
      if (next.length === runtimeList.length) {
        return { ok: false, code: "not-found", message: `账号 ${email} 不是运行时层账号,无需删除` };
      }
      try {
        const r = await deps.replaceRuntimeAccounts(next);
        if (!r.ok) return { ok: false, code: r.reason || "write-failed", message: r.error || r.reason };
        return { ok: true, via: r.via };
      } catch (e) {
        return { ok: false, code: "accounts-delete-failed", message: String(e?.message ?? e) };
      }
    },

    /** 浮动栏:列某封邮件的附件清单(不落盘、不读正文,只回名字/大小/类型)。 */
    async listAttachments(body = {}) {
      const account = String(body?.account ?? "").trim();
      const folder = String(body?.folder ?? "").trim();
      const uid = Number(body?.uid);
      if (!account) return { ok: false, code: "missing-account", message: "缺少 account" };
      if (!Number.isFinite(uid) || uid <= 0) return { ok: false, code: "bad-uid", message: "uid 必须是正整数" };
      if (typeof deps.listAttachments !== "function") {
        return { ok: false, code: "not-supported", message: "宿主未暴露附件读取能力(重启 DSH 后可用)" };
      }
      try {
        const r = await deps.listAttachments({ account, folder, uid });
        return { ok: true, value: r };
      } catch (e) {
        return { ok: false, code: kindCode(e, "attachments-failed"), message: apiMessage(e) };
      }
    },

    /** 浮动栏:取某一个附件的字节(base64)。只给面板"点开就看",不做落盘。 */
    async getAttachment(body = {}) {
      const account = String(body?.account ?? "").trim();
      const folder = String(body?.folder ?? "").trim();
      const uid = Number(body?.uid);
      const index = Number(body?.index);
      if (!account) return { ok: false, code: "missing-account", message: "缺少 account" };
      if (!Number.isFinite(uid) || uid <= 0) return { ok: false, code: "bad-uid", message: "uid 必须是正整数" };
      if (!Number.isInteger(index) || index < 1) return { ok: false, code: "bad-index", message: "index 必须是 ≥1 的整数(附件序号从 1 开始)" };
      if (typeof deps.getAttachment !== "function") {
        return { ok: false, code: "not-supported", message: "宿主未暴露附件读取能力(重启 DSH 后可用)" };
      }
      try {
        const r = await deps.getAttachment({ account, folder, uid, index });
        return { ok: true, value: r };
      } catch (e) {
        return { ok: false, code: kindCode(e, "attachment-failed"), message: apiMessage(e) };
      }
    },

    /** 配置页:发一条测试消息,验证 IM 通道真能发出去(与工具 action=test 同一条路径)。 */
    async notifyTest(body = {}) {
      if (typeof deps.notifyTest !== "function") {
        return { ok: false, code: "not-supported", message: "宿主未暴露通道自测能力(重启 DSH 后可用)" };
      }
      try {
        const r = await deps.notifyTest(body ?? {});
        return { ok: true, value: r };
      } catch (e) {
        return { ok: false, code: kindCode(e, "notify-test-failed"), message: apiMessage(e) };
      }
    },

    /** 配置页:为指定账号发起 OAuth2 设备码流。 */
    async authDevice(body = {}) {
      const email = String(body?.email ?? "").trim();
      if (!email) return { ok: false, code: "missing-email", message: "缺少 email" };
      if (!deps.authDevice) {
        return { ok: false, code: "not-supported", message: "本插件未暴露设备码发起能力" };
      }
      try {
        return await deps.authDevice(email);
      } catch (e) {
        return { ok: false, code: "auth-device-failed", message: String(e?.message ?? e) };
      }
    },

    /** 配置页:完成 OAuth2 设备码流,写入本地 token。 */
    async authComplete(body = {}) {
      const email = String(body?.email ?? "").trim();
      if (!email) return { ok: false, code: "missing-email", message: "缺少 email" };
      if (!deps.authComplete) {
        return { ok: false, code: "not-supported", message: "本插件未暴露设备码完成能力" };
      }
      try {
        return await deps.authComplete(email);
      } catch (e) {
        return { ok: false, code: "auth-complete-failed", message: String(e?.message ?? e) };
      }
    },
  };
}

// ------------------------------------------------------------------ 路由

/** 组装 webServer.register 要的精确路由(全部 POST + 回环守卫)。 */
export function makeBridgeRoutes(handlers, { guard = isTrustedBridgeRequest } = {}) {
  /** 仅守卫(回环+同源),不检查方法(方法由 postOnly/accountsMethods 做)。 */
  const admit = (req, res) => {
    if (!guard(req)) { writeJson(res, 403, { ok: false, code: "forbidden" }); return false; }
    return true;
  };
  /** 守卫 + 方法闸门;不通过时自己写完响应并返回 false。 */
  // /status /check /targets /auth/* 只允许 POST(防 CSRF / 被 <form> GET 触达)
  // /accounts 允许 GET(列表) / POST(增改) / DELETE(删除)
  const methodAllowed = (method, allowed) => allowed.includes(method ?? "");
  const requireMethod = (allowed) => (req, res) => {
    if (!methodAllowed(req.method, allowed)) {
      writeJson(res, 405, { ok: false, code: "method-not-allowed", message: `method not allowed: ${req.method ?? ""}` });
      return false;
    }
    return true;
  };
  const postOnly = requireMethod(["POST"]);
  const accountsMethods = requireMethod(["GET", "POST", "DELETE"]);
  const bodyOf = async (req, res) => {
    let body;
    try { body = await readJsonBody(req); } catch { body = undefined; }
    if (body === undefined) {
      // GET 请求通常没有 body,视为空对象
      if (req.method === "GET") return {};
      writeJson(res, 400, { ok: false, code: "body-unreadable", message: `请求体必须是 ≤${MAX_JSON_BODY_BYTES} 字节的 JSON 对象` });
      return undefined;
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      writeJson(res, 400, { ok: false, code: "body-unreadable", message: "请求体必须是 JSON 对象" });
      return undefined;
    }
    return body;
  };

  return [
    {
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/status`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.status(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "status-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/check`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.check(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "check-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 配置卡「监控文件夹」多选框:列某账号的 IMAP 文件夹(只读)
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/folders`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.folders(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "folders-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 重置水位回填历史(写水位,不碰邮件;幂等)
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/resync`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.resync(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "resync-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 配置卡的候选下拉数据源(只读)
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/targets`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.targets(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "targets-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 配置页账号管理:GET 列出,POST(action=put) 添加/更新,DELETE(action=delete 或 DELETE 方法) 删除
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/accounts`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!accountsMethods(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        const method = req.method ?? "";
        if (method === "GET") {
          try { writeJson(res, 200, await handlers.accounts(body)); }
          catch (e) { writeJson(res, 500, { ok: false, code: "accounts-failed", message: String(e?.message ?? e) }); }
        } else if (method === "POST") {
          if (body.action === "put") {
            try { writeJson(res, 200, await handlers.accountsPut(body)); }
            catch (e) { writeJson(res, 500, { ok: false, code: "accounts-put-failed", message: String(e?.message ?? e) }); }
          } else if (body.action === "delete") {
            try { writeJson(res, 200, await handlers.accountsDelete(body)); }
            catch (e) { writeJson(res, 500, { ok: false, code: "accounts-delete-failed", message: String(e?.message ?? e) }); }
          } else {
            // 默认当作 list
            try { writeJson(res, 200, await handlers.accounts(body)); }
            catch (e) { writeJson(res, 500, { ok: false, code: "accounts-failed", message: String(e?.message ?? e) }); }
          }
        } else if (method === "DELETE") {
          try { writeJson(res, 200, await handlers.accountsDelete(body)); }
          catch (e) { writeJson(res, 500, { ok: false, code: "accounts-delete-failed", message: String(e?.message ?? e) }); }
        } else {
          writeJson(res, 405, { ok: false, code: "method-not-allowed", message: `method not allowed: ${method}` });
        }
      },
    },
    {
      // 配置页:发起 OAuth2 设备码流
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/auth/device`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.authDevice(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "auth-device-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 配置页:完成 OAuth2 设备码流,写入 token
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/auth/complete`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.authComplete(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "auth-complete-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 浮动栏:把所有留痕标为已看(让"📬 N 新"徽标归零)
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/ack`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.ack(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "ack-failed", message: String(e?.message ?? e) }); }
      },
    },
    {
      // 浮动栏:把某封(或某文件夹的全部未读)在**服务器上**标为已读/未读。
      // 2026-11-29 需求:面板里不点进详情也能把已读状态写回服务器,并同步到其他客户端。
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/mark-seen`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.markSeen(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "mark-seen-failed", message: apiMessage(e) }); }
      },
    },
    {
      // 浮动栏:列某封邮件的附件清单(只回名字/大小/类型,不落盘、不读正文)。
      // 2026-11-29 需求:邮件行上的 📎 徽标点一下就要能看有哪些附件。
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/attachments`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.listAttachments(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "attachments-failed", message: apiMessage(e) }); }
      },
    },
    {
      // 浮动栏:取单个附件的字节(base64),由浏览器自己解码打开 —— 不写磁盘。
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/attachment`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.getAttachment(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "attachment-failed", message: apiMessage(e) }); }
      },
    },
    {
      // 配置页:发一条测试消息(与 mailbox_notify action=test 共用 notifyTestCore)。
      // 以前这条只能靠对话让 agent 代跑,用户在配置页里没法自证"通道到底通不通"。
      kind: "exact",
      path: `${MAILBOX_BRIDGE_PREFIX}/notify-test`,
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (!postOnly(req, res)) return;
        const body = await bodyOf(req, res);
        if (body === undefined) return;
        try { writeJson(res, 200, await handlers.notifyTest(body)); }
        catch (e) { writeJson(res, 500, { ok: false, code: "notify-test-failed", message: apiMessage(e) }); }
      },
    },
  ];
}
