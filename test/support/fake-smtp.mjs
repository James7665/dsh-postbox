// test/support/fake-smtp.mjs — 进程内**真实** SMTP 服务器(明文 TCP)。
//
// 为什么要有它(R2,2026-11-29):之前的 smtp 测试全是「桩掉 sendMail」,等于只测了
// 调用方;而真正出过错的地方都在**线协议**上(DATA 的点填充把 example.com 写成
// example..com、AUTH 写成 `AUTH XOAUTH2 *` 被服务器当成取消、QUIT 回 500 被误判
// 投递失败导致重复发送)。这些只有让客户端真的说一遍协议才抓得住。
//
// 用法:测试里先 `setTlsConnectorForTest(...)` 把 STARTTLS 变成「复用明文 socket」,
// 再连这个服务器;它能完整走 EHLO → STARTTLS → EHLO → AUTH XOAUTH2 → MAIL/RCPT →
// DATA → QUIT,并把收到的每一条命令行、每一个解码后的凭据、每一封信的原始字节
// 都记下来供断言。

import net from "node:net";

/** 启动假 SMTP 服务器;返回 { port, state, close }。 */
export function startFakeSmtp({ host = "127.0.0.1", quitReply = "221 2.0.0 bye" } = {}) {
  const state = {
    commands: [],   // 收到的命令行(不含 DATA 正文)
    mails: [],      // [{ mailFrom, rcpts[], raw }]
    auth: null,     // { user, token } 解出来的 XOAUTH2
    greeted: false,
    startTls: 0,
  };

  const server = net.createServer((sock) => {
    let buf = "";    let mode = "line";       // line | data
    let awaitingAuth = false;
    sock.setEncoding("utf8");
    sock.on("error", () => { /* 客户端断开是常态,别让测试进程炸掉 */ });
    sock.write("220 fake.local ESMTP ready\r\n");
    state.greeted = true;

    const reply = (...lines) => {
      for (let i = 0; i < lines.length - 1; i += 1) sock.write(`${lines[i]}\r\n`);
      sock.write(`${lines[lines.length - 1]}\r\n`);
    };

    sock.on("data", (chunk) => {
      buf += chunk;
      for (;;) {
        if (mode === "data") {
          // DATA 段以 CRLF.CRLF 结束;正文里的句点已在客户端做过 dot-stuffing,
          // 所以不会出现真假难辨的「单独一行 .」
          const end = buf.indexOf("\r\n.\r\n");
          if (end === -1) return;
          const raw = buf.slice(0, end);
          buf = buf.slice(end + 5);
          const mail = state.mails[state.mails.length - 1];
          if (mail) mail.raw = raw;
          mode = "line";
          reply("250 2.0.0 queued as FAKE1");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl === -1) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (!line) continue; // DATA 收尾后客户端可能多送一个空行,忽略
        state.commands.push(line);
        handle(line);
      }
    });

    function handle(line) {
      if (awaitingAuth) {
        awaitingAuth = false;
        state.auth = decodeXoauth2(line);
        reply("235 2.7.0 Authentication successful");
        return;
      }
      if (/^EHLO\s/i.test(line) || /^HELO\s/i.test(line)) {
        // STARTTLS 前的 EHLO 通告能力;STARTTLS 后再一次 EHLO 只回 AUTH
        reply(
          "250-fake.local",
          "250-SIZE 35882577",
          state.startTls ? "250 AUTH XOAUTH2" : "250-STARTTLS",
          ...(state.startTls ? [] : ["250 AUTH XOAUTH2"]),
        );
        return;
      }
      if (/^STARTTLS$/i.test(line)) {
        state.startTls += 1;
        reply("220 2.0.0 Ready to start TLS");
        return;
      }
      if (/^AUTH XOAUTH2$/i.test(line)) {
        // 服务器先回 334 挑战,客户端再单独发一行 base64 —— 这是本项目的选择,
        // 写成内联 `AUTH XOAUTH2 <base64>`(SASL-IR)也合法,但 `*` 绝不合法。
        awaitingAuth = true;
        reply("334 ");
        return;
      }
      if (/^MAIL FROM:/i.test(line)) {
        state.mails.push({ mailFrom: line, rcpts: [], raw: null });
        reply("250 2.1.0 Ok");
        return;
      }
      if (/^RCPT TO:/i.test(line)) {
        const mail = state.mails[state.mails.length - 1];
        if (mail) mail.rcpts.push(line.replace(/^RCPT TO:/i, "").trim());
        reply("250 2.1.5 Ok");
        return;
      }
      if (/^DATA$/i.test(line)) {
        mode = "data";
        reply("354 End data with <CR><LF>.<CR><LF>");
        return;
      }
      if (/^QUIT$/i.test(line)) {
        reply(quitReply);
        try { sock.end(); } catch { /* 已断 */ }
        return;
      }
      if (/^RSET$/i.test(line)) { reply("250 2.0.0 Ok"); return; }
      reply("500 5.5.2 Unrecognized command");
    }
  });

  return new Promise((resolve) => {
    server.listen(0, host, () => {
      resolve({
        port: server.address().port,
        state,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

/** `user=<x>\x01auth=Bearer <y>\x01\x01` → { user, token }。解不开返回 null。 */
export function decodeXoauth2(b64) {
  try {
    const text = Buffer.from(String(b64 ?? "").trim(), "base64").toString("utf8");
    const m = text.match(/^user=(.*)\u0001auth=Bearer (.*)\u0001\u0001$/s);
    return m ? { user: m[1], token: m[2] } : null;
  } catch { return null; }
}

/** 测试用连接器:把 STARTTLS 变成「继续用这条明文 socket」,并补发 secureConnect。
 *  必须先摘掉明文 socket 上已有的 data 监听器 —— 真实 TLS 接管后,底层 socket 的
 *  data 事件不会再冒出来(由 TLS 层消化);不摘就会同一条响应被喂进 reader 两次。 */
export function plainStartTlsConnector() {
  return (opts) => {
    const sock = opts?.socket;
    sock?.removeAllListeners?.("data");
    setImmediate(() => {
      try { sock.emit("secureConnect"); } catch { /* 已关 */ }
    });
    return sock;
  };
}
