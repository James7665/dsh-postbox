// test/bridge.test.mjs — M6.3:回环 HTTP 桥。
//
// 这条链的失效方式都很**安静**,所以每一条都要有看守:
//   ① 信任判定:回环 socket + 规范化 Host + 同源,缺一即 403(挡 CSRF / 局域网);
//   ② 方法闸门:非 POST 一律 405(防被 <img>/<form> 之类的 GET 触达);
//   ③ 体积闸门:超 16KB 的 body 直接 400,不把宿主读爆;
//   ④ 状态视图:计数/最近邮件/最近一轮都来自**活数据**(刷新才有意义);
//   ⑤ 并发闸门:两次"立刻检查"合并成一次 IMAP 轮次(不然双击就是两个会话);
//   ⑥ 暴露面:只有 status/check 两条路由,没有改配置、没有读正文。
import {
  MAILBOX_BRIDGE_PREFIX, MAX_JSON_BODY_BYTES, RECENT_MAX,
  isLoopbackAddress, isLoopbackHostname, parseAuthority, isSameOriginRequest,
  isTrustedBridgeRequest, buildStatusView, makeBridgeHandlers, makeBridgeRoutes, readJsonBody,
} from "../lib/bridge.js";
import { readFileSync } from "node:fs";

export const title = "回环 HTTP 桥(M6.3):信任判定/方法/体积/状态视图/并发闸门";

