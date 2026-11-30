// 非 ASCII 检索回归(缺陷 #13:Exchange 拒绝 SEARCH 里裸的 UTF-8 → A0004 BAD)
// 用 mock 连接验证:中文走本地过滤、ASCII 走服务端、扫描上限生效。全程离线。
const { ImapClient } = await import("../lib/imap.js");

export const title = "非 ASCII 检索本地过滤回退";

function mockClient(uids) {
  const sent = [];
  const c = new ImapClient({ email: "x@outlook.com", defaultFolder: "INBOX" }, "tok");
  c.conn.command = async (raw) => {
    sent.push(raw);
    if (/^UID SEARCH/.test(raw)) return { lines: [`* SEARCH ${uids.join(" ")}`], literal: null };
    const f = raw.match(/^UID FETCH (\d+) /);
    if (f) {
      const uid = Number(f[1]);
      const subject = uid === 102 ? "外汇浅析 2025年11月至12月" : "Projects 营销邮件";
      const header = `Subject: ${subject}\r\nFrom: bank@example.com\r\nDate: Wed, 14 Oct 2026 10:00:00 +0800\r\n`;
      return { lines: [], literal: Buffer.from(header, "utf8") };
    }
    return { lines: [], literal: null };
  };
  return { c, sent };
}

export async function run(h) {
  // ---- 1) 中文 subject:绝不把非 ASCII 发给服务器,且能正确命中 ----
  const a = mockClient([101, 102, 103]);
  const hits = await a.c.uidSearch({ subject: "外汇" });
  h.eq("中文命中 uid", hits, [102]);
  h.eq("发给服务器的命令里没有非 ASCII 字节", a.sent.filter((s) => /[^\x00-\x7F]/.test(s)).length, 0);
  h.eq("服务端只收到兜底检索", a.sent.find((s) => s.startsWith("UID SEARCH")), "UID SEARCH ALL");

  // ---- 2) 中文 + unseen:服务端只收 ASCII 条件 ----
  const b = mockClient([101, 102]);
  await b.c.uidSearch({ subject: "外汇", unseen: true });
  h.eq("组合条件:服务端只收到 UNSEEN", b.sent.find((s) => s.startsWith("UID SEARCH")), "UID SEARCH UNSEEN");

  // ---- 3) ASCII 仍走服务端 SUBJECT(不受回退影响) ----
  const d = mockClient([101, 102, 103]);
  await d.c.uidSearch({ subject: "Projects" });
  h.has("ASCII 走服务端 SUBJECT", d.sent.join(" | "), 'UID SEARCH SUBJECT "Projects"');

  // ---- 4) 扫描上限 LOCAL_SCAN_CAP = 200:超出部分不逐封 FETCH ----
  const many = Array.from({ length: 300 }, (_, i) => 1000 + i);
  const e = mockClient(many);
  await e.c.uidSearch({ from: "银行" });
  const fetches = e.sent.filter((s) => s.startsWith("UID FETCH"));
  h.eq("只回扫最近 200 封", fetches.length, 200);
  h.has("回扫窗口取的是尾部(最新)", fetches[0], "UID FETCH 1100 ");
}
