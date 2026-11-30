// lib/notify.js — 通知组装与投递(M3)。
//
// 关键语义:
//   * 高分(≥ 阈值)立即推;低分合并成一条「日报」式摘要(不刷屏)
//   * 静音时段只压低分,高分照推
//   * **投递失败必须让调用方知道**(ok:false)→ sync 据此**不推进水位**,下轮重发
//     (宁可重复提醒,不可漏提醒)
//   * 投递通道由外部注入(deliver),本模块不依赖任何宿主服务,便于离线测试

import { scoreMessage } from "./importance.js";
import { summarizeMessage, dailyDigest, codeLine, codeOf } from "./digest.js";

/** 过滤器:{ skip: [], only: [] },命中判定用 from+subject+snippet 拼成的全文。 */
export function normalizeFilter(filter = {}) {
  const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()).filter(Boolean) : []);
  return { skip: arr(filter.skip), only: arr(filter.only) };
}

const hayOf = (m) => `${m.from ?? ""}\n${m.subject ?? ""}\n${m.snippet ?? ""}`.toLowerCase();

export function pickItems(items = [], filter = {}) {
  const f = normalizeFilter(filter);
  return items.filter((it) => {
    const hay = hayOf(it.row ?? it);
    if (f.skip.some((p) => hay.includes(p))) return false;
    if (f.only.length && !f.only.some((p) => hay.includes(p))) return false;
    return true;
  });
}

/** "23:00-08:00" 这类跨午夜区间;非法/空 → 永远不在静音。 */
export function inQuietHours(quietHours, ts = Date.now()) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(String(quietHours ?? ""));
  if (!m) return false;
  const cur = new Date(ts).getHours() * 60 + new Date(ts).getMinutes();
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return start <= end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}

