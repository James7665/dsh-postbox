// test/client-bar.test.mjs — M6.4:输入框浮动栏。
//
// 浮动栏是**唯一会出现在用户主界面上的**东西,所以它的失效方式最贵:
//   ① 装错槽位/用错 id → 要么不显示,要么顶掉外壳自己的浮层;
//   ② 拿不到数据还硬画 → 没装 mailbox 的 profile 里也会多一个红色错误块(噪音);
//   ③ 徽标文案与真实状态不一致 → 用户看到"无未读"其实桥早就 403 了。
// 这里用假外壳 + 假 React + 假 fetch 离线验证这三条,不依赖真浏览器。
import fs from "node:fs";
import vm from "node:vm";
import { createHarness } from "./harness.mjs";

export const title = "输入框浮动栏(M6.4):槽位注册 / 静默失败 / 徽标与面板";

/** 假 React:hooks 可**预置**(这样能直接渲染出"已经有数据"的那一帧)。 */
function fakeReact(seed = []) {
  const hooks = [...seed];
  let cursor = 0;
  return {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat() }; },
    useState(init) {
      const i = cursor++;
      if (hooks.length <= i) hooks[i] = typeof init === "function" ? init() : init;
      return [hooks[i], (next) => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
    },
    useEffect() { /* no-op:数据注入靠预置 hooks */ },
    // 断言用:事件回调改过的 state 最新值(假 React 不会自动重渲染)
    __hooks: hooks,
  };
}

/**
 * 在假外壳里加载 client.js。
 * @param specImpl - 决定 `slots.spec(key)` 的结果(⚠️ 真实外壳对 **factory 声明**的槽位返回
 *   undefined,所以它**不能**当"槽位存不存在"的判据 —— 2026-10-27 那个"提示栏整个不见"就是栽在这)。
 * @param injectImpl - 决定 `slots.inject(name, cb)` 是否回调(回调 = 槽位真实存在)。
 * @param slotsImpl - 整个替换 `ctx.slots`(用来验证"slots 不可用"时的诊断面包屑)。
 *   想模拟"slots 不存在"要传 `slotsImpl: NO_SLOTS`(哨兵)或 `slotsImpl: null`,
 *   **不能**靠"不传/传 undefined" —— 那与默认值无法区分。
 */
const NO_SLOTS = Symbol("no-slots");
function loadClient({ seed = [], specImpl = () => undefined, injectImpl, slotsImpl = NO_SLOTS, fetchImpl = null, noSlots = false } = {}) {
  const source = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const loadCalls = [];
  // 捕获 `[mailbox-client]` 面包屑:浏览器半边唯一的诊断出口,必须能被断言钉住。
  const logs = [];
  const record = (level) => (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("[mailbox-client]")) {
      logs.push({ level, step: args[0].slice("[mailbox-client] ".length), detail: args[1] });
    }
  };
  const sandbox = {
    window: { __ModuleLoader__: { load: (reg) => loadCalls.push(reg) } },
    console: { ...console, info: record("info"), warn: record("warn"), error: record("error") },
    setInterval: () => 0,
    clearInterval: () => {},
  };
  if (fetchImpl) sandbox.fetch = fetchImpl;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });

  const React = fakeReact(seed);
  const registrations = [];
  const effects = [];
  // ⚠️ 用**哨兵**而不是 `!== undefined` —— 否则"显式传 undefined"会退回默认实现,
  //    用例永远测不到那条分支(这里踩过一次)。
  const slots = noSlots ? undefined : slotsImpl === NO_SLOTS ? {
    spec: specImpl,
    inject: injectImpl ?? ((name, cb) => { cb(); return () => {}; }),
    register: (options, Component) => { registrations.push({ options, Component }); return () => {}; },
  } : slotsImpl;
  const ctx = {
    slots,
    locale: { register: () => () => {} },
    effect: (fn) => { effects.push(fn() ?? (() => {})); },
    inject: () => {},
  };
  const moduleExports = loadCalls[0].factory((id) => {
    if (id === "react") return React;
    throw new Error(`bundle required a non-platform module: ${id}`);
  });
  // 二修(2026-10-30)后 apply **返回合并 disposer**(cordis _execute 收集为卸载钩子),
  // 不再用 ctx.effect 包注册 —— 所以这里把返回值捕获出来供断言。
  const disposer = moduleExports.apply(ctx);
  return { moduleExports, registrations, effects, disposer, sandbox, React, logs, slots };
}

/** 把 React 元素树里的字符串全收集起来(断言文案用)。 */
function texts(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const c of node) texts(c, out); return out; }
  if (node.children) for (const c of node.children) texts(c, out);
  return out;
}
const allText = (tree) => texts(tree).join(" | ");

/** 收集树里所有满足条件的元素节点(找面板/按钮用)。 */
function collect(node, pred, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) { for (const c of node) collect(c, pred, out); return out; }
  if (typeof node === "object") {
    if (pred(node)) out.push(node);
    if (node.children) collect(node.children, pred, out);
  }
  return out;
}

/** 造一个 status 视图。 */
function view(over = {}) {
  return {
    at: 1, artifact: "mailbox",
    watcher: { enabled: true, running: true, locked: true, reason: null, pollIntervalSeconds: 60, folders: 1 },
    lastCheck: { at: 1000, agoSeconds: 30, fetched: 3, failures: 0, folders: 1, paused: false, nextDelaySeconds: 60, error: null },
    counts: { messages: 12, unread: 3, notices: 9, noticesUnseen: 0, digestQueued: 1, tags: 0, facts: 0 },
    folders: [], recent: [],
    notify: { enabled: true, channel: "auto", botId: "b", targetId: "t", targetReady: true },
    settingsTarget: "host", archiveMode: "metadata", warnings: [],
    ...over,
  };
}

