// test/ft.test.mjs — M5 全文检索:分词 / 权重 / 打分 / 归档检索。
//
// 验收点(ROADMAP M5):**固定测试集命中率**、字段权重 subject > from > body、
// 非 full 模式下"正文不可搜"必须**明确说出来**、5000 封查询要快。
// 命中率不是"看一眼感觉还行",这里用固定语料把每条都钉住。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHarness } from "./harness.mjs";
import {
  MAX_TERMS, FIELD_WEIGHTS, normalize, tokensOf, queryTerms, indexFields,
  textAttachments, idfFor, rankRows, refKeyOf, explainMiss,
} from "../lib/ft.js";
import { archiveSearch, toMailView } from "../lib/search.js";
import { openStore, modeFlags } from "../lib/store.js";

export const title = "全文检索(M5):分词/字段权重/打分/归档检索";

const { openStore: _s, modeFlags: _m } = { openStore, modeFlags };

function tmp(tag = "ft") {
  const p = path.join(os.tmpdir(), "mailbox-ft");
  try { fs.mkdirSync(p, { recursive: true }); return fs.mkdtempSync(path.join(p, "s-")); }
  catch { return fs.mkdtempSync(path.join(os.tmpdir(), `mailbox-ft-${tag}-`)); }
}
const cleanup = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力 */ } };

