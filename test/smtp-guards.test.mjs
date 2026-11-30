// SMTP 护栏(缺陷 #10 AUTH 星号 / #11 点填充正则 / #12 QUIT 收尾假失败)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { stripComments } from "./harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(HERE, "..", "lib", "smtp.js"), "utf8");
// 注释里记录了当年踩的三个坑,护栏只看可执行代码
const CODE = stripComments(SRC);

export const title = "SMTP 护栏(AUTH / 点填充 / QUIT)";

export async function run(h) {
  // ---- 缺陷 #10:`*` 是 SMTP 的取消认证记号 → 必须绝迹 ----
  h.lacks("代码里不含 'AUTH XOAUTH2 *'(取消记号)", CODE, "AUTH XOAUTH2 *");
  h.has("AUTH 走留空挑战形式", CODE, 'await client.cmd("AUTH XOAUTH2", "3")');

  // ---- 缺陷 #11:点填充只能作用于行首 ----
  h.lacks("不含错误的全局点填充正则", CODE, "(?<!\\.)\\.");
  h.has("使用行首点填充 /^\\./gm", CODE, "/^\\./gm");
  // 语义规格(独立复现,作为意图文档)
  const stuff = (s) => s.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
  h.eq("行首句点被填充", stuff("a\n.b\n"), "a\r\n..b\r\n");
  h.eq("正文里的句点不被翻倍", stuff("example.com 与 https://a.b\n"), "example.com 与 https://a.b\r\n");

  // ---- 缺陷 #12:QUIT 的 500 不得导致"假失败 + 换服重发" ----
  h.has("QUIT 被 try/catch 包住", SRC, 'try { await client.cmd("QUIT", "2"); } catch');
}
