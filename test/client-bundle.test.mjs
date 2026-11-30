// test/client-bundle.test.mjs — 浏览器半边契约(M6.0/M6.2)
//
// client.js **不是** ESM 模块,而是 DSH 客户端模块系统要的闭包工厂:
//     window.__ModuleLoader__.load({ id, factory: (require) => exports })
// 所以这里用 vm 造一个假外壳(假 window + 假 require),离线验证:
//   ① 注册 id 正确(必须 == 包名,否则挂不到 Loader 行上);
//   ② 只从平台表 require(不该出现别的裸标识符);
//   ③ 导出 { inject, apply },apply 会在 whileServed(['mailbox']) 里注册 plugins.row.config,
//      键为 `<包名>#<行 id>`;
//   ④ 卡片 summary 档不需要 form;page 档能按 volatile 路径生成 mutate ops。
import fs from "node:fs";
import vm from "node:vm";
import { createHarness } from "./harness.mjs";

export const title = "浏览器半边(client.js):闭包工厂 / 槽位 / 写入路径";

/** 假 React:够 render 与 hooks 用即可(不引真 react,保持离线)。 */
function fakeReact() {
  const hooks = [];
  let cursor = 0;
  return {
    __hooks: hooks,
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() };
    },
    useState(init) {
      const i = cursor++;
      if (hooks.length <= i) hooks[i] = typeof init === "function" ? init() : init;
      return [hooks[i], (next) => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
    },
    useEffect() { /* no-op:断言只依赖 buildOps 与结构 */ },
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
  };
}

/** 在假外壳里加载 client.js,返回 { moduleExports, loadCalls, requiredIds }。 */
function loadClientBundle() {
  const source = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const loadCalls = [];
  const requiredIds = [];
  const sandbox = {
    window: { __ModuleLoader__: { load: (registration) => loadCalls.push(registration) } },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });

  const React = fakeReact();
  const registration = loadCalls[0];
  const moduleExports = registration.factory((id) => {
    requiredIds.push(id);
    if (id === "react") return React;
    throw new Error(`bundle required a non-platform module: ${id}`);
  });
  return { moduleExports, loadCalls, requiredIds };
}

export async function run(h) {
  const { moduleExports, loadCalls, requiredIds } = loadClientBundle();

  // ---------- ① 闭包工厂装载形态 ----------
  h.eq("client.js 恰好调用一次 __ModuleLoader__.load", loadCalls.length, 1);
  h.eq("注册 id == 包名(挂到 Loader 行的关键)", loadCalls[0].id, "dsh-postbox");
  h.check("factory 是函数", typeof loadCalls[0].factory === "function");
  h.eq("只 require 了平台表里的标识符", requiredIds, ["react"]);

  // ---------- ② 导出面 ----------
  h.check("导出 apply 函数", typeof moduleExports.apply === "function");
  h.check("导出 inject(slots/locale)", JSON.stringify(moduleExports.inject) === JSON.stringify(["slots", "locale"]));
  h.eq("行配置键 = <包名>#<行 id>", moduleExports.ROW_KEY, "dsh-postbox#mailbox");
  h.check("导出 __test 便于离线测 ops 组装", !!moduleExports.__test?.buildOps);

  // ---------- ③ 挂载:whileServed(['mailbox']) + plugins.row.config ----------
  const registrations = [];
  const effects = [];
  const servedNamespaces = [];
  const fakeForm = {
    state: { value: { runtime: { watcher: { pollIntervalSeconds: 60 }, notify: { importanceThreshold: 60 } } }, revision: 7, writable: true, mode: "host" },
    mutate: async () => true,
  };
  const slots = {
    spec: () => undefined,                      // 老宿主:没有 plugins.row.config → 应走 plugins.item 兜底
    inject: (name, cb) => { cb(); return () => {}; },
    register: (options, Component) => { registrations.push({ options, Component }); return () => {}; },
  };
  const ctx = {
    slots,
    locale: { register: () => () => {} },
    effect: (fn) => { effects.push(fn() ?? (() => {})); },
    inject: (services, cb) => {
      if (!services.includes("configForms")) return;
      cb({
        effect: (fn) => { effects.push(fn() ?? (() => {})); },
        configForms: {
          whileServed: (namespaces, register) => {
            servedNamespaces.push(namespaces);
            return register(new Set(namespaces));
          },
        },
      });
    },
  };

  moduleExports.apply(ctx);
  h.eq("whileServed 只跟随 mailbox 一个命名空间", servedNamespaces, [["mailbox"]]);
  const rowConfig = registrations.find((r) => r.options.name === "plugins.row.config");
  h.check("注册了 plugins.row.config", !!rowConfig);
  h.eq("槽位 key 正确", rowConfig?.options.key, "dsh-postbox#mailbox");
  const legacy = registrations.find((r) => r.options.name === "plugins.item");
  h.check("老宿主兜底:同时注册 plugins.item(降级用)", !!legacy);

  // ---------- ④ 卡片两档视图 ----------
  const t = (key) => key;
  const summary = rowConfig.Component({ t, view: "summary" });
  h.check("summary 档不依赖 form 也能渲染", !!summary && summary.type !== undefined);
  const page = rowConfig.Component({ t, view: "page", form: fakeForm });
  h.check("page 档渲染出元素", !!page && page.type === "div");
  const noForm = rowConfig.Component({ t, view: "page", form: undefined });
  h.check("page 档没有 form 时给出可读提示(不炸)", !!noForm);

  // ---------- ⑤ ops 组装(卡片保存的核心逻辑) ----------
  const { buildOps } = moduleExports.__test;
  const runtimeValue = { watcher: { pollIntervalSeconds: 60 }, notify: { importanceThreshold: 60 }, archive: { mode: "metadata" } };

  h.eq("没有改动 → 不提交任何 op", buildOps({ "watcher.pollIntervalSeconds": 60 }, runtimeValue), []);
  h.eq("改一个 int → path 前缀是 runtime",
    buildOps({ "watcher.pollIntervalSeconds": "300" }, runtimeValue),
    [{ op: "set", path: ["runtime", "watcher", "pollIntervalSeconds"], value: 300 }]);
  h.eq("改枚举", buildOps({ "archive.mode": "full" }, runtimeValue),
    [{ op: "set", path: ["runtime", "archive", "mode"], value: "full" }]);
  h.eq("改布尔", buildOps({ "notify.enabled": true }, runtimeValue),
    [{ op: "set", path: ["runtime", "notify", "enabled"], value: true }]);
  h.eq("多字段一次原子提交", buildOps({ "archive.mode": "full", "notify.importanceThreshold": 90 }, runtimeValue).length, 2);
  h.eq("越界值按数字提交(校验仍由宿主做)", buildOps({ "notify.importanceThreshold": "900" }, runtimeValue)[0].value, 900);
  h.eq("空草稿 → 无 op", buildOps({}, runtimeValue), []);
  h.eq("非数字输入被丢弃(不写 NaN)",
    buildOps({ "watcher.pollIntervalSeconds": "abc" }, runtimeValue), []);
  // 部署层字段永远不该出现在卡片里
  const fieldPaths = moduleExports.__test.FIELDS.map((f) => f.path.join("."));
  h.check("字段表不含 accounts/tokenDir 等部署层字段",
    !fieldPaths.some((p) => p.startsWith("accounts") || p.startsWith("tokenDir")));
}
