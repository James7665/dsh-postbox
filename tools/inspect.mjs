// tools/inspect.mjs — 一条命令查看插件运行状态(日志 / 健康快照 / 归档库统计)。
//
//   node mailbox/tools/inspect.mjs
//   node mailbox/tools/inspect.mjs --lines 80        # 日志多打几行
//   DSH_PROFILE_DIR=... node mailbox/tools/inspect.mjs
//
// 只读:不动任何数据,也不碰邮箱。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tailLog } from "../lib/log.js";

const argv = process.argv.slice(2);
const linesArg = Number((argv.find((a) => a.startsWith("--lines")) ?? "").split("=")[1] ?? argv[argv.indexOf("--lines") + 1]);
const LINES = Number.isFinite(linesArg) && linesArg > 0 ? linesArg : 30;

const profileDir = process.env.DSH_PROFILE_DIR
  ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"), "profiles", process.env.DSH_PROFILE ?? "desktop");
const dataDir = process.env.MAILBOX_DATA_DIR ?? path.join(profileDir, "mailbox");

const ok = (b) => (b ? "✅" : "❌");
console.log(`数据目录: ${dataDir}`);
console.log(`（profile: ${profileDir}）\n`);

// ---------------------------------------------------------------- 日志
const logFile = path.join(dataDir, "mailbox.log");
console.log(`=== 日志尾部 ${ok(fs.existsSync(logFile))} ${logFile} ===`);
if (fs.existsSync(logFile)) {
  const tail = tailLog(logFile, { lines: LINES });
  console.log(tail.trim() || "(空)");
  const rotated = logFile + ".1";
  if (fs.existsSync(rotated)) console.log(`\n(另有历史日志 ${rotated},${fs.statSync(rotated).size} 字节)`);
} else {
  console.log("(还没有日志文件 —— 说明插件尚未以新版加载,或从未启动过 watcher)");
}

// ---------------------------------------------------------------- 健康快照
const stateFile = path.join(dataDir, "state.json");
console.log(`\n=== 健康快照 ${ok(fs.existsSync(stateFile))} state.json ===`);
if (fs.existsSync(stateFile)) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    console.log(`  更新时间: ${new Date(s.updatedAt).toLocaleString()}  |  pid ${s.pid}  |  模式 ${s.archiveMode}  |  间隔 ${s.pollIntervalSeconds}s  |  退避 ${Math.round((s.backoffMs ?? 0) / 1000)}s${s.paused ? "  |  ⏸ 已暂停(不改配置,只是不抓邮件)" : ""}`);
    console.log(`  日报积压: ${s.digestQueue ?? 0} 封`);
    for (const a of s.accounts ?? []) {
      for (const f of a.folders ?? []) {
        const t = f.lastOkAt ? new Date(f.lastOkAt).toLocaleString() : "-";
        console.log(`  ${a.email} / ${f.folder}: uidv=${f.uidvalidity} 水位=${f.lastUid} 健康=${f.health} 上次成功=${t}${f.lastError ? ` 错误=${f.lastError}` : ""}`);
      }
    }
    for (const n of s.notices ?? []) console.log(`  📬 待看通知 #${n.id} [${n.kind}] ${n.title ?? ""}`);
    for (const st of s.stats ?? []) console.log(`  统计 ${st.account}/${st.folder}: 共 ${st.total} 未读 ${st.unread} 原文 ${st.rawBytes} B`);
  } catch (e) {
    console.log("  解析失败: " + e.message);
  }
} else {
  console.log("(没有快照 —— watcher 尚未完成第一轮)");
}

// ---------------------------------------------------------------- 运行时设置层(M3.3)
const settingsFile = path.join(dataDir, "settings.json");
console.log(`\n=== 运行时设置层 ${fs.existsSync(settingsFile) ? "✅" : "⚠️"} settings.json ===`);
if (fs.existsSync(settingsFile)) {
  try {
    const st = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    const flat = (o, p = "") => Object.entries(o ?? {}).flatMap(([k, v]) =>
      (v && typeof v === "object" && !Array.isArray(v)) ? flat(v, `${p}${k}.`) : [[`${p}${k}`, v]]);
    const rows = flat(st).filter(([k]) => k !== "version");
    if (!rows.length) console.log("  (空:所有配置走 cordis.patch.yml / 默认值)");
    for (const [k, v] of rows) console.log(`  ${k} = ${Array.isArray(v) ? v.join(", ") : JSON.stringify(v)}`);
    console.log("  这些字段改完**下一轮生效,不用重启**;用工具 mailbox_notify 改。");
  } catch (e) { console.log("  解析失败: " + e.message); }
} else {
  console.log("  (还没有 —— 所有配置走 cordis.patch.yml / 默认值)");
}

