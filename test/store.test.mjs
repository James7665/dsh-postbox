// 存储层回归(M1):迁移幂等 / 消息 / 标签 / facts 修订链 / 同步状态 / 保留策略 / 三档模式
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { openStore, modeFlags } = await import("../lib/store.js");

export const title = "存储层(archive.db)";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function tempDir() {
  try {
    return fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-store-"));
  } catch {
    // 沙箱不允许写系统临时目录时,退到工作区内的临时目录
    const p = path.join(HERE, ".tmp-store");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, "s-"));
  }
}

const cleanup = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ } };

export async function run(h) {
  // ================================================================ full 模式
  const dir = tempDir();
  const s = await openStore({ dir, ...modeFlags("full") });
  try {
    h.eq("schema 版本 = 8(v3:llm_audit/llm_summary;v4:notices.items 逐封留痕;v5:文件夹大小写身份合并;v6:messages.gone 服务器已处理标记;v7:messages.otp/otp_ttl 入库时抽好的验证码;v8:notice_ledger 通知幂等账本)", s.schemaVersion, 8);
    h.check("archive.db 已创建", fs.existsSync(path.join(dir, "archive.db")));
    h.eq("full → metadata/raw 开关", s.flags, { metadata: true, raw: true });

    // ---- 消息:写入 / 读取 / 更新 / 计数 ----
    const ref = { account: "a@x.com", folder: "存档", uid: 42 };
    const r1 = s.upsertMessage({ ...ref, messageId: "<m1@x>", subject: "年结提醒", from: "会计 <cpa@x.com>",
      dateTs: 1000, size: 2048, hasAttachment: true, seen: false, flags: ["\\Flagged"] });
    h.eq("首次写入 inserted", r1, { inserted: true, updated: false });
    const got = s.getMessage(ref);
    h.eq("读回的 uid", got.uid, 42);
    h.eq("读回的主题(含中文文件夹名)", got.subject, "年结提醒");
    h.eq("has_attachment 落库", got.has_attachment, 1);
    h.eq("seen 落库", got.seen, 0);

    const r2 = s.upsertMessage({ ...ref, subject: "年结提醒(更新)", seen: true });
    h.eq("同 ref 再写 = 更新", r2, { inserted: false, updated: true });
    h.eq("更新后 seen = 1", s.getMessage(ref).seen, 1);
    h.eq("更新后主题变了", s.getMessage(ref).subject, "年结提醒(更新)");
    h.eq("同 ref 不产生第二行", s.countFolder("a@x.com", "存档").total, 1);

    // ---- message_id 跨文件夹去重 ----
    const dup = s.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 7, messageId: "<m1@x>", subject: "同一封" });
    h.eq("同 message_id 判为重复", dup.duplicate, true);
    h.eq("重复时指向已有位置", { ...dup.duplicateRef }, { account: "a@x.com", folder: "存档", uid: 42 });

    // ---- 列表 / 未读过滤 / 排序 ----
    s.upsertMessage({ account: "a@x.com", folder: "存档", uid: 43, messageId: "<m2@x>", subject: "旧信", dateTs: 500, seen: false });
    s.upsertMessage({ account: "a@x.com", folder: "存档", uid: 44, messageId: "<m3@x>", subject: "新信", dateTs: 3000, seen: true });
    const list = s.listMessages({ account: "a@x.com", folder: "存档" });
    h.eq("按时间倒序", list.map((m) => m.uid), [44, 42, 43]);
    h.eq("未读过滤", s.listMessages({ account: "a@x.com", folder: "存档", unreadOnly: true }).map((m) => m.uid), [43]);
    h.eq("countFolder", s.countFolder("a@x.com", "存档"), { total: 3, unread: 1 });
    // INBOX 里也放一封,让 stats 的两行都非空(此前那次 INBOX 写入被判为重复、未落行)
    s.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 7, messageId: "<inbox1@x>", subject: "收件箱里的一封", dateTs: 2000, seen: false });
    h.eq("stats 聚合", s.stats().map((x) => [x.account, x.folder, x.total, x.unread]),
      [["a@x.com", "INBOX", 1, 1], ["a@x.com", "存档", 3, 1]]);

    // ---- 标签 ----
    h.eq("打标签(替换式)", s.setTags(ref, ["FIN", "财务", "FIN"]), ["FIN", "财务"]);
    h.eq("再打替换掉旧的", s.setTags(ref, ["已处理"]), ["已处理"]);
    h.eq("标签清单带计数", s.listTags().map((t) => [t.name, t.count]), [["FIN", 0], ["已处理", 1], ["财务", 0]]);
    h.eq("按标签查邮件", s.messagesByTag("已处理").map((m) => m.uid), [42]);

    // ---- facts:版本 / 历史 / 核验 / 删除 ----
    const f1 = s.putFact({ key: "FYE", value: "2026-03-31", evidence: { uid: 42 }, source: "manual" });
    h.eq("首个事实 v1", f1, { version: 1, changed: true });
    const f2 = s.putFact({ key: "FYE", value: "2026-03-31", evidence: { uid: 42 }, source: "manual" });
    h.eq("同值重复写不产生新版本", f2, { version: 1, changed: false });
    const f3 = s.putFact({ key: "FYE", value: "2026-04-01", evidence: { uid: 43 }, source: "manual" });
    h.eq("改值 → v2", f3, { version: 2, changed: true });
    h.eq("当前值", s.getFact("FYE").value, "2026-04-01");
    h.eq("历史链(倒序)", s.factHistory("FYE").map((x) => [x.version, x.value]),
      [[2, "2026-04-01"], [1, "2026-03-31"]]);
    s.markFactVerified("FYE", 12345);
    h.eq("核验时间戳已写", s.getFact("FYE").verified_at, 12345);
    h.eq("改值会清空核验时间", (s.putFact({ key: "FYE", value: "2026-04-02" }), s.getFact("FYE").verified_at), null);
    s.removeFact("FYE");
    h.eq("删除后无当前值", s.getFact("FYE"), null);
    h.eq("删除后历史也清空", s.factHistory("FYE").length, 0);

    // ---- 同步状态 ----
    h.eq("初始同步状态为空", s.getSyncState("a@x.com", "存档"), null);
    s.setSyncState("a@x.com", "存档", { uidvalidity: 14, lastUid: 100, health: "ok", lastOkAt: 999 });
    s.setSyncState("a@x.com", "存档", { lastUid: 105 }); // 局部更新
    const st = s.getSyncState("a@x.com", "存档");
    h.eq("局部更新保留其它字段", [st.uidvalidity, st.last_uid, st.health, st.last_ok_at], [14, 105, "ok", 999]);

    // ---- 原始信 + 保留策略 ----
    // 把 ref 调成「最近的信」,这样按天数修剪时只有旧信会被剪
    s.upsertMessage({ ...ref, dateTs: Date.now() });
    const rawNew = s.writeRaw(ref, Buffer.from("new mail body"));
    h.eq("raw 已落盘字节数", rawNew.bytes, 13);
    h.eq("raw 读回", s.readRaw(ref).toString(), "new mail body");
    const oldRef = { account: "a@x.com", folder: "存档", uid: 43 };
    s.upsertMessage({ ...oldRef, messageId: "<m2@x>", subject: "旧信", dateTs: 500 });
    s.writeRaw(oldRef, Buffer.from("old mail body"));
    const pruned = s.pruneRaw({ retentionDays: 1, now: Date.now() });
    h.eq("按天数修剪 1 个原文", pruned.removed, 1);
    h.eq("修剪后元数据仍在", s.getMessage(oldRef).subject, "旧信");
    h.eq("修剪后 eml_path 清空", s.getMessage(oldRef).eml_path, null);
    h.eq("修剪后原文读不到", s.readRaw(oldRef), null);
    h.check("另一个原文未被误删", s.readRaw(ref)?.toString() === "new mail body");

    // 按容量修剪:制造一封更旧的,上限设很小
    const oldest = { account: "a@x.com", folder: "存档", uid: 41 };
    s.upsertMessage({ ...oldest, messageId: "<m0@x>", subject: "最旧", dateTs: 100 });
    s.writeRaw(oldest, Buffer.alloc(100, 1));
    const bySize = s.pruneRaw({ maxBytes: 5, now: Date.now() });
    h.check("按容量修剪至少删了最旧的一封", bySize.removed >= 1, JSON.stringify(bySize));
    h.eq("容量修剪后最旧那封的原文已清", s.getMessage(oldest).eml_path, null);

    // ---- B7:元数据维护(清已删除邮件的行 + 词条 + 标签,清陈年通知,VACUUM)----
    const goneRef = { account: "a@x.com", folder: "存档", uid: 44 };
    s.upsertMessage({ ...goneRef, messageId: "<gone@x>", subject: "服务器上已没有", dateTs: Date.now() });
    s.indexMessage(goneRef, [
      { token: "服务器", field: "subject", weight: 5 },
      { token: "gone", field: "body", weight: 1 },
    ]);
    s.setTags(goneRef, ["归档"]);
    s.markGoneUids("a@x.com", "存档", [44]);
    h.eq("gone 标记生效", s.getMessage(goneRef).gone, 1);
    h.check("维护前倒排里还有它", s.tokenRows(["服务器"]).some((r) => r.uid === 44));
    h.eq("维护窗口 0 = 不维护", s.purgeGone({ olderThanDays: 0 }).purged, 0);
    h.eq("窗口内的不掉(刚删的不动)", s.purgeGone({ olderThanDays: 1, now: Date.now() }).purged, 0);
    const purged = s.purgeGone({ olderThanDays: 1, now: Date.now() + 3 * 86400_000 });
    h.eq("超过窗口的已删除邮件被清掉", purged.purged, 1);
    h.check("连带清掉倒排词条", purged.indexEntries >= 2, JSON.stringify(purged));
    h.eq("连带清掉标签关联", purged.tagRows, 1);
    h.eq("消息行没了", s.getMessage(goneRef), null);
    h.check("倒排里也查不到了", !s.tokenRows(["服务器"]).some((r) => r.uid === 44));
    h.eq("已读邮件不会被维护误删", s.purgeGone({ olderThanDays: 1, now: Date.now() + 3 * 86400_000 }).purged, 0);

    // 陈年通知:用独立库,免得把上面用例刚建的留痕一起清掉
    const sn = await openStore({ dir: path.join(dir, "b7-notices"), ...modeFlags("full") });
    sn.addNotice({ kind: "immediate", account: "n@x.com", folder: "INBOX", title: "老通知", body: "x" });
    h.eq("维护窗口 0 时通知不清", sn.pruneNotices({ olderThanDays: 0 }), 0);
    h.eq("窗口内的通知留着", sn.pruneNotices({ olderThanDays: 1, now: Date.now() }), 0);
    h.eq("超过窗口的通知被清掉", sn.pruneNotices({ olderThanDays: 1, now: Date.now() + 3 * 86400_000 }), 1);
    h.check("VACUUM 能跑(不能在事务里跑)", sn.vacuum().ok === true, JSON.stringify(sn.vacuum()));
    try { sn.close(); } catch { /* 关不掉不影响 */ }

    // ---- 元数据 / 日报缓冲 / 通知留痕(M3,迁移 v2) ----
    h.eq("meta 未设置时为空", s.getMeta("nope"), null);
    s.setMeta("last_digest_day", "2026-10-15");
    h.eq("meta 写入读回", s.getMeta("last_digest_day"), "2026-10-15");
    s.setMeta("last_digest_day", "2026-10-16");
    h.eq("meta 覆盖更新", s.getMeta("last_digest_day"), "2026-10-16");

    h.eq("日报缓冲初始为空", s.digestQueueSize(), 0);
    s.queueDigest([{ account: "a@x.com", folder: "存档", uid: 42, score: 10 }]);
    s.queueDigest([{ account: "a@x.com", folder: "存档", uid: 42, score: 15 }, { account: "a@x.com", folder: "存档", uid: 43, score: 5 }]);
    h.eq("重复入队幂等(按邮件去重)", s.digestQueueSize(), 2);
    h.eq("缓冲项能带出邮件元数据", s.listDigestQueue().find((x) => x.uid === 42)?.subject, "年结提醒(更新)");
    h.eq("清空返回条数", s.clearDigestQueue(), 2);
    h.eq("清空后为 0", s.digestQueueSize(), 0);

    const nid = s.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "新邮件 2 封", body: "📬 内容" });
    h.check("通知留痕返回自增 id", Number.isFinite(nid) && nid > 0, String(nid));
    h.eq("未读通知可查", s.listNotices({ unseenOnly: true }).length, 1);
    h.eq("通知正文落库", s.listNotices()[0].body, "📬 内容");
    h.eq("标记已送达", s.markNotices({ ids: [nid], deliveredAt: 123 }), 1);
    h.eq("送达时间已写", s.listNotices()[0].delivered_at, 123);
    s.markNotices({ seenAt: 456 });
    h.eq("标记已看后不再算未读", s.listNotices({ unseenOnly: true }).length, 0);

    // 防御性归一化:传对象也能落库(2026-10-16 真机:账号对象曾让 notices 写入整体失败)
    const nid2 = s.addNotice({ kind: "digest-queued", account: { email: "b@x.com", alias: "b" }, folder: null, title: "t", body: "b" });
    h.check("对象 account 不再抛错(仍返回 id)", Number.isFinite(nid2) && nid2 > 0, String(nid2));
    h.eq("对象 account 取 email 落库", s.listNotices()[0].account, "b@x.com");
    h.eq("null folder 落库为 null", s.listNotices()[0].folder, null);
    const nid3 = s.addNotice({ account: { alias: "只有别名" } });
    h.eq("对象无 email 时退回 alias", s.listNotices()[0].account, "只有别名");
    h.check("连空对象也能落库", Number.isFinite(nid3) && nid3 > 0, String(nid3));

    // ---- v4:notices.items 逐封留痕(2026-10-30,浮动栏按封展开的数据源) ----
    const items = [{ uid: 101, subject: "Fw: 报价单", from: "Demo <demo@d.com>" }, { uid: 102, subject: "周报", from: "hr@x.com" }];
    const nid4 = s.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "新邮件 2 封", body: "📬", items });
    const withItems = s.listNotices().find((n) => n.id === nid4);
    h.eq("items 落库读回(JSON 解析)", JSON.stringify(withItems?.items), JSON.stringify(items));
    h.eq("不带 items 的留痕读回 items=[](旧行兼容)", s.listNotices().find((n) => n.id === nid)?.items, []);
    const nid5 = s.addNotice({ kind: "info", title: "坏 items 不致命", body: "b", items: "不是数组" });
    h.check("items 传非数组 → 存 null,不抛错", Number.isFinite(nid5) && nid5 > 0, String(nid5));

    // ---- v8:notice_ledger 通知幂等账本(B3,2026-11-29) ----
    h.eq("账本初始为空", s.countNotified(), 0);
    h.eq("没记过账的 uid 查出来为空", s.notifiedUids("a@x.com", "INBOX", [9001, 9002]), []);
    h.eq("记账返回写入条数", s.markNotified("a@x.com", "INBOX", [9001, 9002], { noticeId: nid4 }), 2);
    h.eq("查已推:只命中记过的那一个", s.notifiedUids("a@x.com", "INBOX", [9002, 9003]), [9002]);
    h.eq("重复记账不新增行(UPSERT)", s.markNotified("a@x.com", "INBOX", [9001]), 1);
    h.eq("重复记账后账本仍是 2 行", s.countNotified(), 2);
    h.eq("不同文件夹不串账", s.notifiedUids("a@x.com", "存档", [9001]), []);
    h.eq("不同账户不串账", s.notifiedUids("b@x.com", "INBOX", [9001]), []);
    h.eq("空 uid 列表不查库也不抛", s.markNotified("a@x.com", "INBOX", []), 0);
    h.eq("非数字 uid 被过滤掉", s.notifiedUids("a@x.com", "INBOX", ["x", 9001]), [9001]);
    // 保留策略:账本跟着一起清(否则只增不减)
    h.eq("保留策略关闭时不清账本", s.pruneNoticeLedger({ retentionDays: 0 }), 0);
    h.eq("保留策略 1 天:刚记的还在", s.pruneNoticeLedger({ retentionDays: 1 }), 0);
    h.eq("保留策略之后账本仍可查", s.notifiedUids("a@x.com", "INBOX", [9001]), [9001]);
    s.markNotified("a@x.com", "INBOX", [9004], { at: Date.now() - 3 * 86400_000 });
    h.eq("超过保留期的账本行被清掉", s.pruneNoticeLedger({ retentionDays: 1 }), 1);
    h.eq("清完后 9004 不再是「已推」", s.notifiedUids("a@x.com", "INBOX", [9004]), []);
  } finally {
    s.close();
  }

  // ============================================================= online 模式
  const dirOnline = tempDir();
  const so = await openStore({ dir: dirOnline, ...modeFlags("online") });
  try {
    h.eq("online → 两个开关都关", so.flags, { metadata: false, raw: false });
    h.eq("online 不写消息行", so.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 1 }).skipped, true);
    h.eq("online 不落原文", so.writeRaw({ account: "a@x.com", folder: "INBOX", uid: 1 }, Buffer.from("x")).skipped, true);
    let tagErr = null;
    try { so.setTags({ account: "a@x.com", folder: "INBOX", uid: 1 }, ["x"]); } catch (e) { tagErr = e; }
    h.check("online 打标签明确报错", !!tagErr && /不支持/.test(tagErr.message), tagErr?.message);
    so.putFact({ key: "k", value: "v" });
    h.eq("online 仍可存 facts", so.getFact("k").value, "v");
    so.setSyncState("a@x.com", "INBOX", { lastUid: 9, health: "ok" });
    h.eq("online 仍可存同步状态", so.getSyncState("a@x.com", "INBOX").last_uid, 9);
  } finally {
    so.close();
  }

  // =========================================================== metadata 模式
  const dirMeta = tempDir();
  const sm = await openStore({ dir: dirMeta, ...modeFlags("metadata") });
  try {
    h.eq("metadata → 只存元数据", sm.flags, { metadata: true, raw: false });
    h.eq("metadata 写消息行", sm.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 1, subject: "s" }).inserted, true);
    h.eq("metadata 不落原文", sm.writeRaw({ account: "a@x.com", folder: "INBOX", uid: 1 }, Buffer.from("x")).skipped, true);
  } finally {
    sm.close();
  }

  // ================================================== v5:文件夹大小写身份合并 + 回填水位(2026-10-31)
  // 背景:配置里 INBOX/Inbox 先后都出现过 → sync_state 分裂成两行、已通知邮件重复通知。
  // v5 迁移 + getSyncState/setSyncState 的大小写回退把身份收拢成一行。
  const dirMerge = tempDir();
  const sg = await openStore({ dir: dirMerge, ...modeFlags("full") });
  try {
    // 造分裂(与真机升级前 sync_state 一模一样的形态)。⚠️ 不能走 setSyncState:
    // 2026-10-31 之后它会把写入落到已有书写形式上(防分裂),公开 API 造不出两行;
    // 分裂数据只可能来自**旧版本写入的历史库**,所以用 _exec 测试钩子直插。
    sg._exec(`INSERT INTO sync_state(account,folder,uidvalidity,last_uid,health)
      VALUES('m@x.com','INBOX',14,4556,'ok'),('m@x.com','Inbox',14,4561,'ok')`);
    sg.upsertMessage({ account: "m@x.com", folder: "INBOX", uid: 1, messageId: "<g1@x>", subject: "旧书写形式" });
    sg.upsertMessage({ account: "m@x.com", folder: "Inbox", uid: 2, messageId: "<g2@x>", subject: "新书写形式" });
    sg.setTags({ account: "m@x.com", folder: "Inbox", uid: 2 }, ["vip"]);

    sg.normalizeFolderVariants();
    sg.normalizeFolderVariants(); // 幂等:再跑一遍不炸不变
    const rows = sg.listSyncState().filter((r) => r.account === "m@x.com");
    h.eq("合并后该账户只剩一个文件夹身份", rows.length, 1);
    h.check("幸存行=水位最高的书写形式(Inbox/4561)", rows[0]?.folder === "Inbox" && rows[0]?.last_uid === 4561,
      JSON.stringify(rows[0]));
    h.eq("旧书写形式的邮件挪进幸存身份", sg.countFolder("m@x.com", "Inbox").total, 2);
    h.eq("标签跟着挪(不丢)", JSON.stringify(sg.tagsOf({ account: "m@x.com", folder: "Inbox", uid: 2 })),
      JSON.stringify(["vip"]));

    // 大小写不敏感读取 + 写入落到已有书写形式(防再次分裂)
    h.check("getSyncState 大小写不敏感回退", sg.getSyncState("m@x.com", "inbox")?.folder === "Inbox",
      JSON.stringify(sg.getSyncState("m@x.com", "inbox")));
    sg.setSyncState("m@x.com", "inbox", { lastUid: 4562 });
    h.eq("setSyncState 落到已有书写形式(不分裂)", sg.listSyncState().filter((r) => r.account === "m@x.com").length, 1);
    h.eq("且写进了幸存行", sg.getSyncState("m@x.com", "Inbox").last_uid, 4562);

    // 回填:重置水位 + 截止标记
    const rb = sg.resetSyncState({ account: "m@x.com" });
    h.eq("reset 明细 1 行", rb.reset.length, 1);
    h.eq("mark=重置时刻的水位", rb.reset[0]?.mark, 4562);
    h.eq("水位已归零(下一轮从 0 起抓历史)", sg.getSyncState("m@x.com", "Inbox").last_uid, 0);
    h.eq("uidvalidity 保留(否则下轮会被当首跑推顶)", sg.getSyncState("m@x.com", "Inbox").uidvalidity, 14);
    h.eq("backfillMark 读出 mark", sg.backfillMark("m@x.com", "Inbox"), 4562);
    h.eq("backfillMark 大小写不敏感", sg.backfillMark("m@x.com", "inbox"), 4562);
    h.eq("没在回填期的账户 → null", sg.backfillMark("other@x.com", "INBOX"), null);
    sg.clearBackfillMark("m@x.com", "inbox");
    h.eq("clearBackfillMark 后 → null(回填完成语义)", sg.backfillMark("m@x.com", "Inbox"), null);

    // 定向重置:folder 过滤(大小写不敏感),别的文件夹不动
    sg.setSyncState("n@x.com", "INBOX", { lastUid: 7, uidvalidity: 1, health: "ok" });
    sg.setSyncState("n@x.com", "Sent", { lastUid: 9, uidvalidity: 1, health: "ok" });
    const rb2 = sg.resetSyncState({ account: "n@x.com", folder: "sent" });
    h.eq("按 folder 过滤只重置 Sent", JSON.stringify(rb2.reset.map((r) => r.folder)), JSON.stringify(["Sent"]));
    h.eq("Sent 水位=0", sg.getSyncState("n@x.com", "Sent").last_uid, 0);
    h.eq("INBOX 水位不动", sg.getSyncState("n@x.com", "INBOX").last_uid, 7);
    let boom = null;
    try { sg.resetSyncState({}); } catch (e) { boom = e; }
    h.check("缺 account 明确报错", !!boom && /account/.test(boom.message), boom?.message);
  } finally {
    sg.close();
  }

  // ================================================== v6:服务器→本地 状态回同步(2026-10-31)
  // 用户在手机/网页版读过或移走邮件后,dock 的本地镜像要与服务器一致:
  // seen 翻转、通知留痕自动确认(与手点「已看」同语义)、服务器已无的邮件 gone
  // (明细/计数/统计过滤,数据保留在库,可审计)。
  const dirSync2 = tempDir();
  const st2 = await openStore({ dir: dirSync2, ...modeFlags("full") });
  try {
    for (const [uid, seen] of [[1, 0], [2, 1], [3, 0]]) {
      st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid, messageId: `<v6-${uid}@x>`, subject: `s${uid}`, seen });
    }
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n1", body: "",
      items: [{ uid: 1, subject: "s1", from: "f@x" }] });
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n2", body: "",
      items: [{ uid: 3, subject: "s3", from: "f@x" }] });

    h.eq("listLocalUids 新→旧", JSON.stringify(st2.listLocalUids("a@x.com", "INBOX").map((r) => r.uid)),
      JSON.stringify([3, 2, 1]));
    h.eq("listLocalUids seen 布尔化", JSON.stringify(st2.listLocalUids("a@x.com", "INBOX").map((r) => r.seen)),
      JSON.stringify([false, true, false]));

    // syncSeenFlags:只翻真变化的;不存在的 uid 忽略;幂等
    // (uid2 已是已读,传 seen:true 应视为无变化;uid9 本地不存在,忽略)
    const r1 = st2.syncSeenFlags("a@x.com", "INBOX", [
      { uid: 1, seen: true }, { uid: 2, seen: true }, { uid: 9, seen: true }, { uid: 3, seen: false },
    ]);
    h.eq("syncSeenFlags 只翻变化行(uid1 未读→已读)", r1.changed, 1);
    h.eq("becameSeen 只含翻成已读的", JSON.stringify(r1.becameSeen), JSON.stringify([1]));
    h.eq("幂等:再同步无变化", st2.syncSeenFlags("a@x.com", "INBOX", [{ uid: 1, seen: true }]).changed, 0);

    // 自动确认:uid1 已读 → 只 ack 含 uid1 的那条留痕
    h.eq("只确认匹配 uid 的留痕(1 条)", st2.autoAckNoticesForUids("a@x.com", "INBOX", r1.becameSeen).acked, 1);
    h.eq("另一条(uid3)仍未看", st2.listNotices({ unseenOnly: true, limit: 10 }).length, 1);
    h.eq("再确认幂等", st2.autoAckNoticesForUids("a@x.com", "INBOX", [1]).acked, 0);
    h.eq("空 uid 集合不动库", st2.autoAckNoticesForUids("a@x.com", "INBOX", []).acked, 0);

    // gone:服务器已无 → 明细/计数/统计过滤,数据保留
    h.eq("markGoneUids 标记 1 行", st2.markGoneUids("a@x.com", "INBOX", [2]), 1);
    h.eq("幂等:重复标记 0", st2.markGoneUids("a@x.com", "INBOX", [2]), 0);
    h.eq("计数不再含 gone 行", st2.countFolder("a@x.com", "INBOX").total, 2);
    h.eq("未读计数同步排除", st2.countFolder("a@x.com", "INBOX").unread, 1);
    h.eq("明细不再显示 gone 行", st2.listMessages({ account: "a@x.com", folder: "INBOX" }).length, 2);
    h.eq("stats 过滤 gone 行", JSON.stringify(st2.stats().map((r) => r.total)), JSON.stringify([2]));
    h.check("数据保留(gone=1 可查)", st2.getMessage({ account: "a@x.com", folder: "INBOX", uid: 2 })?.gone === 1,
      JSON.stringify(st2.getMessage({ account: "a@x.com", folder: "INBOX", uid: 2 })));
    h.eq("listLocalUids 不回 gone 行(不再向服务器重复要)",
      JSON.stringify(st2.listLocalUids("a@x.com", "INBOX").map((r) => r.uid)), JSON.stringify([3, 1]));
    h.eq("markGoneUids 空数组 → 0", st2.markGoneUids("a@x.com", "INBOX", []), 0);

    // 2026-11-26 真机缺陷:通知是在 reconcile **之后**同一轮创建的 ⇒ 那一轮拍不到「未读→已读」翻转,
    // 老逻辑只按 becameSeen 确认,于是这条留痕永远停在「未看」。补按本地当前状态的兜底确认。
    st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 4, messageId: "<v6-4@x>", subject: "s4", seen: 1 });
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n4(born-seen)", body: "",
      items: [{ uid: 4, subject: "s4", from: "f@x" }] });
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n-nop", body: "" });
    h.eq("按本地已读状态确认:进了 1 条(uid4,生来就是已读)", st2.ackNoticesForSeen("a@x.com", "INBOX").acked, 1);
    h.eq("幂等:再跑不重复确认", st2.ackNoticesForSeen("a@x.com", "INBOX").acked, 0);
    h.eq("未读的那条(uid3)不会被误确认", st2.listNotices({ unseenOnly: true, limit: 10 }).length >= 1, true);
    // gone 的邮件也算「服务器已处理」→ 可确认
    st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 5, messageId: "<v6-5@x>", subject: "s5", seen: 0 });
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n5", body: "",
      items: [{ uid: 5, subject: "s5", from: "f@x" }] });
    st2.markGoneUids("a@x.com", "INBOX", [5]);
    h.eq("已移走(未见但 gone)的通知也确认", st2.ackNoticesForSeen("a@x.com", "INBOX").acked, 1);
    h.eq("无 items 的留痕不猜、不确认", st2.ackNoticesForSeen("a@x.com", "INBOX").acked, 0);

    // 本地行已被保留策略清掉的水位之内 uid → 确认(否则徽标永远清不掉);
    // 水位**没越过**的 uid 说明信还没抓进来 → 仍然不猜。
    st2.setSyncState("a@x.com", "INBOX", { uidvalidity: 14, lastUid: 600, health: "ok" });
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n-pruned", body: "",
      items: [{ uid: 463, subject: "早就被清了", from: "f@x" }] });
    st2.addNotice({ kind: "immediate", account: "a@x.com", folder: "INBOX", title: "n-ahead", body: "",
      items: [{ uid: 700, subject: "还没抓进来", from: "f@x" }] });
    h.eq("水位已越过的已清信 → 确认 1 条", st2.ackNoticesForSeen("a@x.com", "INBOX").acked, 1);
    h.check("水位没越过的仍然留着", st2.listNotices({ unseenOnly: true, limit: 20 }).some((n) => n.title === "n-ahead"),
      JSON.stringify(st2.listNotices({ unseenOnly: true, limit: 20 }).map((n) => n.title)));

    // 验证码列(v7):入库时抽好,通知/日报/读信直接读
    st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 6, messageId: "<v7-6@x>", subject: "2FA",
      snippet: "code: 184408", otp: "184408", otpTtl: 10 });
    const m6 = st2.getMessage({ account: "a@x.com", folder: "INBOX", uid: 6 });
    h.eq("otp 落库", m6.otp, "184408");
    h.eq("otp_ttl 落库(分钟)", m6.otp_ttl, 10);
    st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 6, subject: "2FA(改过标题)" });
    h.eq("只改标题不擦掉 otp", st2.getMessage({ account: "a@x.com", folder: "INBOX", uid: 6 }).otp, "184408");
    st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 6, otp: null, otpTtl: null });
    const m6b = st2.getMessage({ account: "a@x.com", folder: "INBOX", uid: 6 });
    h.eq("显式传 null 才清空 otp", m6b.otp, null);
    h.eq("显式传 null 才清空 otp_ttl", m6b.otp_ttl, null);
    st2.upsertMessage({ account: "a@x.com", folder: "INBOX", uid: 7, messageId: "<v7-7@x>", subject: "无码", otpTtl: 0 });
    h.eq("不带 otp 时 otp_ttl 也留空(0 视为未给)", st2.getMessage({ account: "a@x.com", folder: "INBOX", uid: 7 }).otp_ttl, null);
  } finally {
    st2.close();
  }

  cleanup(dir);
  cleanup(dirOnline);
  cleanup(dirMeta);
  cleanup(dirMerge);
}
