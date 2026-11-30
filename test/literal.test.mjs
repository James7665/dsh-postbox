// 字面量状态机回归(缺陷 #2 正则少结尾 \} / #3 跨 chunk 死循环 / #4 续行丢失)
// 用 2026-10-14 抓到的真实 22498 字节响应流重放(含 22430 字节正文)。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { ImapClient } = await import("../lib/imap.js");

export const title = "字面量状态机(真实字节重放)";

function freshConn() {
  const c = new ImapClient({ email: "x@outlook.com", defaultFolder: "INBOX" }, "tok");
  const state = { tag: "A0005", lines: [], literal: null, reject: null };
  state.promise = new Promise((res, rej) => { state.resolve = res; state.reject = rej; });
  c.conn.pending.set("A0005", state);
  c.conn.current = state;
  return { c, state };
}

export async function run(h) {
  // ---- 1) 真实字节重放:按当年出问题的分块边界切开(16384 + 余下) ----
  const raw = readFileSync(path.join(HERE, "fixtures", "fetch_raw.bin"));
  h.eq("夹具大小 = 22498", raw.length, 22498);

  const { c, state } = freshConn();
  c.conn._feed(raw.subarray(0, 16384));
  h.eq("跨 chunk:字面量剩余量被正确记账", c.conn.litLeft, 6075);
  h.eq("跨 chunk:此时尚无 literal", state.literal, null);

  c.conn._feed(raw.subarray(16384));
  h.eq("literal 被捕获", state.literal !== null, true);
  h.eq("literal 长度 = 22430", state.literal?.length, 22430);
  h.eq("literal 是邮件正文", state.literal?.toString("latin1").startsWith("Received:"), true);
  h.eq("无 litLeft 残留", c.conn.litLeft, 0);
  h.eq("无 afterLiteral 残留", c.conn.afterLiteral, false);
  h.eq("续行 UID 已拼回 untagged 行", state.lines.length === 1 && /UID 4512/.test(state.lines[0]), true);

  // ---- 2) 关键回归:声明行必须带结尾 \},否则带 } 的真实声明永不匹配 ----
  const a = freshConn();
  a.c.conn._feed(Buffer.from("* 1 FETCH (BODY[] {10}\r\n", "latin1"));
  h.eq("带 } 的声明被识别", a.c.conn.litLeft, 10);
  h.check("带 } 时不把整行当普通行", !a.state.lines.some((l) => l.includes("{10}")), JSON.stringify(a.state.lines));

  // ---- 3) 缺陷 #3:声明后无数据不得空转(litLeft 保持,等下一批) ----
  h.eq("空数据时 litLeft 保持(未空转)", a.c.conn.litLeft, 10);
  a.c.conn._feed(Buffer.from("0123456789", "latin1"));
  h.eq("恰好补齐 10 字节被捕获", a.state.literal?.toString(), "0123456789");

  // ---- 4) 零长度字面量 {0} ----
  const b = freshConn();
  b.c.conn._feed(Buffer.from("* 1 FETCH (BODY[] {0}\r\n\r\nA0005 OK done\r\n", "latin1"));
  h.eq("{0} 字面量为空 Buffer", b.state.literal?.length, 0);

  // ---- 5) 行首/行尾的边界:字面量后紧跟 CRLF 应被剥掉 ----
  const d = freshConn();
  d.c.conn._feed(Buffer.from("* 1 FETCH (X {3}\r\nabc\r\nA0005 OK\r\n", "latin1"));
  h.eq("紧邻 CRLF 被剥离", d.state.literal?.toString(), "abc");
  h.eq("命令正常收尾", d.state.literal !== null && d.c.conn.litLeft, 0);
}
