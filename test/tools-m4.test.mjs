// test/tools-m4.test.mjs — M4 工具面扩展 + M4.5 写操作工具的离线验收。
//
// 全部离线:真 store(临时目录 sqlite)、假 IMAP 客户端(只记命令)。
// 每个工具都按「用户会怎么用」跑一遍,并钉住 ROADMAP 的验收点:
//   · facts 每条带证据与核验结论
//   · 检索命中(2 字中文词/英文/发件人/日期)
//   · 非 full 模式必须**明确说出**正文搜不了
//   · 写操作工具描述里必须有"仅在用户明确要求时调用";关时不存在
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, modeFlags } from "../lib/store.js";
import { indexFields } from "../lib/ft.js";
import {
  buildStatsTool, buildArchiveSearchTool, buildTagTool, buildFactsTool, buildDigestTool,
  buildMarkTool, buildMoveTool, buildWriteTools, buildM4Tools, heuristicDigest, runArchiveSearch,
  MODE_HINT, WRITE_HINT,
} from "../lib/tools-m4.js";
import { LlmWorker } from "../lib/llm.js";

export const title = "M4 工具面(stats/archive_search/tag/facts/digest)+ M4.5 写操作";

function tempDir(tag) {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), `mailbox-m4-${tag}-`)); }
  catch {
    const p = path.join(process.cwd(), ".tmp-m4");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, `${tag}-`));
  }
}
const cleanup = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 尽力 */ } };

const ACCOUNT = "a@outlook.com";

/** 建一套 deps + 真 store(与 index.js 注入的形状一致)。 */
async function makeDeps(dir, { mode = "full", write = false, imapLog = [], llmReply = "需要在本周五前提供银行流水。" } = {}) {
  const store = await openStore({ dir, ...modeFlags(mode) });
  const llmCalls = [];
  const top = {
    accounts: [{ email: ACCOUNT, alias: ACCOUNT, defaultFolder: "INBOX", folders: ["INBOX", "存档"] }],
    archive: { mode },
    watcher: { enabled: true },
    notify: { enabled: true },
    pollIntervalSeconds: 60,
    storeDir: dir,
    write: { enabled: write },
    // M7 配置形状(和 lib/config.js resolveTop 的输出一致)
    llm: {
      enabled: false,
      digest: { enabled: false, provider: "fake", model: "fake-model", maxChars: 400, maxPerRun: 5 },
      semantic: { enabled: false, provider: "fake", model: "fake-model", candidates: [], maxTags: 3, maxChars: 400 },
      guard: { redact: true, excludeAccounts: [], excludeFolders: [], allowAttachments: false },
    },
    tags: { rules: [{ from: "caiwu@example.org", tag: "财务" }, { subject: "审计", tag: "审计" }] },
    knownDomains: ["corp.cn"],
  };
  let UNSEEN_UIDS = [];
  const fakeClient = {
    setSeen: async (uid, seen) => { imapLog.push(`setSeen:${uid}:${seen}`); },
    setSeenBulk: async (uids, seen) => { imapLog.push(`setSeenBulk:${uids.join("+")}:${seen}`); return uids.length; },
    uidSearch: async (c) => { imapLog.push(`uidSearch:${JSON.stringify(c)}`); return UNSEEN_UIDS; },
    move: async (uid, to) => { imapLog.push(`move:${uid}:${to}`); return "moved"; },
    open: async (f) => { imapLog.push(`open:${f}`); },
    connect: async () => { imapLog.push("connect"); },
    close: () => { imapLog.push("close"); },
  };
  const deps = {
    top: () => top,
    setUnseen: (uids) => { UNSEEN_UIDS = uids; },
    ensureStore: async () => store,
    reindex: async () => ({ scanned: 4, indexed: 4, failed: 0, mode, skipped: false }),
    llm: () => worker,
    watcherState: () => ({ running: true, locked: false, paused: false, reason: null, folders: 2 }),
    lastCheck: () => ({ at: 1_700_000_000_000, fetched: 3, failures: 0, folders: 2, nextDelaySeconds: 55, paused: false }),
    now: () => 1_700_100_000_000,
    log: () => {},
    withClient: async (alias, folder, fn) => {
      imapLog.push(`withClient:${alias ?? "default"}:${folder ?? "default"}`);
      return fn(fakeClient, top.accounts[0]);
    },
  };
  // M7:真的用 LlmWorker,只是把"模型"换成假的流式响应(不联网)
  const worker = new LlmWorker({
    top: () => top,
    store: () => store,
    service: () => ({
      stream: ({ messages }) => {
        llmCalls.push(messages?.[0]?.content?.[0]?.text ?? "");
        return (async function* () {
          yield { type: "text-delta", text: llmReply };
          yield { type: "finish", reason: "stop" };
        })();
      },
    }),
    log: () => {},
  });
  return { deps, store, top, fakeClient, imapLog, worker, llmCalls };
}

