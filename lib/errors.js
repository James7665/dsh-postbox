// lib/errors.js — 把 IMAP/SMTP/OAuth 的裸错误翻成「用户能照做的一句话」。
//
// 为什么(R4,2026-11-30):以前不管哪种失败,日志与 state.json 里都只有一行
// `A0002 NO: User is authenticated but not connected.` 或 `IMAP 连不上`。用户看到的
// 是「没收到信」,排查要靠猜:到底是网络、令牌过期、被限流,还是文件夹名写错了?
// 这里把已知失败分成六类,每类给一句**可执行的下一步**,并标明能不能重试 ——
// 重试与否直接决定 Watcher 要不要把这轮算进退避(R3)。
//
// 只做分类,不做 IO,不吞错。

/** 分类规则按顺序匹配,先命中先得(顺序有讲究:auth 必须早于 network)。 */
const RULES = [
  {
    kind: "auth",
    retryable: false,
    re: /AUTHENTICATIONFAILED|AUTHENTICATE failed|invalid_grant|invalid_client|AADSTS\d+|User is authenticated but not connected|401 Unauthorized|unauthorized|未授权|令牌|refresh_token/i,
    hint: "授权已失效:先 `mailbox_auth action=device` 重新授权;若反复失效,检查 token 目录权限(0700/0600)与是否有别的实例在同时刷新",
  },
  {
    kind: "throttled",
    retryable: true,
    re: /\[UNAVAILABLE\]|\[LIMIT\]|\[THROTTLED\]|\[SERVERBUSY\]|too many|rate.?limit|429|Server busy|try again later|稍后重试/i,
    hint: "被服务器限流:先降轮询频率/减少监听文件夹(或等退避结束),不要连点重试",
  },
  {
    kind: "folder-missing",
    retryable: false,
    re: /NONEXISTENT|no such mailbox|mailbox (does not exist|not found)|folder not found|没有这个文件夹/i,
    hint: "文件夹不存在:用 `mailbox_folders` 看服务器上的真实名字(大小写敏感,`Junk` 不叫 `Junk Email`)",
  },
  {
    kind: "tls",
    retryable: false,
    re: /certificate|CERT_|self[- ]signed|unable to verify|SSL|TLS|handshake/i,
    hint: "TLS 校验失败:公司网络可能做了中间人,需要在系统里安装公司根证书",
  },
  {
    kind: "provider-quirk",
    retryable: false,
    re: /Command Argument Error|Command Error|BAD (Invalid|Unsupported)|Unrecognized command/i,
    hint: "服务商拒绝了这条命令(多为语法不支持):换保守写法重试,或把这条报错贴进 issue",
  },
  {
    kind: "network",
    retryable: true,
    re: /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket timeout|connection closed by server|network|连不上|超时/i,
    hint: "网络不通或被掐断:检查代理/VPN,工具会自动重试",
  },
];

const FALLBACK = {
  kind: "unknown",
  retryable: true,
  hint: "未识别的错误:把这条原文贴进 issue;工具会按退避自动重试",
};

/** 把任意 throw 出来的东西分类。永远返回 {kind, retryable, hint, message}。 */
export function classifyError(err) {
  const message = String(err?.message ?? err ?? "").slice(0, 300);
  for (const r of RULES) {
    if (r.re.test(message)) return { kind: r.kind, retryable: r.retryable, hint: r.hint, message };
  }
  return { ...FALLBACK, message };
}

/** 给错误挂上分类并补一句提示;原始 message 保留在最前面(便于 grep 原报错)。 */
export function decorate(err, ctx = {}) {
  const info = classifyError(err);
  const where = [ctx.account, ctx.folder].filter(Boolean).join("/");
  const phase = ctx.phase ? `${ctx.phase}: ` : "";
  const e = err instanceof Error ? err : new Error(String(err ?? "unknown error"));
  e.mailbox = { ...info, account: ctx.account ?? null, folder: ctx.folder ?? null, phase: ctx.phase ?? null };
  if (!String(e.message).includes(info.hint)) {
    e.message = `${where ? `[${where}] ` : ""}${phase}${info.message} — ${info.hint}`;
  }
  return e;
}

/** 给日志用的一行摘要(分类 + 一句提示,不带堆栈)。 */
export function describeError(err) {
  const info = classifyError(err);
  return `${info.kind}${info.retryable ? "(可重试)" : "(不可重试)"}: ${info.message} — ${info.hint}`;
}
