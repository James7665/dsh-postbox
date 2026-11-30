// lib/sync.js — 常驻 watcher:水位 + 增量抓取 + 健康/退避 + 单实例锁 + 状态快照。
//
// 职责边界:只负责「把新邮件搬进 store 并推进水位」。通知由 onNewMessages 回调接
// (M3 接 notify.js),抓取深度由 store.flags(三档 archive.mode)决定。
//
// 水位语义(与 Python agent 的 alert/sync 一致):
//   * 首轮只建水位,不抓取、不通知(D10:默认不回补;archive.backfill=true 才从最旧开始)
//   * UIDVALIDITY 变更 → 水位作废、重建基线(避免把整个邮箱当新邮件刷屏)
//   * 单封失败不阻断整轮:水位照推,失败计数进 health(last_error),避免永久卡住
//
// 单实例:watcher.lock(默认在 store.dir 下)。desktop/web 两个 profile 若共用同一个
// dataDir(绝对路径),这个锁就能阻止「双份提醒 + 双份归档」。

import fs from "node:fs";
import path from "node:path";
import { ImapClient } from "./imap.js";
import { parseMime } from "./mime.js";
import { modeFlags } from "./store.js";
import { cleanText, extractCode } from "./digest.js";
import { indexFields, textAttachments } from "./ft.js";
import { classifyError } from "./errors.js";

const SILENT = () => {};
/** snippet 只用于列表/通知预览。2026-11-26 由 200 提到 400:验证码常出现在问候语之后,
 *  200 字经常「刚好切在验证码前面」,摘要里只剩客套话。 */
const SNIPPET_CHARS = 400;

/** 锁被别的实例持着时,tick 的警告日志最小间隔(tick 本身 60 秒一轮)。
 *  不降频的话,「另一个 DSH 窗口开着」会一天刷 1440 条一模一样的 warn。 */
const LOCK_LOG_INTERVAL_MS = 10 * 60_000;

// ---------------------------------------------------------------- M5 索引重建
/** 从已归档的邮件重建倒排索引(**纯本地**,不发网络请求)。
 *  升级到 M5 之后,老归档里一封词条都没有;`full` 模式顺手把 .eml 重解析一遍,
 *  正文索引才补得回来。幂等:indexMessage 按封重写。
 *  独立成函数是为了「watcher 没跑」时也能用(write.enabled=false / watcher.enabled=false)。 */
export function reindexArchive(store, { limit = 20000, log = SILENT } = {}) {
  const withBody = !!(store?.flags?.raw);
  const rows = store.listMessages({ limit });
  let indexed = 0, failed = 0;
  for (const row of rows) {
    try {
      let body = null, attachments = [];
      if (withBody) {
        const raw = store.readRaw(row);
        if (raw) {
          const parsed = parseMime(raw);
          body = parsed.bodyText;
          attachments = textAttachments(parsed.attachments);
        }
      }
      store.indexMessage(row, indexFields(
        { subject: row.subject, from: row.from_addr, to: row.to_addr, snippet: row.snippet, body, attachments },
        { withBody },
      ));
      indexed++;
    } catch (e) {
      failed++;
      log("warn", `重建索引失败 ${row.account}/${row.folder}/${row.uid}:${e?.message ?? e}`);
    }
  }
  const mode = withBody ? "full" : (store?.flags?.metadata ? "metadata" : "online");
  log("info", `倒排索引重建:扫描 ${rows.length} 封,索引 ${indexed} 封,失败 ${failed}(模式 ${mode})`);
  return { scanned: rows.length, indexed, failed, mode, skipped: rows.length === 0 };
}

// ---------------------------------------------------------------- 单实例锁
function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; } // 存在但无权限 → 视为活着
}

/** 拿锁。已有**活的且新鲜**的锁则失败;过期锁可接管。 */
export function acquireLock(lockPath, { pid = process.pid, now = Date.now(), staleMs = 5 * 60_000 } = {}) {
  let cur = null;
  try { cur = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { /* 无锁或坏锁 */ }
  if (cur && Number(cur.pid) !== pid) {
    const fresh = Number.isFinite(Number(cur.updatedAt)) && now - Number(cur.updatedAt) < staleMs;
    if (fresh && isPidAlive(Number(cur.pid))) return { ok: false, holder: cur };
  }
  const payload = { pid, startedAt: Number(cur?.pid) === pid ? cur.startedAt ?? now : now, updatedAt: now };
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify(payload, null, 2));
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
  return { ok: true, holder: payload };
}

export function touchLock(lockPath, { pid = process.pid, now = Date.now() } = {}) {
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (Number(cur.pid) !== pid) return false;
    fs.writeFileSync(lockPath, JSON.stringify({ ...cur, updatedAt: now }, null, 2));
    return true;
  } catch { return false; }
}

export function releaseLock(lockPath, { pid = process.pid } = {}) {
  try {
    const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (Number(cur.pid) !== pid) return false; // 不是自己的锁,绝不删
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch { return false; }
}

/** 把 HTTP-date 转 epoch ms;解不出返回 null。 */
function toTs(dateStr) {
  const t = Date.parse(dateStr ?? "");
  return Number.isFinite(t) ? t : null;
}

/** "08:00" → 分钟数;非法 → null */
function parseHHMM(s) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(s ?? ""));
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** 仅凭信封头判断是否有附件(metadata 模式的近似);full 模式用 MIME 解析结果覆盖。 */
function guessHasAttachment(contentType) {
  return /multipart\/mixed/i.test(String(contentType ?? ""));
}

