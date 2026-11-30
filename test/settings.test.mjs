// 运行时设置层回归(M3.3 · ROADMAP §2.3 阶段一)。
//
// 重点在 dsh-im 4.39.0 栽过的那个坑:**保存时丢字段** —— 它 7 个设置字段
// 存盘后重载全变 undefined,用户以为设上了,其实静默失效。
// 所以这里对 SETTINGS_FIELDS 里的**每一个字段**都做「设置 → 校验 → 读回」闭环,
// 新增字段只要漏了测试,这条断言就会把它揪出来。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const settingsMod = await import("../lib/settings.js");
const { SETTINGS_FIELDS, STRUCTURAL_FIELDS, normalizeSettings, SettingsStore, applySettings, diffLive, expandPatch } = settingsMod;
const { resolveTop } = await import("../lib/config.js");
const { modeFlags } = await import("../lib/store.js");
const { Watcher } = await import("../lib/sync.js");

export const title = "运行时设置层(校验/落盘/分层/热应用)";

const HERE = path.dirname(fileURLToPath(import.meta.url));
function tempDir(tag) {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), `mailbox-set-${tag}-`)); }
  catch {
    const p = path.join(HERE, ".tmp-settings");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, `${tag}-`));
  }
}

/** 取每个字段的一个合法值(用于 round-trip)。 */
const SAMPLE = {
  "notify.enabled": false,
  "notify.channel": "local",
  "notify.botId": "bot-x",
  "notify.targetId": "chat-42",
  "notify.importanceThreshold": 0,
  "notify.batch": 1,
  "notify.includeCodes": true,
  "notify.quietHours": "23:00-07:30",
  "notify.dailyDigest.enabled": false,
  "notify.dailyDigest.at": "09:05",
  "notify.filter.skip": ["newsletter@"],
  "notify.filter.only": ["boss@corp.com"],
  "watcher.enabled": false,
  "watcher.pollIntervalSeconds": 5,
  "archive.mode": "online",
  "archive.snippet": false,
  "archive.retentionDays": 30,
  "archive.maxBytes": 1024,
  "archive.maintenanceDays": 90,
  "mail.bodyLimit": 2000,
  "mail.attachMaxBytes": 5242880,
};
/** 与 SAMPLE 不同的另一个合法值(证明真的写进去了,不是碰巧等于默认)。 */
const SAMPLE2 = {
  "notify.enabled": true,
  "notify.channel": "im",
  "notify.botId": "bot-y",
  "notify.targetId": "chat-99",
  "notify.importanceThreshold": 100,
  "notify.batch": 9,
  "notify.includeCodes": false,
  "notify.quietHours": null,
  "notify.dailyDigest.enabled": true,
  "notify.dailyDigest.at": "22:15",
  "notify.filter.skip": [],
  "notify.filter.only": ["a@b.c", "d@e.f"],
  "watcher.enabled": true,
  "watcher.pollIntervalSeconds": 900,
  "archive.mode": "full",
  "archive.snippet": true,
  "archive.retentionDays": 0,
  "archive.maxBytes": 0,
  "archive.maintenanceDays": 0,
  "mail.bodyLimit": 8000,
  "mail.attachMaxBytes": 0,
};

