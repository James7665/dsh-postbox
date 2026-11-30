// 护栏:导致 host 崩溃的 setEncoding 根因(缺陷 #1)+ 字符串 chunk 防御
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { stripComments } from "./harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMAP_SRC = readFileSync(path.join(HERE, "..", "lib", "imap.js"), "utf8");
// 注释里刻意记录了「当年用了 setEncoding」这个坑,护栏只看可执行代码
const IMAP_CODE = stripComments(IMAP_SRC);

export const title = "stream / setEncoding 护栏";

export async function run(h) {
  // 1) 行为验证:证明 setEncoding(null) 会把 data 事件切成字符串(这就是当年打崩 host 的机制)
  const chunkTypes = await new Promise((resolve) => {
    const out = {};
    let left = 2;
    const mk = (label, setup) => {
      const r = new Readable({ read() { this.push(Buffer.from("hello")); this.push(null); } });
      setup(r);
      r.on("data", (d) => { out[label] = typeof d; if (--left === 0) resolve(out); });
    };
    mk("plain", () => {});
    mk("setEncodingNull", (r) => r.setEncoding(null));
  });

  h.eq("不设编码 → chunk 是 Buffer(object)", chunkTypes.plain, "object");
  h.eq("setEncoding(null) → chunk 变成 string", chunkTypes.setEncodingNull, "string");

  // 2) 源码护栏:imap.js 的可执行代码里绝不能再出现 setEncoding(缺陷 #1 回归)
  h.lacks("imap.js 代码里不含 setEncoding(", IMAP_CODE, "setEncoding(");

  // 3) 防御路径:即便万一收到字符串 chunk,解析也不该抛(应能正常解析)
  const { ImapClient } = await import("../lib/imap.js");
  const c = new ImapClient({ email: "x@x.com", defaultFolder: "INBOX" }, "tok");
  const state = { tag: "A0001", lines: [], literal: null };
  state.promise = new Promise((res) => { state.resolve = res; });
  c.conn.pending.set("A0001", state);
  c.conn.current = state;

  let threw = null;
  try {
    // 传入字符串(模拟编码被误设的场景)
    c.conn._feed("* 5 EXISTS\nA0001 OK done\n");
  } catch (e) { threw = e; }
  h.check("字符串 chunk 不抛异常", threw === null, threw ? String(threw.message) : "");
  h.has("字符串 chunk 仍被正确解析", JSON.stringify(state.lines), "EXISTS");

  // 4) 源码护栏:_onData 必须有 try/catch 兜底(异常不得冒泡成未捕获)
  h.has("_onData 含 try/catch 兜底", IMAP_CODE, "this._feed(chunk)");
  h.has("异常走 _fatal(不冒泡)", IMAP_CODE, "_fatal(err instanceof Error");
}