export class Watcher {
  constructor({
    accounts = [], store, tokenProvider, imapFactory = null,
    archive = {}, pollIntervalSeconds = 60, maxBackoffSeconds = 1800,
    maxMessagesPerCycle = 20, log = SILENT, now = Date.now,
    onNewMessages = null, lockPath = null, staleLockMs = null, pid = process.pid,
    dailyDigest = null, onDailyDigest = null, onIngested = null,
  } = {}) {
    this.accounts = accounts;
    this.store = store;
    this.tokenProvider = tokenProvider;
    this.imapFactory = imapFactory ?? ((acc, token) => new ImapClient(acc, token));
    this.archive = { mode: "metadata", backfill: false, retentionDays: 0, maxBytes: 0, snippet: true, ...archive };
    this.intervalMs = Math.max(5, Number(pollIntervalSeconds) || 60) * 1000;
    this.maxBackoffMs = Math.max(this.intervalMs, (Number(maxBackoffSeconds) || 1800) * 1000);
    this.maxMessagesPerCycle = Math.max(1, Number(maxMessagesPerCycle) || 20);
    this.log = log;
    this.now = now;
    this.onNewMessages = onNewMessages;
    this.onIngested = onIngested;          // M7:每入库一封的语义钩子(**同步返回、内部自己排队**)
    this.dailyDigest = dailyDigest;        // { enabled, at: "08:00" }
    this.onDailyDigest = onDailyDigest;    // async ({items, now, store}) => { ok }
    this.pid = pid;
    this.lockPath = lockPath ?? path.join(store.dir, "watcher.lock");
    this.statePath = path.join(store.dir, "state.json");
    this.backoffMs = this.intervalMs;
    this.lastTick = null;
    // M3.3:watcher.enabled=false 的运行时语义 = **暂停**(保留锁/快照/日报,只是不抓邮件)
    this.paused = false;
    // B6:是否真正拿到了单实例锁(start() 里置位)。没拿到时 tick() 会拒绝抓取。
    this.lockHeld = false;
    // 第二轮小修:锁被别人持着时,tick 每 60 秒打一条 warn 会把日志冲掉(一天 1440 条)。
    // 只记「上次提示时间 + 那个持有者的 pid」:同一持有者 10 分钟才提醒一次。
    this.lockRefusedAt = 0;
    this.lockRefusedPid = 0;
  }

