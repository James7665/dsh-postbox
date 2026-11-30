// test/proto-smtp.test.mjs — 真实 SMTP 线协议测试(R2,2026-11-29)
//
// 与 smtp-guards.test.mjs 的区别:那边桩掉 sendMail 只测调用方;这里让 sendMail
// 对着进程内真实服务器把 EHLO/STARTTLS/EHLO/AUTH/MAIL/RCPT/DATA/QUIT 走一遍,
// 断言的是**线上真的发了什么字节**。

import fs from "node:fs";
import { startFakeSmtp, decodeXoauth2, plainStartTlsConnector } from "./support/fake-smtp.mjs";

const { sendMail, setTlsConnectorForTest } = await import("../lib/smtp.js");

export const title = "SMTP 线协议(EHLO/STARTTLS/XOAUTH2/DATA 点填充)";

const USER = "me@example.org";
const TOKEN = "test-token-abc";

/** 一封含各种坑的信:行首句点、域名里的点、中文、非 ASCII 字节。 */
function sampleMime() {
  return [
    "From: me@example.org",
    "To: peer@example.org",
    "Subject: =?UTF-8?B?5rWL6K+V?=",
    "Message-ID: <mx1@outlook.com>",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "看这个域名 example.com 里的句点不能被双写。",
    ".hidden line starts with a dot",
    "结尾",
  ].join("\r\n");
}

export async function run(h) {
  // ---- 1. 正常一封信:命令序列、凭据、正文逐字节 ----
  {
    const srv = await startFakeSmtp();
    setTlsConnectorForTest(plainStartTlsConnector());
    const raw = sampleMime();
    const sent = await sendMail({
      user: USER,
      token: TOKEN,
      host: "127.0.0.1",
      port: srv.port,
      to: ["peer@example.org", "peer@example.org"],
      cc: ["cc@example.com"],
      bcc: ["bcc@example.com"],
      rawMime: raw,
    });

    const cmds = srv.state.commands;
    h.check("连上就发 EHLO", cmds[0].startsWith("EHLO "), cmds[0]);
    h.eq("EHLO 发了两次(STARTTLS 前后各一次)", cmds.filter((c) => /^EHLO /i.test(c)).length, 2);
    h.check("发了 STARTTLS", cmds.includes("STARTTLS"), "STARTTLS 必须在认证之前");
    h.check("STARTTLS 在 AUTH 之前", cmds.indexOf("STARTTLS") < cmds.indexOf("AUTH XOAUTH2"));
    h.check("AUTH 不带内联凭据(走 334 挑战)", cmds.includes("AUTH XOAUTH2") && !cmds.some((c) => /^AUTH XOAUTH2 \S/.test(c)), "内联 SASL-IR 也合法,但本项目走 334");
    h.lacks("命令行里绝不出现 token", cmds.join("\n"), TOKEN);

    h.eq("XOAUTH2 解出的用户名对", srv.state.auth?.user, USER);
    h.eq("XOAUTH2 解出的 token 对", srv.state.auth?.token, TOKEN);

    h.has("MAIL FROM 是自己的地址", cmds.find((c) => /^MAIL FROM/i.test(c)) ?? "", USER);
    h.eq("RCPT 三个(to 去重 + cc + bcc)", srv.state.mails[0].rcpts.length, 3);
    h.check("bcc 只进信封、不进正文", !srv.state.mails[0].raw.includes("bcc@example.com"), "BCC 不能出现在 DATA 里");
    h.eq("最后一条命令是 QUIT", cmds[cmds.length - 1], "QUIT");
    h.eq("sendMail 返回 accepted=3", sent.accepted, 3);

    // 正文:CRLF 归一 + 只对行首句点做点填充
    const got = srv.state.mails[0].raw;
    const expected = raw.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    h.eq("DATA 正文与期望逐字节一致", got, expected);
    h.has("行首句点被双写(点填充)", got, "\r\n..hidden line");
    h.lacks("域名里的句点没有被双写", got, "example..com");
    h.has("中文按 utf8 原样传", got, "看这个域名");

    await new Promise((res) => setTimeout(res, 50));
    await srv.close();
  }

  // ---- 2. QUIT 回 500 也算投递成功(Exchange 实测行为) ----
  {
    const srv = await startFakeSmtp({ quitReply: "500 5.3.3 Unrecognized command 'unknown'" });
    setTlsConnectorForTest(plainStartTlsConnector());
    let err = null;
    try {
      await sendMail({
        user: USER, token: TOKEN, host: "127.0.0.1", port: srv.port,
        to: ["peer@example.org"], rawMime: sampleMime(),
      });
    } catch (e) { err = e; }
    h.eq("QUIT 被回 500 不报错(邮件已投递)", err, null);
    h.eq("服务器确实收到了整封信", srv.state.mails[0]?.raw?.includes("example.com"), true);
    await new Promise((res) => setTimeout(res, 50));
    await srv.close();
  }

  // ---- 3. 解码器自身 ---- 
  {
    const b64 = Buffer.from(`user=u@x\u0001auth=Bearer t0k\u0001\u0001`).toString("base64");
    h.eq("decodeXoauth2 解用户名", decodeXoauth2(b64)?.user, "u@x");
    h.eq("decodeXoauth2 解 token", decodeXoauth2(b64)?.token, "t0k");
    h.eq("非法 base64 返回 null", decodeXoauth2("!!!not-base64!!!"), null);
  }

  // ---- 4. 生产连接器也要透传参数(同 imap.js 的事故,一并看守) ----
  {
    const src = fs.readFileSync(new URL("../lib/smtp.js", import.meta.url), "utf8");
    h.check("默认 TLS 连接器透传 opts/cb", /tls\.connect\(opts, cb\)/.test(src), src.slice(0, 300));
  }

  setTlsConnectorForTest(null); // 还原生产连接器,避免污染其它套件
}
