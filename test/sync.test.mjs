// watcher 回归(M2):水位基线 / 增量抓取 / UIDVALIDITY 变更 / 单封失败 / 退避 /
// 单实例锁 / 三档模式 / 保留策略 / 状态快照。全离线:假 IMAP + 真 store(临时目录)。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { openStore, modeFlags } = await import("../lib/store.js");
const { Watcher, acquireLock, releaseLock, touchLock } = await import("../lib/sync.js");

export const title = "watcher(水位/退避/锁/三档模式)";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function tempDir() {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-sync-")); }
  catch {
    const p = path.join(HERE, ".tmp-store");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, "w-"));
  }
}
const cleanup = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力 */ } };

const ACC = { email: "a@x.com", defaultFolder: "INBOX", folders: ["INBOX"] };

function env(uid, extra = {}) {
  return {
    uid, subject: `主题 ${uid}`, from: "someone@example.com", to: "me@x.com",
    date: "Wed, 14 Oct 2026 10:00:00 +0800", message_id: `<uid${uid}@x>`,
    flags: [], seen: false, content_type: "text/plain", ...extra,
  };
}

class FakeImap {
  constructor(script, calls) { this.script = script; this.calls = calls; this.cfg = null; }
  _cfg(folder) { return this.script.byFolder?.[folder] ?? this.script; }
  async connect() {
    this.calls.push(["connect"]);
    if (this.script.connectError) throw new Error(this.script.connectError);
    return this;
  }
  async open(folder) {
    this.folder = folder;
    this.cfg = this._cfg(folder);
    this.calls.push(["open", folder]);
    if (this.cfg.openError) throw new Error(this.cfg.openError);
    return this.cfg.open ?? { uidValidity: 14, uidNext: 100, messages: 0 };
  }
  async searchUidsSince(since, limit) {
    this.calls.push(["search", since, limit]);
    if (this.cfg.searchError) throw new Error(this.cfg.searchError);
    return (this.cfg.uids ?? []).filter((u) => u > since).slice(0, limit);
  }
  async fetchEnvelopes(uids) {
    this.calls.push(["env", ...uids]);
    return uids.map((uid) => {
      if (this.cfg.throwUids?.includes(uid)) throw new Error(`fetch ${uid} 炸了`);
      if (this.cfg.failUids?.includes(uid)) return { uid, error: "信封失败" };
      return this.cfg.envelopes?.[uid] ?? env(uid);
    });
  }
  async fetchFull(uid) {
    this.calls.push(["full", uid]);
    if (this.cfg.fullError) throw new Error(this.cfg.fullError);
    return this.cfg.rawFor?.(uid) ?? Buffer.from("Subject: x\nContent-Type: text/plain; charset=utf-8\n\n正文\n", "utf8");
  }
  // 状态回同步(2026-10-31):默认按 envelopes 的 seen 回报(与入库一致,不翻转);
  // serverSeen 显式指定某 uid 的已读态(覆盖 envelopes);serverGoneUids=null 表示
  // 全部都在服务器上,数组=只返回这些 uid(缺席者调用方按 gone 处理)。
  async fetchFlags(uids) {
    this.calls.push(["flags", ...uids]);
    if (this.cfg.flagsError) throw new Error(this.cfg.flagsError);
    const present = this.cfg.serverGoneUids ?? null;
    return uids
      .filter((uid) => !present || present.includes(uid))
      .map((uid) => {
        const explicit = this.cfg.serverSeen?.[uid];
        const seen = explicit ?? this.cfg.envelopes?.[uid]?.seen ?? false;
        return { uid, flags: seen ? ["\\Seen"] : [], seen: !!seen };
      });
  }
  close() { this.calls.push(["close"]); }
}

function mkWatcher({ dir, script = {}, archive = {}, mode = "metadata", store: injected, onNew, extra = {} }) {
  const calls = [];
  const newMsgs = [];
  const logs = [];
  const storePromise = injected ? Promise.resolve(injected) : openStore({ dir, ...modeFlags(mode) });
  const built = storePromise.then((store) => {
    const watcher = new Watcher({
      accounts: [ACC],
      store,
      tokenProvider: async () => "tok",
      imapFactory: () => new FakeImap(script, calls),
      archive: { mode, backfill: false, retentionDays: 0, maxBytes: 0, ...archive },
      pollIntervalSeconds: 60,
      maxBackoffSeconds: 300,
      maxMessagesPerCycle: 20,
      log: (lv, m) => logs.push([lv, m]),
      onNewMessages: onNew ?? ((ev) => newMsgs.push(ev)),
      ...extra,
    });
    return { store, watcher };
  });
  return { calls, newMsgs, logs, built };
}

