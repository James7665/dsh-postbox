// test/llm.test.mjs — M7 语义能力:脱敏、外送边界、隐私闸门、审计、降级。
//
// 这是**隐私护栏**的验收:每条断言都在回答 ROADMAP 里的那一句
// "默认关 + 只送必要字段 + 可解释"。全程离线:真 store + 假 llm 服务。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, modeFlags } from "../lib/store.js";
import {
  LlmWorker, makeLlmWorker, redactSecrets, excerpt, buildPayload, promptOfSummary, promptOfTags,
  guardOf, callModel, collectStream, sanitizeSummary, parseTags, REDACT_RULES,
  LLM_SYSTEM_SUMMARY, LLM_SYSTEM_TAGS, SUMMARY_MAX,
} from "../lib/llm.js";

export const title = "M7 LLM 语义(脱敏/隐私闸门/审计/降级)";

function tempDir() {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-llm-")); }
  catch {
    const p = path.join(process.cwd(), ".tmp-llm");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, "llm-"));
  }
}
const cleanup = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 尽力 */ } };

const ACC = "a@outlook.com";
const REF = { account: ACC, folder: "INBOX", uid: 5 };

/** 假 llm 服务:按脚本 yield chunk,或直接抛错/永久挂住。 */
function fakeService(script = {}) {
  const calls = [];
  return {
    calls,
    stream(req) {
      calls.push(req);
      if (script.throw) throw new Error(script.throw);
      return (async function* () {
        // hang:模拟"卡住但对 abort 有反应"的真实适配器(真的把 signal 当耳旁风的实现不存在,
        // 而且那样会让测试进程留一个永不 settle 的 await)
        if (script.hang) {
          await new Promise((_, reject) => {
            const sig = req.signal;
            if (!sig) return;
            if (sig.aborted) return reject(new Error("aborted"));
            sig.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
          return;
        }
        for (const t of script.deltas ?? [script.text ?? "摘要"]) yield { type: "text-delta", text: t };
        if (script.noFinish !== true) yield { type: "finish", reason: script.reason ?? "stop" };
      })();
    },
  };
}

function topOf(llm = {}, extra = {}) {
  return {
    accounts: [{ email: ACC, alias: ACC, defaultFolder: "INBOX", folders: ["INBOX"] }],
    archive: { mode: "full" },
    llm: {
      enabled: false,
      digest: { enabled: false, provider: "fake", model: "fake-model", maxChars: 1200, maxPerRun: 5 },
      semantic: { enabled: false, provider: "fake", model: "fake-model", candidates: [], maxTags: 2, maxChars: 1200 },
      guard: { redact: true, excludeAccounts: [], excludeFolders: [], allowAttachments: false },
      ...llm,
    },
    ...extra,
  };
}

export async function run(h) {
  // ================================================================ 脱敏
  {
    const r1 = redactSecrets("您的验证码是 123456,10 分钟内有效。");
    h.check("脱敏:验证码被打码", r1.text.includes("******") && !r1.text.includes("123456"), r1.text);
    h.eq("脱敏:验证码计数", r1.total, 1);
    h.eq("脱敏:规则名", r1.hits[0].name, "验证码");

    const r2 = redactSecrets("密码: hunter2 请勿外传");
    h.check("脱敏:口令被打掉", !r2.text.includes("hunter2") && /密码[:：]\s*\*\*\*/.test(r2.text), r2.text);

    const r3 = redactSecrets("card 4111 1111 1111 1111 ok");
    h.check("脱敏:卡号只留后四位", !r3.text.includes("4111 1111 1111 1111") && r3.text.includes("1111"), r3.text);

    const r4 = redactSecrets("手机 13812345678,身份证 310101199001011234");
    h.check("脱敏:手机号", !r4.text.includes("13812345678") && r4.text.includes("138****5678"), r4.text);
    h.check("脱敏:身份证", !r4.text.includes("310101199001011234"), r4.text);
    h.eq("脱敏:两条规则都命中", r4.total, 2);

    const r5 = redactSecrets("key sk-abcdefghijklmnopqrstuvwx and eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJ");
    h.check("脱敏:API Key", !r5.text.includes("sk-abcdefghij"), r5.text);
    h.check("脱敏:JWT", !r5.text.includes("eyJhbGciOiJI."), r5.text);

    const clean = "请把 11 月的对账单发我,谢谢。";
    const r6 = redactSecrets(clean);
    h.eq("脱敏:正常句子不动", r6.text, clean);
    h.eq("脱敏:正常句子 0 命中", r6.total, 0);
    h.check("脱敏:规则表非空且都有名字", REDACT_RULES.length >= 6 && REDACT_RULES.every((x) => x.name && x.re));
  }

  // ================================================================ 截断与外送边界
  {
    const long = "甲".repeat(5000);
    const ex = excerpt(long, 100);
    h.eq("截断:字符数", ex.chars, 100);
    h.eq("截断:标记", ex.truncated, true);
    h.eq("截断:短文本不动", excerpt("短", 100).truncated, false);
    // 别把 emoji 劈成半个代理对
    const emoji = "😀".repeat(10);
    h.eq("截断:不劈 emoji", excerpt(emoji, 3).text.length % 2, 0);

    const payload = buildPayload({
      subject: "验证码 654321", from: "no-reply@bank.com", to: "me@x.com",
      body: "您的验证码是 654321,卡号 4111111111111111。".repeat(200),
      attachments: [{ filename: "对账单.pdf", text: "附件里的机密内容" }],
    }, { maxChars: 300, redact: true });

    h.eq("外送字段:没有附件", payload.attachments, []);
    h.check("外送字段:正文被截断", payload.truncated && payload.bodyChars <= 300);
    h.check("外送字段:正文已脱敏", !payload.body.includes("654321"), payload.body.slice(0, 60));
    h.check("外送字段:主题也脱敏", !payload.subject.includes("654321"), payload.subject);
    h.eq("外送字段:清单", payload.fields.join(","), "subject,from,body,to");
    h.check("外送字段:绝不包含附件文本", !JSON.stringify(payload).includes("附件里的机密内容"));
    h.check("外送字段:记录脱敏处数", payload.redactions >= 2, String(payload.redactions));
    // 关掉脱敏时如实不脱(由配置负责,不是偷偷改行为)
    const raw = buildPayload({ subject: "s", from: "f", body: "验证码 123456" }, { maxChars: 100, redact: false });
    h.check("外送字段:redact=false 时不脱敏", raw.body.includes("123456"));

    const prompt = promptOfSummary(payload, { redactions: payload.redactions });
    h.check("prompt:带发件人与主题", prompt.includes("no-reply@bank.com") && prompt.includes("主题:"));
    h.check("prompt:标注脱敏处数", /已脱敏 \d+ 处/.test(prompt), prompt.slice(0, 120));
    const tp = promptOfTags(payload, ["财务", "验证码"], 2);
    h.check("prompt:标签 prompt 给出候选与上限", tp.includes("财务、验证码") && tp.includes("最多选 2 个"));
  }

  // ================================================================ 隐私闸门
  {
    h.eq("闸门:默认放行", guardOf(REF, { guard: {} }).allowed, true);
    const exAcc = guardOf(REF, { guard: { excludeAccounts: [ACC] } });
    h.eq("闸门:排除账户 → 拒绝", exAcc.allowed, false);
    h.check("闸门:拒绝理由可读", exAcc.reason.includes("排除名单"), exAcc.reason);
    h.eq("闸门:排除文件夹 → 拒绝", guardOf(REF, { guard: { excludeFolders: ["INBOX"] } }).allowed, false);
    h.eq("闸门:别的账户不受影响", guardOf({ ...REF, account: "b@x.com" }, { guard: { excludeAccounts: [ACC] } }).allowed, true);
    const att = guardOf(REF, { allowAttachments: true });
    h.eq("闸门:附件永不外送(即使显式打开)", att.allowed, false);
    h.check("闸门:附件理由明确", /附件永不外送/.test(att.reason), att.reason);
  }

  // ================================================================ callModel
  {
    const svc = fakeService({ deltas: ["需要", "在周五前", "提供流水。"] });
    const r = await callModel(svc, { provider: "p", model: "m", system: LLM_SYSTEM_SUMMARY, prompt: "hi" });
    h.eq("callModel:成功", r.ok, true);
    h.eq("callModel:文本拼接", r.text, "需要在周五前提供流水。");
    h.check("callModel:system 传下去", svc.calls[0].system === LLM_SYSTEM_SUMMARY);
    h.eq("callModel:消息形状(content blocks)", svc.calls[0].messages[0].content[0].type, "text");
    h.eq("callModel:maxTokens 默认", svc.calls[0].maxTokens, 400);
    h.check("callModel:带 signal", svc.calls[0].signal instanceof AbortSignal);

    h.eq("callModel:没有服务 → 失败不抛", (await callModel(null, { provider: "p", model: "m", prompt: "x" })).ok, false);
    h.check("callModel:没服务的原因可读", /llm 服务不可用/.test((await callModel(undefined, {})).error));
    h.check("callModel:缺模型", /缺少 provider\/model/.test((await callModel(fakeService(), { prompt: "x" })).error));
    const thrown = await callModel(fakeService({ throw: "429 限流" }), { provider: "p", model: "m", prompt: "x" });
    h.eq("callModel:抛错 → ok=false", thrown.ok, false);
    h.check("callModel:错误信息透传", /429/.test(thrown.error), thrown.error);
    const empty = await callModel(fakeService({ deltas: [] }), { provider: "p", model: "m", prompt: "x" });
    h.check("callModel:空回复算失败", !empty.ok && /没有返回文本/.test(empty.error), empty.error);

    // 超时:假服务永久挂住,靠 abort 结束(用假计时器立刻触发,免得测试等 20s)
    const hung = fakeService({ hang: true });
    const t0 = Date.now();
    const timedOut = await callModel(hung, {
      provider: "p", model: "m", prompt: "x", timeoutMs: 30,
      setTimer: (fn) => setTimeout(fn, 5), clearTimer: (t) => clearTimeout(t),
    });
    h.check("callModel:超时 → ok=false", !timedOut.ok, JSON.stringify(timedOut));
    h.check("callModel:超时有明确原因", /超时/.test(timedOut.error), timedOut.error);
    h.check("callModel:超时不会真的等 20s", Date.now() - t0 < 5000);

    const chunks = await collectStream((async function* () {
      yield { type: "text-delta", text: "a" };
      yield { type: "usage", usage: { inputTokens: 1 } };
      yield { type: "text-delta", text: "b" };
      yield { type: "finish", reason: "stop" };
    })());
    h.eq("collectStream:拼接", chunks.text, "ab");
    h.eq("collectStream:reason", chunks.reason, "stop");
  }

  // ================================================================ 结果清洗
  {
    h.eq("清洗:去前缀", sanitizeSummary("摘要:需要在周五前提供流水。"), "需要在周五前提供流水。");
    h.eq("清洗:去 markdown 围栏", sanitizeSummary("```\n无待办\n```"), "无待办");
    h.eq("清洗:去引号", sanitizeSummary("「请回电确认。」"), "请回电确认。");
    h.check("清洗:去尾部客套", !sanitizeSummary("请在周五前提供流水。需要我帮你起草回复吗?").includes("需要我"), sanitizeSummary("请在周五前提供流水。需要我帮你起草回复吗?"));
    h.check("清洗:上限", sanitizeSummary("长".repeat(500)).length <= SUMMARY_MAX);
    h.eq("清洗:空输入", sanitizeSummary(""), "");

    h.eq("标签:逗号串", parseTags("财务, 待办", ["财务", "待办", "广告"], 3), ["财务", "待办"]);
    h.eq("标签:按出现顺序而非候选顺序", parseTags("待办、财务", ["财务", "待办"], 3), ["待办", "财务"]);
    h.eq("标签:只认候选(模型乱造的被丢掉)", parseTags("财务, 内部机密", ["财务"], 3), ["财务"]);
    h.eq("标签:上限", parseTags("a b c d", ["a", "b", "c", "d"], 2), ["a", "b"]);
    h.eq("标签:没有候选 → 空", parseTags("财务", [], 3), []);
    h.eq("标签:无 → 空", parseTags("无", ["财务"], 3), []);
    h.eq("标签:大小写不敏感", parseTags("INVOICE", ["invoice"], 3), ["invoice"]);
  }

  // ================================================================ 工作器 + store 集成
  {
    const dir = tempDir();
    const store = await openStore({ dir, ...modeFlags("full") });
    try {
      const top = topOf();
      const svc = fakeService({ text: "摘要:供应商要求周五前提供 2026 年 11 月对账单。" });
      let selections = 0;
      const worker = makeLlmWorker({
        top: () => top, store: () => store, service: () => svc,
        defaultSelection: () => { selections++; return { provider: "dsh", model: "dsh-default" }; },
        log: () => {},
      });
      store.upsertMessage({ account: ACC, folder: "INBOX", uid: 5, subject: "对账单", from: "v@vendor.io", to: "me@x.com", dateTs: 1, snippet: "请周五前提供对账单" });

      // ① 默认关:enqueue 直接拒绝,而且**连 llm 服务都没被碰**
      h.eq("默认关:能力未启用", worker.enabled("digest"), false);
      const e0 = worker.enqueue(REF, { subject: "x" });
      h.eq("默认关:不入队", e0.queued, false);
      h.eq("默认关:一次模型调用都没有", svc.calls.length, 0);
      h.eq("默认关:不读默认模型", selections, 0);
      h.check("默认关:describe 说明零外送", /未启用\(零外送\)/.test(worker.describe()), worker.describe());
      h.eq("默认关:runOne 直接跳过", (await worker.runOne(REF, { subject: "x" })).skipped, true);
      h.eq("默认关:没有审计记录", store.llmAuditStats().total, 0);

      // ② 打开摘要(模型走配置)
      top.llm.digest.enabled = true;
      top.llm.enabled = true;
      h.eq("开启后:enabled", worker.enabled("digest"), true);
      h.eq("开启后:target 来自配置", worker.targetOf("digest").provider, "fake");
      const r = await worker.summarize(REF, { subject: "对账单", from: "v@vendor.io", body: "请周五前提供对账单,验证码 888888" });
      h.eq("摘要:成功", r.ok, true);
      h.eq("摘要:已清洗", r.summary, "供应商要求周五前提供 2026 年 11 月对账单。");
      h.eq("摘要:写回消息行", store.getMessage(REF).llm_summary, r.summary);
      const a1 = store.listLlmAudit({ limit: 1 })[0];
      h.eq("审计:一条", store.llmAuditStats().total, 1);
      h.eq("审计:kind", a1.kind, "digest");
      h.eq("审计:成功", a1.ok, 1);
      h.eq("审计:模型", `${a1.provider}/${a1.model}`, "fake/fake-model");
      h.eq("审计:字段", a1.fields, "subject,from,body");
      h.eq("审计:脱敏处数", a1.redactions, 1);
      h.check("审计:记录了字符数", a1.chars > 0);
      h.check("审计:记录了耗时", a1.ms >= 0);
      h.check("审计:库里能查到外送过的这封", store.listLlmAudit({ limit: 5 }).some((x) => x.uid === 5));
      h.check("脱敏真的生效在 prompt 里", !svc.calls[0].messages[0].content[0].text.includes("888888"), svc.calls[0].messages[0].content[0].text);

      // ③ 排除名单:闸门拦下 → 不外送、不写审计
      top.llm.guard.excludeAccounts = [ACC];
      const before = svc.calls.length;
      const blocked = await worker.summarize(REF, { subject: "x", body: "y" });
      h.eq("闸门:被拦下", blocked.skipped, true);
      h.eq("闸门:没有新的模型调用", svc.calls.length, before);
      h.eq("闸门:不写审计(没外送就不留痕)", store.llmAuditStats().total, 1);
      h.check("闸门:理由说清", /排除名单/.test(blocked.reason), blocked.reason);
      top.llm.guard.excludeAccounts = [];

      // ④ 失败也要留痕,且不写摘要
      const bad = makeLlmWorker({ top: () => top, store: () => store, service: () => fakeService({ throw: "500 boom" }), log: () => {} });
      store.upsertMessage({ account: ACC, folder: "INBOX", uid: 6, subject: "会失败", from: "x@y.com", dateTs: 2 });
      const f = await bad.summarize({ account: ACC, folder: "INBOX", uid: 6 }, { subject: "会失败", body: "内容" });
      h.eq("失败:ok=false", f.ok, false);
      h.check("失败:错误可读", /500 boom/.test(f.error), f.error);
      h.eq("失败:不写摘要", store.getMessage({ account: ACC, folder: "INBOX", uid: 6 }).llm_summary, null);
      const a2 = store.listLlmAudit({ limit: 1 })[0];
      h.eq("失败:审计 ok=0", a2.ok, 0);
      h.check("失败:审计里带错误", /500 boom/.test(a2.error), a2.error);
      h.eq("失败:stats 能区分成功/失败", `${store.llmAuditStats().ok}/${store.llmAuditStats().failed}`, "1/1");
      h.eq("失败:onlyFailed 只列失败", store.listLlmAudit({ onlyFailed: true }).length, 1);

      // ⑤ 没有配置模型 → 跟随 DSH 默认模型
      top.llm.digest.provider = ""; top.llm.digest.model = "";
      const t2 = worker.targetOf("digest");
      h.eq("缺模型:回落到默认选择", `${t2.provider}/${t2.model}`, "dsh/dsh-default");
      h.eq("缺模型:来源标记", t2.source, "default-model");
      top.llm.digest.provider = "fake"; top.llm.digest.model = "fake-model";
      const noModel = makeLlmWorker({ top: () => topOf({ digest: { enabled: true } }), store: () => store, service: () => svc, defaultSelection: () => null, log: () => {} });
      h.check("缺模型:明确报错而不是静默", /没有可用的模型/.test((await noModel.summarize(REF, {})).error));

      // ⑥ 语义标签:只认候选、写进 message_tags、审计 kind=semantic
      top.llm.semantic.enabled = true;
      top.llm.semantic.candidates = ["财务", "审计", "广告"];
      const svc2 = fakeService({ text: "财务, 内部机密" });
      const w2 = makeLlmWorker({ top: () => top, store: () => store, service: () => svc2, log: () => {} });
      const t = await w2.semanticTags(REF, { subject: "对账单", from: "v@vendor.io", body: "请周五前提供" });
      h.eq("语义标签:ok", t.ok, true);
      h.eq("语义标签:丢掉非候选", t.tags, ["财务"]);
      h.eq("语义标签:真的写进库", store.tagsOf(REF).includes("财务"), true);
      h.eq("语义标签:来源是 llm", store.listTags().find((x) => x.name === "财务")?.source, "llm");
      h.eq("语义标签:第二次不重复加", (await w2.semanticTags(REF, { body: "x" })).tags.length, 1);
      h.eq("语义标签:审计 kind", store.listLlmAudit({ limit: 1 })[0].kind, "semantic");
      top.llm.semantic.candidates = [];
      h.check("语义标签:没候选 → 明确说明", /没有候选标签/.test((await w2.semanticTags(REF, {})).error));

      // ⑦ 队列:enqueue 同步返回、后台串行跑完、drain 能等
      const svc3 = fakeService({ text: "好" });
      const w3 = makeLlmWorker({ top: () => top, store: () => store, service: () => svc3, log: () => {} });
      for (const uid of [11, 12, 13]) {
        store.upsertMessage({ account: ACC, folder: "INBOX", uid, subject: `第 ${uid} 封`, from: "x@y.com", dateTs: uid, snippet: "内容" });
        const q = w3.enqueue({ account: ACC, folder: "INBOX", uid }, { subject: `第 ${uid} 封`, body: "内容" });
        h.eq(`队列:第 ${uid} 封入队`, q.queued, true);
      }
      const st = await w3.drain();
      h.eq("队列:全部跑完", st.done, 3);
      h.eq("队列:调用次数", svc3.calls.length, 3);
      h.eq("队列:串行(一次一封,没有并发)", st.queued, 3);
      h.check("队列:describe 报审计规模", /审计 \d+ 成功\/\d+ 失败/.test(w3.describe()), w3.describe());
      h.check("队列:stop 后不再入队", (w3.stop(), w3.enqueue(REF, {}).queued === false));

      // ⑧ 队列上限:maxQueue 管的是**排队中**的(在飞的那封不算),所以取 1:
      // 第 1 封立刻进泵(在飞),第 2 封排队,第 3 封就该被丢。
      const w4 = makeLlmWorker({ top: () => top, store: () => store, service: () => fakeService({ text: "ok" }), maxQueue: 1, log: () => {} });
      h.eq("上限:第 1 封入队", w4.enqueue(REF, { body: "x" }).queued, true);
      h.eq("上限:第 2 封入队", w4.enqueue(REF, { body: "x" }).queued, true);
      h.eq("上限:第 3 封被丢", w4.enqueue(REF, { body: "x" }).queued, false);
      h.eq("上限:丢弃计数", w4.stats.dropped, 1);
      h.check("上限:丢弃理由可读", /队列已满/.test(w4.enqueue(REF, { body: "x" }).reason));
      await w4.drain();      // 别给测试进程留悬挂的 promise
      w4.stop();

      // ⑨ 系统提示词是中文且明确约束(别让模型自由发挥)
      h.check("系统提示:摘要要求一句中文且禁止编造", LLM_SYSTEM_SUMMARY.includes("一句中文") && LLM_SYSTEM_SUMMARY.includes("不要编造"));
      h.check("系统提示:标签只从候选挑", LLM_SYSTEM_TAGS.includes("只从") && LLM_SYSTEM_TAGS.includes("候选"));
    } finally {
      store.close();
      cleanup(dir);
    }
  }

  // ================================================================ describe 的四种状态
  {
    const store = null;
    const off = new LlmWorker({ top: () => topOf(), store: () => store });
    h.check("describe:全关", /摘要 关 · 语义标签 关 · 未启用\(零外送\)/.test(off.describe()), off.describe());
    const on = new LlmWorker({ top: () => topOf({ enabled: true, digest: { enabled: true, provider: "p", model: "m" } }), store: () => store });
    h.check("describe:开摘要", /摘要 开 · 语义标签 关/.test(on.describe()), on.describe());
    h.check("describe:报模型", /模型 p\/m/.test(on.describe()), on.describe());
    const excl = new LlmWorker({ top: () => topOf({ enabled: true, digest: { enabled: true }, guard: { excludeFolders: ["私人"] } }), store: () => store });
    h.check("describe:报排除名单", /排除 私人/.test(excl.describe()), excl.describe());
    const sel = new LlmWorker({ top: () => topOf({ enabled: true, digest: { enabled: true } }), store: () => store, defaultSelection: () => ({ provider: "dsh", model: "default" }) });
    h.check("describe:跟随默认模型", /dsh\/default/.test(sel.describe()), sel.describe());
  }
}