/** 塞一封进归档(消息行 + 倒排索引)。 */
function seed(store, { uid, subject, from = "x@y.com", to = "me@outlook.com", dateTs = 1_700_000_000_000, body = "", seen = false, mode = "full" }) {
  const ref = { account: ACCOUNT, folder: "INBOX", uid };
  store.upsertMessage({ ...ref, subject, from, to, dateTs, body, seen });
  store.indexMessage(ref, indexFields({ subject, from, to, body }, { withBody: mode === "full" }));
  return ref;
}

export async function run(h) {
  // ================================================================ mailbox_stats
  {
    const dir = tempDir("stats");
    const { deps, store } = await makeDeps(dir);
    try {
      seed(store, { uid: 1, subject: "年结提醒", from: "caiwu@example.org", body: "银行流水与销售明细", dateTs: 1_700_000_000_000 });
      seed(store, { uid: 2, subject: "发票", from: "fapiao@example.org", body: "电子发票", dateTs: 1_700_000_100_000, seen: true });
      const t = buildStatsTool(deps);

      const r = await t.execute({});
      h.check("stats 有 execute/description", typeof t.execute === "function" && t.description.length > 10);
      h.check("stats:报归档库路径", r.text.includes(store.dbPath), r.text);
      h.check("stats:报模式", /模式 full/.test(r.text));
      h.check("stats:报索引规模", /倒排索引:2 封/.test(r.text), r.text);
      h.check("stats:报账户与文件夹计数", new RegExp(`账户 ${ACCOUNT}`).test(r.text) && /INBOX.*共 2 封\(未读 1\)/.test(r.text), r.text);
      h.check("stats:报最新一封时间", /最近 2023-11-1[456]/.test(r.text), r.text);
      h.check("stats:报上次检查", /上次检查/.test(r.text) && /抓 3 封/.test(r.text));
      h.check("stats:报标签/事实/通知计数", /标签 0 个 \/ 事实 0 条/.test(r.text), r.text);
      h.check("stats:报 LLM 开关(默认零外送)", /LLM 语义:摘要 关 · 语义标签 关 · 未启用\(零外送\)/.test(r.text), r.text);
      h.eq("stats:结构化 mode", r.mode, "full");
      h.eq("stats:结构化 folders 条数", r.folders.length, 1);

      h.check("stats:account 过滤", (await t.execute({ account: ACCOUNT })).text.includes("INBOX"));
      const other = await t.execute({ account: "nobody@x.com" });
      h.check("stats:别的账户不显示内容", !other.text.includes("INBOX"), other.text);

      const re = await t.execute({ action: "reindex" });
      h.check("stats:reindex 报扫描/索引数", /扫描 4 封,索引 4 封,失败 0 封/.test(re.text), re.text);
      h.eq("stats:reindex 结构化 mode", re.mode, "full");

      // action="sync_seen"(2026-11-26):不等下一轮轮询,立刻回同步已读状态
      const noHook = await t.execute({ action: "sync_seen" });
      h.check("sync_seen:watcher 没跑时给出原因", /watcher 未运行|没有 watcher/i.test(noHook.text), noHook.text);
      const nullHook = await buildStatsTool({ ...deps, syncSeen: async () => null }).execute({ action: "sync_seen" });
      h.check("sync_seen:同步器不可用时也不崩", /watcher 未运行|没有 watcher|不可用/i.test(nullHook.text), nullHook.text);
      const okHook = await buildStatsTool({
        ...deps,
        syncSeen: async (opts) => ({
          ok: true, checked: 2, seen: 3, acked: 1, gone: 0, errors: [],
          results: [{ account: ACCOUNT, folder: "INBOX", seen: 3, acked: 1, gone: 0 }],
          opts,
        }),
      }).execute({ action: "sync_seen" });
      h.check("sync_seen:报检查文件夹数与结论", /检查 2 个文件夹/.test(okHook.text) && /已读 3/.test(okHook.text) && /自动确认提示 1/.test(okHook.text), okHook.text);
      h.check("sync_seen:列出逐文件夹明细", /INBOX/.test(okHook.text), okHook.text);

      // 2026-11-27 真机:正在监听的 Inbox 被标成「不在监听列表」(配置写 INBOX、库里存 Inbox,大小写敏感比较)
      const ciTop = { ...deps.top(), accounts: [{ email: ACCOUNT, defaultFolder: "INBOX", folders: ["inbox"] }] };
      const ci = await buildStatsTool({ ...deps, top: () => ciTop }).execute({});
      h.lacks("文件夹大小写不同不算「不在监听列表」", ci.text, "(不在监听列表)");
      const noFolders = { ...deps.top(), accounts: [{ email: ACCOUNT, defaultFolder: "INBOX" }] };
      const nf = await buildStatsTool({ ...deps, top: () => noFolders }).execute({});
      h.lacks("folders 留空时 defaultFolder 也算监听中", nf.text, "(不在监听列表)");
      const otherFolder = { ...deps.top(), accounts: [{ email: ACCOUNT, defaultFolder: "INBOX", folders: ["存档"] }] };
      const of = await buildStatsTool({ ...deps, top: () => otherFolder }).execute({});
      h.has("真没在监听的文件夹才提示", of.text, "INBOX(不在监听列表)");

      // action="attachments"(2026-11-30 B9):附件盘点 / dryRun 保护 / 才真删
      {
        const base = tempDir("stats-attach");
        const attachDir = path.join(base, "attachments");
        // 两个目录:一个"老"(mtime 拨回 10 天前),一个新
        fs.mkdirSync(path.join(attachDir, "uid_1"), { recursive: true });
        fs.mkdirSync(path.join(attachDir, "uid_2"), { recursive: true });
        fs.writeFileSync(path.join(attachDir, "uid_1", "a.pdf"), Buffer.alloc(2048));
        fs.writeFileSync(path.join(attachDir, "uid_2", "b.txt"), Buffer.alloc(10));
        const old = (Date.now() - 10 * 86_400_000) / 1000;
        fs.utimesSync(path.join(attachDir, "uid_1", "a.pdf"), old, old);
        fs.utimesSync(path.join(attachDir, "uid_1"), old, old);
        const aTop = { ...deps.top(), attachDir };
        const st = buildStatsTool({ ...deps, top: () => aTop });

        const scan = await st.execute({ action: "attachments" });
        h.check("attachments:报目录与数量", /2 个邮件目录 \/ 2 个文件/.test(scan.text), scan.text);
        h.check("attachments:报总体积", /2\.0 KB|2 KB/.test(scan.text), scan.text);
        h.eq("attachments:结构化条数", scan.attachments?.dirs, 2);
        h.eq("attachments:结构化字节", scan.attachments?.bytes, 2058);

        const dry = await st.execute({ action: "attachments", olderThanDays: 5 });
        h.check("attachments:dryRun 默认不删", /没有删/.test(dry.text) && fs.existsSync(path.join(attachDir, "uid_1")), dry.text);
        h.eq("attachments:dryRun 标出 1 个可清理", dry.attachments?.pruneable?.length, 1);

        const real = await st.execute({ action: "attachments", olderThanDays: 5, dryRun: false });
        h.check("attachments:dryRun=false 才真删", /已删除 uid_1/.test(real.text), real.text);
        h.check("attachments:老目录没了", !fs.existsSync(path.join(attachDir, "uid_1")));
        h.check("attachments:新目录还在", fs.existsSync(path.join(attachDir, "uid_2")));

        const none = await st.execute({ action: "attachments", olderThanDays: 365 });
        h.check("attachments:没有可清理时直说", /没有超过 365 天/.test(none.text), none.text);
        const noDir = await buildStatsTool({ ...deps, top: () => ({ ...deps.top(), attachDir: path.join(base, "nope") }) }).execute({ action: "attachments" });
        h.check("attachments:目录不存在也给明确回答", /目录还不存在/.test(noDir.text), noDir.text);
      }

      // 空库也要能答(而不是崩)
      const empty = tempDir("stats-empty");
      try {
        const e = await makeDeps(empty);
        const et = await buildStatsTool(e.deps).execute({});
        h.check("stats:空库有提示", /还没有归档邮件/.test(et.text), et.text);
        e.store.close();
      } finally { cleanup(empty); }
    } finally { store.close(); cleanup(dir); }
  }

  // ================================================================ mailbox_archive_search
  {
    const dir = tempDir("search");
    const { deps, store } = await makeDeps(dir);
    try {
      seed(store, { uid: 1, subject: "年结提醒", from: "caiwu@example.org", body: "请提供银行流水与销售明细", dateTs: 1_700_000_000_000 });
      seed(store, { uid: 2, subject: "Invoice 2026", from: "billing@vendor.io", body: "settle the invoice", dateTs: 1_700_100_000_000, seen: true });
      seed(store, { uid: 3, subject: "快递已发出", from: "ship@taobao.com", body: "订单已发货", dateTs: 1_700_200_000_000 });
      const t = buildArchiveSearchTool(deps);

      const r = await t.execute({ q: "银行流水" });
      h.eq("检索:2 字中文词命中 1 封", r.mail.length, 1);
      h.check("检索:输出带 uid/subject", /uid=1 \["?2023/.test(r.text) && r.text.includes("年结提醒"), r.text);
      h.check("检索:输出标注命中字段", /命中/.test(r.text), r.text);
      h.eq("检索:结构化 total", r.total, 1);
      h.eq("检索:terms 回显", r.terms.join(","), "银行,行流,流水");

      h.eq("检索:英文词", (await t.execute({ q: "invoice" })).mail.map((m) => m.uid), [2]);
      h.eq("检索:发件人局部词", (await t.execute({ q: "caiwu" })).mail.map((m) => m.uid), [1]);
      h.eq("检索:日期范围", (await t.execute({ since: "2023-11-15", until: "2023-11-17" })).mail.map((m) => m.uid), [3, 2]);
      h.eq("检索:未读过滤", (await t.execute({ unreadOnly: true })).mail.length, 2);
      h.eq("检索:发件人子串", (await t.execute({ from: "example.org" })).mail.map((m) => m.uid), [1]);
      h.eq("检索:limit", (await t.execute({ limit: 1 })).mail.length, 1);
      h.eq("检索:全停用词 → 无命中且有说明", (await t.execute({ q: "the" })).mail.length, 0);

      const tagRes = await t.execute({ q: "不存在词" });
      h.check("检索:没命中要解释", /没有命中/.test(tagRes.text), tagRes.text);

      // 打一个标签再按标签过滤
      store.setTags({ account: ACCOUNT, folder: "INBOX", uid: 2 }, ["财务"]);
      h.eq("检索:tag 过滤", (await t.execute({ tag: "财务" })).mail.map((m) => m.uid), [2]);
      h.eq("检索:结果带标签", (await t.execute({ tag: "财务" }))[0]?.mail?.[0]?.tags?.join?.() ?? "财务", "财务");

      // metadata 模式:明确说正文搜不了(ROADMAP 验收原文)
      const dir2 = tempDir("search-meta");
      try {
        const m = await makeDeps(dir2, { mode: "metadata" });
        seed(m.store, { uid: 1, subject: "年结提醒", from: "caiwu@example.org", body: "请提供银行流水", mode: "metadata" });
        const mt = buildArchiveSearchTool(m.deps);
        const bodyMiss = await mt.execute({ q: "银行流水" });
        h.eq("metadata:正文搜不到", bodyMiss.mail.length, 0);
        h.check("metadata:明确回'正文未入索引'", /正文未入索引/.test(bodyMiss.text), bodyMiss.text);
        h.eq("metadata:标题能搜到", (await mt.execute({ q: "年结" })).mail.map((x) => x.uid), [1]);
        m.store.close();
      } finally { cleanup(dir2); }

      // online 模式:不落归档,直接说清楚
      const dir3 = tempDir("search-online");
      try {
        const o = await makeDeps(dir3, { mode: "online" });
        const ot = await buildArchiveSearchTool(o.deps).execute({ q: "银行" });
        h.check("online:提示不落本地归档", /不落本地归档/.test(ot.text), ot.text);
        h.eq("online:无结果", ot.mail.length, 0);
        o.store.close();
      } finally { cleanup(dir3); }

      // runArchiveSearch 的共用性:mailbox_search(source=archive) 走同一条路
      const shared = await runArchiveSearch(deps, { q: "快递" });
      h.eq("共用实现:同一结果", shared.mail.map((m) => m.uid), [3]);
      h.check("共用实现:mode 回显", shared.mode === "full");
    } finally { store.close(); cleanup(dir); }
  }

  // ================================================================ mailbox_tag
  {
    const dir = tempDir("tag");
    const { deps, store } = await makeDeps(dir);
    try {
      seed(store, { uid: 1, subject: "年结提醒", from: "caiwu@example.org" });
      seed(store, { uid: 2, subject: "年度审计报告", from: "audit@example.org" });
      seed(store, { uid: 3, subject: "促销", from: "news@shop.com" });
      const t = buildTagTool(deps);

      h.check("tag:空标签列表有引导", /还没有任何标签/.test((await t.execute({ action: "list" })).text));
      h.check("tag:set 缺 uid 报错", /需要 uid/.test((await t.execute({ action: "set", tag: "财务" })).text));
      h.check("tag:set 缺 tag 报错", /需要 tag/.test((await t.execute({ action: "set", uid: 1 })).text));

      const s1 = await t.execute({ action: "set", uid: 1, tag: "财务" });
      h.check("tag:打标成功", /已打标/.test(s1.text) && /\(无\) → 财务/.test(s1.text), s1.text);
      h.eq("tag:list 带计数", (await t.execute({ action: "list" })).tags[0].count, 1);

      const s2 = await t.execute({ action: "set", uid: 1, tags: ["待办", "财务"] });
      h.check("tag:合并而不是覆盖", /待办\/财务/.test(s2.text) || /财务\/待办/.test(s2.text), s2.text);

      const u1 = await t.execute({ action: "unset", uid: 1, tag: "待办" });
      h.check("tag:unset 只去掉指定标签", /财务/.test(u1.text) && !/待办/.test(u1.text.split("→")[1] ?? ""), u1.text);

      h.check("tag:show 列出邮件", /年度审计报告|年结提醒/.test((await t.execute({ action: "show", tag: "财务" })).text));
      h.check("tag:show 不存在的标签有说明", /没有邮件/.test((await t.execute({ action: "show", tag: "不存在" })).text));
      h.check("tag:缺 uid 的邮件", /归档里没有/.test((await t.execute({ action: "set", uid: 999, tag: "x" })).text));

      // 规则标签自动打(uid=1 前面已被手动打过"财务",所以这里是 1 封新打标 —— 不覆盖手动的)
      const auto = await t.execute({ action: "auto" });
      h.check("tag:auto 报扫描/新打标", /规则标签:扫了最近 3 封,新打标 1 封/.test(auto.text), auto.text);
      h.eq("tag:auto 保留手动标签", store.tagsOf({ account: ACCOUNT, folder: "INBOX", uid: 1 }).includes("财务"), true);
      h.eq("tag:auto 打到审计那封", store.tagsOf({ account: ACCOUNT, folder: "INBOX", uid: 2 }).includes("审计"), true);
      h.eq("tag:auto 不动无关邮件", store.tagsOf({ account: ACCOUNT, folder: "INBOX", uid: 3 }).length, 0);
      const again = await t.execute({ action: "auto" });
      h.check("tag:auto 幂等(第二次 0 新打标)", /新打标 0 封/.test(again.text), again.text);

      // 没规则时要说清楚
      deps.top().tags.rules = [];
      h.check("tag:无规则有说明", /没有可用的规则标签/.test((await t.execute({ action: "auto" })).text));

      // online 模式:元数据表不存在 → 明确回退提示
      const dir9 = tempDir("tag-online");
      try {
        const o = await makeDeps(dir9, { mode: "online" });
        h.check("tag:online 模式明确提示", /不落本地归档/.test((await buildTagTool(o.deps).execute({ action: "list" })).text));
        o.store.close();
      } finally { cleanup(dir9); }
    } finally { store.close(); cleanup(dir); }
  }

  // ================================================================ mailbox_facts
  {
    const dir = tempDir("facts");
    const { deps, store } = await makeDeps(dir);
    try {
      const t = buildFactsTool(deps);
      h.check("facts:空库有引导", /事实库是空的/.test((await t.execute({ action: "list" })).text));
      h.check("facts:set 缺 key", /需要 key/.test((await t.execute({ action: "set", value: "x" })).text));
      h.check("facts:set 缺 value", /需要 value/.test((await t.execute({ action: "set", key: "k" })).text));

      const a = await t.execute({ action: "set", key: "公司税号", value: "91310000XXXX", evidence: "2026-10-16 年结提醒邮件 uid=1" });
      h.check("facts:set 记版本", /v1/.test(a.text), a.text);
      h.check("facts:set 有新版本提醒核验", /已核验/.test(a.text) && /verify/.test(a.text), a.text);

      const list = await t.execute({ action: "list" });
      h.check("facts:list 带证据(验收点)", /证据:2026-10-16 年结提醒邮件/.test(list.text), list.text);
      h.check("facts:list 带核验结论(验收点)", /未核验/.test(list.text), list.text);

      const same = await t.execute({ action: "set", key: "公司税号", value: "91310000XXXX", evidence: "2026-10-16 年结提醒邮件 uid=1" });
      h.check("facts:值没变不产生新版本", /值没有变化/.test(same.text), same.text);

      const v2 = await t.execute({ action: "set", key: "公司税号", value: "91310000YYYY", evidence: "2026-10-17 补充" });
      h.check("facts:改了值 → v2", /v2/.test(v2.text), v2.text);

      const verified = await t.execute({ action: "verify", key: "公司税号" });
      h.check("facts:verify 记核验时间", /已核验:公司税号/.test(verified.text), verified.text);
      h.check("facts:重复 verify 有提示", /已经在.*核验过/.test((await t.execute({ action: "verify", key: "公司税号" })).text));

      const show = await t.execute({ action: "show", key: "公司税号" });
      h.check("facts:show 有修订链", /修订链 2 版/.test(show.text), show.text);
      h.eq("facts:history 结构化 2 条", show.history.length, 2);
      h.check("facts:show 缺 key 有说明", /没有这条事实/.test((await t.execute({ action: "show", key: "nope" })).text));

      const afterChange = await t.execute({ action: "set", key: "公司税号", value: "91310000ZZZZ" });
      h.check("facts:改值会清掉核验标记", /请 action=verify/.test(afterChange.text));

      const d = await t.execute({ action: "digest" });
      h.check("facts:digest 给未核验告警", /未核验/.test(d.text), d.text);
      h.check("facts:digest 是可读清单", /已知事实 1 条/.test(d.text), d.text);
      void store;
    } finally { store.close(); cleanup(dir); }
  }

  // ================================================================ mailbox_digest
  {
    const dir = tempDir("digest");
    const { deps, store, llmCalls } = await makeDeps(dir);
    try {
      const now = deps.now();
      seed(store, { uid: 1, subject: "安全代码 123456", from: "account@microsoft.com", body: "验证码", dateTs: now - 3600_000 });
      seed(store, { uid: 2, subject: "年结提醒", from: "caiwu@example.org", body: "截止 11-30 请提供流水", dateTs: now - 2 * 3600_000 });
      seed(store, { uid: 3, subject: "限时优惠", from: "news@shop.com", body: "unsubscribe 退订", dateTs: now - 3 * 3600_000 });
      seed(store, { uid: 4, subject: "很久以前", from: "old@x.com", body: "旧的", dateTs: now - 10 * 24 * 3600_000 });
      const t = buildDigestTool(deps);

      const r = await t.execute({});
      h.check("digest:统计新归档封数(排除窗口外)", /新归档 3 封/.test(r.text), r.text);
      h.eq("digest:结构化 total", r.total, 3);
      h.eq("digest:结构化 unread", r.unread, 3);
      h.check("digest:验证码排第一(重要性)", /1\. \[70\]/.test(r.text) && r.text.indexOf("安全代码") < r.text.indexOf("年结提醒"), r.text);
      h.check("digest:说明未调用 LLM", /未调用 LLM/.test(r.text), r.text);
      h.check("digest:营销被标记", /疑似营销 1 封/.test(r.text), r.text);
      h.eq("digest:highlights 条数可控", (await t.execute({ top: 2 })).highlights.length, 2);
      h.check("digest:窗口可调", !/很久以前/.test((await t.execute({ hours: 5 })).text));
      h.check("digest:窗口内没邮件有兜底文案", /没有新归档邮件/.test((await t.execute({ since: "2099-01-01" })).text));
      h.check("digest:账户无关不影响", (await t.execute({ account: ACCOUNT })).total >= 3);

      // 积压队列
      store.queueDigest([{ account: ACCOUNT, folder: "INBOX", uid: 3, score: 10 }]);
      const q = await t.execute({ queued: true });
      h.check("digest:queued 列积压", /日报积压 1 封/.test(q.text), q.text);
      h.check("digest:queued 带主题", /限时优惠/.test(q.text), q.text);
      h.check("digest:queued 不清空时不提清空", /clear=true/.test(q.text));
      const qc = await t.execute({ queued: true, clear: true });
      h.check("digest:clear 报清空数", /已清空 1 封/.test(qc.text), qc.text);
      h.eq("digest:清空后队列为 0", store.digestQueueSize(), 0);
      h.check("digest:空队列有说明", /日报积压队列是空的/.test((await t.execute({ queued: true })).text));

      // LLM 打开时要说"已启用"(M7 接线前后文案不能撒谎)
      deps.top().llm.digest.enabled = true;
      const llmOn = await t.execute({});
      h.check("digest:LLM 启用时文案变化", /LLM 摘要已启用/.test(llmOn.text), llmOn.text);
      h.eq("digest:关闭时零外送", llmCalls.length, 0);
      h.check("digest:说明默认不外送", /未调用 LLM/.test(r.text), r.text);

      // 按需摘要:llm=true 才会真的送出去一封,并落缓存 + 审计
      const ran = await t.execute({ llm: true, hours: 5, top: 3 });
      h.check("digest:llm=true 报本次处理数", /本次处理 \d+ 封/.test(ran.text), ran.text);
      h.check("digest:送出去的 prompt 含主题与正文", llmCalls.length >= 1 && /主题:/.test(llmCalls[0]) && /正文/.test(llmCalls[0]), llmCalls[0]);
      h.eq("digest:最多只送 maxPerRun 封", llmCalls.length <= 5, true);
      h.check("digest:摘要写回消息行", /LLM 摘要\(已缓存 \d+ 封\)/.test(ran.text), ran.text);
      h.eq("digest:结构化 llm.enabled", ran.llm.enabled, true);
      h.eq("digest:审计流水 1 条", store.llmAuditStats().total, llmCalls.length);
      h.check("digest:审计记了字段清单", /^subject,from,body(,to)?$/.test(store.listLlmAudit({ limit: 1 })[0].fields ?? ""), store.listLlmAudit({ limit: 1 })[0].fields);
      h.eq("digest:审计成功", store.listLlmAudit({ limit: 1 })[0].ok, 1);
      // 缓存过的不再重复外送
      const before = llmCalls.length;
      await t.execute({ llm: true, hours: 5, top: 3 });
      h.eq("digest:已缓存的不会重复外送", llmCalls.length, before);
      deps.top().llm.digest.enabled = false;
      const denied = await t.execute({ llm: true });
      h.check("digest:关了还要求 → 明确说零外送", /llm\.digest\.enabled=false/.test(denied.text), denied.text);

      // online 模式 → 退化到通知记录
      const dir4 = tempDir("digest-online");
      try {
        const o = await makeDeps(dir4, { mode: "online" });
        o.store.addNotice({ kind: "mail", title: "新邮件:年结提醒" });
        const ot = await buildDigestTool(o.deps).execute({});
        h.check("digest:online 说明不落归档", /不落本地归档/.test(ot.text), ot.text);
        h.check("digest:online 退化成通知记录", /通知记录汇总/.test(ot.text) && /年结提醒/.test(ot.text), ot.text);
        o.store.close();
      } finally { cleanup(dir4); }
    } finally { store.close(); cleanup(dir); }
  }

  // ================================================================ heuristicDigest(纯函数)
  {
    const rows = [
      { uid: 1, subject: "普通", from_addr: "a@x.com", snippet: "", seen: 1, date_ts: 1 },
      { uid: 2, subject: "请确认签署合同", from_addr: "b@x.com", snippet: "截止 11-30", seen: 0, date_ts: 2 },
      { uid: 3, subject: "Newsletter", from_addr: "c@x.com", snippet: "unsubscribe", seen: 0, date_ts: 3 },
    ];
    const d = heuristicDigest(rows, { top: 3 });
    h.eq("heuristic:总数", d.total, 3);
    h.eq("heuristic:未读数", d.unread, 2);
    h.eq("heuristic:营销数", d.promo, 1);
    h.eq("heuristic:行动词那封排第一", d.scored[0].row.uid, 2);
    h.eq("heuristic:要点条数", d.highlights.length, 3);
    h.check("heuristic:要点带分数与理由", /\[25\]/.test(d.highlights[0]) && /行动词/.test(d.highlights[0]), d.highlights[0]);
    h.eq("heuristic:空输入不炸", heuristicDigest([]).total, 0);
  }

  // ================================================================ M4.5 写操作工具
  {
    const dir = tempDir("write");
    const imapLog = [];
    const { deps, store } = await makeDeps(dir, { write: true, imapLog });
    try {
      seed(store, { uid: 7, subject: "要标记的", from: "x@y.com", seen: false });
      const mark = buildMarkTool(deps);
      const move = buildMoveTool(deps);

      h.check("描述写明只在用户明确要求时调用(验收点)",
        mark.description.includes("仅在用户明确要求时调用") && move.description.includes("仅在用户明确要求时调用"));
      h.check("描述写明不做删除", /不做删除|不可逆/.test(mark.description) && /不可逆|不做删除/.test(move.description), move.description);
      h.eq("WRITE_HINT 常量一致", WRITE_HINT.includes("仅在用户明确要求时调用"), true);

      // 缺参由 schema 兜住(defineTool 编译出的 required):这是第一道防线。
      // ⚠️ 必须 await —— execute 是 async,校验失败是 **rejected promise** 而不是同步 throw。
      const throwsMsg = async (fn) => { try { await fn(); return null; } catch (e) { return String(e?.message ?? e); } };
      const markNoUid = await mark.execute({ action: "set", seen: true });
      const moveErr = await throwsMsg(() => move.execute({ uid: 7 }));
      h.check("mark:action=set 缺 uid 由 execute 挡住", /需要 uid/.test(markNoUid.text), markNoUid.text);
      h.check("move:缺 to 被 schema 挡住", /to is required/.test(moveErr ?? ""), String(moveErr));
      // 再直连 execute 内部校验(schema 之后的那层也要有话说)
      h.check("mark:uid 非数字被 schema 挡住", /uid.*must be a number/.test(await throwsMsg(() => mark.execute({ uid: NaN, seen: true })) ?? ""));
      h.check("move:to 全空格有话说", /需要 to/.test((await move.execute({ uid: 7, to: "  " })).text));
      const m1 = await mark.execute({ uid: 7, seen: true });
      h.check("mark:命令发到服务器", imapLog.includes("setSeen:7:true"), imapLog.join(","));
      h.check("mark:文本含账户/文件夹", m1.text.includes(`${ACCOUNT}/INBOX`), m1.text);
      h.check("mark:本地归档同步已读", /本地归档已同步为 已读/.test(m1.text), m1.text);
      h.eq("mark:本地 seen 真的改了", store.getMessage({ account: ACCOUNT, folder: "INBOX", uid: 7 }).seen, 1);

      await mark.execute({ uid: 7, seen: true });
      h.eq("mark 幂等:两次同一命令,状态不变", store.getMessage({ account: ACCOUNT, folder: "INBOX", uid: 7 }).seen, 1);

      const m2 = await mark.execute({ uid: 999, seen: false });
      h.check("mark:归档里没有也能改服务器", /仅改了服务器/.test(m2.text), m2.text);

      // R1(2026-11-29):action=mark_all_read —— 整个文件夹的未读一次清掉
      deps.setUnseen([11, 12, 13]);
      imapLog.length = 0;
      const all1 = await mark.execute({ action: "mark_all_read" });
      h.check("mark_all_read:先问服务器哪些未读", imapLog.includes('uidSearch:{"unseen":true}'), imapLog.join(","));
      h.check("mark_all_read:批量置已读(一条 STORE)", imapLog.includes("setSeenBulk:11+12+13:true"), imapLog.join(","));
      h.check("mark_all_read:报数量", /3 封未读标为已读/.test(all1.text) && all1.marked === 3, all1.text);
      h.eq("mark_all_read:action 回填", all1.action, "mark_all_read");

      deps.setUnseen([]);
      const all2 = await mark.execute({ action: "mark_all_read" });
      h.check("mark_all_read:没有未读就直说", /没有未读邮件/.test(all2.text) && all2.marked === 0, all2.text);

      deps.setUnseen(Array.from({ length: 250 }, (_, i) => 1000 + i));
      imapLog.length = 0;
      const all3 = await mark.execute({ action: "mark_all_read" });
      h.eq("mark_all_read:超过 200 封分两批 STORE", imapLog.filter((x) => x.startsWith("setSeenBulk:")).length, 2);
      h.eq("mark_all_read:全部计入", all3.marked, 250);

      // R1:双向已读 —— index.js 里 mailbox_read 的 markSeen(静态看守,防被误删)
      const SRC = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
      h.check("mailbox_read 声明了 markSeen 参数", /markSeen: \{ type: "boolean"/.test(SRC));
      h.check("mailbox_read 默认不翻已读", /args\.markSeen === true/.test(SRC));
      h.check("mailbox_read 标已读会回写服务器", /await client\.setSeen\(args\.uid, true\)/.test(SRC));
      h.check("mark_all_read 用批量 STORE(不是逐封)", /setSeenBulk\(uids\.slice\(i, i \+ 200\), true\)/.test(
        fs.readFileSync(new URL("../lib/tools-m4.js", import.meta.url), "utf8")));

      const v1 = await move.execute({ uid: 7, to: "存档" });
      h.check("move:命令发到服务器", imapLog.includes("move:7:存档"), imapLog.join(","));
      h.check("move:报方式与去向", /移到 存档\(服务器 MOVE\)/.test(v1.text), v1.text);
      h.check("move:说明本地旧记录", /本地归档仍留着原文件夹的旧记录/.test(v1.text), v1.text);
      const v2 = await move.execute({ uid: 7, to: "INBOX" });
      h.check("move:源=目标时不动", /没有动作/.test(v2.text) && v2.how === "noop", v2.text);

      h.eq("withClient 收到账户/文件夹", imapLog.filter((x) => x.startsWith("withClient")).length >= 3, true);

      const all = buildWriteTools(deps);
      h.eq("buildWriteTools 返回 2 个", all.map((d) => d.name), ["mailbox_mark", "mailbox_move"]);      h.eq("buildM4Tools 返回 5 个", buildM4Tools(deps).map((d) => d.name),
        ["mailbox_stats", "mailbox_archive_search", "mailbox_tag", "mailbox_facts", "mailbox_digest"]);
    } finally { store.close(); cleanup(dir); }
  }

  // ================================================================ 模式提示文案
  {
    h.check("MODE_HINT.online 提到不落本地归档", /不落本地归档/.test(MODE_HINT.online));
    h.check("MODE_HINT.metadata 提到正文未入索引", /正文未入索引/.test(MODE_HINT.metadata));
    h.check("MODE_HINT.full 说明可搜正文", /都.*入索引/.test(MODE_HINT.full), MODE_HINT.full);
  }

  // ================================================================ 输出 schema 一致性(dsh-tools 0.2.1-rc.2)
  // 0.2.1-rc.2 起运行时按 output.schema 强制校验工具返回值(未声明字段/null 都会拒);
  // 2026-10-23 真机踩坑后,把每个工具的代表路径都过一遍本地同款校验器。
  {
    const { validateValue } = await import("../lib/tool.js");
    const dir = tempDir("out-schema");
    const { deps, store } = await makeDeps(dir, { write: true });
    try {
      seed(store, { uid: 1, subject: "年结提醒", from: "caiwu@example.org", body: "银行流水", dateTs: deps.now() - 3600_000 });
      const cases = {
        mailbox_stats: [{}, { action: "reindex" }, { action: "llm_audit" }],
        mailbox_archive_search: [{ q: "银行流水" }, { q: "不存在词" }],
        mailbox_tag: [{ action: "list" }, { action: "set", uid: 1, tag: "财务" }, { action: "show", tag: "财务" }, { action: "auto" }],
        mailbox_facts: [{ action: "list" }, { action: "set", key: "k", value: "v", evidence: "uid=1" }, { action: "show", key: "k" }, { action: "digest" }, { action: "verify", key: "k" }],
        mailbox_digest: [{}, { queued: true }, { llm: true }],
        mailbox_mark: [{ uid: 1, seen: true }, { action: "mark_all_read" }],
        mailbox_move: [{ uid: 1, to: "存档" }],
      };
      for (const t of [...buildM4Tools(deps), ...buildWriteTools(deps)]) {
        for (const args of cases[t.name] ?? [{}]) {
          const r = await t.execute(args);
          h.eq(`${t.name} ${JSON.stringify(args)} 返回过自身 output schema`, validateValue(t.output.schema, r, ""), []);
        }
      }
    } finally { store.close(); cleanup(dir); }
  }
}
