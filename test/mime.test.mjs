// MIME 编码回归(缺陷 #9:latin1 视图被当 utf8 还原 → 中文正文全乱码)
// 另外锁定 charset(TextDecoder)支持、附件解析,以及真实邮件字节的端到端解析。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { parseMime } = await import("../lib/mime.js");

export const title = "MIME charset / 编码 / 附件";

export async function run(h) {
  // ---- 1) 8bit UTF-8 正文(当年乱码的正是这一类) ----
  const m1 = "Subject: 测试主题\nContent-Type: text/plain; charset=utf-8\n\n你好世界\n";
  const p1 = parseMime(Buffer.from(m1, "utf8"));
  h.eq("8bit UTF-8 正文不乱码", p1.bodyText.trim(), "你好世界");
  h.eq("原始 UTF-8 主题可解", p1.subject, "测试主题");

  // ---- 2) 编码字(encoded-word)主题 ----
  const m2 = "Subject: =?utf-8?B?5rWL6K+V5Li76aKY?=\nContent-Type: text/plain; charset=utf-8\n\nok\n";
  h.eq("encoded-word 主题可解", parseMime(Buffer.from(m2, "utf8")).subject, "测试主题");

  // ---- 3) quoted-printable UTF-8 ----
  const m3 = "Content-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n\n=E4=BD=A0=E5=A5=BD\n";
  h.eq("QP UTF-8 正文可解", parseMime(Buffer.from(m3, "utf8")).bodyText.trim(), "你好");

  // ---- 4) 声明 GBK 的正文(走 TextDecoder 分支) ----
  const head = Buffer.from("Content-Type: text/plain; charset=gbk\n\n", "latin1");
  const gbkBody = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // “你好”的 GBK 字节
  h.eq("GBK 正文按声明 charset 解", parseMime(Buffer.concat([head, gbkBody])).bodyText.trim(), "你好");

  // ---- 5) multipart:正文 + base64 附件(附件字节不得被 charset 影响) ----
  const att = Buffer.from("附件内容", "utf8").toString("base64");
  const m5 = [
    'Content-Type: multipart/mixed; boundary="B1"',
    "",
    "--B1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "正文在这里",
    "--B1",
    'Content-Type: text/plain; charset=utf-8; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    att,
    "--B1--",
    "",
  ].join("\r\n");
  const p5 = parseMime(Buffer.from(m5, "utf8"));
  h.eq("正文部分被识别", p5.bodyText.trim(), "正文在这里");
  h.eq("附件数量 = 1", p5.attachments.length, 1);
  h.eq("附件名", p5.attachments[0]?.name, "note.txt");
  h.eq("附件内容按字节还原", p5.attachments[0]?.payload?.toString("utf8"), "附件内容");

  // ---- 6) 真实邮件字节端到端(抓取的 Microsoft 安全通知,22430 字节)----
  const real = readFileSync(path.join(HERE, "fixtures", "fetch_raw.bin"));
  const p6 = parseMime(real);
  h.eq("真实邮件主题(encoded-word)", p6.subject, "检测到 Microsoft 帐户的新登录");
  h.has("真实邮件正文不乱码", p6.bodyText, "你最近使用 Microsoft 帐户");
  h.has("真实邮件发件人", p6.from, "account-security-noreply@accountprotection.microsoft.com");
  h.eq("真实邮件无附件", p6.attachments.length, 0);

  // ---- 7) 原始 8bit 头部(非 encoded-word,M0 期间修的真实缺陷)----
  const raw8 = Buffer.from("Subject: 直接塞的 UTF-8 主题\nFrom: 银行 <b@x.com>\nContent-Type: text/plain; charset=utf-8\n\n正文\n", "utf8");
  const p7 = parseMime(raw8);
  h.eq("原始 8bit 主题可解", p7.subject, "直接塞的 UTF-8 主题");
  h.eq("原始 8bit 发件人可解", p7.from, "银行 <b@x.com>");
  // latin1 原文不得被误当 UTF-8(应保留原样,而非变成替换字符)
  const latin1 = Buffer.concat([
    Buffer.from("Subject: ", "latin1"),
    Buffer.from([0x43, 0x61, 0x66, 0xe9]), // "Café" 的 latin1 编码
    Buffer.from("\nContent-Type: text/plain; charset=utf-8\n\nx\n", "latin1"),
  ]);
  h.eq("latin1 头部不被误改", parseMime(latin1).subject, "Café");

  // ---- 8) 非 UTF-8 charset 的 encoded-word(M6.6)----
  // 实测背景(2026-10-17):某封中文主题在收件箱里显示成「����Է�」。原因不是发件人乱码,
  // 而是 decodeB64Word/decodeQWord 把声明的 charset 丢掉了、一律按 UTF-8 解:GBK 的
  // D4 B7 恰好是合法 UTF-8 序列(U+0537「Է」),其余字节直接变 U+FFFD —— 字节不可逆丢失。
  const b64 = (bytes) => Buffer.from(bytes).toString("base64");
  const gbkHello = [0xc4, 0xe3, 0xba, 0xc3];   // “你好”的 GBK 字节(与第 4 例同一组)
  const m8 = `Subject: =?gb2312?B?${b64(gbkHello)}?=\nContent-Type: text/plain; charset=utf-8\n\nx\n`;
  h.eq("GBK base64 编码字按声明 charset 解", parseMime(Buffer.from(m8, "utf8")).subject, "你好");

  const m8q = "Subject: =?GBK?Q?=C4=E3=BA=C3?=\nContent-Type: text/plain; charset=utf-8\n\nx\n";
  h.eq("GBK Q 编码字按声明 charset 解", parseMime(Buffer.from(m8q, "utf8")).subject, "你好");

  // 回归钉:GBK 的 D4 B7 是**合法** UTF-8 序列,旧实现必然解成 U+0537 —— 不许退回去
  const m8stray = `Subject: =?gb2312?B?${b64([0xd4, 0xb7])}?=\nContent-Type: text/plain; charset=utf-8\n\nx\n`;
  const stray = parseMime(Buffer.from(m8stray, "utf8")).subject;
  h.check("GBK 字节不再被按 UTF-8 硬解(旧 bug 出 U+0537/U+FFFD)",
    stray !== "\u0537" && !stray.includes("\ufffd"), `got=${JSON.stringify(stray)}`);

  // 认不出的 charset 要退回 utf-8 而不是抛(否则一封怪邮件能整轮抓取失败)
  const m8u = `Subject: =?x-no-such-charset?B?${b64(Buffer.from("测试", "utf8"))}?=\nContent-Type: text/plain; charset=utf-8\n\nx\n`;
  h.eq("未知 charset 退回 utf-8(不抛)", parseMime(Buffer.from(m8u, "utf8")).subject, "测试");
}
