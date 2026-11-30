// 日志回归(M2 教训):落盘 / 轮转 / 写失败降级 / tail。全离线。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { createLogger, tailLog } = await import("../lib/log.js");

export const title = "日志(落盘/轮转/降级)";

const HERE = path.dirname(fileURLToPath(import.meta.url));
function tempDir() {
  try { return fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-log-")); }
  catch {
    const p = path.join(HERE, ".tmp-store");
    fs.mkdirSync(p, { recursive: true });
    return fs.mkdtempSync(path.join(p, "l-"));
  }
}

export async function run(h) {
  const dir = tempDir();
  try {
    // ---- 基本写入 + 回显 ----
    const file = path.join(dir, "mailbox.log");
    const echoed = [];
    const lg = createLogger({ file, echo: (lv, line) => echoed.push([lv, line]), now: () => new Date("2026-10-15T01:00:00Z") });
    lg.info("干杯 hello");
    lg.error("boom");
    h.eq("回显两行", echoed.length, 2);
    h.eq("回显级别正确", echoed.map((e) => e[0]), ["info", "error"]);
    const text = fs.readFileSync(file, "utf8");
    h.check("时间戳是本地时间格式(不是 UTC)", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} INFO /m.test(text), JSON.stringify(text));
    h.has("含级别", text, "INFO");
    h.has("含中文内容", text, "干杯 hello");
    h.eq("未降级", lg.broken, false);

    // ---- 轮转 ----
    const rot = path.join(dir, "rot.log");
    const lg2 = createLogger({ file: rot, maxBytes: 100 });
    for (let i = 0; i < 20; i++) lg2.info(`line-${i}-${"x".repeat(20)}`);
    h.check("超上限后产生 .1 备份", fs.existsSync(rot + ".1"));
    h.check("当前文件不会无限增长", fs.statSync(rot).size <= 220, String(fs.statSync(rot).size));

    // ---- 写失败:绝不抛(不能因为日志把主流程搞崩) ----
    const bad = createLogger({ file: path.join(dir, "no\u0000pe", "bad.log") });
    let threw = null;
    try { bad.info("x"); } catch (e) { threw = e; }
    h.eq("写失败不抛异常", threw, null);
    h.eq("标记 broken 降级为只回显", bad.broken, true);

    // ---- tail ----
    const tail = tailLog(rot, { lines: 3 });
    const tailLines = tail.split("\n").filter(Boolean);
    h.check("tail 行数不超过请求值且非空", tailLines.length > 0 && tailLines.length <= 3, String(tailLines.length));
    h.has("tail 含最后写入的那行", tail, "line-19-");
    h.eq("文件不存在时返回空串", tailLog(path.join(dir, "none.log")), "");
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力 */ }
  }
}