const shortFrom = (from) => String(from ?? "").replace(/<[^>]*>/g, "").replace(/"/g, "").trim().slice(0, 28) || "未知发件人";

/** 组装通知文本。
 *  includeCodes(默认 true):是否在推送里显示验证码。有些人不希望验证码明文出现在
 *  IM 会话里(手机锁屏预览也会露出来),所以做成开关 —— 由 notify.includeCodes 控制。
 *  注意:关掉只影响「显示」,不影响分级(含码的邮件仍然即时推,不会因此掉进日报)。 */
export function formatNotification({ account, immediate = [], batched = [], batchLimit = 5, includeCodes = true } = {}) {
  const total = immediate.length + batched.length;
  if (!total) return "";
  const lines = [`📬 新邮件 ${total} 封 · ${account}`];
  immediate.forEach((x, i) => {
    const m = x.item.row ?? x.item;
    lines.push(`${i + 1}. ${String(m.subject ?? "(无主题)").slice(0, 80)} — ${shortFrom(m.from)}`);
    // 验证码单列一行、紧跟标题:2FA 邮件的正文摘要常被客套话占满,码藏在几百字之后。
    // 用户 2026-11-26 反馈「推送里看不到验证码」,这里给最显眼的位置。
    const code = includeCodes ? codeLine(m) : "";
    if (code) lines.push(`   ${code}`);
    // 关掉开关时,正文摘要里可能还带着那串数字(2FA 邮件就是「code: 184408」)——
    // 只隐掉 🔑 行不够,摘要里的同一串也要打码,否则开关等于没关。
    let summary = summarizeMessage(m);
    if (!includeCodes) {
      const hit = codeOf(m);
      if (hit?.code) summary = summary.split(String(hit.code)).join("••••");
    }
    lines.push(`   ${x.score >= 60 ? "⚡" : "·"} ${summary}`);
    if (x.tags?.length) lines.push(`   🏷 ${x.tags.join(" / ")}`);
  });
  if (batched.length) {
    lines.push("———");
    lines.push(`低优先 ${batched.length} 封:`);
    lines.push(dailyDigest(batched, { limit: batchLimit, includeCodes }));
  }
  return lines.join("\n");
}

/** 自动发现投递目标(用户没手填 botId/targetId 时用)。
 *  优先级:显式配置 → 名称像邮箱的候选 → 唯一候选;多个候选则报 ambiguous 交人决定。
 *  @param requireExisting 为 true 时,**即使 botId/targetId 都填了也要去 dsh-im 的真实列表里核对**
 *    (2026-10-16:有人把 Telegram bot token 填进 botId,而"填了就 configured"让状态显示成健康,
 *     实际 dsh-im 里根本没有这个机器人 ⇒ 必须能识破)。
 *  @returns {ok, botId?, targetId?, source?, reason?, candidates?} */
export async function resolveImTarget(im, { botId = "", targetId = "", prefer = null, requireExisting = false } = {}) {
  if (!im || typeof im.listBots !== "function") return { ok: false, reason: "no-service" };
  if (botId && targetId && !requireExisting) return { ok: true, botId, targetId, source: "config" };

  const bots = (await im.listBots().catch(() => [])) ?? [];
  const cands = [];
  for (const b of bots) {
    const id = typeof b === "string" ? b : (b?.botId ?? b?.id);
    if (!id || (botId && id !== botId)) continue;
    let targets = [];
    try { targets = (await im.listTargets(id)) ?? []; } catch { continue; }
    for (const t of targets) {
      const tid = t?.targetId ?? t?.id;
      if (tid) cands.push({ botId: id, targetId: tid, name: t?.name ?? "", kind: t?.kind ?? "", botName: b?.name ?? "" });
    }
  }
  if (!cands.length) {
    // 填了 botId 却在列表里找不到 → 明确区分"这个 bot 不存在"和"dsh-im 里一个都没有"
    if (botId) return { ok: false, reason: "bot-not-found", candidates: [] };
    return { ok: false, reason: "no-targets" };
  }

  if (targetId) {
    const hit = cands.find((c) => c.targetId === targetId);
    if (hit) return { ok: true, ...hit, source: "config-target" };
    // 允许只填 botId:此时按"该 bot 的唯一候选"收窄(但绝不把它当成 targetId 用)
    if (botId) {
      const sameBot = cands.filter((c) => c.botId === botId);
      if (sameBot.length === 1) return { ok: true, ...sameBot[0], source: "config-bot-single" };
      return { ok: false, reason: "target-not-found", candidates: sameBot.length ? sameBot : cands };
    }
    return { ok: false, reason: "target-not-found", candidates: cands };
  }
  const re = prefer ?? /mail|邮箱|郵箱|邮件|郵件|inbox|outlook|default|默认|默認/i;
  const preferred = cands.filter((c) => re.test(`${c.targetId} ${c.name} ${c.kind}`));
  if (preferred.length === 1) return { ok: true, ...preferred[0], source: "auto-preferred" };
  if (cands.length === 1) return { ok: true, ...cands[0], source: "auto-single" };
  return { ok: false, reason: "ambiguous", candidates: cands };
}

/** 日报文本(低优先邮件的每日汇总)。多账户时按账户分组(2026-10-23:双账户混排
 *  会分不清哪封来自哪个邮箱);单账户保持原样,不加分组噪音。 */
export function buildDailyDigestText(items = [], { limit = 40 } = {}) {
  if (!items.length) return "";
  const day = new Date().toISOString().slice(0, 10);
  const lines = [`📮 邮件日报 ${day} · 低优先 ${items.length} 封`];
  const accountOf = (m) => m?.account ?? m?.row?.account ?? "";
  const emit = (m) => lines.push(`· ${String(m.subject ?? m.row?.subject ?? "(无主题)").slice(0, 70)} — ${shortFrom(m.from_addr ?? m.from)}`);
  const accounts = [...new Set(items.map(accountOf).filter(Boolean))];
  if (accounts.length > 1) {
    let remaining = limit;
    for (const acc of accounts) {
      if (remaining <= 0) break;
      const accItems = items.filter((m) => accountOf(m) === acc);
      const shown = accItems.slice(0, remaining);
      remaining -= shown.length;
      lines.push(`—— ${acc}(${accItems.length} 封)`);
      shown.forEach(emit);
    }
  } else {
    items.slice(0, limit).forEach(emit);
  }
  if (items.length > limit) lines.push(`…另有 ${items.length - limit} 封`);
  return lines.join("\n");
}

export class Notifier {
  constructor({
    deliver = null, threshold = 60, batch = 5, filter = {}, quietHours = null,
    rules = [], knownDomains = [], log = () => {}, now = Date.now,
    queueBatched = null, record = null, channel = "auto",
    filterUnnotified = null, markNotified = null, includeCodes = true,
  } = {}) {
    this.deliver = deliver;              // 可空:没有 IM 通道时只留痕(浮动栏兜底)
    // 通知方式(2026-10-15 用户诉求):字符串,**或**返回字符串的函数
    // (让"卡片里改了通知方式"能立刻生效,不必重建 Notifier)。
    this.channel = channel;
    // ⚠️ 阈值 **0 是合法值**(=所有邮件都即时推):`Number(0) || 60` 会把它换成 60。
    //    2026-10-16 真机第二次踩:配置层已修,但通知器自己还有一份同样的写法 ⇒
    //    阈值改 0、状态也显示 0,score 10 的邮件仍被判"低优先"进日报。
    this.threshold = Number.isFinite(Number(threshold)) ? Number(threshold) : 60;
    this.batch = Math.max(1, Number(batch) || 5);
    this.filter = normalizeFilter(filter);
    this.quietHours = quietHours;
    this.rules = rules;
    this.knownDomains = knownDomains;
    this.log = log;
    this.now = now;
    this.queueBatched = queueBatched;    // 提供时:低优先进「日报缓冲」,不进本条消息
    this.record = record;                // 提供时:每条通知留痕(供输入框浮动栏展示)
    // B3(2026-11-29):通知幂等。投递失败时水位不推进 ⇒ watcher 下一轮重抓同一批,
    // 没有账本就会重复推送同一封邮件。两个钩子都由 index.js 接到 store。
    this.filterUnnotified = filterUnnotified; // ({account,folder,uids}) => 已推过的 uid[]
    this.markNotified = markNotified;         // ({account,folder,uids,noticeId}) => n
    // 验证码是否明文出现在推送里(2026-11-30 用户诉求):布尔,或返回布尔的函数,
    // 这样卡片里开关一改,下一条推送就生效,不必重启。
    this.includeCodes = includeCodes;
  }

  /** @returns {ok, total, filtered, immediate, batched, delivered, quiet, recorded, queued, text, error?}
   *  ok:false 表示**投递失败**,调用方不得推进水位。 */
  async notify({ account, folder, items = [] } = {}) {
    const uidOf = (it) => Number(it?.row?.uid ?? it?.uid);
    // B3:先剔除「已经推过」的邮件(账本在 store 里,按 account/folder/uid 唯一)。
    let incoming = items;
    let skipped = 0;
    if (typeof this.filterUnnotified === "function" && items.length) {
      try {
        const uids = items.map(uidOf).filter(Number.isFinite);
        if (uids.length) {
          const done = new Set((await this.filterUnnotified({ account, folder, uids })) ?? []);
          if (done.size) {
            incoming = items.filter((it) => !done.has(uidOf(it)));
            skipped = items.length - incoming.length;
            if (skipped) this.log("info", `[${account}/${folder}] ${skipped} 封已在通知账本里,跳过重复推送`);
          }
        }
      } catch (e) {
        this.log("warn", `[${account}/${folder}] 通知账本查询失败(按未推送处理): ${e?.message ?? e}`);
      }
    }
    const total = incoming.length;
    const kept = pickItems(incoming, this.filter);
    const filtered = total - kept.length;

    const scored = kept.map((it) => ({ item: it, ...scoreMessage(it.row ?? it, { rules: this.rules, knownDomains: this.knownDomains }) }));
    // 有验证码的邮件**永远**立即推:哪怕用户把阈值调高了、哪怕它长得像营销邮件。
    // 验证码十分钟就失效,进日报等于没推(2026-11-26 用户诉求)。
    const hasCode = (x) => Boolean(codeLine(x.item.row ?? x.item));
    const immediate = scored.filter((x) => x.score >= this.threshold || hasCode(x));
    let batched = scored.filter((x) => !(x.score >= this.threshold || hasCode(x)));

    const base = { total, filtered, skipped, immediate: immediate.length, batched: batched.length, delivered: false, quiet: false, recorded: false, queued: 0 };
    if (!kept.length) return { ...base, ok: true, text: "" };

    // 这些 uid 一旦「真的让用户看见了」(IM 送达 / 仅留痕 / local / 进日报缓冲)就记账。
    // 静音抑制与投递失败**不**记账 —— 前者是被规则挡下的,后者下一轮要重试。
    const settle = async () => {
      if (typeof this.markNotified !== "function") return;
      const uids = kept.map(uidOf).filter(Number.isFinite);
      if (!uids.length) return;
      try { await this.markNotified({ account, folder, uids, noticeId: base.noticeId ?? null }); }
      catch (e) { this.log("warn", `[${account}/${folder}] 通知账本记账失败(可能导致重复推送): ${e?.message ?? e}`); }
    };

    // 低优先:进日报缓冲(决策 B),本条消息里就不再逐条列
    let queued = 0;
    let queuedSubjects = [];
    if (batched.length && this.queueBatched) {
      const r = await this.queueBatched(batched.map((x) => ({ account, folder, uid: x.item.row?.uid ?? x.item.uid, score: x.score, row: x.item.row ?? x.item })));
      if (r) {                                   // 缓冲成功才从本条消息里移除
        queued = batched.length;
        queuedSubjects = batched.map((x) => x.item.row?.subject ?? "(无主题)");
        batched = [];
      }
    }

    if (immediate.length === 0 && batched.length === 0) {
      // 全部进了日报缓冲:不算投递(但也没失败)。
      // ⚠️ 2026-10-16 修复:这条分支过去**连留痕都不写** ⇒ 没有 IM 通道时,用户对"来了新邮件"
      //    完全零感知(实测:抓到 4 封,notices=0)。现在补一条摘要留痕(浮动栏/状态可查)。
      if (this.record && queued > 0) {
        const body = `低优先 ${queued} 封已进日报缓冲(到点汇总一次)\n`
          + queuedSubjects.map((s) => `· ${s}`).join("\n");
        // 逐封结构化数据同上:日报缓冲里的邮件在面板里同样要能选中/追问
        const qItems = batched.map((x) => {
          const m = x.item?.row ?? x.item ?? {};
          return { uid: Number(m.uid) || null, subject: String(m.subject ?? "").slice(0, 120), from: String(m.from ?? "").slice(0, 120) };
        });
        try {
          await this.record({ kind: "digest-queued", account, folder, title: `新邮件 ${total} 封(低优先)`, body, count: queued, items: qItems });
          base.recorded = true;
        } catch (e) {
          this.log("warn", `[${account}/${folder}] 日报入队留痕失败: ${e?.message ?? e}`);
        }
        this.log("info", `[${account}/${folder}] ${queued} 封低优先已进日报缓冲(已留痕,浮动栏可见)`);
      }
      await settle(); // 进日报缓冲 = 已被系统接收,记账防重复
      return { ...base, ok: true, queued, text: "" };
    }

    if (immediate.length === 0 && inQuietHours(this.quietHours, this.now())) {
      this.log("info", `[${account}/${folder}] 静音时段,${kept.length} 封低优先通知已抑制`);
      return { ...base, ok: true, quiet: true, queued, text: "" };
    }

    const text = formatNotification({
      account, immediate, batched, batchLimit: this.batch,
      includeCodes: typeof this.includeCodes === "function" ? this.includeCodes() !== false : this.includeCodes !== false,
    });

    // 先留痕:即使 IM 通道挂了,浮动栏也能看到"有什么新邮件"
    // (M6.7:记住 notice id,投递成功后由 markDelivered 回写 delivered_at)
    // 2026-10-30:再加**逐封邮件结构化数据**(uid/subject/from)——
    // 面板要把每封渲染成"可选中(插入坐标)/看得见 subject+发件人"的行,只有 body 文本做不到。
    if (this.record && text) {
      const mailItems = [...immediate, ...batched].map((x) => {
        const m = x.item?.row ?? x.item ?? {};
        return {
          uid: Number(m.uid) || null,
          subject: String(m.subject ?? "").slice(0, 120),
          from: String(m.from ?? "").slice(0, 120),
        };
      });
      try { base.noticeId = Number(await this.record({ kind: immediate.length ? "immediate" : "batch", account, folder, title: `新邮件 ${total} 封`, body: text, count: kept.length, items: mailItems })) || null; base.recorded = true; }
      catch (e) { this.log("warn", `[${account}/${folder}] 通知留痕失败: ${e?.message ?? e}`); }
    }

    if (typeof this.deliver !== "function") {
      // 没有投递通道:留痕即成功(不卡水位,浮动栏负责展示)
      this.log("info", `[${account}/${folder}] 无 IM 投递通道,已仅留痕(${kept.length} 封,浮动栏可见)`);
      await settle(); // 留痕即"已让用户看见"(浮动栏)
      return { ...base, ok: true, text };
    }

    // 通知方式 = local:用户明确"不要 IM",只留痕(留痕在上面已经做过)
    const channel = typeof this.channel === "function" ? this.channel() : this.channel;
    if (channel === "local") {
      this.log("info", `[${account}/${folder}] 通知方式=local:仅留痕(${kept.length} 封,浮动栏可见)`);
      await settle(); // 用户明确只要留痕 → 也算已推过
      return { ...base, ok: true, delivered: false, queued, text, localOnly: true };
    }

    try {
      await this.deliver({ text, account, folder, immediate, batched });
      // M6.7:投递成功 → 回写留痕的 delivered_at(以前投递成功只打日志,
      // delivered_at 永远 null,状态里"待推通知"永远虚高 —— 2026-10-30 实锤)
      if (base.noticeId != null && typeof this.markDelivered === "function") {
        try { this.markDelivered(base.noticeId); }
        catch (e) { this.log("warn", `[${account}/${folder}] 通知已送达标记失败(不影响功能): ${e?.message ?? e}`); }
      }
      if (this.record) this.log("info", `[${account}/${folder}] 已通知:高优先 ${immediate.length} 封,低优先 ${queued || batched.length} 封,过滤 ${filtered} 封`);
      await settle(); // 真正送达才记账
      return { ...base, ok: true, delivered: true, queued, text };
    } catch (e) {
      // "没有通道"不是投递失败:只留痕即可,**绝不能因此卡住水位**
      if (e?.code === "NO_CHANNEL") {
        this.log("info", `[${account}/${folder}] 没有 IM 投递通道:仅留痕(浮动栏可见)`);
        await settle();
        return { ...base, ok: true, delivered: false, queued, text, noChannel: true };
      }
      const error = String(e?.message ?? e);
      this.log("error", `[${account}/${folder}] 通知投递失败(水位不推进,下轮重发): ${error}`);
      return { ...base, ok: false, delivered: false, queued, text, error };
    }
  }
}
