// lib/mutf7.js — IMAP modified UTF-7(RFC 3501 §5.1.3)编解码。
//
// 为什么需要:IMAP 的邮箱名规范上只能用 ASCII,非 ASCII(中文文件夹名)以
// modified UTF-7 传输。真实抓包里 Outlook 的「存档」就是 `&W1hoYw-`。
//   * 解码:列表/显示时把 `&W1hoYw-` 还原成「存档」
//   * 编码:把用户输入的中文文件夹名(或解码后的名字)编回 `&W1hoYw-` 再发命令,
//     否则 SELECT "存档" 会把裸 UTF-8 塞进 quoted string,服务器可能直接 BAD
//
// 规则:`&` 开始一段,`-` 结束;段内是 base64(字母表用 `,` 代替 `/`),内容是 UTF-16BE;
// 字面 `&` 写作 `&-`;段外只能是可打印 ASCII。

/** modified UTF-7 → 可读文本。不合法段落原样保留(不抛异常)。 */
export function decodeMutf7(name) {
  const s = String(name ?? "");
  if (!s.includes("&")) return s;
  return s.replace(/&([^-]*)-/g, (whole, b64) => {
    if (b64 === "") return "&"; // "&-" 表示字面 &
    try {
      const t = b64.replace(/,/g, "/");
      const buf = Buffer.from(t + "=".repeat((4 - (t.length % 4)) % 4), "base64");
      if (buf.length === 0) return whole;
      let out = "";
      for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i));
      return out;
    } catch {
      return whole;
    }
  });
}

/** 可读文本 → modified UTF-7。纯可打印 ASCII(不含 &)原样返回,其余段编码。 */
export function encodeMutf7(name) {
  const s = String(name ?? "");
  if (!/[^\u0020-\u007e]|&/.test(s)) return s;
  let out = "";
  let units = [];
  const flush = () => {
    if (!units.length) return;
    out += "&" + Buffer.from(units).toString("base64").replace(/\//g, ",").replace(/=+$/, "") + "-";
    units = [];
  };
  for (const ch of s) {
    if (ch === "&") { flush(); out += "&-"; continue; }
    const cp = ch.codePointAt(0);
    if (cp >= 0x20 && cp <= 0x7e) { flush(); out += ch; continue; }
    // 非 ASCII:按 UTF-16BE 追加(非 BMP 字符是代理对,ch.length === 2)
    for (let i = 0; i < ch.length; i++) {
      const u = ch.charCodeAt(i);
      units.push((u >> 8) & 0xff, u & 0xff);
    }
  }
  flush();
  return out;
}