export async function run(h) {
  const dir = tempDir();
  const stores = [];
  try {
    // ------------------------------------------------ T1 首轮只建水位
    {
      const t = mkWatcher({ dir: path.join(dir, "t1"), script: { open: { uidValidity: 14, uidNext: 100 } } });
      const { store, watcher } = await t.built; stores.push(store);
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("首轮标记为 baseline", r.baseline, true);
      h.eq("首轮不抓取", r.fetched, 0);
      h.eq("水位建在 uidNext-1", store.getSyncState("a@x.com", "INBOX").last_uid, 99);
      h.eq("首轮不通知", t.newMsgs.length, 0);
      h.eq("首轮不发 SEARCH", t.calls.some((c) => c[0] === "search"), false);
      // 顺序护栏:必须先 connect 再 open(实盘踩过"忘了连接")
      h.eq("调用顺序 connect → open", [t.calls[0][0], t.calls[1][0]], ["connect", "open"]);
      h.eq("结束时关闭连接", t.calls.at(-1)[0], "close");
    }

    // ------------------------------------------------ T2 次轮抓新邮件 + 通知
    {
      const t = mkWatcher({ dir: path.join(dir, "t2"), script: { open: { uidValidity: 14, uidNext: 102 }, uids: [100, 101] } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("抓到 2 封", r.fetched, 2);
      h.eq("水位推进到 101", store.getSyncState("a@x.com", "INBOX").last_uid, 101);
      h.eq("入库 2 封", store.countFolder("a@x.com", "INBOX").total, 2);
      h.eq("主题落库", store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 100 }).subject, "主题 100");
      h.eq("通知被调用一次", t.newMsgs.length, 1);
      h.eq("通知带 2 条", t.newMsgs[0].items.length, 2);
      // ⚠️ account 必须是**邮箱字符串**,不能是账号对象:
      //    对象会被写进通知标题([object Object])并让 notices 的 SQLite 绑定失败(2026-10-16 实测)。
      h.eq("通知载荷的 account 是字符串", typeof t.newMsgs[0].account, "string");
      h.eq("通知载荷的 account 是邮箱", t.newMsgs[0].account, "a@x.com");
      h.eq("健康转 ok", store.getSyncState("a@x.com", "INBOX").health, "ok");
    }

    // ------------------------------------------------ T2b M7 语义钩子
    {
      const seen = [];
      const t = mkWatcher({
        dir: path.join(dir, "t2b"),
        script: { open: { uidValidity: 14, uidNext: 102 }, uids: [100, 101] },
        extra: {
          onIngested: (ref, msg) => {
            seen.push([ref.account, ref.folder, ref.uid, msg.body]);
            if (ref.uid === 101) throw new Error("钩子故意炸");   // 钩子绝不能影响归档
          },
        },
      });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("M7 钩子:每封都回调", seen.map((x) => x[2]).join(","), "100,101");
      h.eq("M7 钩子:回调带账户/文件夹", `${seen[0][0]}/${seen[0][1]}`, "a@x.com/INBOX");
      h.eq("M7 钩子:回调带正文", typeof seen[0][3], "string");
      h.check("M7 钩子:正文有内容", (seen[0][3] ?? "").length > 0, JSON.stringify(seen[0][3]));
      h.eq("M7 钩子:炸了照样入库 2 封", store.countFolder("a@x.com", "INBOX").total, 2);
      h.eq("M7 钩子:炸了不影响抓取计数", r.fetched, 2);
      h.check("M7 钩子:炸了只留 warn,不当失败", t.logs.some(([lv, m]) => lv === "warn" && /语义钩子异常/.test(m)), JSON.stringify(t.logs));
    }

    // ------------------------------------------------ T3 单轮上限
    {
      const uids = Array.from({ length: 30 }, (_, i) => 200 + i);
      const t = mkWatcher({ dir: path.join(dir, "t3"), script: { open: { uidValidity: 14, uidNext: 400 }, uids } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 199, health: "ok" });
      watcher.maxMessagesPerCycle = 5;
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("只处理上限内的 5 封", r.fetched, 5);
      h.eq("水位停在第 5 封", store.getSyncState("a@x.com", "INBOX").last_uid, 204);
      h.eq("入库 5 封", store.countFolder("a@x.com", "INBOX").total, 5);
    }

    // ------------------------------------------------ T4 UIDVALIDITY 变更
    {
      const t = mkWatcher({ dir: path.join(dir, "t4"), script: { open: { uidValidity: 99, uidNext: 50 }, uids: [1, 2, 3] } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 40, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("UIDVALIDITY 变更 → 重建基线", r.baseline, true);
      h.eq("新水位 = 新 uidNext-1", store.getSyncState("a@x.com", "INBOX").last_uid, 49);
      h.eq("不抓取", store.countFolder("a@x.com", "INBOX").total, 0);
      h.check("有醒目日志", t.logs.some(([, m]) => /UIDVALIDITY/.test(m)), JSON.stringify(t.logs));
    }

    // ------------------------------------------------ T5 backfill=true 才回补
    {
      // 注意:回补场景是「首次运行(无水位)+ backfill=true」,所以这里不预置同步状态
      const t = mkWatcher({ dir: path.join(dir, "t5"), archive: { backfill: true }, script: { open: { uidValidity: 14, uidNext: 3 }, uids: [1, 2] } });
      const { store, watcher } = await t.built; stores.push(store);
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("显式回补:不复用基线", r.baseline, false);
      h.eq("回补抓到 2 封", r.fetched, 2);

      // 对照组:同样是首次运行但 backfill=false → 只建基线、不抓
      const t0 = mkWatcher({ dir: path.join(dir, "t5b"), script: { open: { uidValidity: 14, uidNext: 3 }, uids: [1, 2] } });
      const b0 = await t0.built; stores.push(b0.store);
      const r0 = await b0.watcher.runFolder(ACC, "INBOX");
      h.eq("默认不回补:只建基线", [r0.baseline, r0.fetched], [true, 0]);
      h.eq("默认水位 = uidNext-1", b0.store.getSyncState("a@x.com", "INBOX").last_uid, 2);
    }

    // ------------------------------------------------ T6 单封失败不阻断
    {
      const t = mkWatcher({ dir: path.join(dir, "t6"), script: { open: { uidValidity: 14, uidNext: 103 }, uids: [100, 101, 102], throwUids: [101] } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("坏的那封被跳过", r.errors, 1);
      h.eq("其余两封照抓", r.fetched, 2);
      h.eq("水位仍推进到最后一封", store.getSyncState("a@x.com", "INBOX").last_uid, 102);
      h.eq("健康降为 warn", store.getSyncState("a@x.com", "INBOX").health, "warn");
      h.check("last_error 记了失败数", /1 封/.test(store.getSyncState("a@x.com", "INBOX").last_error ?? ""));
    }

    // ------------------------------------------------ T7/T8 退避与重置
    {
      const t = mkWatcher({ dir: path.join(dir, "t7"), script: { openError: "IMAP 连不上" } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 1, health: "ok" });
      const r1 = await watcher.tick();
      h.eq("整轮失败被计数", r1.failures, 1);
      h.eq("退避翻倍", r1.nextDelayMs, 120_000);
      h.eq("暂时性失败标 warn(仍在重试,不误报 error)", store.getSyncState("a@x.com", "INBOX").health, "warn");
      h.check("last_error 有内容", /IMAP 连不上/.test(store.getSyncState("a@x.com", "INBOX").last_error ?? ""));

      // 换成正常的假 IMAP,下一轮应恢复
      watcher.imapFactory = () => new FakeImap({ open: { uidValidity: 14, uidNext: 2 }, uids: [] }, []);
      const r2 = await watcher.tick();
      h.eq("成功后失败归零", r2.failures, 0);
      h.eq("退避重置为正常间隔", r2.nextDelayMs, 60_000);
    }

    // ------------------------------------------------ T9 单实例锁
    {
      const lockPath = path.join(dir, "t9", "watcher.lock");
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      const a = acquireLock(lockPath, { pid: process.pid, now: 1000 });
      h.eq("第一次拿锁成功", a.ok, true);
      const b = acquireLock(lockPath, { pid: 999999, now: 1500 });
      h.eq("同目录第二次拿锁被拒", b.ok, false);
      h.eq("并给出持有人", b.holder?.pid, process.pid);
      h.eq("被拒时不改锁", JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, process.pid);

      // 过期锁(死 pid + 旧时间戳)可接管
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: 0, updatedAt: 0 }));
      const c = acquireLock(lockPath, { pid: process.pid, now: 99999999, staleMs: 60_000 });
      h.eq("过期锁可接管", c.ok, true);

      h.eq("心跳刷新成功", touchLock(lockPath, { pid: process.pid, now: 555 }), true);
      h.eq("心跳已写入", JSON.parse(fs.readFileSync(lockPath, "utf8")).updatedAt, 555);
      h.eq("非持有者不能删锁", releaseLock(lockPath, { pid: 12345 }), false);
      h.eq("持有者可释放", releaseLock(lockPath, { pid: process.pid }), true);
      h.eq("文件已删除", fs.existsSync(lockPath), false);
    }

    // ------------------------------------------------ T10 online 模式:不落库但推水位并通知
    {
      const t = mkWatcher({ dir: path.join(dir, "t10"), mode: "online", script: { open: { uidValidity: 14, uidNext: 102 }, uids: [100, 101] } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("online:仍然处理了 2 封", r.fetched, 2);
      h.eq("online:库里没有消息行", store.countFolder("a@x.com", "INBOX").total, 0);
      h.eq("online:水位照推", store.getSyncState("a@x.com", "INBOX").last_uid, 101);
      h.eq("online:仍然通知", t.newMsgs.length, 1);
    }

    // ------------------------------------------------ T11 full 模式:落原文 + snippet + 附件标志
    {
      const withAtt = Buffer.from([
        'Content-Type: multipart/mixed; boundary="B"', "",
        "--B", "Content-Type: text/plain; charset=utf-8", "", "会议纪要如下", "--B",
        "Content-Type: application/pdf; name=\"a.pdf\"",
        "Content-Disposition: attachment; filename=\"a.pdf\"",
        "Content-Transfer-Encoding: base64", "", Buffer.from("%PDF-1.4 fake").toString("base64"),
        "--B--", "",
      ].join("\r\n"), "utf8");
      const t = mkWatcher({
        dir: path.join(dir, "t11"), mode: "full",
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [100], rawFor: () => withAtt },
      });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      const row = store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 100 });
      h.eq("full:抓到 1 封", r.fetched, 1);
      h.check("full:原文已落盘", !!row.eml_path && fs.existsSync(row.eml_path), String(row.eml_path));
      h.eq("full:snippet 抽到正文", row.snippet, "会议纪要如下");
      h.eq("full:附件标志来自 MIME 解析", row.has_attachment, 1);
      h.eq("full:原文可读回", store.readRaw({ account: "a@x.com", folder: "INBOX", uid: 100 }).length, withAtt.length);
      h.check("调用过 fetchFull", t.calls.some((c) => c[0] === "full"));
    }

    // ------------------------------------------------ T12 保留策略在轮次内执行
    {
      const t = mkWatcher({ dir: path.join(dir, "t12"), mode: "full", archive: { retentionDays: 1 }, script: { open: { uidValidity: 14, uidNext: 100 }, uids: [] } });
      const { store, watcher } = await t.built; stores.push(store);
      const oldRef = { account: "a@x.com", folder: "INBOX", uid: 5 };
      store.upsertMessage({ ...oldRef, subject: "很旧的信", dateTs: 1000 });
      store.writeRaw(oldRef, Buffer.from("old"));
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      await watcher.tick();
      h.eq("轮次内修剪了旧原文", store.getMessage(oldRef).eml_path, null);
      h.check("有修剪日志", t.logs.some(([, m]) => /保留策略/.test(m)), JSON.stringify(t.logs));
    }

    // ------------------------------------------------ T13 start():定时器 + 停止释放锁
    {
      const t = mkWatcher({ dir: path.join(dir, "t13"), script: { open: { uidValidity: 14, uidNext: 100 }, uids: [] } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      // 队列式假定时器:每次 timeout 入队一个带 cancelled 标记的条目
      const queue = [];
      const scheduler = { timeout: (fn, ms) => { const entry = { fn, ms, cancelled: false }; queue.push(entry); return () => { entry.cancelled = true; }; } };

      const handle = watcher.start(scheduler, { firstDelayMs: 1 });
      h.eq("已拿锁", handle.locked, true);
      h.eq("锁文件存在", fs.existsSync(watcher.lockPath), true);
      h.eq("注册了首次定时", queue.length, 1);
      h.eq("首次延迟可配", queue[0].ms, 1);

      await queue[0].fn();                                   // 跑一轮 → 排下一轮
      h.eq("跑完又排下一轮", queue.length, 2);
      h.eq("下一轮延迟 = 正常间隔", queue[1].ms, 60_000);
      h.eq("已消费的条目被标记取消", queue[0].cancelled, false); // 停止前不取消

      handle.stop();
      h.eq("停止后释放锁(关键回归:锁不能泄漏)", fs.existsSync(watcher.lockPath), false);

      // 释放后可被再次获取
      const again = watcher.start(scheduler, { firstDelayMs: 1 });
      h.eq("释放后可重新拿锁", again.locked, true);
      again.stop();
      h.eq("再次释放后无锁", fs.existsSync(watcher.lockPath), false);
    }

    // ------------------------------------------------ T14 状态快照
    {
      const t = mkWatcher({ dir: path.join(dir, "t14"), script: { open: { uidValidity: 14, uidNext: 102 }, uids: [100, 101] } });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      await watcher.tick();
      const snapPath = path.join(store.dir, "state.json");
      h.eq("state.json 已写", fs.existsSync(snapPath), true);
      const snap = JSON.parse(fs.readFileSync(snapPath, "utf8"));
      h.eq("快照含账户", snap.accounts[0].email, "a@x.com");
      h.eq("快照含水位", snap.accounts[0].folders[0].lastUid, 101);
      h.eq("快照含统计", snap.stats[0].total, 2);
      h.eq("快照含模式", snap.archiveMode, "metadata");
      h.eq("快照含日报积压数", typeof snap.digestQueue, "number");
      h.check("快照含待看通知数组(浮动栏用)", Array.isArray(snap.notices), JSON.stringify(snap.notices));
    }
    // ------------------------------------------------ T15 通知失败 → 水位不推进(但数据不丢)
    {
      const t = mkWatcher({
        dir: path.join(dir, "t15"),
        script: { open: { uidValidity: 14, uidNext: 103 }, uids: [100, 101, 102] },
        onNew: async () => ({ ok: false, error: "投递失败" }),
      });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });

      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("通知失败被上报", r.notifyFailed, true);
      h.eq("水位**不**推进(下轮重发)", store.getSyncState("a@x.com", "INBOX").last_uid, 99);
      h.eq("健康降为 warn", store.getSyncState("a@x.com", "INBOX").health, "warn");
      h.has("last_error 说明原因", store.getSyncState("a@x.com", "INBOX").last_error ?? "", "通知投递失败");
      h.eq("邮件本身仍入库(数据不丢)", store.countFolder("a@x.com", "INBOX").total, 3);

      watcher.onNewMessages = async () => ({ ok: true });   // 下一轮通知恢复
      await watcher.runFolder(ACC, "INBOX");
      h.eq("通知恢复后水位推进", store.getSyncState("a@x.com", "INBOX").last_uid, 102);
      h.eq("重发不会重复入库(upsert 幂等)", store.countFolder("a@x.com", "INBOX").total, 3);
      h.eq("健康恢复 ok", store.getSyncState("a@x.com", "INBOX").health, "ok");
    }

    // ------------------------------------------------ T16 通知成功 → 正常推进
    {
      const t = mkWatcher({
        dir: path.join(dir, "t16"),
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [100] },
        onNew: async () => ({ ok: true }),
      });
      const { store, watcher } = await t.built; stores.push(store);
      store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const r = await watcher.runFolder(ACC, "INBOX");
      h.eq("成功时水位推进到 100", store.getSyncState("a@x.com", "INBOX").last_uid, 100);
      h.eq("无 notifyFailed", !!r.notifyFailed, false);
    }

    // ------------------------------------------------ T17 每日汇总调度(决策 B)
    {
      const t = mkWatcher({ dir: path.join(dir, "t17"), script: { open: { uidValidity: 14, uidNext: 100 }, uids: [] } });
      const { store, watcher } = await t.built; stores.push(store);
      watcher.dailyDigest = { enabled: true, at: "08:00" };
      watcher.onDailyDigest = async () => ({ ok: true });   // 先注入回调(否则视为未启用)
      const at7 = new Date(2026, 9, 15, 7, 0, 0).getTime();
      const at8 = new Date(2026, 9, 15, 8, 0, 0).getTime();
      const at9 = new Date(2026, 9, 15, 9, 0, 0).getTime();

      h.eq("未到点不发", (await watcher.maybeDailyDigest({ now: at7 })).reason, "before-time");
      h.eq("到点但缓冲为空:记账不发", (await watcher.maybeDailyDigest({ now: at8 })).reason, "empty");
      h.eq("同一天不重复", (await watcher.maybeDailyDigest({ now: at9 })).reason, "already-today");
      h.eq("当天已记账", store.getMeta("last_digest_day"), "2026-10-15");

      // 新的一天 + 两封低优 → 应发出并清空缓冲
      store.setMeta("last_digest_day", "2026-10-14");
      store.queueDigest([
        { account: "a@x.com", folder: "INBOX", uid: 1, score: 10 },
        { account: "a@x.com", folder: "INBOX", uid: 2, score: 5 },
      ]);
      const seen = [];
      watcher.onDailyDigest = async ({ items }) => { seen.push(items.length); return { ok: true }; };
      const r = await watcher.maybeDailyDigest({ now: at9 });
      h.eq("日报发出并带封数", [r.sent, r.count], [true, 2]);
      h.eq("回调收到 2 封", seen[0], 2);
      h.eq("缓冲已清空", store.digestQueueSize(), 0);
      h.eq("当天已记账", store.getMeta("last_digest_day"), "2026-10-15");

      // 投递失败:不记账、不清缓冲 → 下轮重试(宁重复不漏)
      store.setMeta("last_digest_day", "2026-10-14");
      store.queueDigest([{ account: "a@x.com", folder: "INBOX", uid: 3, score: 10 }]);
      watcher.onDailyDigest = async () => ({ ok: false, error: "IM 挂了" });
      const rf = await watcher.maybeDailyDigest({ now: at9 });
      h.eq("失败不上报 sent", [rf.sent, rf.reason], [false, "deliver-failed"]);
      h.eq("失败不记账(下轮重试)", store.getMeta("last_digest_day"), "2026-10-14");
      h.eq("失败保留缓冲", store.digestQueueSize(), 1);

      // 无 IM 投递目标:既不清缓冲、也不重试刷屏,只记「今天汇总过」(2026-10-16 修复)
      store.setMeta("last_digest_day", "2026-10-14");
      watcher.onDailyDigest = async () => ({ ok: true, noChannel: true });
      const rn = await watcher.maybeDailyDigest({ now: at9 });
      h.eq("无通道:不算已发", [rn.sent, rn.reason], [false, "no-channel"]);
      h.eq("无通道:**保留**缓冲(不再无声丢弃)", store.digestQueueSize(), 1);
      h.eq("无通道:仍记账,避免每分钟重试", store.getMeta("last_digest_day"), "2026-10-15");
      h.eq("同一天内不再重试", (await watcher.maybeDailyDigest({ now: at9 })).reason, "already-today");

      // 未配置/未注入回调时安全跳过
      const t2 = mkWatcher({ dir: path.join(dir, "t17b"), script: {} });
      const b2 = await t2.built; stores.push(b2.store);
      h.eq("未启用日报时跳过", (await b2.watcher.maybeDailyDigest({ now: at9 })).reason, "disabled");
    }

    // ------------------------------------------------ T18 失败原因留痕(M6.6)
    {
      // ① 抓取抛错:warn 日志必须带**原因**,不能只有"失败 1"。
      //    2026-10-17 实测:日志里 19 轮失败、0 条 ERROR、原因完全不可考
      //    (IMAP 的 A0002 NO 之类报错以前只存在于磁盘抓包之前的内存里)。
      const t = mkWatcher({
        dir: path.join(dir, "t18a"),
        script: { openError: "A0002 NO: User is authenticated but not connected." },
      });
      const { store, watcher } = await t.built; stores.push(store);
      const tick = await watcher.tick();
      h.eq("失败计数 = 1", tick.failures, 1);
      h.check("失败原因进 warn 日志", t.logs.some(([lv, m]) =>
        lv === "warn" && /抓取失败/.test(m) && /A0002/.test(m)), JSON.stringify(t.logs));
      const bad = store.getSyncState("a@x.com", "INBOX");
      h.eq("失败时 health=auth-error(可据此提示重新授权,R4 分类)", bad.health, "auth-error");
      h.has("原因写进 sync_state.last_error", bad.last_error, "A0002");
      h.eq("tick.results 里带 error 字段", typeof tick.results[0]?.error, "string");

      // ② 下一轮**成功**不得把 last_error 抹掉:否则"为什么没收到信"事后查不出来
      //    (旧实现在成功轮固定写 lastError:null,一恢复就灭迹)。
      const t2 = mkWatcher({
        dir: path.join(dir, "t18b"), store,
        script: { open: { uidValidity: 14, uidNext: 100 }, uids: [] },
      });
      const b2 = await t2.built;
      const r2 = await b2.watcher.runFolder(ACC, "INBOX");
      const good = store.getSyncState("a@x.com", "INBOX");
      h.eq("恢复后 health=ok", good.health, "ok");
      h.has("恢复后 last_error 仍是最近一次失败(供事后追因)", good.last_error, "A0002");
      h.eq("成功轮次照常建水位", r2.baseline, true);
    }

    // ================================================== T19 服务器→本地 状态回同步(2026-10-31)
    // 用户在手机/网页版读掉/移走邮件后,dock 本地镜像要与服务器一致:
    // seen 翻转 → 通知留痕自动确认;服务器已无 → gone(明细/计数/统计过滤,数据保留)。
    {
      const tA = mkWatcher({
        dir: path.join(dir, "t19a"),
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [100] },
      });
      const bA = await tA.built; stores.push(bA.store);
      bA.store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      await bA.watcher.runFolder(ACC, "INBOX"); // 入库 uid100(未读);首轮回同步零变化
      bA.store.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX",
        title: "T19", body: "", items: [{ uid: 100, subject: "主题 100", from: "p@x.com" }] });
      h.eq("预置:留痕未看 1 条", bA.store.listNotices({ unseenOnly: true, limit: 10 }).length, 1);

      // ① 服务器端已读 → 本地翻转 + 留痕自动确认
      const tB = mkWatcher({
        dir: path.join(dir, "t19a"), store: bA.store,
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [], serverSeen: { 100: true } },
      });
      const bB = await tB.built;
      const rB = await bB.watcher.runFolder(ACC, "INBOX");
      h.eq("其他端已读 → 本地行翻转 seen=1",
        bA.store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 100 }).seen, 1);
      h.eq("stateSynced.seen=1", rB.stateSynced.seen, 1);
      h.eq("通知留痕被自动确认(不再死咬徽标)", rB.stateSynced.acked, 1);
      h.eq("未看留痕清零", bA.store.listNotices({ unseenOnly: true, limit: 10 }).length, 0);
      h.check("日志写明同步了什么(已读 1/自动确认 1)",
        tB.logs.some(([, m]) => /已同步服务器状态/.test(m) && /已读 1/.test(m) && /自动确认提示 1/.test(m)),
        JSON.stringify(tB.logs));
      h.check("fetchFlags 拿的是本地已知 uid", tB.calls.some((c) => c[0] === "flags" && c[1] === 100),
        JSON.stringify(tB.calls));

      // ② 服务器已无(移走/删除) → gone:明细/计数/统计过滤,数据保留,幂等
      const tC = mkWatcher({
        dir: path.join(dir, "t19a"), store: bA.store,
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [], serverGoneUids: [] },
      });
      const bC = await tC.built;
      const rC = await bC.watcher.runFolder(ACC, "INBOX");
      h.eq("服务器已无 → gone 计数 1", rC.stateSynced.gone, 1);
      h.eq("gone 后计数排除", bA.store.countFolder("a@x.com", "INBOX").total, 0);
      h.eq("gone 后明细为空", bA.store.listMessages({ account: "a@x.com", folder: "INBOX" }).length, 0);
      h.check("数据保留(gone=1 可查)",
        bA.store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 100 })?.gone === 1,
        JSON.stringify(bA.store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 100 })));
      const rC2 = await bC.watcher.runFolder(ACC, "INBOX");
      h.eq("幂等:gone 行不再重复处理", rC2.stateSynced.gone, 0);

      // ③ 回同步失败只 warn,不拖垮主抓取;tick 汇总 stateSynced
      const tD = mkWatcher({
        dir: path.join(dir, "t19c"),
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [100], flagsError: "A0002 FLAGS 炸了" },
      });
      const bD = await tD.built; stores.push(bD.store);
      bD.store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      const rD = await bD.watcher.runFolder(ACC, "INBOX");
      h.eq("回同步炸了,主抓取照常入库", bD.store.countFolder("a@x.com", "INBOX").total, 1);
      h.eq("stateSynced 退回零值", JSON.stringify(rD.stateSynced), JSON.stringify({ seen: 0, acked: 0, gone: 0 }));
      h.check("失败只 warn(状态回同步失败)", tD.logs.some(([lv, m]) => lv === "warn" && /状态回同步失败/.test(m)),
        JSON.stringify(tD.logs));
      h.eq("主流程不受影响:水位照常推进", bD.store.getSyncState("a@x.com", "INBOX").last_uid, 100);
      const tk = await bD.watcher.tick();
      h.eq("tick 汇总 stateSynced", JSON.stringify(tk.stateSynced), JSON.stringify({ seen: 0, acked: 0, gone: 0 }));
    }

    // ================================================== T20 漏确认的留痕 / 按需刷新(2026-11-26)
    // 真机反馈:在手机/网页版读过之后,dock 的「未看」徽标清不掉。
    // 根因不是回同步没跑,而是 notify 的留痕是在**同一轮的 reconcile 之后**才写的,
    // 那一轮已经拍完翻转了 ⇒ 永远没有「未读→已读」事件去确认它。
    // 修法:每轮再按「本地当前 seen 状态」兜底确认(ackNoticesForSeen)。
    {
      const tE = mkWatcher({
        dir: path.join(dir, "t20a"),
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [100], envelopes: { 100: env(100, { seen: true }) } },
      });
      const bE = await tE.built; stores.push(bE.store);
      bE.store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      await bE.watcher.runFolder(ACC, "INBOX");
      h.eq("预置:邮件生来就是已读(别的客户端先读了)", bE.store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 100 }).seen, 1);
      // 这一条留痕是在上面那次 reconcile 之后才建的,再也不会遇到翻转
      bE.store.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "T20", body: "",
        items: [{ uid: 100, subject: "主题 100", from: "p@x.com" }] });
      h.eq("预置:留痕未看 1 条", bE.store.listNotices({ unseenOnly: true, limit: 10 }).length, 1);

      const tF = mkWatcher({
        dir: path.join(dir, "t20a"), store: bE.store,
        script: { open: { uidValidity: 14, uidNext: 101 }, uids: [], serverSeen: { 100: true } },
      });
      const bF = await tF.built;
      const rF = await bF.watcher.runFolder(ACC, "INBOX");
      h.eq("本轮没有任何 seen 翻转", rF.stateSynced.seen, 0);
      h.eq("但留痕照样被确认(兜底按本地状态)", rF.stateSynced.acked, 1);
      h.eq("未看留痕清零", bE.store.listNotices({ unseenOnly: true, limit: 10 }).length, 0);
      const rF2 = await bF.watcher.runFolder(ACC, "INBOX");
      h.eq("幂等:下一轮 acked=0", rF2.stateSynced.acked, 0);

      // 同一条留痕里还有未读邮件 → 不许确认
      const tG = mkWatcher({
        dir: path.join(dir, "t20b"),
        script: {
          open: { uidValidity: 14, uidNext: 102 }, uids: [100, 101],
          envelopes: { 100: env(100, { seen: true }) },
        },
      });
      const bG = await tG.built; stores.push(bG.store);
      bG.store.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 99, health: "ok" });
      await bG.watcher.runFolder(ACC, "INBOX");
      bG.store.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "T20b", body: "",
        items: [{ uid: 100, subject: "主题 100", from: "p@x.com" }, { uid: 101, subject: "主题 101", from: "p@x.com" }] });
      const tH = mkWatcher({
        dir: path.join(dir, "t20b"), store: bG.store,
        script: { open: { uidValidity: 14, uidNext: 102 }, uids: [], serverSeen: { 100: true } },
      });
      const bH = await tH.built;
      const rH = await bH.watcher.runFolder(ACC, "INBOX");
      h.eq("同条留痕有未读 → 不确认", rH.stateSynced.acked, 0);
      h.eq("留痕还在(等用户自己看)", bG.store.listNotices({ unseenOnly: true, limit: 10 }).length, 1);

      // 按需刷新:不等下一轮轮询,直接问服务器(给 stats action=sync_seen 用)
      const tI = mkWatcher({
        dir: path.join(dir, "t20b"), store: bG.store,
        script: { open: { uidValidity: 14, uidNext: 102 }, uids: [], serverSeen: { 100: true, 101: true } },
      });
      const bI = await tI.built;
      h.eq("刷新前:uid101 仍是未读", bG.store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 101 }).seen, 0);
      const now = await bI.watcher.syncStateNow({ account: "a@x.com" });
      h.eq("syncStateNow ok", now.ok, true);
      h.eq("检查了 1 个文件夹", now.checked, 1);
      h.eq("翻到 1 封已读", now.seen, 1);
      h.eq("并确认了那条留痕", now.acked, 1);
      h.eq("本地立即反映(不必等下一轮)", bG.store.getMessage({ account: "a@x.com", folder: "INBOX", uid: 101 }).seen, 1);
      h.eq("未看留痕清零", bG.store.listNotices({ unseenOnly: true, limit: 10 }).length, 0);
      h.check("日志写明按需刷新", tI.logs.some(([, m]) => /按需刷新已读状态/.test(m) && /已读 1/.test(m)),
        JSON.stringify(tI.logs));
      h.check("走的是真 IMAP(connect→open→flags→close)",
        tI.calls.some((c) => c[0] === "connect") && tI.calls.some((c) => c[0] === "flags") && tI.calls.at(-1)[0] === "close",
        JSON.stringify(tI.calls));

      const bad = await bI.watcher.syncStateNow({ account: "nope@x.com" });
      h.eq("账户不存在 → ok=false", bad.ok, false);
      h.has("并说明原因", bad.errors[0], "nope@x.com");
      h.eq("一个文件夹都没查", bad.checked, 0);
    }

    // ------------------------------------------------ T21 按账号退避(R3)
    {
      const GOOD = { email: "good@x.com", defaultFolder: "INBOX", folders: ["INBOX"] };
      const BADACC = { email: "bad@x.com", defaultFolder: "INBOX", folders: ["INBOX"] };
      const connects = new Map();
      const countConnect = (email) => connects.set(email, (connects.get(email) ?? 0) + 1);
      const t = mkWatcher({
        dir: path.join(dir, "t21"),
        extra: {
          accounts: [BADACC, GOOD],
          imapFactory: (acc) => {
            countConnect(acc.email);
            return new FakeImap(
              acc.email === "bad@x.com"
                ? { openError: "A0002 NO: User is authenticated but not connected." }
                : { open: { uidValidity: 14, uidNext: 100 } },
              [],
            );
          },
        },
      });
      const { store, watcher } = await t.built; stores.push(store);
      const now = 1_700_000_000_000;

      const r1 = await watcher.tick({ now });
      h.eq("坏账号失败被计数", r1.failures, 1);
      h.eq("好账号照抓(没被拖累)", r1.results.some((x) => x.account === "good@x.com" && x.baseline === true), true);
      h.eq("坏账号健康标记为 auth-error", store.getSyncState("bad@x.com", "INBOX").health, "auth-error");
      h.has("日志提示重新授权", t.logs.map((x) => x[1]).join("\n"), "mailbox_auth action=device");
      h.eq("坏账号被停泊(下一轮不再尝试)", watcher._acctState("bad@x.com").nextAt > now, true);

      const r2 = await watcher.tick({ now: now + 60_000 });
      h.eq("第二轮:坏账号被跳过", r2.results.some((x) => x.skipped && x.account === "bad@x.com"), true);
      h.eq("跳过的原因带类别", r2.results.find((x) => x.skipped)?.reason, "auth");
      h.eq("跳过不算失败", r2.failures, 0);
      h.eq("好账号第二轮仍然执行", r2.results.some((x) => x.account === "good@x.com" && !x.skipped), true);
      h.eq("停泊期间不再为坏账号开连接", connects.get("bad@x.com"), 1);
      h.eq("好账号两轮各连一次", connects.get("good@x.com"), 2);

      // 授权恢复后:停泊窗口过去 → 重新尝试并恢复健康
      watcher.imapFactory = (acc) => {
        countConnect(acc.email);
        return new FakeImap({ open: { uidValidity: 14, uidNext: 100 } }, []);
      };
      const st = watcher._acctState("bad@x.com");
      const r3 = await watcher.tick({ now: st.nextAt + 1 });
      h.eq("窗口过去后重新尝试成功", r3.failures, 0);
      h.eq("坏账号恢复 ok", store.getSyncState("bad@x.com", "INBOX").health, "ok");
      h.eq("停泊状态被清空", watcher._acctState("bad@x.com").nextAt, 0);
    }

    // force=true 可以无视停泊(用户手动点「立即检查」用)
    {
      const BADACC = { email: "bad@x.com", defaultFolder: "INBOX", folders: ["INBOX"] };
      const t2 = mkWatcher({
        dir: path.join(dir, "t21b"),
        extra: {
          accounts: [BADACC],
          imapFactory: () => new FakeImap({ openError: "A0002 NO: User is authenticated but not connected." }, []),
        },
      });
      const b2 = await t2.built; stores.push(b2.store);
      const now = 1_700_000_000_000;
      await b2.watcher.tick({ now });
      const forced = await b2.watcher.tick({ now: now + 1000, force: true });
      h.eq("force 无视停泊继续尝试", forced.failures, 1);
      h.eq("force 轮不再出现 skipped", forced.results.some((x) => x.skipped), false);
    }

    // ---------------------------------------------- T22:B5 同账号多文件夹复用一条连接
    {
      const t = mkWatcher({
        dir: path.join(dir, "t22"),
        script: {
          byFolder: {
            INBOX: { open: { uidValidity: 14, uidNext: 100, messages: 3 }, uids: [91] },
            "存档": { open: { uidValidity: 15, uidNext: 200, messages: 2 }, uids: [101] },
          },
        },
        extra: { accounts: [{ ...ACC, folders: ["INBOX", "存档"] }] },
      });
      const b = await t.built; stores.push(b.store);
      const r = await b.watcher.tick({ now: 1_700_000_000_000 });
      h.eq("两个文件夹都跑到了", r.total, 2);
      h.eq("两个文件夹只连一次(复用连接)", t.calls.filter((c) => c[0] === "connect").length, 1);
      h.eq("每个文件夹各 open 一次", t.calls.filter((c) => c[0] === "open").length, 2);
      h.eq("轮次结束把复用的连接关掉(只关一次)", t.calls.filter((c) => c[0] === "close").length, 1);
      h.eq("两个文件夹都建了水位(首轮是基线,不抓信)", b.store.listSyncState().length, 2);
    }

    // 连接建不起来时退回逐文件夹连接:失败仍旧按文件夹记账,不会整轮静默失败
    {
      const t = mkWatcher({
        dir: path.join(dir, "t22b"),
        script: { connectError: "ETIMEDOUT 连不上" },
        extra: { accounts: [{ ...ACC, folders: ["INBOX", "存档"] }] },
      });
      const b = await t.built; stores.push(b.store);
      const r = await b.watcher.tick({ now: 1_700_000_000_000 });
      h.eq("建连接失败 1 次 + 退回后每文件夹各试一次 = 3 次", t.calls.filter((c) => c[0] === "connect").length, 3);
      h.eq("两处失败都记下来了", r.failures, 2);
      h.check("日志里说清了「退回逐文件夹连接」", t.logs.some(([, m]) => m.includes("退回逐文件夹连接")), JSON.stringify(t.logs.slice(0, 3)));
    }

    // 认证失败后不要在坏连接上继续撞其它文件夹
    {
      const t = mkWatcher({
        dir: path.join(dir, "t22c"),
        script: {
          byFolder: {
            INBOX: { openError: "A0002 NO: User is authenticated but not connected." },
            "存档": { open: { uidValidity: 15, uidNext: 200 }, uids: [] },
          },
        },
        extra: { accounts: [{ ...ACC, folders: ["INBOX", "存档"] }] },
      });
      const b = await t.built; stores.push(b.store);
      const r = await b.watcher.tick({ now: 1_700_000_000_000 });
      h.eq("认证失败后本轮直接收尾", r.total, 1);
      h.eq("没有再去开第二个文件夹", t.calls.filter((c) => c[0] === "open").length, 1);
      h.eq("失败类型是 auth", r.results.find((x) => x.error)?.errorKind, "auth");
    }

    // ------------------------------------------- T23:B6 第二实例不重复抓同一批信
    {
      const t = mkWatcher({ dir: path.join(dir, "t23"), script: { open: { uidValidity: 14, uidNext: 100, messages: 1 }, uids: [] } });
      const b = await t.built; stores.push(b.store);
      const lockPath = b.watcher.lockPath;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      const now = 1_700_000_000_000;
      // 另一个**活着的**进程持锁(借父进程 pid,isPidAlive 必为真)
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid || 1, startedAt: now - 60_000, updatedAt: now }));
      const r1 = await b.watcher.tick({ now });
      h.eq("另一实例持锁时本轮被拒", r1.refused, "lock-held-by-other");
      h.eq("被拒时一条命令都不发", t.calls.length, 0);
      h.check("日志说清了原因", t.logs.some(([, m]) => m.includes("另一个实例")), JSON.stringify(t.logs));

      // 第二轮小修:同一持有者不许每轮都刷一条 warn(tick 60 秒一轮,一天 1440 条)
      const refusedLogs = () => t.logs.filter(([lv, m]) => lv === "warn" && m.includes("另一个实例")).length;
      h.eq("被拒时只提示一条", refusedLogs(), 1);
      // 持有者每轮都会心跳(updatedAt 跟着走),所以锁不会被当成"陈旧锁"
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid || 1, startedAt: now - 60_000, updatedAt: now + 60_000 }));
      await b.watcher.tick({ now: now + 60_000 });
      h.eq("60 秒后同一持有者仍占着 → 不重复提示", refusedLogs(), 1);
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid || 1, startedAt: now - 60_000, updatedAt: now + 11 * 60_000 }));
      await b.watcher.tick({ now: now + 11 * 60_000 });
      h.eq("超过 10 分钟才再提示一条", refusedLogs(), 2);
      h.check("再次提示时说的是「仍在跳过」并带已占用时长", t.logs.some(([, m]) => m.includes("仍在跳过") && m.includes("分钟")), JSON.stringify(t.logs.slice(-3)));
      h.eq("被拒期间始终没连服务器", t.calls.length, 0);
      // 锁的持有者已经死了 → 陈旧锁,本实例照常跑
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999, startedAt: now, updatedAt: now }));
      const r2 = await b.watcher.tick({ now });
      h.eq("持有者已死时照常抓", r2.total, 1);
      h.eq("并且真的连了服务器", t.calls.filter((c) => c[0] === "connect").length, 1);

      const t2 = mkWatcher({ dir: path.join(dir, "t23b") });
      const b2 = await t2.built; stores.push(b2.store);
      fs.mkdirSync(path.dirname(b2.watcher.lockPath), { recursive: true });
      fs.writeFileSync(b2.watcher.lockPath, JSON.stringify({ pid: process.ppid || 1, startedAt: now, updatedAt: now }));
      const handle = b2.watcher.start({ timeout: () => () => {} }, { now });
      h.eq("start 拿不到锁 → locked:false", handle.locked, false);
      h.check("拿不到锁记 error(不再只 warn)", t2.logs.some(([lv, m]) => lv === "error" && m.includes("watcher 未启动")), JSON.stringify(t2.logs));
      h.check("错误信息带处置办法(关掉那个窗口 / 删锁文件)", t2.logs.some(([, m]) => m.includes("关掉那个 DSH 窗口")), JSON.stringify(t2.logs));
    }
  } finally {
    for (const s of stores) { try { s.close(); } catch { /* 关过 */ } }
    cleanup(dir);
  }
}
