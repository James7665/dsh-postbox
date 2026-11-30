// 回归测试入口:node test/run.mjs
// 全部离线(不联网、不需要令牌),覆盖 Phase 1 修掉的 13 个缺陷。
import { createHarness, report } from "./harness.mjs";

const MODULES = [
  "./parser.test.mjs",       // IMAP 解析:LIST/STATUS/SELECT/能力集
  "./literal.test.mjs",      // 字面量状态机(含真实字节重放)
  "./stream.test.mjs",       // setEncoding 打崩 host 的根因护栏
  "./mime.test.mjs",         // charset/编码(中文乱码)
  "./search-local.test.mjs", // 非 ASCII 检索本地过滤回退
  "./mutf7.test.mjs",        // modified UTF-7 文件夹名
  "./store.test.mjs",        // 存储层:消息/标签/facts/保留策略/三档模式
  "./sync.test.mjs",         // watcher:水位/退避/单实例锁/三档模式/快照
  "./notify.test.mjs",       // 通知:评分/摘要/过滤/分流/静音/投递失败
  "./log.test.mjs",          // 日志:落盘/轮转/写失败降级
  "./settings.test.mjs",     // 运行时设置层:逐字段校验/落盘/分层/热应用(M3.3)
  "./volatile-config.test.mjs", // 配置页契约(M6.0):Config 形状/单一 volatile 节点/映射
  "./client-bundle.test.mjs",   // 浏览器半边(M6.0):闭包工厂/槽位/写入路径(假外壳离线跑)
  "./client-card.test.mjs",     // 配置卡片回归:取值键/字段全集/冲突重试(真机首轮 3 个 bug 的看守)
  "./host-settings.test.mjs",   // M6.1:宿主配置页单一真相(写入路由/冲突/迁移/来源标注)
  "./bridge.test.mjs",          // M6.3:回环桥(信任判定/方法/体积/状态视图/并发闸门)
  "./client-bar.test.mjs",      // M6.4:输入框浮动栏(槽位/静默失败/徽标与面板)
  "./ft.test.mjs",              // M5:分词/字段权重/打分/归档检索(含命中率与性能)
  "./tools-m4.test.mjs",        // M4/M4.5:五个新工具 + 写操作工具(离线)
  "./llm.test.mjs",             // M7:脱敏/隐私闸门/审计/降级(离线,假模型)
  "./notify-tool.test.mjs",  // mailbox_notify/mailbox_update 端到端(import index.js 的两个套件之一)
  "./update.test.mjs",       // 自更新:semver/安装形态/metadata 校验/安装护栏(M4)
  "./smtp-guards.test.mjs",  // SMTP: AUTH 星号/点填充/QUIT 收尾
  "./attach-reply.test.mjs", // B14 附件落盘路径 + B9 上限 + R8 回复线程头
  "./oauth.test.mjs",        // OAuth:刷新单飞/原子写回读/token 权限(B1/B2)
  "./append.test.mjs",       // IMAP APPEND 同步字面量 + 「已发送」识别(B4)
  "./proto-smtp.test.mjs",   // 真 SMTP 线协议:EHLO/STARTTLS/XOAUTH2/DATA 点填充(R2)
  "./proto-imap.test.mjs",   // 真 IMAP 线协议:字面量/APPEND 续行/UID STORE/检索(R2)
  "./errors.test.mjs",       // 错误分类:六类判定/可重试性/可执行提示(R4)
  "./docs.test.mjs",         // M6.5:文档一致性(套件清单/套件数/工具面/schema 版本/编码)
];

const suites = [];
for (const mod of MODULES) {
  const m = await import(mod);
  const h = createHarness(m.title);
  try {
    await m.run(h);
  } catch (e) {
    h.check(`${m.title} 未抛异常`, false, String(e && e.message));
  }
  suites.push(h);
}

const failed = report(suites);
process.exit(failed === 0 ? 0 : 1);
