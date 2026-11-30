// test/host-settings.test.mjs — M6.1:宿主配置页单一真相。
//
// 这个套件看守的是「双真相」这个**产品级**缺陷,不是某个函数:
//   ① 适配器形状:写入必须包成 `{ runtime: section }`(M6.0 首版卡片就死在这一条);
//   ② 写入优先级:宿主在场 → 只写宿主,**绝不**再落 settings.json(否则又变两份真相);
//   ③ 冲突话术:宿主拒绝(陈旧 revision)时不许静默退回写文件;
//   ④ 迁移:settings.json 一次性进宿主并改名留档;宿主写失败则**保留**原文件;
//   ⑤ 来源标注:status 必须如实标出 host / file / config / default。
//
// 全程离线:假 settings 服务(照 0.2.0-rc.2 的 describe/update/replace 语义)+ 临时 dataDir。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  toFormShape, runtimeOf, findDescriptor, isConflictError, leafPaths, readPath,
  resolveSources, sourceLabel, createHostSettings, importedPathOf, migrateLegacyFile,
  MAILBOX_NS, VOLATILE_KEY,
} from "../lib/host-settings.js";
import { SettingsStore, SETTINGS_FIELDS } from "../lib/settings.js";
import { MAILBOX_BRIDGE_PREFIX } from "../lib/bridge.js";

const { apply } = await import("../index.js");

export const title = "宿主配置页单一真相(M6.1):适配器/写入路由/迁移/来源";

const HERE = path.dirname(fileURLToPath(import.meta.url));
function tempDir(tag) {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), `mailbox-hs-${tag}-`)); }
  catch {
    const p = path.join(HERE, ".tmp-host-settings");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, `${tag}-`));
  }
}

const deepMerge = (dst, src) => {
  for (const [k, v] of Object.entries(src ?? {})) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if (!dst[k] || typeof dst[k] !== "object" || Array.isArray(dst[k])) dst[k] = {};
      deepMerge(dst[k], v);
    } else dst[k] = v;
  }
  return dst;
};

/** 假宿主 settings 服务:只实现我们真正依赖的 describe/update/replace/configure。 */
function fakeHostService({ userRuntime = {}, baseRuntime = {}, revision = 3, failWith = null } = {}) {
  const state = { user: userRuntime, base: baseRuntime, revision };
  const value = () => ({ runtime: deepMerge(deepMerge({}, state.base), state.user) });
  const boom = () => {
    if (!failWith) return;
    if (failWith === "conflict") {
      const e = new Error("settings revision conflict: the document changed (expected 3, actual 4)");
      e.name = "SettingsConflictError";
      throw e;
    }
    throw new Error(String(failWith));
  };
  return {
    state,
    calls: [],
    describe: () => [{
      ns: MAILBOX_NS,
      revision: state.revision,
      autoGenerate: false,
      schema: { type: "object" },
      value: value(),
      base: { runtime: state.base },
      user: { runtime: state.user },
    }],
    configure: () => () => {},
    async update(ns, patch) {
      this.calls.push({ op: "update", ns, patch });
      boom();
      state.user = deepMerge(state.user, patch?.[VOLATILE_KEY] ?? {});
      state.revision += 1;
    },
    async replace(ns, section) {
      this.calls.push({ op: "replace", ns, section });
      boom();
      state.user = section?.[VOLATILE_KEY] ?? {};
      state.revision += 1;
    },
  };
}

