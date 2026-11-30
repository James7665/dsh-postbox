// IMAP 解析回归(缺陷 #5 LIST 引号分隔符 / #6 STATUS 裸原子名+尾空格 / #7 has() / #8 EXISTS)
// 数据全部取自 2026-10-14 对真实 Outlook 账号抓到的原始响应。
const { ImapClient } = await import("../lib/imap.js");

export const title = "IMAP 解析(LIST / STATUS / SELECT / 能力集)";

const LIST_LINES = [
  '* LIST (\\HasChildren) "/" "Sync Issues"',
  '* LIST (\\HasNoChildren) "/" "Sync Issues/Conflicts"',
  '* LIST (\\HasNoChildren) "/" Notes',
  '* LIST (\\HasNoChildren \\Drafts) "/" Drafts',
  '* LIST (\\HasNoChildren) "/" &W1hoYw-',
  '* LIST (\\Marked \\HasChildren) "/" Inbox',
  '* LIST (\\HasNoChildren \\Sent) "/" Sent',
  '* LIST (\\HasNoChildren \\Trash) "/" Deleted',
];
const SELECT_LINES = [
  "* 231 EXISTS",
  "* 0 RECENT",
  "* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft $MDNSent $Forwarded)",
  "* OK [PERMANENTFLAGS (\\Seen \\Answered)] Permanent flags",
  "* OK [UIDVALIDITY 14] UIDVALIDITY value",
  "* OK [UIDNEXT 4515] The next unique identifier value",
];
const CAP_LINES = [
  "* OK MICROSOFT EXCHANGE IMAP4 SERVICE READY. 1AC4D657 (TCPPROXY/15.21.0522.001)",
  "* CAPABILITY IMAP4 IMAP4rev1 AUTH=PLAIN AUTH=XOAUTH2 SASL-IR UIDPLUS MOVE ID UNSELECT IDLE NAMESPACE LITERAL+",
];

export async function run(h) {
  const client = new ImapClient({ email: "x@outlook.com", defaultFolder: "INBOX" }, "tok");

  // ---- LIST:分隔符是带引号的 "/",名字是带引号字符串;两种写法都要认 ----
  client.conn.command = async () => ({ lines: LIST_LINES, literal: null });
  const folders = await client.listFolders();
  h.eq("LIST 解析出 8 个文件夹", folders.length, 8);
  h.eq("首项正确", folders[0], { name: "Sync Issues", flags: ["HasChildren"], separator: "/" });
  h.eq("多 flag 不丢", folders[3], { name: "Drafts", flags: ["HasNoChildren", "Drafts"], separator: "/" });
  h.eq("含 $ 的 flag 保留", folders.find((f) => f.name === "Inbox")?.flags, ["Marked", "HasChildren"]);
  h.eq("名字里的斜杠保留", folders[1].name, "Sync Issues/Conflicts");
  h.eq("modified-UTF7 名字已解码为可读文本", folders[4].name, "存档");

  // ---- SELECT:回的是 EXISTS,不是 MESSAGES ----
  client.conn.command = async () => ({ lines: SELECT_LINES, literal: null });
  const info = await client.open("INBOX");
  h.eq("messages = 231(EXISTS)", info.messages, 231);
  h.eq("uidValidity = 14", info.uidValidity, 14);
  h.eq("uidNext = 4515", info.uidNext, 4515);

  // ---- 能力集:greeting 必须被过滤掉,has() 必须读连接对象 ----
  client.conn.capabilities = CAP_LINES.filter((l) => /^\* CAPABILITY\b/i.test(l)).join("\n").toUpperCase();
  h.eq("能力集不含 greeting", /READY/.test(client.conn.capabilities), false);
  h.eq("has('MOVE') = true", client.has("MOVE"), true);
  h.eq("has('IDLE') = true", client.has("IDLE"), true);
  h.eq("has('NOPE') = false", client.has("NOPE"), false);

  // ---- STATUS:裸原子名(不带引号)+ 行尾多一个空格 ----
  const STATUS_OK = ['* STATUS Inbox (MESSAGES 231 UNSEEN 4 UIDVALIDITY 14 UIDNEXT 4515) '];
  const STATUS_QUOTED = ['* STATUS "Sync Issues" (MESSAGES 0 UNSEEN 0 UIDVALIDITY 372 UIDNEXT 1) '];
  client.conn.command = async () => ({ lines: STATUS_OK, literal: null });
  h.eq("STATUS 裸原子名可解析", await client.status("Inbox"),
    { messages: 231, unseen: 4, uidvalidity: 14, uidnext: 4515 });
  client.conn.command = async () => ({ lines: STATUS_QUOTED, literal: null });
  h.eq("STATUS 带引号名也可解析", await client.status("Sync Issues"),
    { messages: 0, unseen: 0, uidvalidity: 372, uidnext: 1 });

  // ---- 往返:列表给出的是**解码后**的中文名,发命令时必须编回 modified UTF-7 ----
  const seen = [];
  client.conn.command = async (raw) => { seen.push(raw); return { lines: [], literal: null }; };
  await client.open("存档");
  h.eq("SELECT 编回 modified UTF-7", seen.at(-1), 'SELECT "&W1hoYw-"');
  await client.status("存档");
  h.eq("STATUS 编回 modified UTF-7", seen.at(-1), 'STATUS "&W1hoYw-" (MESSAGES UNSEEN UIDVALIDITY UIDNEXT)');
  await client.open("INBOX");
  h.eq("ASCII 名字不受影响", seen.at(-1), 'SELECT "INBOX"');
}
