// lib/ft.js — M5 全文检索:分词 + 倒排 + 打分。
//
// **纯函数,零依赖**(不碰 fs / sqlite / IMAP):这样它能被离线测试集直接喂字符串,
// 命中率与排序都能在 `node test/run.mjs` 里量出来,而不是靠"上线看一眼感觉还行"。
//
// ── 分词策略(为什么是这个)────────────────────────────────────────────────────
//   · **CJK 用二元(bigram)**:中文没有词边界,零依赖下没有比二元更稳的折中
//     (单字切分噪声太大、词典分词要维护几万个词条)。单字也一并入索引,否则
//     「搜一个字」永远 0 命中;但单字的字段权重砍半,靠 idf 自然压下去。
//   · **latin/数字用词**:长度 ≥2,查小停用词表(标题里的 "the/and/for" 全是噪声)。
//   · 全角 → 半角后再小写:用户从中文输入法里敲的 ＨＴＴＰ 也要能命中 http。
//
// ── 字段权重(ROADMAP M5):subject > from > attachment-text > to > body ────────
//   权重列 `tokens.weight` = 字段权重 × min(词频, 5)(封顶 48),所以一条记录就能
//   同时表达"出现在哪个字段"和"出现了几次",不需要 positions 列。
//
// ── 打分(可解释、够用)──────────────────────────────────────────────────────
//   df 按**消息数**去重统计(同一词在 subject 和 body 各一行,不能算两篇文档),
//   idf = ln(1 + (N - df + 0.5)/(df + 0.5)),单条贡献 = idf × (1 + ln(1 + weight))。
//   排序键:命中词覆盖率 → 分数 → ref(稳定)。**AND 优先**:先把全词命中的挑出来,
//   一个都没有才退回 OR 结果(并把 partial 标出来,让工具如实告诉用户)。

/** 查询词上限:再多也没意义,而且 SQL 的 IN 列表要控制长度。 */
export const MAX_TERMS = 24;
/** 字段权重(越大越"像标题")。body/attachment 只在 full 模式下入索引。 */
export const FIELD_WEIGHTS = { subject: 5, from: 4, to: 3, attachment: 2, body: 1 };
/** 文本类附件才纳入索引(PDF 文字层是开放问题,见 ROADMAP §8-2)。 */
export const TEXT_ATTACHMENT_TYPES = [
  "text/plain", "text/html", "text/csv", "text/markdown", "text/tab-separated-values",
  "application/json", "application/xml", "text/xml",
];
/** 单个词条权重封顶(字段权重 5 × 词频 5 = 25;留够余量但不让一个词压死全部)。 */
const MAX_WEIGHT = 48;
const MAX_TF = 5;

const STOP = new Set([
  "the", "and", "for", "are", "but", "not", "you", "your", "with", "this", "that", "from",
  "have", "has", "was", "were", "will", "would", "can", "could", "should", "about", "into",
  "our", "their", "them", "they", "his", "her", "its", "it", "is", "of", "to", "in", "on",
  "at", "by", "or", "as", "be", "an", "if", "we", "he", "she", "do", "does", "did", "so",
  // 中文虚词(以单字形式进索引时才有意义;这里只是让检索词更像"实词")
  "的了在是有和就不都一个上也很到说要去你会着没有看",
]);

/** 全角 → 半角 + 小写。仅用于匹配,**不改动落库的原文**。 */
export function normalize(input) {
  return String(input ?? "")
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .toLowerCase();
}

const LATIN = /[a-z0-9]+/g;
const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]+/g;
const CJK_CHAR = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/;

/** 文本 → Map(词 → 出现次数)。索引侧用(单字 + 二元都收)。 */
export function tokensOf(text) {
  const counts = new Map();
  const s = normalize(text);
  const bump = (t) => counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const m of s.matchAll(LATIN)) {
    const w = m[0];
    if (w.length >= 2 && !STOP.has(w)) bump(w);
  }
  for (const m of s.matchAll(CJK)) {
    const run = m[0];
    for (const ch of run) bump(ch);                       // 单字:保证「搜一个字」有结果
    for (let i = 0; i + 2 <= run.length; i++) bump(run.slice(i, i + 2));   // 二元:主力
  }
  return counts;
}

/** 查询 → 词条数组(去重,保持顺序)。**只取二元,不取单字**(避免"银"命中一切)。 */
export function queryTerms(input) {
  const out = [];
  const s = normalize(input);
  for (const m of s.matchAll(LATIN)) {
    const w = m[0];
    if (w.length >= 2 && !STOP.has(w)) out.push(w);
  }
  for (const m of s.matchAll(CJK)) {
    const run = m[0];
    if (run.length === 1) out.push(run);
    else for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
  }
  return [...new Set(out)].slice(0, MAX_TERMS);
}

const weightOf = (base, tf) => Math.max(1, Math.min(MAX_WEIGHT, base * Math.min(tf, MAX_TF)));

/**
 * 一封邮件 → 倒排词条。
 * @param msg { subject, from, to, snippet, body, attachments:[{name,contentType,text}] }
 * @param opts.withBody 只在 `archive.mode=full` 时为 true(metadata 模式**不**把正文入索引,
 *        否则等于把正文以"词集合"的形式留在库里,和"metadata 不落正文"自相矛盾)。
 */
