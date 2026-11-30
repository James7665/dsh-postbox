// lib/store.js — 归档/元数据/标签/facts 的**存储适配层**。
//
// 设计原则:
//   * 本文件只暴露**领域接口**(upsertMessage / listMessages / putFact / …),
//     不 import 任何数据库驱动 —— 驱动藏在 backend-sqlite.js 后面。
//   * 三档 `archive.mode` 在这里落成两个开关:
//       online   → { metadata: false, raw: false }  只存 facts/sync(标签不支持)
//       metadata → { metadata: true,  raw: false }  信封+标签+facts+统计,正文按需在线取
//       full     → { metadata: true,  raw: true  }  再落 .eml 原文
//   * 主键是 (account, folder, uid);message_id 用于跨文件夹去重。

import fs from "node:fs";
import path from "node:path";
import { openSqliteBackend } from "./backend-sqlite.js";

export const SCHEMA_VERSION = 8;

/** v5(2026-10-31):文件夹大小写身份合并。
 *  症结:水位/邮件都按 (account, folder) **原样字符串**做主键,而 Outlook 邮箱名不分
 *  大小写 —— 用户在 FolderPicker 勾过服务器原名的 "Inbox",配置又回到 "INBOX" 后,
 *  两套身份各自持水位(INBOX 4556 / Inbox 4561),同一段 uid 被当新邮件重复通知,
 *  本地计数也分裂。此迁移把每个 (account, lower(folder)) 合并到 **last_uid 最大的那行
 *  的书写形式**(幸存者),messages/message_tags/digest_queue/tokens 一并改键去重。
 *  幂等:可反复执行(运行期 normalizeFolderVariants() 用同一组语句)。 */
export const FOLDER_VARIANT_MERGE_STATEMENTS = [
  `CREATE TEMP TABLE IF NOT EXISTS _canon(account TEXT NOT NULL, canon_folder TEXT NOT NULL, last_uid INTEGER NOT NULL)`,
  `DELETE FROM _canon`,
  `INSERT INTO _canon(account, canon_folder, last_uid)
     SELECT s.account, s.folder, s.last_uid
     FROM sync_state s
     WHERE NOT EXISTS (
       SELECT 1 FROM sync_state t
       WHERE t.account = s.account AND lower(t.folder) = lower(s.folder)
         AND (t.last_uid > s.last_uid OR (t.last_uid = s.last_uid AND t.rowid < s.rowid)))`,
  // 邮件与衍生表:变体书写形式 → 幸存书写形式(无 _canon 行的孤儿文件夹不动)
  `UPDATE messages SET folder = (SELECT c.canon_folder FROM _canon c
     WHERE c.account = messages.account AND lower(c.canon_folder) = lower(messages.folder))
   WHERE EXISTS (SELECT 1 FROM _canon c
     WHERE c.account = messages.account AND lower(c.canon_folder) = lower(messages.folder)
       AND c.canon_folder <> messages.folder)`,
  `DELETE FROM messages WHERE rowid NOT IN (
     SELECT MIN(rowid) FROM messages GROUP BY account, folder, uid)`,
  `UPDATE message_tags SET folder = (SELECT c.canon_folder FROM _canon c
     WHERE c.account = message_tags.account AND lower(c.canon_folder) = lower(message_tags.folder))
   WHERE EXISTS (SELECT 1 FROM _canon c
     WHERE c.account = message_tags.account AND lower(c.canon_folder) = lower(message_tags.folder)
       AND c.canon_folder <> message_tags.folder)`,
  `DELETE FROM message_tags WHERE rowid NOT IN (
     SELECT MIN(rowid) FROM message_tags GROUP BY account, folder, uid, tag_id)`,
  `UPDATE digest_queue SET folder = (SELECT c.canon_folder FROM _canon c
     WHERE c.account = digest_queue.account AND lower(c.canon_folder) = lower(digest_queue.folder))
   WHERE EXISTS (SELECT 1 FROM _canon c
     WHERE c.account = digest_queue.account AND lower(c.canon_folder) = lower(digest_queue.folder)
       AND c.canon_folder <> digest_queue.folder)`,
  `DELETE FROM digest_queue WHERE rowid NOT IN (
     SELECT MIN(rowid) FROM digest_queue GROUP BY account, folder, uid)`,
  `UPDATE tokens SET folder = (SELECT c.canon_folder FROM _canon c
     WHERE c.account = tokens.account AND lower(c.canon_folder) = lower(tokens.folder))
   WHERE EXISTS (SELECT 1 FROM _canon c
     WHERE c.account = tokens.account AND lower(c.canon_folder) = lower(tokens.folder)
       AND c.canon_folder <> tokens.folder)`,
  `DELETE FROM tokens WHERE rowid NOT IN (
     SELECT MIN(rowid) FROM tokens GROUP BY token, account, folder, uid, field)`,
  // 水位表:删掉非幸存书写形式的行(最大水位已在幸存行上)
  `DELETE FROM sync_state WHERE EXISTS (
     SELECT 1 FROM _canon c
     WHERE c.account = sync_state.account
       AND lower(c.canon_folder) = lower(sync_state.folder)
       AND c.canon_folder <> sync_state.folder)`,
  `DELETE FROM _canon`,
];

