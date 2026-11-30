// test/volatile-config.test.mjs — 宿主配置页契约(M6.0)
//
// 钉住三件事,任何一件坏了配置页都会"静默消失":
//   ① Config 必须是宿主认得的 schemastery 形状(toJSON / dict / meta / vendor);
//   ② volatile 节点**恰好一个**,且其字段集 == SETTINGS_FIELDS(单一事实来源);
//   ③ volatile 快照 → resolveTop 的映射正确(历史坑:watcher.pollIntervalSeconds 与顶层
//      pollIntervalSeconds 同名不同层)。
//
// 注:真正的"宿主会不会认"由 .tmp/host/probe-volatile.mjs 用**宿主自己的代码**验证;
// 这里只用本包依赖做结构护栏,保证 CI/离线也能拦住回归。
import Schema from "@deepseek-ai/schemastery";
import { createHarness } from "./harness.mjs";

export const title = "配置页契约(M6.0):volatile 形状 / 单一事实来源 / 映射";

/** schemastery 的 schema 节点是**函数**(不是普通对象),所以这里的守卫必须同时放行 function。 */
const isSchema = (node) => !!node && (typeof node === "object" || typeof node === "function");

/** 收集所有带 meta.volatile 的节点路径,并检查"volatile 不得嵌套"。 */
function collectVolatile(node, path = [], found = [], insideVolatile = false) {
  if (!isSchema(node)) return found;
  if (node.meta?.volatile) {
    found.push({ path: path.join("."), nested: insideVolatile, type: node.type });
    insideVolatile = true;
  }
  if (node.dict) {
    for (const [key, child] of Object.entries(node.dict)) collectVolatile(child, [...path, key], found, insideVolatile);
  }
  if (node.inner) collectVolatile(node.inner, [...path, "[]"], found, insideVolatile);
  for (const [i, child] of (node.list ?? []).entries()) collectVolatile(child, [...path, String(i)], found, insideVolatile);
  return found;
}

/** 把 volatile 节点的叶子路径全部列出来(用于和 SETTINGS_FIELDS 对齐)。 */
function leafPaths(node, path = [], out = []) {
  if (!isSchema(node)) return out;
  if (node.dict && Object.keys(node.dict).length) {
    for (const [key, child] of Object.entries(node.dict)) leafPaths(child, [...path, key], out);
    return out;
  }
  if (node.type === "object") return out;         // 空对象节点:不是我们的字段
  out.push(path.join("."));
  return out;
}