  // ------------------------------------------------------------ 单文件夹
  async runFolder(acc, folder, { now = this.now(), session = null } = {}) {
    // B5(2026-11-30):同账号的多个文件夹复用同一条 IMAP 连接。以前是「每文件夹
    // connect/open/close」—— 监控 3 个文件夹就是 3 次 TLS 握手 + 3 次 XOAUTH2,
    // 一轮 60s 里可能光握手就吃掉十几秒,还更容易被服务器限流。
    const token = session ? session.token : await this.tokenProvider(acc);
    const client = session ? session.client : this.imapFactory(acc, token);
    try {
      // 必须先建立 TLS + XOAUTH2 认证;少了这一步只会在 open() 时报 "not connected"
      // (离线假客户端不需要连接,所以这条只有实盘才暴露 —— 实测踩过)
      if (!session) await client.connect();
      // open() 同时给出 EXISTS / UIDVALIDITY / UIDNEXT,省一次 STATUS 往返
      const info = await client.open(folder);
      // M6.7:顺手在同一条连接上再 STATUS 一把,拿「服务器实时」的总数/未读。
      // 用户 2026-10-30 拍板:浮动栏/状态桥的计数**以服务器为准** —— 尤其 online
      // 模式(不落库)下本地归档永远停旧,这是唯一可信的数字源。STATUS 在已 SELECT
      // 的邮箱上服务器一般也接受;万一拒绝/抖动 → 退回 SELECT 的 EXISTS(总数),
      // 未读置 null,绝不让计数失败拖垮本轮抓取。
      let live = { total: Number(info.messages ?? 0), unread: null, at: now };
      try {
        const st = await client.status(folder);
        live = {
          total: Number(st.messages ?? info.messages ?? 0),
          unread: Number.isFinite(Number(st.unseen)) ? Number(st.unseen) : null,
          at: now,
        };
      } catch (e) {
        this.log("warn", `[${acc.email}/${folder}] 服务器计数(STATUS)失败,退回 EXISTS(不影响抓取): ${e?.message ?? e}`);
      }
      const uidv = Number(info.uidValidity ?? 0);
      const saved = this.store.getSyncState(acc.email, folder);
      // 大小写身份统一(2026-10-31):Outlook 邮箱名不分大小写,水位行用哪种书写形式
      // (INBOX/Inbox),后续落库/通知/水位读写就沿用哪种 —— 防止同一邮箱分裂成两套
      // 身份(双轮询/重复通知/计数分裂)。open/status 仍用配置原样(服务器端等价)。
      const folderKey = saved?.folder ?? folder;
      const baselineUid = Math.max(0, Number(info.uidNext ?? 1) - 1);
      let lastUid = Number(saved?.last_uid ?? 0);
      let baseline = false;
      let note = "";

      if (!saved || !Number(saved.uidvalidity)) {
        baseline = true;
        note = "首次运行,只建水位(不回补历史)";
      } else if (Number(saved.uidvalidity) !== uidv) {
        baseline = true;
        note = `UIDVALIDITY ${saved.uidvalidity} → ${uidv},水位作废并重建基线`;
      }
      if (baseline && this.archive.backfill) {
        baseline = false;
        lastUid = 0;
        note = "archive.backfill=true:从最旧开始回补";
      }

      if (baseline) {
        // 与下面的成功轮次同理:baseline 也是**成功**,别写 lastError(null) ——
        // 那会把上一轮的失败原因抹掉(2026-10-17 实测的"19 轮失败事后不可考"就走这条)。
        this.store.setSyncState(acc.email, folderKey, {
          uidvalidity: uidv, lastUid: baselineUid, health: "ok", lastOkAt: now,
        });
        // UIDVALIDITY 变了 = 服务器重排过 uid,旧的回填截止标记已失效,清掉防误拦新邮件。
        if (typeof this.store.clearBackfillMark === "function") {
          try { this.store.clearBackfillMark(acc.email, folderKey); } catch { /* 清不掉就留着,下轮再清 */ }
        }
        this.log("info", `[${acc.email}/${folderKey}] ${note}(水位 ${baselineUid})`);
        return { account: acc.email, folder: folderKey, baseline: true, fetched: 0, errors: 0, lastUid: baselineUid, uidvalidity: uidv, note, live };
      }

      // 回填截止标记(resetSyncState 写入):uid ≤ mark = 重置前就见过的历史邮件,
      // 只入库/建索引,**不通知、不进语义钩子**(否则回填一次 = 灌一次通知风暴)。
      const mark = typeof this.store.backfillMark === "function"
        ? this.store.backfillMark(acc.email, folderKey)
        : null;

      const uids = await client.searchUidsSince(lastUid, this.maxMessagesPerCycle);
      const items = [];
      let errors = 0;

      for (const uid of uids) {
        try {
          const env = (await client.fetchEnvelopes([uid]))[0];
          // 抓取过程中消失(UID 空洞 / 刚被别的客户端移走):跳过,不算错误。
          if (!env) continue;
          if (env.error) throw new Error(env.error);

          const row = {
            account: acc.email, folder: folderKey, uid,
            messageId: env.message_id ?? null,
            subject: env.subject ?? null,
            from: env.from ?? null,
            to: env.to ?? null,
            dateTs: toTs(env.date),
            seen: !!env.seen,
            flags: env.flags ?? [],
            hasAttachment: guessHasAttachment(env.content_type),
            snippet: null,
            importance: null,
          };

          // 摘要需要正文。是否**落盘**由 store.flags.raw 决定(full 才落);
          // archive.snippet(默认 true)时,即使 metadata/online 也抓一次正文抽 snippet(不落盘),
          // 这样通知里出现的才是「这封信要你干什么」,而不是把标题再抄一遍。
          const wantSnippet = this.store.flags.raw || this.archive.snippet;
          let rawBytes = null;
          let bodyText = null;
          let attachments = [];
          if (wantSnippet) {
            rawBytes = await client.fetchFull(uid);
            const parsed = parseMime(rawBytes);
            bodyText = String(parsed.bodyText ?? "");
            // 先洗 HTML 再截断:很多 2FA 邮件的 text/plain 里塞的就是 HTML,
            // 不清洗的话 snippet 会以 `<h3> Hi …` 开头,推送里既难读又挤掉真正的验证码。
            const flat = cleanText(bodyText);
            row.snippet = flat.replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS) || null;
            // 验证码在入库这一刻就抽好(v7 列):通知/日报/列表都能直接读,不必重算,
            // 也不依赖 400 字的截断位置。
            const hit = extractCode(flat, { subject: env.subject ?? "" });
            row.otp = hit?.code ?? null;
            row.otpTtl = hit?.ttlMinutes ?? null;
            row.hasAttachment = parsed.attachments.length > 0;
            attachments = parsed.attachments;
          }

          const res = this.store.upsertMessage(row);
          // writeRaw 是 UPDATE messages,必须在 upsertMessage 之后调用,
          // 否则行还不存在、eml_path 会丢(实测踩过)。
          if (rawBytes && this.store.flags.raw) this.store.writeRaw({ account: acc.email, folder: folderKey, uid }, rawBytes);

          // ---- M5:同一轮里补倒排索引 ----
          // **正文只在 full 模式入索引**(metadata 下把正文切成词条存库 = 变相落正文,
          // 与"metadata 不落正文"自相矛盾);subject/from/to 三档都入,所以
          // metadata 也能按标题/发件人检索。
          if (!res?.skipped) {
            try {
              this.store.indexMessage({ account: acc.email, folder: folderKey, uid }, indexFields(
                { ...row, body: bodyText, attachments: textAttachments(attachments) },
                { withBody: this.store.flags.raw },
              ));
            } catch (e) {
              // 索引失败只是"搜不到这一封",绝不能让整轮抓取失败(下一轮会重建)
              this.log("warn", `[${acc.email}/${folderKey}] uid ${uid} 建索引失败(不影响归档):${e?.message ?? e}`);
            }
          }

          // ---- M7 入口:**不 await** ----
          // LLM 摘要是秒级外网调用,放进抓取循环会把一轮拉长到分钟级。
          // onIngested 自己负责排队/限流/超时/降级,这里只保证"绝不因为语义能力失败而丢邮件"。
          // 回填期(uid ≤ mark)的历史邮件**不进语义钩子**(烧外呼配额没有意义)。
          if (this.onIngested && !res?.skipped && (mark == null || uid > mark)) {
            try { this.onIngested({ account: acc.email, folder: folderKey, uid }, { ...row, body: bodyText }); }
            catch (e) { this.log("warn", `[${acc.email}/${folderKey}] uid ${uid} 语义钩子异常(忽略):${e?.message ?? e}`); }
          }
          items.push({ uid, envelope: env, row, duplicate: !!res.duplicate });
        } catch (e) {
          errors++;
          this.log("warn", `[${acc.email}/${folder}] uid ${uid} 处理失败(跳过,水位照推): ${e?.message ?? e}`);
        }
        lastUid = uid; // 无论成功失败都推进,避免单封坏邮件永久卡住整条流水线
      }

      // ---- 服务器→本地 状态回同步(其他端已读/移走/删除的动作落到本地镜像与通知留痕)。
      //      包在 try 里:回同步失败只 warn,绝不能拖垮本轮抓取/通知/水位。
      let stateSynced = { seen: 0, acked: 0, gone: 0 };
      try {
        stateSynced = await this.reconcileFolderState({ acc, folderKey, client, uidv });
      } catch (e) {
        this.log("warn", `[${acc.email}/${folderKey}] 状态回同步失败(忽略,不影响抓取): ${e?.message ?? e}`);
      }

      // 通知**先于**水位提交:投递失败时不推进水位,下轮重发(宁可重复提醒,不可漏提醒)。
      // 回填期只把 > mark 的新邮件交给通知器(uid ≤ mark 的历史只入库,防通知风暴)。
      const notifyItems = mark == null ? items : items.filter((it) => it.uid > mark);
      const prevUid = Number(saved?.last_uid ?? 0);
      let notifyFailed = false;
      let notifyResult = null;
      if (notifyItems.length && this.onNewMessages) {
        try {
          // ⚠️ 传 acc.email(字符串),**不要**传 acc 对象:
          //    通知器把它用于文本标题与「留痕」(SQLite 绑定),传对象会写成 [object Object]
          //    并让 notices 写入直接失败(2026-10-16 实测:WARN … 不能绑定 SQLite 参数 3)。
          notifyResult = await this.onNewMessages({ account: acc.email, folder: folderKey, items: notifyItems, uidvalidity: uidv, now });
          if (notifyResult && notifyResult.ok === false) notifyFailed = true;
        } catch (e) {
          notifyFailed = true;
          this.log("warn", `[${acc.email}/${folderKey}] 通知异常(水位不推进): ${e?.message ?? e}`);
        }
      }

      const advanceTo = notifyFailed ? prevUid : lastUid;
      const problems = [];
      if (errors) problems.push(`${errors} 封处理失败`);
      if (notifyFailed) problems.push("通知投递失败(下轮重发)");
      // ⚠️ 成功轮次**不要**写 lastError:setSyncState 是"给了才覆盖"的合并语义
      //    (store.js: patch.lastError !== undefined ? patch.lastError : cur.last_error)。
      //    以前这里固定写 null,于是「19 轮抓取失败」的真实原因在下一轮成功时被抹掉,
      //    事后完全查不出来(2026-10-17 实测:日志只剩"失败 1",sync_state.last_error 已 null)。
      //    现在 last_error 留作**最近一次失败**的痕迹,health=ok 表示已恢复。
      const syncPatch = {
        uidvalidity: uidv, lastUid: advanceTo,
        health: problems.length ? "warn" : "ok",
        lastOkAt: now,
      };
      if (problems.length) syncPatch.lastError = problems.join(";");
      this.store.setSyncState(acc.email, folderKey, syncPatch);

      // 回填窗口走完(水位越过 mark)→ 清标记,之后的邮件恢复正常通知。
      if (mark != null && advanceTo >= mark) {
        try { this.store.clearBackfillMark(acc.email, folderKey); } catch { /* 下轮再清 */ }
        this.log("info", `[${acc.email}/${folderKey}] 回填完成(≤${mark} 的历史只入库不通知)`);
      }

      return {
        account: acc.email, folder: folderKey, baseline: false, fetched: items.length, errors,
        lastUid: advanceTo, uidvalidity: uidv, notifyFailed, notify: notifyResult, live,
        backfilled: mark == null ? 0 : Math.max(0, items.length - notifyItems.length),
        stateSynced,
      };
    } catch (e) {
      try {
        // 这里只记「最近一次失败」的痕迹;health 交给分类:网络抖动这类可重试错误不动
        // 健康标记(否则一次 ECONNRESET 就把账号长期标红,R3/R4 之后由 tick 统一定性)。
        const info = classifyError(e);
        const patch = { lastError: String(e?.message ?? e).slice(0, 200) };
        // 可重试的暂时性失败标 warn(还在重试),不可重试的才标 error（auth/throttled 单独区分）。
        patch.health = !info.retryable ? (info.kind === "auth" ? "auth-error" : info.kind === "throttled" ? "throttled" : "error") : "warn";
        this.store.setSyncState(acc.email, folder, patch);
      } catch { /* 记账失败也不能掩盖原错 */ }
      throw e;
    } finally {
      // 复用的连接由 tick() 在账号循环结束后统一关,这里只管自己开的那条
      if (!session) { try { client.close(); } catch { /* 已断 */ } }
    }
  }

  /** B5:开一条可跨文件夹复用的连接(失败由调用方退回逐文件夹连接)。 */
  async openSession(acc) {
    const token = await this.tokenProvider(acc);
    const client = this.imapFactory(acc, token);
    await client.connect();
    return {
      client,
      token,
      close: async () => { try { await client.close(); } catch { /* 已断 */ } },
    };
  }

  // ------------------------------------------------- 服务器→本地 状态回同步
  /** 2026-10-31 用户需求:「dock 里的邮件记录是本地存储的,有些可能已经通过其他方式
   *  已读或处理,希望把这些动作同步过来」。每轮抓取顺手在同一连接上做三件事:
   *  ① UID FETCH FLAGS(本地已知 uid,封顶 500)→ 把其他端的已读/未读翻转到本地行;
   *  ② 新变已读的 uid → 自动确认对应通知留痕(与手点「已看」同语义,徽标不再死咬);
   *  ③ 本地有、服务器已无的 uid → gone=1(移走/删除),明细/计数/统计不再计入。
   *  前提:UIDVALIDITY 与本地水位一致(服务器重排过 uid 时不碰本地,防误标)。
   *  任何异常由调用方吞掉 —— 状态回同步绝不能拖垮主抓取。 */
  async reconcileFolderState({ acc, folderKey, client, uidv }) {
    const store = this.store;
    if (typeof store.listLocalUids !== "function") return { seen: 0, acked: 0, gone: 0 };
    const saved = store.getSyncState(acc.email, folderKey);
    if (!saved || Number(saved.uidvalidity) !== uidv) return { seen: 0, acked: 0, gone: 0 };
    const local = store.listLocalUids(acc.email, folderKey, 500);
    if (!local.length) return { seen: 0, acked: 0, gone: 0 };

    const remote = await client.fetchFlags(local.map((r) => r.uid));
    const byUid = new Map((remote ?? []).map((f) => [Number(f.uid), f]));
    const changed = [];
    for (const l of local) {
      const f = byUid.get(l.uid);
      if (!f) continue; // 缺席的统一按「服务器已无」处理(见下)
      if (!!f.seen !== !!l.seen) changed.push({ uid: l.uid, seen: !!f.seen });
    }

    let seen = 0, acked = 0, gone = 0;
    if (changed.length) {
      const res = store.syncSeenFlags(acc.email, folderKey, changed);
      seen = Number(res?.changed ?? 0);
      const became = Array.isArray(res?.becameSeen) ? res.becameSeen : [];
      if (became.length && typeof store.autoAckNoticesForUids === "function") {
        acked = Number(store.autoAckNoticesForUids(acc.email, folderKey, became)?.acked ?? 0);
      }
    }
    if ((remote ?? []).length < local.length) {
      const remoteUids = new Set((remote ?? []).map((f) => Number(f.uid)));
      const vanished = local.filter((l) => !remoteUids.has(l.uid)).map((l) => l.uid);
      if (vanished.length && typeof store.markGoneUids === "function") {
        gone = Number(store.markGoneUids(acc.email, folderKey, vanished) ?? 0);
        // 邮件被移走/删除 = 服务器上已处理过,对应留痕同样该消(以前只有 gone 计数,徽标还亮着)
        if (typeof store.autoAckNoticesForUids === "function") {
          acked += Number(store.autoAckNoticesForUids(acc.email, folderKey, vanished)?.acked ?? 0);
        }
      }
    }
    // ---- 2026-11-26 修复「在其他客户端读过,留痕却一直不消」----
    // 上面那段只在**本轮拍到未读→已读翻转**时 ack;可通知是本轮 notify 之后才创建的,
    // 等下一轮已经没有翻转了 → 那条 notice 永远没人 ack。
    // 所以每轮再按本地**当前**状态扫一遍:一封不剩全部已读/已移走,就把留痕清掉。
    // 幂等(只处理 seen_at IS NULL),所以跑在 flags 没变动的轮次也安全。
    if (typeof store.ackNoticesForSeen === "function") {
      acked += Number(store.ackNoticesForSeen(acc.email, folderKey)?.acked ?? 0);
    }
    if (seen || acked || gone) {
      this.log("info", `[${acc.email}/${folderKey}] 已同步服务器状态:已读 ${seen} · 自动确认提示 ${acked} · 服务器已无(移走/删除) ${gone}`);
    }
    return { seen, acked, gone };
  }

  /**
   * 按需刷新「服务器已读状态」(2026-11-26)。用户在其他客户端读完邮件后,
   * 不必等下一轮 60s 轮询,也不必动水位/抓新信 —— 只重取 FLAGS 并清留痕。
   * @param {{ account?: string|null, folder?: string|null }} [opts] 省略 = 全部账户的全部监听文件夹
   */
  async syncStateNow({ account = null, folder = null } = {}) {
    const out = { ok: true, checked: 0, seen: 0, acked: 0, gone: 0, errors: [], results: [] };
    const accounts = (this.accounts ?? []).filter((a) => !account || a.email === account || a.alias === account);
    if (!accounts.length) return { ...out, ok: false, errors: [`未找到账户 ${account}`] };
    for (const acc of accounts) {
      const folders = folder ? [folder] : (acc.folders?.length ? acc.folders : [acc.defaultFolder]);
      for (const f of folders) {
        if (!f) continue;
        out.checked++;
        let client = null;
        try {
          const token = await this.tokenProvider(acc);
          client = this.imapFactory(acc, token);
          await client.connect();
          const info = await client.open(f);
          const saved = this.store.getSyncState(acc.email, f);
          const folderKey = saved?.folder ?? f;
          const uidv = Number(info?.uidvalidity ?? saved?.uidvalidity ?? 0);
          const r = await this.reconcileFolderState({ acc, folderKey, client, uidv });
          out.seen += Number(r?.seen ?? 0);
          out.acked += Number(r?.acked ?? 0);
          out.gone += Number(r?.gone ?? 0);
          out.results.push({ account: acc.email, folder: folderKey, ...r });
        } catch (e) {
          const reason = String(e?.message ?? e).slice(0, 300);
          out.ok = false;
          out.errors.push(`${acc.email}/${f}: ${reason}`);
          this.log("warn", `[${acc.email}/${f}] 手动刷新已读状态失败: ${reason}`);
        } finally {
          try { await client?.close(); } catch { /* 关闭失败不影响结果 */ }
        }
      }
    }
    if (out.seen || out.acked || out.gone) {
      this.log("info", `按需刷新已读状态:已读 ${out.seen} · 自动确认提示 ${out.acked} · 服务器已无 ${out.gone}`);
    }
    return out;
  }

  // ------------------------------------------------------------ 每日汇总
  /** 到点且今天还没发过 → 组装并投递「日报」(低优先缓冲)。投递失败不标记已发,下轮重试。 */
  async maybeDailyDigest({ now = this.now() } = {}) {
    if (!this.dailyDigest?.enabled || typeof this.onDailyDigest !== "function") return { sent: false, reason: "disabled" };
    const at = parseHHMM(this.dailyDigest.at ?? "08:00");
    if (at === null) return { sent: false, reason: "bad-time" };

    const d = new Date(now);
    const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    if (d.getHours() * 60 + d.getMinutes() < at) return { sent: false, reason: "before-time" };
    if (this.store.getMeta("last_digest_day") === dayKey) return { sent: false, reason: "already-today" };

    const items = this.store.listDigestQueue({ limit: 500 });
    if (!items.length) {
      // 今天没有低优先邮件:仍然记账,让"日报"保持每天一次的事件语义
      this.store.setMeta("last_digest_day", dayKey);
      return { sent: false, reason: "empty" };
    }

    const res = await this.onDailyDigest({ items, now, store: this.store });
    if (res && res.ok === false) {
      this.log("warn", `日报投递失败(${items.length} 封),下轮重试: ${res.error ?? ""}`);
      return { sent: false, reason: "deliver-failed", count: items.length, error: res.error ?? null };
    }
    // ⚠️ 2026-10-16 修复:没有 IM 投递目标时**不能清队列**(清了就再也发不出去)。
    // 保留条目、只记"今天已汇总过",避免每分钟重试刷日志;配置好目标后下一次汇总一起发出。
    if (res && res.noChannel) {
      this.store.setMeta("last_digest_day", dayKey);
      this.log("info", `日报未发送(没有可用的 IM 投递目标):${items.length} 封保留在队列,配置目标后于下次汇总发送`);
      return { sent: false, reason: "no-channel", count: items.length };
    }
    this.store.clearDigestQueue();
    this.store.setMeta("last_digest_day", dayKey);
    this.log("info", `日报已发:${items.length} 封低优先`);
    return { sent: true, count: items.length };
  }

  // ------------------------------------------------- 按账号退避(R3,2026-11-30)
  /** 账号的运行期状态:失败次数、下次可尝试时间、失败类别。只存在内存里 ——
   *  重启后重新试一次是对的(用户可能在重启之间重新授权了)。 */
  _acctState(email) {
    if (!this.acctStates) this.acctStates = new Map();
    const key = String(email ?? "");
    let st = this.acctStates.get(key);
    if (!st) {
      st = { failures: 0, nextAt: 0, kind: null, lastError: null, authLoggedAt: 0 };
      this.acctStates.set(key, st);
    }
    return st;
  }

  /** 记账一次失败并决定这个账号多久以后再试。
   *  只有 **auth / throttled** 会被停泊(它们重试再多也没用、或者会加重限流);
   *  网络抖动这类可重试错误仍然按原样每轮重试 —— 否则一次断网会让账号静默半小时。 */
  _noteAccountFailure(email, info, { now, folder }) {
    const st = this._acctState(email);
    const kind = info?.kind ?? "unknown";
    const retryable = info?.retryable !== false;
    if (!retryable || kind === "throttled") {
      st.failures += 1;
      const base = kind === "auth" ? Math.max(this.maxBackoffMs, 30 * 60_000) : this.intervalMs;
      const ms = Math.min(base * 2 ** Math.max(0, st.failures - 1), Math.max(this.maxBackoffMs, 30 * 60_000));
      st.nextAt = now + ms;
      st.kind = kind;
      st.lastError = String(info?.message ?? "").slice(0, 200);
      try {
        // health 用三种值区分「为什么停」:auth-error(要人去授权)/ throttled(被限流)/
        // error(其余不可重试:文件夹不存在、TLS、服务商怪癖)。仪表盘据此给不同提示。
        const health = kind === "auth" ? "auth-error" : kind === "throttled" ? "throttled" : "error";
        this.store.setSyncState(email, folder ?? "", { health, lastError: st.lastError });
      } catch { /* 记账失败不能掩盖原错 */ }
      // 认证失效只提醒一次(否则每轮一条,日志会被刷满)
      if (kind === "auth" && now - st.authLoggedAt > 6 * 3600_000) {
        st.authLoggedAt = now;
        this.log("error", `[${email}] 授权已失效,暂停该账号 ${Math.round(ms / 60_000)} 分钟:请运行 mailbox_auth action=device 重新授权`);
      }
      return;
    }
    // 可重试的偶发错误:不改变调度,只留痕
    st.kind = kind;
    st.lastError = String(info?.message ?? "").slice(0, 200);
  }

  // ---------------------------------------------------------------- 一轮
  /** B6:锁被**另一个活着的进程**持着吗?是就返回那条锁记录(供 tick 拒绝跑)。 */
  _lockHeldByOther(now = this.now(), staleMs = 5 * 60_000) {
    if (this.lockHeld) return null;
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(this.lockPath, "utf8")); } catch { return null; }
    const pid = Number(cur?.pid ?? 0);
    if (!Number.isFinite(pid) || pid <= 0 || pid === this.pid) return null;
    const fresh = Number.isFinite(Number(cur.updatedAt)) && now - Number(cur.updatedAt) < staleMs;
    return fresh && isPidAlive(pid) ? cur : null;
  }

  async tick({ now = this.now(), force = false } = {}) {
    // B6:没拿到锁的实例**连手动 tick 也要拒绝** —— 以前浮动栏的「立刻检查」会绕过锁,
    // 于是两个 DSH 窗口同时抓同一批信:重复入库、重复推送、水位互相打架。
    // 注意:测试里从不 start(),也不会有锁文件,所以这条只在真有第二实例时触发。
    const other = this._lockHeldByOther(now);
    if (other) {
      this.backoffMs = this.intervalMs;
      this.lastTick = {
        now, results: [], failures: 0, total: 0, digest: null, skipped: [],
        refused: "lock-held-by-other", holder: { pid: Number(other.pid), startedAt: other.startedAt ?? null },
        nextDelayMs: this.backoffMs,
      };
      // 同一个持有者只提示一次,之后每 10 分钟一条 —— 别让「另一个窗口开着」把日志刷满。
      const pid = Number(other.pid);
      const firstTime = this.lockRefusedPid !== pid || !this.lockRefusedAt;
      if (firstTime || now - this.lockRefusedAt >= LOCK_LOG_INTERVAL_MS) {
        this.log("warn", firstTime
          ? `跳过本轮:归档正被另一个实例抓取(pid ${pid}),本实例不重复抓;同一个人再占着就每 ${LOCK_LOG_INTERVAL_MS / 60_000} 分钟提示一次`
          : `仍在跳过:归档仍被另一个实例占着(pid ${pid},已 ${Math.round((now - this.lockRefusedAt) / 60_000)} 分钟),本实例继续不抓`);
        this.lockRefusedPid = pid;
        this.lockRefusedAt = now;
      }
      return this.lastTick;
    }
    const results = [];
    const skipped = [];
    let failures = 0;
    let total = 0;

    // 日报与 IMAP 无关(数据在本地缓冲里),所以放在文件夹循环之前
    let digest = null;
    try { digest = await this.maybeDailyDigest({ now }); }
    catch (e) { this.log("warn", `日报检查异常: ${e?.message ?? e}`); }

    if (this.archive.retentionDays > 0 || this.archive.maxBytes > 0) {
      try {
        const p = this.store.pruneRaw({ retentionDays: this.archive.retentionDays, maxBytes: this.archive.maxBytes, now });
        if (p.removed) this.log("info", `保留策略:修剪 ${p.removed} 份原文,释放 ${p.freedBytes} 字节`);
      } catch (e) {
        this.log("warn", `保留策略执行失败: ${e?.message ?? e}`);
      }
    }

    // B7(2026-11-30):元数据维护。pruneRaw 只删 .eml,消息行/倒排词条/通知只增不减,
    // 库于是只涨不缩(倒排里还留着一堆服务器上早没了的 uid)。这里把「服务器上早已没有」
    // 的行连同标签与词条一起清掉,顺手 VACUUM 把空间还给磁盘(所以必须在事务外单跑)。
    // 默认 180 天;archive.maintenanceDays=0 关闭。
    if (Number(this.archive.maintenanceDays ?? 0) > 0) {
      try {
        const g = this.store.purgeGone({ olderThanDays: this.archive.maintenanceDays, now });
        const n = this.store.pruneNotices({ olderThanDays: this.archive.maintenanceDays, now });
        if (g.purged || n) {
          this.log("info", `维护:清掉 ${g.purged} 条已删除邮件的元数据(+${g.indexEntries} 条索引词条、${g.tagRows} 条标签)+ ${n} 条旧通知`);
          const v = this.store.vacuum();
          if (!v.ok) this.log("warn", `VACUUM 跳过(下次再试): ${v.error}`);
        }
      } catch (e) {
        this.log("warn", `维护失败: ${e?.message ?? e}`);
      }
    }

    // M3.3:运行时暂停 —— 不抓邮件,但锁/快照/日报照旧(用户随时可以再开)
    if (this.paused) {
      this.backoffMs = this.intervalMs;
      touchLock(this.lockPath, { pid: this.pid, now });
      this.lastTick = { now, results: [], failures: 0, total: 0, digest, paused: true, nextDelayMs: this.backoffMs };
      try { this.writeSnapshot(); } catch (e) { this.log("warn", `写 state.json 失败: ${e?.message ?? e}`); }
      return this.lastTick;
    }

    for (const acc of this.accounts) {
      // R3(2026-11-30):按账号退避。一个账号令牌失效/被限流时,不能让它每轮都去
      // 撞一次墙、把健康账号一起拖进全局退避(以前是「全部失败才退避」,于是坏账号
      // 每轮都会重连失败,好账号的间隔也被拉到 30 分钟)。
      const st = this._acctState(acc.email);
      if (!force && st.nextAt > now) {
        skipped.push(acc.email);
        results.push({
          account: acc.email, folder: null, skipped: true, reason: st.kind,
          retryInMs: st.nextAt - now, lastError: st.lastError,
        });
        continue;
      }
      // B5:每个账号开一条连接、所有文件夹共用;建连接失败就退回逐文件夹连接,
      // 让失败仍然按文件夹记录(与以前的可观测性一致)。
      let session = null;
      try {
        session = await this.openSession(acc);
      } catch (e) {
        this.log("warn", `[${acc.email}] 复用连接建立失败,退回逐文件夹连接: ${e?.message ?? e}`);
        session = null;
      }
      try {
        for (const folder of (acc.folders?.length ? acc.folders : [acc.defaultFolder])) {
          total++;
          try {
            results.push(await this.runFolder(acc, folder, { now, session }));
            // 成功一次就把这个账号的退避清零(同账号多文件夹时不必等全部成功)
            if (st.failures || st.nextAt) {
              st.failures = 0; st.nextAt = 0; st.kind = null; st.lastError = null;
            }
          } catch (e) {
            failures++;
            const info = classifyError(e);
            const reason = String(e?.message ?? e).slice(0, 300);
            // 失败必须**留下原因**:以前这里只累加计数、不打日志,日志里只有"失败 1",
            // 连 IMAP 报错(如 A0002 NO: User is authenticated but not connected.)都看不到,
            // 用户只能看到"没收到信"(2026-10-17 实测:19 轮失败,0 条 ERROR,原因不可考)。
            this.log("warn", `[${acc.email}/${folder}] 抓取失败(${info.kind}): ${reason}`);
            results.push({ account: acc.email, folder, error: reason, errorKind: info.kind, retryable: info.retryable });
            this._noteAccountFailure(acc.email, info, { now, folder });
            // 连接本身可能已经坏了:后续文件夹别再往上撞,本轮直接收尾
            if (session && (info.kind === "auth" || info.kind === "network")) {
              try { await session.close(); } catch { /* 已断 */ }
              session = null;
              break;
            }
          }
        }
      } finally {
        if (session) { try { await session.close(); } catch { /* 已断 */ } }
      }
    }

    // 全部失败才退避(部分失败按正常间隔重试);被停泊的账号单独决定下一轮间隔
    const parked = results.filter((r) => r?.skipped);
    if (total === 0 && parked.length) {
      // 所有账号都还在退避窗口里:按最近的那个恢复时间排下一轮,别空转
      this.backoffMs = Math.min(
        Math.max(...parked.map((r) => Number(r.retryInMs) || this.intervalMs), this.intervalMs),
        this.maxBackoffMs,
      );
    } else {
      this.backoffMs = total > 0 && failures === total
        ? Math.min(Math.max(this.backoffMs, this.intervalMs) * 2, this.maxBackoffMs)
        : this.intervalMs;
    }

    touchLock(this.lockPath, { pid: this.pid, now });
    // 状态回同步合计(其他端已读/移走/删除在本轮落到本地的量),供 state.json/浮动栏观测
    const stateSynced = results.reduce((a, r) => ({
      seen: a.seen + Number(r?.stateSynced?.seen ?? 0),
      acked: a.acked + Number(r?.stateSynced?.acked ?? 0),
      gone: a.gone + Number(r?.stateSynced?.gone ?? 0),
    }), { seen: 0, acked: 0, gone: 0 });
    this.lastTick = { now, results, failures, total, digest, nextDelayMs: this.backoffMs, stateSynced, skipped };
    try { this.writeSnapshot(); } catch (e) { this.log("warn", `写 state.json 失败: ${e?.message ?? e}`); }
    return this.lastTick;
  }

  /** 运行时设置热应用(M3.3):由 lib/settings.js 的 diffLive() 给差异,
   *  **下一轮生效,不用重启**。notify.* 不归这里管(见 index.js 的通知器)。
   *  @param {{path:string, value:any}[]} patch
   *  @returns {string[]} 实际生效的字段路径 */
  applyRuntimeSettings(patch = []) {
    if (!Array.isArray(patch) || !patch.length) return [];
    const applied = [];
    for (const entry of patch) {
      const p = entry?.path, value = entry?.value;
      try {
        if (p === "watcher.pollIntervalSeconds") {
          this.intervalMs = Math.max(5, Number(value) || 60) * 1000;
          this.maxBackoffMs = Math.max(this.intervalMs, this.maxBackoffMs);
          this.backoffMs = this.intervalMs;   // 改完立刻按新间隔排下一轮
          applied.push(p);
        } else if (p === "watcher.enabled") {
          this.paused = value === false;
          this.log("info", value === false ? "watcher 已暂停(锁/快照/日报保留,随时可恢复)" : "watcher 已恢复轮询");
          applied.push(p);
        } else if (p === "archive.mode") {
          // 存储开关必须同步改,否则 mode 变了但 store 还按旧模式写/不写
          Object.assign(this.store.flags, modeFlags(value));
          this.archive.mode = value;
          this.log("info", `归档模式已切换为 ${value}(下一轮起生效)`);
          applied.push(p);
        } else if (p === "archive.snippet" || p === "archive.retentionDays" || p === "archive.maxBytes" || p === "archive.maintenanceDays") {
          this.archive[p.split(".")[1]] = value;
          applied.push(p);
        }
      } catch (e) {
        this.log("warn", `应用运行时设置 ${p} 失败: ${e?.message ?? e}`);
      }
    }
    return applied;
  }

  /** 运行时热更账号列表(配置页免重启添加/删除账号时调用)。
   *  下一轮 tick() 会直接用新列表,不用重启 watcher。 */
  setAccounts(accounts = []) {
    this.accounts = Array.isArray(accounts) ? accounts : [];
    this.backoffMs = this.intervalMs;   // 改完立刻按正常间隔排下一轮
    this.log("info", `watcher 账号列表已更新(${this.accounts.length} 个账号)`);
  }

  /** M5:从已归档的邮件重建倒排索引(见文件头 `reindexArchive` 的说明)。 */
  reindex(opts = {}) {
    return reindexArchive(this.store, { log: (l, m) => this.log(l, m), ...opts });
  }

  /** 供未来浮动栏/工具读的健康快照。原子写。 */
  snapshot() {
    const sync = this.store.listSyncState();
    return {
      version: 1,
      updatedAt: this.now(),
      pid: this.pid,
      pollIntervalSeconds: Math.round(this.intervalMs / 1000),
      paused: this.paused,
      backoffMs: this.backoffMs,
      archiveMode: this.archive.mode,
      accounts: this.accounts.map((a) => ({
        email: a.email,
        folders: sync.filter((s) => s.account === a.email).map((s) => ({
          folder: s.folder, uidvalidity: s.uidvalidity, lastUid: s.last_uid,
          health: s.health, lastOkAt: s.last_ok_at, lastError: s.last_error,
        })),
      })),
      stats: this.store.stats(),
      // 给输入框浮动栏用的「待看通知」与日报积压
      digestQueue: (() => { try { return this.store.digestQueueSize(); } catch { return 0; } })(),
      notices: (() => {
        try {
          return this.store.listNotices({ limit: 5, unseenOnly: true })
            .map((n) => ({ id: n.id, kind: n.kind, createdAt: n.created_at, title: n.title, body: n.body, deliveredAt: n.delivered_at }));
        } catch { return []; }
      })(),
    };
  }

  writeSnapshot() {
    const p = this.statePath;
    const tmp = p + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.snapshot(), null, 2));
    fs.renameSync(tmp, p);
    return p;
  }

  /** 用宿主定时器起常驻循环。scheduler = { timeout(fn, ms) → disposer }。
   * 返回 { stop(), locked, holder? }:拿不到锁时不启动(返回 locked:false)。 */
  start(scheduler, { firstDelayMs = 2000, now = this.now(), staleMs = null } = {}) {
    const lock = acquireLock(this.lockPath, { pid: this.pid, now, staleMs: staleMs ?? 5 * 60_000 });
    if (!lock.ok) {
      // B6(2026-11-30):以前这里只 warn 一句就过去了,用户看到的是"邮箱不动了"却毫无线索;
      // 而且手动「立刻检查」还会绕过锁直接 tick(两个实例同时抓同一批信 → 重复通知)。
      // 现在:日志升级为 error 并给出处置办法;同时把 lockHeld 置 false,让 tick() 也拒绝跑。
      this.lockHeld = false;
      const holder = lock.holder ?? null;
      const since = Number.isFinite(Number(holder?.startedAt)) ? new Date(Number(holder.startedAt)).toISOString() : "?";
      this.log("error", lock.error
        ? `watcher 未启动:锁文件写入失败(${lock.error});目录权限?锁文件:${this.lockPath}`
        : `watcher 未启动:另一个实例正持锁(pid ${holder?.pid ?? "?"},自 ${since})。` +
          `同一份归档只能有一个实例在抓信 —— 关掉那个 DSH 窗口即可;若它其实已经死了,` +
          `删除 ${this.lockPath} 后重启本窗口`);
      return { locked: false, holder, stop() {} };
    }
    this.lockHeld = true;

    // 注意:返回的 stop() 是**普通对象的方法**,里面的 this 指向那个对象而不是 watcher。
    // 必须先把锁路径与 pid 捕获成局部量,否则 releaseLock(undefined) 会静默失败、锁永不释放。
    const lockPath = this.lockPath;
    const pid = this.pid;
    let stopped = false;
    let handle = null;
    const loop = async () => {
      if (stopped) return;
      try {
        const r = await this.tick();
        const okCount = r.results.filter((x) => !x.error && !x.baseline).length;
        const fetched = r.results.reduce((n, x) => n + (x.fetched ?? 0), 0);
        if (fetched || r.failures) {
          this.log("info", `watcher:${okCount}/${r.total} 个文件夹有变化,取到 ${fetched} 封,失败 ${r.failures}`);
        }
      } catch (e) {
        this.log("error", `watcher 轮次异常: ${e?.message ?? e}`);
      }
      if (!stopped) handle = scheduler.timeout(loop, this.backoffMs);
    };

    handle = scheduler.timeout(loop, firstDelayMs);
    this.log("info", `watcher 已启动:每 ${Math.round(this.intervalMs / 1000)}s 一轮,锁 ${lockPath}`);
    return {
      locked: true,
      stop() {
        stopped = true;
        try { handle?.(); } catch { /* 已触发 */ }
        releaseLock(lockPath, { pid });
      },
    };
  }
}
