// test/docs.test.mjs — 文档一致性护栏(M6.5 收口)。
//
// 为什么值得一条套件:里程碑文档里的"数字"最容易悄悄过期(本文档自己就先后写过
// 559 / 677 / 793 / 1467 / 1475,每次都被人工发现)。这里把**能静态判定**的口径钉住:
//   ① 套件清单:run.mjs ↔ README 逐项对齐(少写一个套件就等于少写一份证据)
//   ② 套件数:README / ROADMAP 写的数字 == run.mjs 里模块数
//   ③ 工具面:README 工具表 ↔ 源码里的 `name: "mailbox_*"`,以及 13(默认)/15(write 开)的口径
//   ④ schema 版本:文档写的 v3 == lib/store.js 的 SCHEMA_VERSION
//   ⑤ 编码:mailbox 下所有 md 必须是 **无 BOM UTF-8**,且不含"UTF-8 被当 CP1252 读"的乱码指纹
//      —— 2026-10-16 真的发生过一次(PowerShell 5.1 的 Get-Content/Set-Content 把四份文档写坏),这条是它的看守。
//
// 不在这里做的:文档里写的**总断言数**是否等于真实运行数 —— 那需要跑完全套才知道,
// 而本套件正在这套里(自指)。它由 `node tools/docs-audit.mjs` 负责(见 ROADMAP M6.5)。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const title = "文档一致性:套件清单/套件数/工具面/schema 版本/编码";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");                 // mailbox/
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const bytes = (...p) => fs.readFileSync(path.join(ROOT, ...p));

/** 从 run.mjs 的 MODULES 数组里取套件文件名。 */
function modulesOfRun(runSrc) {
  const block = /const MODULES = \[([\s\S]*?)\n\];/.exec(runSrc);
  if (!block) return null;
  return [...block[1].matchAll(/"\.\/([\w.-]+\.test\.mjs)"/g)].map((m) => m[1]);
}

/** 从 README 的测试小节里取 `- \`test/xxx.test.mjs\`` 条目。 */
function modulesOfReadme(readmeSrc) {
  return [...readmeSrc.matchAll(/^- `test\/([\w.-]+\.test\.mjs)`/gm)].map((m) => m[1]);
}

/** 源码里所有 `name: "mailbox_xxx"`。 */
function toolNames(src) {
  return [...src.matchAll(/name:\s*"(mailbox_[a-z_]+)"/g)].map((m) => m[1]);
}

/** README 工具表里提到的工具名(只扫表格行,避免正文顺带提及也算)。 */
function toolNamesOfReadme(readmeSrc) {
  return [...readmeSrc.matchAll(/^\| `(mailbox_[a-z_]+)`/gm)].map((m) => m[1]);
}

/** 某个 builder 函数体里的工具名(从 `export function X(` 到下一个 `export function`)。 */
function namesOfBuilder(src, builder) {
  const start = src.indexOf(`export function ${builder}(`);
  if (start < 0) return [];
  const rest = src.slice(start + 1);
  const next = rest.indexOf("\nexport function ");
  return toolNames(next < 0 ? rest : rest.slice(0, next));
}