const MIGRATIONS = [
  {
    v: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS messages(
         account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
         message_id TEXT, subject TEXT, from_addr TEXT, to_addr TEXT,
         date_ts INTEGER, size INTEGER, has_attachment INTEGER NOT NULL DEFAULT 0,
         seen INTEGER NOT NULL DEFAULT 0, flags TEXT, snippet TEXT,
         eml_path TEXT, eml_bytes INTEGER NOT NULL DEFAULT 0, importance INTEGER,
         first_seen_at INTEGER, updated_at INTEGER,
         PRIMARY KEY(account, folder, uid))`,
      `CREATE INDEX IF NOT EXISTS idx_msg_mid ON messages(account, message_id)`,
      `CREATE INDEX IF NOT EXISTS idx_msg_date ON messages(account, folder, date_ts DESC)`,
      `CREATE TABLE IF NOT EXISTS tags(
         id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
         source TEXT NOT NULL DEFAULT 'manual', created_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS message_tags(
         account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
         tag_id INTEGER NOT NULL, PRIMARY KEY(account, folder, uid, tag_id))`,
      `CREATE TABLE IF NOT EXISTS facts(
         key TEXT PRIMARY KEY, value TEXT, evidence_json TEXT, source TEXT,
         version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER, verified_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS facts_history(
         key TEXT NOT NULL, version INTEGER NOT NULL, value TEXT, evidence_json TEXT,
         source TEXT, created_at INTEGER, PRIMARY KEY(key, version))`,
      `CREATE TABLE IF NOT EXISTS sync_state(
         account TEXT NOT NULL, folder TEXT NOT NULL,
         uidvalidity INTEGER NOT NULL DEFAULT 0, last_uid INTEGER NOT NULL DEFAULT 0,
         health TEXT NOT NULL DEFAULT 'unknown', last_ok_at INTEGER, last_error TEXT,
         PRIMARY KEY(account, folder))`,
      // 全文倒排:形状在 M5 定稿(此刻先建表,避免以后为建表再迁一次)
      `CREATE TABLE IF NOT EXISTS tokens(
         token TEXT NOT NULL, account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
         field TEXT NOT NULL, weight INTEGER NOT NULL DEFAULT 1,
         PRIMARY KEY(token, account, folder, uid, field))`,
    ],
  },
  {
    // v2(M3):低优先邮件的「日报缓冲」+ 通知留痕(供输入框浮动栏兜底展示)
    v: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS digest_queue(
         account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
         score INTEGER, queued_at INTEGER,
         PRIMARY KEY(account, folder, uid))`,
      `CREATE TABLE IF NOT EXISTS notices(
         id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL,
         kind TEXT NOT NULL, account TEXT, folder TEXT, title TEXT, body TEXT,
         delivered_at INTEGER, seen_at INTEGER)`,
      `CREATE INDEX IF NOT EXISTS idx_notices_created ON notices(created_at DESC)`,
    ],
  },
  {
    // v3(M7):LLM 语义能力的两样持久化 —— ① 每封的摘要缓存(避免重复外送)
    // ② **审计流水**(隐私护栏要求:每次外送都留痕,能回答"这封信送出过吗")。
    v: 3,
    statements: [
      `ALTER TABLE messages ADD COLUMN llm_summary TEXT`,
      `CREATE TABLE IF NOT EXISTS llm_audit(
         id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
         account TEXT, folder TEXT, uid INTEGER, kind TEXT NOT NULL,
         model TEXT, provider TEXT, chars INTEGER, fields TEXT,
         redactions INTEGER, ok INTEGER NOT NULL DEFAULT 0, error TEXT, ms INTEGER)`,
      `CREATE INDEX IF NOT EXISTS idx_llm_audit_at ON llm_audit(at DESC)`,
    ],
  },
  {
    // v4(2026-10-30):通知留痕带**逐封邮件结构化数据**(uid/subject/from 的 JSON)。
    // 用户抱怨:浮动栏徽标「📬 N 新」展开后看不到 subject/发件人、也没法选中邮件继续操作 ——
    // 只有 body 文本不够,得把每封的坐标一起存下来,面板才能渲染"可插入/可追问"的行。
    v: 4,
    statements: [
      `ALTER TABLE notices ADD COLUMN items TEXT`,
    ],
  },
  {
    // v5(2026-10-31):合并大小写变体的文件夹身份(见 FOLDER_VARIANT_MERGE_STATEMENTS 注释)。
    v: 5,
    statements: FOLDER_VARIANT_MERGE_STATEMENTS,
  },
  {
    // v6(2026-10-31):「服务器已处理」的本地镜像 —— messages.gone 标记。
    // 用户在手机/网页版把邮件**移走或删除**后,服务器上该 uid 已不存在,但本地行还在,
    // dock 明细会一直显示(与服务器不一致)。gone=1 = 服务器已无此邮件;计数/明细/统计
    // 全部过滤它,但**数据保留在库里**(可审计,不像直接 DELETE 不可逆)。
    v: 6,
    statements: [
      `ALTER TABLE messages ADD COLUMN gone INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    // v7(2026-11-26):入库时抽出的验证码与有效期。
    // 用户反馈「IM 推送没有内容提炼,尤其缺验证码」—— 推送时再去正文里正则抽取,
    // 既慢又拿不到全文(metadata 模式),所以在抓信那一刻就把结论落库,
    // 通知/日报/列表都能直接读,不必重算。otp_ttl 单位 = 分钟(<=0/NULL = 未写有效期)。
    v: 7,
    statements: [
      `ALTER TABLE messages ADD COLUMN otp TEXT`,
      `ALTER TABLE messages ADD COLUMN otp_ttl INTEGER`,
    ],
  },
  {
    // v8(2026-11-29 B3):通知投递幂等账本。
    // 投递失败时水位故意不推进(watcher 每轮会重抓同一批),于是同一封邮件会被重复
    // 推送、重复留痕 —— 表现为「IM 里同一封 2FA 邮件来了三次」。按 (account,folder,uid)
    // 记账,推过的永不再推;失败的那批不记账,下一轮仍会重试(既幂等又保证不丢)。
    v: 8,
    statements: [
      `CREATE TABLE IF NOT EXISTS notice_ledger(
         account TEXT NOT NULL,
         folder TEXT NOT NULL,
         uid INTEGER NOT NULL,
         notice_id INTEGER,
         delivered_at INTEGER NOT NULL,
         PRIMARY KEY(account, folder, uid))`,
      `CREATE INDEX IF NOT EXISTS idx_notice_ledger_time ON notice_ledger(delivered_at)`,
    ],
  },
];

const nowMs = () => Date.now();
const safeSegment = (s) =>
  String(s ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, "_").slice(0, 80) || "untitled";

/** 归一化"标签类"字段(account/folder)成可绑定 SQLite 的字符串。
 *  对象带 email/name 就取它,其余一律 String()(null/undefined → null)。 */
const labelOf = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") {
    const inner = v.email ?? v.name ?? v.alias;
    return inner === undefined ? String(v) : String(inner);
  }
  return String(v);
};

/** 打开存储。dir 不存在会自动创建。 */
export async function openStore({ dir, metadata = true, raw = false } = {}) {
  if (!dir) throw new Error("openStore: 需要 dir");
  fs.mkdirSync(dir, { recursive: true });
  const backend = await openSqliteBackend(path.join(dir, "archive.db"));

  // ---- 迁移(幂等,按 version 递增) ----
  backend.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)`);
  const cur = Number(backend.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get()?.value ?? 0);
  for (const mig of MIGRATIONS) {
    if (mig.v <= cur) continue;
    backend.transaction(() => {
      for (const stmt of mig.statements) backend.exec(stmt);
      backend.prepare(`INSERT INTO meta(key,value) VALUES('schema_version',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(mig.v));
    });
  }

  const emlRoot = path.join(dir, "eml");
  /** 邮件引用。**缺 account/folder 直接抛错** —— `String(undefined)` 会静默写成
   *  account="undefined" 这种"看着有数据、其实永远查不到"的行(2026-10-16 真踩过)。 */
  const refOf = (r) => {
    const account = String(r?.account ?? "").trim();
    const folder = String(r?.folder ?? "").trim();
    if (!account || !folder) throw new Error("邮件引用缺少 account/folder");
    return { account, folder, uid: Number(r?.uid) };
  };
  const emlPathOf = (ref) => path.join(emlRoot, safeSegment(ref.account), safeSegment(ref.folder), `uid_${ref.uid}.eml`);
  const requireMetadata = (what) => {
    if (!metadata) throw new Error(`当前本地化模式不支持${what}(需要 metadata 或 full 模式)`);
  };

  const store = {
    kind: backend.kind,
    dir,
    dbPath: backend.path,
    flags: { metadata, raw },
    schemaVersion: SCHEMA_VERSION,

    close() { backend.close(); },

    // ---------------------------------------------------------------- 消息
    /** 写入/更新一封邮件的元数据。返回 { inserted, updated, duplicate, skipped }。 */
    upsertMessage(msg) {
      const ref = refOf(msg);
      if (!Number.isFinite(ref.uid)) throw new Error("upsertMessage: uid 非法");
      if (!metadata) return { inserted: false, updated: false, skipped: true, reason: "mode=online" };

      const ts = nowMs();
      const row = {
        message_id: msg.messageId ?? null,
        subject: msg.subject ?? null,
        from_addr: msg.from ?? null,
        to_addr: msg.to ?? null,
        date_ts: Number.isFinite(msg.dateTs) ? msg.dateTs : null,
        size: Number.isFinite(msg.size) ? msg.size : null,
        has_attachment: msg.hasAttachment ? 1 : 0,
        seen: msg.seen ? 1 : 0,
        flags: msg.flags ? JSON.stringify(msg.flags) : null,
        snippet: msg.snippet ?? null,
        importance: Number.isFinite(msg.importance) ? msg.importance : null,
        otp: msg.otp ? String(msg.otp) : null,
        otp_ttl: Number.isFinite(Number(msg.otpTtl)) && Number(msg.otpTtl) > 0 ? Number(msg.otpTtl) : null,
      };

      const existing = store.getMessage(ref);
      if (!existing && row.message_id) {
        const dup = backend.prepare(
          `SELECT account,folder,uid FROM messages WHERE account=? AND message_id=? LIMIT 1`).get(ref.account, row.message_id);
        if (dup) return { inserted: false, updated: false, duplicate: true, duplicateRef: dup };
      }

      if (existing) {
        // 局部更新:只覆盖调用方**显式提供**的字段。
        // (信封抓取失败重试、或只带 subject 的轻量写入,都不该把 date_ts 等抹成 NULL)
        const sets = [];
        const args = [];
        const put = (col, val, provided) => { if (provided) { sets.push(`${col}=?`); args.push(val); } };
        put("message_id", row.message_id, msg.messageId !== undefined);
        put("subject", row.subject, msg.subject !== undefined);
        put("from_addr", row.from_addr, msg.from !== undefined);
        put("to_addr", row.to_addr, msg.to !== undefined);
        put("date_ts", row.date_ts, msg.dateTs !== undefined);
        put("size", row.size, msg.size !== undefined);
        put("has_attachment", row.has_attachment, msg.hasAttachment !== undefined);
        put("seen", row.seen, msg.seen !== undefined);
        put("flags", row.flags, msg.flags !== undefined);
        put("snippet", row.snippet, msg.snippet !== undefined);
        put("importance", row.importance, msg.importance !== undefined);
        // v7:抽到的验证码。`otp: null` 是合法值(重抓时发现抽不出 → 清掉旧的误抽)
        put("otp", row.otp, msg.otp !== undefined);
        put("otp_ttl", row.otp_ttl, msg.otpTtl !== undefined);
        if (!sets.length) return { inserted: false, updated: false };
        sets.push("updated_at=?");
        args.push(ts, ref.account, ref.folder, ref.uid);
        backend.prepare(
          `UPDATE messages SET ${sets.join(",")} WHERE account=? AND folder=? AND uid=?`).run(...args);
        return { inserted: false, updated: true };
      }

      backend.prepare(
        `INSERT INTO messages(account,folder,uid,message_id,subject,from_addr,to_addr,date_ts,size,
           has_attachment,seen,flags,snippet,importance,otp,otp_ttl,first_seen_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        ref.account, ref.folder, ref.uid, row.message_id, row.subject, row.from_addr, row.to_addr,
        row.date_ts, row.size, row.has_attachment, row.seen, row.flags, row.snippet, row.importance,
        row.otp, row.otp_ttl, ts, ts);
      return { inserted: true, updated: false };
    },

    getMessage(ref) {
      const r = refOf(ref);
      return backend.prepare(
        `SELECT * FROM messages WHERE account=? AND folder=? AND uid=?`).get(r.account, r.folder, r.uid) ?? null;
    },

    findByMessageId(account, messageId) {
      if (!messageId) return null;
      return backend.prepare(
        `SELECT * FROM messages WHERE account=? AND message_id=? LIMIT 1`).get(String(account), String(messageId)) ?? null;
    },

    listMessages({ account, folder, limit = 20, unreadOnly = false, sinceTs = null, untilTs = null } = {}) {
      const where = ["gone=0"]; // v6:服务器已移走/删除的邮件不再出现在明细里(数据仍在库)
      const args = [];
      if (account) { where.push("account=?"); args.push(String(account)); }
      if (folder) { where.push("folder=?"); args.push(String(folder)); }
      if (unreadOnly) where.push("seen=0");
      if (Number.isFinite(sinceTs)) { where.push("COALESCE(date_ts,first_seen_at)>=?"); args.push(sinceTs); }
      if (Number.isFinite(untilTs)) { where.push("COALESCE(date_ts,first_seen_at)<?"); args.push(untilTs); }
      const sql = `SELECT * FROM messages WHERE ${where.join(" AND ")}
                   ORDER BY COALESCE(date_ts,first_seen_at) DESC LIMIT ?`;
      return backend.prepare(sql).all(...args, Math.max(1, Number(limit) || 20));
    },

    countFolder(account, folder) {
      const r = backend.prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END) AS unread
         FROM messages WHERE account=? AND folder=? AND gone=0`).get(String(account), String(folder));
      return { total: Number(r?.total ?? 0), unread: Number(r?.unread ?? 0) };
    },

    stats() {
      return backend.prepare(
        `SELECT account, folder, COUNT(*) AS total,
                SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END) AS unread,
                MAX(COALESCE(date_ts,first_seen_at)) AS newest_ts,
                MIN(COALESCE(date_ts,first_seen_at)) AS oldest_ts,
                SUM(eml_bytes) AS raw_bytes
         FROM messages WHERE gone=0
         GROUP BY account, folder ORDER BY account, folder`).all().map((r) => ({
        account: r.account, folder: r.folder, total: Number(r.total ?? 0), unread: Number(r.unread ?? 0),
        newestTs: r.newest_ts ?? null, oldestTs: r.oldest_ts ?? null, rawBytes: Number(r.raw_bytes ?? 0),
      }));
    },

    // --------------------------------------------- 服务器→本地 状态回同步(v6)
    /** 本地已知 uid 清单(新→旧,封顶 limit)。回同步据此向服务器要 FLAGS。 */
    listLocalUids(account, folder, limit = 500) {
      return backend.prepare(
        `SELECT uid, seen FROM messages WHERE account=? AND folder=? AND gone=0
         ORDER BY uid DESC LIMIT ?`).all(String(account), String(folder), Math.max(1, Number(limit) || 500))
        .map((r) => ({ uid: Number(r.uid), seen: !!Number(r.seen) }));
    },

    /** 把服务器的 seen 状态落到本地行。返回 {changed, becameSeen}:
     *  changed = 实际翻转的行数;becameSeen = 其中「未读→已读」的 uid 列表
     *  (调用方拿它自动确认对应的通知留痕)。 */
    syncSeenFlags(account, folder, entries) {
      const list = (Array.isArray(entries) ? entries : [])
        .map((e) => ({ uid: Number(e?.uid), seen: !!e?.seen }))
        .filter((e) => Number.isFinite(e.uid));
      let changed = 0;
      const becameSeen = [];
      backend.transaction(() => {
        const get = backend.prepare(`SELECT seen FROM messages WHERE account=? AND folder=? AND uid=?`);
        const upd = backend.prepare(`UPDATE messages SET seen=?,updated_at=? WHERE account=? AND folder=? AND uid=?`);
        const ts = nowMs();
        for (const e of list) {
          const cur = get.get(String(account), String(folder), e.uid);
          if (!cur) continue;
          const wasSeen = !!Number(cur.seen);
          if (wasSeen === e.seen) continue;
          upd.run(e.seen ? 1 : 0, ts, String(account), String(folder), e.uid);
          changed++;
          if (e.seen) becameSeen.push(e.uid);
        }
      });
      return { changed, becameSeen };
    },

    /** 服务器已无(移走/删除)的 uid → gone=1。明细/计数/统计从此过滤;数据保留。 */
    markGoneUids(account, folder, uids) {
      const list = (Array.isArray(uids) ? uids : []).map(Number).filter(Number.isFinite);
      if (!list.length) return 0;
      const info = backend.prepare(
        `UPDATE messages SET gone=1,updated_at=? WHERE account=? AND folder=? AND gone=0
         AND uid IN (${list.map(() => "?").join(",")})`)
        .run(nowMs(), String(account), String(folder), ...list);
      return Number(info.changes ?? 0);
    },

    /** 「其他端已读」的邮件 → 自动确认对应的通知留痕(与手点「已看」同语义:
     *  一条 notice 的任一封 item uid 变已读,整条就算处理过了)。返回 {acked, ids}。 */
    autoAckNoticesForUids(account, folder, uids, nowMs0 = nowMs()) {
      const set = new Set((Array.isArray(uids) ? uids : []).map(Number).filter(Number.isFinite));
      if (!set.size) return { acked: 0, ids: [] };
      const rows = backend.prepare(
        `SELECT id, items FROM notices WHERE account=? AND folder=? AND seen_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 50`).all(String(account), String(folder));
      const ids = [];
      for (const r of rows) {
        let items = [];
        try { const v = JSON.parse(r.items ?? "[]"); items = Array.isArray(v) ? v : []; } catch { items = []; }
        if (items.some((m) => set.has(Number(m?.uid)))) ids.push(Number(r.id));
      }
      if (!ids.length) return { acked: 0, ids: [] };
      const info = backend.prepare(
        `UPDATE notices SET seen_at=? WHERE id IN (${ids.map(() => "?").join(",")}) AND seen_at IS NULL`)
        .run(nowMs0, ...ids);
      return { acked: Number(info.changes ?? 0), ids };
    },

    /**
     * 2026-11-26(用户反馈「在其他客户端读过的邮件,留痕一直不消」):
     * 按**本地当前状态**清未看留痕 —— 一条 notice 的所有邮件都已 seen=1 或 gone=1 就算处理过。
     *
     * 与 `autoAckNoticesForUids` 的分工:那个只吃「这一轮拍到未读→已读翻转」的 uid,
     * 一旦通知是在翻转之后才创建(同一轮 reconcile 在 notify 之前),就永远没人来 ack。
     * 这个方法每轮都能跑,幂等,才是"可靠"的那一半。
     * @returns {{acked:number, ids:number[]}}
     */
    ackNoticesForSeen(account, folder, nowMs0 = nowMs()) {
      const rows = backend.prepare(
        `SELECT id, items FROM notices WHERE account=? AND folder=? AND seen_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 100`).all(String(account), String(folder));
      if (!rows.length) return { acked: 0, ids: [] };
      const ids = [];
      for (const r of rows) {
        let items = [];
        try { const v = JSON.parse(r.items ?? "[]"); items = Array.isArray(v) ? v : []; } catch { items = []; }
        const uids = [...new Set(items.map((m) => Number(m?.uid)).filter(Number.isFinite))];
        if (!uids.length) continue;                       // 没有坐标可判(老数据)→ 留给用户手点
        const ph = uids.map(() => "?").join(",");
        const hit = backend.prepare(
          `SELECT uid, seen, gone FROM messages WHERE account=? AND folder=? AND uid IN (${ph})`)
          .all(String(account), String(folder), ...uids);
        if (!hit.length) {
          // 本地根本没有这批行:多半是保留策略清掉了老信(或别的端已删)。
          // 只要同步水位已经越过其中最大的 uid,就再也不会有人来翻它们的 seen ⇒ 确认掉;
          // 否则这条留痕会永远亮着(2026-11-27 真机:uid 4637 已被清理,徽标一直清不掉)。
          const st = store.getSyncState(String(account), String(folder));
          if (Number(st?.last_uid ?? 0) >= Math.max(...uids)) ids.push(Number(r.id));
          continue;
        }
        const pending = hit.some((m) => !Number(m.seen) && !Number(m.gone));
        if (!pending) ids.push(Number(r.id));
      }
      if (!ids.length) return { acked: 0, ids: [] };
      const info = backend.prepare(
        `UPDATE notices SET seen_at=? WHERE id IN (${ids.map(() => "?").join(",")}) AND seen_at IS NULL`)
        .run(nowMs0, ...ids);
      return { acked: Number(info.changes ?? 0), ids };
    },

    // ------------------------------------------------------------- 原始信
    /** 落盘原始 .eml(full 模式)。原子写;失败抛错由调用方决定是否降级。 */
    writeRaw(ref, bytes) {
      if (!raw) return { skipped: true, reason: "mode!=full" };
      const r = refOf(ref);
      const p = emlPathOf(r);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = p + ".tmp";
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, p);
      const size = bytes.length;
      backend.prepare(
        `UPDATE messages SET eml_path=?,eml_bytes=?,updated_at=? WHERE account=? AND folder=? AND uid=?`)
        .run(p, size, nowMs(), r.account, r.folder, r.uid);
      return { path: p, bytes: size };
    },

    readRaw(ref) {
      const row = store.getMessage(ref);
      if (!row?.eml_path) return null;
      try { return fs.readFileSync(row.eml_path); } catch { return null; }
    },

    /** 保留策略:只修剪原始文件,**保留元数据与索引行**。
     *  @param retentionDays 早于「今天 - N 天」的原文被删(0 = 不按时间删)
     *  @param maxBytes 原文总量上限,超出时从最旧的删起(0 = 不按容量删) */
    pruneRaw({ retentionDays = 0, maxBytes = 0, now = nowMs() } = {}) {
      let removed = 0, freedBytes = 0;
      const dropFile = (row) => {
        try { if (row.eml_path) fs.rmSync(row.eml_path, { force: true }); } catch { /* 文件已不在 */ }
        freedBytes += Number(row.eml_bytes ?? 0);
        removed++;
        backend.prepare(
          `UPDATE messages SET eml_path=NULL,eml_bytes=0,updated_at=? WHERE account=? AND folder=? AND uid=?`)
          .run(now, row.account, row.folder, row.uid);
      };

      if (retentionDays > 0) {
        const cutoff = now - retentionDays * 86400_000;
        const rows = backend.prepare(
          `SELECT account,folder,uid,eml_path,eml_bytes FROM messages
           WHERE eml_path IS NOT NULL AND COALESCE(date_ts,first_seen_at) < ?`).all(cutoff);
        for (const row of rows) dropFile(row);
      }

      if (maxBytes > 0) {
        let total = Number(backend.prepare(`SELECT SUM(eml_bytes) AS b FROM messages`).get()?.b ?? 0);
        while (total > maxBytes) {
          const oldest = backend.prepare(
            `SELECT account,folder,uid,eml_path,eml_bytes FROM messages
             WHERE eml_path IS NOT NULL ORDER BY COALESCE(date_ts,first_seen_at) ASC LIMIT 1`).get();
          if (!oldest) break;
          const before = total;
          dropFile(oldest);
          total = Number(backend.prepare(`SELECT SUM(eml_bytes) AS b FROM messages`).get()?.b ?? 0);
          if (total >= before) break; // 记录异常时避免死循环
        }
      }
      // 账本跟原文一起按同一条保留策略清理(B3);不传 retentionDays 时不动它。
      const ledgerPruned = retentionDays > 0 ? this.pruneNoticeLedger({ retentionDays, now }) : 0;
      return { removed, freedBytes, ledgerPruned };
    },

    /** B7:清掉「服务器上早已没有」的邮件行 —— 连同标签与倒排词条。
     *  以前这里是纯粹的只增不减:别的客户端把信移到别处/删掉,本地只标 `gone=1`,
     *  行和词条永远留着(库只涨不缩,倒排搜出来一堆打不开的 uid)。
     *  @param olderThanDays 超过这个天数才清(0/负数 = 不清)
     *  @param limit 单次最多清多少条,避免一轮卡太久
     *  @returns {{purged:number,indexEntries:number,tagRows:number}} */
    purgeGone({ olderThanDays = 180, now = nowMs(), limit = 2000 } = {}) {
      if (!(Number(olderThanDays) > 0)) return { purged: 0, indexEntries: 0, tagRows: 0, skipped: true };
      const cutoff = now - Number(olderThanDays) * 86400_000;
      const rows = backend.prepare(
        `SELECT account,folder,uid FROM messages
         WHERE gone=1 AND COALESCE(date_ts,first_seen_at,updated_at) < ?
         ORDER BY COALESCE(date_ts,first_seen_at,updated_at) ASC LIMIT ?`)
        .all(cutoff, Math.max(1, Number(limit) || 2000));
      if (!rows.length) return { purged: 0, indexEntries: 0, tagRows: 0 };
      const delTokens = backend.prepare(`DELETE FROM tokens WHERE account=? AND folder=? AND uid=?`);
      const delTags = backend.prepare(`DELETE FROM message_tags WHERE account=? AND folder=? AND uid=?`);
      const delMsg = backend.prepare(`DELETE FROM messages WHERE account=? AND folder=? AND uid=?`);
      let indexEntries = 0, tagRows = 0, purged = 0;
      backend.transaction(() => {
        for (const r of rows) {
          indexEntries += Number(delTokens.run(r.account, r.folder, r.uid).changes ?? 0);
          tagRows += Number(delTags.run(r.account, r.folder, r.uid).changes ?? 0);
          purged += Number(delMsg.run(r.account, r.folder, r.uid).changes ?? 0);
        }
      });
      return { purged, indexEntries, tagRows };
    },

    /** B7:清掉陈年通知(浮层只展示最近的,老记录纯粹占地方)。 */
    pruneNotices({ olderThanDays = 180, now = nowMs() } = {}) {
      if (!(Number(olderThanDays) > 0)) return 0;
      const cutoff = now - Number(olderThanDays) * 86400_000;
      return Number(backend.prepare(`DELETE FROM notices WHERE created_at < ?`).run(cutoff).changes ?? 0);
    },

    /** B7:把删掉的空间真正还给磁盘。**不能在事务里跑**,所以单独一个方法、调用方自己判断时机。 */
    vacuum() {
      try {
        backend.prepare("VACUUM").run();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
    },

    // -------------------------------------------------------------- 标签
    ensureTag(name, source = "manual") {
      requireMetadata("标签");
      const n = String(name).trim();
      if (!n) throw new Error("ensureTag: 标签名不能为空");
      backend.prepare(
        `INSERT INTO tags(name,source,created_at) VALUES(?,?,?) ON CONFLICT(name) DO NOTHING`).run(n, source, nowMs());
      return backend.prepare(`SELECT id FROM tags WHERE name=?`).get(n).id;
    },

    listTags() {
      return backend.prepare(
        `SELECT t.id,t.name,t.source,COUNT(mt.tag_id) AS count
         FROM tags t LEFT JOIN message_tags mt ON mt.tag_id=t.id
         GROUP BY t.id ORDER BY t.name`).all().map((r) => ({
        id: r.id, name: r.name, source: r.source, count: Number(r.count ?? 0),
      }));
    },

    /** 用给定集合**替换**该邮件的标签。返回最终标签名数组。 */
    setTags(ref, names, source = "manual") {
      requireMetadata("标签");
      const r = refOf(ref);
      const ids = [...new Set((names ?? []).map((n) => String(n).trim()).filter(Boolean))]
        .map((n) => store.ensureTag(n, source));
      backend.transaction(() => {
        backend.prepare(`DELETE FROM message_tags WHERE account=? AND folder=? AND uid=?`)
          .run(r.account, r.folder, r.uid);
        for (const id of ids) {
          backend.prepare(`INSERT INTO message_tags(account,folder,uid,tag_id) VALUES(?,?,?,?)
            ON CONFLICT DO NOTHING`).run(r.account, r.folder, r.uid, id);
        }
      });
      return store.tagsOf(r);
    },

    tagsOf(ref) {
      const r = refOf(ref);
      return backend.prepare(
        `SELECT t.name FROM message_tags mt JOIN tags t ON t.id=mt.tag_id
         WHERE mt.account=? AND mt.folder=? AND mt.uid=? ORDER BY t.name`)
        .all(r.account, r.folder, r.uid).map((x) => x.name);
    },

    messagesByTag(tag, { limit = 50 } = {}) {
      return backend.prepare(
        `SELECT m.* FROM messages m
         JOIN message_tags mt ON mt.account=m.account AND mt.folder=m.folder AND mt.uid=m.uid
         JOIN tags t ON t.id=mt.tag_id WHERE t.name=?
         ORDER BY COALESCE(m.date_ts,m.first_seen_at) DESC LIMIT ?`).all(String(tag), Math.max(1, Number(limit) || 50));
    },

    // -------------------------------------------------------------- facts
    /** 写入事实。值/证据未变则不动(不产生空版本);变了则 version+1 并留历史。
     *  @returns { version, changed } */
    putFact({ key, value, evidence = null, source = null } = {}) {
      const k = String(key ?? "").trim();
      if (!k) throw new Error("putFact: key 不能为空");
      const evJson = evidence == null ? null : JSON.stringify(evidence);
      const cur = store.getFact(k);
      if (cur && cur.value === String(value ?? "") && (cur.evidence_json ?? null) === evJson) {
        return { version: cur.version, changed: false };
      }
      const version = (cur?.version ?? 0) + 1;
      const ts = nowMs();
      backend.transaction(() => {
        backend.prepare(
          `INSERT INTO facts(key,value,evidence_json,source,version,updated_at,verified_at)
           VALUES(?,?,?,?,?,?,NULL)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value,evidence_json=excluded.evidence_json,
             source=excluded.source,version=excluded.version,updated_at=excluded.updated_at,verified_at=NULL`)
          .run(k, String(value ?? ""), evJson, source, version, ts);
        backend.prepare(
          `INSERT INTO facts_history(key,version,value,evidence_json,source,created_at) VALUES(?,?,?,?,?,?)`)
          .run(k, version, String(value ?? ""), evJson, source, ts);
      });
      return { version, changed: true };
    },

    getFact(key) {
      return backend.prepare(`SELECT * FROM facts WHERE key=?`).get(String(key)) ?? null;
    },

    listFacts() {
      return backend.prepare(`SELECT * FROM facts ORDER BY key`).all();
    },

    factHistory(key) {
      return backend.prepare(`SELECT * FROM facts_history WHERE key=? ORDER BY version DESC`).all(String(key));
    },

    /** 证据核验通过后打时间戳(facts.js 调)。 */
    markFactVerified(key, ts = nowMs()) {
      backend.prepare(`UPDATE facts SET verified_at=? WHERE key=?`).run(ts, String(key));
    },

    removeFact(key) {
      const k = String(key);
      backend.transaction(() => {
        backend.prepare(`DELETE FROM facts WHERE key=?`).run(k);
        backend.prepare(`DELETE FROM facts_history WHERE key=?`).run(k);
      });
    },

    // ---------------------------------------------------------- 同步状态
    /** 读取水位。**先精确匹配,退而大小写不敏感** —— Outlook 邮箱名不分大小写,
     *  配置里写 INBOX 还是 Inbox 都指同一个文件夹,读不到就会误判"首跑"把水位推顶。 */
    getSyncState(account, folder) {
      const a = String(account), f = String(folder);
      return backend.prepare(
        `SELECT * FROM sync_state WHERE account=? AND folder=?`).get(a, f)
        ?? backend.prepare(
          `SELECT * FROM sync_state WHERE account=? AND lower(folder)=lower(?)`).get(a, f)
        ?? null;
    },

    setSyncState(account, folder, patch = {}) {
      const a = String(account);
      let f = String(folder);
      // 大小写身份统一(2026-10-31):已有水位行用哪种书写形式,写入就落到哪种 ——
      // 防止配置大小写一变就分裂出第二套水位(双轮询/重复通知/计数分裂)。
      const variant = backend.prepare(
        `SELECT folder FROM sync_state WHERE account=? AND lower(folder)=lower(?)`).get(a, f);
      if (variant?.folder) f = variant.folder;
      const cur = store.getSyncState(a, f) ?? {
        uidvalidity: 0, last_uid: 0, health: "unknown", last_ok_at: null, last_error: null,
      };
      const next = {
        uidvalidity: Number.isFinite(patch.uidvalidity) ? patch.uidvalidity : cur.uidvalidity,
        last_uid: Number.isFinite(patch.lastUid) ? patch.lastUid : cur.last_uid,
        health: patch.health ?? cur.health,
        last_ok_at: Number.isFinite(patch.lastOkAt) ? patch.lastOkAt : cur.last_ok_at,
        last_error: patch.lastError !== undefined ? patch.lastError : cur.last_error,
      };
      backend.prepare(
        `INSERT INTO sync_state(account,folder,uidvalidity,last_uid,health,last_ok_at,last_error)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(account,folder) DO UPDATE SET uidvalidity=excluded.uidvalidity,last_uid=excluded.last_uid,
           health=excluded.health,last_ok_at=excluded.last_ok_at,last_error=excluded.last_error`)
        .run(a, f, next.uidvalidity, next.last_uid, next.health, next.last_ok_at, next.last_error);
      return store.getSyncState(a, f);
    },

    listSyncState() {
      return backend.prepare(`SELECT * FROM sync_state ORDER BY account, folder`).all();
    },

    /** 运行期合并大小写变体(与 v5 迁移同一组语句,幂等)。暴露成 API 是为了可测:
     *  全新库跑不出"升级途中已有分裂数据"的场景,测试先造分裂再调它验证收敛。 */
    normalizeFolderVariants() {
      backend.transaction(() => {
        for (const stmt of FOLDER_VARIANT_MERGE_STATEMENTS) backend.exec(stmt);
      });
    },

    /** 测试钩子(带下划线,业务代码禁用):直接执行 SQL。只有测试需要造
     *  "历史遗留的分裂行" —— 正常写入路径(setSyncState 的变体落位)已经造不出分裂。 */
    _exec(sql) { backend.exec(String(sql)); },

    /** 重置水位回填历史(2026-10-31):水位置 0 但**保留 uidvalidity** —— 否则下一轮
     *  会被当首跑基线、直接把水位推到当前 max,一条历史都抓不到。同时在 meta 记
     *  「回填截止标记」= 重置时刻的水位:≤ mark 的邮件视为历史,只入库**不通知**
     *  (否则回填 230 封会瞬间灌爆 Telegram/留痕)。folder 缺省 = 该账户全部已跟踪
     *  文件夹。返回重置明细 [{account,folder,mark}]。 */
    resetSyncState({ account, folder } = {}) {
      const a = String(account ?? "").trim();
      if (!a) throw new Error("resetSyncState: 需要 account");
      const want = folder == null ? null : String(folder).toLowerCase();
      const rows = backend.prepare(`SELECT * FROM sync_state WHERE account=?`).all(a)
        .filter((r) => want == null || r.folder.toLowerCase() === want);
      const reset = [];
      for (const r of rows) {
        const mark = Math.max(0, Number(r.last_uid ?? 0));
        store.setSyncState(a, r.folder, { lastUid: 0 });
        store.setMeta(`backfill:${a}:${r.folder.toLowerCase()}`, String(mark));
        reset.push({ account: a, folder: r.folder, mark });
      }
      return { reset };
    },
    /** 回填截止标记(uid ≤ mark = 历史邮件);没在回填期 → null。 */
    backfillMark(account, folder) {
      const v = store.getMeta(`backfill:${String(account)}:${String(folder).toLowerCase()}`);
      if (v == null) return null; // ⚠️ Number(null)=0,会把"没在回填"误判成 mark=0(0 会吞掉 uid=0 的边界,更要紧的是语义错)
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    },
    clearBackfillMark(account, folder) {
      store.setMeta(`backfill:${String(account)}:${String(folder).toLowerCase()}`, null);
    },

    // ------------------------------------------------ 元数据 / 日报缓冲 / 通知留痕
    getMeta(key) {
      return backend.prepare(`SELECT value FROM meta WHERE key=?`).get(String(key))?.value ?? null;
    },
    setMeta(key, value) {
      backend.prepare(`INSERT INTO meta(key,value) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .run(String(key), value == null ? null : String(value));
      return store.getMeta(key);
    },

    /** 低优先邮件入「日报缓冲」;同 (account,folder,uid) 幂等。 */
    queueDigest(items = []) {
      const ts = nowMs();
      backend.transaction(() => {
        for (const it of items) {
          const r = refOf(it.item?.row ?? it.row ?? it);
          if (!Number.isFinite(r.uid)) continue;
          backend.prepare(`INSERT INTO digest_queue(account,folder,uid,score,queued_at) VALUES(?,?,?,?,?)
            ON CONFLICT(account,folder,uid) DO UPDATE SET score=excluded.score`)
            .run(r.account, r.folder, r.uid, Number(it.score ?? 0), ts);
        }
      });
      return { total: store.digestQueueSize() };
    },
    digestQueueSize() {
      return Number(backend.prepare(`SELECT COUNT(*) AS n FROM digest_queue`).get()?.n ?? 0);
    },
    /** 缓冲项 + 邮件元数据(供组装日报文本)。 */
    listDigestQueue({ limit = 500 } = {}) {
      return backend.prepare(
        `SELECT q.account,q.folder,q.uid,q.score,q.queued_at,
                m.subject,m.from_addr,m.snippet,m.date_ts,m.has_attachment
         FROM digest_queue q
         LEFT JOIN messages m ON m.account=q.account AND m.folder=q.folder AND m.uid=q.uid
         ORDER BY q.queued_at ASC, q.uid ASC LIMIT ?`).all(Math.max(1, Number(limit) || 500));
    },
    clearDigestQueue() {
      const n = store.digestQueueSize();
      backend.prepare(`DELETE FROM digest_queue`).run();
      return n;
    },

    /** 通知留痕:即便 IM 通道不可用,输入框浮动栏也能从这里显示"有什么新邮件"。
     *  ⚠️ 2026-10-16:account/folder 必须能绑定成 SQLite 参数 —— 曾有人把**账号对象**传进来,
     *  `node:sqlite` 直接抛 "Provided value cannot be bound to SQLite parameter 3",留痕静默失败。
     *  这里做一次防御性归一化(对象带 email 就取 email),让"留痕"这条路不会再被一个字段整体打断。 */
    addNotice({ kind = "info", account = null, folder = null, title = null, body = null, items = null } = {}) {
      // items(2026-10-30):逐封邮件的结构化数据 [{uid,subject,from}] —— 面板渲染"可选中/可追问"的行用。
      // 非空数组才存(JSON);坏了就存 null,别让一条脏留痕打断通知链路。
      let itemsJson = null;
      if (Array.isArray(items) && items.length) {
        try { itemsJson = JSON.stringify(items.slice(0, 20)); } catch { itemsJson = null; }
      }
      const info = backend.prepare(
        `INSERT INTO notices(created_at,kind,account,folder,title,body,items) VALUES(?,?,?,?,?,?,?)`)
        .run(nowMs(), String(kind), labelOf(account), labelOf(folder), title, body, itemsJson);
      return Number(info.lastInsertRowid ?? 0);
    },
    // ------------------------------------------- B3 通知幂等账本(2026-11-29)
    /** 这批 uid 里**已经推送过**的那些(供通知器去重)。返回 uid 数组。 */
    notifiedUids(account, folder, uids = []) {
      const list = (Array.isArray(uids) ? uids : []).map(Number).filter(Number.isFinite);
      if (!list.length) return [];
      const out = [];
      for (let i = 0; i < list.length; i += 500) {
        const chunk = list.slice(i, i + 500);
        const rows = backend.prepare(
          `SELECT uid FROM notice_ledger WHERE account=? AND folder=? AND uid IN (${chunk.map(() => "?").join(",")})`)
          .all(labelOf(account), labelOf(folder), ...chunk);
        for (const r of rows) out.push(Number(r.uid));
      }
      return out;
    },

    /** 记账:这些 uid 已经**成功推给用户**了(重复调用幂等)。
     *  只有真正送达/留痕成功才记账 —— 失败不记,下一轮仍会重试。 */
    markNotified(account, folder, uids = [], { noticeId = null, at = nowMs() } = {}) {
      const list = (Array.isArray(uids) ? uids : []).map(Number).filter(Number.isFinite);
      if (!list.length) return 0;
      const stmt = backend.prepare(
        `INSERT INTO notice_ledger(account,folder,uid,notice_id,delivered_at) VALUES(?,?,?,?,?)
         ON CONFLICT(account,folder,uid) DO UPDATE SET
           delivered_at=excluded.delivered_at,
           notice_id=COALESCE(excluded.notice_id, notice_ledger.notice_id)`);
      let n = 0;
      backend.transaction(() => {
        for (const uid of list) {
          stmt.run(labelOf(account), labelOf(folder), uid, noticeId == null ? null : Number(noticeId), at);
          n += 1;
        }
      });
      return n;
    },

    countNotified() {
      return Number(backend.prepare(`SELECT COUNT(*) AS n FROM notice_ledger`).get()?.n ?? 0);
    },

    /** 账本跟随保留策略清理(否则只增不减,长跑几年后会拖慢去重查询)。 */
    pruneNoticeLedger({ retentionDays = 0, now = nowMs() } = {}) {
      if (!(retentionDays > 0)) return 0;
      const cutoff = now - retentionDays * 86400_000;
      const info = backend.prepare(`DELETE FROM notice_ledger WHERE delivered_at < ?`).run(cutoff);
      return Number(info.changes ?? 0);
    },

    /** 计数(浮动栏/统计用,不必把行拉回内存)。 */
    countMessages({ unreadOnly = false, sinceTs = null } = {}) {
      const where = [];
      const args = [];
      if (unreadOnly) where.push("seen=0");
      if (Number.isFinite(sinceTs)) { where.push("COALESCE(date_ts,first_seen_at)>=?"); args.push(sinceTs); }
      const r = backend.prepare(
        `SELECT COUNT(*) AS n FROM messages ${where.length ? "WHERE " + where.join(" AND ") : ""}`).get(...args);
      return Number(r?.n ?? 0);
    },
    countNotices({ unseenOnly = false } = {}) {
      const r = backend.prepare(
        `SELECT COUNT(*) AS n FROM notices ${unseenOnly ? "WHERE seen_at IS NULL" : ""}`).get();
      return Number(r?.n ?? 0);
    },
    countTags() {
      return Number(backend.prepare(`SELECT COUNT(*) AS n FROM tags`).get()?.n ?? 0);
    },
    countFacts() {
      return Number(backend.prepare(`SELECT COUNT(*) AS n FROM facts`).get()?.n ?? 0);
    },

    // ------------------------------------------------- M7 摘要缓存与 LLM 审计
    /** 存一封的 LLM 摘要(既是展示内容,也是"别再送一次"的凭据)。 */
    setLlmSummary(ref, text) {
      const r = refOf(ref);
      const info = backend.prepare(
        `UPDATE messages SET llm_summary=? WHERE account=? AND folder=? AND uid=?`)
        .run(text == null ? null : String(text).slice(0, 1000), r.account, r.folder, r.uid);
      return Number(info.changes ?? 0);
    },
    countSummaries() {
      return Number(backend.prepare(`SELECT COUNT(*) AS n FROM messages WHERE llm_summary IS NOT NULL AND llm_summary<>''`).get()?.n ?? 0);
    },
    /** 写一条外送审计。**失败也要记**(ok=0 + error),否则"没送出去"和"没送过"分不清。 */
    addLlmAudit({ account = null, folder = null, uid = null, kind = "summary", provider = null, model = null,
      chars = 0, fields = null, redactions = 0, ok = 0, error = null, ms = null, at = nowMs() } = {}) {
      const info = backend.prepare(
        `INSERT INTO llm_audit(at,account,folder,uid,kind,model,provider,chars,fields,redactions,ok,error,ms)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(at, account, folder, uid == null ? null : Number(uid), String(kind), model, provider,
          Number(chars) || 0, fields == null ? null : String(fields), Number(redactions) || 0,
          ok ? 1 : 0, error == null ? null : String(error).slice(0, 300), ms == null ? null : Number(ms));
      return Number(info.lastInsertRowid ?? 0);
    },
    listLlmAudit({ limit = 20, onlyFailed = false } = {}) {
      return backend.prepare(
        `SELECT * FROM llm_audit ${onlyFailed ? "WHERE ok=0" : ""} ORDER BY at DESC, id DESC LIMIT ?`)
        .all(Math.max(1, Number(limit) || 20));
    },
    llmAuditStats() {
      const r = backend.prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) AS ok,
                SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END) AS failed,
                SUM(chars) AS chars, MAX(at) AS last_at, SUM(redactions) AS redactions
         FROM llm_audit`).get();
      return {
        total: Number(r?.total ?? 0), ok: Number(r?.ok ?? 0), failed: Number(r?.failed ?? 0),
        chars: Number(r?.chars ?? 0), lastAt: r?.last_at ?? null, redactions: Number(r?.redactions ?? 0),
      };
    },
    clearLlmAudit() {
      return Number(backend.prepare(`DELETE FROM llm_audit`).run().changes ?? 0);
    },

    // ---------------------------------------------------------------- M5 倒排索引
    /** 写入一封邮件的倒排词条。**按封幂等**:先清同一封的旧词条,再插新的。
     *  `tokens` 表在 v1 迁移里就预建了(v2 迁移前不用再迁一次)。 */
    indexMessage(ref, entries = []) {
      if (!metadata) return { indexed: 0, skipped: true, reason: "mode=online" };
      const r = refOf(ref);
      if (!Number.isFinite(r.uid)) throw new Error("indexMessage: uid 非法");
      return backend.transaction(() => {
        backend.prepare(`DELETE FROM tokens WHERE account=? AND folder=? AND uid=?`)
          .run(r.account, r.folder, r.uid);
        const ins = backend.prepare(
          `INSERT OR REPLACE INTO tokens(token,account,folder,uid,field,weight) VALUES(?,?,?,?,?,?)`);
        let n = 0;
        for (const e of entries) {
          const token = String(e?.token ?? "").trim().slice(0, 64);
          if (!token) continue;
          ins.run(token, r.account, r.folder, r.uid, String(e.field ?? "body"),
            Math.max(1, Math.round(Number(e.weight) || 1)));
          n++;
        }
        return { indexed: n };
      });
    },

    deleteIndex(ref) {
      const r = refOf(ref);
      const info = backend.prepare(`DELETE FROM tokens WHERE account=? AND folder=? AND uid=?`)
        .run(r.account, r.folder, r.uid);
      return Number(info.changes ?? 0);
    },

    /** 索引规模(检索结果里要如实告诉用户"在多少封里搜的")。 */
    indexStats() {
      const m = backend.prepare(
        `SELECT COUNT(*) AS n FROM (SELECT DISTINCT account,folder,uid FROM tokens)`).get();
      return {
        messages: Number(m?.n ?? 0),
        entries: Number(backend.prepare(`SELECT COUNT(*) AS n FROM tokens`).get()?.n ?? 0),
        tokens: Number(backend.prepare(`SELECT COUNT(DISTINCT token) AS n FROM tokens`).get()?.n ?? 0),
      };
    },

    /** 查倒排:给定词条,拿回它们的全部行(行数 = 词条 × 命中消息 × 字段)。 */
    tokenRows(terms = []) {
      const list = [...new Set((terms ?? []).map((t) => String(t ?? "").trim()).filter(Boolean))].slice(0, 64);
      if (!list.length) return [];
      const sql = `SELECT token,account,folder,uid,field,weight FROM tokens
                   WHERE token IN (${list.map(() => "?").join(",")})`;
      return backend.prepare(sql).all(...list);
    },

    /** 批量取邮件(保持输入顺序;取不到的跳过)。 */
    getMessages(refs = []) {
      const out = [];
      for (const r of refs) {
        const row = store.getMessage(refOf(r));
        if (row) out.push(row);
      }
      return out;
    },

    /** 只回 ref 的元数据筛选(M5 检索用:先用 SQL 把候选缩到"允许集合",再按相关度排序)。
     *  与 listMessages 的区别:**不拉正文列**,可以一次取很多行。 */
    filterRefs({ account = null, folder = null, unreadOnly = false, sinceTs = null, untilTs = null,
      fromLike = null, subjectLike = null } = {}) {
      const where = [];
      const args = [];
      if (account) { where.push("account=?"); args.push(String(account)); }
      if (folder) { where.push("folder=?"); args.push(String(folder)); }
      if (unreadOnly) where.push("seen=0");
      if (Number.isFinite(sinceTs)) { where.push("COALESCE(date_ts,first_seen_at)>=?"); args.push(sinceTs); }
      if (Number.isFinite(untilTs)) { where.push("COALESCE(date_ts,first_seen_at)<?"); args.push(untilTs); }
      const like = (v) => `%${String(v).replace(/[\\%_]/g, (c) => `\\${c}`).toLowerCase()}%`;
      if (fromLike) { where.push("LOWER(COALESCE(from_addr,'')) LIKE ? ESCAPE '\\'"); args.push(like(fromLike)); }
      if (subjectLike) { where.push("LOWER(COALESCE(subject,'')) LIKE ? ESCAPE '\\'"); args.push(like(subjectLike)); }
      return backend.prepare(
        `SELECT account,folder,uid FROM messages ${where.length ? "WHERE " + where.join(" AND ") : ""}
         ORDER BY COALESCE(date_ts,first_seen_at) DESC LIMIT 50000`).all(...args);
    },

    clearIndex() {
      const n = Number(backend.prepare(`SELECT COUNT(*) AS n FROM tokens`).get()?.n ?? 0);
      backend.prepare(`DELETE FROM tokens`).run();
      return n;
    },

    listNotices({ limit = 20, unseenOnly = false } = {}) {
      const where = unseenOnly ? "WHERE seen_at IS NULL" : "";
      const rows = backend.prepare(
        `SELECT * FROM notices ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(Math.max(1, Number(limit) || 20));
      // items 列是 JSON 字符串:读出来就解析;坏数据/旧行(无该列)→ [],别拖垮面板
      return rows.map((r) => {
        if (r.items == null) return { ...r, items: [] };
        try { const v = JSON.parse(r.items); return { ...r, items: Array.isArray(v) ? v : [] }; }
        catch { return { ...r, items: [] }; }
      });
    },
    markNotices({ ids = null, deliveredAt = null, seenAt = null } = {}) {
      const sets = [], args = [];
      if (deliveredAt != null) { sets.push("delivered_at=?"); args.push(deliveredAt); }
      if (seenAt != null) { sets.push("seen_at=?"); args.push(seenAt); }
      if (!sets.length) return 0;
      const list = Array.isArray(ids) ? ids : [];
      const where = list.length ? ` WHERE id IN (${list.map(() => "?").join(",")})` : "";
      const info = backend.prepare(`UPDATE notices SET ${sets.join(",")}${where}`).run(...args, ...list);
      return Number(info.changes ?? 0);
    },
  };

  return store;
}

/** 三档模式 → 存储开关。供 config.js / index.js 复用。 */
export function modeFlags(mode) {
  switch (String(mode ?? "metadata")) {
    case "online": return { metadata: false, raw: false };
    case "full": return { metadata: true, raw: true };
    case "metadata":
    default: return { metadata: true, raw: false };
  }
}