export async function run(h) {
  const { Config, readRuntime, runtimeToConfigLayer } = await import("../index.js");
  const { SETTINGS_FIELDS } = await import("../lib/settings.js");

  // ---------- ① 宿主 schema() 的第一道门 ----------
  h.check("Config 有 toJSON(缺它宿主直接判『没有 schema』)", "toJSON" in Config);
  h.check("Config 的 ~standard.vendor === 'schemastery'(loader 靠它判是否只改 volatile)",
    Config["~standard"].vendor === "schemastery");
  h.check("Config 带 Symbol.for('schemastery') 标记(isNativeConfigSchema)",
    Config[Symbol.for("schemastery")] === true);
  h.check("Config 根节点不是 volatile(那会把 accounts 也变成可编辑)", !Config.meta?.volatile);
  h.check("Config 有 dict(宿主 diff/volatileForm 都读它)", !!Config.dict);

  // ---------- ② volatile 节点:恰好一个、不嵌套、字段集一致 ----------
  const volatiles = collectVolatile(Config);
  h.eq("volatile 节点恰好一个", volatiles.length, 1);
  h.eq("volatile 节点路径固定为 runtime", volatiles[0]?.path, "runtime");
  h.check("volatile 节点没有被嵌套(volatile 里再标 volatile 是 schemastery 硬错误)",
    volatiles.every((v) => !v.nested));

  const runtimeNode = Config.dict.runtime;
  // accounts 是复杂数组字段(免重启账号管理),不是 SETTINGS_FIELDS 的简单叶子,从对比中排除
  const volatileLeaves = leafPaths(runtimeNode).filter((p) => !p.startsWith("accounts")).sort();
  const tableLeaves = SETTINGS_FIELDS.map((f) => f.path).sort();
  h.eq("volatile 字段集 == SETTINGS_FIELDS(加字段只改一处)", volatileLeaves, tableLeaves);

  const volatileDesc = { ...Config.dict.runtime.meta };
  h.check("volatile 节点 meta.volatile === true", volatileDesc.volatile === true);
  h.check("deployment 层字段不可编辑(accounts 现已在 volatile,可免重启增删;部署层账号只能改 cordis.patch.yml+重启)",
    !collectVolatile(Config.dict.accounts).length);

  // ---------- ③ toJSON 是引用图,但能被重建(宿主 plainSchema 就靠这个) ----------
  let rebuilt;
  try {
    rebuilt = Schema(Config.toJSON());
  } catch (e) {
    rebuilt = null;
    h.check("Config.toJSON() 可被 schemastery 重建", false, String(e && e.message));
  }
  if (rebuilt) {
    h.check("重建后仍是 object 且带 runtime", rebuilt.type === "object" && !!rebuilt.dict?.runtime);
    h.check("重建后 volatile 标记保留", rebuilt.dict?.runtime?.meta?.volatile === true);
    h.eq("重建后字段集不变", leafPaths(rebuilt.dict.runtime).filter((p) => !p.startsWith("accounts")).sort(), tableLeaves);
  }

  // ---------- ④ 值侧:validate 返回「稳定引用」 ----------
  const validated = Config["~standard"].validate({ accounts: [{ email: "a@outlook.com" }] });
  h.check("validate 通过", !("issues" in validated));
  const value = validated.value;
  h.check("runtime 是引用(有 .get())", typeof value.runtime?.get === "function");
  const snap = value.runtime.get();
  h.check("引用快照是冻结的(宿主 plainConfig 直接读它)", Object.isFrozen(snap));
  h.eq("默认值与 SETTINGS_FIELDS 对齐:未读阈值", snap.notify?.importanceThreshold, 60);
  h.eq("默认值与 SETTINGS_FIELDS 对齐:归档模式", snap.archive?.mode, "metadata");
  h.eq("默认值与 SETTINGS_FIELDS 对齐:轮询间隔", snap.watcher?.pollIntervalSeconds, 60);
  h.check("二次 validate 拿到独立快照(引用稳定、值可换)",
    Config["~standard"].validate({ accounts: [{ email: "a@outlook.com" }], runtime: { notify: { importanceThreshold: 70 } } })
      .value.runtime.get().notify.importanceThreshold === 70);
  h.check("非法值被拒(阈值越界)", "issues" in Config["~standard"].validate({ accounts: [{ email: "a@outlook.com" }], runtime: { notify: { importanceThreshold: 900 } } }));

  // ---------- ⑤ readRuntime:引用 / 普通对象 / 缺失 三种形态 ----------
  h.eq("readRuntime(引用)", readRuntime(value.runtime).watcher.pollIntervalSeconds, 60);
  h.eq("readRuntime(普通对象)", readRuntime({ notify: { enabled: false } }).notify.enabled, false);
  h.eq("readRuntime(undefined) → {}", readRuntime(undefined), {});
  h.eq("readRuntime(null) → {}", readRuntime(null), {});
  h.eq("readRuntime(坏引用) 不抛", readRuntime({ get() { throw new Error("boom"); } }), {});

  // ---------- ⑥ volatile → resolveTop 的映射(历史坑在这一层) ----------
  const { resolveTop } = await import("../lib/config.js");
  h.eq("watcher.pollIntervalSeconds 提到顶层",
    runtimeToConfigLayer({ watcher: { pollIntervalSeconds: 300 } }).pollIntervalSeconds, 300);
  h.eq("watcher.enabled 留在 watcher 下(不要拍平)",
    runtimeToConfigLayer({ watcher: { enabled: false } }).watcher, { enabled: false });
  h.eq("显式顶层 pollIntervalSeconds 优先",
    runtimeToConfigLayer({ pollIntervalSeconds: 120, watcher: { pollIntervalSeconds: 300 } }).pollIntervalSeconds, 120);
  h.eq("archive/notify 原样透传",
    runtimeToConfigLayer({ archive: { mode: "full" }, notify: { enabled: false } }),
    { archive: { mode: "full" }, notify: { enabled: false } });
  h.eq("空快照 → 空层", runtimeToConfigLayer({}), {});
  h.eq("非对象 → 空层", runtimeToConfigLayer("nope"), {});

  const top300 = resolveTop({ accounts: [{ email: "a@outlook.com" }], ...runtimeToConfigLayer({ watcher: { pollIntervalSeconds: 300 } }) });
  h.eq("端到端:volatile 的 300s 真的进了 top", top300.pollIntervalSeconds, 300);
  const topFull = resolveTop({ accounts: [{ email: "a@outlook.com" }], ...runtimeToConfigLayer({ archive: { mode: "full" }, notify: { importanceThreshold: 80 } }) });
  h.eq("端到端:归档模式 full 生效", topFull.archive.mode, "full");
  h.eq("端到端:阈值 80 生效", topFull.notify.importanceThreshold, 80);
  h.eq("端到端:未被 volatile 覆盖的字段仍有默认", topFull.notify.batch, 5);

  // ---------- ⑦ 热应用:volatile 新值必须真的进 top(2026-10-16 真机 bug 的护栏)----------
  // 当时的写法是 applySettings(before, …) —— 它只叠 settings.json,volatile 的新值进不来,
  // 于是"卡片改了 botId"不生效、日志只报「热应用 0 项」。
  const { buildTop } = await import("../index.js");
  const { diffLive } = await import("../lib/settings.js");
  const baseRaw = { accounts: [{ email: "a@outlook.com" }], runtime: { notify: { botId: "" } } };
  const t1 = buildTop(baseRaw, {}).top;
  h.eq("buildTop:初始 botId 为空(未指定→自动发现)", t1.notify.botId, "");
  const t2 = buildTop({ accounts: [{ email: "a@outlook.com" }], runtime: { notify: { botId: "@Bot", targetId: "123", channel: "im" } } }, {}).top;
  h.eq("buildTop:volatile 新值真的进了 top(botId)", t2.notify.botId, "@Bot");
  h.eq("buildTop:volatile 新值真的进了 top(targetId)", t2.notify.targetId, "123");
  h.eq("buildTop:volatile 新值真的进了 top(channel)", t2.notify.channel, "im");
  h.check("buildTop 前后 diffLive 非空(不再报 0 项)", diffLive(t1, t2).length >= 3, `diff=${JSON.stringify(diffLive(t1, t2))}`);
  const t3 = buildTop({ accounts: [{ email: "a@outlook.com" }], runtime: { watcher: { pollIntervalSeconds: 300 } } }, {}).top;
  h.eq("buildTop:轮询间隔改动也进 top", t3.pollIntervalSeconds, 300);
  h.check("buildTop:轮询间隔改动被 diff 捕获", diffLive(t1, t3).some((d) => d.path === "watcher.pollIntervalSeconds"));
  h.eq("buildTop:settings.json 仍能覆盖 volatile", buildTop(baseRaw, { notify: { botId: "from-settings" } }).top.notify.botId, "from-settings");

  // ---------- ⑧ 阈值 0 必须真的生效(2026-10-16 真机 bug:`Number(0) || 60` 把它换成 60)----------
  const zero = buildTop({ accounts: [{ email: "a@outlook.com" }], runtime: { notify: { importanceThreshold: 0 } } }, {}).top;
  h.eq("阈值 0 不会被换成默认 60", zero.notify.importanceThreshold, 0);
  h.eq("显式 0 经 resolveTop 也是 0", resolveTop({ accounts: [{ email: "a@outlook.com" }], notify: { importanceThreshold: 0 } }).notify.importanceThreshold, 0);
  h.eq("未填时仍是默认 60", resolveTop({ accounts: [{ email: "a@outlook.com" }] }).notify.importanceThreshold, 60);
  h.eq("空串按未填处理", resolveTop({ accounts: [{ email: "a@outlook.com" }], notify: { importanceThreshold: "" } }).notify.importanceThreshold, 60);
  h.eq("越界夹到 100", resolveTop({ accounts: [{ email: "a@outlook.com" }], notify: { importanceThreshold: 900 } }).notify.importanceThreshold, 100);
  h.eq("负数夹到 0", resolveTop({ accounts: [{ email: "a@outlook.com" }], notify: { importanceThreshold: -5 } }).notify.importanceThreshold, 0);
  h.eq("小数取整", resolveTop({ accounts: [{ email: "a@outlook.com" }], notify: { importanceThreshold: 42.7 } }).notify.importanceThreshold, 42);
  h.eq("非数字按未填处理", resolveTop({ accounts: [{ email: "a@outlook.com" }], notify: { importanceThreshold: "abc" } }).notify.importanceThreshold, 60);

  let threwOnBadMode = false;
  try {
    resolveTop({ accounts: [{ email: "a@outlook.com" }], ...runtimeToConfigLayer({ archive: { mode: "nonsense" } }) });
  } catch { threwOnBadMode = true; }
  h.check("端到端:非法归档模式仍被 resolveTop 拒绝(volatile 层不能绕过校验)", threwOnBadMode);

  // ---------- ⑨ 「账号只放运行层」必须能过 schema(2026-10-28 真机回归)----------
  // 真机现象:两处 patch 的部署层 accounts 清空、账号全写进 runtime.accounts 后,
  //   插件**整个激活失败**:
  //     ValidationError: invalid config: $.accounts missing required value (at accounts)
  //     dsh: warning: 1 entry did not activate mailbox (dsh-postbox)
  // 根因:Schema 校验的是**部署层 config 本身**,在 apply() 之前跑,看不到 volatile
  //   `runtime.accounts`;而 `accounts` 当时标了 `.required()`,于是"部署层留空"被
  //   判为非法。此前所有用例都固定传 `accounts:[{email}]`,所以整条路径没被覆盖。
  // 修法:去掉 `.required()`;「至少一个账号」交给 resolveTop() 兜底(它看得到合并结果)。
  // ⚠️ 本用例必须走 **Config()**(完整 schema),不能只调 resolveTop ——
  //    只调 resolveTop 正是当初漏掉这个 bug 的原因。
  const ONLY_RUNTIME = { runtime: { accounts: [{ email: "only@outlook.com", alias: "OnlyRT" }] } };
  let runtimeOnly = null;
  try { runtimeOnly = Config(ONLY_RUNTIME); } catch (e) { runtimeOnly = { err: String(e?.message ?? e) }; }
  h.check("部署层 accounts 留空、账号只在 runtime.accounts → Config 校验通过",
    !runtimeOnly.err, runtimeOnly.err);
  h.eq("部署层 accounts 拿到空数组(不再强求至少一个)", runtimeOnly.accounts, []);
  const rtSnap = readRuntime(runtimeOnly.runtime);
  h.eq("运行层账号被 Schema 保留", (rtSnap.accounts ?? []).map((a) => a.email), ["only@outlook.com"]);
  h.eq("运行层账号别名保留", (rtSnap.accounts ?? [])[0]?.alias, "OnlyRT");

  // 与 Config 同源的合并路径:runtimeRawOf 先把运行层并进去,resolveTop 才解析
  const { runtimeRawOf } = await import("../index.js");
  const rtTop = resolveTop(runtimeRawOf(ONLY_RUNTIME));
  h.eq("端到端:部署层空 + 运行层有账号 → 解析出 1 个账号", rtTop.accounts.length, 1);
  h.eq("端到端:alias 生效(pickAccount 用得到)", rtTop.accounts[0].alias, "OnlyRT");
  h.eq("端到端:主机端口走默认", rtTop.accounts[0].imapHost, "outlook.office365.com");

  // 部署层与运行层以 email 为主键合并(同 email 运行层覆盖部署层)
  const bothTop = resolveTop(runtimeRawOf({
    accounts: [{ email: "dup@outlook.com", alias: "from-deploy" }],
    runtime: { accounts: [{ email: "dup@outlook.com", alias: "from-runtime" }, { email: "extra@outlook.com" }] },
  }));
  h.eq("同 email:运行层覆盖部署层(不重复)", bothTop.accounts.length, 2);
  h.eq("同 email:取运行层的 alias", bothTop.accounts.find((a) => a.email === "dup@outlook.com")?.alias, "from-runtime");

  // 兜底仍在:两层都没有账号时必须报错(只是报在 resolveTop,而不是 schema)
  let threwEmpty = false;
  try { resolveTop(runtimeRawOf({})); } catch { threwEmpty = true; }
  h.check("两层都没有账号 → resolveTop 仍然拒绝(兜底没被削弱)", threwEmpty);
  h.check("而 schema 本身不再替它报错(职责归位)", (() => {
    try { Config({}); return true; } catch { return false; }
  })());
}
