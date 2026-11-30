// lib/mime.js — 纯 Node MIME 解析与构建(收发两端共用,零依赖)。
//
// 解析:RFC 2047 头部解码、multipart 递归、base64/QP 解码、HTML 剥离。
// 构建:From/To/Cc/Subject/Date/Message-ID + multipart/alternative + 附件,
//       正文与附件一律 base64,避开换行/编码地雷。

import fs from "node:fs";
import path from "node:path";

// ---- RFC 2047 -----------------------------------------------------------

/** 常见 charset 别名 → WHATWG 解码标签。
 *  gb2312/gbk/cp936 一律走 gb18030(超集,能解前两者;Node 自带完整 ICU)。 */
const CHARSET_ALIASES = {
  utf8: "utf-8", "utf-8": "utf-8",
  gb2312: "gb18030", gbk: "gb18030", gb18030: "gb18030", cp936: "gb18030", ms936: "gb18030",
  big5: "big5", "big5-hkscs": "big5", cp950: "big5",
  shift_jis: "shift_jis", "shift-jis": "shift_jis", sjis: "shift_jis", cp932: "shift_jis",
  "euc-kr": "euc-kr", euc_kr: "euc-kr", "ks_c_5601-1987": "euc-kr", cp949: "euc-kr",
  "iso-8859-1": "windows-1252", latin1: "windows-1252", "windows-1252": "windows-1252",
};

/** 字节 → 文本,按**声明的 charset** 解;认不出或没声明才退回 utf-8。
 *
 *  为什么必须有这一层:RFC 2047 的编码字里 charset 是权威信息,忽略它就会把 GBK/日文
 *  等字节按 UTF-8 硬解 —— GBK 的 D4 B7 恰好是合法 UTF-8 序列,会解成「Է」,其余字节变
 *  U+FFFD,**字节当场不可逆丢失**(2026-10-17 实测:某封中文主题就是这样坏的)。 */
export function decodeBytesWithCharset(buf, charset) {
  const raw = String(charset ?? "").trim().toLowerCase().replace(/^["']|["']$/g, "");
  const label = CHARSET_ALIASES[raw] ?? raw;
  if (label) {
    try { return stripBom(new TextDecoder(label, { fatal: false }).decode(buf)); } catch { /* 未知标签 → 退回 utf-8 */ }
  }
  return stripBom(buf.toString("utf8"));
}

function decodeB64Word(word) {
  const m = word.match(/^=\?([^?]+)\?([Bb])\?(.*)\?=/);
  if (!m) return word;
  let payload = m[3].replace(/=+$/, "");
  payload += "=".repeat((4 - (payload.length % 4)) % 4);
  try { return decodeBytesWithCharset(Buffer.from(payload, "base64"), m[1]); }
  catch { return word; }
}

function decodeQWord(word) {
  const m = word.match(/^=\?([^?]+)\?([Qq])\?(.*)\?=/);
  if (!m) return word;
  // Q 编码必须先还原成**字节**再解码:旧实现用 String.fromCharCode 拼字符串、再按 utf8
  // 还原,遇到非 UTF-8 字符集必然坏(同上)。这里逐字节处理,和 B 编码同一条出口。
  const bytes = [];
  const s = m[3];
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === "_") { bytes.push(0x20); continue; }                      // RFC 2047:下划线代表空格
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; continue; // =XX 恰好是一个字节
    }
    bytes.push(c.charCodeAt(0) & 0xff);
  }
  try { return decodeBytesWithCharset(Buffer.from(bytes), m[1]); }
  catch { return word; }
}

/** 头部值里若出现原始 8bit 字节(非 encoded-word:不合规但真实存在,
 *  某些客户端/打印机直接塞 UTF-8 字节),按 UTF-8 重解一次。
 *  重解结果含替换字符说明本来就不是 UTF-8(如 latin1/GBK 原文),保持原样。
 *  纯 ASCII 与 encoded-word 都不含高位字节,不受影响。 */
function fixRaw8bit(value) {
  if (!/[\u0080-\u00ff]/.test(value)) return value;
  const utf8 = Buffer.from(value, "latin1").toString("utf8");
  return utf8.includes("\ufffd") ? value : utf8;
}

