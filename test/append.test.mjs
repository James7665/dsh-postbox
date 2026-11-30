// lib/imap.js 的 APPEND / 「已发送」识别(B4,2026-11-29)
//
// 全离线:用一个假的 socket 记录写出的字节,再用真实的状态机 _feed() 回放服务器响应。
// 想钉住的三件事:
//   ① APPEND 是同步字面量 —— **必须先等 `+ ` 续行**,才写正文(写完补 CRLF);
//   ② 服务器直接回 NO/BAD 时不能傻等续行(否则挂到 30s 超时);
//   ③ 「已发送」文件夹优先 SPECIAL-USE \Sent,再按常见名字回退。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { ImapClient } = await import("../lib/imap.js");

export const title = "IMAP APPEND 与「已发送」识别(B4)";

const SRC = readFileSync(path.join(HERE, "..", "index.js"), "utf8");

function fakeClient() {
  const writes = [];
  const c = new ImapClient({ email: "x@outlook.com", defaultFolder: "INBOX", imapHost: "h", imapPort: 993 }, "tok");
  c.conn.sock = {
    write: (s) => {
      writes.push(Buffer.isBuffer(s) ? Buffer.from(s) : Buffer.from(String(s), "utf8"));
      return true;
    },
  };
  return { c, writes };
}

const textOf = (buf) => buf.toString("utf8");

