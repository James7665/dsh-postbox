// lib/log.js — 插件自己的日志(零依赖)。
//
// 为什么需要:插件的 console 输出落在 host 进程的 stdout,桌面版默认**没有落盘**
// (AppData\Roaming\@deepseek-ai\dsh-desktop\logs 里只有崩溃日志)。没有日志文件,
// 出问题只能靠猜 —— M2 首次真机启动就吃了这个亏。
//
// 设计:双通道 —— ① 回显给宿主(console / cordis ctx.logger 由调用方接);
// ② 追加写 <dataDir>/mailbox.log,超过上限自动轮转成 mailbox.log.1。
// 写文件失败绝不影响主流程(标记 broken 后静默降级)。

import fs from "node:fs";
import path from "node:path";

const LEVELS = new Set(["error", "warn", "info", "debug"]);
const DEFAULT_MAX_BYTES = 512 * 1024;

export function createLogger({ file = null, maxBytes = DEFAULT_MAX_BYTES, echo = null, now = () => new Date() } = {}) {
  let broken = false;

  // 用**本地时间**记日志:toISOString() 是 UTC,+08:00 的用户会看到差 8 小时的时间戳(实测被问过)
  const stamp = () => {
    const d = now();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const line = (level, msg) => `${stamp()} ${String(level).toUpperCase().padEnd(5)} ${msg}\n`;

  const rotateIfNeeded = () => {
    if (!file || !maxBytes) return;
    try {
      if (fs.statSync(file).size < maxBytes) return;
      const bak = file + ".1";
      try { fs.rmSync(bak, { force: true }); } catch { /* 覆盖旧备份 */ }
      fs.renameSync(file, bak);
    } catch { /* 文件不存在等,直接继续 */ }
  };

  const write = (level, msg) => {
    const lv = LEVELS.has(level) ? level : "info";
    const text = line(lv, String(msg));
    if (typeof echo === "function") { try { echo(lv, text.trimEnd()); } catch { /* 回显失败不影响 */ } }
    if (file && !broken) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        rotateIfNeeded();
        fs.appendFileSync(file, text);
      } catch { broken = true; }   // 磁盘/权限问题:降级为只回显
    }
  };

  return {
    filePath: file,
    get broken() { return broken; },
    log: write,
    error: (m) => write("error", m),
    warn: (m) => write("warn", m),
    info: (m) => write("info", m),
    debug: (m) => write("debug", m),
  };
}

/** 读日志尾部(供未来配置页/工具展示)。最多读 maxBytes 字节,避免整文件载入。 */
export function tailLog(file, { lines = 50, maxBytes = 128 * 1024 } = {}) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}
