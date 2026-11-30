// mailbox_notify 工具端到端回归(M3.3)。
//
// 为什么单独写这个文件:现有测试套件只覆盖 lib/*,**完全不 import index.js** ——
// 于是 index.js 里的语法错误/重复声明/热应用接线断了都能全套件绿着溜过去
// (2026-10-15 实测踩到:重复 `const bootWatcher`、`digester` 重复声明两次都是这里发现的)。
// 这里用假 ctx 真跑一遍 apply(),把工具注册与运行时行为钉住。
//
// 全程离线:假 dshIm + 临时 dataDir,不联网、不碰真邮箱。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { apply } = await import("../index.js");
const { SETTINGS_FIELDS } = await import("../lib/settings.js");

export const title = "mailbox_notify 工具(注册/枚举/写入/热语义)";

const HERE = path.dirname(fileURLToPath(import.meta.url));
function tempDir(tag) {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), `mailbox-nt-${tag}-`)); }
  catch {
    const p = path.join(HERE, ".tmp-notify");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, `${tag}-`));
  }
}

/** 假 dshIm:两个 bot,只有 bot-b 有 target —— 用来验枚举与「目标不属于该 bot」的校验。 */
function fakeIm(log) {
  return {
    listBots: async () => [{ botId: "bot-a", name: "机器人A" }, { botId: "bot-b", name: "机器人B" }],
    listTargets: async (botId) => {
      log.push(`listTargets:${botId}`);
      if (botId !== "bot-b") return [];
      return [
        { targetId: "t1", name: "邮件组", kind: "group" },
        { targetId: "t2", name: "私聊", kind: "p2p" },
        { targetId: "t3", name: "其他", kind: "group" },
      ];
    },
    send: async (botId, targetId, text) => { log.push(`send:${botId}/${targetId}`); return { sent: true }; },
  };
}

/** 跑一次 apply();返回 { defs, names, run, dispose }。 */
function boot(tag, { withIm = true, config = {} } = {}) {
  const dir = tempDir(tag);
  const defs = [];
  const imLog = [];
  const ctx = {
    tools: { register: (d) => { defs.push(d); return () => {}; } },
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    get: (n) => (n === "dshIm" && withIm ? fakeIm(imLog) : undefined),
  };
  const dispose = apply(ctx, { dataDir: dir, accounts: [{ email: "a@outlook.com" }], ...config });
  const tool = defs.find((d) => d.name === "mailbox_notify");
  return {
    dir, defs, imLog, dispose, tool,
    updateTool: defs.find((d) => d.name === "mailbox_update"),
    names: defs.map((d) => d.name),
    run: (action, extra = {}) => tool.execute({ action, ...extra }),
    settingsFile: path.join(dir, "settings.json"),
  };
}

