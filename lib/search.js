// lib/search.js — 本地归档检索(M4/M5 共用的一层)。
//
// 为什么单独一层:`mailbox_search(source=archive)` 和 `mailbox_archive_search` 是**同一件事**,
// 分头实现必然会漂移(一个支持 tag、另一个忘了日期)。这里只有一条路径:
//   ① 元数据过滤(账户/文件夹/未读/日期/发件人/主题/tag)→ SQL 缩成"允许集合";
//   ② 有关键词 → 倒排索引打分(ft.rankRows),再与允许集合求交;
//   ③ **AND 优先**:全词命中的排前面;一个都没有才退回部分命中,并把 partial 标出来。
//
// 与 ROADMAP M5 的耦合点:`archive.mode` 决定正文有没有入索引。
//   · full     → subject / from / to / 附件文本 / 正文 全部可搜
//   · metadata → 只有 subject / from / to(正文**没有**入索引)
//   · online   → 没有归档表,直接回"当前模式不支持本地检索"
// 工具必须把这件事**明确说出来**,不能让用户以为"搜不到 = 没收过"。

import { queryTerms, rankRows, explainMiss, refKeyOf } from "./ft.js";

/** 把 sqlite 行转成检索结果里统一的邮件视图(不暴露 eml_path 之类的内部列)。 */
export function toMailView(row) {
  return {
    account: row.account,
    folder: row.folder,
    uid: row.uid,
    messageId: row.message_id ?? null,
    subject: row.subject ?? null,
    from: row.from_addr ?? null,
    to: row.to_addr ?? null,
    dateTs: row.date_ts ?? row.first_seen_at ?? null,
    seen: row.seen === 1,
    hasAttachment: row.has_attachment === 1,
    importance: row.importance ?? null,
    snippet: row.snippet ?? null,
    tags: row.tags ?? undefined,
  };
}

/**
 * 归档检索。
 * @returns { mail, hits, terms, perTerm, partial, indexed, mode, notes, total }
 */
export function archiveSearch(store, {
  q = null, account = null, folder = null, unreadOnly = false,
  sinceTs = null, untilTs = null, from = null, subject = null, tag = null,
  limit = 25, mode = "metadata", withTags = false,
} = {}) {
  const notes = [];
  const terms = q ? queryTerms(q) : [];
  const wantQ = !!(q && String(q).trim());
  if (wantQ && !terms.length) notes.push("查询里没有可检索的词(太短或全是停用词)");

  // ---- 允许集合(元数据过滤)----
  const hasMeta = !!(account || folder || unreadOnly || Number.isFinite(sinceTs) || Number.isFinite(untilTs) || from || subject);
  let allowed = null;
  if (hasMeta) {
    allowed = new Set(store.filterRefs({ account, folder, unreadOnly, sinceTs, untilTs, fromLike: from, subjectLike: subject }).map(refKeyOf));
  }
  if (tag) {
    const tagSet = new Set(store.messagesByTag(tag, { limit: 100000 }).map(refKeyOf));
    notes.push(`按标签「${tag}」过滤(${tagSet.size} 封)`);
    allowed = allowed ? new Set([...allowed].filter((k) => tagSet.has(k))) : tagSet;
  }

  const index = store.indexStats();
  const hits = [];
  let partial = false;
  let perTerm = {};
  let matchedTotal = index.messages;

  if (wantQ && !terms.length) {
    // 有关键词但一个可用词条都没有(全是停用词/单字母):**不能**退化成"列出全部",
    // 那会让用户以为"搜 the 搜到了所有邮件"。
    notes.push("查询里没有可检索的词(太短或全是停用词);换个实词再试");
    matchedTotal = 0;
    if (mode !== "full") notes.push(`当前 archive.mode=${mode}:正文未入索引(改 full 才能搜到正文里的词)`);
  } else if (wantQ) {
    const ranked = rankRows(store.tokenRows(terms), terms, { total: index.messages });
    let list = ranked.hits;
    if (allowed) list = list.filter((h) => allowed.has(refKeyOf(h.ref)));
    const exact = list.filter((h) => h.coverage >= 1);
    partial = exact.length === 0 && list.length > 0;
    const picked = (exact.length ? exact : list).slice(0, limit);
    hits.push(...picked);
    perTerm = ranked.perTerm;
    matchedTotal = exact.length || list.length;
    if (!picked.length) {
      notes.push(`本地索引(${index.messages} 封)里没有命中:${explainMiss(ranked.perTerm, terms)}`);
    } else if (partial) {
      notes.push("没有一封命中全部关键词,下面是**部分命中**(按命中比例排序)");
    } else if (list.length > picked.length) {
      notes.push(`共命中 ${list.length} 封,只返回前 ${picked.length} 封`);
    }
    if (mode !== "full") notes.push(`当前 archive.mode=${mode}:正文未入索引(改 full 才能搜到正文里的词)`);
  } else {
    // 没有关键词:纯元数据列表(日期倒序)。metadata 过滤一律走 SQL,不把全库拉进内存。
    const refs = store.filterRefs({ account, folder, unreadOnly, sinceTs, untilTs, fromLike: from, subjectLike: subject });
    const filtered = allowed ? refs.filter((r) => allowed.has(refKeyOf(r))) : refs;
    matchedTotal = filtered.length;
    hits.push(...filtered.slice(0, limit).map((ref) => ({
      ref: { account: ref.account, folder: ref.folder, uid: ref.uid },
      score: 0, coverage: 0, matched: [], fields: [],
    })));
    if (filtered.length > hits.length) notes.push(`共命中 ${filtered.length} 封,只返回前 ${hits.length} 封`);
    // 空归档时说清楚"是没邮件"而不是"条件太严";非 full 模式也如实标注正文不可搜
    if (!filtered.length && index.messages === 0 && !hasMeta && !tag) notes.push("本地归档还没有邮件(watcher 还没抓到,或 archive.mode=online 不落归档)");
    if (mode !== "full") notes.push(`当前 archive.mode=${mode}:正文未入索引(改 full 才能搜到正文里的词)`);
  }

  const rows = store.getMessages(hits.map((h) => h.ref));
  const byKey = new Map(hits.map((h) => [refKeyOf(h.ref), h]));
  const mail = rows.map((row) => {
    const view = toMailView(row);
    const hit = byKey.get(refKeyOf(row));
    if (hit) { view.score = hit.score; view.matched = hit.matched; view.fields = hit.fields; }
    if (withTags) { try { view.tags = store.tagsOf(row); } catch { /* 标签表不可用 */ } }
    return view;
  });

  return {
    mail,
    hits,
    terms,
    perTerm,
    partial,
    indexed: index.messages,
    entries: index.entries,
    mode,
    notes,
    total: matchedTotal,
  };
}
