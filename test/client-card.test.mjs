// test/client-card.test.mjs — 配置卡片的**回归护栏**(2026-10-15 真机首轮三个 bug 的看守)
//
// 真机首轮暴露的问题,每一条都在这里钉住,防止再犯:
//   ① 表单值的键必须是 volatile 节点名 `runtime`,不是命名空间 `mailbox`
//      —— 首版用错,7 个字段全空(截图实证)。
//   ② 宿主 revision 会因 loader 回写 simplify(config) 而前进 ⇒ 首次保存可能被拒,
//      卡片必须**自动用刷新后的 revision 重试一次**。
//   ③ 字段表必须覆盖 volatile 节点的**全部**叶子 —— 首版只有 7 项,通知渠道看不见。
import fs from "node:fs";
import vm from "node:vm";
import { createHarness } from "./harness.mjs";

export const title = "配置卡片(M6.0 修复):取值键 / 字段全集 / 冲突重试";

/** 在假外壳里加载 client.js,取出 __test(与 client-bundle.test.mjs 同一手法)。 */
function loadInternals() {
  const source = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const loadCalls = [];
  const sandbox = { window: { __ModuleLoader__: { load: (r) => loadCalls.push(r) } }, console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), useState: (v) => [typeof v === "function" ? v() : v, () => {}], useEffect: () => {}, useCallback: (fn) => fn };
  const mod = loadCalls[0].factory((id) => {
    if (id === "react") return React;
    throw new Error(`non-platform require: ${id}`);
  });
  return { mod, internals: mod.__test };
}

