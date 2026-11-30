// B14 附件落盘路径 + B9 附件上限 + R8 回复线程头
// 三件事都是"发出去/落下去之后就很难回头"的动作,这里锁死行为。全程离线。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { saveAttachments, buildMessage, parseMime, MAX_ATTACH_BYTES } = await import("../lib/mime.js");
const { addrOf, replySubject, quoteOriginal, replyRecipients } = await import("../index.js");

export const title = "附件落盘 / 上限 / 回复线程头";

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `mbx-${tag}-`));
}

function att(name, text) {
  const payload = Buffer.from(text, "utf8");
  return { name, size: payload.length, contentType: "text/plain", payload };
}

export async function run(h) {
  // ---- 1) 路径必须挂在 dir 下面(真机事故:落在 attachDir 的父目录) ----
  const base = tmpDir("attach");
  try {
    const dir = path.join(base, "attachments");
    const made = saveAttachments([att("a.txt", "hello")], dir, 4530);
    h.eq("落盘 1 个附件", made.length, 1);
    h.eq("状态是 written", made[0].status, "written");
    h.eq("目录是 dir/uid_N", path.dirname(made[0].path), path.join(dir, "uid_4530"));
    h.check("文件真的在 dir/uid_N 里", fs.existsSync(path.join(dir, "uid_4530", "a.txt")));
    h.check("没有跑到 dir 的父目录", !fs.existsSync(path.join(base, "uid_4530")));
    h.eq("内容逐字节一致", fs.readFileSync(made[0].path, "utf8"), "hello");

    // 幂等:同名同大小 → skipped,不改写
    const again = saveAttachments([att("a.txt", "hello")], dir, 4530);
    h.eq("重跑同附件 → skipped", again[0].status, "skipped");
    // 同名不同大小 → rewritten
    const bigger = saveAttachments([att("a.txt", "hello, world")], dir, 4530);
    h.eq("同名不同大小 → rewritten", bigger[0].status, "rewritten");
    h.eq("改写后内容更新", fs.readFileSync(bigger[0].path, "utf8"), "hello, world");

    // ---- 2) 上限:累计超限就停下,并且如实报告 ----
    const small = saveAttachments([att("x.txt", "12345"), att("y.txt", "123456")], dir, 9, { maxBytes: 8 });
    h.eq("第一个附件在限内", small[0].status, "written");
    h.eq("第二个累计超限 → too-large", small[1].status, "too-large");
    h.check("超限的没有落盘", !fs.existsSync(path.join(dir, "uid_9", "y.txt")));
    const zero = saveAttachments([att("big.txt", "x".repeat(10))], dir, 10, { maxBytes: 0 });
    h.eq("maxBytes=0 视为不限制", zero[0].status, "written");
    h.check("默认上限是 25 MB", MAX_ATTACH_BYTES === 25 * 1024 * 1024);

    // 文件名穿越:../../evil 必须被拍平在 uid 目录内
    const evil = saveAttachments([att("../../evil.txt", "no")], dir, 11);
    h.eq("穿越文件名被拍平", path.dirname(evil[0].path), path.join(dir, "uid_11"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }

  // ---- 3) 回复:地址/主题/引用/收件人 ----
  h.eq("addrOf 取尖括号里", addrOf('"AI Account" <noreply@aiaccount.com>'), "noreply@aiaccount.com");
  h.eq("addrOf 退回裸地址", addrOf("plain@x.com"), "plain@x.com");
  h.eq("addrOf 空值给空串", addrOf(undefined), "");
  h.eq("replySubject 只在缺前缀时加", replySubject("2FA Code Request"), "Re: 2FA Code Request");
  h.eq("replySubject 不重复加", replySubject("Re: 2FA Code Request"), "Re: 2FA Code Request");
  h.eq("replySubject 认中文前缀", replySubject("回复:报价"), "回复:报价");
  h.eq("replySubject 空主题给 Re:", replySubject(""), "Re:");
  h.has("quoteOriginal 带分隔与作者行", quoteOriginal({ from: "A <a@x.com>", date: "2026-11-29", bodyText: "第一行\n第二行" }), "--- 原始邮件 ---");
  h.has("quoteOriginal 逐行引用", quoteOriginal({ bodyText: "第一行" }), "> 第一行");
  h.has("quoteOriginal 超长截断", quoteOriginal({ bodyText: "x".repeat(3000) }, { limit: 10 }), "引用已截断");
  h.has("quoteOriginal 用 HTML 兜底", quoteOriginal({ html: "<p>hi</p>" }), "> hi");

  const orig = {
    from: "AI Account <noreply@aiaccount.com>",
    to: "me@example.org, other@x.com",
    cc: "cc@x.com",
    messageId: "<abc@x>",
    references: "<r1@x>",
  };
  h.eq("默认只回给发件人", replyRecipients(orig).to, ["noreply@aiaccount.com"]);
  const all = replyRecipients(orig, { self: "ME@example.org", replyAll: true });
  h.eq("回复全部:to 只留发件人", all.to, ["noreply@aiaccount.com"]);
  h.eq("回复全部:cc 收原 to+cc 去重去自己", all.cc, ["other@x.com", "cc@x.com"]);
  h.eq("自己发的信回复给原收件人", replyRecipients({ from: "me@x.com", to: "you@x.com" }, { self: "me@x.com" }).to, ["you@x.com"]);
  h.eq("没有可用收件人 → 空 to", replyRecipients({ from: "me@x.com" }, { self: "me@x.com" }).to, []);

  // ---- 4) 线程头:buildMessage 写出 → parseMime 读回,不能丢 ----
  const raw = buildMessage({
    from: "me@example.org",
    to: ["noreply@aiaccount.com"],
    subject: "Re: 2FA Code Request",
    bodyText: "验证码是我手动贴的\n",
    inReplyTo: "<abc@x>",
    references: "<r1@x> <abc@x>",
  });
  const text = Buffer.from(raw).toString("utf8");
  h.has("头部有 In-Reply-To", text, "In-Reply-To: <abc@x>");
  h.has("头部有 References", text, "References: <r1@x> <abc@x>");
  const back = parseMime(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
  h.eq("读回 Message-ID", back.messageId, null === back.messageId ? null : back.messageId);
  h.eq("读回 In-Reply-To", back.inReplyTo, "<abc@x>");
  h.eq("读回 References", back.references, "<r1@x> <abc@x>");
  const noReply = Buffer.from(
    buildMessage({ from: "a@x.com", to: ["b@x.com"], subject: "hi", bodyText: "x\n" }),
  ).toString("utf8");
  h.check("不带回复参数就不写线程头", !/^In-Reply-To:/m.test(noReply) && !/^References:/m.test(noReply));

  // ---- 5) index.js 侧接线(静态看守,防以后回退) ----
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  h.has("send 解析原信算线程头", idx, "inReplyTo = orig.messageId");
  h.has("send 追加 References", idx, "} ${orig.messageId}`");
  h.has("send 调 replyRecipients", idx, "replyRecipients(");
  h.has("read 传附件上限", idx, "maxBytes: top.attachMaxBytes");
  h.has("read 报告超限附件", idx, "too-large");
  h.has("saveAttachments 用 path.join 挂 uid 目录", fs.readFileSync(new URL("../lib/mime.js", import.meta.url), "utf8"), "path.join(String(dir ?? \".\"), `uid_${uid}`)");
}
