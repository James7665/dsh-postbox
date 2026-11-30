// lib/tool.js —— defineTool 的本地等价实现(零外部依赖)。
//
// 为什么不用 @deepseek-ai/dsh-tools:该包只存在于 DSH 宿主/共享 store,
// 且 profile 以 link: junction 方式链到本 bundle 源码目录,ESM bare-specifier
// 解析从源码目录向上走不到 store;在 package.json 声明依赖也不会被安装
// (pnpm 对 link: 包不解析其 dependencies)。因此完全自包含实现。
//
// 语义与 dsh-tools 的 defineTool 一致(0.1.5-rc.2 定稿;⚠️ 0.2.1-rc.2 起运行时还会按
// output.schema 强制校验工具**返回值**:未声明字段与 null 都会让整次调用失败,
// 所以每个 execute 的返回键必须与 output 声明完全对齐):
//   parameters —— 参数规格属性表({param:{type, required?, description?, items?, enum?, const?}})
//                  编译为 {type:"object", properties, required:[...]},required 取内联 required:true 的键
//   output     —— 值规格;本插件只用 {type:"object", additionalProperties:false, properties:{...}} + render
//   输出 definition 保持 {name, description, parameters, output:{schema, render, presentationMeta?}, execute, timeoutMs?}

const ANNOTATION_KEYS = ["description", "title", "default", "examples", "deprecated", "readOnly", "writeOnly"];

function copyAnnotations(src, dst) {
  for (const key of ANNOTATION_KEYS) {
    if (Object.hasOwn(src, key)) dst[key] = src[key];
  }
}

/** 把单个值规格节点编译成受支持的 JSON Schema 子集(与 dsh-tools 编译器同语义)。 */
function compileValue(input, path, allowRequired) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${path} must be a value schema object`);
  }
  const authorKeys = [...ANNOTATION_KEYS, ...allowRequired ? ["required"] : []];
  const node = {};

  if (Object.hasOwn(input, "oneOf")) {
    const allowed = [...authorKeys, "oneOf", "type"];
    for (const k of Object.keys(input)) {
      if (!allowed.includes(k)) throw new Error(`${path}.${k} is not allowed alongside oneOf`);
    }
    if (Object.hasOwn(input, "type")) throw new Error(`${path} cannot declare both type and oneOf`);
    if (!Array.isArray(input.oneOf) || input.oneOf.length < 2) throw new Error(`${path}.oneOf must be an array of at least two value schemas`);
    node.oneOf = input.oneOf.map((branch, i) => compileValue(branch, `${path}.oneOf[${i}]`, false));
    copyAnnotations(input, node);
    return node;
  }

  const t = input.type;
  switch (t) {
    case "json":
      copyAnnotations(input, node);
      return node;
    case "object": {
      const allowed = [...authorKeys, "type", "properties", "additionalProperties"];
      for (const k of Object.keys(input)) {
        if (!allowed.includes(k)) throw new Error(`${path}.${k} is not allowed on object`);
      }
      if (!Object.hasOwn(input, "additionalProperties") || typeof input.additionalProperties !== "boolean") {
        throw new Error(`${path}.additionalProperties must be explicitly true or false`);
      }
      node.type = "object";
      copyAnnotations(input, node);
      node.additionalProperties = input.additionalProperties;
      if (Object.hasOwn(input, "properties")) {
        node.properties = compilePropertyMap(input.properties, `${path}.properties`).properties;
      }
      return node;
    }
    case "array": {
      const allowed = [...authorKeys, "type", "items"];
      for (const k of Object.keys(input)) {
        if (!allowed.includes(k)) throw new Error(`${path}.${k} is not allowed on array`);
      }
      node.type = "array";
      copyAnnotations(input, node);
      if (Object.hasOwn(input, "items")) node.items = compileValue(input.items, `${path}.items`, false);
      return node;
    }
    case "string":
    case "number":
    case "integer":
    case "boolean":
    case "null": {
      const allowed = [...authorKeys, "type", "enum", "const"];
      for (const k of Object.keys(input)) {
        if (!allowed.includes(k)) throw new Error(`${path}.${k} is not allowed on ${t}`);
      }
      node.type = t;
      copyAnnotations(input, node);
      if (Object.hasOwn(input, "enum")) {
        if (!Array.isArray(input.enum) || input.enum.length === 0) throw new Error(`${path}.enum must be a non-empty array of scalars`);
        node.enum = [...input.enum];
      }
      if (Object.hasOwn(input, "const")) node.const = input.const;
      return node;
    }
    default:
      throw new Error(`${path}.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`);
  }
}

/** 参数属性表 → {properties, required: [...]};键存在且值为 true 才算 required。
 *  注意 mutates 输入(删掉属性上的 required 标记)以复用宿主行为,调用方传的都是字面量对象。 */
function compilePropertyMap(input, path) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${path} must be an object of value schemas`);
  }
  if (!Object.hasOwn(input, "required")) input = { ...input };
  // 逐属性浅拷贝后再删 required 标记,避免 mutate 调用方传入的字面量对象。
  input = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v && typeof v === "object" && !Array.isArray(v) ? { ...v } : v]));
  const required = [];
  for (const [key, property] of Object.entries(input)) {
    if (Object.hasOwn(property, "required")) {
      // required 可以是 boolean(false 表示可选)或缺失;只有显式 true 才是必填。
      if (typeof property.required !== "boolean") throw new Error(`${path}.${key}.required must be a boolean when present`);
      if (property.required === true) required.push(key);
      delete property.required;
    }
  }
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(input).map(([key, property]) => [key, compileValue(property, `${path}.${key}`, true)])),
    ...(required.length > 0 ? { required } : {}),
  };
}