export async function run(h) {
  const { mod, internals } = loadInternals();
  const { FIELDS, GROUPS, buildOps, coerce, resolveRuntimeSection, saveWithRetry } = internals;
  const { SETTINGS_FIELDS } = await import("../lib/settings.js");

  // ---------- ① 取值键:runtime(节点名),不是 mailbox(命名空间) ----------
  h.eq("volatile 节点名导出为 runtime", mod.VOLATILE_KEY, "runtime");
  h.eq("按节点名取到子树", Object.keys(resolveRuntimeSection({ runtime: { notify: { enabled: true } } })).join(), "notify");
  h.eq("命名空间键只作兜底(不返回空)", Object.keys(resolveRuntimeSection({ mailbox: { notify: {} } })).join(), "notify");
  h.eq("两者都没有 → 空对象(不炸)", resolveRuntimeSection(undefined), {});
  h.eq("value 不是对象 → 空对象", resolveRuntimeSection("nope"), {});

  // ---------- ③ 字段全集 == host 的 SETTINGS_FIELDS(防"通知项又不见了") ----------
  const cardPaths = FIELDS.map((f) => f.path.join(".")).sort();
  const hostPaths = SETTINGS_FIELDS.map((f) => f.path).sort();
  h.eq("卡片字段 == volatile 叶子(21 项,含通知/收发字段)", cardPaths, hostPaths);
  h.check("通知组包含 botId/targetId/filter/日报", ["notify.botId", "notify.targetId", "notify.filter.skip", "notify.filter.only", "notify.dailyDigest.at", "notify.batch"]
    .every((p) => cardPaths.includes(p)));
  h.eq("分组覆盖 4 组", GROUPS.map((g) => g.id).join(","), "notify,watcher,archive,mail");
  h.check("收发组含正文截断与附件上限", ["mail.bodyLimit", "mail.attachMaxBytes"].every((p) => cardPaths.includes(p)));
  h.check("每个字段都有 label", FIELDS.every((f) => typeof f.label === "string" && f.label.length > 0));
  h.check("字段路径不含部署层(accounts/tokenDir)", !cardPaths.some((p) => p.startsWith("accounts") || p.startsWith("tokenDir")));

  // ---------- coerce:类型转换 ----------
  h.eq("int 从字符串", coerce({ type: "int" }, "300"), 300);
  h.eq("int 非法 → undefined(不写 NaN)", coerce({ type: "int" }, "abc"), undefined);
  h.eq("int 空串 → undefined(跳过)", coerce({ type: "int" }, ""), undefined);
  h.eq("bool 真值", coerce({ type: "bool" }, true), true);
  h.eq("bool 假值", coerce({ type: "bool" }, false), false);
  h.eq("list 逗号分隔 → 数组", coerce({ type: "list" }, "FIN, 发票 ,"), ["FIN", "发票"]);
  h.eq("list 本来就是数组 → 原样", coerce({ type: "list" }, ["a"]), ["a"]);
  h.eq("list 空串 → 空数组", coerce({ type: "list" }, ""), []);
  h.eq("str 原样", coerce({ type: "str" }, "23:00-08:00"), "23:00-08:00");

  // ---------- buildOps:路径前缀 + 列表字段 ----------
  const runtimeValue = { watcher: { pollIntervalSeconds: 60 }, notify: { importanceThreshold: 60, filter: { skip: [] } } };
  h.eq("路径前缀是 volatile 节点名",
    buildOps({ "watcher.pollIntervalSeconds": "300" }, runtimeValue),
    [{ op: "set", path: ["runtime", "watcher", "pollIntervalSeconds"], value: 300 }]);
  h.eq("列表字段写成数组",
    buildOps({ "notify.filter.skip": "FIN,发票" }, runtimeValue),
    [{ op: "set", path: ["runtime", "notify", "filter", "skip"], value: ["FIN", "发票"] }]);
  h.eq("布尔写成布尔",
    buildOps({ "notify.enabled": true }, runtimeValue),
    [{ op: "set", path: ["runtime", "notify", "enabled"], value: true }]);
  h.eq("没改就不提交", buildOps({ "watcher.pollIntervalSeconds": 60 }, runtimeValue), []);
  h.eq("没有任何草稿 → 空 ops", buildOps({}, runtimeValue), []);

  // ---------- ② 冲突重试:第一次被拒 → 用刷新后的 revision 再试一次 ----------
  const calls = [];
  const formFlaky = {
    mutate: async (ops, revision) => { calls.push(revision); return calls.length > 1; },
  };
  const ops = [{ op: "set", path: ["runtime", "watcher", "pollIntervalSeconds"], value: 300 }];
  const r1 = await saveWithRetry(formFlaky, ops, 0);
  h.eq("第一次被拒后重试成功", r1, { accepted: true, attempts: 2, reason: "retried" });
  h.eq("第一次带页面读到的 revision,第二次不带(用刷新后的)",
    calls.map((c) => (c === undefined ? "undefined" : c)).join(","), "0,undefined");

  const calls2 = [];
  const formAlwaysFail = { mutate: async (ops2, revision) => { calls2.push(revision); return false; } };
  const r2 = await saveWithRetry(formAlwaysFail, ops, 3);
  h.eq("两次都被拒 → 如实回报冲突", r2, { accepted: false, attempts: 2, reason: "conflict" });
  h.eq("仍然只尝试两次(不无限重试)", calls2.length, 2);

  const calls3 = [];
  const formOk = { mutate: async () => { calls3.push(1); return true; } };
  h.eq("一次成功 → attempts=1", (await saveWithRetry(formOk, ops, 5)).attempts, 1);
  h.eq("一次成功只调用一次", calls3.length, 1);

  const calls4 = [];
  const r4 = await saveWithRetry({ mutate: async () => { calls4.push(1); return true; } }, [], 0);
  h.eq("没有改动 → 不调用宿主", calls4.length, 0);
  h.eq("没有改动 → 视为成功且 reason=nochange", r4, { accepted: true, attempts: 0, reason: "nochange" });

  // ---------- ④ 直连 RPC:权威 revision + 真实错误(第三轮真机修复的核心)----------
  const { saveViaRemote, readNamespaceView, describeRefusal } = internals;
  const view = (revision, value) => ({ ns: "mailbox", revision, value, writable: true, mode: "host" });

  // 页面给的 form.state.revision 是挂载时的旧值(0),但宿主其实已经是 7 ⇒ 直连 RPC 现读现用
  const rpcCalls = [];
  const settingsFresh = {
    describe: async () => ({ ok: true, value: { namespaces: [view(7, { runtime: { watcher: { pollIntervalSeconds: 60 } } })] } }),
    mutate: async (ns, ops, revision) => { rpcCalls.push(revision); return { ok: true, value: { namespaces: [view(8)] } }; },
  };
  const rFresh = await saveViaRemote(settingsFresh, "mailbox", ops);
  h.eq("直连 RPC:一次成功", [rFresh.accepted, rFresh.attempts], [true, 1]);
  h.eq("直连 RPC:用的是**现读**的 revision(7),不是页面快照(0)", rpcCalls, [7]);

  // describe 拿到的 revision 过期(宿主的 revision 在 loader 回写后前进)⇒ 第一次失败,第二次用新 revision
  const rpcCalls2 = [];
  let describeRound = 0;
  const settingsRacing = {
    describe: async () => { describeRound += 1; return { ok: true, value: { namespaces: [view(describeRound === 1 ? 7 : 9)] } }; },
    mutate: async (ns, ops, revision) => {
      rpcCalls2.push(revision);
      return revision === 7 ? { ok: false, code: "SETTINGS_CONFLICT", error: { message: 'settings namespace "mailbox" changed since it was read (expected revision 7, now 9)' } } : { ok: true, value: { namespaces: [view(10)] } };
    },
  };
  const rRace = await saveViaRemote(settingsRacing, "mailbox", ops);
  h.eq("revision 竞态:重试一次后成功", [rRace.accepted, rRace.attempts], [true, 2]);
  h.eq("重试用的是重读后的 revision", rpcCalls2, [7, 9]);
  h.check("保留了第一次失败的真实原因", String(rRace.firstReason).includes("expected revision 7"), rRace.firstReason);

  // 两次都失败 ⇒ 把宿主的 code/message 原样带出来(不再只有 true/false)
  const settingsRefuse = {
    describe: async () => ({ ok: true, value: { namespaces: [view(3)] } }),
    mutate: async () => ({ ok: false, code: "SETTINGS_INVALID", error: { message: "Config field \"runtime.nope\" is not volatile" } }),
  };
  const rBad = await saveViaRemote(settingsRefuse, "mailbox", ops);
  h.eq("两次都失败 ⇒ accepted=false", [rBad.accepted, rBad.attempts], [false, 2]);
  h.check("失败原因含宿主 code 与 message",
    String(rBad.reason).includes("SETTINGS_INVALID") && String(rBad.reason).includes("is not volatile"), rBad.reason);

  // describe 失败(比如服务没起来)不应抛异常,只回报原因
  h.eq("describe 失败 → 明确原因",
    (await readNamespaceView({ describe: async () => ({ ok: false, code: "NO_REMOTE", error: { message: "no remote" } }) }, "mailbox")).message,
    "NO_REMOTE: no remote");
  h.eq("没有该服务 → 不抛", (await readNamespaceView(null, "mailbox")).ok, false);
  h.check("describeRefusal 处理空响应", describeRefusal(undefined) === "no response");
  h.check("describeRefusal 只有 message 也行", describeRefusal({ error: { message: "boom" } }) === "boom");

  // 没有 remote.settings(老宿主)⇒ saveViaRemote 如实返回不可用,由调用方退回 form
  const rNoRemote = await saveViaRemote(null, "mailbox", ops);
  h.eq("无 remote.settings ⇒ 不假装成功", [rNoRemote.accepted, rNoRemote.attempts], [false, 0]);

  // ---------- ⑦ 候选下拉(bots 与 targets **独立**)----------
  // 2026-10-16 实测:机器人已接入但还没有投递目标。上一版用 targets 反推 bot ⇒ 界面上什么都看不到,
  // 用户以为"拿不到已配置的 BOT"。所以这里钉住:有 bot、无 target 时机器人仍必须可选。
  const { candidateOptions } = internals;
  const noTargetCand = { bots: [{ botId: "telegram_demo_01", name: "DSH(O)", username: "demo_dsh_bot" }], targets: [], botsWithoutTargets: ["telegram_demo_01"] };
  const o1 = candidateOptions(noTargetCand, "");
  h.eq("有机器人、无目标:机器人仍出现在下拉里", o1.botOptions.map((b) => b.value), ["telegram_demo_01"]);
  h.check("机器人下拉标签带名字与用户名", /DSH\(O\)/.test(o1.botOptions[0].label) && /demo_dsh_bot/.test(o1.botOptions[0].label), o1.botOptions[0].label);
  h.eq("此时没有目标可选(客户端据此提示去「投递设置」建目标)", o1.targetOptions, []);

  const cand = {
    bots: [{ botId: "telegram_a", name: "A", username: "bot_a" }, { botId: "telegram_b", name: "B" }],
    targets: [
      { botId: "telegram_a", targetId: "tgt_1", name: "demo", kind: "private" },
      { botId: "telegram_b", targetId: "tgt_2", name: "other", kind: "group" },
    ],
  };
  const o2 = candidateOptions(cand, "telegram_a");
  h.eq("选中机器人后只列它的目标", o2.targetOptions.map((t) => t.targetId), ["tgt_1"]);
  h.eq("未选机器人时列全部目标", candidateOptions(cand, "").targetOptions.map((t) => t.targetId), ["tgt_1", "tgt_2"]);
  h.eq("机器人选项去重且保序", candidateOptions({ bots: cand.bots, targets: [] }, "").botOptions.map((b) => b.value), ["telegram_a", "telegram_b"]);
  // 老桥/异常数据:没有 bots 字段时退回用 targets 反推(不崩、不空)
  h.eq("缺 bots 字段时用 targets 反推", candidateOptions({ targets: cand.targets }, "").botOptions.map((b) => b.value), ["telegram_a", "telegram_b"]);
  h.eq("空候选不炸", candidateOptions(null, ""), { botOptions: [], targetOptions: [] });

  // ---------- ⑤ 通知方式字段(用户明确要的项)----------
  h.check("通知方式字段存在且是枚举",
    FIELDS.some((f) => f.path.join(".") === "notify.channel" && f.type === "enum" && f.options.join(",") === "auto,im,local"));
  h.eq("通知方式可写", buildOps({ "notify.channel": "local" }, { notify: { channel: "auto" } }),
    [{ op: "set", path: ["runtime", "notify", "channel"], value: "local" }]);

  // ---------- ⑥ 远程 Web(mode:'memory')必须只读:不许给"保存成功了"的错觉(ROADMAP §8-9)----------
  const { isWritable } = internals;
  h.eq("本机(mode=host,writable=true)→ 可写", isWritable({ writable: true, mode: "host" }, {}), true);
  h.eq("远程 Web(mode=memory)→ 不可写", isWritable({ writable: true, mode: "memory" }, {}), false);
  h.eq("远程 Web:即使宿主说 writable 也以 memory 为准", isWritable({ mode: "memory" }, { writable: true }), false);
  h.eq("宿主说 writable=false → 不可写", isWritable({ writable: false, mode: "host" }, {}), false);
  h.eq("live 缺 mode 时退回页面给的 mode", isWritable({ writable: true }, { mode: "memory" }), false);
  h.eq("live 优先于页面(mode=memory)", isWritable({ mode: "memory" }, { mode: "host", writable: true }), false);
  h.eq("两边都没有 → 默认可写(不把普通部署误判成只读)", isWritable(null, null), true);
  h.eq("页面 writable=false → 不可写", isWritable(null, { writable: false }), false);

  // 只读时必须给出**明确提示**文案(中英各一份),而不是静默禁用让用户去猜
  const src = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  h.check("只读提示文案存在(中)", src.includes("readonlyRemote: \"该页面不持久化设置(远程 Web 只读)\""));
  h.check("只读提示文案存在(英)", src.includes("readonlyRemote: \"Settings are not persisted here (remote Web is read-only)\""));
  h.check("只读时控件真的被禁用", src.includes("disabled: !writable"));
  h.check("只读时渲染提示条", /!writable \? h\("div"/.test(src));

  // 第二轮小修:卡片里「元数据维护」这一行的控件必须允许 0(0 = 不清)。
  // 之前控件写 min:1,字段语义却是 0=关闭 —— 用户在卡片里根本关不掉维护,只能去高级面板。
  h.check("元数据维护控件允许填 0(关闭)", /numCtl\("archive\.maintenanceDays", \{ min: 0,/.test(src));
  h.check("元数据维护提示里写明了 0 的语义", src.includes("0 = 不清"));
  h.check("库容量上限控件也允许 0(改成 0 = 不限后才不会自相矛盾)", /numCtl\("archive\.maxBytes", \{ min: 0,/.test(src));

  // 2026-11-30 需求:可配置参数 + 连接状态搬进配置页
  h.check("配置卡里有「连接与同步状态」卡", src.includes("连接与同步状态"));
  h.check("状态卡从 /status 取数", /bridgeCall\("\/status", \{ limit: 0 \}\)/.test(src));
  h.check("状态卡显示后台检查与通知通道", src.includes("后台检查:") && src.includes("通知通道:"));
  h.check("状态卡按 sync_state 逐行显示健康", /statusHealth\.map/.test(src) && src.includes("healthText("));
  h.check("健康话术覆盖 auth-error(需重新授权)", src.includes("需重新授权"));
  h.check("状态卡显示「上次成功」相对时间", src.includes("上次成功 ${agoText("));
  h.check("状态卡展示最近一次错误", src.includes("最近一次错误"));
  h.check("状态卡有「立刻检查」按钮(打 /check)", /bridgeCall\("\/check", \{\}\)/.test(src));
  h.check("正文截断可在卡片里改(热生效)", /numCtl\("mail\.bodyLimit"/.test(src));
  h.check("附件上限用 MB 控件(内部存字节)", /mbCtl\("mail\.attachMaxBytes"/.test(src) && src.includes("1024 * 1024"));
  h.check("只读回显写工具开关(write.enabled 需重启)", src.includes("readonly.write") && src.includes("write.enabled"));
  h.check("只读回显 LLM 语义(零外送)", src.includes("readonly.llm") && src.includes("零外送"));

  // ---- 2026-11-30 第二批:通道自测 / 体检清单 / 账户卡置顶 / 导出设置 ----
  h.check("状态卡有「发测试消息」按钮", src.includes("发测试消息"));
  h.check("发测试消息打 /notify-test", /bridgeCall\("\/notify-test", \{\}\)/.test(src));
  h.check("自测结果就地显示(不弹窗)", src.includes("setTestResult(") && src.includes("testResult.text"));
  h.check("体检清单:未授权账号可定位", src.includes("个账号未完成授权"));
  h.check("体检清单:通道没配好可定位", src.includes("通知通道没配好"));
  h.check("体检清单:后台检查停了可定位", src.includes("后台检查没在跑"));
  h.check("体检清单:同步失败可定位", src.includes("个文件夹同步失败"));
  h.check("体检通过时有绿字确认", src.includes("体检通过"));
  h.check("每条体检项都给出「去哪儿修」", src.includes("`→ ${it.fix}`"));
  h.check("账户卡放在状态卡之前(先看装了谁)", src.indexOf("accountsCard,\n") > 0 && src.indexOf("accountsCard,\n          statusCard") > 0);
  h.check("有「导出设置」按钮", src.includes("导出设置"));
  h.check("导出走 JSON + a.download(不落服务端)", src.includes("mailbox-settings-") && src.includes("a.download"));
  h.check("导出内容不含令牌(token 只在宿主侧)", /settings:\s*runtimeValue\s*\?\?\s*\{\}/.test(src));
  h.check("有「导入设置」按钮", src.includes("导入设置"));
  h.check("导入只认已知字段(未知键忽略)", /for \(const field of FIELDS\)[\s\S]{0,240}getIn\(src, field\.path\)/.test(src));
  h.check("导入只回填草稿,点 Save 才生效", src.includes("点「Save」后生效") && !/import[\s\S]{0,400}saveViaRemote/.test(src));
  h.check("导入拒绝非本插件 JSON", src.includes("不是本插件导出的格式"));
}