/** 解码一个可能含 =?charset?enc?encoded?= 的头部值(可含多个连续词)。 */
export function decodeHeaderWord(value) {
  if (!value) return value;
  let result = fixRaw8bit(String(value));
  let guard = 0;
  while (guard++ < 12 && /=\?[^?]+\?[BbQq]\?/.test(result)) {
    result = result.replace(/=\?([^?]+)\?([BbqQ])\?([^?]*)\?=/g, (_m, cs, enc, payload) => {
      const word = `=?${cs}?${enc.toUpperCase()}?${payload}?=`;
      return enc.toUpperCase() === "B" ? decodeB64Word(word) : decodeQWord(word);
    });
  }
  return result.trim();
}

/** 头部块(展开 continuation 后)→ 小写 key 映射,同 key 合并。 */
export function parseHeaders(raw) {
  const unfolded = raw.split(/\r?\n/).reduce((acc, line) => {
    if (/^[ \t]/.test(line) && acc.length) acc[acc.length - 1] += line.trim();
    else if (line) acc.push(line);
    return acc;
  }, []);
  const headers = {};
  for (const line of unfolded) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }
  return headers;
}

function boundaryOf(contentType) {
  const m = /;\s*boundary=("?)([^";]+)\1/i.exec(contentType || "");
  return m ? m[2].trim() : null;
}

function splitMultipart(body, boundary) {
  const delim = "--" + boundary;
  const pieces = body.split(delim);
  const parts = [];
  for (let i = 1; i < pieces.length; i++) {
    let chunk = pieces[i];
    if (chunk.startsWith("--")) break; // 终止符
    if (chunk.startsWith("\r\n")) chunk = chunk.slice(2);
    else if (chunk.startsWith("\n")) chunk = chunk.slice(1);
    chunk = chunk.replace(/\r?\n$/, "");
    parts.push(chunk);
  }
  return parts;
}

function transferDecode(body, encoding) {
  switch (String(encoding || "").toLowerCase()) {
    case "base64": {
      let clean = body.replace(/\s+/g, "");
      clean += "=".repeat((4 - (clean.length % 4)) % 4);
      try { return Buffer.from(clean, "base64"); }
      catch { return Buffer.from(body, "latin1"); }
    }
    case "quoted-printable": {
      const s = body.replace(/=\r?\n/g, "");
      const bytes = [];
      for (let i = 0; i < s.length; i++) {
        if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
          bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; continue;
        }
        bytes.push(s.charCodeAt(i) & 0xff);
      }
      return Buffer.from(bytes);
    }
    default:
      // body 是 latin1 视图的字符串(每个字符 == 一个原始字节),取回字节必须用
      // latin1。这里若用 utf8 会双重编码:UTF-8 的「你」→ "ä½ " → 再编码成
      // c3a4 c2bd c2a0 → 正文全变乱码(实测踩过)。
      return Buffer.from(body, "latin1");
  }
}

/** 按声明的 charset 解码文本部件;未声明或解码器不支持时退回 utf-8。
 *  Node 自带完整 ICU,gbk/gb18030/big5/shift_jis 等都能直接解。
 *  M6.6:与头部编码字共用 decodeBytesWithCharset —— 别名只维护一份(gb2312→gb18030 等)。 */
function decodeTextPart(buf, contentType) {
  const raw = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType || "")?.[1] ?? "utf-8";
  const cs = raw.toLowerCase();
  if (cs === "utf-8" || cs === "utf8" || cs === "us-ascii" || cs === "ascii") return stripBom(buf.toString("utf8"));
  return decodeBytesWithCharset(buf, cs);
}

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

export function fileNameOf(headerValue) {
  if (!headerValue) return null;
  // RFC 5987: filename*=UTF-8''pct-encoded
  const ext = /filename\*\s*=\s*(?:UTF-8)?'[^']*'([^;]+)/i.exec(headerValue);
  if (ext) {
    try { return decodeURIComponent(ext[1].trim()); } catch { /* fall through */ }
  }
  // RFC 2231/2047: filename="..." 或 filename=(quoted)
  const m = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(headerValue);
  if (m) return (m[1] ?? m[2]).trim();
  return null;
}

export function sanitizeName(name) {
  return String(name || "attachment")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "attachment";
}

/** 递归解析 MIME。
 * 返回 { subject, from, to, date, bodyText, html, attachments: [...] }。
 * 顶层信封字段由调用方从头部块直接提取(见 parseMime 尾部)。 */