export async function run(h) {
  // ---------------------------------------------------------------- 注册面
  {
    const b = boot("reg");
    try {
      h.eq("注册了 14 个工具(M4:8+5+resync)", b.names.length, 14);
      for (const n of ["mailbox_auth", "mailbox_folders", "mailbox_list", "mailbox_read", "mailbox_search", "mailbox_send", "mailbox_notify", "mailbox_update",
        "mailbox_stats", "mailbox_archive_search", "mailbox_tag", "mailbox_facts", "mailbox_digest", "mailbox_resync"]) {
        h.check(`含工具 ${n}`, b.names.includes(n));
      }
      // M4.5:写操作工具默认**不存在**(write.enabled 默认 false,能力开关在部署层)
      h.check("write.enabled=false 时不注册 mailbox_mark", !b.names.includes("mailbox_mark"));
      h.check("write.enabled=false 时不注册 mailbox_move", !b.names.includes("mailbox_move"));
      for (const n of ["mailbox_search", "mailbox_stats", "mailbox_archive_search", "mailbox_tag", "mailbox_facts", "mailbox_digest"]) {
        const d = b.defs.find((x) => x.name === n);
        h.check(`${n} 有 execute`, typeof d?.execute === "function");
        h.check(`${n} 有 description`, typeof d?.description === "string" && d.description.length > 10);
      }
      h.check("mailbox_notify 有 execute", typeof b.tool?.execute === "function");
      h.check("mailbox_notify 有 description", typeof b.tool?.description === "string" && b.tool.description.length > 0);
      h.check("mailbox_update 有 execute", typeof b.updateTool?.execute === "function");
      h.check("mailbox_update 有 description", typeof b.updateTool?.description === "string" && b.updateTool.description.length > 0);
      // 旧名 mailbox_im_status 已被 mailbox_notify 取代,不能两个都在(否则用户不知道该用哪个)
      h.check("旧的 mailbox_im_status 已下线", !b.names.includes("mailbox_im_status"));
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- M4.5 能力开关 + M5 检索入口
  {
    const b = boot("write-on", { config: { write: { enabled: true } } });
    try {
      h.eq("write.enabled=true 时注册 16 个工具", b.names.length, 16);
      h.check("含 mailbox_mark", b.names.includes("mailbox_mark"));
      h.check("含 mailbox_move", b.names.includes("mailbox_move"));
      const mark = b.defs.find((d) => d.name === "mailbox_mark");
      const move = b.defs.find((d) => d.name === "mailbox_move");
      h.check("写工具描述含『仅在用户明确要求时调用』",
        mark.description.includes("仅在用户明确要求时调用") && move.description.includes("仅在用户明确要求时调用"),
        mark.description);
      h.check("写工具参数里有 uid", JSON.stringify(mark.parameters).includes("uid"));
    } finally { b.dispose?.(); }
  }
  {
    const b = boot("search-src");
    try {
      const search = b.defs.find((d) => d.name === "mailbox_search");
      h.check("search 参数里有 source 与 q", JSON.stringify(search.parameters).includes("archive") && JSON.stringify(search.parameters).includes("\"q\""));
      // source=archive:离线走本地归档(空库也要给明确答案,而不是报错)
      const a = await search.execute({ source: "archive" });
      h.check("search:source=archive 可用", /0 命中\(本地索引 0 封\)/.test(a.text), a.text);
      h.check("search:archive 说明模式限制", /正文未入索引/.test(a.text), a.text);
      h.check("search:archive 空库说清是没邮件", /本地归档还没有邮件/.test(a.text), a.text);
      // live 下用 q/tag 必须明确拒绝,而不是静默忽略参数(那会让用户以为搜过了)
      const liveQ = await search.execute({ q: "发票" });
      h.check("search:live+q 明确说只能在 archive 用", /只在 source=archive 下可用/.test(liveQ.text), liveQ.text);
      h.eq("search:live+q 不返回结果", liveQ.total, 0);
      const liveTag = await search.execute({ tag: "财务" });
      h.check("search:live+tag 明确拒绝", /只在 source=archive 下可用/.test(liveTag.text), liveTag.text);
      // archive + q 在空库上也要有"没命中"的说法
      const emptyQ = await search.execute({ source: "archive", q: "年结" });
      h.check("search:archive+q 空库有说明", /没有命中|0 命中/.test(emptyQ.text), emptyQ.text);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- M7 接线(index 层)
  {
    const b = boot("llm-wiring");
    try {
      const stats = b.defs.find((d) => d.name === "mailbox_stats");
      h.check("stats 参数里有 llm_audit", JSON.stringify(stats.parameters).includes("llm_audit"));
      const off = await stats.execute({});
      h.check("LLM 默认关:status 明说零外送", /LLM 语义:摘要 关 · 语义标签 关 · 未启用\(零外送\)/.test(off.text), off.text);
      const audit = await stats.execute({ action: "llm_audit" });
      h.check("llm_audit 空库有明确回答", /没有 LLM 外送记录|0 条/.test(audit.text), audit.text);
      h.eq("llm_audit 结构化计数为 0", audit.stats?.total ?? 0, 0);
    } finally { b.dispose?.(); }
  }
  {
    // 打开 llm.digest 后:worker 真的建起来了,status 文案随之改变(不许一直写"未启用")
    const b = boot("llm-on", { config: { llm: { digest: { enabled: true, provider: "p", model: "m" } } } });
    try {
      const stats = b.defs.find((d) => d.name === "mailbox_stats");
      const on = await stats.execute({});
      h.check("LLM 开启:status 报模型", /LLM 语义:摘要 开 · 语义标签 关 · 模型 p\/m/.test(on.text), on.text);
      h.check("LLM 开启:报已缓存摘要数", /已缓存摘要 \d+ 封/.test(on.text), on.text);
      h.check("LLM 开启:状态含审计规模", /审计 \d+ 成功\/\d+ 失败/.test(on.text), on.text);
    } finally { b.dispose?.(); }
  }
  {
    // guard 排除账户也要在 status 里可见(让"我拉黑了但还外送"这种事故不可能发生)
    const b = boot("llm-excl", { config: { llm: { digest: { enabled: true }, guard: { excludeFolders: ["私人"] } } } });
    try {
      const stats = b.defs.find((d) => d.name === "mailbox_stats");
      const r = await stats.execute({});
      h.check("LLM 排除名单可见", /排除 私人/.test(r.text), r.text);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- status
  {
    const b = boot("status");
    try {
      const r = await b.run("status");
      h.check("status 含 profile", /profile: desktop/.test(r.text), r.text);
      h.check("status 含 IM 就绪", /IM 服务: 已就绪/.test(r.text), r.text);
      h.check("status 含未指定目标提示", /action="targets"/.test(r.text), r.text);
      h.check("status 指出投递目标要在 dsh-im 的「投递设置」里建(不靠给机器人发消息)", /投递设置/.test(r.text), r.text);
      h.check("status 列出全部可配置项(含通知方式 notify.channel)", SETTINGS_FIELDS.every((f) => r.text.includes(f.path)), r.text);
      h.check("status 标注来源层", r.text.includes("[default]"), r.text);
      h.eq("status 的 state 字段", r.state, "pending-auto-discovery");
      h.check("status 给出设置文件路径", typeof r.settingsFile === "string" && r.settingsFile.includes("settings.json"));

      // "为什么没提醒"的可读答案:把日报队列里的分数摊开(2026-10-16 真机:测试邮件 score=0 却无人知道)
      const { describeDigestQueue } = await import("../index.js");
      const line = describeDigestQueue([{ uid: 997, score: 0 }, { uid: 999, score: 0 }], 60);
      h.check("摘要含 uid 与分数", /uid 997 score 0/.test(line) && /uid 999 score 0/.test(line), line);
      h.check("摘要点出阈值与后果", line.includes("阈值 60") && line.includes("不会即时推"), line);
      h.check("摘要给出可行动作(调阈值/加验证码)", line.includes("importanceThreshold") && line.includes("验证码"), line);
      h.eq("空队列 → 空串(不产生噪音行)", describeDigestQueue([], 60), "");
      h.eq("非数组也不炸", describeDigestQueue(null, 60), "");
      h.check("超过 4 封时给出总数", /共 6 封/.test(describeDigestQueue(Array.from({ length: 6 }, (_, i) => ({ uid: i, score: 0 })), 60)), "");
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- targets
  {
    const b = boot("targets");
    try {
      const r = await b.run("targets");
      h.eq("列出 3 个目标", r.availableTargets?.length, 3);
      h.check("目标含 botId", r.availableTargets?.every((t) => t.botId === "bot-b"));
      h.check("目标含 targetId", r.availableTargets?.every((t) => /^t\d$/.test(t.targetId)));
      h.check("文本带编号列表", /1\.\s+botId="bot-b"\s+targetId="t1"/.test(r.text), r.text);
      h.check("文本带中文名", r.text.includes("邮件组"), r.text);
      h.check("提示用 set-target", r.text.includes("set-target"), r.text);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- 没有 dshIm
  {
    const b = boot("no-im", { withIm: false });
    try {
      h.eq("无 dshIm 时 targets 报未就绪", (await b.run("targets")).state, "im-not-installed");
      h.eq("无 dshIm 时 status 报未就绪", (await b.run("status")).state, "im-not-installed");
      const r = await b.run("status");
      h.check("status 说明退化为只留痕", /只留痕/.test(r.text), r.text);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- set-target
  {
    const b = boot("set-target");
    try {
      const r = await b.run("set-target", { botId: "bot-b", targetId: "t1" });
      h.check("set-target 成功", r.state === "configured", r.text);
      h.check("告诉用户不用重启", /不需要重启/.test(r.text), r.text);
      h.check("真的写盘了", fs.existsSync(b.settingsFile));
      const saved = JSON.parse(fs.readFileSync(b.settingsFile, "utf8"));
      h.eq("落盘 botId", saved.notify.botId, "bot-b");
      h.eq("落盘 targetId", saved.notify.targetId, "t1");

      // 非法目标必须被拒,且**不能**把文件写坏
      const before = fs.readFileSync(b.settingsFile, "utf8");
      const bad = await b.run("set-target", { botId: "bot-b", targetId: "nope" });
      h.check("不属于该 bot 的目标被拒", bad.state === "target-not-found", bad.text);
      h.check("错误信息列出可用目标", /t1, t2, t3/.test(bad.text), bad.text);
      h.eq("被拒后文件未被改动", fs.readFileSync(b.settingsFile, "utf8"), before);

      // 缺参数
      h.check("缺 botId 被拒", (await b.run("set-target", { targetId: "t1" })).state === "missing-args");
      h.check("缺 targetId 被拒", (await b.run("set-target", { botId: "bot-b" })).state === "missing-args");
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- set(扁平 + 嵌套)
  {
    const b = boot("set-flat");
    try {
      const r = await b.run("set", { patch: { "notify.importanceThreshold": 70, "notify.quietHours": "23:00-07:30" } });
      h.eq("扁平键批量设置成功", r.state, "ok");
      h.eq("两个字段都生效", r.applied?.map((d) => d.path).sort(), ["notify.importanceThreshold", "notify.quietHours"]);
      h.eq("阈值写入", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify.importanceThreshold, 70);
      h.eq("静音写入", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify.quietHours, "23:00-07:30");
      h.check("文本列出变更明细", /notify.importanceThreshold → 70/.test(r.text), r.text);

      // 增量:只改一个字段,其他字段不能丢(dsh-im 4.39.0 的坑)
      const r2 = await b.run("set", { patch: { "archive.mode": "online" } });
      h.eq("增量设置成功", r2.state, "ok");
      const after = JSON.parse(fs.readFileSync(b.settingsFile, "utf8"));
      h.eq("新字段生效", after.archive.mode, "online");
      h.eq("旧字段没被覆盖", after.notify.importanceThreshold, 70);
      h.eq("旧静音没被覆盖", after.notify.quietHours, "23:00-07:30");

      // 非法值被拒,且不污染已有配置
      const before = fs.readFileSync(b.settingsFile, "utf8");
      const r3 = await b.run("set", { patch: { "notify.importanceThreshold": 500 } });
      h.eq("越界值被拒", r3.state, "invalid");
      h.check("错误信息解释原因", /不能大于 100/.test(r3.text), r3.text);
      h.eq("被拒不改盘", fs.readFileSync(b.settingsFile, "utf8"), before);

      // 未知字段被拒,并顺便告诉用户哪些能改
      const r4 = await b.run("set", { patch: { "notify.nope": 1 } });
      h.eq("未知字段被拒", r4.state, "invalid");
      h.check("报错列出全部可配置项", SETTINGS_FIELDS.every((f) => r4.text.includes(f.path)), r4.text);
      h.check("报错也说明结构性字段需重启", /需改 cordis.patch.yml 并重启/.test(r4.text), r4.text);

      // 嵌套写法同样接受
      const r5 = await b.run("set", { patch: { notify: { batch: 3 } } });
      h.eq("嵌套写法可用", r5.state, "ok");
      h.eq("嵌套写法生效", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify.batch, 3);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- off / on / reset
  {
    const b = boot("toggle");
    try {
      await b.run("set-target", { botId: "bot-b", targetId: "t1" });
      const off = await b.run("off");
      h.eq("off 关闭通知", off.state, "disabled");
      h.check("off 说明归档不受影响", /归档/.test(off.text), off.text);
      h.eq("off 落盘", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify.enabled, false);
      // 关通知不该把已选目标弄丢
      h.eq("off 保留已选目标", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify.targetId, "t1");

      const on = await b.run("on");
      h.eq("on 重开通知", on.state, "enabled");
      h.eq("on 落盘", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify.enabled, true);

      const reset = await b.run("reset");
      h.eq("reset 清空覆盖", reset.state, "reset");
      h.eq("reset 后文件为空", JSON.parse(fs.readFileSync(b.settingsFile, "utf8")).notify, undefined);
      const reset2 = await b.run("reset");
      h.check("二次 reset 说明无需清理", /本来就是空的/.test(reset2.text), reset2.text);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- 未知 action
  {
    const b = boot("unknown");
    try {
      // 框架层就按 enum 拒掉(比走到 execute 再报更早、也更省 token)
      let threw = null;
      try { await b.run("frobnicate"); } catch (e) { threw = e; }
      h.check("未知 action 被框架拒绝", threw !== null, "没有被拒");
      h.check("拒绝信息列出合法取值", /status, targets, explain, test, set-target/.test(String(threw?.message)), String(threw?.message));
      // 缺 action 同样被拒
      let threw2 = null;
      try { await b.tool.execute({}); } catch (e) { threw2 = e; }
      h.check("缺 action 被拒", threw2 !== null);
    } finally { b.dispose?.(); }
  }

  // ---------------------------------------------------------------- 输出 schema 一致性(dsh-tools 0.2.1-rc.2)
  // 0.2.1-rc.2 起运行时按工具声明的 output.schema 强制校验返回值:
  // 未声明字段/null 都会让整次调用失败(2026-10-23 真机:mailbox_update status/check、
  // mailbox_notify explain 全被拒)。这里用本地同款校验器把注册面与代表路径钉住。
  {
    const { validateValue } = await import("../lib/tool.js");
    const b = boot("out-schema");
    try {
      // 注册面:每个工具都声明 strict object 根 + text
      for (const d of b.defs) {
        h.check(`${d.name}:output.schema 为 strict object`, d.output?.schema?.type === "object" && d.output.schema.additionalProperties === false);
        h.check(`${d.name}:声明了 text`, Object.hasOwn(d.output.schema.properties ?? {}, "text"));
      }
      h.check("notify:声明了 verdict(explain 的返回字段)", Object.hasOwn(b.tool.output.schema.properties, "verdict"));

      // mailbox_update:真跑 status/check/reset(临时 profile 制造 link 安装),返回必须过自身 schema
      const prof = tempDir("upd-profile");
      fs.writeFileSync(path.join(prof, "package.json"), JSON.stringify({ dependencies: { "dsh-postbox": "link:C:/somewhere/mailbox" } }));
      const saved = { DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR, DSH_HOME: process.env.DSH_HOME, DSH_PROFILE: process.env.DSH_PROFILE };
      process.env.DSH_PROFILE_DIR = prof;
      delete process.env.DSH_HOME;
      delete process.env.DSH_PROFILE;
      try {
        const st = await b.updateTool.execute({ action: "status" });
        h.check("update status:link 安装给出源码安装提示", /link\(源码\)安装|没有上游/.test(st.text), st.text);
        h.eq("update status:返回过自身 output schema", validateValue(b.updateTool.output.schema, st, ""), []);
        const ck = await b.updateTool.execute({ action: "check" });
        h.eq("update check:link 安装报 source-install", ck.state, "source-install");
        h.eq("update check:返回过自身 output schema", validateValue(b.updateTool.output.schema, ck, ""), []);
        const rs = await b.updateTool.execute({ action: "reset" });
        h.eq("update reset:返回过自身 output schema", validateValue(b.updateTool.output.schema, rs, ""), []);
        // explain 完整路径需要归档库;离线至少钉住 {text,state} 形状
        const ex = await b.run("explain", { uid: 1004 });
        h.eq("notify explain(离线):返回过自身 output schema", validateValue(b.tool.output.schema, ex, ""), []);
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
      }
    } finally { b.dispose?.(); }
  }
}
