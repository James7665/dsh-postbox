// lib/tools-m4.js — M4 工具面扩展(M4.5 写操作)。
//
// 为什么单独一个文件:index.js 已经 1400+ 行,再塞 5 个工具会彻底看不清边界。
// 这里只做「参数 → 存储/检索 → 文本」,依赖全部通过 deps 注入,于是可以离线单测:
//   deps = { top, ensureStore, reindex, withClient, watcherState, lastCheck, archiveSearch, log, now }
//
// 每个 build*Tool 都返回 **defineTool 编译过的定义**(schema 里写错会在这里立刻炸,
// 而不是等用户在 GUI 里点到才发现)。

import { defineTool } from "./tool.js";
import { matchRules, scoreMessage } from "./importance.js";
import { archiveSearch as defaultSearch } from "./search.js";
import { parseMime } from "./mime.js";
import fs from "node:fs";
import path from "node:path";

const DAY_MS = 24 * 3600 * 1000;

/** 取一封的正文:优先从落盘的 .eml 解(full 模式),拿不到就退回 snippet。
 *  M7 按需摘要要用它 —— 摘要质量取决于正文,没有正文就只能拿标题了。 */
function bodyOf(store, row) {
  try {
    const raw = store.readRaw?.(row);
    if (raw) return { ...row, body: parseMime(raw).bodyText };
  } catch { /* 读不到/解不开就用 snippet */ }
  return { ...row, body: row.snippet ?? "" };
}

// ---------------------------------------------------------------- 小工具
const s = (v) => (v == null ? "" : String(v));

function fmtTs(ts) {
  if (!Number.isFinite(Number(ts))) return "?";
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

/** ISO 日期(含日)→ 毫秒;`until` 语义是**不含当日**(与 mailbox_search 一致)。 */
function tsOf(iso, { endOfDay = false } = {}) {
  if (!iso) return null;
  const str = String(iso).trim();
  if (!str) return null;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(str) ? `${str}T00:00:00Z` : str);
  if (!Number.isFinite(t)) return null;
  return endOfDay ? t + DAY_MS : t;
}

/** 证据的可读化:存的可能是纯字符串,也可能是 {subject,uid,date,folder} 这样的邮件坐标。
 *  直接 JSON.stringify 出来的引号/转义会让人(和 LLM)读不懂 —— 这里是「证据回查」的入口。 */
export function evidenceText(ev) {
  if (ev == null || ev === "") return null;
  const raw = String(ev);
  try {
    const v = JSON.parse(raw);
    if (typeof v === "string") return v;
    if (v && typeof v === "object") {
      const bits = [v.date, v.subject, v.uid != null ? `uid=${v.uid}` : null, v.folder, v.account].filter(Boolean);
      if (bits.length) return bits.join(" ");
    }
    return JSON.stringify(v);
  } catch { return raw; }
}

function mailLine(m, { showScore = false } = {}) {
  const when = fmtTs(m.dateTs ?? m.first_seen_at);
  const hit = showScore && Number.isFinite(m.score) && m.score > 0 ? `  ·命中 ${(m.fields ?? []).join("/") || "?"}` : "";
  return `uid=${m.uid} [${when}] ${s(m.from) || "?"} | ${s(m.subject) || "(无主题)"}${m.seen ? "" : " (未读)"}${hit}`;
}

/** 统一包住「归档库不可用」这类必然失败,让工具回文本而不是抛栈。 */
async function withStore(deps, fn) {
  let store;
  try {
    store = await deps.ensureStore();
  } catch (e) {
    return { text: `归档库打不开:${e?.message ?? e}` };
  }
  try {
    return await fn(store);
  } catch (e) {
    return { text: `归档库操作失败:${e?.message ?? e}` };
  }
}

export const MODE_HINT = {
  online: "当前 archive.mode=online:不落本地归档(只有 IMAP 实时查询),无法本地检索。改成 metadata 或 full 才有归档。",
  metadata: "当前 archive.mode=metadata:只归档标题/发件人/收件人,正文未入索引——搜不到正文里的词。要搜正文请改 full。",
  full: "当前 archive.mode=full:正文与文本附件都已入索引。",
};

/** 扫附件目录:按 uid_N 子目录统计体积/数量,挑出最老的几个,标出超过 olderThanDays 的。 */
function scanAttachDir(dir, { olderThanDays = 0, topN = 5, now = Date.now() } = {}) {
  const empty = {
    exists: false, dirs: 0, files: 0, bytes: 0, oldestAt: null, top: [], pruneable: [],
    summary: { dir, dirs: 0, files: 0, bytes: 0, oldestAt: null, pruneable: [], deleted: 0 },
  };
  if (!dir) return empty;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return empty; }
  const rows = [];
  let files = 0;
  let bytes = 0;
  let oldestAt = null;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const full = path.join(dir, ent.name);
    let at = null;
    let f = 0;
    let b = 0;
    try {
      at = fs.statSync(full).mtimeMs;
      for (const name of fs.readdirSync(full)) {
        const st = fs.statSync(path.join(full, name));
        if (!st.isFile()) continue;
        f += 1;
        b += st.size;
        at = Math.min(at ?? st.mtimeMs, st.mtimeMs);
      }
    } catch { /* 单个目录读不动就跳过,别整块失败 */ }
    files += f;
    bytes += b;
    if (at && (!oldestAt || at < oldestAt)) oldestAt = at;
    rows.push({ name: ent.name, path: full, files: f, bytes: b, at });
  }
  rows.sort((a, b) => b.bytes - a.bytes);
  const cutoff = olderThanDays > 0 ? now - olderThanDays * 86_400_000 : 0;
  const pruneable = cutoff > 0 ? rows.filter((r) => r.at && r.at < cutoff) : [];
  return {
    exists: true, dirs: rows.length, files, bytes, oldestAt,
    top: rows.filter((r) => r.bytes > 0).slice(0, topN).map((r) => ({ name: r.name, bytes: r.bytes })),
    pruneable,
    summary: {
      dir, dirs: rows.length, files, bytes, oldestAt,
      pruneable: pruneable.map((r) => ({ name: r.name, files: r.files, bytes: r.bytes, at: r.at })),
      deleted: 0,
    },
  };
}