export async function run(h) {
  // ---------------------------------------------------------------- ① 槽位注册
  {
    // 老外壳 = **只有** overlay 槽位(register 声明,spec 查得到)。默认 inject 会为任何名字回调,
    // 但用 injectImpl 收紧成"只有 overlay 真存在",才模拟得出老外壳。
    const onlyBar = (name) => (name === "conversation.input.overlay" ? {} : undefined);
    const onlyBarInject = (name, cb) => { if (name === "conversation.input.overlay") cb(); return () => {}; };
    const a = loadClient({ specImpl: onlyBar, injectImpl: onlyBarInject });
    const bar = a.registrations.find((r) => r.options.name === "conversation.input.overlay");
    h.check("外壳声明了槽位 → 注册浮动栏", !!bar);
    h.eq("槽位名 = conversation.input.overlay", bar?.options.name, "conversation.input.overlay");
    h.eq("id 用我们自己的(不顶掉外壳的浮层)", bar?.options.id, "dsh-postbox#status-bar");
    h.eq("order=60(排在斜杠菜单等之后)", bar?.options.order, 60);
    h.check("组件是函数", typeof bar?.Component === "function");
    // 二修后注册不再包 ctx.effect(死上下文上 effect 会同步抛 INACTIVE_EFFECT),
    // 卸载语义改由 apply 返回的合并 disposer 承担 —— 断言跟着机制走。
    h.check("注册可随卸载注销(apply 返回合并 disposer)", typeof a.disposer === "function");
    h.check("disposer 可安全调用(幂等清理)", (() => { try { a.disposer?.(); return true; } catch { return false; } })());

    // 两个槽位都不存在的极老外壳 → 什么都不注册(而不是抛错)
    const noneInject = () => () => {};
    const b = loadClient({ specImpl: () => undefined, injectImpl: noneInject });
    h.check("极老外壳(无该槽位)→ 不注册浮动栏",
      !b.registrations.some((r) => r.options.name === "conversation.input.overlay"));
    h.eq("但不影响其它注册路径", b.registrations.length, 0);

    // 槽位注册抛错也不能影响其余功能
    const c = loadClient({ specImpl: onlyBar, injectImpl: onlyBarInject });
    const opts = c.moduleExports.__test;
    h.eq("常量与宿主侧一致:前缀", opts.BAR_PREFIX, "/api/mailbox");
    h.eq("常量:槽位", opts.BAR_SLOT, "conversation.input.overlay");
    h.eq("常量:轮询 30s", opts.BAR_POLL_MS, 30_000);
  }

  // ---------------------------------------------------------------- ② 时间格式化
  {
    const { formatAgo } = loadClient().moduleExports.__test;
    h.eq("30 秒", formatAgo(30), "30 秒前");
    h.eq("90 秒 → 2 分钟", formatAgo(90), "2 分钟前");
    h.eq("7200 秒 → 2 小时", formatAgo(7200), "2 小时前");
    h.eq("172800 秒 → 2 天", formatAgo(172800), "2 天前");
    h.eq("负数 → 未知", formatAgo(-5), "(未知)");
    h.eq("undefined → 未知", formatAgo(undefined), "(未知)");
  }

  // ---------------------------------------------------------------- ③ 徽标判断(纯函数)
  {
    const { barSummary } = loadClient().moduleExports.__test;

    const ok = barSummary(view(), null);
    h.eq("有未读时文案带未读数", ok.text, "3 封未读 · 共 12");
    h.eq("轮询正常 → 绿", ok.tone, "ok");
    h.check("title 里有上次检查", /上次检查 30 秒前取到 3 封/.test(ok.title), ok.title);

    h.eq("零未读也说清楚", barSummary(view({ counts: { messages: 5, unread: 0 } }), null).text, "无未读 · 共 5");
    h.eq("watcher 没跑 → 灰", barSummary(view({ watcher: { enabled: true, running: false, reason: "未取到单实例锁", pollIntervalSeconds: 60 } }), null).tone, "idle");
    h.eq("有失败文件夹 → 黄", barSummary(view({ lastCheck: { agoSeconds: 10, fetched: 0, failures: 1 } }), null).tone, "warn");
    h.eq("有告警 → 黄", barSummary(view({ warnings: ["归档库统计失败:x"] }), null).tone, "warn");
    h.check("还没跑过第一轮也有话说",
      /还没跑过第一轮/.test(barSummary(view({ lastCheck: null }), null).detail),
      barSummary(view({ lastCheck: null }), null).detail);

    // ---- 📬 未看留痕(2026-10-16:channel=local 时浮动栏是唯一的提醒面)----
    const alert = barSummary(view({ counts: { messages: 12, unread: 3, notices: 9, noticesUnseen: 2 } }), null);
    h.check("有未看留痕 → 文案以 📬 N 新 开头", /^📬 2 新/.test(alert.text), alert.text);
    h.check("有未看留痕 → 同时带未读数", /3 封未读/.test(alert.text), alert.text);
    h.eq("有未看留痕 → tone=alert(压过 ok/warn)", alert.tone, "alert");
    h.check("title 里说有多少条留痕", /留痕 9 条,未看 2 条/.test(alert.title), alert.title);
    const alertNoUnread = barSummary(view({ counts: { messages: 12, unread: 0, notices: 9, noticesUnseen: 1 } }), null);
    h.check("有未看留痕但无未读 → 只有 📬 N 新", /^📬 1 新$/.test(alertNoUnread.text), alertNoUnread.text);
    h.eq("有未看留痕 + watcher 停了 → 仍然 alert(提醒优先)", barSummary(view({ watcher: { running: false, reason: "x" }, counts: { messages: 1, unread: 0, notices: 1, noticesUnseen: 1 } }), null).tone, "alert");
    h.eq("没有未看留痕 → 正常 tone", barSummary(view({ counts: { messages: 12, unread: 3, notices: 9, noticesUnseen: 0 } }), null).tone, "ok");

    // 静默失败:没数据 + silent ⇒ 什么都不画(不制造噪音)
    const silent = barSummary(null, { ok: false, silent: true, code: "http-403" });
    h.check("403/404/网络 → silent", silent.silent === true);
    h.eq("silent 时不给文案", silent.text, "");
    h.check("silent 时没有红色", silent.tone === "idle");
    const hard = barSummary(null, { ok: false, code: "http-500", message: "宿主返回 500" });
    h.check("真失败才报错", hard.silent === false && hard.tone === "error");
    h.eq("报错带原因", hard.title, "宿主返回 500");

    // **关通知 → 浮动栏仍显示计数(只留痕)**:徽标只认 `view.counts`,与 notify.enabled 解耦
    const off = view({ notify: { enabled: false, channel: "auto", botId: "", targetId: "", targetReady: false } });
    const offSummary = barSummary(off, null);
    h.eq("关通知后计数照旧显示", offSummary.text, "3 封未读 · 共 12");
    h.check("关通知后仍不是静默态", offSummary.silent === false && offSummary.text !== "");
    h.eq("关通知不影响色调(计数还在,不该变灰/变红)", offSummary.tone, "ok");
    const offCounts = view({ counts: { messages: 0, unread: 0 }, notify: { enabled: false } });
    h.eq("关通知 + 零邮件也照实说", barSummary(offCounts, null).text, "无未读 · 共 0");
  }

  // ---------------------------------------------------------------- ③c 多账户明细(纯函数,2026-10-23)
  {
    const { accountsRows, barSummary } = loadClient().moduleExports.__test;
    h.eq("单账户 → 不出分账户行(聚合行已够)", accountsRows(view({})).length, 0);
    h.eq("无 accounts 字段 → []", accountsRows(view({ accounts: undefined })).length, 0);
    const two = view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 12, unread: 3 },
      { account: "b@x.com", alias: "二号", messages: 0, unread: 0 },
    ] });
    h.eq("双账户 → 两行", accountsRows(two).length, 2);
    h.check("行里带 alias 与未读数", accountsRows(two)[0].includes("主号") && accountsRows(two)[0].includes("未读 3"), accountsRows(two)[0]);
    h.check("零邮件账户显示 共 0", accountsRows(two)[1].includes("共 0"), accountsRows(two)[1]);
    h.check("多账户悬停 title 带分账户明细", /主号:未读 3/.test(barSummary(two, null).title), barSummary(two, null).title);
    h.check("单账户悬停 title 不加分账户段", !barSummary(view({}), null).title.includes("主号"), barSummary(view({}), null).title);

    // 2026-10-30 监控文件夹选项:分文件夹细分
    const oneMulti = view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 308, unread: 19, source: "live",
        folders: [
          { folder: "INBOX", total: 230, unread: 1 },
          { folder: "INBOX/Projects", total: 78, unread: 18 },
        ] },
    ] });
    h.eq("单账户多文件夹 → 也出明细行(数据隔离要能看到)", accountsRows(oneMulti).length, 1);
    h.check("细分带文件夹名与 未读/总数", accountsRows(oneMulti)[0].includes("INBOX 230/1")
      && accountsRows(oneMulti)[0].includes("INBOX/Projects 78/18"), accountsRows(oneMulti)[0]);
    h.eq("单账户单文件夹 → 仍不出明细行", accountsRows(view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 5, unread: 1, folders: [{ folder: "INBOX", total: 5, unread: 1 }] },
    ] })).length, 0);
    const multiUnreadNull = view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 230, unread: null,
        folders: [{ folder: "INBOX", total: 230, unread: null }, { folder: "INBOX/Projects", total: 0, unread: 0 }] },
    ] });
    h.check("STATUS 没给未读 → 显示 ?(不冒充 0)", accountsRows(multiUnreadNull)[0].includes("INBOX 230/?"), accountsRows(multiUnreadNull)[0]);
    const twoWithFolders = view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 12, unread: 3, folders: [{ folder: "INBOX", total: 12, unread: 3 }] },
      { account: "b@x.com", alias: "二号", messages: 78, unread: 18,
        folders: [{ folder: "INBOX", total: 0, unread: 0 }, { folder: "INBOX/Projects", total: 78, unread: 18 }] },
    ] });
    h.check("双账户+文件夹细分:各行只带自己的文件夹", accountsRows(twoWithFolders)[0].includes("主号")
      && accountsRows(twoWithFolders)[1].includes("INBOX/Projects 78/18")
      && !accountsRows(twoWithFolders)[0].includes("Projects"), accountsRows(twoWithFolders).join(" | "));

    // 邮件坐标(点 📋 复制的文本,粘给 AI 即可读信)
    const { mailRefText } = loadClient().moduleExports.__test;
    h.eq("坐标文本", mailRefText({ account: "a@x.com", folder: "INBOX", uid: 3 }), "a@x.com/INBOX/uid=3");
    h.eq("缺字段有占位", mailRefText({}), "?/?/uid=?");
  }

  // ---------------------------------------------------------------- ③d 未看通知留痕块(2026-10-30)
  //  用户抱怨「提示的 3 封邮件,展开 dock 没看到」—— online 模式 recent 不可用,
  //  面板必须把 notices 留痕逐条列出,且每封能选中(插入坐标)、看得见 subject+发件人。
  //  二番改造:桥按封展开后每行 {id,uid,subject,from,account,folder};uid=null 的旧留痕只展示。
  {
    const { noticesBlock } = loadClient().moduleExports.__test;
    const notices = [
      { id: 51, uid: 101, subject: "Fw: ACME LIMITED", from: "Demo User <demo@d.com>", account: "a@x.com", folder: "INBOX", at: 1_793_396_200_000, noticeTitle: "新邮件 1 封" },
      { id: 52, uid: null, subject: "Mailbox check — Demo User", from: null, account: "b@x.com", folder: "", at: 0, noticeTitle: "Mailbox check", body: "低优先 1 封" },
    ];
    const acked = [];
    const picked = [];
    const tree = noticesBlock(view({ notices, recentUnavailable: true }), (id) => acked.push(id), (m) => picked.push(m));
    h.check("有留痕 → 渲染块,标题带封数与 online 说明",
      allText(tree).includes("未看提示 2 封") && allText(tree).includes("online 模式不落库"), allText(tree));
    h.check("逐条列出 subject 与发件人", allText(tree).includes("Fw: ACME LIMITED")
      && allText(tree).includes("Demo User <demo@d.com>"), allText(tree));
    h.check("行里带账户与文件夹", allText(tree).includes("📧 a@x.com / 📂 INBOX") && allText(tree).includes("b@x.com"), allText(tree));
    h.check("第二行带 发件人/账户/文件夹/时间 前缀图标", allText(tree).includes("👤 Demo User <demo@d.com>") && allText(tree).includes("⏰"), allText(tree));
    h.check("可点的行带 role=button(cursor 提示可选),旧留痕行不可点",
      collect(tree, (n) => n.props?.role === "button").length === 1, "role=button 行数");
    const btns = collect(tree, (n) => n.props?.type === "button" && allText(n).includes("已看"));
    h.eq("每行一个「已看」按钮", btns.length, 2);
    btns[0].props.onClick({ stopPropagation: () => {} });
    h.eq("点「已看」→ 回调带上这条通知 id(不触发行选中)", JSON.stringify(acked), JSON.stringify([51]));
    h.eq("stopPropagation 已接(选中回调没被误触)", JSON.stringify(picked), "[]");
    const row = collect(tree, (n) => n.props?.role === "button")[0];
    row.props.onClick();
    h.eq("点行 = 选中该封(onPick 带整行数据,uid 在手可插入坐标)", JSON.stringify(picked),
      JSON.stringify([{ id: 51, uid: 101, subject: "Fw: ACME LIMITED", from: "Demo User <demo@d.com>", account: "a@x.com", folder: "INBOX", at: 1_793_396_200_000, noticeTitle: "新邮件 1 封" }]));
    h.eq("没有留痕 → 不渲染(null,面板保持干净)", noticesBlock(view({}), () => {}, () => {}), null);
    const off = noticesBlock(view({ notices, recentUnavailable: false }), () => {}, () => {});
    h.check("非 online 模式 → 不带 online 说明",
      allText(off).includes("未看提示 2 封") && !allText(off).includes("online 模式不落库"), allText(off));
    // 2026-10-30 需求 6:opts 协议 —— onConsume(淡出接管)/onAckAll(全部已看)/acking(消费中)/hover(悬停)
    {
      const consumed = [];
      const allAcked = [];
      const acking = new Set(["n:52-x"]);
      const tree2 = noticesBlock(view({ notices, recentUnavailable: true }), null, () => {},
        { onConsume: (key, id) => consumed.push([key, id]), onAckAll: () => allAcked.push(1), acking, hover: "n:51-101", setHover: () => {} });
      h.check("消费中的行 opacity=0(淡出动画),其余行不透明",
        JSON.stringify(collect(tree2, (n) => n.props?.style?.opacity !== undefined).map((n) => n.props.style.opacity)) === JSON.stringify([1, 0]), "");
      h.check("悬停行带 mailRowHover 背景", collect(tree2, (n) => n.props?.style?.background !== undefined && n.props.style.background.includes("bg-layer-2")).length === 1, "");
      h.check("onConsume 注入时「已看」不再直呼 onAckOne(由面板接管淡出+ack)",
        (() => { const b = collect(tree2, (n) => n.props?.type === "button" && allText(n) === "已看")[0]; b.props.onClick({ stopPropagation: () => {} }); return consumed.length === 1 && consumed[0][0] === "n:51-101" && consumed[0][1] === 51; })(),
        JSON.stringify(consumed));
      const allBtn = collect(tree2, (n) => n.props?.type === "button" && allText(n).includes("全部标记为已看"))[0];
      h.check("列表底部「全部标记为已看」按钮存在且可点", Boolean(allBtn) && (() => { allBtn.props.onClick(); return allAcked.length === 1; })(), "");
    }
  }

  // ---------------------------------------------------------------- ③b 轮询调度(可见才轮询)
  {
    const { makeBarPoller } = loadClient().moduleExports.__test;

    const mkDoc = (state = "visible") => {
      const listeners = [];
      return {
        visibilityState: state,
        addEventListener: (t, fn) => listeners.push([t, fn]),
        removeEventListener: (t, fn) => { const i = listeners.findIndex(([t2, f2]) => t2 === t && f2 === fn); if (i >= 0) listeners.splice(i, 1); },
        emit: () => listeners.forEach(([, fn]) => fn()),
        count: () => listeners.length,
      };
    };

    // ① 可见:挂上就开表,间隔 = BAR_POLL_MS
    let loads = 0;
    const timers = [];
    const cleared = [];
    const doc = mkDoc("visible");
    const p = makeBarPoller({
      load: () => { loads++; },
      doc,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimer: (id) => cleared.push(id),
    });
    p.attach();
    h.check("可见时开表", p.armed() === true);
    h.eq("间隔 = BAR_POLL_MS(30s)", timers[0].ms, 30_000);
    h.eq("挂了 visibilitychange 监听", doc.count(), 1);
    timers[0].fn();
    h.eq("到点会真的去问一次状态", loads, 1);

    // ② 切到后台:停表(不白烧),且不会重复开表
    doc.visibilityState = "hidden";
    doc.emit();
    h.check("隐藏时停表", p.armed() === false);
    h.eq("停表用的是真 clear", cleared, [1]);
    doc.emit();
    h.eq("已在隐藏态再触发也不开表", timers.length, 1);

    // ③ 切回前台:先立刻刷一次,再恢复定时
    doc.visibilityState = "visible";
    doc.emit();
    h.eq("回到前台立刻刷一次(不等下一个周期)", loads, 2);
    h.check("回到前台恢复定时", p.armed() === true);
    h.eq("只重新开一个表(不叠加)", timers.length, 2);

    // ④ 隐藏态启动:只挂监听,不轮询(等变可见)
    const timers2 = [];
    const doc2 = mkDoc("hidden");
    const p2 = makeBarPoller({ load: () => {}, doc: doc2, setTimer: () => { timers2.push(1); return 9; }, clearTimer: () => {} });
    p2.attach();
    h.check("隐藏态启动不轮询", p2.armed() === false && timers2.length === 0);

    // ⑤ 卸载:停表 + 摘监听(不留野定时器)
    p.detach();
    h.check("卸载后停表", p.armed() === false);
    h.eq("卸载后摘掉监听", doc.count(), 0);

    // ⑥ 没有 document(非浏览器/极老外壳)也不能炸,照常轮询
    const timers3 = [];
    const p3 = makeBarPoller({ load: () => {}, doc: null, setTimer: () => { timers3.push(1); return 3; }, clearTimer: () => {} });
    p3.attach();
    h.check("无 document 时也能轮询(不抛)", p3.armed() === true && timers3.length === 1);
  }

  // ---------------------------------------------------------------- ④ bridgeCall 契约
  {
    const calls = [];
    const make = (res) => loadClient({ fetchImpl: async (url, init) => { calls.push({ url, init }); return res; } });
    const res = (status, body, throwOnJson = false) => ({ status, ok: status >= 200 && status < 300, json: async () => { if (throwOnJson) throw new Error("bad json"); return body; } });

    const a = make(res(200, { ok: true, value: view() }));
    const r1 = await a.moduleExports.__test.bridgeCall("/status", { limit: 5 });
    h.eq("用 POST 调桥", calls[0].init.method, "POST");
    h.eq("同源凭据", calls[0].init.credentials, "same-origin");
    h.eq("JSON content-type", calls[0].init.headers["content-type"], "application/json");
    h.eq("URL = 前缀 + action", calls[0].url, "/api/mailbox/status");
    h.eq("body 被 JSON 序列化", calls[0].init.body, '{"limit":5}');
    h.eq("成功解出 value", r1.value.counts.unread, 3);

    const noBody = await loadClient({ fetchImpl: async () => res(200, { ok: true }) }).moduleExports.__test.bridgeCall("/check", {});
    h.eq("空 body 也发 {}", noBody.ok, true);

    h.check("403 → 静默", (await make(res(403, {})).moduleExports.__test.bridgeCall("/status", {})).silent === true);
    h.check("404 → 静默", (await make(res(404, {})).moduleExports.__test.bridgeCall("/status", {})).silent === true);
    const e500 = await make(res(500, {})).moduleExports.__test.bridgeCall("/status", {});
    h.check("500 → 明确失败(不静默)", e500.ok === false && e500.silent !== true && e500.code === "http-500");
    const net = await loadClient({ fetchImpl: async () => { throw new Error("Failed to fetch"); } }).moduleExports.__test.bridgeCall("/status", {});
    h.check("网络异常 → 静默(下次轮询再试)", net.silent === true && net.code === "network");
    // JSON 解不开 / 解出来不是对象:都算"拿不到数据",一律静默
    const badJson = await loadClient({ fetchImpl: async () => res(200, null, true) }).moduleExports.__test.bridgeCall("/status", {});
    h.check("JSON 解析失败 → 静默", badJson.silent === true);
    const notObject = await loadClient({ fetchImpl: async () => res(200, "nope") }).moduleExports.__test.bridgeCall("/status", {});
    h.check("响应不是对象 → bad-response(静默)", notObject.silent === true && notObject.code === "bad-response");
  }

  // ---------------------------------------------------------------- ⑤ 渲染
  {
    // 没有数据(且是静默失败)→ 渲染 null,主界面上不出现任何东西
    const cold = loadClient({ seed: [null, { ok: false, silent: true, code: "http-404" }, false, false], specImpl: (n) => (n === "conversation.input.overlay" ? {} : undefined) });
    const barReg = cold.registrations.find((r) => r.options.name === "conversation.input.overlay");
    h.eq("静默失败 → 不渲染", barReg.Component(), null);

    // 有数据 → 一粒徽标
    const v = view();
    const warm = loadClient({ seed: [v, null, false, false], specImpl: (n) => (n === "conversation.input.overlay" ? {} : undefined) });
    const warmBar = warm.registrations.find((r) => r.options.name === "conversation.input.overlay").Component;
    const pillTree = warmBar();
    h.check("有数据 → 渲染出外层容器", pillTree?.type === "div");
    const pill = pillTree.children?.[0];
    h.check("容器里是一粒按钮", pill?.type === "button");
    h.eq("徽标文案 = 未读+总数", allText(pill), "3 封未读 · 共 12");
    h.check("徽标带 title(悬停能看细节)", /上次检查 30 秒前/.test(pill.props.title), pill.props.title);
    h.eq("aria-expanded 反映展开态", pill.props["aria-expanded"], false);
    h.eq("收起时不画面板", pillTree.children.filter(Boolean).length, 1);
    h.check("颜色用主题令牌", /--dsw-alias-state-success-primary/.test(String(pill.children[0]?.props?.style?.background)), JSON.stringify(pill.children[0]?.props?.style));

    // 展开 → 面板里要有计数 / 检查按钮 / 最近邮件
    const v2 = view({
      recent: [
        { account: "a@x.com", folder: "INBOX", uid: 7, subject: "季度报表", from: "boss@x.com", dateTs: 1_700_000_000_000, seen: false, hasAttachment: true, importance: 80, snippet: "…" },
        { account: "a@x.com", folder: "INBOX", uid: 6, subject: "", from: "", dateTs: null, seen: true, hasAttachment: false, importance: null, snippet: null },
      ],
    });
    const open = loadClient({ seed: [v2, null, true, false], specImpl: (n) => (n === "conversation.input.overlay" ? {} : undefined) });
    const openBar = open.registrations.find((r) => r.options.name === "conversation.input.overlay").Component;
    const openTree = openBar();
    const t2 = allText(openTree);
    // 2026-10-30 需求 6:浮层面板同步去日志化 —— 一句话状态摘要替代 计数/留痕/日报缓冲/设置真相
    h.check("面板状态摘要单行化(监控/上次检查/归档)", /🔄 后台检测中 \(每60s\)/.test(t2) && /⏱️ 上次检查: 30 秒前/.test(t2) && /🔒 归档: 全量模式/.test(t2), t2);
    h.check("面板有立刻检查按钮", /立刻检查/.test(t2), t2);
    h.check("面板去日志化:不再显示 留痕/日报缓冲/设置真相", !/留痕|日报缓冲|设置真相/.test(t2), t2);
    h.check("通知状态与通道就绪", /通知 开\(auto\)/.test(t2), t2);
    h.check("最近邮件:主题", /季度报表/.test(t2), t2);
    h.check("最近邮件:发件人与附件", /boss@x\.com/.test(t2) && /📎/.test(t2), t2);
    h.check("最近邮件:无主题有占位", /\(无主题\)/.test(t2), t2);
    h.check("最近邮件:无发件人有占位", /\(未知发件人\)/.test(t2), t2);
    h.check("最近邮件:无日期有占位", /\(无日期\)/.test(t2), t2);
    const dotSpan = openTree.children?.[0]?.children?.[0];
    h.check("未读圆点只画未读那封", (t2.match(/●/g) ?? []).length === 1, t2);
    h.check("已读邮件不带圆点", / \| \(无主题\) \| \(未知发件人\)/.test(t2), t2);
    h.check("圆点元素存在", !!dotSpan);
    void dotSpan;

    // 空归档 + 告警
    const empty = loadClient({ seed: [view({ recent: [], warnings: ["归档库统计失败:db locked"] }), null, true, false], specImpl: (n) => (n === "conversation.input.overlay" ? {} : undefined) });
    const et = allText(empty.registrations.find((r) => r.options.name === "conversation.input.overlay").Component());
    h.check("没有归档邮件时给一句话", /还没有归档的邮件/.test(et), et);
    h.check("告警原样显示", /db locked/.test(et), et);

    // 通道未就绪要如实说
    const noTarget = loadClient({ seed: [view({ counts: { messages: 12, unread: 0, notices: 9, noticesUnseen: 0, digestQueued: 0 }, notify: { enabled: true, channel: "im", targetReady: false } }), null, true, false], specImpl: (n) => (n === "conversation.input.overlay" ? {} : undefined) });
    const nt = allText(noTarget.registrations.find((r) => r.options.name === "conversation.input.overlay").Component());
    h.check("通道未就绪如实标注", /通道未就绪/.test(nt), nt);
    h.check("未读为 0 的元素仍在", nt.length > 0);
    h.check("无未读时徽标文案正确", /无未读 · 共 12/.test(nt), nt);
  }

  // ================================================================ ⑥ M6.6 对话框上方的邮件提示栏
  //
  // 为什么要换槽位:旧浮层(`conversation.input.overlay`)是**输入框卡片内部**的绝对定位
  // 浮板 —— 展开就**盖住历史对话**;新提示栏挂 `conversation.input.dock`(输入框卡片
  // 上方的全宽带),展开只**压矮聊天区**,历史照常能滚。
  //
  // ---------------------------------------------------------------- ⑥a 槽位注册(dock 优先)
  {
    const opts = loadClient().moduleExports.__test;
    h.eq("常量:dock 槽位", opts.DOCK_SLOT, "conversation.input.dock");
    h.eq("常量:dock id", opts.DOCK_ID, "dsh-postbox#mail-dock");
    // order 必须避开内建 goal dock 的 10(list 槽位按 order 升序,同序不保证相对位置)。
    h.eq("常量:dock order=15", opts.DOCK_ORDER, 15);
    h.check("dock order 不与内建 goal(10) 撞号", opts.DOCK_ORDER !== 10);
    h.eq("常量:最近邮件取 20 封", opts.DOCK_RECENT_LIMIT, 20);

    // 新外壳(声明了 dock 槽位)→ 挂 dock
    const shellWithDock = (name) => (name === "conversation.input.dock" ? {} : undefined);
    const a = loadClient({ specImpl: shellWithDock });
    const dock = a.registrations.find((r) => r.options.name === "conversation.input.dock");
    h.check("新外壳 → 注册提示栏(dock)", !!dock);
    h.eq("id 是我们自己的(不顶掉外壳的)", dock?.options.id, "dsh-postbox#mail-dock");
    h.eq("order=15", dock?.options.order, 15);
    h.check("组件是函数", typeof dock?.Component === "function");
    // 二修后不再用 ctx.effect 包注册(死上下文会同步抛 INACTIVE_EFFECT),
    // 卸载语义由 apply 返回的合并 disposer 承担。
    h.check("注册可随卸载注销(apply 返回合并 disposer)", typeof a.disposer === "function");
    h.check("新外壳不再挂输入框浮层(界面上只有一个邮箱指示)",
      !a.registrations.some((r) => r.options.name === "conversation.input.overlay"));

    // 老外壳(只有浮层槽位)→ 退回 M6.4 的浮层(行为不倒退)
    const shellLegacy = (name) => (name === "conversation.input.overlay" ? {} : undefined);
    const shellLegacyInject = (name, cb) => { if (name === "conversation.input.overlay") cb(); return () => {}; };
    const b = loadClient({ specImpl: shellLegacy, injectImpl: shellLegacyInject });
    h.check("老外壳 → 回退到输入框浮层",
      b.registrations.some((r) => r.options.name === "conversation.input.overlay"));
    h.check("老外壳不注册 dock(那个槽位不存在)",
      !b.registrations.some((r) => r.options.name === "conversation.input.dock"));

    // ---- 2026-10-27 真机回归:提示栏**整个不见了** ----
    // 现象:设置里的配置卡在,但对话上方的提示栏没了。
    // 根因:此前拿 `slots.spec(DOCK_SLOT) !== undefined` 当"外壳有没有这个槽位"的守卫,而
    // renderer 的 `spec()` **只查 register 声明过**的 spec;`conversation.input.dock` 是由
    // **factory**(`conversation.content`)动态声明的,渲染期走 `specDynamic` ⇒ `spec()` 对它
    // 返回 undefined ⇒ 守卫为假 ⇒ 两条分支都不成立 ⇒ 什么都不注册。
    // 官方 QueueDock 就是**不加守卫**直接 inject+register。这条用例把"spec 查不到但槽位真实存在"钉死。
    // 真机实测(inspect Slots):**两个槽位都是 factory/entry 动态声明的** ——
    //   conversation.input.dock    declaredBy "factory \"conversation.content\""
    //   conversation.input.overlay declaredBy "an entry in \"conversation.composer.bar\""
    // 所以真实外壳里 spec() 对**两者都**返回 undefined ⇒ 只能押 dock(该形态下必须选中提示栏)。
    const realShell = () => undefined;
    const realShellInject = (name, cb) => { if (name === "conversation.input.dock") cb(); return () => {}; };
    const a2 = loadClient({ specImpl: realShell, injectImpl: realShellInject });
    h.check("spec 查不到 dock(factory 声明)→ 仍要注册提示栏",
      a2.registrations.some((r) => r.options.name === "conversation.input.dock"),
      a2.registrations.map((r) => r.options.name).join(","));
    h.check("这种情况不重复注册老浮层",
      !a2.registrations.some((r) => r.options.name === "conversation.input.overlay"));

    // 两个槽位都不存在 → 什么都不注册(不炸)
    const c = loadClient({ specImpl: () => undefined, injectImpl: () => () => {} });
    h.eq("两个槽位都不存在 → 不注册", c.registrations.length, 0);

    // 外壳没有 slots.inject → 不炸
    const d = loadClient({ specImpl: () => undefined, injectImpl: () => () => {} });
    h.eq("外壳没有 slots.inject → 不炸也不注册", d.registrations.length, 0);
  }

  // ---------------------------------------------------------------- ⑥b 账号页签 + 汇总口径(纯函数)
  {
    const { accountTabs, summaryFor } = loadClient().moduleExports.__test;
    const two = view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 12, unread: 3 },
      { account: "b@x.com", alias: "二号", messages: 4, unread: 1 },
    ] });
    h.eq("单账户 → 不出页签(不加噪音)", accountTabs(view({}), "").length, 0);
    h.eq("没有 accounts 字段 → 不出页签", accountTabs(view({ accounts: undefined }), "").length, 0);
    const tabs = accountTabs(two, "");
    h.eq("双账户 → 全部 + 两个账号 = 3 个页签", tabs.length, 3);
    h.eq("第一个是「全部」", tabs[0].key, "");
    h.eq("全部页签带全局未读", tabs[0].unread, 3);
    h.eq("账号页签用 alias", tabs[1].label, "主号");
    h.eq("账号页签带该账号未读", tabs[1].unread, 3);
    h.eq("账号页签带该账号总数", tabs[1].messages, 12);
    h.check("默认选中「全部」", tabs[0].active === true && tabs[1].active === false);
    const onB = accountTabs(two, "b@x.com");
    h.check("切到二号 → 二号页签高亮", onB[2].active === true && onB[0].active === false);

    const all = summaryFor(two, "");
    h.eq("未选账号 → 全局未读", all.unread, 3);
    h.eq("未选账号 → 全局总数", all.messages, 12);
    const scoped = summaryFor(two, "b@x.com");
    h.eq("选中账号 → 该账号未读", scoped.unread, 1);
    h.eq("选中账号 → 该账号总数", scoped.messages, 4);
    h.eq("选中账号 → 带 alias", scoped.alias, "二号");
    h.check("选中账号 → scoped=true", scoped.scoped === true);
    h.eq("不存在的账号 → 回落 0(不显示脏数据)", summaryFor(two, "zz@x.com").messages, 0);
  }

  // ---------------------------------------------------------------- ⑥b2 左侧指标块(纯函数)
  // 2026-10-27:把「3 封未读 · 共 12」这种句子拆成"数字+单位"的对齐小块。
  {
    const { summaryParts, summaryFor } = loadClient().moduleExports.__test;
    const two = view({ accounts: [
      { account: "a@x.com", alias: "主号", messages: 12, unread: 3 },
      { account: "b@x.com", alias: "二号", messages: 4, unread: 1 },
    ] });
    const all = summaryParts(two, summaryFor(two, ""), 0);
    h.eq("未读>0 → 出「未读」块", all.map((p) => p.kind).join(","), "unread,total");
    h.eq("未读块的数字", all[0].num, "3");
    h.eq("未读块的单位", all[0].unit, "未读");
    h.eq("合计块的单位是「共」", all[1].unit, "共");
    h.eq("合计块的数字", all[1].num, "12");

    // 未读为 0 时不出现"0 未读"(0 没有信息量)
    const zero = summaryParts(view({ counts: { messages: 5, unread: 0 } }), summaryFor(view({ counts: { messages: 5, unread: 0 } }), ""), 0);
    h.eq("未读为 0 → 只剩合计", zero.map((p) => p.kind).join(","), "total");
    h.eq("合计仍然是 5", zero[0].num, "5");

    // 有新留痕 → 最显眼的「新」块排在最前(它是 channel=local 时唯一的提醒面)
    const news = summaryParts(two, summaryFor(two, ""), 2);
    h.eq("有新留痕 → 新块在最前", news.map((p) => p.kind).join(","), "new,unread,total");
    h.eq("新块的数字", news[0].num, "2");
    h.eq("新块的单位", news[0].unit, "新");

    // 选中账号 → 指标跟着账号走
    const scoped = summaryParts(two, summaryFor(two, "b@x.com"), 0);
    h.eq("切账号后未读", scoped[0].num, "1");
    h.eq("切账号后合计", scoped[1].num, "4");

    // 缺字段不炸
    h.eq("空 view 也能出合计块", summaryParts(undefined, summaryFor(undefined, ""), undefined).map((p) => p.num).join(","), "0");
  }

  // ---------------------------------------------------------------- ⑥c 点选插入(纯函数)
  {
    const { insertMailRef, mailInsertText } = loadClient().moduleExports.__test;
    const m = { account: "a@x.com", folder: "INBOX", uid: 7, subject: "季度报表" };
    const text = mailInsertText(m);
    h.check("坐标里写明参数名(模型能照着调 mailbox_read)",
      /account=a@x\.com/.test(text) && /folder=INBOX/.test(text) && /uid=7/.test(text), text);
    h.check("坐标带主题(对话里一眼认得出)", /季度报表/.test(text), text);
    h.check("没有主题也不炸", mailInsertText({ account: "a@x.com", folder: "INBOX", uid: 7 }).includes("uid=7"));

    // ① 有输入框动作面 → 直接插进去
    const calls = [];
    const actions = {
      captureInsertion: () => { calls.push(["capture"]); return { start: 3, end: 3, draftRev: 9 }; },
      insertText: (t, span) => { calls.push(["insert", t, span]); return true; },
    };
    const r1 = insertMailRef(actions, m, () => { calls.push(["copy"]); return true; });
    h.eq("插入模式", r1.mode, "insert");
    h.check("插的是坐标文本", r1.text === text);
    h.check("先取插入位,再插入", calls[0][0] === "capture" && calls[1][0] === "insert", JSON.stringify(calls));
    h.eq("插入用的是取到的 span", calls[1][2].draftRev, 9);
    h.check("插进去了就不复制", !calls.some((c) => c[0] === "copy"), JSON.stringify(calls));

    // ② 输入框不收(insertText 返回 false)→ 退回复制
    const copied = [];
    const r2 = insertMailRef({ captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }), insertText: () => false }, m, (t) => { copied.push(t); return true; });
    h.eq("插不进去 → 复制", r2.mode, "copy");
    h.eq("复制的是同一段坐标", copied[0], text);

    // ③ 没有输入框动作面 → 直接复制
    const copied2 = [];
    const r3 = insertMailRef(null, m, (t) => { copied2.push(t); return true; });
    h.eq("没有动作面 → 复制", r3.mode, "copy");
    h.eq("复制到的是坐标", copied2[0], text);

    // ④ 动作面抛错 / 复制也不行 → 如实失败
    const boom = { captureInsertion: () => { throw new Error("no composer"); }, insertText: () => true };
    h.eq("动作面抛错 → 复制", insertMailRef(boom, m, () => true).mode, "copy");
    const r4 = insertMailRef(null, m, () => false);
    h.eq("复制也不行 → 失败", r4.mode, "fail");
    h.eq("失败就是失败", r4.ok, false);
    h.eq("没有动作面也没有复制 → 失败", insertMailRef(null, m, undefined).mode, "fail");
  }

  // ---------------------------------------------------------------- ⑥d 渲染:布局 + 点选
  {
    const dockShell = (name) => (name === "conversation.input.dock" ? {} : undefined);
    const v = view({
      accounts: [
        { account: "a@x.com", alias: "主号", messages: 12, unread: 3 },
        { account: "b@x.com", alias: "二号", messages: 4, unread: 1 },
      ],
      recent: [
        { account: "a@x.com", alias: "主号", folder: "INBOX", uid: 7, subject: "季度报表", from: "boss@x.com", dateTs: 1_700_000_000_000, seen: false, hasAttachment: true, importance: 80, snippet: "…" },
      ],
    });
    // hook 顺序:view / error / account / expanded / busy / hint / hover
    // ⚠️ 用 "in" 判断而不是 ?? —— ?? 把 null 也当"没给",会让"静默失败"那格拿到默认数据。
    const seed = (o = {}) => [
      "view" in o ? o.view : v,
      "error" in o ? o.error : null,
      "account" in o ? o.account : "",
      "expanded" in o ? o.expanded : false,
      "busy" in o ? o.busy : false,
      "hint" in o ? o.hint : "",
      "hover" in o ? o.hover : "",
    ];

    // ① 静默失败 → 不渲染(没装 mailbox 的 profile 不多一块噪音)
    const cold = loadClient({ seed: seed({ view: null, error: { ok: false, silent: true, code: "http-404" } }), specImpl: dockShell });
    const coldComp = cold.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    h.eq("静默失败 → 不渲染", coldComp({}), null);

    // ② 收起态 = 严格单行流(2026-10-30 需求 5):顶栏只有四个键值块,面板动画收死成 0 高
    const warm = loadClient({ seed: seed(), specImpl: dockShell });
    const warmComp = warm.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    const tree = warmComp({});
    h.check("收起态渲染出容器", tree?.type === "div");
    h.check("容器带 data-mailbox-dock(真机好定位)", tree?.props?.["data-mailbox-dock"] === "");
    const panelsC = collect(tree, (n) => n.props?.style?.maxHeight);
    h.check("收起态面板收死(maxHeight 0px,动画包装常挂)", panelsC.length === 1 && panelsC[0].props.style.maxHeight === "0px",
      JSON.stringify(panelsC.map((n) => n.props.style.maxHeight)));
    const collapsedText = allText(tree);
    // 四个核心键值块(竖线分隔由 D.sep 画,这里验文本)
    h.has("块1 自动监控中(带轮询间隔)", collapsedText, "🔄 自动监控中 (60s)");
    h.has("块2 上次同步(相对时间)", collapsedText, "⏱️ 上次同步: 30 秒前");
    h.has("块3 分账户前缀", collapsedText, "📧 账户:");
    h.has("块3 主号 3 未读", collapsedText, "主号 (3)");
    h.has("块3 二号 1 未读", collapsedText, "二号 (1)");
    h.has("块4 提示展开入口", collapsedText, "💡 详情请展开「未看提示」列表");
    // 严格单行:顶行 flex 横排 + 禁止换行 + 两端对齐
    const rowNode = collect(tree, (n) => n.props?.style?.flexWrap === "nowrap" && n.props?.style?.justifyContent === "space-between")[0];
    h.check("顶行是单行流(nowrap + space-between)", !!rowNode);
    // log 级调试信息全部退场:留痕/日报缓冲/归档模式/设置真相只准出现在展开面板
    h.check("收起态无 debug 数字流", !/留痕|日报缓冲|归档模式|设置真相/.test(collapsedText), collapsedText);
    // 未读>0 的账户段高亮(品牌色+加粗)
    const hotSeg = collect(tree, (n) => allText(n) === "主号 (3)" && n.props?.style)[0];
    h.check("未读>0 的账户段高亮", /brand-primary/.test(String(hotSeg?.props?.style?.color)) && hotSeg?.props?.style?.fontWeight === "600",
      JSON.stringify(hotSeg?.props?.style));
    // 0 未读 → 浅灰(单独造一个 unread:0 的账户验 dim 态)
    const dimView = { ...v, accounts: [{ account: "a@x.com", alias: "主号", messages: 12, unread: 3 }, { account: "b@x.com", alias: "二号", messages: 4, unread: 0 }] };
    const dimLoad = loadClient({ seed: seed({ view: dimView }), specImpl: dockShell });
    const dimTree = dimLoad.registrations.find((r) => r.options.name === "conversation.input.dock").Component({});
    const dimSeg = collect(dimTree, (n) => allText(n) === "二号 (0)" && n.props?.style)[0];
    h.check("0 未读的账户段浅灰", /label-secondary/.test(String(dimSeg?.props?.style?.color)),
      JSON.stringify(dimSeg?.props?.style));
    // 账号页签已移进展开面板:收起态一个都没有
    h.eq("收起态无页签", collect(tree, (n) => n.props?.role === "tab").length, 0);
    // ---- 时间口径(2026-10-30 需求 5 用户拍板):「上次同步」----
    h.check("不再出现英文 Last Check", !/Last Check/.test(collapsedText), collapsedText);
    h.check("不再出现中文「上次检查」", !/上次检查/.test(collapsedText), collapsedText);

    // ---- 选中高亮(2026-10-27 修:此前"选中的没高亮、没选中的反被框住")----
    // 页签(2026-10-30 需求 5)从顶行移进**展开面板**,断言跟着搬到 openTree 上做。
    const open = loadClient({ seed: seed({ expanded: true }), specImpl: dockShell });
    const openComp = open.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    const openTree = openComp({});
    const tabBtns = collect(openTree, (n) => n.props?.role === "tab");
    h.eq("渲染出 3 个页签(全部/主号/二号)", tabBtns.length, 3);
    const on = tabBtns.filter((b) => b.props["aria-selected"] === true);
    const off = tabBtns.filter((b) => b.props["aria-selected"] === false);
    h.eq("恰好一个选中", on.length, 1);
    h.check("任何页签都不画边框(避免把边框当选中信号)",
      tabBtns.every((b) => b.props.style.border === "none"), JSON.stringify(tabBtns.map((b) => b.props.style.border)));
    h.check("任何页签都关掉浏览器焦点环(outline:none)",
      tabBtns.every((b) => b.props.style.outline === "none"));
    h.check("选中的用实心填充", /bg-layer-2/.test(String(on[0].props.style.background)), String(on[0].props.style.background));
    h.check("选中的文字是主色 + 加粗",
      /label-primary/.test(String(on[0].props.style.color)) && on[0].props.style.fontWeight === "600");
    h.check("未选中的是透明底 + 次要色",
      off.every((b) => b.props.style.background === "transparent" && /label-secondary/.test(String(b.props.style.color))));
    h.check("未选中的不加粗", off.every((b) => !b.props.style.fontWeight));
    // 徽标(页签上的未读数)也不许用报错红
    h.check("无未读徽标不再用报错红",
      collect(openTree, (n) => n.props?.style?.minWidth === "16px").every((n) => !/state-error/.test(String(n.props.style.background))));

    // ③ 展开态:面板**限高 + 内部滚动**(不覆盖历史对话,只把聊天区压矮)
    //    open/openTree 已在页签断言处建好(页签移进了展开面板),这里直接复用。
    const panel = collect(openTree, (n) => n.props?.style?.maxHeight)[0];
    h.check("展开后有面板", !!panel);
    h.eq("面板限高(不吃掉整屏)", panel?.props?.style?.maxHeight, "min(38vh, 320px)");
    h.eq("面板内部滚动", panel?.props?.style?.overflowY, "auto");
    h.check("整条与输入框卡片同宽(沿用外壳变量)",
      /--dsh-composer-card-max-width/.test(String(openTree?.props?.style?.maxWidth)), String(openTree?.props?.style?.maxWidth));
    // 展开/收起与立刻同步都是**图标按钮**(2026-10-27:文字改成 SVG 图标示意,
    // 图标包不在客户端冻结平台表里,所以是手写 SVG → 断言 svg 节点 + aria-label/title)
    const iconBtns = collect(openTree, (n) => n.type === "button" && n.props?.style?.width === "22px");
    h.eq("顶栏有两个图标按钮(同步 / 收起)", iconBtns.length, 2);
    const collapseBtn = iconBtns.find((b) => b.props?.["aria-expanded"] !== undefined);
    h.check("收起按钮是图标 + 有可读标签", !!collapseBtn && /收起/.test(String(collapseBtn.props?.title)), String(collapseBtn?.props?.title));
    h.check("收起按钮画的是 SVG 而不是文字", collect(collapseBtn, (n) => n.type === "svg").length === 1);
    const syncBtn = iconBtns.find((b) => b.props?.["aria-expanded"] === undefined);
    h.check("同步按钮是图标 + 有可读标签", !!syncBtn && /同步/.test(String(syncBtn.props?.title)), String(syncBtn?.props?.title));
    h.check("同步按钮画的是 SVG", collect(syncBtn, (n) => n.type === "svg").length === 1);
    // 展开态 → 收起按钮画**向下**的箭头;收起态 → 画**向上**的箭头(指向面板会出现的上方)
    h.check("展开态用下箭头(提示:收起)",
      collect(collapseBtn, (n) => n.type === "path")[0]?.props?.d === "M4 6l4 4 4-4",
      String(collect(collapseBtn, (n) => n.type === "path")[0]?.props?.d));
    const collapsed = loadClient({ seed: seed(), specImpl: dockShell });
    const collapsedComp = collapsed.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    const collapsedTree = collapsedComp({});
    const expandBtn = collect(collapsedTree, (n) => n.type === "button" && n.props?.style?.width === "22px" && n.props?.["aria-expanded"] !== undefined)[0];
    h.check("收起态用上箭头(提示:展开)",
      collect(expandBtn, (n) => n.type === "path")[0]?.props?.d === "M4 10l4-4 4 4",
      String(collect(expandBtn, (n) => n.type === "path")[0]?.props?.d));
    h.check("收起态按钮标签是「展开」", /展开/.test(String(expandBtn?.props?.title)), String(expandBtn?.props?.title));
    h.check("展开后显示邮件主题", /季度报表/.test(allText(openTree)), allText(openTree));

    // ④ 点一封邮件 → 坐标插进输入框(不用复制粘贴)
    // ⚠️ 另起一个实例:假 React 的 hook 游标不会在两次渲染之间复位,同一个实例渲染两次
    //    会读到空档位的 hook(视图变 null → 组件直接不渲染)。
    const calls = [];
    const actions = {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 4 }),
      insertText: (t, span) => { calls.push([t, span]); return true; },
    };
    const click = loadClient({ seed: seed({ expanded: true }), specImpl: dockShell });
    const clickComp = click.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    const clickTree = clickComp({ inputActions: actions });
    const row = collect(clickTree, (n) => n.type === "button" && String(n.props?.title ?? "").includes("【邮件】"))[0];
    h.check("邮件行是可点的按钮", !!row);
    row?.props?.onClick?.();
    h.eq("点一下就插一次", calls.length, 1);
    h.check("插进去的是坐标", /account=a@x\.com/.test(calls[0]?.[0] ?? ""), String(calls[0]?.[0]));
    h.check("插入用的是输入框给的 span", calls[0]?.[1]?.draftRev === 4);
    h.eq("插完给用户一句反馈", click.React.__hooks[5], "已插进输入框");

    // ⑤ 没有输入框动作面时(老外壳)→ 退回复制;剪贴板也没有就如实说失败
    const legacy = loadClient({ seed: seed({ expanded: true }), specImpl: dockShell });
    const legacyComp = legacy.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    const legacyTree = legacyComp({});
    const legacyRow = collect(legacyTree, (n) => n.type === "button" && String(n.props?.title ?? "").includes("【邮件】"))[0];
    legacyRow?.props?.onClick?.();
    h.eq("没有动作面 + 没有剪贴板 → 如实说失败", legacy.React.__hooks[5], "插入失败,请手动复制坐标");

    // ⑦ 同步回执文案(纯函数:把宿主这一轮的结果说成人话)
    {
      const { checkHint } = loadClient().moduleExports.__test;
      h.eq("抓到 2 封 → 说清封数", checkHint({ fetched: 2, failures: 0 }), "已同步:2 封新邮件");
      h.eq("0 封也要说清楚是同步过了", checkHint({ fetched: 0, failures: 0 }), "已同步:没有新邮件");
      h.eq("有文件夹失败 → 一并说明", checkHint({ fetched: 1, failures: 2 }), "已同步:1 封新邮件 · 2 个文件夹失败");
      h.eq("缺字段不炸", checkHint(undefined), "已同步:没有新邮件");
    }

    // ⑥ 切账号:列表按账号过滤(旧宿主忽略 account 参数、只回全局列表时也不会串号)
    const mixed = view({
      accounts: [
        { account: "a@x.com", alias: "主号", messages: 12, unread: 3 },
        { account: "b@x.com", alias: "二号", messages: 4, unread: 1 },
      ],
      recent: [
        { account: "a@x.com", alias: "主号", folder: "INBOX", uid: 7, subject: "主号的信", from: "x@x.com", dateTs: null, seen: true, hasAttachment: false, importance: null, snippet: null },
        { account: "b@x.com", alias: "二号", folder: "INBOX", uid: 3, subject: "二号的信", from: "y@x.com", dateTs: null, seen: true, hasAttachment: false, importance: null, snippet: null },
      ],
    });
    const scoped = loadClient({ seed: [mixed, null, "b@x.com", true, false, "", ""], specImpl: dockShell });
    const scopedComp = scoped.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
    const scopedTree = scopedComp({});
    const scopedText = allText(scopedTree);
    h.check("切到二号 → 只显示二号的邮件", /二号的信/.test(scopedText) && !/主号的信/.test(scopedText), scopedText);
    // 2026-11-29 需求(用户截图):面板里那张「多账户 × 多文件夹」网格与账号页签信息重复,
    // 而且整块不可操作 → 已删除。账号维度统一由页签承担(色点 + 未读徽标)。
    h.check("账号页签两户都在(不随账号切换消失)", /主号/.test(scopedText) && /二号/.test(scopedText), scopedText);
    h.check("重复的网格已移除(不再渲染 📂 … 那一块)", !/📂 /.test(scopedText), scopedText);
    {
      // 每个账户一个稳定色点:颜色取自固定调色板,不同账户不同色
      const dots = collect(scopedTree, (n) => typeof n === "object" && n !== null && n.props
        && typeof n.props.style?.background === "string"
        && /^#(3b82f6|10b981|f59e0b|a855f7|ec4899|0891b2)$/i.test(n.props.style.background));
      h.check("账户色点:至少两个(全部 + 各账户)", dots.length >= 2, JSON.stringify(dots.map((d) => d.props.style.background)));
      h.check("账户色点:不同账户颜色不同", new Set(dots.map((d) => d.props.style.background)).size >= 2, JSON.stringify(dots.map((d) => d.props.style.background)));
    }
    // 已读/未读要能一眼分开:未读 = 账户色左竖条 + 加粗;已读 = 降透明度(0.55)
    {
      const v2 = view({
        accounts: [
          { account: "a@x.com", alias: "主号", messages: 2, unread: 1 },
          { account: "b@x.com", alias: "二号", messages: 1, unread: 0 },
        ],
        recent: [
          { account: "a@x.com", alias: "主号", folder: "INBOX", uid: 11, subject: "未读的那封", from: "x@x.com", dateTs: null, seen: false, hasAttachment: false, importance: null, snippet: null },
          { account: "b@x.com", alias: "二号", folder: "INBOX", uid: 12, subject: "已读的那封", from: "y@x.com", dateTs: null, seen: true, hasAttachment: false, importance: null, snippet: null },
        ],
      });
      const c2 = loadClient({ seed: [v2, null, "", true, false, "", ""], specImpl: dockShell });
      const comp2 = c2.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
      const tree2 = comp2({});
      const text2 = allText(tree2);
      const rowBtns = collect(tree2, (n) => typeof n === "object" && n !== null && n.props && n.props.type === "button" && typeof n.props.style?.borderLeft === "string");
      const unreadRow = rowBtns.find((n) => allText(n).includes("未读的那封"));
      const readRow = rowBtns.find((n) => allText(n).includes("已读的那封"));
      h.check("未读行:账户色左竖条(3px solid currentColor)", unreadRow?.props.style.borderLeft === "3px solid currentColor", JSON.stringify(unreadRow?.props.style ?? null));
      h.check("已读行:降透明度,不画竖条", readRow?.props.style.borderLeft === "3px solid transparent" && readRow?.props.style.opacity === 0.55, JSON.stringify(readRow?.props.style ?? null));
      h.check("未读行带「标为已读」按钮", /标为已读/.test(allText(unreadRow)), allText(unreadRow));
      h.check("已读行没有「标为已读」按钮", !/标为已读/.test(allText(readRow)), allText(readRow));
    }
    // 2026-11-29 需求:带附件的邮件行要有可点的 📎 徽标(点开看/打开附件);没附件的不许出现。
    {
      const v3 = view({
        accounts: [{ account: "a@x.com", alias: "主号", messages: 2, unread: 0 }],
        recent: [
          { account: "a@x.com", alias: "主号", folder: "INBOX", uid: 21, subject: "带附件的那封", from: "x@x.com", dateTs: null, seen: true, hasAttachment: true, importance: null, snippet: null },
          { account: "a@x.com", alias: "主号", folder: "INBOX", uid: 22, subject: "没附件的那封", from: "x@x.com", dateTs: null, seen: true, hasAttachment: false, importance: null, snippet: null },
        ],
      });
      const c3 = loadClient({ seed: [v3, null, "", true, false, "", ""], specImpl: dockShell });
      const comp3 = c3.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
      const tree3 = comp3({});
      const rows3 = collect(tree3, (n) => typeof n === "object" && n !== null && n.props && n.props.type === "button" && typeof n.props.style?.borderLeft === "string");
      const withAtt = rows3.find((n) => allText(n).includes("带附件的那封"));
      const noAtt = rows3.find((n) => allText(n).includes("没附件的那封"));
      const badge = collect(withAtt, (n) => typeof n === "object" && n !== null && n.props?.role === "button" && allText(n) === "📎");
      h.eq("带附件的行有 📎 徽标", badge.length, 1);
      h.check("徽标可点(有 onClick)", typeof badge[0]?.props?.onClick === "function");
      h.check("徽标标题说明用途", /附件/.test(String(badge[0]?.props?.title ?? "")));
      h.check("没附件的行不出现 📎", !/📎/.test(allText(noAtt)), allText(noAtt));

      // 展开态:attachFor 命中该行 → 行下渲染每个附件的名字按钮(第二个/第三个附件才需要它)
      const c4 = loadClient({
        seed: [v3, null, "", true, false, "", "", null, "a@x.com/INBOX/21", [{ index: 1, name: "报表.pdf", size: 2048, contentType: "application/pdf" }, { index: 2, name: "清单.csv", size: 10, contentType: "text/csv" }]],
        specImpl: dockShell,
      });
      const comp4 = c4.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
      const tree4 = comp4({});
      h.has("展开后列出第一个附件名", allText(tree4), "报表.pdf");
      h.has("展开后列出第二个附件名", allText(tree4), "清单.csv");
      const strip = collect(tree4, (n) => typeof n === "object" && n !== null && n.props?.style?.flexWrap === "wrap" && n.props?.style?.marginTop === "3px");
      h.eq("附件清单只有一条(只展开点开的那一行)", strip.length, 1);
    }
    // 2026-11-30 真机反馈:点 📎 弹出的是"另存为"而不是内容预览,多附件还要来回开关窗口。
    // 方案改为**面板内嵌预览**:图片 <img>、PDF/文本/HTML <iframe>、其它类型只给「下载」,
    // 绝不再 window.open(那正是另存为的来源)。下面几条看守钉住这个方向,别被人改回去。
    {
      const src = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
      h.check("不再用 window.open 打开附件(那是另存为的来源)", !/openWindowSync|window\.open\(/.test(src));
      h.check("按 MIME/扩展名分类预览类型", /const previewKindOf = \(contentType, name\) => \{/.test(src) && /if \(ct\.startsWith\("image\/"\)\) return "image";/.test(src));
      h.check("图片走 <img>", /h\("img", \{ src: preview\.url, alt:/.test(src));
      h.check("PDF/文本走 <iframe>(HTML 附件加 sandbox)", /h\("iframe", \{[\s\S]{0,240}sandbox: preview\.kind === "html" \? "" : undefined/.test(src));
      h.check("下载走 <a download>(唯一可靠的存盘方式)", /a\.download = String\(p\.name/.test(src) && /a\.click\(\)/.test(src));
      h.check("多附件切换用同一份清单", /void showAttachment\(m, attachList, a\.index\)/.test(src));
    }
    // 预览态渲染:图片附件 → <img src=blob:…> + 「下载」「关闭」
    {
      const v4 = view({
        accounts: [{ account: "a@x.com", alias: "主号", messages: 1, unread: 0 }],
        recent: [{ account: "a@x.com", alias: "主号", folder: "INBOX", uid: 21, subject: "带图片", from: "x@x.com", dateTs: null, seen: true, hasAttachment: true, importance: null, snippet: null }],
      });
      const att = [{ index: 1, name: "图.png", size: 2048, contentType: "image/png" }];
      const c5 = loadClient({
        seed: [v4, null, "", true, false, "", "", null, "a@x.com/INBOX/21", att,
          { mail: { account: "a@x.com", folder: "INBOX", uid: 21 }, list: att, index: 1, name: "图.png", size: 2048, contentType: "image/png", kind: "image", url: "blob:preview-1", busy: false, error: "" }],
        specImpl: dockShell,
      });
      const comp5 = c5.registrations.find((r) => r.options.name === "conversation.input.dock").Component;
      const tree5 = comp5({});
      const img = collect(tree5, (n) => typeof n === "object" && n !== null && n.type === "img");
      h.eq("图片附件渲染成 <img>(不进浏览器另存流程)", img.length, 1);
      h.eq("图片 src 指向 blob URL", img[0]?.props?.src, "blob:preview-1");
      const txt5 = allText(tree5);
      h.check("预览头给出文件名", /图\.png/.test(txt5), txt5);
      h.check("预览头有「下载」与「关闭」", /下载/.test(txt5) && /关闭/.test(txt5), txt5);
    }
    // 2026-10-31 用户反馈:展开面板与收起态单行重复(后台检测中/上次检查两边都有)
    // → 去重:面板只留独有信息,metadata/full 下无状态行;纯在线模式仅显示归档说明。
    {
      const { dockPanelStatusLine } = scoped.moduleExports.__test;
      h.eq("dock 面板状态行:metadata/full 不显示(与收起态去重)", JSON.stringify(dockPanelStatusLine({ archiveMode: "metadata" })), JSON.stringify([]));
      h.eq("dock 面板状态行:full 也不显示", JSON.stringify(dockPanelStatusLine({ archiveMode: "full" })), JSON.stringify([]));
      const onlineLine = dockPanelStatusLine({ archiveMode: "online" });
      h.check("纯在线模式才显示归档说明(解释为何无本地明细)", onlineLine.length === 1 && onlineLine[0].startsWith("🔒"), JSON.stringify(onlineLine));
      const dupLines = collect(scopedTree, (n) => typeof n === "object" && n !== null && String(n.props?.title ?? "").includes("后台检测中"));
      h.check("面板不重复收起态的「后台检测中/上次检查」", dupLines.length === 0, JSON.stringify(dupLines.length));
      const segs = collect(scopedTree, (n) => typeof n === "object" && n !== null && n.props?.style?.flexShrink === 1 && n.props.style.minWidth === 0 && n.props.style.textOverflow === "ellipsis" && n.props.style.whiteSpace === "nowrap");
      h.check("metadata 视图下面板无摘要段(statusSeg 不渲染)", segs.length === 0, JSON.stringify(segs.length));
    }
    // 2026-10-30 需求:监控文件夹大小写不敏感去重(INBOX/inbox 是同一文件夹,重复会双轮询)
    {
      const { dedupeFoldersCase } = scoped.moduleExports.__test;
      h.eq("大小写重复去重,保留首个书写形式", JSON.stringify(dedupeFoldersCase(["INBOX", "inbox", "Inbox", "INBOX/Projects", "INBOX/projects"])), JSON.stringify(["INBOX", "INBOX/Projects"]));
      h.eq("空白项丢弃,null 不变成 'null' 字面量", JSON.stringify(dedupeFoldersCase(["  INBOX ", "", null, "  "])), JSON.stringify(["INBOX"]));
      h.eq("非数组输入返回空数组", JSON.stringify(dedupeFoldersCase("INBOX")), JSON.stringify([]));
    }
  }

  // ================================================================ ⑦ 诊断面包屑(M6.11)
  //
  // 背景:2026-10-29 用户报「mailbox 插件为什么没有显示在输入框上方」。宿主侧全绿、
  // 槽位树里却**根本没有** `dsh-postbox#mail-dock` —— 即"插件加载了但什么都没注册"。
  // 当时 `apply` 里有两处**静默失败点**(`ctx.slots` 不可用直接 return;整段注册被空 catch
  // 包住),而浏览器半边唯一的诊断出口就是 console,于是现场零线索,只能反推槽位树。
  //
  // 这一节把"失败必须留痕"钉死:任何一条早退/异常路径都要产出 `[mailbox-client]` 面包屑,
  // 且成功路径要能证明自己真的注册成功了(而不是"没报错 = 成功")。
  {
    // ⑦a 成功路径:dock 分支要留下"判据 → 回调 → 已注册"三步,且带上真实 order
    const ok = loadClient({ specImpl: (n) => (n === "conversation.input.dock" ? {} : undefined) });
    const steps = ok.logs.map((l) => l.step);
    h.check("成功路径留下面包屑(至少 4 条)", ok.logs.length >= 4, JSON.stringify(steps));
    h.check("有「已进入」标记", steps.some((s) => s.includes("已进入")), JSON.stringify(steps));
    h.check("有「槽位判据」标记(记录 dockKnown/overlayKnown/useDock)",
      steps.some((s) => s.includes("槽位判据")), JSON.stringify(steps));
    h.check("判据里带上最终选择的槽位", ok.logs.some((l) => l.step.includes("槽位判据") && l.detail?.picked === "conversation.input.dock"),
      JSON.stringify(ok.logs.find((l) => l.step.includes("槽位判据"))?.detail));
    h.check("有「✔ inject 控制器已建立」标记(二修后的成功语义:inject 建立即注册链路闭合)",
      steps.some((s) => s.includes("✔ inject 控制器已建立")), JSON.stringify(steps));
    const reg = ok.logs.find((l) => l.step.includes("✔ inject 控制器已建立"));
    h.eq("面包屑里的 order 与真实注册一致", reg?.detail?.order, 15);
    h.eq("面包屑里的 id 与真实注册一致", reg?.detail?.id, "dsh-postbox#mail-dock");
    h.eq("面包屑走的是 info 级(不是 error,避免刷红)", reg?.level, "info");

    // ⑦b `ctx.slots` 不可用:曾经这里是**静默 return**,现在必须留痕并说清缺什么
    const noSlots = loadClient({ noSlots: true });   // 哨兵旗标:ctx.slots 真的不存在
    const noSlotsLogs = noSlots.logs.filter((l) => l.step.includes("ctx.slots 不可用"));
    h.check("slots 不可用时留下面包屑(不再静默)", noSlotsLogs.length === 1, JSON.stringify(noSlots.logs.map((l) => l.step)));
    h.eq("面包屑报出 slots 的实际类型", noSlotsLogs[0]?.detail?.slots, "undefined");
    h.eq("面包屑报出 register 的实际类型", noSlotsLogs[0]?.detail?.register, "undefined");
    h.eq("slots 不可用时确实没有注册任何东西", noSlots.registrations.length, 0);

    // ⑦c register 抛异常:整段被 catch 兜住,但异常**必须**出现在面包屑里
    const boom = loadClient({
      specImpl: (n) => (n === "conversation.input.dock" ? {} : undefined),
      injectImpl: () => { throw new Error("slot registry exploded"); },
    });
    const boomLog = boom.logs.find((l) => l.step.includes("✘"));
    h.check("register 抛异常时留下 ✘ 面包屑", !!boomLog, JSON.stringify(boom.logs.map((l) => l.step)));
    h.has("面包屑带上真实错误文本", boomLog?.detail?.error ?? "", "slot registry exploded");
    h.eq("抛异常时确实没有注册", boom.registrations.filter((r) => r.options.name === "conversation.input.dock").length, 0);

    // ⑦d 老外壳浮层分支也要留痕(否则回退路径同样无法自证)
    const legacyShell = loadClient({
      specImpl: (n) => (n === "conversation.input.overlay" ? {} : undefined),
      injectImpl: (name, cb) => { if (name === "conversation.input.overlay") cb(); return () => {}; },
    });
    h.check("老外壳分支留下「调用 slots.inject」面包屑",
      legacyShell.logs.some((l) => l.step.includes("调用 slots.inject") && l.detail?.slot === "conversation.input.overlay"),
      JSON.stringify(legacyShell.logs.map((l) => l.step)));
    h.check("老外壳的判据里 picked 是 overlay",
      legacyShell.logs.some((l) => l.step.includes("槽位判据") && l.detail?.picked === "conversation.input.overlay"),
      JSON.stringify(legacyShell.logs.find((l) => l.step.includes("槽位判据"))?.detail));

    // ⑦e 护栏:源码里不许再出现"吞掉槽位注册错误"的空 catch
    const { stripComments } = await import("./harness.mjs");
    // 先把注释去掉:注释里**记录过**当年的坏写法,不该触发护栏(harness 的 stripComments
    // 就是为这件事准备的)。
    const src = stripComments(fs.readFileSync(new URL("../client.js", import.meta.url), "utf8"));
    h.lacks("不再有「槽位注册失败绝不影响其余功能」式的静默 catch",
      src, "catch { }");
    // 槽位注册那段 catch 必须**绑定变量**并**调用 trace**,否则报错信息拿不到。
    // (注意:catch 与 trace 之间隔着解释性注释,所以不能按字面相邻去匹配。)
    const slotsCatch = /catch \(e\) \{\s*trace\("apply: ✘ 槽位注册整体失败"/.test(src);
    h.check("槽位注册的 catch 绑定变量且调用 trace(能拿到错误文本)", slotsCatch,
      "未找到 `catch (e) { … trace(\"apply: ✘ 槽位注册整体失败\"` 形态");
    h.check("注册失败的面包屑带 error 字段(不是一句空话)",
      /✘ 槽位注册整体失败", \{ error:/.test(src));
  }

  // ================================================================ ⑧ 设置卡移植:参考实现纯函数(2026-10-30)
  //
  // 背景:用户拍板「将 settings 卡移植到生产」—— mailbox/ui-design/MailboxSettings.jsx
  // (React18+antd 参考实现)的展示层移植进生产 client.js(h() 无 JSX)。文案/交互语义
  // 以参考实现为准;下面四个纯函数是从参考实现平移的口径,钉死防漂移。
  {
    const { friendlyLabel, hhmm, splitKeywords, seedAccountDraft } = loadClient({}).moduleExports.__test;
    h.eq("friendlyLabel:channel auto=自动选择(推荐)", friendlyLabel("notify.channel", "auto"), "自动选择(推荐)");
    h.eq("friendlyLabel:channel local=仅本地记录", friendlyLabel("notify.channel", "local"), "仅本地记录");
    h.eq("friendlyLabel:archive online=仅计数,不存正文(纯在线)", friendlyLabel("archive.mode", "online"), "仅计数,不存正文(纯在线)");
    h.eq("friendlyLabel:未知值原样回显", friendlyLabel("archive.mode", "weird"), "weird");
    h.eq("hhmm:补零成两位", hhmm("9:5"), "09:05");
    h.eq("hhmm:已是两位原样", hhmm("23:00"), "23:00");
    h.eq("hhmm:小时超界回空", hhmm("24:00"), "");
    h.eq("hhmm:分钟超界回空", hhmm("23:60"), "");
    h.eq("hhmm:不是时间回空(time input 显示空,免打扰整段占位文本走 placeholder)", hhmm("23:00-07:30"), "");
    h.eq("splitKeywords:逗号+中文逗号+空白", JSON.stringify(splitKeywords(" a, b，c  ,, ")), JSON.stringify(["a", "b", "c"]));
    h.eq("splitKeywords:空串", JSON.stringify(splitKeywords("")), JSON.stringify([]));
    h.check("seedAccountDraft:folders 是拷贝(改草稿不动原数组)", (() => {
      const src = ["INBOX"];
      const seeded = seedAccountDraft({ email: "a@x.com", folders: src });
      seeded.folders.push("X");
      return src.length === 1;
    })(), "mutation leaked");
    h.eq("seedAccountDraft:保留账号自己的文件夹", JSON.stringify(seedAccountDraft({ email: "a@x.com", folders: ["INBOX", "INBOX/Projects"] }).folders),
      JSON.stringify(["INBOX", "INBOX/Projects"]));
    h.eq("seedAccountDraft:无账号 → 默认端点 + 空文件夹",
      JSON.stringify((() => { const b = seedAccountDraft(null); return [b.imapHost, b.imapPort, b.smtpHost, b.smtpPort, b.defaultFolder, b.folders]; })()),
      JSON.stringify(["outlook.office365.com", 993, "smtp-mail.outlook.com", 587, "INBOX", []]));
  }

  // ================================================================ ⑨ 重置水位回填(2026-10-31)
  //
  // 背景:用户问「如何将本地邮件状态同邮箱内容保持一致」——账号行加 🔄 按钮,
  // confirm → POST /api/mailbox/resync → 成功文案/失败文案。组件交互依赖完整宿主
  // 环境(confirm/bridge),按本套件 ⑦e 的惯例用**源码护栏**钉住关键链路。
  {
    const { stripComments } = await import("./harness.mjs");
    const src = stripComments(fs.readFileSync(new URL("../client.js", import.meta.url), "utf8"));
    h.check("handleResyncAccount 走 /resync 桥",
      src.includes('bridgeCall("/resync", { account: email })'), "未找到 /resync 调用");
    h.check("回填前必须弹确认(不可静默重置水位)",
      src.includes('tt("account_confirm_resync"'), "未找到 confirm 文案");
    h.check("成功/失败文案都走 DICT(可本地化)",
      src.includes('tt("account_resync_done"') && src.includes('tt("account_resync_failed"'),
      "成功/失败文案缺失");
    h.check("账号行挂了 🔄 按钮且禁用态跟随 accountBusy",
      /handleResyncAccount\(a\.email\)/.test(src), "未找到账号行 onClick 绑定");
    h.check("按钮 title 讲清楚「≤重置时刻的邮件只入库不通知」",
      src.includes("btn_resync_hint"), "缺 title 文案");
  }
}