/**
 * defineTool 本地等价物。options:
 *   { name, description, parameters(参数规格属性表),
 *     output: { schema(值规格), render(args, value) → [{type:"text",text}], presentationMeta? },
 *     execute(args, exec), timeoutMs? }
 * 返回可直接交给 ctx.tools.register 的 definition。
 */
export function defineTool(options) {
  if (!options || typeof options !== "object") throw new Error("defineTool: options must be an object");
  const { name, description, parameters, output, execute } = options;
  if (typeof name !== "string" || name === "") throw new Error("defineTool: name must be a non-empty string");
  if (name === "run_code") throw new Error('tool name "run_code" is reserved');
  if (typeof execute !== "function") throw new Error(`defineTool(${name}): execute must be a function`);
  if (!output || typeof output !== "object" || typeof output.render !== "function") {
    throw new TypeError(`tool "${name}" must declare output { schema, render, presentationMeta? }`);
  }
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error(`defineTool(${name}): timeoutMs must be a positive finite number`);
  }

  const parametersSchema = compilePropertyMap(parameters ?? {}, "parameters");
  const outputSchema = {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(output.schema.properties ?? {}).map(([k, v]) => [k, compileValue(v, `output.schema.properties.${k}`, false)])),
  };

  const definition = {
    name,
    description,
    parameters: parametersSchema,
    output: {
      schema: outputSchema,
      render(args, value) { return output.render(args, value); },
      ...(output.presentationMeta !== undefined ? { presentationMeta(args, value) { return output.presentationMeta(args, value); } } : {}),
    },
    async execute(args, exec) {
      // 与官方 defineTool 一致:参数不合规时抛 ToolArgsError,不进用户 execute。
      const violations = validateValue(parametersSchema, args, "");
      if (violations.length > 0) throw toolArgsError(violations);
      return execute(args, exec);
    },
  };
  if (options.timeoutMs !== undefined) definition.timeoutMs = options.timeoutMs;
  return definition;
}

/** 收集 violations;官方抛的 ToolArgsError 带 name="ToolArgsError" 与同形消息。 */
function toolArgsError(violations) {
  const err = new Error(`invalid arguments: ${violations.join("; ")}`);
  err.name = "ToolArgsError";
  err.violations = violations;
  return err;
}

/** 按已编译 JSON Schema 校验 plain 值(参数;测试里也用它校验工具**输出**),
 *  返回 violation 文本数组(空 = 通过)。 */
export function validateValue(schema, value, path) {
  const out = [];
  const root = path ? `${path}.` : "";
  if (Object.hasOwn(schema, "oneOf")) {
    for (const branch of schema.oneOf) {
      if (validateValue(branch, value, path).length === 0) return out;
    }
    out.push(`${path || "(value)"}: no oneOf branch matched`);
    return out;
  }
  const t = schema.type;
  if (t === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      out.push(`${root || "(root)"} must be an object`);
      return out;
    }
    for (const key of Object.keys(value)) {
      if (schema.additionalProperties === false && !Object.hasOwn(schema.properties ?? {}, key)) {
        out.push(`${root}${key} is not allowed`);
      }
    }
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) out.push(`${root}${key} is required`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) out.push(...validateValue(sub, value[key], `${root}${key}`));
    }
    return out;
  }
  if (t === "array") {
    if (!Array.isArray(value)) { out.push(`${root || "(root)"} must be an array`); return out; }
    if (schema.items) value.forEach((entry, i) => out.push(...validateValue(schema.items, entry, `${root}${i}`)));
    return out;
  }
  if (t === "string") {
    if (typeof value !== "string") { out.push(`${root || "(root)"} must be a string`); return out; }
  } else if (t === "number") {
    if (typeof value !== "number" || Number.isNaN(value)) { out.push(`${root || "(root)"} must be a number`); return out; }
  } else if (t === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) { out.push(`${root || "(root)"} must be an integer`); return out; }
  } else if (t === "boolean") {
    if (typeof value !== "boolean") { out.push(`${root || "(root)"} must be a boolean`); return out; }
  } else if (t === "null") {
    if (value !== null) { out.push(`${root || "(root)"} must be null`); return out; }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    out.push(`${root || "(root)"} must be one of ${schema.enum.join(", ")}`);
  }
  if (Object.hasOwn(schema, "const") && schema.const !== value) {
    out.push(`${root || "(root)"} must be ${JSON.stringify(schema.const)}`);
  }
  return out;
}