// ================================================================ mailbox_stats
export function buildStatsTool(deps) {
  return defineTool({
    name: "mailbox_stats",
    description: "邮箱归档概览:各账户/文件夹的邮件数、未读、最近一封、同步健康、上次检查、索引规模、LLM 语义开关。纯本地读取,不联网。action=reindex 重建全文索引;action=llm_audit 看 LLM 外送审计流水(隐私护栏);action=sync_seen 立刻去服务器拉一次已读/移走状态并清未看留痕(不等下一轮轮询);action=attachments 盘点已落盘附件(体积/最老/可清理),带 olderThanDays + dryRun=false 才真删。",
    parameters: {
      action: { type: "string", enum: ["status", "reindex", "llm_audit", "sync_seen", "attachments"], description: "status(默认)看概览;reindex 重建倒排索引;llm_audit 看 LLM 外送审计;sync_seen 立刻刷新服务器已读状态;attachments 盘点/清理已保存的附件" },
      account: { type: "string", description: "只看某个账户(可选);sync_seen 时只刷这个账户" },
      limit: { type: "number", description: "llm_audit 时最多列几条,默认 20" },
      onlyFailed: { type: "boolean", description: "llm_audit 时只看失败的" },
      olderThanDays: { type: "number", description: "attachments:只处理超过这么多天的附件目录(不填=只盘点)" },
      dryRun: { type: "boolean", description: "attachments:默认 true 只报告;要真删必须显式传 false" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: {
          text: { type: "string" },
          mode: { type: "string" },
          folders: { type: "array", items: { type: "object", additionalProperties: true } },
          index: { type: "object", additionalProperties: true },
          audit: { type: "array", items: { type: "object", additionalProperties: true } },
          stats: { type: "object", additionalProperties: true },
          attachments: { type: "object", additionalProperties: true },
        },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    async execute(args = {}) {
      const top = deps.top();
      if (args.action === "reindex") {
        const r = await deps.reindex();
        if (r?.skipped) {
          return { text: `没有可重建的内容:${MODE_HINT[top.archive.mode] ?? ""}`, mode: top.archive.mode };
        }
        return {
          text: `倒排索引重建完成:扫描 ${r.scanned} 封,索引 ${r.indexed} 封,失败 ${r.failed} 封(archive.mode=${r.mode})\n${MODE_HINT[r.mode] ?? ""}`,
          mode: r.mode,
        };
      }

      // LLM 外送审计:隐私护栏的"可解释"入口 —— 用户能自己看到送过什么
      if (args.action === "llm_audit") {
        return withStore(deps, async (store) => {
          const worker = deps.llm?.();
          const s = store.llmAuditStats();
          const rows = store.listLlmAudit({
            limit: Math.min(Math.max(parseInt(args.limit ?? 20, 10) || 20, 1), 100),
            onlyFailed: args.onlyFailed === true,
          });
          const lines = [`LLM 语义:${worker?.describe?.() ?? "未接线"}`];
          lines.push(`审计流水 ${s.total} 条(${s.ok} 成功 / ${s.failed} 失败),累计外送 ${s.chars} 字,脱敏 ${s.redactions} 处${s.lastAt ? `,最近 ${fmtTs(s.lastAt)}` : ""}`);
          if (!rows.length) {
            lines.push(args.onlyFailed ? "(没有失败记录)" : "(没有外送记录 —— 没开 LLM,或者开了但还没有新邮件入库)");
          }
          for (const r of rows) {
            lines.push(`  ${fmtTs(r.at)} ${r.kind} ${r.account ?? "-"}/${r.folder ?? "-"} uid=${r.uid ?? "-"} `
              + `${r.ok ? "成功" : "失败"} ${r.provider ?? "?"}/${r.model ?? "?"} ${r.chars} 字 脱敏${r.redactions}处 字段[${r.fields ?? "-"}]`
              + `${r.ms != null ? ` ${r.ms}ms` : ""}${r.error ? ` — ${r.error}` : ""}`);
          }
          return { text: lines.join("\n"), audit: rows, stats: s };
        });
      }

      // 按需刷新已读状态:走 watcher 的连接逻辑,但**不动水位、不抓新信**
      if (args.action === "sync_seen") {
        if (typeof deps.syncSeen !== "function") {
          return { text: "watcher 未运行,无法刷新服务器状态(先让 watcher 起来,或调 mailbox_resync)" };
        }
        let r;
        try { r = await deps.syncSeen({ account: args.account || null }); }
        catch (e) { return { text: `刷新已读状态失败:${e?.message ?? e}` }; }
        if (!r) return { text: "watcher 未运行,无法刷新服务器状态(先让 watcher 起来,或调 mailbox_resync)" };
        const lines = [
          r?.ok === false ? "刷新已读状态:部分失败" : "刷新已读状态:完成",
          `检查 ${r?.checked ?? 0} 个文件夹 · 已读 ${r?.seen ?? 0} 封 · 自动确认提示 ${r?.acked ?? 0} 条 · 服务器已无 ${r?.gone ?? 0} 封`,
        ];
        for (const x of r?.results ?? []) {
          lines.push(`  ${x.account}/${x.folder}:已读 ${x.seen} · 提示 ${x.acked} · 已无 ${x.gone}`);
        }
        for (const e of r?.errors ?? []) lines.push(`  ⚠ ${e}`);
        if (!r?.checked) lines.push("(没有可检查的文件夹:账户未配置 folders/defaultFolder?)");
        return { text: lines.join("\n"), mode: top.archive.mode, stats: r };
      }

      // 附件落盘盘点/清理(B9):附件是全库唯一会无限长胖的东西,必须有个口子能看见能清
      if (args.action === "attachments") {
        const dir = String(top.attachDir ?? "");
        const olderDays = Number(args.olderThanDays ?? 0);
        const dryRun = args.dryRun !== false; // 默认只报告,不删 —— 删附件是不可逆操作
        const scan = scanAttachDir(dir, { olderThanDays: Number.isFinite(olderDays) && olderDays > 0 ? olderDays : 0 });
        const lines = [
          `附件目录:${dir || "(未配置)"}`,
          dir && !scan.exists
            ? "(目录还不存在 —— 没保存过附件,或附件落到了别处)"
            : `共 ${scan.dirs} 个邮件目录 / ${scan.files} 个文件 / ${fmtBytes(scan.bytes)}${scan.oldestAt ? `,最早 ${fmtTs(scan.oldestAt)}` : ""}`,
        ];
        if (scan.top.length) {
          lines.push(`最大的 ${scan.top.length} 个:`);
          for (const t of scan.top) lines.push(`  ${fmtBytes(t.bytes)}  ${t.name}`);
        }
        if (scan.pruneable.length) {
          const n = scan.pruneable.reduce((a, x) => a + x.files, 0);
          const b = scan.pruneable.reduce((a, x) => a + x.bytes, 0);
          lines.push(`超过 ${olderDays} 天的目录:${scan.pruneable.length} 个(${n} 个文件,${fmtBytes(b)})`);
          if (dryRun) {
            lines.push("dryRun=true(默认):上面这些**没有删**。确认要清就再调一次带 dryRun=false。");
          } else {
            for (const p of scan.pruneable) {
              try { fs.rmSync(p.path, { recursive: true, force: true }); lines.push(`  已删除 ${p.name}(${fmtBytes(p.bytes)})`); }
              catch (e) { lines.push(`  ⚠ 删不掉 ${p.name}:${e?.message ?? e}`); }
            }
          }
        } else if (olderDays > 0) {
          lines.push(`没有超过 ${olderDays} 天的附件目录。`);
        }
        return { text: lines.join("\n"), mode: top.archive.mode, attachments: scan.summary };
      }

      return withStore(deps, async (store) => {
        const all = store.stats();
        const folders = args.account ? all.filter((x) => x.account === args.account) : all;
        const index = store.indexStats();
        const st = deps.watcherState?.() ?? {};
        const last = deps.lastCheck?.() ?? null;
        const lines = [];

        lines.push(`归档库:${store.dbPath}(模式 ${top.archive.mode},schema v${store.schemaVersion})`);
        lines.push(`倒排索引:${index.messages} 封 / ${index.entries} 词条 / ${index.tokens} 个词`);
        lines.push(st.running
          ? `watcher:运行中 · 每 ${top.pollIntervalSeconds}s${st.paused ? " · 已暂停" : ""}${last ? ` · 上次检查 ${fmtTs(last.at)}(抓 ${last.fetched ?? 0} 封,失败 ${last.failures ?? 0},下次 ${last.nextDelaySeconds ?? "?"}s 后)` : " · 尚无检查记录"}`
          : `watcher:未运行(${st.reason ?? "未知原因"})`);

        // 配置里有、归档里还没有的账户也要列出来——否则用户会以为"没配"
        const emails = [...new Set([...top.accounts.map((a) => a.email), ...folders.map((f) => f.account)])];
        for (const email of emails) {
          const rows = folders.filter((f) => f.account === email);
          const conf = top.accounts.find((a) => a.email === email);
          lines.push(`账户 ${email}${conf ? "" : "(配置里没有)"}`);
          if (!rows.length) { lines.push("  (还没有归档邮件)"); continue; }
          for (const r of rows) {
            // 邮箱文件夹名不分大小写(INBOX/inbox 是同一个);留空 folders = 只监控 defaultFolder。
            // 老写法直接 includes() 大小写敏感比较,把正在监听的 Inbox 标成「不在监听列表」(2026-11-27 修)。
            const list = (conf?.folders?.length ? conf.folders : [conf?.defaultFolder]).filter(Boolean);
            const configured = !conf ? true : list.some((f) => String(f).toLowerCase() === String(r.folder).toLowerCase());
            lines.push(`  ${r.folder}${configured ? "" : "(不在监听列表)"}:共 ${r.total} 封(未读 ${r.unread}),最近 ${fmtTs(r.newestTs)}${r.rawBytes ? `,原始信 ${fmtBytes(r.rawBytes)}` : ""}`);
          }
        }

        const sync = store.listSyncState();
        const healthy = sync.filter((x) => x.health === "ok").length;
        if (sync.length) {
          lines.push(`同步水位:${sync.length} 个文件夹(${healthy} 个健康)`);
          for (const x of sync.filter((y) => y.health !== "ok")) {
            lines.push(`  ⚠ ${x.account}/${x.folder}:${x.health}${x.lastError ? ` — ${x.lastError}` : ""}`);
          }
          // 已恢复但有留痕:last_error 不再被成功轮次抹掉(见 lib/sync.js),所以这里必须
          // 把"已恢复"讲清楚,免得用户看到旧错误以为还在坏(M6.6)。
          for (const x of sync.filter((y) => y.health === "ok" && y.lastError)) {
            lines.push(`  ✓ ${x.account}/${x.folder}:已恢复(最近一次失败:${x.lastError})`);
          }
        }
        try {
          lines.push(`标签 ${store.countTags()} 个 / 事实 ${store.countFacts()} 条 / 待推通知 ${store.listNotices({ limit: 5, unseenOnly: true }).length} 条 / 日报积压 ${store.digestQueueSize()} 封`);
        } catch { /* online 模式没有元数据表 */ }

        // M7:LLM 语义开关与审计规模(默认"未启用(零外送)",让用户一眼看到没在偷偷外送)
        const worker = deps.llm?.();
        if (worker) {
          try {
            lines.push(`LLM 语义:${worker.describe()}${store.countSummaries ? ` · 已缓存摘要 ${store.countSummaries()} 封` : ""}`);
          } catch { /* 审计表不可用就跳过 */ }
        }

        return { text: lines.join("\n").trimEnd(), mode: top.archive.mode, folders, index };
      });
    },
  });
}

// ================================================================ 归档检索(共用)
function archiveSearchText(res, { limit }) {
  const head = [];
  if (res.notes?.length) head.push(...res.notes.map((n) => `# ${n}`));
  const body = res.mail.length
    ? res.mail.map((m) => mailLine(m, { showScore: true })).join("\n")
    : `0 命中(本地索引 ${res.indexed} 封)`;
  const tail = res.partial ? "" : "";
  void limit; void tail;
  return [...head, body].join("\n");
}

/** `mailbox_search(source=archive)` 与 `mailbox_archive_search` 共用同一实现。 */
export async function runArchiveSearch(deps, args = {}) {
  const top = deps.top();
  if (top.archive.mode === "online") {
    return { text: MODE_HINT.online, mode: "online", total: 0, mail: [] };
  }
  const search = deps.archiveSearch ?? defaultSearch;
  return withStore(deps, async (store) => {
    const limit = Math.min(Math.max(parseInt(args.limit ?? 25, 10) || 25, 1), 100);
    const res = search(store, {
      q: args.q ?? null,
      account: args.account ?? null,
      folder: args.folder ?? null,
      from: args.from ?? null,
      subject: args.subject ?? null,
      unreadOnly: args.unreadOnly === true,
      sinceTs: tsOf(args.since),
      untilTs: tsOf(args.until, { endOfDay: true }),
      tag: args.tag ?? null,
      limit,
      mode: top.archive.mode,
      withTags: args.withTags !== false,
    });
    return {
      text: archiveSearchText(res, { limit }),
      mode: top.archive.mode,
      total: res.total,
      indexed: res.indexed,
      partial: res.partial,
      terms: res.terms,
      mail: res.mail,
    };
  });
}

export function buildArchiveSearchTool(deps) {
  return defineTool({
    name: "mailbox_archive_search",
    description: "在本地归档里检索(不联网、不消耗 IMAP)。支持关键词(2 字中文词/英文均可,按相关度排序)、发件人/主题子串、日期范围、未读、标签。可用范围取决于 archive.mode:metadata 只能搜标题/发件人,full 才能搜正文;online 无本地归档。",
    parameters: {
      q: { type: "string", description: "关键词(空格分隔多个词;中文按二元切分)" },
      account: { type: "string", description: "账户(可选)" },
      folder: { type: "string", description: "文件夹(可选)" },
      from: { type: "string", description: "发件人子串(可选)" },
      subject: { type: "string", description: "主题子串(可选)" },
      since: { type: "string", description: "起始日期 ISO(含当日)" },
      until: { type: "string", description: "截止日期 ISO(不含当日)" },
      unreadOnly: { type: "boolean", description: "只未读" },
      tag: { type: "string", description: "标签名(可选)" },
      limit: { type: "number", description: "默认 25,上限 100" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: {
          text: { type: "string" },
          mode: { type: "string" },
          total: { type: "number" },
          indexed: { type: "number" },
          partial: { type: "boolean" },
          terms: { type: "array", items: { type: "string" } },
          mail: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    execute: (args) => runArchiveSearch(deps, args ?? {}),
  });
}

// ================================================================ mailbox_tag
export function buildTagTool(deps) {
  return defineTool({
    name: "mailbox_tag",
    description: "标签管理:action=list 列出标签;set/unset 给某封邮件打/去标签;show 列出某标签下的邮件;auto 按 config.tags.rules 规则给最近归档的邮件自动打标(manual 打的标签不会被覆盖)。纯本地。",
    parameters: {
      action: { type: "string", enum: ["list", "set", "unset", "show", "auto"], description: "默认 list" },
      tag: { type: "string", description: "标签名(set/unset/show 必填)" },
      tags: { type: "array", items: { type: "string" }, description: "set 时的标签数组(与 tag 二选一)" },
      uid: { type: "number", description: "邮件 uid(set/unset 必填)" },
      account: { type: "string", description: "账户(可选,默认唯一账户)" },
      folder: { type: "string", description: "文件夹(默认 INBOX)" },
      limit: { type: "number", description: "show/auto 的上限,默认 show=25 / auto=200" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: {
          text: { type: "string" },
          action: { type: "string" },
          tags: { type: "array", items: { type: "object", additionalProperties: true } },
          mail: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    async execute(args = {}) {
      const top = deps.top();
      const action = args.action ?? "list";
      if (top.archive.mode === "online") return { text: MODE_HINT.online, action };

      return withStore(deps, async (store) => {
        const acc = top.accounts.length === 1 ? top.accounts[0] : top.accounts.find((a) => a.email === args.account) ?? top.accounts[0];
        const folder = args.folder || acc.defaultFolder;
        const ref = { account: acc.email, folder, uid: Number(args.uid) };

        if (action === "list") {
          const tags = store.listTags();
          return {
            text: tags.length
              ? `标签 ${tags.length} 个:\n` + tags.map((t) => `  ${t.name}(${t.count} 封,${t.source})`).join("\n")
              : "还没有任何标签。用 action=set 打标,或 action=auto 按规则打标。",
            action, tags,
          };
        }

        if (action === "show") {
          if (!args.tag) return { text: "action=show 需要 tag 参数", action };
          const limit = Math.min(Math.max(parseInt(args.limit ?? 25, 10) || 25, 1), 100);
          const rows = store.messagesByTag(args.tag, { limit });
          const others = store.listTags().find((t) => t.name === args.tag);
          return {
            text: rows.length
              ? `标签「${args.tag}」下 ${rows.length} 封${others && others.count > rows.length ? `(共 ${others.count})` : ""}:\n` + rows.map((r) => mailLine(r)).join("\n")
              : `标签「${args.tag}」下没有邮件${others ? "" : "(这个标签不存在)"}`,
            action, mail: rows,
          };
        }

        if (action === "auto") {
          const rules = top.tags?.rules ?? [];
          if (!rules.length) return { text: "config.tags.rules 是空的,没有可用的规则标签。", action };
          const limit = Math.min(Math.max(parseInt(args.limit ?? 200, 10) || 200, 1), 2000);
          const rows = store.listMessages({ account: args.account ?? null, folder: args.folder ?? null, limit });
          const applied = [];
          for (const row of rows) {
            const hit = matchRules(rules, { from: row.from_addr, subject: row.subject });
            if (!hit.length) continue;
            const merged = [...new Set([...store.tagsOf(row), ...hit])];
            if (merged.length === store.tagsOf(row).length) continue;
            store.setTags(row, merged, "rule");
            applied.push({ uid: row.uid, folder: row.folder, subject: row.subject, tags: hit });
          }
          return {
            text: `规则标签:扫了最近 ${rows.length} 封,新打标 ${applied.length} 封。` +
              (applied.length ? "\n" + applied.slice(0, 20).map((a) => `uid=${a.uid} ${s(a.subject) || "(无主题)"} → ${a.tags.join("/")}`).join("\n") : ""),
            action, mail: applied,
          };
        }

        // set / unset
        if (!Number.isFinite(ref.uid)) return { text: `action=${action} 需要 uid 参数(可用 mailbox_archive_search 先查 uid)`, action };
        const names = [...new Set([].concat(args.tags ?? [], args.tag ?? []).map((x) => s(x).trim()).filter(Boolean))];
        if (!names.length) return { text: `action=${action} 需要 tag 或 tags 参数`, action };
        if (!store.getMessage(ref)) {
          return { text: `归档里没有 ${ref.account}/${ref.folder}/uid=${ref.uid}(先让 watcher 抓到这封,或换个 uid)`, action };
        }
        const before = store.tagsOf(ref);
        const after = action === "set"
          ? store.setTags(ref, [...new Set([...before, ...names])])
          : store.setTags(ref, before.filter((n) => !names.includes(n)));
        return {
          text: `${action === "set" ? "已打标" : "已去标"}:${ref.account}/${ref.folder}/uid=${ref.uid}\n标签:${before.join("/") || "(无)"} → ${after.join("/") || "(无)"}`,
          action,
        };
      });
    },
  });
}

// ================================================================ mailbox_facts
export function buildFactsTool(deps) {
  return defineTool({
    name: "mailbox_facts",
    description: "长期事实库(键值 + 证据 + 核验结论 + 修订链):action=list 列全部;show 看一条的详情与历史;verify 标记已核验;set 记录/更新一条;digest 生成一份「已知事实」清单。每条都带来源与核验状态。",
    parameters: {
      action: { type: "string", enum: ["list", "show", "digest", "verify", "set"], description: "默认 list" },
      key: { type: "string", description: "事实键(show/verify/set 必填)" },
      value: { type: "string", description: "事实值(set 必填)" },
      evidence: { type: "string", description: "证据(set 可选,通常写「哪封邮件/什么日期」)" },
      source: { type: "string", description: "来源标记(set 可选)" },
      limit: { type: "number", description: "list/digest 上限,默认 50" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: {
          text: { type: "string" },
          action: { type: "string" },
          facts: { type: "array", items: { type: "object", additionalProperties: true } },
          history: { type: "array", items: { type: "object", additionalProperties: true } },
        },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    async execute(args = {}) {
      const action = args.action ?? "list";
      return withStore(deps, async (store) => {
        const brief = (f) => {
          const ev = evidenceText(f.evidence_json);
          const verify = f.verified_at ? `已核验 ${fmtTs(f.verified_at)}` : "**未核验**";
          return `${f.key} = ${f.value}\n  ${verify} · v${f.version} · 更新 ${fmtTs(f.updated_at)} · 来源 ${s(f.source) || "-"} · 证据:${ev ?? "(无)"}`;
        };

        if (action === "list" || action === "digest") {
          const limit = Math.min(Math.max(parseInt(args.limit ?? 50, 10) || 50, 1), 500);
          const facts = store.listFacts().slice(0, limit);
          if (!facts.length) return { text: "事实库是空的。用 action=set 记录第一条(key/value/evidence)。", action, facts: [] };
          if (action === "digest") {
            const unverified = facts.filter((f) => !f.verified_at);
            return {
              text: [
                `已知事实 ${facts.length} 条(${unverified.length} 条未核验):`,
                ...facts.map((f) => {
                  const ev = evidenceText(f.evidence_json);
                  return `- ${f.key}=${f.value}${f.verified_at ? "" : "(未核验)"}${ev ? ` [${ev}]` : ""}`;
                }),
                unverified.length ? `\n⚠ 有 ${unverified.length} 条未核验,引用前先 action=verify 或补证据。` : "\n全部已核验。",
              ].join("\n"),
              action, facts,
            };
          }
          return { text: `事实 ${facts.length} 条:\n\n` + facts.map(brief).join("\n\n"), action, facts };
        }

        const key = s(args.key).trim();
        if (!key) return { text: `action=${action} 需要 key 参数`, action };

        if (action === "show") {
          const f = store.getFact(key);
          if (!f) return { text: `没有这条事实:${key}(用 action=list 看全部)`, action };
          const history = store.factHistory(key);
          return {
            text: brief(f) + `\n\n修订链 ${history.length} 版:\n` +
              history.map((x) => `  v${x.version} ${fmtTs(x.created_at)} ${x.value}${evidenceText(x.evidence_json) ? ` [${evidenceText(x.evidence_json)}]` : ""}`).join("\n"),
            action, history,
          };
        }

        if (action === "verify") {
          const f = store.getFact(key);
          if (!f) return { text: `没有这条事实:${key}`, action };
          if (f.verified_at) return { text: `这条事实已经在 ${fmtTs(f.verified_at)} 核验过了(值:${f.value})。`, action };
          store.markFactVerified(key);
          const ts = store.getFact(key)?.verified_at;
          return { text: `已核验:${key} = ${f.value}(${fmtTs(ts)})`, action };
        }

        // set
        if (args.value == null || s(args.value) === "") return { text: "action=set 需要 value 参数", action };
        const r = store.putFact({ key, value: args.value, evidence: args.evidence ?? null, source: args.source ?? "tool" });
        return {
          text: r.changed
            ? `已记录:${key} = ${args.value}(v${r.version}${args.evidence ? `,证据:${args.evidence}` : ""})\n注意:新版本会清掉"已核验"标记,引用前请 action=verify。`
            : `值没有变化,未产生新版本(v${r.version}):${key} = ${args.value}`,
          action,
        };
      });
    },
  });
}

// ================================================================ mailbox_digest
/** 启发式要点汇总(LLM 缺席时的兜底;M7 打开 llm.enabled 后会换成 LLM 摘要)。 */
export function heuristicDigest(items = [], { rules = [], knownDomains = [], top = 8 } = {}) {
  const scored = items.map((row) => ({ row, ...scoreMessage({ ...row, from: row.from_addr, snippet: row.snippet }, { rules, knownDomains }) }))
    .sort((a, b) => (b.score - a.score) || ((b.row.date_ts ?? 0) - (a.row.date_ts ?? 0)));
  const unread = items.filter((r) => r.seen === 0).length;
  const senders = [...new Set(items.map((r) => r.from_addr).filter(Boolean))];
  const promo = scored.filter((x) => x.promo).length;
  const points = scored.slice(0, Math.max(1, top)).map((x, i) => {
    const code = x.row.otp ? ` 🔑 ${x.row.otp}` : "";
    return `${i + 1}. [${x.score}] ${fmtTs(x.row.date_ts ?? x.row.first_seen_at)} ${s(x.row.from_addr) || "?"} | ${s(x.row.subject) || "(无主题)"}${code}${x.row.seen === 0 ? " (未读)" : ""}\n   ${x.reasons.join(";") || "无特别信号"}`;
  });
  return {
    total: items.length, unread, promo, senders: senders.length,
    highlights: points, scored,
  };
}

export function buildDigestTool(deps) {
  return defineTool({
    name: "mailbox_digest",
    description: "时间窗要点汇总:统计窗口内的新邮件,按重要性(验证码/截止/附件/规则标签…)排序给出要点。默认纯本地启发式(不调用 LLM);queued=true 看日报积压队列。",
    parameters: {
      hours: { type: "number", description: "回看小时数,默认 24" },
      since: { type: "string", description: "起始时间 ISO(与 hours 二选一,优先级更高)" },
      limit: { type: "number", description: "最多读多少封,默认 100" },
      top: { type: "number", description: "要点条数,默认 8" },
      account: { type: "string", description: "账户(可选)" },
      folder: { type: "string", description: "文件夹(可选)" },
      queued: { type: "boolean", description: "改为查看日报积压队列" },
      clear: { type: "boolean", description: "查看积压后清空队列(queued=true 时生效)" },
      llm: { type: "boolean", description: "true 时对要点里还没摘要的邮件跑一次 LLM 摘要(需 llm.digest.enabled;默认只展示已缓存摘要)" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: {
          text: { type: "string" },
          total: { type: "number" },
          unread: { type: "number" },
          mode: { type: "string" },
          highlights: { type: "array", items: { type: "string" } },
          llm: { type: "object", additionalProperties: true },
        },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    async execute(args = {}) {
      const top = deps.top();
      const when = deps.now?.() ?? Date.now();

      if (args.queued) {
        return withStore(deps, async (store) => {
          const q = store.listDigestQueue({ limit: 200 });
          const cleared = args.clear ? store.clearDigestQueue() : 0;
          return {
            text: q.length
              ? `日报积压 ${q.length} 封${args.clear ? `,已清空 ${cleared} 封` : "(加 clear=true 清空)"}:\n` +
                q.slice(0, 50).map((x) => `uid=${x.uid} [${fmtTs(x.date_ts ?? x.queued_at)}] ${s(x.subject) || "(无主题)"} — ${s(x.from_addr) || "?"}(score ${x.score ?? "-"})`).join("\n")
              : "日报积压队列是空的。",
            total: q.length, mode: top.archive.mode,
          };
        });
      }

      const sinceTs = tsOf(args.since) ?? (when - Math.max(1, Number(args.hours ?? 24) || 24) * 3600 * 1000);
      const limit = Math.min(Math.max(parseInt(args.limit ?? 100, 10) || 100, 1), 1000);
      const topN = Math.min(Math.max(parseInt(args.top ?? 8, 10) || 8, 1), 30);
      const span = `${fmtTs(sinceTs)} 起`;

      if (top.archive.mode === "online") {
        // online 不落归档 → 退化成"看通知记录",仍然是本地数据
        return withStore(deps, async (store) => {
          const notices = store.listNotices({ limit: 100 }).filter((n) => (n.created_at ?? 0) >= sinceTs);
          return {
            text: `${MODE_HINT.online}\n改用通知记录汇总(${span}):${notices.length} 条\n` +
              notices.slice(0, 20).map((n) => `- ${fmtTs(n.created_at)} ${s(n.title) || s(n.kind)}`).join("\n"),
            total: notices.length, mode: "online",
          };
        });
      }

      return withStore(deps, async (store) => {
        const rows = store.listMessages({ account: args.account ?? null, folder: args.folder ?? null, sinceTs, limit });
        const d = heuristicDigest(rows, { rules: top.tags?.rules ?? [], knownDomains: top.knownDomains ?? [], top: topN });
        const worker = deps.llm?.();
        const llmOn = worker?.enabled?.("digest") === true;
        let llmRun = null;
        let llmNote = llmOn
          ? `LLM 摘要已启用(${top.llm?.digest?.model || "跟随 DSH 默认模型"})`
          : "启发式汇总(未调用 LLM;要开语义摘要需在部署层打开 llm.digest.enabled 并重启)";

        // 按需补摘要:只补"要点里还没有摘要"的,且**受 maxPerRun 限制**——
        // 一次工具调用不该悄悄把上百封邮件送给模型。
        if (args.llm === true && worker) {
          if (!llmOn) {
            llmNote = "你要求了 LLM 摘要,但 llm.digest.enabled=false —— 本次仍用启发式,零外送";
          } else {
            const cap = Math.min(Number(top.llm?.digest?.maxPerRun ?? 5) || 5, d.scored.length);
            const targets = d.scored.slice(0, cap).filter((x) => !x.row.llm_summary);
            const results = [];
            for (const t of targets) {
              const ref = { account: t.row.account, folder: t.row.folder, uid: t.row.uid };
              results.push({ uid: t.row.uid, ...(await worker.runOne(ref, bodyOf(store, t.row), { kinds: ["digest"] })) });
            }
            llmRun = { cap, requested: targets.length, results };
            const okN = results.filter((r) => r.ok).length;
            const skipN = results.filter((r) => r.skipped).length;
            llmNote = `LLM 摘要已启用:本次处理 ${results.length} 封(${okN} 成功${skipN ? `,${skipN} 被封禁/排除` : ""}${results.length - okN - skipN ? `,${results.length - okN - skipN} 失败` : ""})`;
            for (const r of results.filter((x) => !x.ok)) llmNote += `\n  ⚠ uid=${r.uid}:${r.error ?? r.reason}`;
          }
        }

        const head = d.total
          ? `${span}:新归档 ${d.total} 封(未读 ${d.unread},发件人 ${d.senders} 个,疑似营销 ${d.promo} 封) · ${llmNote}`
          : `${span}:没有新归档邮件。`;
        const body = d.highlights.length ? "\n\n要点(按重要性):\n" + d.highlights.join("\n") : "";
        // 已缓存摘要直接展示(它们是入库时算好的,不再重复外送)。
        // 注意:刚跑完的那批要**重新读**才看得到 —— rows 是跑之前取的快照。
        const cached = (llmRun ? store.listMessages({ account: args.account ?? null, folder: args.folder ?? null, sinceTs, limit }) : rows)
          .filter((r) => r.llm_summary);
        const cachedBlock = cached.length
          ? `\n\nLLM 摘要(已缓存 ${cached.length} 封):\n` + cached.slice(0, topN)
            .map((r) => `- uid=${r.uid} ${s(r.subject) || "(无主题)"} → ${r.llm_summary}`).join("\n")
          : "";
        return {
          text: head + body + cachedBlock, total: d.total, unread: d.unread, mode: top.archive.mode,
          highlights: d.highlights, llm: { enabled: llmOn, cached: cached.length, run: llmRun },
        };
      });
    },
  });
}

// ================================================================ M4.5 写操作工具
export const WRITE_HINT = "仅在用户明确要求时调用;本插件不做删除(EXPUNGE 不可逆)。";

export function buildMarkTool(deps) {
  return defineTool({
    name: "mailbox_mark",
    description: `把某封邮件标记为已读/未读(服务器端 \\Seen 标志,幂等);action="mark_all_read" 时把整个文件夹的未读一次性标为已读。${WRITE_HINT} 需要部署层 write.enabled=true 才存在。`,
    parameters: {
      action: { type: "string", enum: ["set", "mark_all_read"], description: "set=标单封(默认);mark_all_read=把这个文件夹里所有未读标为已读" },
      uid: { type: "number", description: "邮件 uid(action=set 时必填)" },
      seen: { type: "boolean", description: "action=set 时:true=已读(默认),false=未读" },
      account: { type: "string", description: "账户(可选,默认唯一账户)" },
      folder: { type: "string", description: "文件夹(默认 INBOX)" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: {
          text: { type: "string" }, uid: { type: "number" }, seen: { type: "boolean" },
          folder: { type: "string" }, action: { type: "string" }, marked: { type: "number" },
        },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    async execute(args = {}) {
      const action = s(args.action) || "set";

      // ---------------- R1:整个文件夹的未读一次性标已读(2026-11-29)
      if (action === "mark_all_read") {
        return deps.withClient(args.account, args.folder, async (client, acc) => {
          const folder = args.folder || acc.defaultFolder;
          const uids = await client.uidSearch({ unseen: true });
          if (!uids.length) return { text: `${acc.email}/${folder} 没有未读邮件,无需处理。`, action, marked: 0, folder };
          // 一次 UID STORE 带 200 个 uid:既少往返,又不会把命令行撑得太长
          let marked = 0;
          for (let i = 0; i < uids.length; i += 200) {
            marked += await client.setSeenBulk(uids.slice(i, i + 200), true);
          }
          let local = "";
          try {
            const store = await deps.ensureStore();
            const r = store.syncSeenFlags(acc.email, folder, uids.map((uid) => ({ uid, seen: true })));
            const acked = typeof store.ackNoticesForSeen === "function"
              ? store.ackNoticesForSeen(acc.email, folder)?.acked ?? 0
              : 0;
            local = `;本地归档同步 ${r.changed} 封${acked ? `,清掉 ${acked} 条未看留痕` : ""}`;
          } catch { /* 归档不可用不影响服务器动作 */ }
          return {
            text: `已把 ${acc.email}/${folder} 的 ${marked} 封未读标为已读${local}。重复调用结果相同。`,
            action, marked, folder,
          };
        });
      }

      const uid = Number(args.uid);
      if (!Number.isFinite(uid)) return { text: "需要 uid 参数(action=set 时必填)" };
      const seen = args.seen !== false;
      return deps.withClient(args.account, args.folder, async (client, acc) => {
        const folder = args.folder || acc.defaultFolder;
        await client.setSeen(uid, seen);
        // 本地归档跟着改,否则 stats/检索里还会显示"未读"
        let local = "本地归档没有这封(仅改了服务器)";
        try {
          const store = await deps.ensureStore();
          const ref = { account: acc.email, folder, uid };
          if (store.getMessage(ref)) {
            store.upsertMessage({ ...ref, seen });
            const after = store.getMessage(ref);
            local = `本地归档已同步为 ${after.seen === 1 ? "已读" : "未读"}`;
          }
        } catch { /* 归档不可用不影响服务器动作 */ }
        return {
          text: `已在服务器把 uid=${uid} 标记为${seen ? "已读" : "未读"}(${acc.email}/${folder});${local}。重复调用结果相同。`,
          uid, seen, folder,
        };
      });
    },
  });
}

export function buildMoveTool(deps) {
  return defineTool({
    name: "mailbox_move",
    description: `把某封邮件移动到指定文件夹(服务器支持 MOVE 就用 MOVE,否则 COPY+\\Deleted+EXPUNGE)。${WRITE_HINT} 需要部署层 write.enabled=true 才存在。`,
    parameters: {
      uid: { type: "number", required: true, description: "邮件 uid" },
      to: { type: "string", required: true, description: "目标文件夹(IMAP 名称,如 存档)" },
      account: { type: "string", description: "账户(可选,默认唯一账户)" },
      folder: { type: "string", description: "源文件夹(默认 INBOX)" },
    },
    output: {
      schema: {
        type: "object", additionalProperties: false, required: ["text"],
        properties: { text: { type: "string" }, uid: { type: "number" }, to: { type: "string" }, how: { type: "string" } },
      },
      render: (_a, v) => [{ type: "text", text: String(v?.text ?? "") }],
    },
    async execute(args = {}) {
      const uid = Number(args.uid);
      const to = s(args.to).trim();
      if (!Number.isFinite(uid)) return { text: "需要 uid 参数" };
      if (!to) return { text: "需要 to 参数(目标文件夹)" };
      return deps.withClient(args.account, args.folder, async (client, acc) => {
        const folder = args.folder || acc.defaultFolder;
        if (to === folder) return { text: `源文件夹与目标相同(${to}),没有动作。`, uid, to, how: "noop" };
        const how = await client.move(uid, to);
        return {
          text: `已把 uid=${uid} 从 ${acc.email}/${folder} 移到 ${to}(${how === "moved" ? "服务器 MOVE" : "COPY+EXPUNGE"})。\n本地归档仍留着原文件夹的旧记录(下次同步以服务器为准)。`,
          uid, to, how,
        };
      });
    },
  });
}

export function buildWriteTools(deps) {
  return [buildMarkTool(deps), buildMoveTool(deps)];
}

export function buildM4Tools(deps) {
  return [
    buildStatsTool(deps),
    buildArchiveSearchTool(deps),
    buildTagTool(deps),
    buildFactsTool(deps),
    buildDigestTool(deps),
  ];
}