function setPath(obj, dotted, value) {
  const parts = dotted.split(".");
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    if (typeof cur[p] !== "object" || cur[p] === null) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function getPath(obj, dotted) {
  let cur = obj;
  for (const p of dotted.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

/** SAMPLE 是「扁平点号键」的样本表;要送给 normalize/store 的必须是嵌套对象。 */
function nest(flat) {
  const out = {};
  for (const p of Object.keys(flat)) setPath(out, p, flat[p]);
  return out;
}

export async function run(h) {
  // ---------------------------------------------------------------- 字段清单
  h.eq("字段清单数量", SETTINGS_FIELDS.length, Object.keys(SAMPLE).length);
  h.eq("SAMPLE 覆盖了清单里的每个字段", Object.keys(SAMPLE).sort(), SETTINGS_FIELDS.map((f) => f.path).sort());
  h.check("结构性字段清单非空(用于给用户解释什么不能免重启)", STRUCTURAL_FIELDS.length > 0);
  h.check("所有字段都标记为可热应用(live)", SETTINGS_FIELDS.every((f) => f.live === true));

  // ---------------------------------------------------------------- 逐字段 round-trip
  // 这是本测试的核心:一个字段都别想丢。
  for (const f of SETTINGS_FIELDS) {
    for (const [tag, sample] of [["样例1", SAMPLE], ["样例2", SAMPLE2]]) {
      if (!(f.path in sample)) { h.check(`${f.path} 在 ${tag} 里有值`, false, "缺样本值"); continue; }
      const patch = {};
      setPath(patch, f.path, sample[f.path]);
      const r = normalizeSettings(patch);
      if (!r.ok) { h.check(`${f.path} 校验通过(${tag})`, false, r.error); continue; }
      h.eq(`${f.path} 设置→读回一致(${tag})`, getPath(r.value, f.path), sample[f.path]);
    }
  }

  // 一次设全部字段:整对象必须完整落回来(绝不丢字段)
  {
    const patch = {};
    for (const p of Object.keys(SAMPLE)) setPath(patch, p, SAMPLE[p]);
    const r = normalizeSettings(patch);
    h.check("整批设置校验通过", r.ok, r.error ?? "");
    if (r.ok) h.eq("整批设置读回一致", JSON.parse(JSON.stringify(r.value)), JSON.parse(JSON.stringify(patch)));
  }

  // ---------------------------------------------------------------- 严格拒绝
  for (const [label, patch, needle] of [
    ["未知顶层键", { accounts: [] }, "accounts"],
    ["未知嵌套键", { notify: { importanceThresholdX: 5 } }, "importanceThresholdX"],
    ["阈值超上界", { notify: { importanceThreshold: 101 } }, "不能大于 100"],
    ["阈值低于下界", { notify: { importanceThreshold: -1 } }, "不能小于 0"],
    ["阈值非整数", { notify: { importanceThreshold: 60.5 } }, "整数"],
    ["轮询间隔低于 5 秒", { watcher: { pollIntervalSeconds: 1 } }, "不能小于 5"],
    ["非布尔", { notify: { enabled: "yes" } }, "true/false"],
    ["botId 非字符串", { notify: { botId: 12345 } }, "字符串"],
    ["归档模式非法", { archive: { mode: "everything" } }, "online / metadata / full"],
    ["日报时间格式错", { notify: { dailyDigest: { at: "8点" } } }, "HH:MM"],
    ["日报时间越界", { notify: { dailyDigest: { at: "25:00" } } }, "HH:MM"],
    ["静音时段格式错", { notify: { quietHours: "晚上" } }, "HH:MM-HH:MM"],
    ["关键词非数组", { notify: { filter: { skip: "boss@" } } }, "字符串数组"],
    ["关键词数组里混数字", { notify: { filter: { only: [1] } } }, "字符串"],
  ]) {
    const r = normalizeSettings(patch);
    h.check(`拒绝:${label}`, !r.ok && String(r.error).includes(needle), `got ok=${r.ok} err=${r.error}`);
  }

  // quietHours 允许显式清空
  h.eq("quietHours 可置空", normalizeSettings({ notify: { quietHours: null } }).value.notify.quietHours, null);
  h.eq("quietHours 空串等同清空", normalizeSettings({ notify: { quietHours: "" } }).value.notify.quietHours, null);
  // 空对象是合法的(调用方单独提示"没有提供任何可配置项")
  h.eq("空 patch 合法但无内容", normalizeSettings({}).value, {});

  // ---------------------------------------------------------------- 宽松读盘
  {
    // lenient:遇到未知键/坏值跳过而不是抛错 —— 否则手滑写错一个键
    // 就让整个设置文件失效,用户所有运行时配置一起丢
    const r = normalizeSettings({ notify: { botId: "b1", importanceThreshold: 999, bogusKey: 1 }, weird: true }, { lenient: true });
    h.check("宽松模式不抛错", r.ok, r.error ?? "");
    if (r.ok) {
      h.eq("宽松:合法键保留", r.value.notify?.botId, "b1");
      h.check("宽松:越界值被丢弃", r.value.notify?.importanceThreshold === undefined);
      h.check("宽松:未知键被忽略", r.value.notify?.bogusKey === undefined && r.value.weird === undefined);
    }
  }

  // ---------------------------------------------------------------- SettingsStore
  {
    const dir = tempDir("store");
    const file = path.join(dir, "mailbox", "settings.json");
    const st = new SettingsStore(file);

    h.eq("初始为空", st.get(), {});
    h.eq("初始修订号", st.rev, 0);
    h.check("load() 对不存在的文件安全", st.load() === st.value);

    // 单个字段写入 + 读回
    const r1 = st.update(nest(SAMPLE));
    h.check("整批写入成功", r1.ok, r1.error ?? "");
    h.eq("写入后修订号递增", st.rev, 1);
    h.check("文件已落盘", fs.existsSync(file));
    // 原子写的残留不能留下
    h.check("不留 .tmp 残留", !fs.existsSync(`${file}.tmp`));
    // 文件内容带 version(便于将来迁移)
    h.check("文件带 version 字段", JSON.parse(fs.readFileSync(file, "utf8")).version === 1);

    // 新实例读盘:必须一个字段都不丢
    const st2 = new SettingsStore(file);
    const loaded = st2.load();
    h.eq("重载后与写入完全一致", JSON.parse(JSON.stringify(loaded)), JSON.parse(JSON.stringify(nest(SAMPLE))));

    // 增量更新是**合并**,不是覆盖
    const r2 = st2.update({ notify: { importanceThreshold: 77 } });
    h.check("增量更新成功", r2.ok, r2.error ?? "");
    h.eq("增量更新只改动目标字段", st2.get().notify.importanceThreshold, 77);
    h.eq("增量更新不动其他字段", st2.get().notify.botId, SAMPLE["notify.botId"]);
    h.eq("增量更新修订号递增", st2.rev, 1);

    // 拒绝时不写盘、不动修订号(坏配置绝不能污染已有配置)
    const before = fs.readFileSync(file, "utf8");
    const r3 = st2.update({ notify: { importanceThreshold: 99999 } });
    h.check("非法更新被拒绝", !r3.ok);
    h.eq("非法更新不写盘", fs.readFileSync(file, "utf8"), before);
    h.eq("非法更新不动修订号", st2.rev, 1);
    const r4 = st2.update({ notify: { nope: 1 } });
    h.check("未知字段被拒绝", !r4.ok);

    // 空 patch 也要拒绝(否则调用方会以为设上了)
    h.check("空 patch 被拒绝", !st2.update({}).ok);

    // reset 清空并回到 cordis 层
    const r5 = st2.reset();
    h.check("reset 报告有变化", r5.ok && r5.changed);
    h.eq("reset 后为空", st2.get(), {});
    h.eq("reset 后修订号递增", st2.rev, 2);
    h.check("reset 后文件为空对象", JSON.parse(fs.readFileSync(file, "utf8")).notify === undefined);
    h.check("二次 reset 报告无变化", !st2.reset().changed);

    // 损坏文件 → 当空设置,绝不抛错(否则插件起不来)
    const bad = path.join(dir, "bad", "settings.json");
    fs.mkdirSync(path.dirname(bad), { recursive: true });
    fs.writeFileSync(bad, "{ 这不是 json");
    const st3 = new SettingsStore(bad);
    st3.load();
    h.eq("损坏文件按空处理", st3.get(), {});
    h.check("损坏文件有说明", typeof st3.lastError === "string" && st3.lastError.length > 0);

    // 写不进去的目录 → 明确报错,不静默
    const st4 = new SettingsStore(path.join(dir, "ro", "settings.json"));
    fs.mkdirSync(path.join(dir, "ro"), { recursive: true });
    fs.chmodSync(path.join(dir, "ro"), 0o500);
    const r6 = st4.update({ notify: { botId: "x" } });
    if (process.platform === "win32") {
      // Windows 的只读目录对管理员常常无效,所以这里不强制,只验证不抛异常
      h.check("只读目录不抛未捕获异常", typeof r6.ok === "boolean");
    } else {
      h.check("只读目录写入失败并报错", !r6.ok && /失败/.test(String(r6.error)));
    }
    try { fs.chmodSync(path.join(dir, "ro"), 0o700); } catch { /* ignore */ }

    // 落盘失败必须是 {ok:false},不能把异常抛给配置页(否则保存时整片崩)
    const st5 = new SettingsStore(path.join(dir, "broken", "settings.json"));
    st5.write = () => { throw new Error("模拟磁盘写失败"); };
    const r7 = st5.update({ notify: { botId: "y" } });
    h.check("update 落盘失败 → ok:false 且带原因", r7.ok === false && /模拟磁盘写失败/.test(String(r7.error)));
    const r8 = st5.reset();
    h.check("reset 落盘失败 → ok:false 且带原因", r8.ok === false && /模拟磁盘写失败/.test(String(r8.error)));
    h.eq("失败后内存值没被改脏", st5.get(), {});
  }

  // ---------------------------------------------------------------- 分层叠加
  const baseConfig = {
    dataDir: "C:\\data\\mailbox",
    accounts: [{ email: "a@outlook.com" }],
    notify: { botId: "cfg-bot", targetId: "cfg-target", importanceThreshold: 55 },
    pollIntervalSeconds: 120,
  };

  // 2026-10-30 需求:监控文件夹大小写不敏感去重(Outlook 邮箱名不分大小写,重复项会双轮询)
  {
    const top = resolveTop({
      ...baseConfig,
      accounts: [{ email: "a@outlook.com", folders: ["INBOX", "inbox", "Inbox", "INBOX/Projects", "INBOX/projects", "  ", ""] }],
    });
    h.eq("resolveTop 去重:大小写重复合并,保留首个书写形式", JSON.stringify(top.accounts[0].folders), JSON.stringify(["INBOX", "INBOX/Projects"]));
    const topDefault = resolveTop(baseConfig);
    h.eq("没配 folders 仍回退 [defaultFolder]", JSON.stringify(topDefault.accounts[0].folders), JSON.stringify(["INBOX"]));
  }

  {
    const top = resolveTop(baseConfig);
    const { top: out, sources } = applySettings(top, {}, baseConfig);

    h.eq("空 settings 时全部来自 cordis", sources["notify.botId"], "config");
    h.eq("空 settings 时值不被改", out.notify.botId, "cfg-bot");
    h.eq("阈值取 cordis 值", out.notify.importanceThreshold, 55);
    h.eq("轮询间隔取 cordis 值(top-level 键)", out.pollIntervalSeconds, 120);
    h.eq("轮询间隔来源记为 config", sources["watcher.pollIntervalSeconds"], "config");
    h.eq("没配过的字段记为 default", sources["notify.quietHours"], "default");
    // archive.mode 两边都没写 → default
    h.eq("归档模式默认 metadata", out.archive.mode, "metadata");
    h.eq("归档模式来源 default", sources["archive.mode"], "default");
  }

  {
    const top = resolveTop(baseConfig);
    const patch = {};
    for (const p of Object.keys(SAMPLE)) setPath(patch, p, SAMPLE[p]);
    const { top: out, sources } = applySettings(top, patch, baseConfig);

    h.eq("settings 覆盖 cordis(botId)", out.notify.botId, SAMPLE["notify.botId"]);
    h.eq("settings 覆盖 cordis(阈值)", out.notify.importanceThreshold, SAMPLE["notify.importanceThreshold"]);
    h.eq("settings 覆盖 cordis(轮询间隔)", out.pollIntervalSeconds, SAMPLE["watcher.pollIntervalSeconds"]);
    h.eq("被覆盖字段来源为 settings", sources["notify.botId"], "settings");
    h.eq("归档模式改判 live", out.archive.mode, "online");
    // 结构字段不受影响
    h.eq("账户不被设置层污染", out.accounts[0].email, "a@outlook.com");
    // ⚠️ applySettings 绝不能改动传入的 top(后面要拿旧值做 diff)
    h.eq("不污染原 top", top.notify.botId, "cfg-bot");
    h.eq("不污染原 top 的 archive", top.archive.mode, "metadata");
    h.eq("原 top 的轮询间隔不变", top.pollIntervalSeconds, 120);
    // 嵌套对象必须是副本
    h.check("notify 是副本", out.notify !== top.notify);
    h.check("dailyDigest 是副本", out.notify.dailyDigest !== top.notify.dailyDigest);
  }

  {
    // 只覆盖一个字段:其余仍按 cordis/default
    const top = resolveTop(baseConfig);
    const { top: out, sources } = applySettings(top, { notify: { botId: "only-bot" } }, baseConfig);
    h.eq("只改一个字段(botId)", out.notify.botId, "only-bot");
    h.eq("其余字段保持 cordis(targetId)", out.notify.targetId, "cfg-target");
    h.eq("来源标注正确", sources["notify.botId"], "settings");
    h.eq("未覆盖字段来源仍为 config", sources["notify.targetId"], "config");
  }

  // ---------------------------------------------------------------- diffLive
  {
    const top = resolveTop(baseConfig);
    const a = applySettings(top, {}, baseConfig).top;
    const patch = {};
    for (const p of Object.keys(SAMPLE)) setPath(patch, p, SAMPLE[p]);
    const b = applySettings(top, patch, baseConfig).top;
    const diff = diffLive(a, b);
    h.check("diff 覆盖了全部 21 个字段", diff.length === SETTINGS_FIELDS.length, `got ${diff.length}`);
    h.check("diff 含 notify.botId", diff.some((d) => d.path === "notify.botId"));
    h.check("diff 含 archive.mode", diff.some((d) => d.path === "archive.mode"));
    h.eq("自身与自身无差异", diffLive(a, a), []);
    h.eq("diff 里带上了新值", diff.find((d) => d.path === "notify.botId")?.value, SAMPLE["notify.botId"]);
    // diffLive 只认 live 字段
    const c = applySettings(top, { notify: { botId: "z" } }, baseConfig).top;
    h.eq("单字段 diff 只报一项", diffLive(a, c).map((d) => d.path), ["notify.botId"]);
  }

  // ---------------------------------------------------------------- 扁平键便利形态
  // LLM/命令行里写 {"notify.importanceThreshold":70} 比 {"notify":{...}} 省事,
  // 但**便利形态不等于放松校验** —— 非法值必须照样被拒。
  {
    const flat = { "notify.botId": "flat-bot", "watcher.pollIntervalSeconds": 45, "archive.mode": "full" };
    h.eq("扁平键摊成嵌套", expandPatch(flat), {
      notify: { botId: "flat-bot" },
      watcher: { pollIntervalSeconds: 45 },
      archive: { mode: "full" },
    });
    const r = normalizeSettings(flat, { expand: true });
    h.check("扁平键可校验通过", r.ok, r.error ?? "");
    if (r.ok) h.eq("扁平键读回", r.value.notify.botId, "flat-bot");

    // 规范嵌套写法仍然有效(不能因为支持扁平键就把嵌套写法弄坏)
    const nested = { notify: { botId: "nested-bot" }, watcher: { pollIntervalSeconds: 90 } };
    h.eq("嵌套写法原样通过", normalizeSettings(nested, { expand: true }).value, nested);

    // 混用:规范分支优先,扁平键只补没写过的分支
    const mixed = expandPatch({ notify: { botId: "a" }, "notify.targetId": "b" });
    h.eq("混用摊开正确", mixed, { notify: { botId: "a", targetId: "b" } });

    // 便利形态下非法值照样拒(这是最容易出的回归)
    h.check("扁平键越界值仍被拒", !normalizeSettings({ "notify.importanceThreshold": 500 }, { expand: true }).ok);
    h.check("扁平键未知字段仍被拒", !normalizeSettings({ "notify.nope": 1 }, { expand: true }).ok);
    // 深度扁平键
    h.eq("深层扁平键可摊开", expandPatch({ "notify.dailyDigest.at": "10:30" }), { notify: { dailyDigest: { at: "10:30" } } });
    // 空对象安全
    h.eq("空 patch 摊开为空", expandPatch({}), {});
    h.eq("非对象安全", expandPatch(null), {});
    // store.update 默认就走展开路径
    const dir2 = tempDir("flat");
    const st5 = new SettingsStore(path.join(dir2, "settings.json"));
    const r5 = st5.update({ "notify.importanceThreshold": 42 });
    h.check("store.update 接受扁平键", r5.ok, r5.error ?? "");
    h.eq("扁平键写入生效", st5.get().notify.importanceThreshold, 42);
    const st6 = new SettingsStore(path.join(dir2, "settings.json"));
    h.eq("扁平键落盘后可读回", st6.load().notify.importanceThreshold, 42);
    h.check("扁平键仍拒绝未知字段", !st5.update({ "notify.nope": 1 }).ok);
  }

  // ---------------------------------------------------------------- 模式映射
  // archive.mode 热切换时必须同步 store.flags,否则模式改了存储还按旧的写
  h.eq("online → 不落元数据也不落原文", modeFlags("online"), { metadata: false, raw: false });
  h.eq("metadata → 落元数据不落原文", modeFlags("metadata"), { metadata: true, raw: false });
  h.eq("full → 两者都落", modeFlags("full"), { metadata: true, raw: true });
  h.eq("未知模式回落 metadata", modeFlags("nonsense"), { metadata: true, raw: false });

  // ---------------------------------------------------------------- watcher 热应用
  // 这些断言防的是「设置写进去了但运行时没人读」那一类静默失效。
  {
    const dir = tempDir("watcher");
    const logs = [];
    const calls = [];
    const fakeStore = {
      dir,
      flags: { metadata: true, raw: false },
      getSyncState: () => null,
      setSyncState: () => {},
      listSyncState: () => [],
      stats: () => [],
      digestQueueSize: () => 0,
      listNotices: () => [],
      addNotice: () => ({ id: 1 }),
      queueDigest: () => {},
      listDigestQueue: () => [],
      clearDigestQueue: () => {},
      getMeta: () => null,
      setMeta: () => {},
      pruneRaw: () => ({ removed: 0, freedBytes: 0 }),
    };
    const acc = { email: "a@outlook.com", alias: "a", folders: ["INBOX"], defaultFolder: "INBOX" };
    const w = new Watcher({
      accounts: [acc],
      store: fakeStore,
      tokenProvider: async () => "tok",
      // 断网时不该被调用:被调用就说明暂停没生效,直接炸
      imapFactory: () => ({ connect: async () => { calls.push("connect"); throw new Error("不该连接:paused 时不应抓邮件"); } }),
      archive: { mode: "metadata" },
      pollIntervalSeconds: 60,
      log: (lv, m) => logs.push(`${lv}:${m}`),
    });

    h.eq("初始未暂停", w.paused, false);
    h.eq("初始间隔 60s", w.intervalMs, 60000);

    // 轮询间隔:settings 里改 watcher.pollIntervalSeconds → top.pollIntervalSeconds → watcher.intervalMs
    h.eq("间隔热应用生效", w.applyRuntimeSettings([{ path: "watcher.pollIntervalSeconds", value: 30 }]), ["watcher.pollIntervalSeconds"]);
    h.eq("间隔已改", w.intervalMs, 30000);
    h.eq("退避跟着夹住", w.backoffMs, 30000);
    h.eq("低于 5 秒被夹住", (w.applyRuntimeSettings([{ path: "watcher.pollIntervalSeconds", value: 1 }]), w.intervalMs), 5000);

    // 归档模式:必须同步 store.flags(只改 w.archive 的话存储还按旧模式写)
    h.eq("模式热应用生效", w.applyRuntimeSettings([{ path: "archive.mode", value: "full" }]), ["archive.mode"]);
    h.eq("watcher 侧模式已改", w.archive.mode, "full");
    h.eq("store.flags 同步为 full", fakeStore.flags, { metadata: true, raw: true });
    w.applyRuntimeSettings([{ path: "archive.mode", value: "online" }]);
    h.eq("切回 online 后 store.flags", fakeStore.flags, { metadata: false, raw: false });

    // snippet / 保留策略字段
    h.eq("snippet 热应用", w.applyRuntimeSettings([{ path: "archive.snippet", value: false }]), ["archive.snippet"]);
    h.eq("retentionDays 热应用", w.applyRuntimeSettings([{ path: "archive.retentionDays", value: 7 }]), ["archive.retentionDays"]);
    h.eq("maxBytes 热应用", w.applyRuntimeSettings([{ path: "archive.maxBytes", value: 99 }]), ["archive.maxBytes"]);
  h.eq("maintenanceDays 热应用", w.applyRuntimeSettings([{ path: "archive.maintenanceDays", value: 30 }]), ["archive.maintenanceDays"]);
    h.eq("四个 archive 字段都已改", [w.archive.snippet, w.archive.retentionDays, w.archive.maxBytes, w.archive.maintenanceDays], [false, 7, 99, 30]);

    // notify.* 不归 watcher 管:必须原样忽略(返回空),而不是假装应用了
    h.eq("watcher 不接管 notify 字段", w.applyRuntimeSettings([{ path: "notify.botId", value: "x" }]), []);

    // 暂停:tick() 必须完全不碰 IMAP,但锁与快照照写
    h.eq("暂停热应用生效", w.applyRuntimeSettings([{ path: "watcher.enabled", value: false }]), ["watcher.enabled"]);
    h.eq("paused 已置位", w.paused, true);
    const tick = await w.tick({ now: Date.now() });
    h.eq("暂停轮不抓邮件", calls, []);
    h.eq("暂停轮返回 paused", tick.paused, true);
    h.eq("暂停轮不报失败", tick.failures, 0);
    h.check("暂停轮仍写快照", fs.existsSync(path.join(dir, "state.json")));
    h.check("日志说明了暂停", logs.some((l) => /暂停/.test(l)));

    // 恢复:同一时刻又能抓了
    h.eq("恢复热应用生效", w.applyRuntimeSettings([{ path: "watcher.enabled", value: true }]), ["watcher.enabled"]);
    h.eq("paused 已复位", w.paused, false);
    h.check("日志说明了恢复", logs.some((l) => /恢复轮询/.test(l)));

    // 空 patch / 非数组必须安全返回
    h.eq("空 patch 安全", w.applyRuntimeSettings([]), []);
    h.eq("非数组安全", w.applyRuntimeSettings(null), []);
    // 单个坏字段不能连带毁掉同批其他字段
    const mixed = w.applyRuntimeSettings([{ path: "archive.snippet", value: true }, { path: "不存在.字段", value: 1 }]);
    h.eq("坏字段被跳过,好字段仍生效", mixed, ["archive.snippet"]);
    h.eq("好字段确实生效", w.archive.snippet, true);
  }
}
