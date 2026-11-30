// test/errors.test.mjs — 错误分类(R4,2026-11-30)
//
// 目标不是"翻译错误",而是**同一类失败永远给出同一个结论**:能不能重试、下一步做什么。
// Watcher 的按账号退避(R3)直接吃这里的 retryable,所以这里的判定必须稳定。

const { classifyError, decorate, describeError } = await import("../lib/errors.js");

export const title = "错误分类(auth/throttled/网络/文件夹/TLS/服务商怪癖)";

const CASES = [
  ["A0002 NO: User is authenticated but not connected.", "auth", false],
  ["refresh 失败 400: {\"error\":\"invalid_grant\"}", "auth", false],
  ["401 Unauthorized", "auth", false],
  ["A0003 NO [UNAVAILABLE] Maximum number of connections", "throttled", true],
  ["NO [LIMIT] Too many requests, rate limit exceeded", "throttled", true],
  ["A0004 NO [NONEXISTENT] Mailbox does not exist", "folder-missing", false],
  ["Error: unable to verify the first certificate", "tls", false],
  ["A0005 BAD Command Argument Error. 11", "provider-quirk", false],
  ["connect ETIMEDOUT 52.97.1.2:993", "network", true],
  ["socket timeout", "network", true],
];

export async function run(h) {
  for (const [msg, kind, retryable] of CASES) {
    const got = classifyError(new Error(msg));
    h.eq(`分类:${msg.slice(0, 28)}`, got.kind, kind);
    h.eq(`可重试性:${msg.slice(0, 20)}`, got.retryable, retryable);
  }

  h.eq("未知错误兜底为 unknown 且可重试", classifyError(new Error("???"))?.kind, "unknown");
  h.eq("未知错误仍然可重试(不静默停泊账号)", classifyError(new Error("???"))?.retryable, true);
  h.check("每条都有可执行提示", CASES.every(([m]) => (classifyError(new Error(m)).hint ?? "").length > 8));
  h.eq("非 Error 输入也能分类", classifyError("ETIMEDOUT").kind, "network");
  h.eq("null 输入不炸", classifyError(null).kind, "unknown");

  // decorate:保留原文、补上位置与提示、挂结构化字段
  const wrapped = decorate(new Error("A0002 NO: User is authenticated but not connected."), {
    account: "a@x.com", folder: "Inbox", phase: "connect",
  });
  h.has("原文保留在最前面(便于 grep)", wrapped.message, "A0002 NO");
  h.has("带上账号/文件夹", wrapped.message, "a@x.com/Inbox");
  h.has("带上阶段", wrapped.message, "connect:");
  h.has("附一句可执行提示", wrapped.message, "mailbox_auth");
  h.eq("结构化字段:kind", wrapped.mailbox?.kind, "auth");
  h.eq("结构化字段:retryable", wrapped.mailbox?.retryable, false);
  h.eq("结构化字段:account", wrapped.mailbox?.account, "a@x.com");
  h.check("decorate 幂等(第二次不再重复追加提示)",
    (() => { const once = wrapped.message; const twice = decorate(wrapped).message; return twice === once; })());

  const line = describeError(new Error("NO [LIMIT] slow down"));
  h.has("describeError 标出类别", line, "throttled");
  h.has("describeError 标出可重试", line, "(可重试)");
}
