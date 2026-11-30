// test/proto-imap.test.mjs — 真实 IMAP 线协议测试(R2,2026-11-29)
//
// 桩掉 ImapClient 的测试抓不到这些坑:字面量 `{N}` 的收尾、FETCH 响应里
// 字面量后面的 `)` 续行、APPEND 的 `+` 续行时序、UID STORE 的集合语法、
// modified UTF-7 的文件夹名、APPENDUID 在 tagged 行里。这里全部走真协议。

import fs from "node:fs";
import { startFakeImap, decodeXoauth2, plainConnector } from "./support/fake-imap.mjs";

const { ImapClient, setConnectorForTest } = await import("../lib/imap.js");

export const title = "IMAP 线协议(字面量/APPEND 续行/UID STORE/检索)";

const USER = "me@example.org";
const TOKEN = "imap-token-abc";

const HEADERS = [
  "From: Sender <s@example.com>",
  "To: peer@example.org",
  "Subject: =?UTF-8?B?5L2g5aW9?=", // 你好
  "Date: Mon, 29 Nov 2026 10:00:00 +0800",
  "Message-ID: <abc@x>",
  "MIME-Version: 1.0",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "",
].join("\r\n");

/** 带非 UTF-8 字节的正文:证明整条链路是二进制安全的。 */
function rawBody() {
  return Buffer.concat([
    Buffer.from(HEADERS, "utf8"),
    Buffer.from("正文 hello\r\n", "utf8"),
    Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80]),
  ]);
}

function makeServer(extra = {}) {
  return startFakeImap({
    folders: [
      { name: "Inbox", flags: [], uidValidity: 14, uidNext: 1050, messages: [{ uid: 1049, headers: HEADERS, raw: rawBody() }] },
      { name: "Sent", flags: ["Sent", "HasNoChildren"], uidValidity: 11, uidNext: 376, messages: [{ uid: 375, headers: HEADERS, raw: rawBody(), flags: ["\\Seen"] }] },
    ],
    ...extra,
  });
}

