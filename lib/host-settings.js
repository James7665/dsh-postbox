// lib/host-settings.js — M6.1:把「运行时设置」的真相交给**宿主配置页**(volatile 节点)。
//
// 背景(为什么要这一层):
//   M3.3 自己造了 `<dataDir>/settings.json` 当用户层。M6.0 真机上了宿主配置页之后,
//   同一个字段有了**两个**可写入口 ⇒ 「页面里改了 70,工具 status 显示 60」这种双真相。
//   D15 定案:宿主配置页是唯一真相,settings.json 降级为「一次性迁移源 + 无 settings 服务时的兜底」。
//
// 宿主契约(0.2.0-rc.2 实测,dsh-settings/lib/index.js:406-537):
//   * `describe()`           → 每行一个 descriptor:`{ ns, revision, value, base, user, schema, … }`
//   * `update(ns, patch)`    → patch 是**表单形状**的增量合并:`{ [volatileKey]: { … } }`
//   * `replace(ns, section)` → 以「部署层 base」为底,套上 section ⇒ 传 `{}` 即**清空用户覆盖**
//   * 冲突 → 抛 `SettingsConflictError`(名字/消息里带 revision/conflict)
//
// 三个必须记住的细节(踩过才写在这里):
//   ① 写入形状的**第一段是 volatile 节点名 `runtime`**,不是命名空间 `mailbox`
//      (write() 里 `change(projectForm(form, raw), …)`,M6.0 首版卡片就死在这一条)。
//   ② `update` 只做**深合并**,数组是整体替换(mergeLayers 对非 plain object 直接 return over)
//      ⇒ 传 `notify.filter.skip` 必须给完整数组,不能给单个元素。
//   ③ `replace(ns, {})` 的结果是**部署层 base**,不是「删掉所有键」——
//      所以 reset 的正确实现是 replace 空 section(见 reset())。

import fs from "node:fs";
import { SETTINGS_FIELDS } from "./settings.js";

/** 宿主里本插件的命名空间 = Loader 行 id(cordis.patch.yml 那行的 `id: mailbox`)。 */
export const MAILBOX_NS = "mailbox";
/** Config 里那个**恰好一个** volatile 节点的名字,也是写入路径的第一段。 */
export const VOLATILE_KEY = "runtime";
/** 迁移后旧文件的改名后缀(留档,不删 —— 万一要回滚)。 */
export const IMPORTED_SUFFIX = ".imported";

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** 用户视角的嵌套子树 → 宿主表单形状(`{ runtime: section }`)。 */
export function toFormShape(section = {}) {
  return { [VOLATILE_KEY]: isPlainObject(section) ? section : {} };
}

/** 表单值 → volatile 子树。value 可能是 `{runtime:…}`,也可能已经是 runtime 本身(容错)。 */
export function runtimeOf(value) {
  if (!isPlainObject(value)) return {};
  const section = value[VOLATILE_KEY];
  if (isPlainObject(section)) return section;
  return value;
}

/** describe() 结果里挑出本命名空间那一行。 */
export function findDescriptor(descriptors, ns = MAILBOX_NS) {
  if (!Array.isArray(descriptors)) return null;
  return descriptors.find((d) => isPlainObject(d) && d.ns === ns) ?? null;
}

/** 陈旧 revision 冲突判定。宿主抛 `SettingsConflictError`(name + `code:"SETTINGS_CONFLICT"`);
 *  个别路径(remote RPC 包装)只给消息,所以三条线索都认。 */
export function isConflictError(err) {
  if (!err) return false;
  if (String(err.code ?? "") === "SETTINGS_CONFLICT") return true;
  const name = String(err?.name ?? err?.constructor?.name ?? "");
  if (/conflict/i.test(name)) return true;
  const msg = String(err?.message ?? err ?? "");
  return /revision/i.test(msg) && /conflict|changed|modified|并发|冲突/i.test(msg);
}

