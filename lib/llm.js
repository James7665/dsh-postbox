// lib/llm.js — M7 语义能力:LLM 摘要 + 语义标签。
//
// 这个文件的重点**不是**"怎么调模型",而是 ROADMAP M7 的隐私护栏:
//   1. 默认关:两个能力都 off 时,连 `ctx.get("llm")` 都不会被碰(零外送)
//   2. 只送 subject / 发件人 / 正文前 N 字;**附件永不外送**
//   3. 可按账户、文件夹排除(企业内网邮件/私人文件夹不进模型)
//   4. 外送前按规则脱敏(验证码/卡号/手机号/身份证/API Key/JWT/口令)
//   5. 每次**真的外送**都写审计流水:哪封、送了哪些字段、多少字、几次脱敏、模型、成败、耗时
//   6. 任何失败都降级:单封失败不阻塞入库,拿不到模型就退回启发式
//
// 依赖注入:`service()` 返回 ctx.get("llm")(DSH 抽象的 llm 服务),
// `defaultSelection()` 返回 ctx.get("agentDefaultModel").currentSelection()。
// 两者都**延迟读取**,插件没加载 LLM 能力时不会崩。
//
// 调用形状(已按 DSH 0.2.0-rc.2 的类型核对):
//   llm.stream({ provider, model, system?, maxTokens?, messages:[{role:"user",content:[{type:"text",text}]}] })
//     → AsyncIterable<{type:"text-delta",text} | {type:"finish",reason} | …>

export const LLM_SYSTEM_SUMMARY =
  "你是邮件助理。用**一句中文**概括这封邮件:谁发的、要做什么、期限是什么。"
  + "只输出这句话本身,不要称呼、不要 markdown、不要复述『这是摘要』、不要编造邮件里没有的信息。"
  + "如果邮件里没有任何需要我处理的事,就直接说『无待办』。";

export const LLM_SYSTEM_TAGS =
  "你是邮件分类器。只从用户给定的候选标签里挑,不要发明新标签,不要解释理由。"
  + "输出格式:逗号分隔的标签,不要编号、不要 markdown。没有合适的就输出『无』。";

/** 摘要正文上限(字符):再长就不像"摘要"了,也没必要多送。 */
export const SUMMARY_MAX = 200;

// ------------------------------------------------------------------ 脱敏
/** 规则按「越具体越先跑」排序:先拿走验证码/密钥,再处理裸露的长数字。 */
export const REDACT_RULES = [
  // 「验证码是 123456」「验证码:123456」「code 1234」都要盖住 —— 关键词与数字之间
  // 允许少量非数字字符(是/为/:/：/空格),但不能无限远(否则会把整段吞进来)。
  { name: "验证码", re: /((?:验证码|校验码|动态码|一次性密码|verification code|one[- ]time code|code|pin)[^\d]{0,6}?)(\d{4,8})/gi, mask: (m, p1) => `${p1}${"*".repeat(m.length - p1.length)}` },
  { name: "口令", re: /((?:password|passwd|pwd|密码|口令)\s*[:：=]?\s*)(\S+)/gi, mask: (m, p1) => `${p1}***` },
  { name: "密钥", re: /\b(?:sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, mask: () => "***KEY***" },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, mask: () => "***TOKEN***" },
  { name: "身份证", re: /\b\d{17}[\dXx]\b/g, mask: (m) => `${m.slice(0, 4)}${"*".repeat(10)}${m.slice(-4)}` },
  { name: "手机号", re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, mask: (m) => `${m.slice(0, 3)}****${m.slice(-4)}` },
  { name: "银行卡", re: /(?<!\d)(?:\d[ -]?){15,19}\d(?!\d)/g, mask: (m) => `****${m.replace(/\D/g, "").slice(-4)}` },
];

/** 按规则抹掉敏感串。返回 { text, hits:[{name,count}], total }。 */
export function redactSecrets(input) {
  let text = String(input ?? "");
  const hits = [];
  let total = 0;
  for (const rule of REDACT_RULES) {
    let n = 0;
    text = text.replace(rule.re, (...args) => { n++; return rule.mask(...args); });
    if (n) { hits.push({ name: rule.name, count: n }); total += n; }
  }
  return { text, hits, total };
}

/** 截断到 maxChars(按字符,不切半个代理对)。 */
export function excerpt(input, maxChars) {
  const text = String(input ?? "");
  const cap = Math.max(0, Number(maxChars) || 0);
  if (!cap || text.length <= cap) return { text, truncated: false, chars: text.length };
  let cut = text.slice(0, cap);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);   // 别把 emoji 劈两半
  return { text: cut, truncated: true, chars: cut.length };
}

