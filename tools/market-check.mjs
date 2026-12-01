#!/usr/bin/env node
/**
 * 插件市场索引自检(format 1)。
 *
 * 校验 `market/index.json` 能否被 DSH 自己的解析器接受 —— 用的是
 * `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex`,和宿主读取时**同一份规则**,
 * 不是我们另写一套近似实现。
 *
 * 为什么需要它:`parseMarketIndex` 的第一条违规就抛错,而宿主只是在市场页
 * 显示"索引不可用"—— 发索引的人很容易漏掉 `title.en`、把版本写成 `v0.2.5`、
 * 或者 `publishTimestamp` 用了毫秒。
 *
 * 用法:
 *   node tools/market-check.mjs
 *   node tools/market-check.mjs --url https://example.com/index.json   # 指定解析基准 URL
 *
 * 退出码:0 = 通过;1 = 校验失败或文件缺失。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const FILE = path.join(ROOT, "market", "index.json");
const DEFAULT_URL = "https://cdn.jsdelivr.net/gh/James7665/dsh-postbox@main/market/index.json";

function argOf(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const indexUrl = argOf("--url", DEFAULT_URL);

  let parseMarketIndex;
  try {
    ({ parseMarketIndex } = await import("@deepseek-ai/dsh-plugin-market-index"));
  } catch {
    console.error("✗ 缺少 @deepseek-ai/dsh-plugin-market-index(devDependency)");
    console.error("  npm i -D @deepseek-ai/dsh-plugin-market-index@0.2.1-alpha.4");
    process.exit(1);
  }

  if (!fs.existsSync(FILE)) {
    console.error(`✗ 找不到索引文件:${path.relative(ROOT, FILE)}`);
    process.exit(1);
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch (e) {
    console.error(`✗ 不是合法 JSON:${e.message ?? e}`);
    process.exit(1);
  }

  let index;
  try {
    index = parseMarketIndex(raw, indexUrl);
  } catch (e) {
    const where = e?.path ?? e?.jsonPath ?? "";
    console.error(`✗ 索引不合法${where ? ` @ ${where}` : ""}:${e?.message ?? e}`);
    process.exit(1);
  }

  const title = typeof index.title === "string" ? index.title : JSON.stringify(index.title);
  console.log(`✓ 索引通过 format 1 校验:${title}`);
  console.log(`  解析基准 URL:${indexUrl}`);
  console.log(
    `  声明:${Object.keys(index.metadata.categories).length} 个分类 · ` +
      `${Object.keys(index.metadata.labels).length} 个标签 · ` +
      `${Object.keys(index.metadata.sortKeys).length} 个排序键`,
  );
  for (const plugin of index.plugins) {
    const versions = plugin.versions.map((v) => v.version).join(", ");
    const kinds = new Set(plugin.versions.map((v) => v.source.type));
    console.log(`  · ${plugin.name}(${[...kinds].join("/")})→ ${versions}`);
  }
  console.log("  plugin_market 会据此给出 plugin_manager install_bundle 的 spec/registry。");
}

await main();