export function indexFields(msg = {}, { withBody = false } = {}) {
  const out = [];
  const push = (field, text) => {
    if (!text) return;
    const base = FIELD_WEIGHTS[field] ?? 1;
    for (const [token, tf] of tokensOf(text)) {
      // 单字是"兜底"而不是主力:权重砍半,靠 idf 压住
      const b = token.length === 1 && CJK_CHAR.test(token) ? Math.max(1, Math.round(base / 2)) : base;
      out.push({ token, field, weight: weightOf(b, tf) });
    }
  };
  push("subject", msg.subject);
  push("from", msg.from);
  push("to", Array.isArray(msg.to) ? msg.to.join(" ") : msg.to);
  if (withBody) {
    push("body", msg.body || msg.snippet);
    const list = Array.isArray(msg.attachments) ? msg.attachments : [];
    for (const att of list) {
      if (!att) continue;
      const ct = String(att.contentType ?? "").split(";")[0].trim().toLowerCase();
      if (!TEXT_ATTACHMENT_TYPES.includes(ct)) continue;
      push("attachment", `${att.name ?? ""} ${att.text ?? ""}`);
    }
  }
  return out;
}

/** 从 parseMime 的 attachments 里挑出文本类附件并解码(其它类型直接跳过)。 */
export function textAttachments(attachments = []) {
  const out = [];
  for (const att of attachments) {
    if (!att?.payload) continue;
    const ct = String(att.contentType ?? "").split(";")[0].trim().toLowerCase();
    if (!TEXT_ATTACHMENT_TYPES.includes(ct)) continue;
    try { out.push({ name: att.name ?? null, contentType: ct, text: att.payload.toString("utf8") }); }
    catch { /* 解不开就跳过:索引少一段,不拖垮整轮抓取 */ }
  }
  return out;
}

/** idf。N=索引里的消息总数,df=含该词的消息数。 */
export function idfFor(df, total) {
  const N = Math.max(Number(total) || 0, 1);
  const d = Math.max(Number(df) || 0, 0);
  return Math.log(1 + (N - d + 0.5) / (d + 0.5));
}

export const refKeyOf = (r) => `${r?.account ?? ""}\u0000${r?.folder ?? ""}\u0000${r?.uid ?? ""}`;

/**
 * 倒排行 → 排序好的命中列表。
 * @param rows  [{token,account,folder,uid,field,weight}](直接来自 tokens 表)
 * @param terms 查询词条(queryTerms 的输出)
 * @returns { hits, exact, terms, total, perTerm }
 *   hits  按 覆盖率 → 分数 → ref 排序
 *   exact 只含覆盖全部词条的消息(AND 结果)
 *   perTerm 每个词命中的消息数(诊断"哪个词太冷")
 */
export function rankRows(rows = [], terms = [], { total = 0 } = {}) {
  const wanted = new Set(terms);
  const dfSets = new Map();
  const per = new Map();

  for (const r of rows) {
    if (!r || !wanted.has(r.token)) continue;
    const key = refKeyOf(r);
    if (!dfSets.has(r.token)) dfSets.set(r.token, new Set());
    dfSets.get(r.token).add(key);
    if (!per.has(key)) {
      per.set(key, { ref: { account: r.account, folder: r.folder, uid: r.uid }, tokens: new Map(), byField: {} });
    }
    const e = per.get(key);
    const w = Math.max(1, Number(r.weight) || 1);
    // 同一个词可能既在 subject 又在 body ⇒ 累加(出现得越多越相关)
    e.tokens.set(r.token, (e.tokens.get(r.token) ?? 0) + w);
    e.byField[r.field] = (e.byField[r.field] ?? 0) + w;
  }

  const N = total || per.size;
  const hits = [...per.values()].map((e) => {
    let score = 0;
    for (const [t, w] of e.tokens) score += idfFor(dfSets.get(t)?.size ?? 1, N) * (1 + Math.log1p(w));
    return {
      ref: e.ref,
      score: Number(score.toFixed(6)),
      coverage: terms.length ? e.tokens.size / terms.length : 0,
      matched: [...e.tokens.keys()],
      fields: Object.keys(e.byField),
      byField: e.byField,
    };
  });

  hits.sort((a, b) => (b.coverage - a.coverage) || (b.score - a.score)
    || (a.ref.account + a.ref.folder).localeCompare(b.ref.account + b.ref.folder)
    || (a.ref.uid - b.ref.uid));

  const perTerm = Object.fromEntries(terms.map((t) => [t, dfSets.get(t)?.size ?? 0]));
  return {
    hits,
    exact: hits.filter((x) => x.coverage >= 1),
    terms: [...terms],
    total: N,
    perTerm,
  };
}

/** 命中数 → 一句诊断(哪个词太冷/全部落空),给工具直接贴出来。 */
export function explainMiss(perTerm = {}, terms = []) {
  const cold = terms.filter((t) => !(perTerm[t] > 0));
  if (!terms.length) return "没有可检索的词(查询太短或全是停用词)";
  if (cold.length === terms.length) return `所有词都没命中:${cold.join(" / ")}`;
  if (cold.length) return `部分词未命中:${cold.join(" / ")}`;
  return "全部词都有命中";
}