export async function run(h) {
  const raw = Buffer.from("From: x@outlook.com\r\nSubject: hi\r\n\r\nbody line\r\n");

  // ---------------------------------------------------------------- 1) APPEND 三段式
  {
    const { c, writes } = fakeClient();
    const p = c.append("Sent Items", raw);
    h.eq("APPEND:首包只有命令行,没有正文", writes.length, 1);
    h.eq("APPEND:命令格式(文件夹+flags+字面量长度)",
      textOf(writes[0]), `A0001 APPEND "Sent Items" (\\Seen) {${raw.length}}\r\n`);
    h.check("APPEND:首包不带正文", !textOf(writes[0]).includes("body line"));

    c.conn._feed(Buffer.from("+ Ready for literal data\r\n"));
    h.eq("APPEND:收到续行后才写正文(正文 + 行尾 CRLF 共两次写)", writes.length, 3);
    h.eq("APPEND:正文是原始字节(一字不改)", writes[1].equals(raw), true);
    h.eq("APPEND:正文后补 CRLF", textOf(writes[2]), "\r\n");

    c.conn._feed(Buffer.from("A0001 OK APPEND completed\r\n"));
    h.eq("APPEND:成功后返回 uid(无 APPENDUID 时为 null)", await p, null);
  }

  // ------------------------------------------------- 2) 有 APPENDUID 时把新 uid 带回来
  {
    const { c, writes } = fakeClient();
    const p = c.append("Sent", raw);
    c.conn._feed(Buffer.from("+ go\r\n"));
    c.conn._feed(Buffer.from("A0001 OK [APPENDUID 12345 678] APPEND completed\r\n"));
    h.eq("APPEND:解析出 APPENDUID 的 uid", await p, 678);
    h.check("APPEND:folder 名原样编码进命令", textOf(writes[0]).includes(`APPEND "Sent"`));
  }

  // --------------------------------------- 3) 服务器直接 NO:不能等续行,要立刻 reject
  {
    const { c, writes } = fakeClient();
    const p = c.append("Nope", raw);
    c.conn._feed(Buffer.from("A0001 NO [TRYCREATE] Folder not found\r\n"));
    let err = null;
    try { await p; } catch (e) { err = e; }
    h.check("APPEND:文件夹不存在 → 抛错", !!err && /Folder not found/.test(err.message), err?.message);
    h.eq("APPEND:失败时正文一次都没写", writes.length, 1);
    h.eq("APPEND:失败后 pending 清空(不泄漏)", c.conn.pending.size, 0);
  }

  // ----------------------------------- 4) 无 flags 时不拼括号(语法上更保守的写法)
  {
    const { c, writes } = fakeClient();
    c.append("Sent", raw, { flags: [] });
    h.eq("APPEND:flags 为空 → 命令里没有括号", textOf(writes[0]), `A0001 APPEND "Sent" {${raw.length}}\r\n`);
  }

  // ----------------------------------------------- 5) 「已发送」文件夹的识别顺序
  {
    const { c } = fakeClient();
    c.listFolders = async () => [
      { name: "收件箱", flags: [], separator: "/" },
      { name: "Sent", flags: ["Sent"], separator: "/" },
    ];
    h.eq("SPECIAL-USE \\Sent 优先", await c.findSentFolder(), "Sent");

    const { c: c2 } = fakeClient();
    c2.listFolders = async () => [
      { name: "INBOX", flags: [], separator: "/" },
      { name: "sent items", flags: [], separator: "/" },
    ];
    h.eq("没有 SPECIAL-USE 时按名字回退(大小写不敏感)", await c2.findSentFolder(), "sent items");

    const { c: c3 } = fakeClient();
    c3.listFolders = async () => [{ name: "已发送", flags: [], separator: "/" }];
    h.eq("中文「已发送」也认", await c3.findSentFolder(), "已发送");

    const { c: c4 } = fakeClient();
    c4.listFolders = async () => [{ name: "INBOX", flags: [], separator: "/" }];
    h.eq("都找不到 → 回退 Sent Items", await c4.findSentFolder(), "Sent Items");

    const { c: c5 } = fakeClient();
    c5.listFolders = async () => { throw new Error("LIST 挂了"); };
    h.eq("LIST 抛错也回退 Sent Items(不让发信失败)", await c5.findSentFolder(), "Sent Items");
  }

  // -------------------------------------- 6) 按 Message-ID 查重(APPEND 幂等)
  {
    const cmds = [];
    const { c } = fakeClient();
    c.open = async () => ({ messages: 1 });
    c.conn.command = async (rawCmd) => { cmds.push(rawCmd); return { lines: ["* SEARCH 42 43"], literal: null }; };
    h.eq("查重:命中返回第一个 uid", await c.findUidByMessageId("Sent", "<a@b>"), 42);
    h.check("查重:用 UID SEARCH HEADER Message-ID", /^UID SEARCH HEADER Message-ID "<a@b>"$/.test(cmds[0]), cmds[0]);

    const { c: c2 } = fakeClient();
    c2.open = async () => ({});
    c2.conn.command = async () => ({ lines: ["* SEARCH"], literal: null });
    h.eq("查重:没有命中返回 null", await c2.findUidByMessageId("Sent", "<nope@x>"), null);
    h.eq("查重:没有 Message-ID 就不查库", await c2.findUidByMessageId("Sent", ""), null);
    h.eq("查重:没有文件夹也不查", await c2.findUidByMessageId("", "<a@b>"), null);
  }

  // ------------------------------- 6b) 服务器自动存档的查重(主题+时间窗+收件人)
  {
    const NOW = Date.parse("Sun, 29 Nov 2026 10:13:00 GMT");
    const mk = (envs, uidNext = 400) => {
      const seen = [];
      const { c } = fakeClient();
      c.open = async () => ({ messages: envs.length, uidNext });
      c.searchUidsSince = async (from, n) => { seen.push([from, n]); return envs.map((e) => e.uid); };
      c.fetchEnvelopes = async () => envs;
      return { c, seen };
    };
    const env = (over = {}) => ({
      uid: 370, subject: "B4 验证", date: new Date(NOW).toUTCString(),
      to: "peer@example.org", cc: "", ...over,
    });

    {
      const { c, seen } = mk([env()]);
      const uid = await c.findJustSent("Sent", { subject: "B4 验证", to: ["peer@example.org"], now: NOW });
      h.eq("自动存档查重:同主题+同收件人+窗口内 → 命中", uid, 370);
      h.eq("自动存档查重:只看最近的 12 个 uid", JSON.stringify(seen[0]), JSON.stringify([388, 12]));
    }
    {
      const { c } = mk([env()]);
      h.eq("自动存档查重:主题不完全相同 → 不算", await c.findJustSent("Sent", { subject: "B4 验证 2", now: NOW }), null);
      h.eq("自动存档查重:主题首尾空白忽略", await c.findJustSent("Sent", { subject: "  B4 验证  ", now: NOW }), 370);
    }
    {
      const { c } = mk([env()]);
      h.eq("自动存档查重:超出时间窗 → 不算",
        await c.findJustSent("Sent", { subject: "B4 验证", withinMs: 60_000, now: NOW + 10 * 60_000 }), null);
      const { c: c2 } = mk([env({ date: "not a date" })]);
      h.eq("自动存档查重:日期解析不了就不按时间排除", await c2.findJustSent("Sent", { subject: "B4 验证", now: NOW }), 370);
    }
    {
      const { c } = mk([env()]);
      h.eq("自动存档查重:收件人对不上 → 不算",
        await c.findJustSent("Sent", { subject: "B4 验证", to: ["someone@else.com"], now: NOW }), null);
      h.eq("自动存档查重:不给收件人就不校验收件人", await c.findJustSent("Sent", { subject: "B4 验证", now: NOW }), 370);
      const { c: c3 } = mk([env({ to: "other@x.com", cc: "cc@y.com" })]);
      h.eq("自动存档查重:cc 里的地址也算命中",
        await c3.findJustSent("Sent", { subject: "B4 验证", to: ["cc@y.com"], now: NOW }), 370);
    }
    {
      const { c } = mk([env()], 1);
      h.eq("自动存档查重:文件夹空(uidNext=1)直接 null", await c.findJustSent("Sent", { subject: "B4 验证", now: NOW }), null);
      const { c: c2 } = mk([env()]);
      h.eq("自动存档查重:没有主题就不查", await c2.findJustSent("Sent", { subject: "", now: NOW }), null);
      h.eq("自动存档查重:没有文件夹就不查", await c2.findJustSent("", { subject: "B4 验证", now: NOW }), null);
    }
  }

  // ------------------------------------------------- 7) 发信工具真的接了 APPEND
  {
    h.check("mailbox_send 发送成功后调用 append", /await client\.append\(sentFolder, raw\)/.test(SRC));
    h.check("mailbox_send 追加前先查 Message-ID(幂等)", /findUidByMessageId\(sentFolder, messageId\)/.test(SRC));
    h.check("mailbox_send 追加前还查服务器自动存档(findJustSent)", /findJustSent\(sentFolder,/.test(SRC));
    h.check("mailbox_send 对自动存档会重试几次(等服务器写完)", /for \(let i = 0; i < 3 && !dup; i \+= 1\)/.test(SRC));
    h.check("mailbox_send 命中自动存档时不重复追加", /appendSource = "server-autosave"/.test(SRC) && /未重复追加/.test(SRC));
    h.check("mailbox_send 输出里声明了 appended", /appended: \{ type: "boolean" \}/.test(SRC));
    h.check("追加失败只 warn,不改变「已发出」", /已发出但未能存入/.test(SRC) && /收件人已收到,不影响发送/.test(SRC));
  }
}