// ---------------------------------------------------------------- 假 req/res
function fakeReq({ method = "POST", host = "127.0.0.1:19387", origin, site, remote = "127.0.0.1", body = null, raw = null } = {}) {
  const headers = {};
  if (host !== null) headers.host = host;
  if (origin !== undefined) headers.origin = origin;
  if (site !== undefined) headers["sec-fetch-site"] = site;
  const bytes = raw !== null ? raw : (body === null ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  return {
    method, headers, socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() { for (const c of bytes) yield c; },
  };
}
function fakeRes() {
  return {
    status: 0, headers: null, body: null,
    writeHead(s, h) { this.status = s; this.headers = h; },
    end(b) { this.body = b; },
  };
}
const json = (res) => JSON.parse(res.body);

/** 造一个够用的 store 替身(计数 + 列表)。listMessages 支持按 account 过滤(与真 store 一致)。 */
function fakeStore({ messages = [], stats = null, notices = 0, unseen = 0, digest = 0, tags = 0, facts = 0, noticeRows = [] } = {}) {
  const fs = {
    stats: () => stats ?? [{ account: "a@x.com", folder: "INBOX", total: messages.length, unread: messages.filter((m) => !m.seen).length, newestTs: 1000 }],
    listMessages: ({ limit, account } = {}) => {
      const rows = account ? messages.filter((m) => m.account === account) : messages;
      return rows.slice(0, limit ?? 20);
    },
    countNotices: ({ unseenOnly } = {}) => (unseenOnly ? unseen : notices),
    digestQueueSize: () => digest,
    countTags: () => tags,
    countFacts: () => facts,
    // 未看通知留痕(2026-10-30):view.notices 的数据源;记录调用参数供断言
    listNotices: (opts = {}) => { fs.listNoticesOpts = opts; return noticeRows.slice(0, opts.limit ?? 20); },
  };
  return fs;
}

export async function run(h) {
  // ---------------------------------------------------------------- ① 回环判定
  {
    h.check("127.0.0.1 是回环", isLoopbackAddress("127.0.0.1"));
    h.check("::1 是回环", isLoopbackAddress("::1"));
    h.check("::ffff:127.0.0.1 是回环", isLoopbackAddress("::ffff:127.0.0.1"));
    h.check("10.0.0.5 不是回环", !isLoopbackAddress("10.0.0.5"));
    h.check("undefined 不是回环", !isLoopbackAddress(undefined));
    h.check("localhost 是回环主机名", isLoopbackHostname("localhost"));
    h.check("[::1] 是回环主机名", isLoopbackHostname("[::1]"));
    h.check("127.0.0.1 是回环主机名", isLoopbackHostname("127.0.0.1"));
    h.check("127.1.2.3 是回环主机名(整段 127/8)", isLoopbackHostname("127.1.2.3"));
    h.check("localhost.evil.com 不是回环主机名", !isLoopbackHostname("localhost.evil.com"));
    h.check("127.0.0.1.evil.com 不是回环主机名", !isLoopbackHostname("127.0.0.1.evil.com"));
    h.check("0.0.0.0 不是回环主机名", !isLoopbackHostname("0.0.0.0"));
  }

  // ---------------------------------------------------------------- ② Host 规范化
  {
    h.check("裸端口 Host 可解析", parseAuthority("127.0.0.1:19387") !== undefined);
    h.check("无端口 Host 可解析", parseAuthority("localhost") !== undefined);
    h.check("[::1]:80 可解析", parseAuthority("[::1]:80") !== undefined);
    h.check("前导零端口被拒(同源判定不能有歧义)", parseAuthority("127.0.0.1:080") === undefined);
    h.check("超范围端口被拒", parseAuthority("127.0.0.1:70000") === undefined);
    h.check("非数字端口被拒", parseAuthority("127.0.0.1:0x50") === undefined);
    h.check("带用户名被拒", parseAuthority("u@127.0.0.1") === undefined);
    h.check("带路径被拒", parseAuthority("127.0.0.1/x") === undefined);
    h.check("带空格被拒", parseAuthority(" 127.0.0.1") === undefined);
    h.check("空 Host 被拒", parseAuthority("") === undefined);
    const u = parseAuthority("127.0.0.1:19387")?.url;
    h.check("同源:Origin 与 Host 一致 → true", isSameOriginRequest({ headers: { origin: `http://${u.host}` } }, u));
    h.check("同源:Origin 不同 → false", !isSameOriginRequest({ headers: { origin: "http://evil.com" } }, u));
    h.check("同源:cross-site → false", !isSameOriginRequest({ headers: { "sec-fetch-site": "cross-site" } }, u));
    h.check("同源:无 Origin(非浏览器)→ true", isSameOriginRequest({ headers: {} }, u));
  }

  // ---------------------------------------------------------------- ③ 综合信任判定
  {
    const bad = (label, opts) => h.check(label, !isTrustedBridgeRequest(fakeReq(opts)), JSON.stringify(opts));
    const good = (label, opts) => h.check(label, isTrustedBridgeRequest(fakeReq(opts)), JSON.stringify(opts));
    good("127.0.0.1:19387 通过", {});
    good("localhost:19387 通过", { host: "localhost:19387" });
    good("[::1]:19387 通过", { host: "[::1]:19387" });
    good("大写 LocalHost 也通过(仍必须是字面回环名)", { host: "LocalHost:19387" });
    good("带同源 Origin 通过", { origin: "http://127.0.0.1:19387" });
    bad("非回环 socket → 拒", { remote: "10.0.0.5" });
    bad("没有 Host → 拒", { host: null });
    bad("外部域名 Host → 拒", { host: "evil.com" });
    bad("子域名伪装 → 拒", { host: "127.0.0.1.evil.com" });
    bad("五段 127 → 拒", { host: "127.0.0.1.5" });
    bad("跨站 Origin → 拒", { origin: "http://evil.com" });
    bad("sec-fetch-site=cross-site → 拒", { site: "cross-site" });
    bad("端口前导零 → 拒", { host: "127.0.0.1:080" });
    bad("0.0.0.0 监听地址 → 拒", { host: "0.0.0.0:19387" });
  }

  // ---------------------------------------------------------------- ④ 状态视图
  {
    const now = 1_000_000;
    const messages = [
      { account: "a@x.com", folder: "INBOX", uid: 3, subject: "三", from_addr: "x@y.z", date_ts: now - 1000, seen: 0, has_attachment: 1, importance: 80, snippet: "…" },
      { account: "a@x.com", folder: "INBOX", uid: 2, subject: null, from_addr: "p@q.r", date_ts: now - 2000, seen: 1, has_attachment: 0, importance: 10, snippet: null },
    ];
    const store = fakeStore({ messages, notices: 7, unseen: 3, digest: 4, tags: 5, facts: 6 });
    const deps = {
      now: () => now,
      top: () => ({ watcher: { enabled: true }, pollIntervalSeconds: 60, notify: { enabled: true, channel: "auto", botId: "b", targetId: "t" }, archive: { mode: "metadata" } }),
      watcher: () => ({ lastTick: { now: now - 30_000, results: [{ fetched: 2 }, { fetched: 1, error: "x" }], failures: 1, total: 2, nextDelayMs: 60_000, paused: false } }),
      watcherState: () => ({ running: true, locked: true, paused: false, reason: null, folders: 2 }),
      store: () => store,
      imReady: () => true,
      settingsTarget: () => "host",
    };
    const v = buildStatusView(deps);
    h.eq("watcher.folders 来自状态", v.watcher.folders, 2);
    h.eq("轮询间隔", v.watcher.pollIntervalSeconds, 60);
    h.eq("消息总数", v.counts.messages, 2);
    h.eq("未读数", v.counts.unread, 1);
    h.eq("通知留痕数", v.counts.notices, 7);
    h.eq("未读留痕数", v.counts.noticesUnseen, 3);
    h.eq("日报缓冲", v.counts.digestQueued, 4);
    h.eq("标签数", v.counts.tags, 5);
    h.eq("事实数", v.counts.facts, 6);
    h.eq("文件夹行", v.folders.length, 1);
    h.eq("最近一轮 fetched 求和", v.lastCheck.fetched, 3);
    h.eq("最近一轮失败数", v.lastCheck.failures, 1);
    h.eq("最近一轮距今秒数", v.lastCheck.agoSeconds, 30);
    h.eq("最近一轮的错误摘要", v.lastCheck.error, "x");
    h.eq("最近邮件条数", v.recent.length, 2);
    h.eq("无主题有占位", v.recent[1].subject, "(无主题)");
    h.eq("已读标记", v.recent[1].seen, true);
    h.eq("附件标记", v.recent[0].hasAttachment, true);
    h.eq("IM 目标就绪", v.notify.targetReady, true);
    h.eq("写入真相标注", v.settingsTarget, "host");
    h.eq("归档模式", v.archiveMode, "metadata");
    h.eq("没有告警", v.warnings.length, 0);
    // 2026-11-30:配置页要展示「链路健康 + 收发参数 + 只读开关」
    h.check("health 是数组(没有 sync_state 时为空)", Array.isArray(v.health) && v.health.length === 0, JSON.stringify(v.health));
    // top 里没给就是 0(fake 的 top 只有必需字段);真实 top 由 resolveTop 一定带这两个值
    h.eq("mail 回显正文截断(缺省 = 0,不编造)", v.mail.bodyLimit, 0);
    const withMail = buildStatusView({ ...deps, top: () => ({ ...deps.top(), bodyLimit: 4000, attachMaxBytes: 26214400, write: { enabled: true }, llm: { digest: { enabled: true }, semantic: { enabled: false } }, update: { source: "npmmirror" } }) });
    h.eq("mail 回显正文截断", withMail.mail.bodyLimit, 4000);
    h.eq("mail 回显附件上限", withMail.mail.attachMaxBytes, 26214400);
    h.eq("只读回显写工具开关", withMail.readonly.writeEnabled, true);
    h.eq("只读回显 LLM 摘要", withMail.readonly.llmSummary, true);
    h.eq("只读回显 LLM 语义", withMail.readonly.llmSemantic, false);
    h.eq("只读回显更新源", withMail.readonly.updateSource, "npmmirror");
    h.eq("只读回显写工具开关(默认关)", v.readonly.writeEnabled, false);
    h.eq("只读回显 LLM(默认关)", v.readonly.llmSummary, false);
    // 有 sync_state 时:账户/文件夹/健康/上次成功/最近错误 都要原样搬出来
    const withState = buildStatusView({
      ...deps,
      store: () => ({ ...store, listSyncState: () => [
        { account: "a@x.com", folder: "INBOX", health: "auth-error", last_ok_at: now - 90_000, last_error: "账户未授权", last_uid: 9 },
      ] }),
    });
    h.eq("health 有行", withState.health.length, 1);
    h.eq("health 的 health 字段", withState.health[0].health, "auth-error");
    h.eq("health 带别名", withState.health[0].alias, "a@x.com");
    h.eq("health 上次成功时间", withState.health[0].lastOkAt, now - 90_000);
    h.eq("health 最近错误", withState.health[0].lastError, "账户未授权");
    // recent 上限 & 关掉 recent
    h.eq("recent 可按 limit 收窄", buildStatusView(deps, { recentLimit: 1 }).recent.length, 1);
    h.eq("recentLimit=0 时不取最近邮件", buildStatusView(deps, { recentLimit: 0 }).recent.length, 0);
    h.check("RECENT_MAX 是上限", RECENT_MAX >= 1 && buildStatusView(deps, { recentLimit: 9999 }).recent.length <= RECENT_MAX);

    // ---- 多账户汇总(2026-10-23):按账户聚合;配置里零邮件账户也要出现 ----
    h.eq("无配置账户时从归档行推导出账户", v.accounts.length, 1);
    h.eq("推导行 alias 回退为账户名", v.accounts[0].alias, "a@x.com");
    h.eq("推导行聚合未读", v.accounts[0].unread, 1);
    const multi = buildStatusView({
      ...deps,
      top: () => ({ ...deps.top(), accounts: [
        { email: "a@x.com", alias: "主号" },
        { email: "b@x.com", alias: "二号" },
      ] }),
    });
    h.eq("配置双账户 → 两行(零邮件也出现)", multi.accounts.length, 2);
    h.eq("账户 0 聚合总数", multi.accounts[0].messages, 2);
    h.eq("账户 0 聚合未读", multi.accounts[0].unread, 1);
    h.eq("零邮件账户为 0/0", `${multi.accounts[1].messages}/${multi.accounts[1].unread}`, "0/0");
    h.eq("零邮件账户带 alias", multi.accounts[1].alias, "二号");
    h.eq("recent 行带配置 alias", multi.recent[0].alias, "主号");
    const noCfg = buildStatusView({ ...deps, top: () => ({ ...deps.top(), accounts: [{ email: "b@x.com", alias: "二号" }] }) });
    h.eq("recent 账户不在配置里时 alias 回退", noCfg.recent[0].alias, "a@x.com");
    h.eq("归档行账户不在配置里也保留", noCfg.accounts.length, 2);

    // ---- 2026-10-30 实时计数 + 监控文件夹:live 覆盖账户行,并带分文件夹明细 ----
    const liveDeps = {
      ...deps,
      watcher: () => ({ lastTick: { now: now - 30_000, results: [
        { fetched: 0, account: "a@x.com", folder: "INBOX", live: { total: 230, unread: 1, at: now - 30_000 } },
        { fetched: 0, account: "a@x.com", folder: "INBOX/Projects", live: { total: 78, unread: 18, at: now - 30_000 } },
        { fetched: 0, account: "b@x.com", folder: "INBOX", live: { total: 24, unread: null, at: now - 30_000 } },
      ], failures: 0, total: 3, nextDelayMs: 60_000, paused: false } }),
    };
    const lv = buildStatusView(liveDeps);
    h.eq("live 聚合:总数 230+78+24", lv.live.counts.messages, 332);
    h.eq("live 聚合:未读 1+18(null 不计)", lv.live.counts.unread, 19);
    h.eq("live 聚合:有 null → known=false", lv.live.counts.known, false);
    h.eq("live 账户行标 source=live", lv.accounts[0].source, "live");
    h.eq("live 账户行覆盖归档总数(不双计)", lv.accounts[0].messages, 308);
    h.eq("live 账户行未读合计", lv.accounts[0].unread, 19);
    h.check("live 账户行带分文件夹明细(监控文件夹选项)",
      Array.isArray(lv.accounts[0].folders) && lv.accounts[0].folders.length === 2
      && lv.accounts[0].folders[0].folder === "INBOX" && lv.accounts[0].folders[0].total === 230 && lv.accounts[0].folders[0].unread === 1
      && lv.accounts[0].folders[1].folder === "INBOX/Projects" && lv.accounts[0].folders[1].unread === 18,
      JSON.stringify(lv.accounts[0].folders));
    h.eq("live 账户行 at 来自该账户最近一轮", lv.accounts[0].at, now - 30_000);
    h.eq("单文件夹账户也带明细数组", lv.accounts[1]?.folders?.length, 1);
    h.eq("STATUS 没给未读 → null 透传(不冒充 0)", lv.accounts[1]?.folders?.[0]?.unread, null);
    const coldLive = buildStatusView(deps);
    h.check("无 live 数据的账户行不带 folders(归档兜底,兼容旧客户端)",
      coldLive.accounts.every((a) => !("folders" in a)), JSON.stringify(coldLive.accounts));

    // store 还没就绪(首轮抓取之前):不炸,并且给出可读的告警
    const cold = buildStatusView({ ...deps, store: () => null, watcher: () => null, watcherState: () => ({ running: false, locked: false, reason: "watcher 尚未启动" }) });
    h.eq("冷启动 counts 全 0", cold.counts.messages, 0);
    h.check("冷启动给出告警", cold.warnings.length >= 1 && /watcher/.test(cold.warnings[0]), cold.warnings.join(" | "));

    // 统计抛错时降级(只告警,不 500)
    const broken = buildStatusView({ ...deps, store: () => ({ stats() { throw new Error("db locked"); }, listMessages() { throw new Error("db locked"); } }) });
    h.check("统计失败降级为告警", broken.warnings.some((w) => /db locked/.test(w)), broken.warnings.join(" | "));
    h.eq("统计失败时计数保持 0", broken.counts.messages, 0);

    // 设置里关掉 watcher:enabled=false 要如实反映
    const off = buildStatusView({ ...deps, top: () => ({ watcher: { enabled: false }, pollIntervalSeconds: 60, notify: { enabled: false }, archive: {} }) });
    h.eq("enabled=false 如实反映", off.watcher.enabled, false);

    // **关通知只留痕,状态照旧**:浮动栏的计数来自归档库,与 notify.enabled 完全解耦
    // (否则用户一关通知,浮动栏就变成空的,看起来像"插件坏了")
    h.eq("关通知后消息计数照旧", off.counts.messages, 2);
    h.eq("关通知后未读照旧", off.counts.unread, 1);
    h.eq("关通知后留痕计数照旧", off.counts.notices, 7);
    h.eq("notify.enabled 如实为 false", off.notify.enabled, false);
    h.check("关通知不产生告警", (off.warnings ?? []).length === 0, JSON.stringify(off.warnings));

    // 关 watcher(watcher.enabled=false)时也一样:计数还在(只影响"要不要抓",不影响"已经有什么")
    const paused = buildStatusView({ ...deps, top: () => ({ watcher: { enabled: false }, pollIntervalSeconds: 300, notify: { enabled: true }, archive: {} }) });
    h.eq("关 watcher 后计数仍在", paused.counts.messages, 2);
    h.eq("轮询间隔如实反映(300s)", paused.watcher.pollIntervalSeconds, 300);
  }

  // ---------------------------------------------------------------- ④b 按账户过滤最近邮件(客户端"账号切换"用)
  //  浮动栏切账号时,客户端要能只拿**该账号**的最近邮件;host 侧只加一个过滤参数,
  //  不动信任模型/路由/方法闸门。过滤后一行都没有也只是空数组,不是错误。
  {
    const now = 2_000_000;
    const accMessages = [
      { account: "a@outlook.com", folder: "INBOX", uid: 11, subject: "甲一", from_addr: "a1@x.y", date_ts: now - 1000, seen: 0, has_attachment: 0, importance: null, snippet: "a1" },
      { account: "b@outlook.com", folder: "INBOX", uid: 22, subject: "乙一", from_addr: "b1@x.y", date_ts: now - 2000, seen: 1, has_attachment: 0, importance: null, snippet: "b1" },
      { account: "a@outlook.com", folder: "INBOX", uid: 10, subject: "甲二", from_addr: "a2@x.y", date_ts: now - 3000, seen: 1, has_attachment: 0, importance: null, snippet: "a2" },
    ];
    const accStore = fakeStore({
      messages: accMessages,
      stats: [
        { account: "a@outlook.com", folder: "INBOX", total: 2, unread: 1, newestTs: now - 1000 },
        { account: "b@outlook.com", folder: "INBOX", total: 1, unread: 0, newestTs: now - 2000 },
      ],
    });
    const accDeps = {
      now: () => now,
      top: () => ({ watcher: { enabled: true }, pollIntervalSeconds: 60, notify: { enabled: true }, archive: { mode: "metadata" }, accounts: [
        { email: "a@outlook.com", alias: "主号" },
        { email: "b@outlook.com", alias: "二号" },
      ] }),
      watcher: () => null,
      watcherState: () => ({ running: true, locked: true, reason: null }),
      store: () => accStore,
      imReady: () => true,
      settingsTarget: () => "host",
    };
    const hh = makeBridgeHandlers(accDeps);

    // 带 account → 只回该账户的最近邮件,并回显过滤条件
    const one = await hh.status({ account: "a@outlook.com" });
    h.eq("status:带 account 只回该账户的最近邮件", one.value.recent.map((m) => m.account), ["a@outlook.com", "a@outlook.com"]);
    h.eq("status:回显 recentAccount", one.value.recentAccount, "a@outlook.com");
    h.eq("status:过滤后的行仍带配置 alias", one.value.recent[0].alias, "主号");

    // 不带 account → 仍是全局列表
    const all = await hh.status({});
    h.eq("status:不带 account → 全局最近邮件", all.value.recent.length, 3);
    h.eq("status:不带 account → recentAccount 为 null", all.value.recentAccount, null);

    // 空白 account → 当作没过滤
    const blank = await hh.status({ account: "   " });
    h.eq("status:空白 account → 仍是全局列表", blank.value.recent.length, 3);
    h.eq("status:空白 account → recentAccount 为 null", blank.value.recentAccount, null);

    // 非字符串 account → 当作没过滤,且不抛错
    const bad = await hh.status({ account: 123 });
    h.eq("status:非字符串 account 不抛错", bad.ok, true);
    h.eq("status:非字符串 account → 仍是全局列表", bad.value.recent.length, 3);
    h.eq("status:非字符串 account → recentAccount 为 null", bad.value.recentAccount, null);

    // 过滤时各账户计数仍要正确(过滤的是"最近邮件",不是"统计口径")
    h.eq("status:过滤时账户计数不变", one.value.accounts.map((a) => `${a.account}:${a.messages}/${a.unread}`), ["a@outlook.com:2/1", "b@outlook.com:1/0"]);

    // 过滤不到任何行 ⇒ 空数组 + 不报错
    const none = await hh.status({ account: "c@outlook.com" });
    h.eq("status:过滤不到行 → recent 为空数组", none.value.recent, []);
    h.eq("status:过滤不到行 → 不产生告警", none.value.warnings.length, 0);
    h.eq("status:过滤不到行 → recentAccount 照旧回显", none.value.recentAccount, "c@outlook.com");

    // 读取抛错 ⇒ 降级为告警,recent 留空(过滤路径同样如此)
    const brokenStore = { stats: () => [], listMessages: () => { throw new Error("db locked"); } };
    const broken = await makeBridgeHandlers({ ...accDeps, store: () => brokenStore }).status({ account: "a@outlook.com" });
    h.eq("status:过滤路径读取抛错 → recent 留空", broken.value.recent, []);
    h.check("status:过滤路径读取抛错 → 有告警", broken.value.warnings.some((w) => /db locked/.test(w)), broken.value.warnings.join(" | "));
    h.eq("status:过滤路径读取抛错 → recentAccount 照旧回显", broken.value.recentAccount, "a@outlook.com");

    // limit 的老规矩不变(有限数字 → 用它;否则用默认值)
    h.eq("status:limit 仍按传入值收窄", (await hh.status({ account: "a@outlook.com", limit: 1 })).value.recent.length, 1);
    h.eq("status:limit 非法 → 用默认值", (await hh.status({ account: "a@outlook.com", limit: "abc" })).value.recent.length, 2);

    // 直接用 buildStatusView 的 account 选项也一样
    const direct = buildStatusView(accDeps, { account: "b@outlook.com" });
    h.eq("buildStatusView:account 选项只回该账户", direct.recent.map((m) => m.account), ["b@outlook.com"]);
    h.eq("buildStatusView:account 选项回显", direct.recentAccount, "b@outlook.com");
    h.eq("buildStatusView:不带 account 选项 → recentAccount 为 null", buildStatusView(accDeps).recentAccount, null);
  }

  // ---------------------------------------------------------------- ⑤ 路由:暴露面/方法/体积
  {
    const handlers = makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({ reason: "没跑" }),
      store: () => null, imReady: () => false, settingsTarget: () => "file",
    });
    const routes = makeBridgeRoutes(handlers);
    h.eq("十三条路由(status/check/folders/resync/targets/accounts/auth×2/ack/mark-seen/attachments×2/notify-test)", routes.length, 13);
    h.eq("路由 1 是精确匹配", routes[0].kind, "exact");
    h.eq("状态路由路径", routes[0].path, `${MAILBOX_BRIDGE_PREFIX}/status`);
    h.eq("检查路由路径", routes[1].path, `${MAILBOX_BRIDGE_PREFIX}/check`);
    h.eq("文件夹列表路由路径(2026-10-30 新增)", routes[2].path, `${MAILBOX_BRIDGE_PREFIX}/folders`);
    h.eq("重置水位路由路径(2026-10-31 新增)", routes[3].path, `${MAILBOX_BRIDGE_PREFIX}/resync`);
    h.eq("候选路由路径", routes[4].path, `${MAILBOX_BRIDGE_PREFIX}/targets`);
    // 2026-11-29:新增 /mark-seen(改服务器 \Seen)与 /attachments + /attachment(只读附件,不落盘)。
    // 下面这条守住"暴露面别长歪"的底线:不发信、不改配置、不吐整封原文。
    h.check("暴露面里没有发信/移动/原文/配置类路由", !routes.some((r) => /send|move|raw|read|config|set/.test(r.path)), routes.map((r) => r.path).join(" "));
    h.eq("标已读路由", routes[9].path, `${MAILBOX_BRIDGE_PREFIX}/mark-seen`);
    h.eq("附件清单路由(2026-11-29 新增)", routes[10].path, `${MAILBOX_BRIDGE_PREFIX}/attachments`);
    h.eq("单附件字节路由(2026-11-29 新增)", routes[11].path, `${MAILBOX_BRIDGE_PREFIX}/attachment`);
    h.eq("通道自测路由(2026-11-30 新增)", routes[12].path, `${MAILBOX_BRIDGE_PREFIX}/notify-test`);
    h.eq("前缀是 /api/mailbox", MAILBOX_BRIDGE_PREFIX, "/api/mailbox");

    const route = Object.fromEntries(routes.map((r) => [r.path, r.handler]));

    // 信任失败 → 403,且**不**回显任何邮件数据
    const res403 = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ remote: "10.0.0.5" }), res403);
    h.eq("非回环 → 403", res403.status, 403);
    h.eq("403 只说 forbidden", json(res403).code, "forbidden");
    h.check("403 不泄漏状态字段", json(res403).value === undefined);

    const res403b = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ host: "evil.com" }), res403b);
    h.eq("外部 Host → 403", res403b.status, 403);

    // 非 POST → 405
    const res405 = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ method: "GET" }), res405);
    h.eq("GET → 405", res405.status, 405);
    h.eq("405 带 code", json(res405).code, "method-not-allowed");

    // 坏 body → 400
    const resBad = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ raw: [Buffer.from("{not json")] }), resBad);
    h.eq("坏 JSON → 400", resBad.status, 400);
    h.eq("400 带 code", json(resBad).code, "body-unreadable");

    // 超体积 → 400(且不把整个 body 读完)
    const resBig = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ raw: [Buffer.alloc(MAX_JSON_BODY_BYTES + 1, 0x20)] }), resBig);
    h.eq(`超过 ${MAX_JSON_BODY_BYTES} 字节 → 400`, resBig.status, 400);
    h.eq("大 body 也是 body-unreadable", json(resBig).code, "body-unreadable");

    // 数组 body 也拒(必须是对象)
    const resArr = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ body: [1, 2] }), resArr);
    h.eq("数组 body → 400", resArr.status, 400);

    // 正常 status
    const resOk = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/status`](fakeReq({ body: { limit: 3 } }), resOk);
    h.eq("正常 status → 200", resOk.status, 200);
    h.eq("响应 ok:true", json(resOk).ok, true);
    h.eq("响应带 at", typeof json(resOk).value.at, "number");
    h.eq("content-type 是 JSON", resOk.headers["content-type"], "application/json; charset=utf-8");
    h.eq("禁缓存", resOk.headers["cache-control"], "no-store");

    // check:watcher 不在 → 明确拒绝(而不是假装检查过)
    const resChk = fakeRes();
    await route[`${MAILBOX_BRIDGE_PREFIX}/check`](fakeReq({ body: {} }), resChk);
    h.eq("无 watcher 时 HTTP 仍是 200(业务失败在 body 里)", resChk.status, 200);
    h.eq("code=watcher-not-running", json(resChk).code, "watcher-not-running");
    h.check("说明原因", /没跑/.test(json(resChk).message), json(resChk).message);
  }

  // ---------------------------------------------------------------- ⑥ check:并发闸门 + 暂停态
  {
    let ticks = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    // 用显式对象(而不是闭包自引用)提供 tick,避免循环依赖
    const watcherRef = { tick: async () => { ticks++; await gate; return { now: 5, results: [{ fetched: 2 }], failures: 0, total: 1, nextDelayMs: 30_000 }; } };
    const h2 = makeBridgeHandlers({
      now: () => 1, top: () => ({ watcher: { enabled: true } }),
      watcher: () => watcherRef,
      watcherState: () => ({ running: true, locked: true, paused: false }),
      store: () => null, imReady: () => false, settingsTarget: () => "file",
      check: async () => {
        const t = await watcherRef.tick();
        return { at: t.now, fetched: t.results.reduce((n, r) => n + (r.fetched ?? 0), 0), failures: t.failures, folders: t.total, nextDelaySeconds: 30 };
      },
    });
    const p1 = h2.check({});
    const p2 = h2.check({});           // 同一时刻的第二次点击
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    h.eq("两次点击只跑一轮 IMAP", ticks, 1);
    h.check("第一次不是去重", r1.value.deduplicated === false);
    h.check("第二次标记为去重", r2.value.deduplicated === true, JSON.stringify(r2.value));
    h.eq("取回封数", r1.value.fetched, 2);

    // ---- 2026-10-27:check 的回执与视图 ----
    // 此前 `status` 用 `recentLimit: 0` 构建 ⇒ 回传的 recent 恒为空数组,客户端拿它覆盖视图时
    // 会先把列表清空再重拉(界面闪一下),用户也看不出"这一轮到底同步了什么"。
    h.check("check 回传的 status 带真实 recent(不是空数组)", Array.isArray(r1.value.status?.recent));
    h.check("check 回传 after 小结(供界面说人话)",
      r1.value.after && r1.value.after.fetched === 2 && r1.value.after.failures === 0,
      JSON.stringify(r1.value.after));
    h.check("after 带 watcherRunning", r1.value.after?.watcherRunning === true);
    h.check("after 有时间戳", typeof r1.value.after?.at === "number");

    // 暂停态:拒绝并说明(不静默短路)
    const paused = makeBridgeHandlers({
      now: () => 1, top: () => ({ watcher: { enabled: false } }),
      watcher: () => watcherRef, watcherState: () => ({ running: true, paused: true, reason: "watcher 已暂停(watcher.enabled=false)" }),
      store: () => null, imReady: () => false, settingsTarget: () => "file",
      check: async () => ({ fetched: 0 }),
    });
    const rp = await paused.check({});
    h.eq("暂停态 code=watcher-paused", rp.code, "watcher-paused");
    h.check("暂停态的说明能行动", /watcher\.enabled=false/.test(rp.message), rp.message);

    // check 抛错 → check-failed(不让 HTTP 500 掩盖原因)
    const throwing = makeBridgeHandlers({
      now: () => 1, top: () => ({ watcher: { enabled: true } }),
      watcher: () => ({ tick: async () => {} }), watcherState: () => ({ running: true, paused: false }),
      store: () => null, imReady: () => false, settingsTarget: () => "file",
      check: async () => { throw new Error("IMAP 连接超时"); },
    });
    const re = await throwing.check({});
    h.eq("check 抛错 → check-failed", re.code, "check-failed");
    h.check("错误原因被带出来", /IMAP 连接超时/.test(re.message), re.message);
    // 抛错之后闸门必须放开,否则"检查"永远卡住
    const again = await throwing.check({});
    h.eq("抛错后闸门已释放(不会永久卡住)", again.code, "check-failed");
  }

  // ---------------------------------------------------------------- ⑥b targets 候选(配置卡下拉用)
  {
    const fakeIm = {
      listBots: async () => [{ botId: "telegram_abc", name: "DSH(O)", username: "demo_dsh_bot" }],
      listTargets: async (botId) => (botId === "telegram_abc" ? [{ targetId: "12345", name: "demo", kind: "direct" }] : []),
    };
    const ht = makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => true, settingsTarget: () => "host", im: () => fakeIm,
    });
    const rt = await ht.targets({});
    h.eq("targets:ok", rt.ok, true);
    h.eq("targets:带出机器人", rt.value.bots.map((b) => b.botId), ["telegram_abc"]);
    h.eq("targets:带出机器人名(供下拉显示)", rt.value.bots[0].name, "DSH(O)");
    h.eq("targets:带出真实目标", rt.value.targets.map((t) => `${t.botId}/${t.targetId}`), ["telegram_abc/12345"]);
    h.eq("targets:目标详情可读", rt.value.targets[0].name, "demo");
    h.eq("targets:该机器人有目标 ⇒ botsWithoutTargets 为空", rt.value.botsWithoutTargets, []);

    // 接了机器人但没人跟它说过话 ⇒ 目标为空,但必须能区分出"有机器人"
    const noTarget = makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => true, settingsTarget: () => "host",
      im: () => ({ listBots: async () => [{ botId: "telegram_x", name: "X" }], listTargets: async () => [] }),
    });
    const rt2 = await noTarget.targets({});
    h.eq("无目标时仍 ok(客户端据此提示去发消息)", rt2.ok, true);
    h.eq("无目标时 targets 为空", rt2.value.targets, []);
    h.eq("无目标时点名是谁没有目标", rt2.value.botsWithoutTargets, ["telegram_x"]);

    // dshIm 不可用 ⇒ 明确 code,不是空响应
    const noIm = makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host", im: () => null,
    });
    h.eq("dshIm 未就绪 ⇒ im-not-ready", (await noIm.targets({})).code, "im-not-ready");
    h.eq("机器列表抛错 ⇒ list-bots-failed", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => true, settingsTarget: () => "host",
      im: () => ({ listBots: async () => { throw new Error("dsh-im 崩了"); } }),
    }).targets({})).code, "list-bots-failed");
  }

  // ---------------------------------------------------------------- ⑥c ack(浮动栏的"标为已看")
  {
    const acked = [];
    const ha = makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => ({ markNotices: (opts) => { acked.push(opts); return 3; } }),
      imReady: () => false, settingsTarget: () => "host",
    });
    const ra = await ha.ack({});
    h.eq("ack:ok", ra.ok, true);
    h.eq("ack:返回标了 3 条", ra.value.marked, 3);
    h.check("ack:seenAt 是数字时间戳", Number.isFinite(acked[0]?.seenAt), JSON.stringify(acked[0]));
    h.eq("store 没有 markNotices ⇒ store-not-ready", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => ({}), imReady: () => false, settingsTarget: () => "host",
    }).ack({})).code, "store-not-ready");
    h.eq("store 未就绪(null)⇒ store-not-ready", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
    }).ack({})).code, "store-not-ready");
    // 单条已看(2026-10-30):ids 直传(数字化+去非数);ids=[] 必须拦下 —— markNotices 的 where
    // 拼接语义会把空数组退化成"全部",误标所有留痕。
    acked.length = 0;
    const rids = await ha.ack({ ids: [3, "x", 1] });
    h.eq("ack(ids):只标这两条", JSON.stringify(acked[0]?.ids ?? null), JSON.stringify([3, 1]));
    h.eq("ack(ids):返回同样数字化的 ids", JSON.stringify(rids.value?.ids ?? null), JSON.stringify([3, 1]));
    acked.length = 0;
    const rempty = await ha.ack({ ids: [] });
    h.eq("ack(空数组):不碰库,标 0 条", rempty.value?.marked, 0);
    h.check("ack(空数组):markNotices 没被调用", acked.length === 0, JSON.stringify(acked));
  }

  // ---------------------------------------------------------------- ⑥c2 markSeen(浮动栏「标为已读」,2026-11-29)
  {
    const base = { now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}), store: () => null, imReady: () => false, settingsTarget: () => "host" };
    h.eq("markSeen:缺 account ⇒ missing-account", (await makeBridgeHandlers({ ...base, markSeen: async () => ({}) }).markSeen({})).code, "missing-account");
    h.eq("markSeen:没暴露 deps.markSeen ⇒ not-supported", (await makeBridgeHandlers(base).markSeen({ account: "a@x.com", uid: 1 })).code, "not-supported");
    h.eq("markSeen:uid 非数字 ⇒ bad-uid",
      (await makeBridgeHandlers({ ...base, markSeen: async () => ({}) }).markSeen({ account: "a@x.com", uid: "abc" })).code, "bad-uid");

    const calls = [];
    const hh = makeBridgeHandlers({ ...base, markSeen: async (req) => { calls.push(req); return { marked: req.uid == null ? 7 : 1, seen: req.seen }; } });
    const one = await hh.markSeen({ account: " a@x.com ", folder: "INBOX", uid: 42 });
    h.eq("markSeen:单封 → ok", one.ok, true);
    h.eq("markSeen:account 去空白", calls[0].account, "a@x.com");
    h.eq("markSeen:seen 缺省 true(默认标已读)", calls[0].seen, true);
    h.eq("markSeen:uid 数字化传入", calls[0].uid, 42);
    h.eq("markSeen:单封回 marked=1", one.value.marked, 1);

    const all = await hh.markSeen({ account: "a@x.com", folder: "Sent", seen: false });
    h.eq("markSeen:不给 uid ⇒ 整文件夹(handler 收到 uid=null)", calls[1].uid, null);
    h.eq("markSeen:显式 seen=false 才标未读", calls[1].seen, false);
    h.eq("markSeen:整文件夹回 marked=N", all.value.marked, 7);

    h.eq("markSeen:IMAP 炸了 ⇒ mark-seen-failed", (await makeBridgeHandlers({
      ...base, markSeen: async () => { throw new Error("A0003 BAD: Command received in Invalid state."); },
    }).markSeen({ account: "a@x.com", uid: 1 })).code, "mark-seen-failed");

    // 静态看守:宿主半边必须真的把 deps.markSeen 接上(忘了接 = 按钮永远 not-supported,
    // 而这条链**不会报错**,只会一直是"本插件未暴露标已读能力")。
    {
      const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
      h.check("index.js 给桥接了 markSeen", /markSeen:\s*async\s*\(\{\s*account,\s*folder,\s*uid\s*=\s*null,\s*seen\s*=\s*true\s*\}/.test(src));
      h.check("index.js 的 markSeen 会改服务器 \\Seen", /await client\.setSeen\(uid, seen\)/.test(src) && /setSeenBulk\(uids\.slice\(i, i \+ 200\), seen\)/.test(src));
      h.check("index.js 的 markSeen 同步本地归档", /syncSeenFlags\(acc\.email, folderKey/.test(src));
      h.check("index.js 日志里报了 mark-seen 路由", /mark-seen/.test(src));
    }
  }

  // ---------------------------------------------------------------- ⑥c3 附件(浮动栏 📎,2026-11-29)
  {
    const mk = (extra = {}) => makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host", ...extra,
    });
    h.eq("listAttachments:缺 account ⇒ missing-account", (await mk({ listAttachments: async () => ({}) }).listAttachments({ uid: 1 })).code, "missing-account");
    h.eq("listAttachments:uid 非数字 ⇒ bad-uid", (await mk({ listAttachments: async () => ({}) }).listAttachments({ account: "a@x.com", uid: "x" })).code, "bad-uid");
    h.eq("listAttachments:没暴露 deps ⇒ not-supported", (await mk().listAttachments({ account: "a@x.com", uid: 5 })).code, "not-supported");

    const calls = [];
    const hh = mk({ listAttachments: async (req) => { calls.push(req); return { account: req.account, folder: "INBOX", uid: req.uid, attachments: [{ index: 1, name: "a.pdf", size: 12 }] }; } });
    const one = await hh.listAttachments({ account: " a@x.com ", folder: "INBOX", uid: "42" });
    h.eq("listAttachments:ok", one.ok, true);
    h.eq("listAttachments:account 去空白", calls[0].account, "a@x.com");
    h.eq("listAttachments:uid 数字化", calls[0].uid, 42);
    h.eq("listAttachments:回条目", one.value.attachments.length, 1);
    h.eq("listAttachments:条目带序号", one.value.attachments[0].index, 1);

    h.eq("getAttachment:缺 account ⇒ missing-account", (await mk({ getAttachment: async () => ({}) }).getAttachment({ uid: 1, index: 1 })).code, "missing-account");
    h.eq("getAttachment:index 非整数 ⇒ bad-index", (await mk({ getAttachment: async () => ({}) }).getAttachment({ account: "a@x.com", uid: 1, index: 0 })).code, "bad-index");
    h.eq("getAttachment:没暴露 deps ⇒ not-supported", (await mk().getAttachment({ account: "a@x.com", uid: 1, index: 1 })).code, "not-supported");
    const got = await mk({ getAttachment: async () => ({ name: "b.txt", contentType: "text/plain", size: 3, base64: "YWJj" }) }).getAttachment({ account: "a@x.com", folder: "INBOX", uid: 7, index: 2 });
    h.eq("getAttachment:ok", got.ok, true);
    h.eq("getAttachment:base64 透传", got.value.base64, "YWJj");

    // 错误码要能区分"没有这个附件"与"太大":客户端据此给不同的提示
    const noSuch = await mk({ getAttachment: async () => { throw Object.assign(new Error("第 3 个附件不存在"), { code: "no-such-attachment" }); } })
      .getAttachment({ account: "a@x.com", uid: 1, index: 3 });
    h.eq("getAttachment:错误对象自带 code 就透传", noSuch.code, "no-such-attachment");
    const tooBig = await mk({ getAttachment: async () => { throw Object.assign(new Error("太大"), { code: "attachment-too-large" }); } })
      .getAttachment({ account: "a@x.com", uid: 1, index: 1 });
    h.eq("getAttachment:过大 ⇒ attachment-too-large", tooBig.code, "attachment-too-large");
    const boom = await mk({ listAttachments: async () => { throw new Error("A0003 BAD"); } }).listAttachments({ account: "a@x.com", uid: 1 });
    h.eq("listAttachments:IMAP 炸了 ⇒ attachments-failed", boom.code, "attachments-failed");

    // ⑥c4 通道自测(2026-11-30):配置页「发测试消息」直接调 /notify-test
    h.eq("notifyTest:没暴露 deps ⇒ not-supported", (await mk().notifyTest({})).code, "not-supported");
    {
      const okOne = await mk({ notifyTest: async () => ({ ok: true, code: "sent", message: "测试消息已提交", botId: "b1", targetId: "t1" }) })
        .notifyTest({});
      h.eq("notifyTest:成功包成 {ok:true,value}", [okOne.ok, okOne.value.code, okOne.value.targetId], [true, "sent", "t1"]);
      // 未发送也是"桥调用成功",失败归因在 value 里 —— 前端才能区分"网络挂了"和"通道没配好"
      const bad = await mk({ notifyTest: async () => ({ ok: false, code: "no-target", message: "找不到可投递目标", reason: "no-targets" }) })
        .notifyTest({});
      h.eq("notifyTest:通道没配好仍回 ok:true(value.ok=false)", [bad.ok, bad.value.ok, bad.value.code], [true, false, "no-target"]);
      const blow = await mk({ notifyTest: async () => { throw new Error("dsh-im 挂了"); } }).notifyTest({});
      h.eq("notifyTest:宿主抛错 ⇒ notify-test-failed", blow.code, "notify-test-failed");
      h.has("notifyTest:抛错保留原文", blow.message, "dsh-im 挂了");
    }

    // 静态看守:宿主半边必须真接上这两个能力(忘了接 = 点 📎 只会一直 not-supported)
    {
      const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
      h.check("index.js 给桥接了 listAttachments", /listAttachments:\s*async\s*\(\{\s*account,\s*folder,\s*uid\s*\}\s*=\s*\{\}\)/.test(src));
      h.check("index.js 给桥接了 getAttachment", /getAttachment:\s*async\s*\(\{\s*account,\s*folder,\s*uid,\s*index\s*\}\s*=\s*\{\}\)/.test(src));
      h.check("index.js 的附件预览有 10 MB 上限", /MAX_ATTACH_PREVIEW\s*=\s*10\s*\*\s*1024\s*\*\s*1024/.test(src));
      h.check("附件预览不落盘(只回 base64)", /base64:\s*buf\.toString\("base64"\)/.test(src));
      h.check("index.js 给桥接了 notifyTest", /notifyTest:\s*async\s*\(\)\s*=>\s*notifyTestCore\(/.test(src));
      // 工具分支与配置页必须共用一份实现:复制一份就会两处口径漂移
      h.check("通道自测抽成 notifyTestCore 并被工具复用", /async function notifyTestCore\(/.test(src) && /case "test":[\s\S]{0,400}notifyTestCore\(\{ top, im \}\)/.test(src));
    }
  }

  // ---------------------------------------------------------------- ⑥d folders(配置卡「从服务器读取文件夹」)
  {
    h.eq("缺 account ⇒ missing-account", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
      foldersList: async () => ["INBOX"],
    }).folders({})).code, "missing-account");
    h.eq("没暴露 foldersList ⇒ not-supported", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
    }).folders({ account: "a@x.com" })).code, "not-supported");
    const rf = await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
      foldersList: async () => ["INBOX", "INBOX/Projects", "Sent Items"],
    }).folders({ account: "a@x.com" });
    h.eq("folders:成功回文件夹名数组", JSON.stringify(rf.value?.folders ?? null),
      JSON.stringify(["INBOX", "INBOX/Projects", "Sent Items"]));
    h.eq("folders:IMAP 炸了 ⇒ folders-list-failed", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
      foldersList: async () => { throw new Error("NO: server said no"); },
    }).folders({ account: "a@x.com" })).code, "folders-list-failed");
  }

  // ---------------------------------------------------------------- ⑥d2 resync(重置水位回填历史,2026-10-31)
  {
    const seen = [];
    const deps = (impl) => makeBridgeHandlers({
      now: () => 1, top: () => ({ accounts: [{ email: "a@x.com", alias: "A" }] }),
      watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
      resync: impl ?? (async (p) => { seen.push(p); return { reset: [{ account: "a@x.com", folder: "INBOX", mark: 4561 }] }; }),
    });
    h.eq("resync:缺 account ⇒ missing-account", (await deps().resync({})).code, "missing-account");
    h.eq("resync:没暴露 deps.resync ⇒ not-supported", (await makeBridgeHandlers({
      now: () => 1, top: () => ({}), watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
    }).resync({ account: "a@x.com" })).code, "not-supported");
    const rok = await deps().resync({ account: "a@x.com", folder: "Inbox" });
    h.eq("resync:透传 {account,folder}", JSON.stringify(seen[0]), JSON.stringify({ account: "a@x.com", folder: "Inbox" }));
    h.eq("resync:成功回重置明细", JSON.stringify(rok.value?.reset ?? null),
      JSON.stringify([{ account: "a@x.com", folder: "INBOX", mark: 4561 }]));
    h.eq("resync:store 抛错 ⇒ resync-failed", (await deps(async () => { throw new Error("db locked"); })
      .resync({ account: "a@x.com" })).code, "resync-failed");
  }

  // ---------------------------------------------------------------- ⑥e view.notices(未看通知留痕 → 面板逐条列出)
  {
    const fs = fakeStore({ noticeRows: [
      { id: 5, title: "Mailbox check — Demo User", kind: "check", account: "a@x.com", folder: "INBOX", created_at: 1793396200000, body: "1 封新邮件" },
    ] });
    const v = buildStatusView({
      now: () => 1_000_000,
      top: () => ({ watcher: { enabled: true }, pollIntervalSeconds: 60, notify: { enabled: false }, archive: {} }),
      watcher: () => null, watcherState: () => ({ running: false, locked: false, reason: "没跑" }),
      store: () => fs, imReady: () => false, settingsTarget: () => "host",
    }, { recentLimit: 3 });
    h.eq("view.notices:unseenOnly 透传给 listNotices", fs.listNoticesOpts?.unseenOnly, true);
    h.eq("view.notices:取 10 条上限", fs.listNoticesOpts?.limit, 10);
    h.eq("旧留痕(无 items)→ 单行退回(id/subject/at/body)",
      JSON.stringify(v.notices?.[0] ?? {}),
      JSON.stringify({ id: 5, uid: null, subject: "Mailbox check — Demo User", from: null,
        account: "a@x.com", folder: "INBOX", at: 1793396200000, noticeTitle: "Mailbox check — Demo User", body: "1 封新邮件" }));
    const vNone = buildStatusView({
      now: () => 1_000_000,
      top: () => ({ watcher: { enabled: true }, pollIntervalSeconds: 60, notify: { enabled: false }, archive: {} }),
      watcher: () => null, watcherState: () => ({ running: false, locked: false, reason: "没跑" }),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
    }, { recentLimit: 3 });
    h.check("store 不可用 ⇒ 不渲染留痕块(view.notices 空)", !Array.isArray(vNone.notices) || vNone.notices.length === 0);
  }

  // ---------------------------------------------------------------- ⑥f view.notices 按封展开(2026-10-30:可选中/看得到 subject+发件人)
  {
    const fs = fakeStore({ noticeRows: [
      // 新留痕:1 条通知覆盖 2 封(items)→ 面板两行,每行带 uid/subject/from
      { id: 9, title: "新邮件 2 封", kind: "immediate", account: "a@x.com", folder: "INBOX", created_at: 2000,
        body: "📬 新邮件 2 封", items: [
          { uid: 101, subject: "Fw: 报价单", from: "Demo User <demo@acme.example>" },
          { uid: 102, subject: "", from: "" },            // 空 subject/from → 回退通知标题/未知发件人
        ] },
    ] });
    const v = buildStatusView({
      now: () => 1_000_000,
      top: () => ({ watcher: { enabled: true }, pollIntervalSeconds: 60, notify: { enabled: false }, archive: {} }),
      watcher: () => null, watcherState: () => ({ running: false, locked: false, reason: "没跑" }),
      store: () => fs, imReady: () => false, settingsTarget: () => "host",
    }, { recentLimit: 3 });
    h.eq("带 items 的留痕按封展开成 2 行", v.notices?.length, 2);
    h.check("每行带 uid+subject+from(可选中/看得见发件人)",
      v.notices?.[0]?.uid === 101 && v.notices?.[0]?.subject === "Fw: 报价单"
      && v.notices?.[0]?.from === "Demo User <demo@acme.example>", JSON.stringify(v.notices?.[0] ?? {}));
    h.check("空 subject 回退通知标题、空 from 回退 null(面板显示 未知发件人)",
      v.notices?.[1]?.uid === 102 && v.notices?.[1]?.subject === "新邮件 2 封" && v.notices?.[1]?.from === null,
      JSON.stringify(v.notices?.[1] ?? {}));
    // 单条留痕 items 超量 → 每条最多展开 8 封;总行数封顶 14
    const many = { id: 10, title: "新邮件 20 封", kind: "immediate", account: "a@x.com", folder: "INBOX", created_at: 3000,
      items: Array.from({ length: 20 }, (_, i) => ({ uid: 200 + i, subject: `m${i}`, from: "f@x.com" })) };
    const fsMany = fakeStore({ noticeRows: [many] });
    const vMany = buildStatusView({
      now: () => 1_000_000,
      top: () => ({ watcher: { enabled: true }, pollIntervalSeconds: 60, notify: { enabled: false }, archive: {} }),
      watcher: () => null, watcherState: () => ({ running: false, locked: false, reason: "没跑" }),
      store: () => fsMany, imReady: () => false, settingsTarget: () => "host",
    }, { recentLimit: 3 });
    h.eq("单条留痕最多展开 8 封(面板不撑爆)", vMany.notices?.length, 8);
  }

  // ---------------------------------------------------------------- ⑦ readJsonBody 边界
  {
    h.eq("空 body → undefined", await readJsonBody(fakeReq({ raw: [] })), undefined);
    h.eq("普通对象可解析", (await readJsonBody(fakeReq({ body: { a: 1 } }))).a, 1);
    h.eq("恰好到上限可解析", (await readJsonBody(fakeReq({ raw: [Buffer.from(`{"a":"${"x".repeat(MAX_JSON_BODY_BYTES - 12)}"}`)] }))) !== undefined, true);
  }

  // ---------------------------------------------------------------- ⑧ accounts:来源标注 + 部署层账号拒绝删除(M6.6)
  //  用户抱怨的"配置邮箱功能不完整"有一半在这里:生效账号 = 部署层 ∪ 运行时层(并集),
  //  部署层那一份**删不掉**,旧实现却返回 ok ⇒ 卡片提示"已删除",刷新后账号又回来。
  {
    const deployed = new Set(["deploy@x.com"]);
    const runtime = [{ email: "run@x.com" }];
    const writes = [];
    const deps = {
      now: () => 1,
      top: () => ({ accounts: [
        { email: "deploy@x.com", alias: "deploy@x.com" },
        { email: "run@x.com", alias: "run@x.com" },
      ] }),
      watcher: () => null, watcherState: () => ({}),
      store: () => null, imReady: () => false, settingsTarget: () => "host",
      accountTokenStatus: () => [{ email: "deploy@x.com", authorized: true, remainSeconds: 60 }],
      deployedEmails: () => deployed,
      runtimeAccounts: () => runtime,
      replaceRuntimeAccounts: async (list) => { writes.push(list); return { ok: true, via: "host" }; },
    };
    const hb = makeBridgeHandlers(deps);

    const listed = await hb.accounts({});
    h.eq("accounts:ok", listed.ok, true);
    h.eq("accounts:列出两个账号", listed.value.accounts.length, 2);
    h.eq("accounts:部署层账号标 deploy", listed.value.accounts[0].source, "deploy");
    h.eq("accounts:运行时层账号标 runtime", listed.value.accounts[1].source, "runtime");
    h.eq("accounts:授权状态照常带上", listed.value.accounts[0].authorized, true);
    h.eq("accounts:没传 deployedEmails 时不误标",
      (await makeBridgeHandlers({ ...deps, deployedEmails: undefined }).accounts({})).value.accounts[0].source, "runtime");

    // 部署层账号:必须**诚实报错**,绝不能再返回 ok(旧行为是假成功)
    const d1 = await hb.accountsDelete({ email: "deploy@x.com" });
    h.eq("删除部署层账号:被拒", d1.ok, false);
    h.eq("删除部署层账号:code=deployed-account", d1.code, "deployed-account");
    h.has("错误里指出该改哪个文件", d1.message, "cordis.patch.yml");
    h.eq("拒绝时**没有**动运行时层", writes.length, 0);

    // 运行时账号:正常删,且只写运行时层那一份(别把部署层账号复制进运行时层)
    const d2 = await hb.accountsDelete({ email: "run@x.com" });
    h.eq("删除运行时账号:成功", d2.ok, true);
    h.eq("只写了一次运行时层", writes.length, 1);
    h.eq("写进去的列表不含被删账号", writes[0].some((a) => a.email === "run@x.com"), false);
    h.eq("写进去的列表不复制部署层账号", writes[0].some((a) => a.email === "deploy@x.com"), false);

    // 不在列表里的账号:not-found(措辞不再误导成"可能是部署层")
    h.eq("未知账号 ⇒ not-found", (await hb.accountsDelete({ email: "nobody@x.com" })).code, "not-found");
    h.eq("缺 email ⇒ missing-email", (await hb.accountsDelete({})).code, "missing-email");
  }
}
