// lib/schema.js —— 最小 standard-schema 门面(零外部依赖)。
//
// 为什么需要它:cordis 在插件启动前调用 Config["~standard"].validate(config)
// (C:\Users\me\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\
//  @deepseek-ai\cordis\lib\index.js:955 resolveConfig)。schemastery 的对象天生带
// ~standard,但 profile 以 link: junction 链到本 bundle 源码目录,ESM bare-specifier
// 从源码目录向上走不到 profile/D SH 的 node_modules —— 与 @deepseek-ai/dsh-tools
// 是同一堵墙。所以自带一个调用面兼容 schemastery 的最小实现。
//
// 对齐的宿主行为(schemastery 3.18.2 实测,message 逐字对齐):
//   validate(ok)  → { value: <归一化后的值> }
//   validate(bad) → { issues: [{ message: "$.accounts[0].email missing required value", path: [...] }] }
// 实测样例:
//   {accounts:[{}]}       → "$.accounts[0].email missing required value"
//   {accounts:"x"}        → "$.accounts expected array but got x"
//   {}                    → "$.accounts missing required value"
//   {accounts:[{email:5}]}→ "$.accounts[0].email expected string but got 5"
//   {accounts:[]}         → OK
// 注意 schemastery 对「未知键」是宽松的(不报错,归一化时丢弃),这里保持一致。

// schemastery 在 Schema.prototype 上挂 Symbol.for("schemastery")=true(Cordis
// isNativeConfigSchema 判:Reflect.get(value,Symbol.for("schemastery"))===true)。
// 宿主把我们的 Node 实例当作 runtime.Config,也必须带上这个 Symbol 标记,否则
// isNativeConfigSchema 返回 false → entry.status="unsupported" → fiber 启动时
// runtime.Config["~standard"] 为 undefined → resolveConfig 报
// "Cannot read properties of undefined (reading 'validate')"。
const SCHEMASTERY_KEY = Symbol.for("schemastery");

const VALIDATORS = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
  any: () => true,
};

function typeGuard(type) {
  if (VALIDATORS[type]) return VALIDATORS[type];
  return (v) => v === undefined || typeof v === type;
}

class Node {
  constructor(impl) {
    this._impl = impl;
    this._required = false;
    this._description = undefined;
    // isNativeConfigSchema 要求: Symbol.for("schemastery")===true,
    // typeof type==="string",meta 为非空对象。实测 schemastery 的每个 schema
    // 实例都带有这三个属性(Prototype=kSchema,true;type 从 options.type 继承;
    // meta 默认 {})。这里在实例上自有定义,绕过 prototype getter 问题。
    this[SCHEMASTERY_KEY] = true;
    this.type = impl.kind;
    this.meta = {};
  }

  required() { this._required = true; return this; }

  description(text) { this._description = text; return this; }

  /** schemastery 兼容的配置回写钩子:cordis 在 internal/update 里调用
   *  runtime.Config?.["simplify"] 把生效 config 写回 loader 行(asar cordis-plugin-loader
   *  lib/index.js:612)。缺失只是不能回写,不影响激活;给了更贴近宿主行为。 */
  simplify(value) { return value; }

  /** 递归校验;issues 为空表示通过。value 仅在通过时被构造。 */
  _check(value, path, issues) {
    this._impl(value, path, issues);
  }

  get ["~standard"]() {
    const self = this;
    return {
      version: 1,
      // 必须与 schemastery 的 vendor 一致:cordis-plugin-loader 的
      // isSchemastery(schema) 判的是 schema?.["~standard"].vendor === "schemastery"
      // (asar cordis-plugin-loader lib/index.js:251-253),这个判定决定改动是否
      // 被当作「仅 volatile」的配置更新。vendor 不对会让所有 config 更新走全量
      // reload 路径,虽然不致命,但偏离宿主预期。
      vendor: "schemastery",
      validate(input) {
        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          return { issues: [{ message: "root must be an object", path: [] }] };
        }
        const issues = [];
        self._check(input, [], issues);
        if (issues.length > 0) return { issues };
        return { value: stripUnknown(self, input) };
      },
    };
  }
}

/** 去掉 schema 未声明的顶层键(与 schemastery 的默认行为一致:只保留已知键)。 */
function stripUnknown(node, input) {
  if (node._impl.kind === "object" && input && typeof input === "object" && !Array.isArray(input)) {
    const out = {};
    for (const [k, child] of Object.entries(node._impl.properties)) {
      if (!Object.hasOwn(input, k)) continue;
      out[k] = child._required || input[k] !== undefined ? stripUnknown(child, input[k]) : input[k];
    }
    return out;
  }
  if (node._impl.kind === "array" && Array.isArray(input)) {
    return input.map((entry) => stripUnknown(node._impl.inner, entry));
  }
  return input;
}

function makeScalar(type) {
  const guard = typeGuard(type);
  const impl = function (value, path, issues) {
    if (value === undefined) return; // 可选且未提供
    if (!guard(value)) issues.push({ message: `$.${fmt(path)} expected ${type} but got ${preview(value)}`, path });
  };
  impl.kind = type;
  return new Node(impl);
}

/** schemastery 的 got 值预览策略:标量直接 String,对象/数组给类型名。 */
function preview(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return String(value);
}

function fmt(path) {
  return path.length === 0 ? "(root)" : path.join(".").replace(/\.(\d+)/g, "[$1]");
}

class SchemaNamespace {
  string() { return makeScalar("string"); }
  number() { return makeScalar("number"); }
  boolean() { return makeScalar("boolean"); }
  any() { return makeScalar("any"); }

  array(inner) {
    const impl = function (value, path, issues) {
      if (value === undefined) return;
      if (!Array.isArray(value)) {
        issues.push({ message: `$.${fmt(path)} expected array but got ${preview(value)}`, path });
        return;
      }
      value.forEach((entry, index) => inner._check(entry, [...path, String(index)], issues));
    };
    impl.kind = "array";
    impl.inner = inner;
    return new Node(impl);
  }

  object(properties) {
    const entries = Object.entries(properties);
    const impl = function (value, path, issues) {
      if (value === undefined) return;
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        issues.push({ message: `$.${fmt(path)} must be an object`, path });
        return;
      }
      for (const [key, child] of entries) {
        if (!Object.hasOwn(value, key)) {
          if (child._required) {
            issues.push({ message: `$.${fmt([...path, key])} missing required value`, path: [...path, key] });
          }
          continue;
        }
        child._check(value[key], [...path, key], issues);
      }
    };
    impl.kind = "object";
    impl.properties = properties;
    const node = new Node(impl);
    // required 信息在 object 校验时才用到,这里保持 Node 上的默认 false。
    return node;
  }
}

export const Schema = new SchemaNamespace();
export default Schema;