export async function run(h) {
  setConnectorForTest(plainConnector());

  // ---- 1. 连接与认证 ----
  {
    const srv = await makeServer();
    const acc = { email: USER, imapHost: "127.0.0.1", imapPort: srv.port, defaultFolder: "Inbox" };
    const c = new ImapClient(acc, TOKEN);
    await c.connect();

    h.eq("连上先发 CAPABILITY", srv.state.commands[0], "CAPABILITY");
    h.check("第二条是 AUTHENTICATE XOAUTH2", /^AUTHENTICATE XOAUTH2 \S+$/.test(srv.state.commands[1]), srv.state.commands[1]);
    h.eq("XOAUTH2 用户名", srv.state.auth?.user, USER);
    h.eq("XOAUTH2 token", srv.state.auth?.token, TOKEN);
    h.lacks("命令行不出现 token", srv.state.commands.join("\n"), TOKEN);
    h.check("能力集含 MOVE", c.has("MOVE"), `capabilities=${JSON.stringify(c.conn.capabilities)}`);
    h.check("能力集含 UIDPLUS", c.has("UIDPLUS"));

    // ---- 2. LIST / STATUS / SELECT ----
    const folders = await c.listFolders();
    h.eq("LIST 解析出两个文件夹", folders.length, 2);
    h.eq("SPECIAL-USE \\Sent 被识别", folders.find((f) => f.name === "Sent")?.flags.includes("Sent"), true);
    h.eq("findSentFolder 走 SPECIAL-USE 拿 Sent", await c.findSentFolder(), "Sent");

    const st = await c.status("Sent");
    h.eq("STATUS messages", st.messages, 1);
    h.eq("STATUS unseen", st.unseen, 0);
    h.eq("STATUS uidvalidity", st.uidvalidity, 11);

    const info = await c.open("Sent");
    h.eq("SELECT EXISTS → messages", info.messages, 1);
    h.eq("SELECT UIDVALIDITY", info.uidValidity, 11);
    h.eq("SELECT UIDNEXT", info.uidNext, 376);
    h.eq("SELECT 命令带引号", srv.state.commands.find((x) => /^SELECT /.test(x)), 'SELECT "Sent"');

    // ---- 3. FETCH 字面量(二进制安全) ----
    const full = await c.fetchFull(375);
    h.check("fetchFull 返回 Buffer", Buffer.isBuffer(full), typeof full);
    h.check("正文逐字节一致(含 0x00/0xff)", Buffer.compare(full, rawBody()) === 0, `len=${full?.length} vs ${rawBody().length}`);

    const envs = await c.fetchEnvelopes([375]);
    h.eq("信封条数", envs.length, 1);
    h.eq("RFC2047 主题解码", envs[0].subject, "你好");
    h.eq("信封 Message-ID", envs[0].message_id, "<abc@x>");
    h.eq("信封 FLAGS 已读", envs[0].seen, true);
    h.check("FETCH 命令是 BODY.PEEK(不翻已读)", srv.state.commands.some((x) => /BODY\.PEEK\[HEADER\.FIELDS/.test(x)));

    // ---- 4. 检索(含 Message-ID 定位、UNSEEN 过滤) ----
    const uid = await c.findUidByMessageId("Sent", "<abc@x>");
    h.eq("findUidByMessageId 命中首个 uid", uid, 375);
    h.has("SEARCH 用 HEADER Message-ID", srv.state.searches.at(-1) ?? "", 'HEADER Message-ID "<abc@x>"');

    const unseen = await c.uidSearch({ unseen: true });
    h.eq("UNSEEN 检索只回未读(Sent 那封是已读)", unseen.length, 0);
    h.has("SEARCH 条件含 UNSEEN", srv.state.searches.at(-1) ?? "", "UNSEEN");

    // ASCII 的 TO / TEXT 走服务端(A1 覆盖到全文件夹,不只看最近 200 封)
    const byTo = await c.uidSearch({ to: "peer@example.org" });
    h.has("TO 条件发给服务器", srv.state.searches.at(-1) ?? "", 'TO "peer@example.org"');
    h.check("TO 检索命中", byTo.includes(1049) || byTo.includes(375), JSON.stringify(byTo));
    const byText = await c.uidSearch({ text: "hello" });
    h.has("正文条件用 TEXT", srv.state.searches.at(-1) ?? "", 'TEXT "hello"');
    h.check("TEXT 检索命中", byText.length > 0, JSON.stringify(byText));
    h.eq("ASCII 检索不做本地兜底", byText.localScan, undefined);

    // 中文:Exchange 根本不支持(CHARSET/裸 UTF-8/字面量都试过),客户端必须
    // ① 绝不发 CHARSET 或非 ASCII 字节 ② 退回本地过滤并标 localScan
    const zh = await c.uidSearch({ subject: "你好" });
    h.eq("中文检索不发 CHARSET", srv.state.searches.filter((x) => /CHARSET/i.test(x)).length, 0);
    h.eq("中文检索不把非 ASCII 发给服务器", srv.state.searches.filter((x) => /[^\x00-\x7F]/.test(x)).length, 0);
    h.eq("中文检索退化为服务端 ALL/日期", srv.state.searches.at(-1)?.includes("SUBJECT") ?? true, false);
    h.eq("中文检索标记 localScan", zh.localScan, true);
    h.check("中文检索本地命中(当前选中文件夹里的那封,主题「你好」)", zh.includes(375), JSON.stringify(zh));

    // ---- 5. UID STORE 集合语法 ----
    const marked = await c.setSeenBulk([1, 2, 3], true);
    h.eq("setSeenBulk 返回下发个数", marked, 3);
    h.eq("一条 UID STORE 带三个 uid", srv.state.stores.at(-1), "UID STORE 1,2,3 +FLAGS (\\Seen)");
    h.eq("setSeenBulk 空数组不发命令", await c.setSeenBulk([], true), 0);

    // ---- 6. APPEND 同步字面量 ----
    const raw = rawBody();
    const appendedUid = await c.append("Sent", raw);
    h.eq("APPEND 返回 APPENDUID 的 uid", appendedUid, 900);
    h.eq("服务器收到的字面量逐字节一致", Buffer.compare(srv.state.literals.at(-1).bytes, raw), 0);
    h.eq("APPEND 头带 \\Seen 且字面量长度准确", srv.state.literals.at(-1).command, `APPEND "Sent" (\\Seen) {${raw.length}}`);

    c.close();
    await new Promise((res) => setTimeout(res, 50));
    await srv.close();
  }

  // ---- 7. APPEND 被拒(NONEXISTENT)要 reject,不能挂到超时 ----
  {
    const srv = await makeServer({ failAppend: "[TRYCREATE] no such folder" });
    const acc = { email: USER, imapHost: "127.0.0.1", imapPort: srv.port, defaultFolder: "Inbox" };
    const c = new ImapClient(acc, TOKEN);
    await c.connect();
    let err = null;
    try { await c.append("不存在的文件夹", Buffer.from("x")); } catch (e) { err = e; }
    h.check("APPEND 被拒时抛错", Boolean(err), String(err?.message));
    h.has("错误里带服务器原因", String(err?.message ?? ""), "TRYCREATE");
    c.close();
    await new Promise((res) => setTimeout(res, 50));
    await srv.close();
  }

  // ---- 8. findJustSent:服务器自动存档查重(真实信封比对) ----
  {
    const srv = await startFakeImap({
      folders: [
        {
          name: "Sent",
          flags: ["Sent"],
          uidValidity: 11,
          uidNext: 380,
          messages: [
            { uid: 376, headers: HEADERS, raw: rawBody(), flags: ["\\Seen"] },
            { uid: 377, headers: HEADERS.replace("你好", "别的信"), raw: rawBody(), flags: ["\\Seen"] },
            { uid: 378, headers: HEADERS, raw: rawBody(), flags: ["\\Seen"] },
          ],
        },
      ],
    });
    const acc = { email: USER, imapHost: "127.0.0.1", imapPort: srv.port, defaultFolder: "Inbox" };
    const c = new ImapClient(acc, TOKEN);
    await c.connect();
    const hit = await c.findJustSent("Sent", {
      subject: "你好",
      to: ["peer@example.org"],
      now: Date.parse("Mon, 29 Nov 2026 10:00:30 +0800"),
      withinMs: 15 * 60_000,
    });
    h.eq("同主题+同收件人+时间窗内 → 命中", hit, 376);
    h.eq("时间窗外的同主题不算", await c.findJustSent("Sent", {
      subject: "你好", to: ["peer@example.org"],
      now: Date.parse("Mon, 29 Nov 2026 12:00:00 +0800"), withinMs: 15 * 60_000,
    }), null);
    h.eq("只扫最近 12 封(从 uidNext-12 起查,两次调用各一条)",
      JSON.stringify(srv.state.searches.filter((x) => x === "UID SEARCH UID 369:*").length),
      JSON.stringify(2));
    c.close();
    await new Promise((res) => setTimeout(res, 50));
    await srv.close();
  }

  // ---- 9. UID 空洞:不存在的 uid 不许变成「幽灵信封」 ----
  // 真机现象(2026-11-29 清理测试邮件时):Exchange 的 uid 不连续,对不存在的 uid 回
  // `OK` 但不带任何 FETCH 数据;旧实现把空 literal 当正文解析,于是造出
  // subject/from 全 null 的条目,混进列表与计数(uid 377 就是这么冒出来的)。
  {
    const srv = await startFakeImap({
      folders: [
        {
          name: "Sent",
          flags: ["Sent"],
          uidValidity: 11,
          uidNext: 380,
          gaps: [377],
          messages: [
            { uid: 376, headers: HEADERS, raw: rawBody(), flags: ["\\Seen"] },
            { uid: 378, headers: HEADERS, raw: rawBody(), flags: ["\\Seen"] },
          ],
        },
      ],
    });
    const acc = { email: USER, imapHost: "127.0.0.1", imapPort: srv.port, defaultFolder: "Inbox" };
    const c = new ImapClient(acc, TOKEN);
    await c.connect();
    await c.open("Sent");
    const envs = await c.fetchEnvelopes([376, 377, 378]);
    h.eq("UID 空洞被跳过(3 个 uid 只回 2 封)", envs.length, 2);
    h.eq("跳过的是空洞那个 uid", envs.map((e) => e.uid).join(","), "376,378");
    h.check("不产生 subject 为 null 的信封", envs.every((e) => e.subject), JSON.stringify(envs.map((e) => e.subject)));
    h.eq("空洞不影响 findJustSent 的正常命中", await c.findJustSent("Sent", {
      subject: "你好", now: Date.parse("Mon, 29 Nov 2026 10:00:30 +0800"), withinMs: 15 * 60_000,
    }), 376);
    c.close();
    await new Promise((res) => setTimeout(res, 50));
    await srv.close();
  }

  // ---- 4. 生产连接器必须把 secureConnect 回调透传 ----
  // 真机事故(2026-11-29 重启后):默认连接器写成 `(opts) => tls.connect(opts)` 丢了回调,
  // 于是 self.sock 永远没被赋值、没有 data 监听,连接只能以 ECONNRESET 收场。
  // 假连接器把这条路径绕过去了,所以这里对源码做一条静态看守。
  {
    const src = fs.readFileSync(new URL("../lib/imap.js", import.meta.url), "utf8");
    h.check("默认 TLS 连接器透传回调(tls.connect(opts, cb))", /tls\.connect\(opts, cb\)/.test(src), src.slice(0, 400));
    h.check("setConnectorForTest 重置时也透传回调",
      /cb\) => tls\.connect\(opts, cb\)/.test(src));
  }

  setConnectorForTest(null); // 还原生产连接器
}