export function parseMime(rawBytes) {
  const text = Buffer.isBuffer(rawBytes) ? rawBytes.toString("latin1") : String(rawBytes);
  const result = { bodyText: "", html: "", attachments: [] };

  function walk(partRaw) {
    // 头部块结束于「空行」(LF/LF 或 CRLF/CRLF),之后是 body
    let headRaw, body, sepLen;
    const mBlank = partRaw.match(/\r?\n\r?\n/);
    if (mBlank) {
      const idx = partRaw.indexOf(mBlank[0]);
      headRaw = partRaw.slice(0, idx);
      sepLen = mBlank[0].length;
      body = partRaw.slice(idx + sepLen);
    } else {
      headRaw = partRaw;
      body = "";
    }
    const headers = parseHeaders(headRaw);
    const type = (headers["content-type"] || "text/plain").split(";")[0].trim().toLowerCase();
    const cte = (headers["content-transfer-encoding"] || "7bit").toLowerCase();
    const disp = headers["content-disposition"] || "";

    if (type.startsWith("multipart/")) {
      const boundary = boundaryOf(headers["content-type"]);
      if (boundary) for (const part of splitMultipart(body, boundary)) walk(part);
      return;
    }

    const buf = transferDecode(body, cte);
    if (type.startsWith("text/html")) {
      const s = decodeTextPart(buf, headers["content-type"]);
      if (!result.html) result.html = s;
    } else if (disp.toLowerCase().includes("attachment") || (disp && !type.startsWith("text/"))) {
      const name = fileNameOf(headers["content-disposition"]) || fileNameOf(headers["content-type"]) || `part_${result.attachments.length + 1}`;
      result.attachments.push({ name, size: buf.length, contentType: type, payload: buf });
    } else if (type.startsWith("text/") || type === "") {
      if (!result.bodyText) result.bodyText = decodeTextPart(buf, headers["content-type"]);
    }
    // 内嵌图片等其他类型 v1 跳过
  }

  walk(text);
  if (!result.bodyText && result.html) {
    result.bodyText = result.html
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  const head = parseHeaders(text.split(/\r?\n\r?\n/, 1)[0]);
  if (head["subject"]) result.subject = decodeHeaderWord(head["subject"]);
  if (head["from"]) result.from = decodeHeaderWord(head["from"]);
  if (head["to"]) result.to = decodeHeaderWord(head["to"]);
  if (head["date"]) result.date = head["date"];
  // R8(2026-11-30):回复链路需要原始 Message-ID 与引用链(去掉尖括号外的空白)
  if (head["message-id"]) result.messageId = String(head["message-id"]).trim();
  if (head["in-reply-to"]) result.inReplyTo = String(head["in-reply-to"]).trim();
  if (head["references"]) result.references = String(head["references"]).trim();
  return result;
}

/** 单封邮件附件落盘的默认上限:25 MB(2026-11-30,B9)。
 *  为什么要有:B10 那条已说 archive.mode=full 时原始信明文入 sqlite,真机上单账户
 *  已到 119.9 MB;附件再无限落盘,磁盘只增不减、也没有清理入口。上限按「一封邮件的
 *  附件总量」算,不是单个文件 —— 一封带 30 个 1 MB 图的信同样不该整封铺开。 */
export const MAX_ATTACH_BYTES = 25 * 1024 * 1024;

/** 落盘附件:dir 下按 uid 建子目录;同名同大小视为幂等跳过;超上限整封跳过余下附件。
 *  B14(2026-11-30):原来用 `dir.replace(/[^/\\]*$/, "") + \`uid_${uid}\`` 拼路径 ——
 *  这等于**删掉最后一段**,于是附件落在 attachDir 的父目录(真机:`<profile>/mailbox/uid_4530`),
 *  而 `<profile>/mailbox/attachments/` 根本没被创建。改用 path.join 直接挂子目录。
 *  返回 [{name, path, size, status}],status: written | skipped | rewritten | too-large。 */
export function saveAttachments(attachments, dir, uid, { maxBytes = MAX_ATTACH_BYTES } = {}) {
  const targetDir = path.join(String(dir ?? "."), `uid_${uid}`);
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 0;
  fs.mkdirSync(targetDir, { recursive: true });
  const manifest = [];
  let total = 0;
  for (const att of attachments) {
    const name = sanitizeName(att.name);
    const file = path.join(targetDir, name);
    const payload = att.payload ?? Buffer.alloc(0);
    const size = Number(att.size ?? payload.length ?? 0);
    if (limit > 0 && total + size > limit) {
      // 不写盘,但也报出来:用户需要知道"这封信的附件没落地"而不是以为已保存
      manifest.push({ name: att.name, path: file, size, status: "too-large" });
      continue;
    }
    let status;
    if (fs.existsSync(file)) {
      status = fs.statSync(file).size === payload.length ? "skipped" : "rewritten";
      if (status === "rewritten") fs.writeFileSync(file, payload);
    } else {
      fs.writeFileSync(file, payload);
      status = "written";
    }
    total += size;
    manifest.push({ name: att.name, path: file, size: att.size, status });
  }
  return manifest;
}

// ---- 构建出站 MIME -------------------------------------------------------

function b64Block(buf) {
  return buf.toString("base64")
    .replace(/.{76}/g, (m) => m + "\r\n").trimEnd();
}

export function genMessageId(email) {
  const rand = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const domain = String(email || "").includes("@") ? String(email).split("@")[1] : "mailbox.local";
  return `<${rand}@${domain}>`;
}

function needsEncode(s) { return /[^\x20-\x7e]/.test(s); }
function encodeWord(s) {
  return `=?UTF-8?B?${Buffer.from(String(s), "utf8").toString("base64")}?=`;
}
/** 非 ASCII 头字段值 → RFC 2047 UTF-8 B 词(Subject/From 等);ASCII 原样。 */
function headerWord(s) {
  s = String(s ?? "");
  return needsEncode(s) ? `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=` : s;
}

/** 构造完整 MIME 邮件字节(Buffer)。
 *  params: { from, to[], cc[], bcc[](不进头部), subject, bodyText?, bodyHtml?,
 *           attachments?: [{name, contentType?, payload: Buffer}],
 *           inReplyTo?: string, references?: string }  // R8:回复时喂原始 Message-ID */
export function buildMessage(params) {
  const { from, to = [], cc = [], bcc = [], subject, bodyText = "", bodyHtml, attachments = [],
    inReplyTo, references } = params;
  void bcc; // bcc 只影响 send() 的 RCPT,不进头部
  const head = [
    `From: ${headerWord(from)}`,
    `To: ${to.map(headerWord).join(", ")}`,
    cc.length ? `Cc: ${cc.map(headerWord).join(", ")}` : null,
    `Subject: ${headerWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${genMessageId(from)}`,
    // R8(2026-11-30):这两个头是「同一会话」的唯一凭据。少了它们,对方的 Outlook
    // 会把回信当成新邮件另起一条线程,本地归档也串不起来(只能靠主题猜)。
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : null,
    references ? `References: ${references}` : null,
    "MIME-Version: 1.0",
  ].filter(Boolean).join("\r\n");

  // 有非空 HTML 或附件 → 统一 multipart;否则最简纯文本消息
  const html = bodyHtml?.trim() ? bodyHtml : undefined;
  if (!html && !attachments.length) {
    return Buffer.from(`${head}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Block(Buffer.from(bodyText, "utf8"))}\r\n`, "utf8");
  }

  const boundary = `mbx-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const parts = []; // 每个 part 形如 "--boundary\r\n<headers>\r\n\r\n<body>",最后一个终止符统一收尾

  if (html) {
    const inner = boundary + "-alt";
    const innerParts = [];
    if (bodyText) innerParts.push(
      `--${inner}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Block(Buffer.from(bodyText, "utf8"))}\r\n`);
    innerParts.push(
      `--${inner}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Block(Buffer.from(html, "utf8"))}\r\n` +
      `--${inner}--\r\n`);
    parts.push(`--${boundary}\r\nContent-Type: multipart/alternative; boundary="${inner}"\r\n\r\n${innerParts.join("")}`);
  } else {
    parts.push(`--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Block(Buffer.from(bodyText, "utf8"))}`);
  }

  for (const att of attachments) {
    const rawName = att.name;
    const safeName = sanitizeName(rawName);
    // 非 ASCII 文件名用 RFC 5987 filename*(UTF-8 百分号编码);ASCII 直接引号
    const filenameField = needsEncode(safeName)
      ? `filename*=UTF-8''${encodeURIComponent(safeName)}`
      : `filename="${safeName}"`;
    parts.push(`--${boundary}\r\nContent-Type: ${att.contentType || "application/octet-stream"}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; ${filenameField}\r\n\r\n${b64Block(Buffer.from(att.payload))}`);
  }

  const body = parts.join("\r\n") + `\r\n--${boundary}--\r\n`;
  return Buffer.from(`${head}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${body}`, "utf8");
}