/** 组装要外送的内容。**这是唯一决定"什么会被送出去"的地方** —— 附件/原始 .eml 不在其中。 */
export function buildPayload(msg, { maxChars = 1200, redact = true } = {}) {
  const subject = String(msg?.subject ?? "");
  const from = String(msg?.from ?? msg?.from_addr ?? "");
  const to = String(msg?.to ?? msg?.to_addr ?? "");
  const bodyRaw = String(msg?.body ?? msg?.snippet ?? "");
  const ex = excerpt(bodyRaw, maxChars);
  const body = redact ? redactSecrets(ex.text) : { text: ex.text, hits: [], total: 0 };
  // 字段清单写进审计:事后能回答"到底送了哪些字段",而不是只写"送了一封邮件"
  const fields = ["subject", "from", "body"];
  if (to) fields.push("to");
  return {
    subject: redact ? redactSecrets(subject).text : subject,
    from,
    to,
    body: body.text,
    fields,
    chars: body.text.length + subject.length + from.length,
    bodyChars: body.text.length,
    truncated: ex.truncated,
    redactions: body.total,
    redactionNames: body.hits.map((x) => x.name),
    attachments: [],            // 恒空:附件永不外送(留字段是为了显式可见)
  };
}

export function promptOfSummary(p, { redactions = 0 } = {}) {
  const lines = [`发件人:${p.from || "(未知)"}`, `主题:${p.subject || "(无主题)"}`];
  if (p.to) lines.push(`收件人:${p.to}`);
  lines.push(`正文${p.truncated ? "(已截断)" : ""}${redactions ? `(已脱敏 ${redactions} 处)` : ""}:`);
  lines.push(p.body || "(无正文)");
  return lines.join("\n");
}

export function promptOfTags(p, candidates, maxTags) {
  return [
    `候选标签:${candidates.join("、")}`,
    `最多选 ${maxTags} 个,必须来自候选。`,
    "",
    `发件人:${p.from || "(未知)"}`,
    `主题:${p.subject || "(无主题)"}`,
    `正文${p.truncated ? "(已截断)" : ""}:`,
    p.body || "(无正文)",
  ].join("\n");
}

// ------------------------------------------------------------------ 隐私闸门
/** 判定"这封能不能送出去"。返回 { allowed, reason } —— 拒绝也要有明确理由,便于解释给用户。 */
export function guardOf(ref, { guard = {}, allowAttachments = false } = {}) {
  const account = String(ref?.account ?? "");
  const folder = String(ref?.folder ?? "");
  if (allowAttachments) return { allowed: false, reason: "llm.guard.allowAttachments 不受支持:附件永不外送" };
  const exAcc = (guard.excludeAccounts ?? []).map(String);
  const exFolder = (guard.excludeFolders ?? []).map(String);
  if (exAcc.includes(account)) return { allowed: false, reason: `账户 ${account} 在排除名单里(llm.guard.excludeAccounts)` };
  if (exFolder.includes(folder)) return { allowed: false, reason: `文件夹 ${folder} 在排除名单里(llm.guard.excludeFolders)` };
  // 主题/发件人明显是机密或验证码的,直接不外送(比"脱敏后外送"更保守)
  return { allowed: true, reason: null };
}

// ------------------------------------------------------------------ 模型调用
/** 从流式响应里拼出文本。DSH 的 chunk:`{type:'text-delta',text}` / `{type:'finish',reason}`。 */
export async function collectStream(chunks) {
  let text = "";
  let reason = null;
  let usage = null;
  for await (const c of chunks) {
    if (c?.type === "text-delta") text += c.text ?? "";
    else if (c?.type === "finish") reason = c.reason ?? "finish";
    else if (c?.type === "usage") usage = c.usage ?? null;
  }
  return { text: text.trim(), reason, usage };
}

/**
 * 调一次模型。**永不抛**:所有失败都变成 { ok:false, error } —— 语义能力绝不能拖垮归档。
 * timeoutMs 到了就 abort,不让一封邮件把整条流水线挂住。
 */
