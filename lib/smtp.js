// lib/smtp.js — 纯 Node SMTP:587 端口 STARTTLS + AUTH XOAUTH2。
// 主服务器连上/认证失败时由调用方换备服务器重试。

import net from "node:net";
import tls from "node:tls";

const XOAUTH2_B64 = (user, token) =>
  Buffer.from(`user=${user}\u0001auth=Bearer ${token}\u0001\u0001`).toString("base64");

/** STARTTLS 用的 TLS 连接器:默认 `tls.connect`,测试里换成「复用明文 socket」就能对
 *  进程内**明文假服务器**跑完整的 EHLO/AUTH/MAIL/DATA 对话(R2,2026-11-29)。 */
let tlsConnector = (opts, cb) => tls.connect(opts, cb);
export function setTlsConnectorForTest(fn) {
  tlsConnector = typeof fn === "function" ? fn : (opts, cb) => tls.connect(opts, cb);
}

/** 状态机:逐行缓冲,识别多行响应(码+连字符 → 继续;空格 → 终止)。 */
function createReader() {
  let pending = []; // 未完成的多行响应 { code, lines }
  let queue = [];   // 已完成响应
  let notify = null; // resolve 等待者

  return {
    feed(chunk) {
      pending = pending.concat(String(chunk).split(/\r?\n/));
      let acc = null;
      while (pending.length) {
        const line = pending.shift();
        if (!line.trim()) continue;
        const m = line.match(/^(\d{3})([ -])([\s\S]*)$/);
        if (!m) continue;
        const [ , code, sep, rest ] = m;
        if (sep === "-") {
          acc = acc ? acc : { code, lines: [] };
          acc.lines.push(rest);
          continue;
        }
        if (acc) {
          acc.lines.push(rest);
          queue.push(acc); acc = null;
        } else {
          queue.push({ code, lines: [rest] });
        }
      }
      while (notify && queue.length) {
        const r = notify; notify = null;
        r(queue.shift());
      }
    },
    next() {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((res) => { notify = res; });
    },
  };
}

class SmtpClient {
  constructor(host, port = 587) {
    this.host = host;
    this.port = port;
    this.sock = null;
    this.reader = createReader();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect({ host: this.host, port: this.port });
      this.sock.setEncoding("utf8");
      this.sock.setTimeout(30_000, () => this.sock.destroy(new Error("smtp socket timeout")));
      this.sock.on("data", (d) => this.reader.feed(d));
      this.sock.on("error", reject);
      this.sock.on("connect", async () => {
        try {
          const greeting = await this.reader.next();
          if (greeting.code !== "220") reject(new Error(`smtp greeting ${greeting.code}: ${greeting.lines[0]}`));
          else resolve();
        } catch (e) { reject(e); }
      });
    });
  }

  /** 发一条命令,等一个响应;期望码(百位)。 */
  cmd(line, expectCode) {
    this.sock.write(line + "\r\n");
    return this.reader.next().then((resp) => {
      if (expectCode && !resp.code.startsWith(expectCode)) {
        throw new Error(`smtp ${resp.code} (expect ${expectCode}xx): ${resp.lines.join(" | ")}`);
      }
      return resp;
    });
  }

  starttls() {
    return new Promise((resolve, reject) => {
      const plain = this.sock;
      const secure = tlsConnector({ socket: plain, servername: this.host });
      secure.setTimeout(30_000, () => secure.destroy(new Error("smtp tls timeout")));
      secure.on("error", reject);
      secure.on("secureConnect", () => {
        this.sock = secure;
        this.reader = createReader();
        secure.setEncoding("utf8");
        secure.on("data", (d) => this.reader.feed(d));
        resolve();
      });
    });
  }

  close() {
    try { this.sock?.end(); } catch {}
    try { this.sock?.destroy(); } catch {}
  }
}

/**
 * 发一封。options: { host, port, user, token, to, cc, bcc, rawMime }
 * 握手: EHLO → STARTTLS → EHLO → AUTH XOAUTH2(334 → base64 凭证 → 235)。
 * DATA 段: CRLF 归一化 + 句点转义(行首 "."→"..")+ "\r\n.\r\n"。
 * 返回 { server, accepted }。认证/连接失败时调用方换备服务器重试。
 */
export async function sendMail({ user, token, host, port, to = [], cc = [], bcc = [], rawMime }) {
  const rcpts = [...new Set([...to, ...cc, ...(bcc || [])])];
  if (!rcpts.length) throw new Error("sendMail: 收件人为空(to/cc/bcc)");
  const client = new SmtpClient(host, port);
  try {
    await client.connect();
    await client.cmd("EHLO mail.local", "2");
    await client.cmd("STARTTLS", "2");
    await client.starttls();
    await client.cmd("EHLO mail.local", "2");
    // AUTH 的初始响应有两条合法路子:留空走 334 挑战(这里),或内联
    // AUTH XOAUTH2 <base64>(SASL-IR)。**绝不能写成 "AUTH XOAUTH2 *"** ——
    // "*" 是 SMTP 的「取消认证」记号,服务器会直接回
    // 501 5.5.4 Authentication cancelled(实测踩过这个坑)。
    await client.cmd("AUTH XOAUTH2", "3");
    await client.cmd(XOAUTH2_B64(user, token), "2");
    await client.cmd(`MAIL FROM:<${user}>`, "2");
    for (const addr of rcpts) await client.cmd(`RCPT TO:<${addr}>`, "2");
    await client.cmd("DATA", "3");
    // 点填充(dot-stuffing)只对「行首」的 "." 生效(/^\./gm)。
    // 之前写成 /(?<!\.)\./ 会把正文里所有句点都翻倍 —— "example.com" 变成
    // "example..com",整封信内容损坏(URL、域名、小数全中招)。
    await client.cmd(rawMime.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..") + "\r\n.\r\n", "2");
    // QUIT 的响应不可信:实测 Exchange 在收下整封信(250)之后,会对 QUIT 回
    // "500 5.3.3 Unrecognized command 'unknown'"。此时邮件**已经投递成功**,
    // 绝不能因此报错 —— 否则调用方会换备用服务器重发,造成重复投递(实测重复了两封)。
    try { await client.cmd("QUIT", "2"); } catch { /* 邮件已投递,忽略收尾错误 */ }
    return { server: host, accepted: rcpts.length };
  } catch (err) {
    client.close();
    throw err;
  }
}
