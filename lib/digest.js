// lib/digest.js — 启发式摘要(M3)。零成本、离线、确定性;LLM 摘要是 M7 的可选增强。
//
// 目标:通知里出现的是「这封信要你干什么」,而不是把标题再抄一遍。
//
// 2026-11-26(用户反馈「IM 推送没有摘要,尤其缺验证码」)补了三件事:
//   ① htmlToText/cleanText —— 很多 2FA 邮件的 text/plain 里塞的是 HTML,
//      以前 snippet 原样存 `<h3> Hi …`,推送和检索都被标签污染;
//   ② extractCode —— 从主题+正文里抽 4–8 位验证码(带有效期),不依赖 LLM;
//   ③ summarizeMessage 会优先用已缓存的 LLM 摘要,并对旧数据做渲染时清洗。

const BOILERPLATE = [
  /unsubscribe|退订|取消订阅|取消接收/gi,
  /privacy statement|隐私声明|私隱聲明|隐私政策/gi,
  /©\s*\d{4}.*$/gim,
  /Microsoft Corporation, One Microsoft Way.*$/gim,
  /^>.*$/gm,                       // 引用行
  /^\s*-{2,}\s*$/gm,               // 分隔线
];
const ACTION_HINT = /(截止|到期|逾期|期限|付款|发票|签署|确认|回复|报税|续期|deadline|due|invoice|payment|confirm|sign|renew|expire|asap|urgent)/i;
const MONEY_OR_DATE = /(\d[\d,.]*\s*(元|港币|美元|hkd|usd|cny|rmb|%)|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}|\d{1,2}\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))/i;

const ENTITIES = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#x27": "'",
  mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™", "#160": " ", "#xa0": " ",
};

function entityChar(key) {
  if (ENTITIES[key] != null) return ENTITIES[key];
  const hex = /^#x([0-9a-f]+)$/i.exec(key);
  const dec = /^#(\d+)$/.exec(key);
  const cp = hex ? parseInt(hex[1], 16) : dec ? parseInt(dec[1], 10) : NaN;
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return null;
  try { return String.fromCodePoint(cp); } catch { return null; }
}

/** HTML → 纯文本(保留段落换行)。非 HTML 文本原样返回,只做实体解码。
 *  为什么不能只靠 parseMime:很多 2FA 邮件的 `text/plain` 部件里装的就是 HTML,
 *  parseMime 只看 Content-Type,于是标签一路进 snippet → 推送里出现 `<h3> Hi …`。 */