/** buildWriteTools 组合出来的工具名(默认**不**注册的那两个)。 */
function gatedToolNames(src) {
  const start = src.indexOf("export function buildWriteTools(");
  if (start < 0) return [];
  const body = src.slice(start, src.indexOf("\nexport function ", start + 1));
  const builders = [...body.matchAll(/build(\w+)Tool\(/g)].map((m) => `build${m[1]}Tool`);
  return [...new Set(builders.flatMap((b) => namesOfBuilder(src, b)))];
}

/** CP1252 误读指纹(与 .tmp/scan-mojibake.mjs 同一套)。
 *  这里刻意用 `\u` 转义拼装:本文件自己**不该**含乱码字面量,否则任何乱码扫描都会把它当嫌疑犯。 */
const MOJI = new RegExp([
  "[\\u00c3\\u00c2][\\u0080-\\u00bf\\u2013\\u2014\\u2018\\u2019\\u201c\\u201d\\u2020\\u2022\\u20ac]",
  "\\u00e2\\u20ac", "\\u00e8\\u00ae", "\\u00e5\\u00a4", "\\u00e6\\u2013",
  "\\u00e7\\u0161\\u201e", "\\u00e8\\u00bf", "\\u00e5\\u00b7",
].join("|"));

export async function run(h) {
  const runSrc = read("test", "run.mjs");
  const readme = read("README.md");
  const roadmap = read("ROADMAP.md");
  const storeSrc = read("lib", "store.js");
  const m4Src = read("lib", "tools-m4.js");
  const indexSrc = read("index.js");

  // ---------------------------------------------------------------- ① 套件清单
  const mods = modulesOfRun(runSrc);
  h.check("run.mjs 里能解析出套件清单", Array.isArray(mods) && mods.length > 0, String(mods && mods.length));
  const readmeMods = modulesOfReadme(readme);
  const missingInReadme = mods.filter((m) => !readmeMods.includes(m));
  const extraInReadme = readmeMods.filter((m) => !mods.includes(m));
  h.eq("README 覆盖了 run.mjs 的每个套件", missingInReadme, []);
  h.eq("README 不含 run.mjs 里没有的套件", extraInReadme, []);
  h.eq("README 里没有重复条目", readmeMods.length - new Set(readmeMods).size, 0);

  // 每个套件文件都真实存在(防"文档写了、文件没了")
  const goneFiles = mods.filter((m) => !fs.existsSync(path.join(HERE, m)));
  h.eq("每个套件文件都存在", goneFiles, []);

  // ---------------------------------------------------------------- ② 套件数
  h.eq("README 的套件数与 run.mjs 一致", Number(/\/ (\d+) 个套件/.exec(readme)?.[1]), mods.length);
  h.eq("ROADMAP 的套件数与 run.mjs 一致", Number(/(\d+) 套件/.exec(roadmap)?.[1]), mods.length);
  h.eq("测试计数口径在两份公开文档里都有", [readme, roadmap].filter((t) => /\d+ (个)?断言/.test(t)).length, 2);

  // ---------------------------------------------------------------- ③ 工具面
  const srcNames = [...new Set([...toolNames(indexSrc), ...toolNames(m4Src)])];
  const gated = gatedToolNames(m4Src);
  h.eq("写工具恰好两个(默认不注册)", [...gated].sort(), ["mailbox_mark", "mailbox_move"]);
  h.eq("README 工具表覆盖所有源码工具", srcNames.filter((n) => !toolNamesOfReadme(readme).includes(n)), []);
  h.eq("README 工具表不含源码里没有的工具", toolNamesOfReadme(readme).filter((n) => !srcNames.includes(n)), []);

  const heading = /## 工具\((\d+) 个;`write\.enabled=true` 时 (\d+) 个\)/.exec(readme);
  h.check("README 工具小节标题带两个口径", !!heading, heading?.[0]);
  h.eq("默认工具数 = 源码工具 − 写工具", Number(heading?.[1]), srcNames.length - gated.length);
  h.eq("write 打开后的工具数 = 源码工具", Number(heading?.[2]), srcNames.length);
  h.eq("默认 14 / 开启 16 与实际一致", [Number(heading?.[1]), Number(heading?.[2])], [14, 16]);
  // index.js 自己也记了这个口径
  h.check("index.js 注释/日志与口径一致", indexSrc.includes(String(srcNames.length)) || indexSrc.includes(`${srcNames.length} 个`), "index.js 未见工具数声明");

  // ---------------------------------------------------------------- ④ schema 版本
  const schemaVersion = Number(/SCHEMA_VERSION = (\d+)/.exec(storeSrc)?.[1]);
  h.eq("store.js 的 SCHEMA_VERSION 能解析", Number.isFinite(schemaVersion), true);
  h.check("README 声明的 schema 版本与源码一致", readme.includes(`schema v${schemaVersion}`), `期望 schema v${schemaVersion}`);
  h.check("ROADMAP 声明的 schema 版本与源码一致", roadmap.includes(`schema 版本:v${schemaVersion}`), `期望 schema 版本:v${schemaVersion}`);

  // ---------------------------------------------------------------- ⑤ 编码:无 BOM + 无乱码
  const mds = fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .filter((v, i, a) => a.indexOf(v) === i);
  h.check("mailbox 下至少有这两份公开文档", ["ROADMAP.md", "README.md"].every((f) => mds.includes(f)), mds.join(","));
  h.eq("包内不再带内部运维文档", ["PLAN-M6-config-page.md", "RETIRE-python-outlook-agent.md"].filter((f) => fs.existsSync(path.join(ROOT, f))), []);

  const bomFiles = mds.filter((f) => {
    const b = bytes(f);
    return b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  });
  h.eq("md 文件不带 UTF-8 BOM(Set-Content 的痕迹)", bomFiles, []);

  const mojiFiles = mds.filter((f) => MOJI.test(read(f)));
  h.eq("md 文件没有 CP1252 误读乱码", mojiFiles, []);
  // 检测器自己要准:真的乱码必须抓到,正常中文不能误报(否则这条护栏是摆设)
  h.check("乱码检测器能抓到『已迁移』被打成 CP1252 的样子",
    MOJI.test("\u00e5\u00b7\u00b2\u00e8\u00bf\u0081\u00e7\u00a7\u00bb"), "注入样本未被抓到");
  h.check("乱码检测器不误报正常中文/emoji",
    !MOJI.test("已迁移到宿主配置页 ✅ schema v3 · 🌱") && !MOJI.test("测试计数 1540 / 24 套件"), "正常文本被误报");

  // 文档里引用的相对链接目标真实存在(最容易"写了但没建"的部分)
  const links = [...readme.matchAll(/\]\(\.\/([\w.-]+\.md)\)/g)].map((m) => m[1]);
  h.eq("README 的相对链接都指得到文件", links.filter((f) => !fs.existsSync(path.join(ROOT, f))), []);
  h.eq("README/ROADMAP 不再引用内部运维文档", [readme, roadmap].filter((t) => /PLAN-M6-config-page|RETIRE-python-outlook-agent/.test(t)).length, 0);

  // ---------------------------------------------------------------- ⑦ lib/ 文件清单双向对齐
  // (ROADMAP 的架构树曾经把 tags.js/facts.js 画了半年 —— 那两个文件从来没建过,功能落在 store.js/tools-m4.js)
  const libFiles = fs.readdirSync(path.join(ROOT, "lib")).filter((f) => f.endsWith(".js"));
  const readmeLibs = [...readme.matchAll(/^- `lib\/([\w-]+\.js)`/gm)].map((m) => m[1]);
  h.eq("README 文件清单覆盖 lib/ 下每个文件", libFiles.filter((f) => !readmeLibs.includes(f)), []);
  h.eq("README 列的 lib 文件都真实存在", readmeLibs.filter((f) => !libFiles.includes(f)), []);
  h.eq("ROADMAP 架构树提到 lib/ 下每个文件", libFiles.filter((f) => !roadmap.includes(f)), []);

  // ⑥ 已删除:当初钉的是内部运维文档(PLAN 附录 B / 退役清单)的执行状态。
  // 那两份文档 2026-11-30 已移出包(见 docs/internal/,不参与发布),公开文档里不再有对应断言。
}
