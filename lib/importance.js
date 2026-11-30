// lib/importance.js — 规则驱动的「重要性」评分(M3)。
//
// 为什么需要:用户要的是「**重要**信息 summary」。收件箱里营销/月报占比很高,
// 不加评分就会变成噪音。评分必须**确定性、可解释、可配置**(不用 LLM,零成本)。
//
// 输出 0–100 与 reasons[],调用方据阈值决定「立即推」还是「合并进日报」。

const CODE_WORDS = ["验证码", "一次性代码", "安全代码", "校验码", "驗證碼",
  "security code", "one-time code", "one time code", "verification code", "otp", "passcode"];
const ACTION_WORDS = ["截止", "到期", "逾期", "发票", "付款", "付款通知", "请回复", "请确认", "签署", "签名",
  "年结", "年結", "审计", "審計", "报税", "報稅", "续期", "續期", "期限",
  // 商务往来(2026-10-16 补):实测一封标题「报价单」的邮件得 0 分才进日报 —— 词表覆盖不足。
  "报价", "報價", "询价", "詢價", "议价", "訂單", "订单", "合同", "合约", "合約", "协议", "協議",
  "对账", "對賬", "账单", "帳單", "应收", "應收", "应付", "應付", "采购", "採購", "供货", "供貨",
  "发货", "發貨", "物流", "提单", "提單", "报关", "報關", "清关", "清關", "验收", "驗收",
  "deadline", "due", "due date", "invoice", "payment", "remittance", "action required",
  "quotation", "quote", "purchase order", "p/o", "contract", "statement of account",
  "urgent", "asap", "please confirm", "please sign", "signature required", "renewal", "expires", "expiry"];
const PROMO_WORDS = ["unsubscribe", "退订", "取消订阅", "营销", "營銷", "优惠", "優惠", "折扣", "促销", "推廣", "推广",
  "newsletter", "订阅", "電子報", "电子报", "% off", "limited time", "广告", "廣告", "webinar", "eDM"];

const has = (text, words) => words.some((w) => text.includes(w));

/** 规则匹配:tags.rules 里 {name, from?, subject?, tag?} → 命中的标签名(M4 的标签引擎也复用)。 */
export function matchRules(rules = [], msg = {}) {
  const from = String(msg.from ?? "").toLowerCase();
  const subject = String(msg.subject ?? "").toLowerCase();
  const out = [];
  for (const r of rules) {
    if (!r) continue;
    if (r.from && !from.includes(String(r.from).toLowerCase())) continue;
    if (r.subject && !subject.includes(String(r.subject).toLowerCase())) continue;
    const name = String(r.tag ?? r.name ?? "").trim();
    if (name) out.push(name);
  }
  return out;
}

/** 营销/批量邮件特征(这类永远不该"立即推")。 */
export function isPromotional(msg = {}) {
  const hay = `${msg.subject ?? ""}\n${msg.snippet ?? ""}\n${msg.from ?? ""}`.toLowerCase();
  return has(hay, PROMO_WORDS);
}

/**
 * 评分。确定性规则,便于测试与解释。
 * @returns { score: 0..100, reasons: string[], promo: boolean, tags: string[] }
 */
export function scoreMessage(msg = {}, { rules = [], knownDomains = [] } = {}) {
  const subject = String(msg.subject ?? "").toLowerCase();
  const snippet = String(msg.snippet ?? "").toLowerCase();
  const from = String(msg.from ?? "").toLowerCase();
  const hay = `${subject}\n${snippet}`;
  const reasons = [];
  let score = 0;

  // 验证码/安全代码单独就应越过阈值(默认 60):10 分钟有效的东西进日报毫无意义
  const codeHit = has(hay, CODE_WORDS);
  if (codeHit) { score += 70; reasons.push("含验证码/安全代码(时效性强)"); }
  // 正文里已抽出验证码(store.otp):关键词可能只写在主题之外的地方,或根本没用词表里的说法
  if (msg.otp && !codeHit) { score += 70; reasons.push(`已抽取验证码(${msg.otp})`); }
  if (has(hay, ACTION_WORDS)) { score += 25; reasons.push("含行动词(截止/付款/签署…)"); }
  if (msg.hasAttachment) { score += 10; reasons.push("带附件"); }

  const tags = matchRules(rules, msg);
  if (tags.length) { score += 20; reasons.push(`命中规则标签 ${tags.join("/")}`); }

  if (knownDomains.length && knownDomains.some((d) => from.includes(String(d).toLowerCase()))) {
    score += 15; reasons.push("来自已知域名");
  }

  const promo = isPromotional(msg);
  if (promo) { score = Math.min(score, 20); reasons.push("疑似营销/批量邮件(压到 20 以下)"); }
  // 抽到了验证码就是时效性邮件,营销压制也不能让它掉进日报(用户 2026-11-26 的明确诉求)
  if (msg.otp && score < 80) { score = 80; reasons.push("含验证码 → 强制即时通知"); }

  return { score: Math.max(0, Math.min(100, score)), reasons, promo, tags };
}

/** 批量评分,方便调用方一次算完。 */
export function scoreAll(items = [], opts = {}) {
  return items.map((it) => ({ item: it, ...scoreMessage(it.row ?? it, opts) }));
}
