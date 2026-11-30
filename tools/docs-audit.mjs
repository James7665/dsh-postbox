// tools/docs-audit.mjs —— 文档里的"总断言数/套件数"是否等于真实运行结果。
//
// 为什么单独做一个工具、不放进 test/run.mjs:这条检查必须**先跑完全套**才知道答案,
// 而它自己如果在套件里,就变成了自指(文档要写上一个包含它自己的数字)。所以:
//   - `node test/run.mjs`  → 跑测试;`test/docs.test.mjs` 负责**静态**口径(清单/数量/schema/编码)
//   - `node tools/docs-audit.mjs` → 跑测试 + 比对文档里写的**具体数字**(M6.5 收口用)
//
// 退出码:0 = 文档与真实一致;1 = 有出入(会打印每一处)。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHarness } from "../test/harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
process.chdir(ROOT);

const runSrc = fs.readFileSync(path.join(ROOT, "test", "run.mjs"), "utf8");
const block = /const MODULES = \[([\s\S]*?)\n\];/.exec(runSrc);
const MODULES = [...block[1].matchAll(/"\.\/([\w.-]+\.test\.mjs)"/g)].map((m) => m[1]);

const t0 = Date.now();
let pass = 0;
const failures = [];
for (const mod of MODULES) {
  const m = await import(new URL(`../test/${mod}`, import.meta.url).href);
  const h = createHarness(m.title);
  try { await m.run(h); } catch (e) { h.check(`${m.title} 未抛异常`, false, String(e?.message ?? e)); }
  for (const r of h.results) r.ok ? pass++ : failures.push(`${mod} :: ${r.label} — ${r.extra}`);
}
const failed = failures.length;
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`真实运行:${pass} passed, ${failed} failed / ${MODULES.length} 套件(${secs}s)`);
if (failed) for (const f of failures) console.log(`  FAIL ${f}`);

// ---- 比对文档 ----------------------------------------------------------------
// 文档里会出现很多**历史**数字(M3 阶段 316、复核时 677、M6.0 单轮 739…)。那些是证据链,不能删。
// 所以这里不"扫所有数字",而是钉住每份文档里**唯一的那句当前口径**,逐句用正则取数;
// 另加一条兜底:任何"当前/基线"语境的句子里出现旧基线数字(559/677/739/793/…)= 明确报警。
const CANON = [
  ["README.md", /当前基线[:：]\*\*(\d+) passed \/ \d+ failed\*\*\((\d+) 套件\)/, "当前基线"],
  ["ROADMAP.md", /测试:\*\*(\d+) 断言 \/ (\d+) 套件\*\*/, "头部测试口径"],
];
// 旧基线数字只许出现在带时态标记的历史行里(复核时/当时/勘误/…→…),否则报警
const STALE = /(当前|基线)[^\n]*?\b(559|677|739|793|1467|1475|1487)\b/;
const HISTORICAL = /复核时|当时|勘误|→/;

const docs = new Map(["README.md", "ROADMAP.md"]
  .map((f) => [f, fs.readFileSync(path.join(ROOT, f), "utf8")]));

const problems = [];
for (const [name, re, what] of CANON) {
  const text = docs.get(name);
  const m = re.exec(text);
  if (!m) { problems.push(`${name}: 找不到${what}的声明(${re})`); continue; }
  const [gotAssert, gotSuites] = [Number(m[1]), Number(m[2])];
  if (gotAssert !== pass) problems.push(`${name}(${what}): 写的是 ${gotAssert} 断言,实际 ${pass}`);
  if (gotSuites !== MODULES.length) problems.push(`${name}(${what}): 写的是 ${gotSuites} 套件,实际 ${MODULES.length}`);
  console.log(`  ${name} ${what}: ${gotAssert} 断言 / ${gotSuites} 套件`);
}
// 兜底:当前语境的句子里不许出现旧基线
for (const [name, text] of docs) {
  for (const line of text.split("\n")) {
    if (HISTORICAL.test(line)) continue;
    if (STALE.test(line)) problems.push(`${name}: "当前口径"里出现了旧基线数字 → ${line.trim().slice(0, 90)}`);
  }
}
// 双运行时口径必须写在 ROADMAP 头部(每次都要跑两遍,别让文档只剩一个运行时)
if (!/PATH node.*DSH 宿主 node/.test(docs.get("ROADMAP.md"))) problems.push("ROADMAP.md: 头部缺少『双运行时』口径");

console.log(`\n真实:${pass} 断言 / ${MODULES.length} 套件 / ${failed} 失败`);
if (problems.length) {
  console.log(`\n✗ ${problems.length} 处不一致:`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exit(1);
}
console.log(`\n✓ 文档与真实运行一致(${pass} 断言 / ${MODULES.length} 套件)`);
process.exit(failed === 0 ? 0 : 1);