export function htmlToText(input) {
  let s = String(input ?? "");
  if (!/[<&]/.test(s)) return s;
  s = s
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote|section|article|header|footer)>/gi, "\n")
    .replace(/<\/td>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  s = s.replace(/&([a-zA-Z#0-9x]+);/g, (m, key) => entityChar(String(key).toLowerCase()) ?? m);
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]{2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 清洗正文(HTML 去标签 + 空白归一),保留换行 —— 验证码抽取要靠换行判断"同一行"。 */
export function cleanText(input) {
  return htmlToText(input);
}

/** 去掉页脚/退订/隐私声明/引用,压缩空白。 */
export function stripBoilerplate(text) {
  let s = String(text ?? "");
  for (const re of BOILERPLATE) s = s.replace(re, " ");
  return s.replace(/\s+/g, " ").trim();
}

/** 抽「像重点」的句子:含行动词或金额/日期优先,不足时取开头几句。 */
export function keyLines(text, n = 2) {
  const clean = stripBoilerplate(cleanText(text));
  if (!clean) return [];
  const sentences = clean.split(/(?<=[。!?;.!?])\s+|(?<=[。;])(?=[^\s])/)
    .map((s) => s.trim()).filter((s) => s.length >= 6);
  const scored = sentences.map((s, i) => ({
    s,
    // 命中行动词/金额日期 → 优先级高;越靠前越高
    rank: (ACTION_HINT.test(s) ? 2 : 0) + (MONEY_OR_DATE.test(s) ? 1 : 0) + (i === 0 ? 1 : 0),
    i,
  }));
  scored.sort((a, b) => b.rank - a.rank || a.i - b.i);
  return scored.slice(0, n).map((x) => (x.s.length > 140 ? x.s.slice(0, 139) + "…" : x.s));
}

// ---------------------------------------------------------------- 验证码
/** 「验证码」的强关键词(命中即高置信)。 */
const CODE_KEYWORD = /(验证码|驗證碼|校验码|校驗碼|确认码|確認碼|验证代码|动态码|動態碼|安全码|安全碼|一次性密码|一次性密碼|临时密码|臨時密碼|登录码|登入碼|verification\s+(?:code|passcode|pin)|one[\s-]?time\s+(?:password|passcode|code|pin|token)|security\s+code|auth(?:entication)?\s+code|2fa\s+code|sign[\s-]?in\s+code|login\s+code|access\s+code|passcode|\botp\b)/i;
/** 弱关键词:只有一个 "code",要更严格的分数门槛。 */
const CODE_WORD = /\b(?:code|pin|passcode)\b/i;
/** 同一行出现这些词 → 这个数字更可能是编号/金额,不是验证码。 */
const NEG_LINE = /(promo|discount|coupon|voucher|invoice\s*(?:no|number|code)|order\s*(?:no|number)|tracking|postal|zip|reference|serial|batch|account\s*(?:no|number)|优惠|折扣|发票|订单|快递|邮编|编号|单号|批次|账号)/i;

function lineOf(text, index) {
  const start = text.lastIndexOf("\n", index) + 1;
  let end = text.indexOf("\n", index);
  if (end < 0) end = text.length;
  return { line: text.slice(start, end), before: text.slice(Math.max(0, index - 60), index) };
}

/** 给一个数字候选打分;分数 ≥3 才认可是验证码。 */
function scoreCodeCandidate(text, code, index) {
  const { line, before } = lineOf(text, index);
  const ctx = `${before} ${line}`;
  const strong = CODE_KEYWORD.test(ctx);
  const weak = CODE_WORD.test(line);
  let score = 0;
  if (strong) score += 6;
  else if (weak) score += 3;
  else score -= 2;
  if (/^(?:19|20)\d{2}$/.test(code)) score -= 4;                            // 年份
  if (/^(?:19|20)\d{6}$/.test(code)) score -= 5;                            // YYYYMMDD
  if (NEG_LINE.test(line) && !strong) score -= 4;                           // 编号/金额
  if (/[$¥￥€%]\s*$/.test(before)) score -= 4;
  if (/\b(?:USD|HKD|CNY|RMB|EUR)\s*$/i.test(before)) score -= 4;
  if (/\d{1,2}:\d{2}\s*$/.test(before)) score -= 4;                         // 时间
  if (/\b(?:no|no\.|#)\s*$/i.test(before) && !strong) score -= 3;           // 编号前缀
  if (/(?:tel|phone|mobile|fax|电话|手機|手机|傳真|传真)\s*[:：]?\s*$/i.test(before)) score -= 5;
  return score;
}

/** 有效期(分钟):取验证码附近出现的「N 分钟 / N minutes」。 */
function ttlOf(text, index) {
  const win = text.slice(Math.max(0, index - 160), Math.min(text.length, index + 220));
  const m = /(\d{1,3})\s*(?:分钟|分鐘|minutes?|mins?|min(?![a-z]))/i.exec(win);
  return m ? Number(m[1]) : null;
}

/**
 * 从邮件文本里抽验证码。
 * @param {string} text 正文(建议先 cleanText)
 * @param {{ subject?: string }} [opts] 主题也参与匹配(很多 2FA 邮件的主题里直接写着「Your code is …」)
 * @returns {{ code: string, ttlMinutes: number|null, confidence: number } | null}
 */
export function extractCode(text, { subject = "" } = {}) {
  const hay = `${String(subject ?? "")}\n${String(text ?? "")}`;
  if (!hay.trim()) return null;
  let best = null;
  const re = /(\d{4,8})(?!\d)(?!\.\d)(?!,\d{3}(?!\d))/g;
  let m;
  while ((m = re.exec(hay))) {
    const code = m[1];
    const score = scoreCodeCandidate(hay, code, m.index);
    if (score >= 3 && (!best || score > best.score)) {
      best = { code, score, index: m.index };
      if (score >= 11) break;             // 强关键词紧邻,不必再找
    }
  }
  if (!best) {
    // 兜底:有些服务把 6 位码写成「123 456」
    const kw = /(?:验证码|驗證碼|校验码|动态码|安全码|一次性密码|verification\s+(?:code|passcode)|one[\s-]?time\s+(?:password|passcode|code)|security\s+code|code|passcode|\botp\b)/gi.exec(hay);
    if (kw) {
      const after = hay.slice(kw.index, kw.index + 80);
      const sm = /(\d{3})[ \u00a0-](\d{3})(?!\d)/.exec(after);
      if (sm && !NEG_LINE.test(after)) best = { code: sm[1] + sm[2], score: 5, index: kw.index + sm.index };
    }
  }
  if (!best) return null;
  return { code: best.code, ttlMinutes: ttlOf(hay, best.index), confidence: best.score };
}

/** 取一封邮件的验证码:优先用入库时抽好的 `otp`(老数据没有,再从主题+snippet 现算)。 */
export function codeOf(msg = {}) {
  if (msg?.otp) {
    // 库行是 otp_ttl(列名),同步/测试传的是 otpTtl(驼峰) —— 两种都认
    const ttl = Number(msg.otp_ttl ?? msg.otpTtl);
    return { code: String(msg.otp), ttlMinutes: Number.isFinite(ttl) ? ttl : null, confidence: 9 };
  }
  return extractCode(`${msg?.subject ?? ""}\n${msg?.snippet ?? ""}`, { subject: msg?.subject ?? "" });
}

/** 通知里那一行「🔑 验证码 123456(30 分钟内有效)」;没有验证码返回空串。 */
export function codeLine(msg = {}) {
  const hit = codeOf(msg);
  if (!hit?.code) return "";
  const ttl = Number(hit.ttlMinutes);
  return `🔑 验证码 ${hit.code}${Number.isFinite(ttl) && ttl > 0 ? `(${ttl} 分钟内有效)` : ""}`;
}

/** 一封邮件 → 1–2 句摘要。 */
export function summarizeMessage(msg = {}) {
  const llm = String(msg.llm_summary ?? "").trim();
  const keys = keyLines(llm || msg.snippet || "", 2);
  const att = msg.hasAttachment ? "（含附件）" : "";
  if (!keys.length) {
    // 没有正文可看时,明确标注出来,避免读者以为"就这些内容"
    return msg.subject ? `【${msg.subject}】(无正文预览)${att}` : `(无内容)${att}`;
  }
  const head = msg.subject ? `【${msg.subject}】 ` : "";
  return `${head}${keys.join(" ")}${att}`;
}

/** 把「低分邮件」合成一条日报式文本。
 *  includeCodes=false 时不显示验证码(用户可以把「推送里显示验证码」关掉)。 */
export function dailyDigest(items = [], { limit = 5, includeCodes = true } = {}) {
  const shown = items.slice(0, limit);
  const lines = shown.map((it) => {
    const m = it.row ?? it;
    const from = (m.from ?? "").replace(/<[^>]*>/, "").trim().slice(0, 24) || "未知发件人";
    const code = includeCodes && codeOf(m)?.code ? `  🔑 ${codeOf(m).code}` : "";
    return `· ${(m.subject ?? "(无主题)").slice(0, 60)} — ${from}${code}`;
  });
  if (items.length > shown.length) lines.push(`…另有 ${items.length - shown.length} 封`);
  return lines.join("\n");
}

/** 通知文本组装(供 notify.js 使用)。 */
export function formatSummary(msg, score) {
  const base = summarizeMessage(msg);
  return score?.score >= 60 ? `⚡ ${base}` : base;
}
