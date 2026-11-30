// 极简测试骨架:零依赖,纯离线。
// 每个 *.test.mjs 导出 { title, run(h) },run.mjs 负责调度与汇总。

export function createHarness(title) {
  const results = [];
  const api = {
    title,
    results,
    /** 基础断言 */
    check(label, ok, extra = "") {
      results.push({ label, ok: !!ok, extra: ok ? "" : extra });
    },
    /** 深比较(JSON 语义) */
    eq(label, got, want) {
      const ok = JSON.stringify(got) === JSON.stringify(want);
      results.push({ label, ok, extra: ok ? "" : `got=${JSON.stringify(got)} want=${JSON.stringify(want)}` });
    },
    /** 断言包含子串 */
    has(label, haystack, needle) {
      const ok = String(haystack).includes(needle);
      results.push({ label, ok, extra: ok ? "" : `未包含 ${JSON.stringify(needle)}: ${String(haystack).slice(0, 120)}` });
    },
    /** 断言不包含(用于"这类写法必须绝迹"的护栏) */
    lacks(label, haystack, needle) {
      const ok = !String(haystack).includes(needle);
      results.push({ label, ok, extra: ok ? "" : `不应出现 ${JSON.stringify(needle)}` });
    },
  };
  return api;
}

/** 汇总打印,返回失败数(供 run.mjs 决定退出码) */
export function report(suites) {
  let pass = 0, fail = 0;
  for (const s of suites) {
    console.log(`\n=== ${s.title} ===`);
    for (const r of s.results) {
      if (r.ok) { pass++; console.log(`  PASS  ${r.label}`); }
      else { fail++; console.log(`  FAIL  ${r.label}${r.extra ? "  — " + r.extra : ""}`); }
    }
  }
  console.log(`\n────────────────────────────────`);
  console.log(`合计:${pass} passed, ${fail} failed`);
  return fail;
}

/** 去掉注释后再做源码护栏检查 —— 否则"注释里提到过坏写法"会被误判为缺陷。
 *  (我们刻意在注释里记录了当年踩的坑,那些字面量不该触发护栏。) */
export function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}