// ---------------------------------------------------------------- IM 通道配置状态
    // 读取配置:优先 cordis.patch.yml(桌面版主配置),再 config.json
    const patchYml = path.join(profileDir, "cordis.patch.yml");
    const configJson = path.join(profileDir, "config.json");
    let imConfig = null;
    let imConfigSource = "";
    // 1) 尝试 cordis.patch.yml
    if (fs.existsSync(patchYml)) {
      try {
        const yaml = await import("js-yaml");
        const doc = yaml.default.load(fs.readFileSync(patchYml, "utf8"));
        // 查找 id: mailbox 或 name: dsh-postbox 的条目
        const entry = Array.isArray(doc)
          ? doc.find(e => e?.id === "dsh-postbox" || e?.name === "dsh-postbox" || e?.id === "mailbox")
          : null;
        if (entry && entry.config?.notify) {
          imConfig = entry.config.notify;
          imConfigSource = "cordis.patch.yml";
        }
      } catch (e) {
        // 忽略 YAML 解析错误
      }
    }
    // 2) 回退 config.json
    if (!imConfig && fs.existsSync(configJson)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configJson, "utf8"));
        if (cfg && cfg.notify) {
          imConfig = cfg.notify;
          imConfigSource = "config.json";
        }
      } catch (e) {
        // 忽略 JSON 解析错误
      }
    }
    console.log(`\n=== IM 通道配置 ${imConfig ? "✅" : "⚠️"} ${imConfigSource || "未找到配置文件"} ===`);
    if (imConfig) {
      const { enabled, botId, targetId, importanceThreshold, dailyDigest } = imConfig;
      console.log(`  启用: ${enabled ?? true}`);
      console.log(`  botId: ${botId || "(未填,将自动发现)"}`);
      console.log(`  targetId: ${targetId || "(未填,将自动发现)"}`);
      console.log(`  importanceThreshold: ${importanceThreshold ?? 60}`);
      if (dailyDigest) {
        console.log(`  每日汇总: enabled=${dailyDigest.enabled ?? false}, at=${dailyDigest.at ?? "08:00"}`);
      }
      if (!botId || !targetId) {
        console.log(`  💡 提示: botId/targetId 为空时将尝试自动发现 IM 目标。若有多个候选,请用 mailbox_notify(action="targets") 列出并选定。`);
      }
    } else {
      console.log(`  未在 ${profileDir}/${imConfigSource || "cordis.patch.yml 和 config.json"} 中找到 mailbox 插件的 notify 配置。`);
      console.log(`  💡 推荐做法:不用改 YAML,直接用工具 mailbox_notify(action="targets") 看可选目标,`);
      console.log(`     再 mailbox_notify(action="set-target", botId=..., targetId=...) —— **免重启**。`);
      console.log(`  💡 仍想写 YAML(部署层默认值,改完要重启):`);
      console.log(`     - insert:`);
      console.log(`         - id: mailbox`);
      console.log(`           name: "dsh-postbox"`);
      console.log(`           config:`);
      console.log(`             notify:`);
      console.log(`               enabled: true`);
      console.log(`               botId: "your_bot_id"`);
      console.log(`               targetId: "your_target_id"`);
    }
    if (fs.existsSync(settingsFile)) {
      console.log(`  ⚠️ 注意:settings.json(见上一节)**优先级高于** cordis.patch.yml。`);
      console.log(`     上面这些 cordis 值若被 settings.json 覆盖,以 settings.json 为准。`);
    }

// ---------------------------------------------------------------- 归档库
const dbFile = path.join(dataDir, "archive.db");
console.log(`\n=== 归档库 ${ok(fs.existsSync(dbFile))} archive.db ===`);
if (fs.existsSync(dbFile)) {
  console.log(`  文件大小: ${(fs.statSync(dbFile).size / 1024).toFixed(1)} KB`);
  try {
    const { DatabaseSync } = await import("node:sqlite");
    // 三级降级:只读 → 读写(可建 -shm) → 复制到临时目录再只读。
    // 注意:SQLite 是**延迟打开**的,构造不抛错、查询才失败,所以要用探针查询验证。
    const tryOpen = (p, opts) => {
      let d = null;
      try {
        d = new DatabaseSync(p, opts);
        d.prepare("SELECT 1 AS ok").get();
        return d;
      } catch {
        try { d?.close(); } catch { /* 忽略 */ }
        return null;
      }
    };
    let via = "只读";
    let db = tryOpen(dbFile, { readOnly: true });
    if (!db) { via = "读写"; db = tryOpen(dbFile); }
    if (!db) {
      const tmp = path.join(os.tmpdir(), `mailbox-inspect-${process.pid}.db`);
      fs.copyFileSync(dbFile, tmp);
      via = `临时副本`;
      db = tryOpen(tmp, { readOnly: true });
      if (!db) console.log(`  (临时副本也打不开: ${tmp})`);
    }
    if (!db) throw new Error("三级降级均失败");
    const all = (sql) => { try { return { rows: db.prepare(sql).all() }; } catch (e) { return { err: e.message }; } };
    const one = (sql) => { const r = all(sql); return r.err ? { err: r.err } : (r.rows[0] ?? {}); };

    const ver = one(`SELECT value FROM meta WHERE key='schema_version'`);
    console.log(`  schema: ${ver.err ? "ERR " + ver.err : "v" + (ver.value ?? "?")}(通过${via}打开)`);
    const per = all(`SELECT account, folder, COUNT(*) n, SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END) unread FROM messages GROUP BY account, folder`);
    if (per.err) console.log("  查询失败: " + per.err);
    else if (!per.rows.length) console.log("  (还没有已归档的邮件)");
    else for (const r of per.rows) console.log(`  ${r.account} / ${r.folder}: 共 ${r.n} 未读 ${r.unread}`);
    for (const t of ["sync_state", "digest_queue", "notices", "facts", "tags"]) {
      const r = one(`SELECT COUNT(*) n FROM ${t}`);
      console.log(`  ${t}: ${r.err ? "ERR " + r.err : r.n}`);
    }
    db.close();
  } catch (e) {
    console.log("  打开失败: " + e.message);
  }
}

console.log("\n提示:想让 watcher 起来,重启 DSH 后看本脚本输出的日志尾部。");