/** 点号路径读取(缺任一段 → undefined)。 */
export function readPath(obj, dotted) {
  let cur = obj;
  for (const p of String(dotted).split(".")) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

/** 收集一个对象里所有**叶子**的点号路径(用于判断「用户层到底覆盖了哪些字段」)。 */
export function leafPaths(obj, prefix = [], out = []) {
  if (!isPlainObject(obj)) { if (prefix.length) out.push(prefix.join(".")); return out; }
  for (const [k, v] of Object.entries(obj)) leafPaths(v, [...prefix, k], out);
  return out;
}

/**
 * 逐字段判定「生效值是谁说了算」。
 *
 * 优先级与**实际生效顺序**一致(否则文案就是在骗用户):
 *   file(settings.json 过渡层) > host(宿主配置页 / volatile 覆盖) > config(部署层 patch) > default
 *
 * @param {object} p
 * @param {object} p.hostRuntime  宿主用户层(volatile 子树)
 * @param {object} p.fileLayer    settings.json 的内容(迁移后为空)
 * @param {object} p.deploymentConfig 去掉 volatile 之后的行 config(部署层)
 * @param {Array}  [p.fields]     SETTINGS_FIELDS
 * @returns {Record<string,string>} path → "file" | "host" | "config" | "default"
 */
export function resolveSources({ hostRuntime = {}, fileLayer = {}, deploymentConfig = {}, fields = SETTINGS_FIELDS } = {}) {
  const out = {};
  for (const f of fields) {
    const cfgPath = f.cfg ?? f.path;
    if (readPath(fileLayer, f.path) !== undefined) out[f.path] = "file";
    else if (readPath(hostRuntime, f.path) !== undefined) out[f.path] = "host";
    else if (readPath(deploymentConfig, cfgPath) !== undefined) out[f.path] = "config";
    else out[f.path] = "default";
  }
  return out;
}

/** 来源层的用户可读名(status 输出用;中文,与卡片文案一致才不至于让人困惑)。 */
export function sourceLabel(src) {
  switch (src) {
    case "file": return "settings.json(过渡)";
    case "host": return "宿主配置页";
    case "config": return "cordis";
    default: return "default";
  }
}

/**
 * 宿主 settings 服务的**窄适配器**。
 * service 既可以直接给服务对象,也可以给 getter(服务可能比 apply() 晚就绪)。
 */
export function createHostSettings({ service, getService, ns = MAILBOX_NS, log = () => {} } = {}) {
  const svc = () => {
    try {
      const s = typeof getService === "function" ? getService() : service;
      return s ?? null;
    } catch { return null; }
  };

  return {
    ns,
    /** 服务在场且具备我们真正依赖的两个方法。 */
    available() {
      const s = svc();
      return !!s && typeof s.update === "function" && typeof s.describe === "function";
    },
    /** describe() 里本命名空间那一行(带容错)。 */
    read() {
      const s = svc();
      if (!s || typeof s.describe !== "function") return { ok: false, reason: "no-settings-service" };
      let desc;
      try { desc = findDescriptor(s.describe(), ns); }
      catch (e) { return { ok: false, reason: "describe-failed", error: String(e?.message ?? e) }; }
      if (!desc) return { ok: false, reason: "namespace-not-served" };
      const value = isPlainObject(desc.value) ? desc.value : {};
      return {
        ok: true,
        revision: Number(desc.revision ?? 0) || 0,
        autoGenerate: desc.autoGenerate,
        value,
        runtime: runtimeOf(value),
        base: runtimeOf(desc.base),
        user: runtimeOf(desc.user),
      };
    },
    /** 用户层显式覆盖了哪些路径(点号,用户视角)。 */
    overriddenPaths() {
      const r = this.read();
      return r.ok ? new Set(leafPaths(r.user)) : new Set();
    },
    /**
     * 增量写入。section = 用户视角的嵌套子树(如 `{notify:{enabled:false}}`)。
     * @returns {Promise<{ok:boolean, via:string, op:string, reason?:string, error?:string, conflict?:boolean}>}
     */
    async update(section = {}) {
      const s = svc();
      if (!s || typeof s.update !== "function") return { ok: false, via: "host", op: "update", reason: "no-settings-service" };
      try {
        await s.update(ns, toFormShape(section));
        return { ok: true, via: "host", op: "update" };
      } catch (e) {
        const conflict = isConflictError(e);
        const reason = conflict ? "conflict" : "error";
        log("warn", `宿主配置写入失败(${reason}): ${e?.message ?? e}`);
        return { ok: false, via: "host", op: "update", reason, conflict, error: String(e?.message ?? e) };
      }
    },
    /** 以部署层 base 为底重写(空 section = 清空所有用户覆盖)。 */
    async replace(section = {}) {
      const s = svc();
      if (!s || typeof s.replace !== "function") return { ok: false, via: "host", op: "replace", reason: "no-settings-service" };
      try {
        await s.replace(ns, toFormShape(section));
        return { ok: true, via: "host", op: "replace" };
      } catch (e) {
        const conflict = isConflictError(e);
        const reason = conflict ? "conflict" : "error";
        log("warn", `宿主配置重置失败(${reason}): ${e?.message ?? e}`);
        return { ok: false, via: "host", op: "replace", reason, conflict, error: String(e?.message ?? e) };
      }
    },
    /** 清空用户覆盖(= 回到 cordis 部署层)。 */
    async reset() { return this.replace({}); },
  };
}

/** 迁移留档的目标路径:绝不覆盖已有留档。 */
export function importedPathOf(file) {
  const base = `${file}${IMPORTED_SUFFIX}`;
  if (!fs.existsSync(base)) return base;
  for (let i = 1; i < 1000; i += 1) {
    const next = `${base}.${i}`;
    if (!fs.existsSync(next)) return next;
  }
  return `${base}.${Date.now()}`;
}

/**
 * 一次性迁移:`settings.json` → 宿主配置页;**成功后**才把旧文件改名留档。
 *
 * 为什么必须「成功才改名」:改名 = 放弃兜底真相。宿主写入失败还改名,用户的值就凭空消失了。
 * 空文件也照样收掉(否则一个空的 settings.json 会永远被当成"用户层存在")。
 *
 * @returns {Promise<{ok:boolean, reason:string, renamedTo?:string, error?:string}>}
 */
export async function migrateLegacyFile({ host, file, legacyValue = {}, log = () => {} } = {}) {
  if (!file) return { ok: false, reason: "no-file" };
  if (!fs.existsSync(file)) return { ok: false, reason: "absent" };
  if (!host?.available?.()) return { ok: false, reason: "no-host" };

  const keys = Object.keys(legacyValue ?? {});
  if (keys.length) {
    const r = await host.update(legacyValue);
    if (!r.ok) {
      log("warn", `settings.json → 宿主配置页迁移失败(${r.reason}),保留原文件: ${r.error ?? ""}`);
      return { ok: false, reason: r.reason, error: r.error };
    }
  }
  const renamedTo = importedPathOf(file);
  try {
    fs.renameSync(file, renamedTo);
  } catch (e) {
    // 值已经进宿主了,只是留档没成:不谎报失败,但要把文件收掉,免得下次重复导入
    log("warn", `settings.json 迁移留档改名失败: ${e?.message ?? e}`);
    return { ok: true, reason: "renamed-failed", renamedTo: null };
  }
  log("info", `settings.json 已迁移到宿主配置页并留档为 ${renamedTo}(${keys.length} 个顶层键)`);
  return { ok: true, reason: keys.length ? "imported" : "empty", renamedTo };
}