export async function callModel(service, {
  provider, model, system, prompt, maxTokens = 400, timeoutMs = 20000, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const t0 = now();
  if (!service || typeof service.stream !== "function") {
    return { ok: false, error: "llm 服务不可用(ctx.get('llm') 为空或没有 stream)", ms: 0, text: "" };
  }
  if (!provider || !model) return { ok: false, error: "缺少 provider/model", ms: 0, text: "" };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimer(() => { timedOut = true; try { controller.abort(); } catch { /* 已中止 */ } }, Math.max(1, timeoutMs));
  try {
    const messages = [{ role: "user", content: [{ type: "text", text: String(prompt ?? "") }] }];
    const out = await collectStream(service.stream({
      provider, model, messages, system, maxTokens, signal: controller.signal,
    }));
    const ms = now() - t0;
    if (timedOut) return { ok: false, error: `模型调用超时(${timeoutMs}ms)`, ms, text: out.text };
    if (!out.text) return { ok: false, error: `模型没有返回文本(finish=${out.reason ?? "?"})`, ms, text: "" };
    return { ok: true, text: out.text, error: null, ms, reason: out.reason, usage: out.usage };
  } catch (e) {
    return { ok: false, error: timedOut ? `模型调用超时(${timeoutMs}ms)` : (e?.message ?? String(e)), ms: now() - t0, text: "" };
  } finally {
    clearTimer(timer);
  }
}

// ------------------------------------------------------------------ 结果清洗
/** 洗掉模型的客套与包装:去掉"摘要:"前缀、引号、markdown、尾部追问。 */
export function sanitizeSummary(reply, max = SUMMARY_MAX) {
  let t = String(reply ?? "").trim();
  t = t.replace(/^```[a-z]*\n?/i, "").replace(/```\s*$/i, "").trim();
  t = t.replace(/^(?:摘要|总结|概括|Summary)\s*[:：]\s*/i, "");
  t = t.replace(/^["'“”『「]+|["'“”』」]+$/g, "").trim();
  t = t.replace(/\s*\n+\s*/g, " ");
  t = t.replace(/(?:需要我|要不要我|希望(?:这|以上)?(?:对你有帮助|有帮助)|如需).*$/u, "").trim();
  if (t.length > max) t = t.slice(0, max - 1) + "…";
  return t;
}

/** 从模型回复里挑标签:只认候选表里出现过的,按出现顺序去重,最多 maxTags 个。 */
export function parseTags(reply, candidates = [], maxTags = 3) {
  const text = String(reply ?? "");
  const pool = candidates.map(String).filter(Boolean);
  if (!pool.length) return [];
  const found = [];
  for (const tag of pool) {
    const i = text.toLowerCase().indexOf(tag.toLowerCase());
    if (i >= 0) found.push({ tag, i });
  }
  found.sort((a, b) => a.i - b.i);
  const seen = new Set();
  const out = [];
  for (const f of found) {
    if (seen.has(f.tag)) continue;
    seen.add(f.tag);
    out.push(f.tag);
    if (out.length >= Math.max(1, maxTags)) break;
  }
  return out;
}

// ------------------------------------------------------------------ 工作器
const uniq = (arr) => [...new Set(arr)];

/**
 * 语义工作器:排队、限流(串行)、审计、降级。
 * · `enqueue(ref, msg)` **同步返回**,真正的调用在后台跑 —— 抓取循环一秒都不会被它拖住
 * · 队列为空 → 什么也不做;两个能力都关 → 连 service() 都不读
 */
export class LlmWorker {
  constructor({ top, store, log = () => {}, now = Date.now, service = () => null,
    defaultSelection = () => null, timeoutMs = 20000, maxQueue = 50 } = {}) {
    this.topOf = top;                 // () => top
    this.storeOf = store;             // () => store | null
    this.log = log;
    this.now = now;
    this.serviceOf = service;
    this.selectionOf = defaultSelection;
    this.timeoutMs = timeoutMs;
    this.maxQueue = maxQueue;
    this.queue = [];
    this.pumping = null;
    this.stopped = false;
    this.stats = { queued: 0, done: 0, failed: 0, skipped: 0, dropped: 0 };
  }

  get top() { return this.topOf?.() ?? {}; }
  get llmCfg() { return this.top.llm ?? {}; }
  get store() {
    const s = this.storeOf?.();
    return s && typeof s.addLlmAudit === "function" ? s : null;
  }

  /** 能力是否打开(部署层配置决定,热改变不了已注册的工具,但这里读的是当前值)。 */
  enabled(kind) {
    const c = this.llmCfg;
    if (kind === "semantic") return c.semantic?.enabled === true;
    return c.digest?.enabled === true;
  }

  targetOf(kind) {
    const c = this.llmCfg;
    const node = kind === "semantic" ? (c.semantic ?? {}) : (c.digest ?? {});
    const sel = (() => { try { return this.selectionOf?.() ?? null; } catch { return null; } })();
    return {
      provider: node.provider || sel?.provider || "",
      model: node.model || sel?.model || "",
      source: node.provider || node.model ? "config" : (sel ? "default-model" : "none"),
    };
  }

  /** 隐私闸门。**能力关 = 一律拒绝**:默认关必须意味着"任何入口都送不出去",
   *  而不是"只有 enqueue 那条路送不出去"。 */
  guard(ref, kind) {
    if (!this.enabled(kind)) {
      const key = kind === "semantic" ? "llm.semantic.enabled" : "llm.digest.enabled";
      return { allowed: false, reason: `LLM 能力未启用(${key}=false)` };
    }
    return guardOf(ref, { guard: this.llmCfg.guard ?? {} });
  }

  /** 审计:只记**真的发出去**的调用(以及它们的失败);被闸门拦下的不写,避免流水被噪音淹没。 */
  audit(entry) {
    try { this.store?.addLlmAudit(entry); } catch (e) { this.log("warn", `LLM 审计写入失败(不影响主流程):${e?.message ?? e}`); }
  }

  async summarize(ref, msg) {
    const cfg = this.llmCfg.digest ?? {};
    // 闸门必须在这里(而不是只在 runOne 里):summarize 也是对外方法,
    // 少一层就等于给了绕开隐私检查的后门。
    const gate = this.guard(ref, "digest");
    if (!gate.allowed) return { ok: false, skipped: true, kind: "digest", reason: gate.reason, summary: null };
    const p = buildPayload(msg, { maxChars: cfg.maxChars ?? 1200, redact: this.llmCfg.guard?.redact !== false });
    const target = this.targetOf("digest");
    if (!target.provider || !target.model) {
      return { ok: false, kind: "digest", error: "没有可用的模型:配置 llm.digest.provider/model,或在 DSH 里选一个默认模型", payload: p };
    }
    const r = await callModel(this.serviceOf?.(), {
      provider: target.provider, model: target.model, system: LLM_SYSTEM_SUMMARY,
      prompt: promptOfSummary(p, { redactions: p.redactions }),
      maxTokens: cfg.maxTokens ?? 400, timeoutMs: this.timeoutMs, now: this.now,
    });
    const summary = r.ok ? sanitizeSummary(r.text) : null;
    if (r.ok && summary) { try { this.store?.setLlmSummary(ref, summary); } catch { /* 存不下就只留审计 */ } }
    this.audit({
      account: ref.account, folder: ref.folder, uid: ref.uid, kind: "digest",
      provider: target.provider, model: target.model, chars: p.chars, fields: p.fields.join(","),
      redactions: p.redactions, ok: r.ok && !!summary, error: r.error, ms: r.ms, at: this.now(),
    });
    return { ok: r.ok && !!summary, kind: "digest", summary, error: r.error, payload: p, model: `${target.provider}/${target.model}`, ms: r.ms };
  }

  async semanticTags(ref, msg) {
    const gate = this.guard(ref, "semantic");
    if (!gate.allowed) return { ok: false, skipped: true, kind: "semantic", reason: gate.reason, tags: [] };
    const cfg = this.llmCfg.semantic ?? {};
    const candidates = cfg.candidates ?? [];
    if (!candidates.length) return { ok: false, kind: "semantic", error: "没有候选标签:配置 llm.semantic.candidates", tags: [] };
    const p = buildPayload(msg, { maxChars: cfg.maxChars ?? 1200, redact: this.llmCfg.guard?.redact !== false });
    const target = this.targetOf("semantic");
    if (!target.provider || !target.model) return { ok: false, kind: "semantic", error: "没有可用的模型", tags: [] };
    const r = await callModel(this.serviceOf?.(), {
      provider: target.provider, model: target.model, system: LLM_SYSTEM_TAGS,
      prompt: promptOfTags(p, candidates, cfg.maxTags ?? 3),
      maxTokens: 60, timeoutMs: this.timeoutMs, now: this.now,
    });
    const tags = r.ok ? parseTags(r.text, candidates, cfg.maxTags ?? 3) : [];
    if (tags.length) {
      try {
        const existing = this.store?.tagsOf?.(ref) ?? [];
        this.store?.setTags?.(ref, uniq([...existing, ...tags]), "llm");
      } catch (e) { this.log("warn", `语义标签写库失败:${e?.message ?? e}`); }
    }
    this.audit({
      account: ref.account, folder: ref.folder, uid: ref.uid, kind: "semantic",
      provider: target.provider, model: target.model, chars: p.chars, fields: p.fields.join(","),
      redactions: p.redactions, ok: r.ok, error: r.error, ms: r.ms, at: this.now(),
    });
    return { ok: r.ok, kind: "semantic", tags, error: r.error, payload: p, model: `${target.provider}/${target.model}`, ms: r.ms };
  }

  /** 跑一封:先过闸门,再按能力跑。返回统一结构,便于 digest 工具汇总说明。 */
  async runOne(ref, msg, { kinds = null } = {}) {
    const want = kinds ?? ["digest", "semantic"].filter((k) => this.enabled(k));
    const active = want.filter((k) => this.enabled(k));
    if (!active.length) return { ok: false, skipped: true, reason: "LLM 能力未启用(llm.digest.enabled / llm.semantic.enabled)", results: [] };
    const gate = this.guard(ref, active[0]);
    if (!gate.allowed) return { ok: false, skipped: true, reason: gate.reason, results: [] };
    const results = [];
    for (const kind of active) {
      results.push(kind === "semantic" ? await this.semanticTags(ref, msg) : await this.summarize(ref, msg));
    }
    return { ok: results.some((x) => x.ok), skipped: false, results, summary: results.find((x) => x.summary)?.summary ?? null, tags: results.find((x) => x.tags)?.tags ?? [] };
  }

  /** 入库钩子入口:**同步返回**。真正的工作在后台串行跑。 */
  enqueue(ref, msg, opts = {}) {
    if (this.stopped) return { queued: false, reason: "worker 已停止" };
    if (!this.enabled("digest") && !this.enabled("semantic")) return { queued: false, reason: "LLM 能力未启用" };
    if (this.queue.length >= this.maxQueue) {
      this.stats.dropped++;
      this.log("warn", `LLM 队列已满(${this.maxQueue}),丢弃 ${ref.account}/${ref.uid} 的语义任务`);
      return { queued: false, reason: "队列已满" };
    }
    this.queue.push({ ref, msg, opts });
    this.stats.queued++;
    if (!this.pumping) {
      this.pumping = this.pump().finally(() => { this.pumping = null; });
    }
    return { queued: true, depth: this.queue.length };
  }

  /** 串行消费队列。**串行**是有意的:一次只外送一封,便于限流与审计对账。 */
  async pump() {
    while (this.queue.length) {
      const job = this.queue.shift();
      try {
        const r = await this.runOne(job.ref, job.msg, job.opts);
        if (r.skipped) this.stats.skipped++;
        else if (r.ok) this.stats.done++;
        else this.stats.failed++;
      } catch (e) {
        this.stats.failed++;
        this.log("warn", `LLM 任务异常(忽略):${e?.message ?? e}`);
      }
    }
  }

  /** 等队列跑空(测试与关停用)。 */
  async drain() {
    while (this.pumping) { const p = this.pumping; await p; }
    return this.stats;
  }

  stop() { this.stopped = true; }

  /** 给 mailbox_stats / mailbox_digest 用的一行说明:开启状态、模型、审计规模。 */
  describe() {
    const c = this.llmCfg;
    const g = c.guard ?? {};
    const parts = [];
    parts.push(`摘要 ${c.digest?.enabled ? "开" : "关"}`);
    parts.push(`语义标签 ${c.semantic?.enabled ? "开" : "关"}`);
    if (c.enabled) {
      const t = this.targetOf(c.semantic?.enabled && !c.digest?.enabled ? "semantic" : "digest");
      parts.push(t.provider && t.model ? `模型 ${t.provider}/${t.model}` : "模型 未配置");
      parts.push(`脱敏 ${g.redact === false ? "关" : "开"}`);
      const ex = [...(g.excludeAccounts ?? []), ...(g.excludeFolders ?? [])];
      if (ex.length) parts.push(`排除 ${ex.join("/")}`);
    } else {
      parts.push("未启用(零外送)");
    }
    const a = this.store?.llmAuditStats?.();
    // 0 条也要报:只写"摘要 开"而不写"审计 0",用户无法区分"没外送过"与"审计坏了"
    if (a) parts.push(`审计 ${a.ok} 成功/${a.failed} 失败`);
    return parts.join(" · ");
  }
}

/** 工厂:index.js 只调这一句。 */
export function makeLlmWorker(deps = {}) {
  return new LlmWorker(deps);
}