export async function run(h) {
  // ---------------------------------------------------------------- ① 适配器形状
  {
    h.eq("toFormShape 的第一段是 volatile 节点名", toFormShape({ notify: { enabled: false } }), { runtime: { notify: { enabled: false } } });
    h.eq("toFormShape 非对象入参 → 空子树", toFormShape(null), { runtime: {} });
    h.eq("runtimeOf 从表单形状取出子树", runtimeOf({ runtime: { notify: { batch: 3 } } }), { notify: { batch: 3 } });
    h.eq("runtimeOf 容错:已经是子树就原样返回", runtimeOf({ notify: { batch: 3 } }), { notify: { batch: 3 } });
    h.eq("runtimeOf 非对象 → {}", runtimeOf(null), {});
    h.eq("findDescriptor 只挑本命名空间",
      findDescriptor([{ ns: "other" }, { ns: MAILBOX_NS, revision: 9 }])?.revision, 9);
    h.eq("findDescriptor 没命中 → null", findDescriptor([{ ns: "other" }]), null);
    h.eq("leafPaths 收集叶子", leafPaths({ a: { b: 1 }, c: 2 }).sort(), ["a.b", "c"]);
    h.eq("readPath 缺段 → undefined", readPath({ a: 1 }, "a.b"), undefined);
  }

  // ---------------------------------------------------------------- ② 冲突判定
  {
    const e1 = new Error("whatever"); e1.name = "SettingsConflictError";
    h.check("按错误类名认冲突", isConflictError(e1));
    h.check("按 revision+conflict 消息认冲突", isConflictError(new Error("revision conflict: document changed")));
    h.check("普通错误不误判为冲突", !isConflictError(new Error("disk full")));
    h.check("undefined 不炸", !isConflictError(undefined));
  }

  // ---------------------------------------------------------------- ③ 来源优先级
  {
    const s = resolveSources({
      hostRuntime: { notify: { importanceThreshold: 80 } },
      fileLayer: { notify: { importanceThreshold: 90 } },
      deploymentConfig: { notify: { importanceThreshold: 10 }, watcher: { enabled: true }, pollIntervalSeconds: 300 },
    });
    h.eq("file 压 host(过渡层仍在时如实标注)", s["notify.importanceThreshold"], "file");
    h.eq("host 标 host", resolveSources({
      hostRuntime: { notify: { botId: "b" } }, fileLayer: {}, deploymentConfig: {},
    })["notify.botId"], "host");
    h.eq("部署层标 config", resolveSources({ deploymentConfig: { watcher: { enabled: true } } })["watcher.enabled"], "config");
    h.eq("没人设 → default", resolveSources({})["archive.mode"], "default");
    h.eq("top 路径映射(watcher.pollIntervalSeconds)", resolveSources({ deploymentConfig: { pollIntervalSeconds: 300 } })["watcher.pollIntervalSeconds"], "config");
    h.eq("来源可读名", [sourceLabel("file"), sourceLabel("host"), sourceLabel("config"), sourceLabel("default")],
      ["settings.json(过渡)", "宿主配置页", "cordis", "default"]);
    h.eq("字段表全覆盖", Object.keys(resolveSources({})).length, SETTINGS_FIELDS.length);
  }

  // ---------------------------------------------------------------- ④ 适配器行为
  {
    const svc = fakeHostService({ userRuntime: { notify: { batch: 5 } } });
    const host = createHostSettings({ service: svc });
    h.check("服务在场 → available", host.available());
    const r = host.read();
    h.check("read 命中命名空间", r.ok);
    h.eq("read 的 revision", r.revision, 3);
    h.eq("read 的 runtime 子树", r.runtime, { notify: { batch: 5 } });
    h.eq("overriddenPaths 只报用户覆盖", [...host.overriddenPaths()], ["notify.batch"]);

    const up = await host.update({ notify: { enabled: false } });
    h.check("update 成功", up.ok);
    h.eq("update 的 patch 形状是 {runtime:…}", svc.calls.at(-1).patch, { runtime: { notify: { enabled: false } } });
    h.eq("宿主里两处覆盖都在(深合并,不丢字段)", svc.state.user, { notify: { batch: 5, enabled: false } });

    const rep = await host.reset();
    h.check("reset 成功", rep.ok);
    h.eq("reset 走 replace(不是写空文件)", svc.calls.at(-1).op, "replace");
    h.eq("reset 后用户覆盖清空", svc.state.user, {});

    const bad = createHostSettings({ service: fakeHostService({ failWith: "conflict" }) });
    const cf = await bad.update({ notify: { enabled: true } });
    h.check("冲突被识别", cf.conflict === true && cf.reason === "conflict");
    h.check("冲突结果带 ok:false", cf.ok === false);

    const none = createHostSettings({ getService: () => undefined });
    h.check("没有服务 → available=false", !none.available());
    h.eq("没有服务时 read 给出原因", none.read().reason, "no-settings-service");
  }

  // ---------------------------------------------------------------- ⑤ 迁移语义(纯函数)
  {
    const dir = tempDir("migrate");
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, notify: { botId: "legacy-bot" } }));

    // 宿主写失败 → 文件必须原样保留(绝不"值没进去还改名")
    const failing = createHostSettings({ service: fakeHostService({ failWith: "disk full" }) });
    const m1 = await migrateLegacyFile({ host: failing, file, legacyValue: { notify: { botId: "legacy-bot" } } });
    h.check("宿主失败 → 迁移报失败", m1.ok === false);
    h.check("宿主失败 → 原文件保留", fs.existsSync(file));

    // 宿主可用 → 导入 + 改名留档
    const ok = createHostSettings({ service: fakeHostService() });
    const m2 = await migrateLegacyFile({ host: ok, file, legacyValue: { notify: { botId: "legacy-bot" } } });
    h.check("宿主成功 → 迁移成功", m2.ok === true);
    h.eq("迁移原因 imported", m2.reason, "imported");
    h.check("旧文件已改名", !fs.existsSync(file) && fs.existsSync(`${file}.imported`));
    h.eq("留档后缀", importedPathOf(file), `${file}.imported.1`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- ⑥ SettingsStore 迁移闸门
  {
    const dir = tempDir("store-gate");
    const st = new SettingsStore(path.join(dir, "settings.json"));
    st.load();
    st.update({ notify: { botId: "x" } });
    st.markImported("settings.json.imported");
    h.eq("迁移后内存层清空", st.value, {});
    h.check("迁移后拒绝写 settings.json(update)", /已迁移/.test(st.update({ notify: { botId: "y" } }).error));
    h.check("迁移后拒绝写 settings.json(reset)", /已迁移/.test(st.reset().error));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- ⑦ 端到端:走宿主的写路由
  {
    const dir = tempDir("e2e-host");
    const svc = fakeHostService({ baseRuntime: {}, userRuntime: {} });
    const config = {
      dataDir: dir,
      accounts: [{ email: "a@outlook.com" }],
      runtime: { get: () => svc.state.user },
    };
    const defs = [];
    const pending = [];
    const ctx = {
      tools: { register: (d) => { defs.push(d); return () => {}; } },
      logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      get: (n) => (n === "settings" ? svc : undefined),
      inject: (services, cb) => {
        if (!services.includes("settings")) return;
        const p = cb({ settings: svc, effect: (fn) => { fn(); } });
        pending.push(Promise.resolve(p));
        return p;
      },
      on: () => {},
    };
    const dispose = apply(ctx, config);
    await Promise.all(pending);
    await new Promise((r) => setTimeout(r, 5));
    const tool = defs.find((d) => d.name === "mailbox_notify");
    const file = path.join(dir, "settings.json");
    try {
      const set = await tool.execute({ action: "set", patch: { "notify.importanceThreshold": 75 } });
      h.eq("走宿主写入 → state ok", set.state, "ok");
      h.eq("写目标标注 host", set.writeTarget, "host");
      h.eq("宿主 user 层真的写进去了", svc.state.user.notify.importanceThreshold, 75);
      h.check("**没有**落 settings.json(双真相已消灭)", !fs.existsSync(file));
      h.check("文案说明落在宿主配置页", /宿主配置页/.test(set.text), set.text);

      const st = await tool.execute({ action: "status" });
      h.check("status 标出设置真相=宿主配置页", /设置真相: 宿主配置页/.test(st.text), st.text);
      h.check("status 的来源层标 host", /宿主配置页\]/.test(st.text), st.text);
      h.eq("status 的 settings 就是宿主那份值", st.settings.notify.importanceThreshold, 75);

      // 目标选取也走宿主
      const target = await tool.execute({ action: "set-target", botId: "b1", targetId: "t1" });
      h.eq("set-target 走宿主", target.writeTarget, "host");
      h.eq("宿主里有 targetId", svc.state.user.notify.targetId, "t1");

      // off/on/reset
      const off = await tool.execute({ action: "off" });
      h.eq("off 走宿主", off.writeTarget, "host");
      h.eq("宿主里 enabled=false", svc.state.user.notify.enabled, false);
      h.eq("off 不丢已选目标", svc.state.user.notify.targetId, "t1");
      const on = await tool.execute({ action: "on" });
      h.eq("on 走宿主", svc.state.user.notify.enabled, true);
      const reset = await tool.execute({ action: "reset" });
      h.eq("reset 走宿主", reset.writeTarget, "host");
      h.eq("reset 清空宿主用户层", svc.state.user, {});
      h.check("reset 文案说清回到 cordis 层", /cordis 层/.test(reset.text), reset.text);
    } finally { dispose?.(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------------------------------------------------------------- ⑧ 端到端:冲突不退化成文件
  {
    const dir = tempDir("e2e-conflict");
    const svc = fakeHostService();
    const config = { dataDir: dir, accounts: [{ email: "a@outlook.com" }], runtime: { get: () => svc.state.user } };
    const defs = [];
    const ctx = {
      tools: { register: (d) => { defs.push(d); return () => {}; } },
      logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      get: (n) => (n === "settings" ? svc : undefined),
      inject: () => {}, on: () => {},
    };
    const dispose = apply(ctx, config);
    const tool = defs.find((d) => d.name === "mailbox_notify");
    try {
      svc.state.user = {};
      svc.failWith = "conflict";
      // 让 update 抛冲突
      svc.update = async function () {
        const e = new Error("settings revision conflict (expected 3, actual 4)");
        e.name = "SettingsConflictError";
        throw e;
      };
      const r = await tool.execute({ action: "set", patch: { "notify.batch": 9 } });
      h.eq("冲突时 state=conflict", r.state, "conflict");
      h.check("冲突文案给出重读指引", /revision 冲突/.test(r.text) && /action=status/.test(r.text), r.text);
      h.check("冲突**绝不**回退写 settings.json", !fs.existsSync(path.join(dir, "settings.json")));
    } finally { dispose?.(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------------------------------------------------------------- ⑨ 端到端:settings.json 一次性迁移
  {
    const dir = tempDir("e2e-migrate");
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, notify: { botId: "legacy-bot", batch: 4 } }));
    const svc = fakeHostService();
    const config = { dataDir: dir, accounts: [{ email: "a@outlook.com" }], runtime: { get: () => svc.state.user } };
    const defs = [];
    const pending = [];
    const ctx = {
      tools: { register: (d) => { defs.push(d); return () => {}; } },
      logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      get: (n) => (n === "settings" ? svc : undefined),
      inject: (services, cb) => {
        if (!services.includes("settings")) return;
        const p = cb({ settings: svc, effect: (fn) => { fn(); } });
        pending.push(Promise.resolve(p));
        return p;
      },
      on: () => {},
    };
    const dispose = apply(ctx, config);
    await Promise.all(pending);
    await new Promise((r) => setTimeout(r, 5));
    const tool = defs.find((d) => d.name === "mailbox_notify");
    try {
      h.check("迁移后旧文件不在了", !fs.existsSync(file));
      h.check("迁移留档存在", fs.existsSync(`${file}.imported`));
      h.eq("值进了宿主 user 层", svc.state.user.notify.botId, "legacy-bot");
      h.eq("第二个字段也进了", svc.state.user.notify.batch, 4);
      h.eq("留档内容仍是原来的", JSON.parse(fs.readFileSync(`${file}.imported`, "utf8")).notify.botId, "legacy-bot");
      const st = await tool.execute({ action: "status" });
      h.check("status 报已迁移留档", /已迁移留档/.test(st.text), st.text);
      h.check("迁移后的值来源标 host(不再是 file)", /notify\.botId\s+= legacy-bot\s+\[宿主配置页\]/.test(st.text), st.text);
    } finally { dispose?.(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------------------------------------------------------------- ⑩ 端到端:添加/删除账号(2026-10-17 真机缺陷的看守)
  // 真机踩坑:persistAccounts 引用了 index.js 没 import 的 DEFAULT_SCOPES → 卡片每次
  // 添加账号都炸 ReferenceError("DEFAULT_SCOPES is not defined"),而桥测试注入的是假
  // persistAccounts、M6 附录 B 真机清单又未执行 —— 谁也抓不到。这条把「桥路由 → 真
  // persistAccounts → 宿主 update → 热应用」整条链真跑一遍。
  {
    const dir = tempDir("e2e-accounts");
    const svc = fakeHostService({ baseRuntime: {}, userRuntime: {} });
    const routes = [];
    const config = { dataDir: dir, accounts: [{ email: "deploy@outlook.com" }], runtime: { get: () => svc.state.user } };
    const pending = [];
    const ctx = {
      tools: { register: () => () => {} },
      logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
      get: (n) => (n === "settings" ? svc : undefined),
      inject: (services, cb) => {
        if (services.includes("webServer")) {
          const p = cb({ webServer: { register: (r) => { routes.push(r); return () => {}; } }, effect: (fn) => { fn(); } });
          pending.push(Promise.resolve(p));
          return p;
        }
        if (!services.includes("settings")) return;
        const p = cb({ settings: svc, effect: (fn) => { fn(); } });
        pending.push(Promise.resolve(p));
        return p;
      },
      on: () => {},
    };
    const dispose = apply(ctx, config);
    await Promise.all(pending);
    await new Promise((r) => setTimeout(r, 5));
    try {
      const accRoute = routes.find((r) => r.path === `${MAILBOX_BRIDGE_PREFIX}/accounts`);
      h.check("桥挂上了 /accounts 路由", !!accRoute);
      const call = async (method, body) => {
        const bytes = body === null ? [] : [Buffer.from(JSON.stringify(body))];
        const req = {
          method, headers: { host: "127.0.0.1:19387" }, socket: { remoteAddress: "127.0.0.1" },
          async *[Symbol.asyncIterator]() { for (const c of bytes) yield c; },
        };
        const res = { status: 0, headers: null, body: null, writeHead(s, hh) { this.status = s; this.headers = hh; }, end(b) { this.body = b; } };
        await accRoute.handler(req, res);
        return { status: res.status, out: res.body ? JSON.parse(res.body) : null };
      };

      // 添加:不带 IMAP 字段 → 服务端默认填充 + 自动注入 Thunderbird 公共 Client ID
      const put = await call("POST", { action: "put", email: "new@outlook.com", alias: "new" });
      h.eq("添加账号 → ok(修复前报 DEFAULT_SCOPES is not defined)", put.out?.ok, true);
      // M6.1 单一真相:添加账号必须走宿主,绝不允许静默退回 settings.json(file 层)
      h.eq("添加账号 via=host(不许退回文件层)", put.out?.via, "host");
      const acc = svc.state.user.accounts?.[0];
      h.eq("写进宿主 runtime.accounts", acc?.email, "new@outlook.com");
      h.eq("自动注入 Thunderbird 公共 clientId", acc?.clientId, "9e5f94bc-e8a4-4e73-b8be-63364c29d753");
      h.eq("自动注入 Microsoft authority", acc?.authority, "https://login.microsoftonline.com/consumers/oauth2/v2.0");
      h.check("自动注入 Outlook IMAP/SMTP scopes",
        Array.isArray(acc?.scopes) && /IMAP\.AccessAsUser\.All/.test(acc.scopes.join(" ")), JSON.stringify(acc?.scopes));
      h.eq("IMAP 端点默认填充", [acc?.imapHost, acc?.imapPort], ["outlook.office365.com", 993]);

      // 监控文件夹(2026-10-30):带 folders 的 put 要落进宿主 runtime;不带 folders 的 put 要沿用旧值
      const putF = await call("POST", { action: "put", email: "new@outlook.com", alias: "new", folders: ["INBOX", "INBOX/Projects"] });
      h.eq("带 folders 更新 → ok", putF.out?.ok, true);
      h.eq("folders 已写入宿主 runtime(顺序保持)", JSON.stringify(svc.state.user.accounts?.[0]?.folders), JSON.stringify(["INBOX", "INBOX/Projects"]));
      const putNF = await call("POST", { action: "put", email: "new@outlook.com", alias: "new2" });
      h.eq("不带 folders 更新(只改别名) → ok", putNF.out?.ok, true);
      h.eq("folders 沿用旧值(不被重置成默认)", JSON.stringify(svc.state.user.accounts?.[0]?.folders), JSON.stringify(["INBOX", "INBOX/Projects"]));
      h.eq("别名确实更新了", svc.state.user.accounts?.[0]?.alias, "new2");
      const listF = await call("GET", null);
      h.eq("GET 列表回显 folders(卡片展示/预填用)",
        JSON.stringify(listF.out.value.accounts.find((a) => a.email === "new@outlook.com")?.folders), JSON.stringify(["INBOX", "INBOX/Projects"]));
      h.eq("部署层账号行 folders = 归一化默认(resolveTop 补 [defaultFolder])",
        JSON.stringify(listF.out.value.accounts.find((a) => a.email === "deploy@outlook.com")?.folders), JSON.stringify(["INBOX"]));

      // 2026-10-30 需求:落库前大小写不敏感去重(INBOX/inbox 双写会双轮询)
      const putDup = await call("POST", { action: "put", email: "new@outlook.com", alias: "new2", folders: ["INBOX", "inbox", "Inbox", "INBOX/Projects", "INBOX/projects", ""] });
      h.eq("带大小写重复 folders 更新 → ok", putDup.out?.ok, true);
      h.eq("落库前去重合并(保留首个书写形式)", JSON.stringify(svc.state.user.accounts?.[0]?.folders), JSON.stringify(["INBOX", "INBOX/Projects"]));

      // 列表:部署层 vs 运行时层来源标注(M6.6 C1)
      const list = await call("GET", null);
      h.eq("列表含部署+运行时两个账号", list.out?.value?.accounts?.length, 2);
      h.eq("部署层标 deploy", list.out.value.accounts.find((a) => a.email === "deploy@outlook.com")?.source, "deploy");
      h.eq("运行时层标 runtime", list.out.value.accounts.find((a) => a.email === "new@outlook.com")?.source, "runtime");

      // 删除:运行时真删;部署层诚实拒绝(M6.6 C1)
      const del = await call("DELETE", { email: "new@outlook.com" });
      h.eq("删除运行时账号 → ok", del.out?.ok, true);
      h.eq("宿主 runtime.accounts 清空", svc.state.user.accounts ?? [], []);
      const after = await call("GET", null);
      h.eq("删后列表只剩部署层", after.out?.value?.accounts?.length, 1);
      const refuse = await call("DELETE", { email: "deploy@outlook.com" });
      h.eq("删除部署层账号被拒", refuse.out?.ok, false);
      h.eq("拒绝码 = deployed-account", refuse.out?.code, "deployed-account");
    } finally { dispose?.(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---------------------------------------------------------------- ⑪ import 完整性静态看守
  // 同类缺陷的兜底:index.js 用到 lib/*.js 的导出却忘了 import 时,模块加载不炸、
  // 调用那条路径才炸 ReferenceError —— 离线测试不真调就永远发现不了(DEFAULT_SCOPES
  // 就是这么漏网的)。静态扫一遍:index.js 里出现的每个 lib 导出名,要么已 import、
  // 要么在本地定义;别名导入(as)与本地同名定义均不误报。
  {
    const src = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");
    const imported = new Map();
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*"\.\/(lib\/[\w.-]+\.js)"/g)) {
      const names = new Set();
      for (const el of m[1].split(",")) {
        const [orig, alias] = el.trim().split(/\s+as\s+/);
        if (orig) names.add(orig);
        if (alias) names.add(alias.trim());
      }
      imported.set(m[2], names);
    }
    h.check("index.js 至少有一组 lib 导入", imported.size >= 1, String(imported.size));
    // 注释里提到的名字不算使用(「LlmWorker 在 log 之后才建立」是行注释,不是引用)
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, " ")   // 块注释
      .replace(/\/\/.*$/gm, " ");          // 行注释(可能误伤含 // 的字符串,方向是"少查",可接受)
    const locallyDefined = (name) =>
      new RegExp(`(^|[^\\w$])(const|let|var|function|class)\\s+${name}\\b`).test(codeOnly);
    let checked = 0;
    for (const [mod, names] of imported) {
      const lib = await import(`../${mod}`);
      for (const name of Object.keys(lib)) {
        if (!new RegExp(`\\b${name}\\b`).test(codeOnly)) continue;   // 代码里没用到 → 不查
        if (locallyDefined(name)) continue;                      // 本地同名定义 → 不是 lib 的那个
        checked += 1;
        h.check(`${mod} 的 ${name} 在 index.js 用到 → 必须已 import`, names.has(name));
      }
    }
    h.check("静态看守覆盖了足够多的导出", checked > 10, `checked=${checked}`);
  }
}