export async function run(h) {
  void _s; void _m;

  // ---------------------------------------------------------------- ① 归一化与分词
  {
    h.eq("全角字母 → 半角", normalize("ＨＴＴＰ"), "http");
    h.eq("全角数字 → 半角", normalize("１２３"), "123");
    h.eq("全角空格 → 半角空格", normalize("a\u3000b"), "a b");
    h.eq("大写 → 小写", normalize("Invoice"), "invoice");

    const t1 = tokensOf("Please review the invoice");
    h.check("latin 词入索引", t1.has("please") && t1.has("review") && t1.has("invoice"));
    h.check("停用词不入索引", !t1.has("the"));
    h.check("单字母不入索引", !tokensOf("a b c").has("a"));

    const t2 = tokensOf("银行流水明细");
    h.check("CJK 二元入索引", t2.has("银行") && t2.has("行流") && t2.has("流水") && t2.has("水明") && t2.has("明细"));
    h.check("CJK 单字也入索引(否则搜一个字永远 0 命中)", t2.has("银") && t2.has("行"));
    h.eq("词频被计出来", tokensOf("发票 发票 发票").get("发票"), 3);

    const t3 = tokensOf("订单 NO.2026-1016 已发货");
    h.check("数字/字母混合可检索", t3.has("2026") && t3.has("1016") && t3.has("no"));
  }

  // ---------------------------------------------------------------- ② 查询侧:只取二元
  {
    h.eq("两字中文 → 一个二元词", queryTerms("银行"), ["银行"]);
    h.eq("四字中文 → 三个二元词", queryTerms("银行流水"), ["银行", "行流", "流水"]);
    h.eq("单词 → 只取二元,不取单字", queryTerms("银"), ["银"]);
    h.eq("查询去重", queryTerms("发票 发票"), ["发票"]);
    h.eq("查询忽略停用词", queryTerms("the invoice"), ["invoice"]);
    h.eq("查询里的全角也归一", queryTerms("ＨＴＴＰ"), ["http"]);
    h.eq(`查询词上限 ${MAX_TERMS}`, queryTerms("银".repeat(0) + "银行流水明细对账单年度审计报告发票付款截止日期确认签署提醒").length <= MAX_TERMS, true);
  }

  // ---------------------------------------------------------------- ③ 字段权重与入索引范围
  {
    const base = { subject: "发票", from: "发票", to: "发票", body: "发票", attachments: [{ name: "发票", contentType: "text/plain", text: "发票" }] };
    h.check("字段权重 subject > from > attachment > to > body",
      FIELD_WEIGHTS.subject > FIELD_WEIGHTS.from && FIELD_WEIGHTS.from > FIELD_WEIGHTS.to
      && FIELD_WEIGHTS.to > FIELD_WEIGHTS.body && FIELD_WEIGHTS.attachment > FIELD_WEIGHTS.body);

    const meta = indexFields(base, { withBody: false });
    h.check("metadata 模式:只索引 subject/from/to",
      meta.length > 0 && meta.every((e) => ["subject", "from", "to"].includes(e.field)));
    h.check("metadata 模式:正文与附件不入索引",
      !meta.some((e) => e.field === "body" || e.field === "attachment"));

    const full = indexFields(base, { withBody: true });
    h.check("full 模式:正文与附件都入索引",
      full.some((e) => e.field === "body") && full.some((e) => e.field === "attachment"));
    const subj = full.find((e) => e.field === "subject" && e.token === "发票");
    const body = full.find((e) => e.field === "body" && e.token === "发票");
    h.check("同词在 subject 的权重高于 body", subj.weight > body.weight, `${subj?.weight} vs ${body?.weight}`);
    const single = full.find((e) => e.token === "发" && e.field === "subject");
    h.check("CJK 单字权重砍半(靠 idf 压噪声)", single.weight < subj.weight, `${single?.weight} vs ${subj?.weight}`);
    h.check("权重有上限(一个词不能压死全部)", indexFields({ subject: "发票 ".repeat(50) }, { withBody: true }).every((e) => e.weight <= 48));

    h.eq("to 是数组也能索引", indexFields({ to: ["a@x.com", "b@y.com"] }).filter((e) => e.field === "to").length > 0, true);
    h.eq("空字段不产生词条", indexFields({}).length, 0);

    // 文本附件挑拣
    const atts = textAttachments([
      { name: "a.txt", contentType: "text/plain", payload: Buffer.from("hello 发票") },
      { name: "b.pdf", contentType: "application/pdf", payload: Buffer.from("%PDF-1.4") },
      { name: "c.csv", contentType: "text/csv", payload: Buffer.from("a,b") },
      { name: "d.png", contentType: "image/png", payload: Buffer.from([0x89, 0x50]) },
      { name: "e.json", contentType: "application/json", payload: Buffer.from("{}") },
    ]);
    h.eq("只收文本类附件(txt/csv/json)", atts.map((a) => a.name), ["a.txt", "c.csv", "e.json"]);
    h.check("附件文本被解码", /发票/.test(atts[0].text));
  }

  // ---------------------------------------------------------------- ④ idf 与打分
  {
    h.check("df 越小 idf 越大", idfFor(1, 100) > idfFor(50, 100));
    h.check("idf 恒为正", idfFor(100, 100) > 0);
    h.check("N=0 不炸", Number.isFinite(idfFor(0, 0)));

    const rows = [
      // 消息 A:命中「银行」的 subject(权重 5)+ body(1)
      { token: "银行", account: "a", folder: "INBOX", uid: 1, field: "subject", weight: 5 },
      { token: "银行", account: "a", folder: "INBOX", uid: 1, field: "body", weight: 1 },
      // 消息 B:只命中 body
      { token: "银行", account: "a", folder: "INBOX", uid: 2, field: "body", weight: 1 },
    ];
    const r = rankRows(rows, ["银行"], { total: 10 });
    h.eq("两条消息都命中", r.hits.length, 2);
    h.eq("subject 命中的排前面", r.hits[0].ref.uid, 1);
    h.check("覆盖率都是 1", r.hits.every((x) => x.coverage === 1));
    h.eq("exact 含全部", r.exact.length, 2);
    h.check("df 按消息去重(同一封的 subject+body 只算一次)", r.perTerm["银行"] === 2, JSON.stringify(r.perTerm));
    h.check("fields 记下命中的字段", r.hits[0].fields.includes("subject") && r.hits[0].fields.includes("body"));

    // AND 优先:两词都命中的排前面,即使单词分数更高
    const rows2 = [
      { token: "发票", account: "a", folder: "INBOX", uid: 1, field: "subject", weight: 5 },
      { token: "审计", account: "a", folder: "INBOX", uid: 1, field: "subject", weight: 5 },
      { token: "发票", account: "a", folder: "INBOX", uid: 2, field: "subject", weight: 5 },
      { token: "发票", account: "a", folder: "INBOX", uid: 2, field: "body", weight: 1 },
    ];
    const r2 = rankRows(rows2, ["发票", "审计"], { total: 10 });
    h.eq("全词命中排第一", r2.hits[0].ref.uid, 1);
    h.eq("全词命中的覆盖率是 1", r2.hits[0].coverage, 1);
    h.eq("exact 只含全词命中", r2.exact.length, 1);
    h.eq("另一个是部分命中", r2.hits[1].coverage, 0.5);

    h.eq("没有词条时返回空", rankRows(rows, [], {}).hits.length, 0);
    h.eq("无关词条被忽略", rankRows(rows, ["不存在"], { total: 3 }).hits.length, 0);

    h.check("explainMiss:全落空", /都没命中/.test(explainMiss({ 发票: 0 }, ["发票"])));
    h.check("explainMiss:部分落空", /部分词未命中/.test(explainMiss({ 发票: 2, 审计: 0 }, ["发票", "审计"])));
    h.check("explainMiss:没有可用词", /没有可检索的词/.test(explainMiss({}, [])));
    h.eq("refKey 稳定", refKeyOf({ account: "a", folder: "B", uid: 3 }), "a\u0000B\u00003");
  }

  // ---------------------------------------------------------------- ⑤ 固定语料命中率(验收:≥95%)
  {
    // 20 封真实感语料 × 10 个查询(含 2 字中文词/英文/发件人/日期)
    const corpus = [
      { uid: 1, subject: "年结提醒", from: "caiwu@example.org", body: "请提供 1-9 月银行流水与销售明细" },
      { uid: 2, subject: "Invoice #2026-1016", from: "billing@vendor.io", body: "Please settle the invoice before Nov 30" },
      { uid: 3, subject: "Microsoft 帐户团队", from: "account@microsoft.com", body: "安全代码 183916(10 分钟内有效)" },
      { uid: 4, subject: "会议纪要", from: "pm@corp.cn", body: "关于年度审计安排:下周三上午十点" },
      { uid: 5, subject: "续期通知", from: "renew@domain.cn", body: "域名即将到期,请及时续费" },
      { uid: 6, subject: "季度报表", from: "boss@corp.cn", body: "附件是 Q3 财务报表,请查收" },
      { uid: 7, subject: "欢迎订阅", from: "news@shop.com", body: "限时优惠,退订请点这里" },
      { uid: 8, subject: "快递已发出", from: "ship@taobao.com", body: "您的订单 2026 已发货" },
      { uid: 9, subject: "面试邀请", from: "hr@startup.dev", body: "请确认面试时间:周五下午三点" },
      { uid: 10, subject: "发票已开具", from: "fapiao@example.org", body: "电子发票见附件" },
      { uid: 11, subject: "银行对账单", from: "bank@icbc.cn", body: "您的账户对账单已生成" },
      { uid: 12, subject: "Project Update", from: "lead@team.io", body: "the deployment is scheduled for Friday" },
      { uid: 13, subject: "密码即将过期", from: "it@corp.cn", body: "请在 7 天内修改密码" },
      { uid: 14, subject: "年度体检", from: "hr@corp.cn", body: "体检预约入口已开放" },
      { uid: 15, subject: "对账单确认", from: "audit@example.org", body: "请确认年度对账单金额" },
      { uid: 16, subject: "物流异常", from: "ship@jd.com", body: "您的包裹派送失败" },
      { uid: 17, subject: "发票信息有误", from: "fapiao@vendor.io", body: "请核对发票抬头与税号" },
      { uid: 18, subject: "Monthly Newsletter", from: "news@vendor.io", body: "unsubscribe any time" },
      { uid: 19, subject: "验证码", from: "no-reply@bank.cn", body: "验证码 556677" },
      { uid: 20, subject: "审计报告已完成", from: "audit@example.org", body: "附件为最终审计报告" },
    ];
    const indexed = new Map();
    for (const m of corpus) indexed.set(m.uid, indexFields(m, { withBody: true }));

    const queries = [
      ["银行", [1, 11]],
      ["发票", [10, 17]],
      ["审计", [4, 20]],
      ["对账单", [11, 15]],
      ["验 证 码", [19]],
      ["invoice", [2]],
      ["unsubscribe", [18]],
      ["caiwu@example.org", [1]],
      ["audit@example.org", [15, 20]],
      ["年度", [4, 15]],
    ];
    const search = (q) => {
      const terms = queryTerms(q);
      const rows = [];
      for (const [uid, entries] of indexed) {
        for (const e of entries) {
          if (terms.includes(e.token)) rows.push({ ...e, account: "a", folder: "INBOX", uid });
        }
      }
      return rankRows(rows, terms, { total: corpus.length }).exact.map((x) => x.ref.uid).sort((a, b) => a - b);
    };
    let hitQ = 0, totalQ = 0;
    for (const [q, expect] of queries) {
      totalQ++;
      const got = search(q);
      const ok = expect.every((e) => got.includes(e));
      h.check(`命中:${q} → ${expect.join(",")}`, ok, `得到 ${got.join(",")}`);
      if (ok) hitQ++;
      // 精度:不该把完全无关的也全拉进来
      h.check(`精度:${q} 结果不过度膨胀(≤6)`, got.length <= 6, `得到 ${got.join(",")}`);
    }
    h.check(`固定语料命中率 ${hitQ}/${totalQ}(验收 ≥95%)`, hitQ / totalQ >= 0.95, `${hitQ}/${totalQ}`);

    // 「验 证 码」这种带空格的中文查询:二元词已覆盖,不该 0 命中
    h.check("中文带空格仍能命中", search("验 证 码").includes(19));
  }

  // ---------------------------------------------------------------- ⑥ 真库:倒排 + 归档检索
  {
    const dir = tmp();
    try {
      const store = await openStore({ dir, ...modeFlags("full") });
      const put = (msg) => {
        const ref = { account: "a@x.com", folder: "INBOX", uid: msg.uid };
        store.upsertMessage({ ...ref, ...msg, seen: !!msg.seen });
        store.indexMessage(ref, indexFields(msg, { withBody: true }));
        return ref;
      };
      put({ uid: 1, subject: "年结提醒", from: "caiwu@example.org", to: "me@x.com", dateTs: 1000, body: "请提供银行流水与销售明细" });
      put({ uid: 2, subject: "Invoice 2026", from: "billing@vendor.io", to: "me@x.com", dateTs: 2000, body: "please settle the invoice", seen: true });
      put({ uid: 3, subject: "快递已发出", from: "ship@taobao.com", to: "me@x.com", dateTs: 3000, body: "您的订单已发货" });
      put({ uid: 4, subject: "发票已开具", from: "fapiao@example.org", to: "me@x.com", dateTs: 4000, body: "电子发票见附件" });

      h.eq("按封幂等:重建后词条数不变", (() => {
        const before = store.indexStats().entries;
        store.indexMessage({ account: "a@x.com", folder: "INBOX", uid: 1 },
          indexFields({ subject: "年结提醒", from: "caiwu@example.org", to: "me@x.com", body: "请提供银行流水与销售明细" }, { withBody: true }));
        return store.indexStats().entries === before;
      })(), true);
      h.eq("索引覆盖 4 封", store.indexStats().messages, 4);
      h.check("词条数 > 封数", store.indexStats().entries > 4);

      // 关键词检索
      const s1 = archiveSearch(store, { q: "银行流水", mode: "full", limit: 10 });
      h.eq("中文关键词命中 1 封", s1.mail.length, 1);
      h.eq("命中的是年结那封", s1.mail[0].uid, 1);
      h.check("结果带 score/fields", s1.mail[0].score > 0 && s1.mail[0].fields.length > 0);
      h.check("full 模式不提示正文不可搜", !s1.notes.some((n) => /正文未入索引/.test(n)), s1.notes.join(" | "));

      const s2 = archiveSearch(store, { q: "invoice", mode: "full", limit: 10 });
      h.eq("英文关键词命中", s2.mail.map((m) => m.uid), [2]);

      const s3 = archiveSearch(store, { q: "fapiao", mode: "full", limit: 10 });
      h.eq("按发件人局部词能命中", s3.mail.map((m) => m.uid), [4]);

      // 大小写/全角
      h.eq("大小写不敏感", archiveSearch(store, { q: "INVOICE", mode: "full" }).mail.map((m) => m.uid), [2]);
      h.eq("全角查询", archiveSearch(store, { q: "ＩＮＶＯＩＣＥ", mode: "full" }).mail.map((m) => m.uid), [2]);

      // 元数据过滤 + 关键词求交
      const s4 = archiveSearch(store, { q: "发票", account: "a@x.com", folder: "INBOX", mode: "full" });
      h.eq("账户/文件夹过滤后仍命中", s4.mail.map((m) => m.uid), [4]);
      h.eq("未知账户过滤 → 空", archiveSearch(store, { q: "发票", account: "other@x.com", mode: "full" }).mail.length, 0);

      // 日期过滤(until 不含当日)
      h.eq("sinceTs 过滤", archiveSearch(store, { sinceTs: 3500, mode: "full", limit: 10 }).mail.map((m) => m.uid), [4]);
      h.eq("untilTs 过滤", archiveSearch(store, { untilTs: 3500, mode: "full", limit: 10 }).mail.map((m) => m.uid), [3, 2, 1]);
      h.eq("未读过滤", archiveSearch(store, { unreadOnly: true, mode: "full", limit: 10 }).mail.length, 3);
      h.eq("发件人子串过滤", archiveSearch(store, { from: "example.org", mode: "full", limit: 10 }).mail.map((m) => m.uid), [4, 1]);
      h.eq("主题子串过滤", archiveSearch(store, { subject: "发票", mode: "full", limit: 10 }).mail.map((m) => m.uid), [4]);
      h.eq("LIKE 特殊字符当字面量(% 不该匹配一切)", archiveSearch(store, { subject: "%", mode: "full", limit: 10 }).mail.length, 0);
      h.eq("LIKE 下划线同理", archiveSearch(store, { subject: "_", mode: "full", limit: 10 }).mail.length, 0);

      // 无关键词 = 元数据列表,日期倒序
      h.eq("无关键词按日期倒序", archiveSearch(store, { mode: "full", limit: 10 }).mail.map((m) => m.uid), [4, 3, 2, 1]);
      h.eq("limit 生效", archiveSearch(store, { mode: "full", limit: 2 }).mail.length, 2);
      h.eq("total = 命中总数", archiveSearch(store, { mode: "full", limit: 2 }).total, 4);

      // 标签过滤
      store.setTags({ account: "a@x.com", folder: "INBOX", uid: 2 }, ["财务"]);
      h.eq("tag 过滤", archiveSearch(store, { tag: "财务", mode: "full", limit: 10 }).mail.map((m) => m.uid), [2]);
      h.eq("tag 过滤 + 关键词", archiveSearch(store, { q: "发票", tag: "财务", mode: "full" }).mail.length, 0);
      h.check("tag 过滤有说明", archiveSearch(store, { tag: "财务", mode: "full" }).notes.some((n) => /标签/.test(n)));

      // 部分命中:标 partial
      const s5 = archiveSearch(store, { q: "发票 银行", mode: "full", limit: 10 });
      h.check("没有全词命中 → partial", s5.partial === true);
      h.eq("部分命中也要有结果", s5.mail.length, 2);
      h.check("partial 有说明", s5.notes.some((n) => /部分命中/.test(n)));

      // metadata 模式:正文不可搜,但必须**明确说出来**
      const dir2 = tmp();
      let meta = null;
      try {
        meta = await openStore({ dir: dir2, ...modeFlags("metadata") });
        meta.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 1, subject: "年结提醒", from: "caiwu@example.org", snippet: "请提供银行流水" });
        meta.indexMessage({ account: "a@x.com", folder: "INBOX", uid: 1 }, indexFields({ subject: "年结提醒", from: "caiwu@example.org", snippet: "请提供银行流水" }, { withBody: false }));
        const sm = archiveSearch(meta, { q: "银行流水", mode: "metadata", limit: 10 });
        h.eq("metadata 搜不到正文", sm.mail.length, 0);
        h.check("metadata 明确回'正文未入索引'", sm.notes.some((n) => /正文未入索引/.test(n)), sm.notes.join(" | "));
        h.eq("但标题能搜到", archiveSearch(meta, { q: "年结", mode: "metadata" }).mail.map((m) => m.uid), [1]);
        h.eq("发件人也能搜到", archiveSearch(meta, { q: "caiwu", mode: "metadata" }).mail.map((m) => m.uid), [1]);
      } finally { meta?.close(); cleanup(dir2); }

      // 空查询/全停用词
      const s6 = archiveSearch(store, { q: "the", mode: "full" });
      h.eq("全停用词 → 无命中", s6.mail.length, 0);
      h.check("并给出原因", s6.notes.some((n) => /可检索的词/.test(n)), s6.notes.join(" | "));

      // toMailView 不泄漏内部列
      const view = toMailView(store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 1 }));
      h.check("视图不含 eml_path/flags", !("eml_path" in view) && !("flags" in view));
      h.eq("视图有 seen 布尔", view.seen, false);
      store.close();
    } finally { cleanup(dir); }
  }

  // ---------------------------------------------------------------- ⑦ 性能(验收:5000 封 <300ms)
  {
    const dir = tmp();
    try {
      const store = await openStore({ dir, ...modeFlags("full") });
      const t0 = Date.now();
      for (let i = 1; i <= 5000; i++) {
        const ref = { account: "a@x.com", folder: "INBOX", uid: i };
        const msg = {
          uid: i, subject: i % 7 === 0 ? `年度审计报告 ${i}` : `通知 ${i}`,
          from: `sender${i % 50}@corp.cn`, to: "me@x.com", dateTs: 1_700_000_000_000 + i * 1000,
          body: `第 ${i} 封邮件,内容包含项目进度与发票编号 INV-${i}`,
        };
        store.upsertMessage({ ...ref, ...msg });
        store.indexMessage(ref, indexFields(msg, { withBody: true }));
      }
      const buildMs = Date.now() - t0;
      const t1 = Date.now();
      const r = archiveSearch(store, { q: "年度审计报告", mode: "full", limit: 25 });
      const qMs = Date.now() - t1;
      h.eq("命中 714 封(5000/7)", r.total >= 700, true);
      h.check(`5000 封查询 ${qMs}ms < 300ms(建索引 ${buildMs}ms)`, qMs < 300, `${qMs}ms`);
      h.eq("limit 仍生效", r.mail.length, 25);
      store.close();
    } finally { cleanup(dir); }
  }
}
