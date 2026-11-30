// 通知链回归(M3):重要性评分 / 启发式摘要 / 过滤 / 分流 / 静音 / 投递失败语义。
// 全离线:deliver 是假回调。
const { scoreMessage, isPromotional, matchRules } = await import("../lib/importance.js");
const { stripBoilerplate, keyLines, summarizeMessage, dailyDigest } = await import("../lib/digest.js");
const { Notifier, pickItems, inQuietHours, normalizeFilter, formatNotification, resolveImTarget, buildDailyDigestText } = await import("../lib/notify.js");

export const title = "通知(评分/摘要/过滤/分流/静音)";

const msg = (o = {}) => ({ subject: "普通邮件", from: "someone@example.com", snippet: "正文内容", hasAttachment: false, ...o });

export async function run(h) {
  // ============================================================ 重要性评分
  {
    const code = scoreMessage(msg({ subject: "个人 Microsoft 帐户安全代码", snippet: "安全代码: 183916" }));
    h.check("验证码类得高分", code.score >= 70, String(code.score));
    h.check("给出可解释理由", code.reasons.some((r) => /验证码/.test(r)), JSON.stringify(code.reasons));

    const action = scoreMessage(msg({ subject: "年结提醒", snippet: "请于 12/15 前提供银行流水,deadline 临近" }));
    h.check("行动词加分", action.score >= 25 && action.score < 70, String(action.score));

    const att = scoreMessage(msg({ hasAttachment: true }));
    h.check("带附件加分", att.score >= 10, String(att.score));

    const promo = scoreMessage(msg({ subject: "限时优惠 50% off", snippet: "unsubscribe 退订", from: "news@promo.com" }));
    h.check("营销邮件被压到 20 以下", promo.score <= 20, String(promo.score));
    h.eq("营销标记为 promo", promo.promo, true);
    h.eq("isPromotional 判定", isPromotional({ subject: "电子报 newsletter" }), true);

    const ruled = scoreMessage(msg({ from: "crm@cpa.example.org" }), { rules: [{ name: "财务", from: "cpa", tag: "财务" }] });
    h.eq("规则命中产生标签", ruled.tags, ["财务"]);
    h.check("命中规则标签加分", ruled.score >= 20, String(ruled.score));

    const known = scoreMessage(msg({ from: "cpa@cpa.example.org" }), { knownDomains: ["cpa.example.org"] });
    h.check("已知域名加分", known.score >= 15, String(known.score));

    h.eq("matchRules 无命中返回空", matchRules([{ name: "x", from: "nope" }], { from: "a@b.com" }), []);
    h.check("分数被夹在 0..100", scoreMessage(msg({ subject: "验证码 截止 发票 签署", hasAttachment: true })).score <= 100);

    // 2026-10-16 真机:一封标题「报价单」的邮件得 0 分 ⇒ 词表里补了商务往来词
    const quote = scoreMessage(msg({ subject: "报价单", snippet: "请查收报价" }));
    h.check("「报价单」不再得 0 分", quote.score >= 25, String(quote.score));
    h.check("并给出可解释原因", quote.reasons.some((r) => r.includes("行动词")), JSON.stringify(quote.reasons));
    for (const s of ["Quotation for P2CE", "Purchase Order #123", "对账单 2026-10", "物流提单", "合同续签"]) {
      h.check(`商务词命中:${s}`, scoreMessage(msg({ subject: s })).score >= 25, `${s} → ${scoreMessage(msg({ subject: s })).score}`);
    }
    // 加了词也不能破坏"营销永远压到 ≤20"
    h.check("营销词 + 商务词 → 仍被压到 ≤20", scoreMessage(msg({ subject: "报价单 限时优惠 unsubscribe" })).score <= 20);
    h.eq("纯测试邮件仍是 0 分(没有可加分的特征)", scoreMessage(msg({ subject: "Test Email", snippet: "Test Email" })).score, 0);
  }

  // ============================================================ 摘要
  {
    const body = "尊敬的客户,请于 2026/12/15 前提交 1–9 月银行流水。附件为清单。\n--\nunsubscribe 退订\n隐私声明: https://x";
    h.lacks("去掉退订字样", stripBoilerplate(body), "unsubscribe");
    h.lacks("去掉隐私声明", stripBoilerplate(body), "隐私声明");
    const keys = keyLines(body, 2);
    h.check("抽到含截止日期的关键句", keys.some((k) => /12\/15|银行流水/.test(k)), JSON.stringify(keys));

    const s = summarizeMessage({ subject: "年结提醒", snippet: body, hasAttachment: true });
    h.has("摘要含关键信息", s, "银行流水");
    h.has("摘要标注附件", s, "附件");
    h.eq("无正文时退回标题", summarizeMessage({ subject: "只有标题" }), "【只有标题】(无正文预览)");

    const d = dailyDigest([{ row: msg({ subject: "A" }) }, { row: msg({ subject: "B" }) }], { limit: 1 });
    h.has("日报含第一条", d, "A");
    h.has("超出部分折行提示", d, "另有 1 封");
  }

  // ============================================================ 验证码抽取(2026-11-26)
  // 用户反馈:IM 推送没有内容提炼,尤其缺验证码。这里钉住抽取规则与它进入推送的位置。
  {
    const { extractCode, cleanText, codeLine } = await import("../lib/digest.js");
    const html = `<h3> Hi me@example.org, </h3> To ensure the security of your account, `
      + `we are implementing a two-factor authentication (2FA) verification process. `
      + `Please use the following code to verify your account: <b>184408</b> This code will expire in 10 minutes.`;
    h.lacks("HTML 正文被洗成纯文本(不再带 <h3>)", cleanText(html), "<h3>");
    const hit = extractCode(cleanText(html), { subject: "2FA Code Request" });
    h.eq("从 2FA 邮件里抽出验证码", hit?.code, "184408");
    h.eq("并带出有效期(分钟)", hit?.ttlMinutes, 10);

    h.eq("中文「验证码是 XXX」", extractCode("您的验证码是 582913,5 分钟内有效。", { subject: "登录验证" })?.code, "582913");
    h.eq("空格分隔的六位码", extractCode("Your code is 123 456. It expires in 5 minutes.")?.code, "123456");
    h.eq("四位动态码", extractCode("请勿泄露。您的动态码:9063,有效期 5 分钟。")?.code, "9063");
    h.eq("促销码不是验证码", extractCode("Promo code SAVE20 - get 20% off order 123456", { subject: "Big sale" }), null);
    h.eq("发票/日期不会被当成验证码", extractCode("Invoice No 20240915 total 12,500.00 HKD due 2026-01-31"), null);
    h.eq("入库时抽好的 otp 优先于现算", codeLine({ otp: "777888", otpTtl: 15 }), "🔑 验证码 777888(15 分钟内有效)");
    h.eq("没有验证码 → 空串", codeLine({ subject: "普通邮件", snippet: "你好" }), "");

    const mail = msg({ subject: "2FA Code Request", snippet: "Please use the following code: 184408", otp: "184408", otpTtl: 10 });
    const text = formatNotification({ account: "a@x.com", immediate: [{ item: { row: mail }, score: 82 }] });
    h.has("通知正文里出现验证码行", text, "🔑 验证码 184408");
    h.has("并标注有效期", text, "10 分钟内有效");

    // 开关:默认给(includeCodes 不传 = true),关掉后推送里不再出现验证码
    const off = formatNotification({ account: "a@x.com", immediate: [{ item: { row: mail }, score: 82 }], includeCodes: false });
    h.lacks("关掉开关后通知里没有 🔑 行", off, "🔑");
    h.lacks("关掉开关后也没有验证码数字", off, "184408");
    h.has("摘要里的那串数字被打码", off, "••••");
    h.has("但邮件本身仍然被推送", off, "2FA Code Request");
    h.has("摘要也还在", off, "Please use the following code");
    // 日报里的低优先邮件同样遵守开关
    const digestOn = dailyDigest([{ row: mail }]);
    const digestOff = dailyDigest([{ row: mail }], { includeCodes: false });
    h.has("日报默认带验证码", digestOn, "🔑 184408");
    h.lacks("日报关掉后不带", digestOff, "🔑");
  }

  // ============================================================ 过滤与分流
  {
    h.eq("normalizeFilter 小写化", normalizeFilter({ skip: ["Projects"], only: [] }).skip, ["projects"]);
    const items = [
      { row: msg({ subject: "Projects 营销" }) },
      { row: msg({ subject: "财务 年结提醒" }) },
    ];
    h.eq("skip 命中被丢弃", pickItems(items, { skip: ["projects"] }).length, 1);
    h.eq("only 白名单只留命中", pickItems(items, { only: ["财务"] })[0].row.subject, "财务 年结提醒");

    h.eq("静音区间内(22:00-08:00)", inQuietHours("22:00-08:00", new Date(2026, 0, 1, 23, 30).getTime()), true);
    h.eq("静音区间外", inQuietHours("22:00-08:00", new Date(2026, 0, 1, 12, 0).getTime()), false);
    h.eq("非跨午夜区间", inQuietHours("09:00-17:00", new Date(2026, 0, 1, 10, 0).getTime()), true);
    h.eq("非法区间永不静音", inQuietHours("乱写", Date.now()), false);

    const text = formatNotification({
      account: "a@x.com",
      immediate: [{ item: { row: msg({ subject: "年结提醒" }) }, score: 70 }],
      batched: [{ item: { row: msg({ subject: "广告" }) }, score: 10 }],
    });
    h.has("文本含账户", text, "a@x.com");
    h.has("文本含高分主题", text, "年结提醒");
    h.has("文本含低优先段", text, "低优先 1 封");
  }

  // ============================================================ Notifier
  {
    const sent = [];
    const n = new Notifier({ deliver: async (p) => { sent.push(p.text); }, threshold: 60, batch: 5 });
    const r = await n.notify({
      account: "a@x.com", folder: "INBOX",
      items: [
        { row: msg({ subject: "安全代码", snippet: "验证码 123456" }) },
        { row: msg({ subject: "普通促销", snippet: "限时优惠" }) },
      ],
    });
    h.eq("投递成功 ok", r.ok, true);
    h.eq("高分进立即推", r.immediate, 1);
    h.eq("低分进日报", r.batched, 1);
    h.eq("deliver 被调用一次(合并成一条)", sent.length, 1);
    h.has("通知含摘要", sent[0], "验证码 123456");

    // 有验证码的邮件永远立即推:哪怕阈值被调高、哪怕它长得像营销邮件(2026-11-26)
    const strictSent = [];
    const strict = new Notifier({ deliver: async (p) => { strictSent.push(p.text); }, threshold: 95 });
    const rs = await strict.notify({
      account: "a@x.com", folder: "INBOX",
      items: [{ row: msg({ subject: "限时优惠 verification", snippet: "您的验证码是 663311", otp: "663311" }) }],
    });
    h.eq("阈值再高,验证码邮件也立即推", rs.immediate, 1);
    h.eq("并且不进日报", rs.batched, 0);
    h.has("推出去的文本带验证码", strictSent[0] ?? "", "663311");

    // 投递失败必须让调用方知道(→ 不推水位)
    const bad = new Notifier({ deliver: async () => { throw new Error("tg 挂了"); } });
    const rb = await bad.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 9" }) }] });
    h.eq("投递失败 ok=false", rb.ok, false);
    h.has("失败原因可见", rb.error, "tg 挂了");

    // 全部被过滤 → 不投递,但也算成功(否则水位会被无意义地卡住)
    const nf = new Notifier({ deliver: async () => { throw new Error("不该被调用"); }, filter: { skip: ["projects"] } });
    const rf = await nf.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "Projects 通知" }) }] });
    h.eq("全被过滤仍 ok", rf.ok, true);
    h.eq("全被过滤不投递", rf.delivered, false);
    h.eq("过滤计数正确", rf.filtered, 1);

    // 静音时段:低分抑制,高分照推
    const quietSent = [];
    const nq = new Notifier({
      deliver: async (p) => { quietSent.push(p.text); },
      quietHours: "00:00-23:59",
      now: () => Date.now(),
    });
    const rq = await nq.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "普通信", snippet: "无关紧要" }) }] });
    h.eq("静音时段低分被抑制", rq.quiet, true);
    h.eq("静音时段不投递", quietSent.length, 0);
    h.eq("静音时段仍 ok(不卡水位)", rq.ok, true);

    const rq2 = await nq.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 111" }) }] });
    h.eq("静音时段高分照推", quietSent.length, 1);
    h.eq("高分不被标记 quiet", rq2.quiet, false);
  }

  // ============================================================ 目标自动发现
  {
    const fakeIm = (bots, targets) => ({ listBots: async () => bots, listTargets: async (b) => targets[b] ?? [] });
    const cfg = await resolveImTarget(fakeIm([{ botId: "b1" }], { b1: [{ targetId: "t1" }] }), { botId: "b1", targetId: "t1" });
    h.eq("显式配置优先", [cfg.ok, cfg.source], [true, "config"]);

    const single = await resolveImTarget(fakeIm([{ botId: "b1" }], { b1: [{ targetId: "alerts" }] }), {});
    h.eq("唯一候选自动使用", [single.ok, single.botId, single.targetId, single.source], [true, "b1", "alerts", "auto-single"]);

    const pref = await resolveImTarget(
      fakeIm([{ botId: "b1" }], { b1: [{ targetId: "alerts" }, { targetId: "mailbox-push", name: "邮箱推送" }] }), {});
    h.eq("多个候选时按名称偏好挑选", [pref.ok, pref.targetId, pref.source], [true, "mailbox-push", "auto-preferred"]);

    const amb = await resolveImTarget(fakeIm([{ botId: "b1" }], { b1: [{ targetId: "a1" }, { targetId: "a2" }] }), {});
    h.eq("无法判断时报 ambiguous 并把候选带回", [amb.ok, amb.reason, amb.candidates.length], [false, "ambiguous", 2]);

    h.eq("没有 dshIm 服务时安全返回", (await resolveImTarget(null, {})).reason, "no-service");
    h.eq("没有机器人时安全返回", (await resolveImTarget(fakeIm([], {}), {})).reason, "no-targets");
    h.eq("指定的目标不存在", (await resolveImTarget(fakeIm([{ botId: "b1" }], { b1: [{ targetId: "x" }] }), { targetId: "y" })).reason, "target-not-found");
  }

  // ============================================================ 日报文本与缓冲
  {
    const text = buildDailyDigestText([
      { subject: "A 促销", from_addr: "x@y.com" },
      { subject: "B 月报", from_addr: "z@y.com" },
    ]);
    h.has("日报含标题", text, "邮件日报");
    h.has("日报含封数", text, "低优先 2 封");
    h.has("日报含条目", text, "· A 促销 — x@y.com");
    h.eq("空缓冲不出文本", buildDailyDigestText([]), "");

    // 多账户日报分组(2026-10-23:双账户混排会分不清来源)
    const multi = buildDailyDigestText([
      { account: "a@x.com", subject: "A 促销", from_addr: "x@y.com" },
      { account: "b@x.com", subject: "B 账单", from_addr: "z@y.com" },
    ]);
    h.has("多账户日报:账户 0 分组头", multi, "—— a@x.com(1 封)");
    h.has("多账户日报:账户 1 分组头", multi, "—— b@x.com(1 封)");
    h.has("多账户日报:条目还在", multi, "· B 账单 — z@y.com");
    const flat = buildDailyDigestText([{ subject: "A", from_addr: "x@y.com" }]);
    h.lacks("单账户日报不分组", flat, "——");

    // 日报模式:低优进缓冲,不进即时消息
    const log = [];
    const nd = new Notifier({
      deliver: async (p) => { log.push(p.text); },
      queueBatched: async (items) => { log.push(`Q:${items.length}`); return { total: items.length }; },
    });
    const rd = await nd.notify({
      account: "a@x.com", folder: "INBOX",
      items: [{ row: msg({ subject: "安全代码", snippet: "验证码 123" }) }, { row: msg({ subject: "广告", snippet: "限时优惠" }) }],
    });
    h.eq("低优进缓冲的条数", rd.queued, 1);
    h.eq("缓冲回调被调用", log[0], "Q:1");
    h.has("即时消息含高分", log[1], "安全代码");
    h.lacks("即时消息不再逐条列低优", log[1], "广告");

    const log2 = [];
    const nd2 = new Notifier({ deliver: async () => { log2.push("sent"); }, queueBatched: async (i) => ({ total: i.length }) });
    const rd2 = await nd2.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "广告", snippet: "优惠" }) }] });
    h.eq("全是低优则不投递(交给日报)", [rd2.ok, rd2.delivered, rd2.queued], [true, false, 1]);
    h.eq("投递回调未被调用", log2.length, 0);

    // 全进日报时**也要留痕**(2026-10-16 修复:以前这条分支什么都不写,用户零感知)
    const recAll = [];
    const nAll = new Notifier({
      deliver: async () => { throw new Error("不该被调用"); },
      queueBatched: async (i) => ({ total: i.length }),
      record: async (n) => { recAll.push(n); },
    });
    const rAll = await nAll.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "TTTT", snippet: "hello" }) }] });
    h.eq("全低优:不投递但仍算成功", [rAll.ok, rAll.delivered, rAll.queued], [true, false, 1]);
    h.eq("全低优:**已留痕**", [rAll.recorded, recAll.length], [true, 1]);
    h.eq("留痕标记为日报入队", recAll[0].kind, "digest-queued");
    h.has("留痕正文带主题", recAll[0].body, "TTTT");
    h.has("留痕标题带封数", recAll[0].title, "新邮件 1 封");

    // 无 IM 通道:只留痕,且**算成功**(否则水位被永久卡住)
    const rec = [];
    const nr = new Notifier({ deliver: null, record: async (n) => { rec.push(n); } });
    const rr = await nr.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 9" }) }] });
    h.eq("无通道时 ok=true(不卡水位)", rr.ok, true);
    h.eq("无通道时已留痕", rr.recorded, true);
    h.eq("留痕含通知正文", rec[0].body.includes("安全代码"), true);
    h.eq("留痕标记为即时类", rec[0].kind, "immediate");

    // 惰性通道:deliver 抛 NO_CHANNEL(启动顺序导致 dshIm 尚未就绪)→ 同样只留痕、不卡水位
    const rec2 = [];
    const nn = new Notifier({
      deliver: async () => { const e = new Error("没有可用的 IM 投递通道"); e.code = "NO_CHANNEL"; throw e; },
      record: async (n) => { rec2.push(n); },
    });
    const rn = await nn.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 7" }) }] });
    h.eq("NO_CHANNEL 不算投递失败", [rn.ok, rn.delivered, rn.noChannel], [true, false, true]);
    h.eq("NO_CHANNEL 时仍然留痕", rec2.length, 1);

    // 真正的投递失败仍要卡住水位(与"没有通道"区分开)
    const nf2 = new Notifier({ deliver: async () => { throw new Error("渠道 500"); } });
    const rf2 = await nf2.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 8" }) }] });
    h.eq("真失败才 ok=false", [rf2.ok, !!rf2.noChannel], [false, false]);

    // ---------------- 阈值 0 = "全部即时推"(2026-10-16 真机:被 `|| 60` 吞掉两次)----------------
    h.eq("Notifier 保留阈值 0(不被 || 60 换成 60)", new Notifier({ threshold: 0 }).threshold, 0);
    h.eq("未给阈值时才用 60", new Notifier({}).threshold, 60);
    h.eq("非数字阈值回退 60", new Notifier({ threshold: "abc" }).threshold, 60);
    const zeroSent = [];
    const nZero = new Notifier({ threshold: 0, deliver: async (p) => { zeroSent.push(p.text); } });
    const rZero = await nZero.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "Test Email", snippet: "Test Email" }) }] });
    h.eq("阈值 0:0 分邮件也即时投递", [rZero.delivered, rZero.immediate, rZero.queued], [true, 1, 0]);
    h.eq("阈值 0:真的调用了投递", zeroSent.length, 1);
    const nSixty = new Notifier({ threshold: 60, deliver: async () => { zeroSent.push("x"); }, queueBatched: async (i) => ({ total: i.length }) });
    const rSixty = await nSixty.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "Test Email", snippet: "Test Email" }) }] });
    h.eq("阈值 60:同样这封进日报(对照组)", [rSixty.delivered, rSixty.queued], [false, 1]);

    // ---------------- 通知方式 notify.channel(2026-10-15 用户诉求)----------------
    // local:明确"不走 IM" —— deliver 一次都不能被调用,但必须留痕且算成功
    let localDelivered = 0;
    const localRec = [];
    const nLocal = new Notifier({
      deliver: async () => { localDelivered += 1; },
      record: async (n) => { localRec.push(n); },
      channel: "local",
    });
    const rLocal = await nLocal.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 1" }) }] });
    h.eq("channel=local:不投递", localDelivered, 0);
    h.eq("channel=local:ok=true(不卡水位)", rLocal.ok, true);
    h.eq("channel=local:仍然留痕", rLocal.recorded, true);
    h.eq("channel=local:标 localOnly、不算 delivered", [rLocal.localOnly, rLocal.delivered], [true, false]);

    // channel 支持函数形态 ⇒ 卡片里改了立刻生效(不必重建 Notifier)
    let channelNow = "local";
    const nFn = new Notifier({ deliver: async () => { localDelivered += 1; }, channel: () => channelNow });
    await nFn.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 2" }) }] });
    channelNow = "im";
    const rFn = await nFn.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 3" }) }] });
    h.eq("channel 函数:local 时没投、切回 im 后投了", [localDelivered, rFn.delivered], [1, true]);

    // auto(默认)= 旧行为:有 deliver 就投
    const nAuto = new Notifier({ deliver: async (p) => { localDelivered += 1; }, channel: "auto" });
    const rAuto = await nAuto.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ subject: "安全代码", snippet: "验证码 4" }) }] });
    h.eq("channel=auto:照旧投递", [rAuto.delivered, localDelivered], [true, 2]);

    // ---------------- B3 通知幂等账本(2026-11-29)----------------
    // 背景:投递失败不推进水位 → 下一轮重抓同一批邮件 → 以前会重复推同一封。
    // 现在:推送成功才记账,下一轮同样的 uid 直接跳过;失败那批不记账、仍会重试。
    const ledger = new Set();
    const ledgerUids = (acc, folder, uids) => uids.filter((u) => ledger.has(`${acc}|${folder}|${u}`));
    const ledgerMark = ({ account, folder, uids }) => { for (const u of uids) ledger.add(`${account}|${folder}|${u}`); return uids.length; };
    let lgSent = 0;
    const nLg = new Notifier({
      deliver: async () => { lgSent += 1; },
      filterUnnotified: ({ account, folder, uids }) => ledgerUids(account, folder, uids),
      markNotified: ledgerMark,
    });
    const lgItem = { row: msg({ uid: 7001, subject: "安全代码", snippet: "验证码 555111" }) };
    const rLg1 = await nLg.notify({ account: "a@x.com", folder: "INBOX", items: [lgItem] });
    h.eq("账本:首轮正常投递", [rLg1.ok, rLg1.delivered, rLg1.skipped], [true, true, 0]);
    h.check("账本:首轮记账(uid 已记)", ledger.has("a@x.com|INBOX|7001"));
    const rLg2 = await nLg.notify({ account: "a@x.com", folder: "INBOX", items: [lgItem] });
    h.eq("账本:第二轮同一封不再投递", [rLg2.delivered, rLg2.total, rLg2.skipped], [false, 0, 1]);
    h.eq("账本:第二轮没真的调用 deliver", lgSent, 1);
    h.eq("账本:全被跳过时 ok 仍为 true(不卡水位)", rLg2.ok, true);
    // 失败不记账 → 下一轮还要再试
    const failLedger = new Set();
    let failTries = 0;
    const nLgFail = new Notifier({
      deliver: async () => { failTries += 1; throw new Error("tg 挂了"); },
      filterUnnotified: (q) => q.uids.filter((u) => failLedger.has(u)),
      markNotified: ({ uids }) => { for (const u of uids) failLedger.add(u); return uids.length; },
    });
    const lgFailItem = { row: msg({ uid: 7002, subject: "安全代码", snippet: "验证码 777333" }) };
    const rLgFail1 = await nLgFail.notify({ account: "a@x.com", folder: "INBOX", items: [lgFailItem] });
    h.eq("账本:投递失败 → ok=false", rLgFail1.ok, false);
    h.eq("账本:投递失败不记账", failLedger.size, 0);
    await nLgFail.notify({ account: "a@x.com", folder: "INBOX", items: [lgFailItem] });
    h.eq("账本:失败那封下一轮仍会重试", failTries, 2);
    // 账本查询自身抛错 → 只 warn,按「未推送」处理(宁可重复一次也不能丢)
    let warnSeen = false;
    const nLgBoom = new Notifier({
      deliver: async () => {},
      filterUnnotified: () => { throw new Error("账本坏了"); },
      log: (lvl) => { if (lvl === "warn") warnSeen = true; },
    });
    const rBoom = await nLgBoom.notify({ account: "a@x.com", folder: "INBOX", items: [{ row: msg({ uid: 7003, subject: "安全代码", snippet: "验证码 1" }) }] });
    h.eq("账本查询失败:退化为照常推送", [rBoom.ok, rBoom.skipped], [true, 0]);
    h.check("账本查询失败:留下 warn 日志", warnSeen);
  }
}
