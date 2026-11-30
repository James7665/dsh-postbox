// modified UTF-7 编解码(M1:中文文件夹名端到端可用)
const { decodeMutf7, encodeMutf7 } = await import("../lib/mutf7.js");

export const title = "modified UTF-7(文件夹名)";

export async function run(h) {
  // 真实抓包:Outlook 的「存档」
  h.eq("解码真实样本 &W1hoYw-", decodeMutf7("&W1hoYw-"), "存档");
  h.eq("编码「存档」", encodeMutf7("存档"), "&W1hoYw-");

  // ASCII 原样透传
  h.eq("ASCII 原样(encode)", encodeMutf7("INBOX"), "INBOX");
  h.eq("ASCII 原样(decode)", decodeMutf7("Sync Issues/Conflicts"), "Sync Issues/Conflicts");
  h.eq("斜杠不受影响", encodeMutf7("Inbox/Projects"), "Inbox/Projects");

  // 字面 & 的转义
  h.eq("字面 & 编成 &-", encodeMutf7("A&B"), "A&-B");
  h.eq("&- 解回 &", decodeMutf7("A&-B"), "A&B");

  // 混合与往返
  const cases = ["Inbox/存档", "存档", "已删除邮件", "審計", "Emoji 📬 文件夹", "A&B/中文"];
  for (const s of cases) {
    h.eq(`往返:${s}`, decodeMutf7(encodeMutf7(s)), s);
  }

  // 非 BMP(代理对)必须按 UTF-16BE 两个码元编码
  const emoji = encodeMutf7("📬");
  h.check("非 BMP 字符被编码(不再是原字面)", !emoji.includes("📬") && emoji.startsWith("&"), emoji);
  h.eq("非 BMP 可解回", decodeMutf7(emoji), "📬");

  // 非法输入不抛
  h.eq("非法段落原样保留", decodeMutf7("&!!!!-"), "&!!!!-");
  h.eq("空值安全", decodeMutf7(null), "");
}
