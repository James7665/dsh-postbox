# dsh-postbox Phase 2 计划书

> 版本 **v1.4** · 2026-10-16 · 状态:**M0–M7 全部完成**(M6.0/M6.1/M6.3/M6.4 已落地;
> M6.2 行配置卡已上线;**M6.5 只剩"人工真机 checklist"**);**M8 待收尾**。
> 定位:**通用** Outlook/Hotmail 邮件插件,面向分发。
> 范围:从「无状态按需 IMAP 客户端」升级为「常驻邮件助手」,接管提醒/归档/检索/facts,
> 并在验收后停用旧实现。
>
> **基准运行时(2026-10-15 实测,不是推测)**:DSH Desktop **0.2.0-rc.2**
> —— `resources/app.asar` 内 `dsh/package.json` = `@deepseek-ai/dsh-desktop-runtime@0.2.0-rc.2`;
> 组件版本 cordis 4.0.4 / cordis-plugin-loader 1.0.5 / cosmokit 1.8.5 / schemastery 3.18.4。
> ⚠️ **v1.2 及以前关于"配置页机制"的结论是错的**:`ctx.settings.register(ns, schema)` 在该版本里
> **不存在**,`settings.plugin.item` 槽位也不存在。正确契约见 **§2.4** 与 内部复核记录
> (后者含逐条证据:包、文件、行号、复现命令)。
>
> **进度快照(2026-10-16)**:M0 ✅ · M1 ✅ · M2 ✅ · M2.1 ✅ · M3 ✅ · M3.2 ✅ · M3.3 ✅ ·
> M4 ✅ · **M4.5 ✅(D13 已落地:`write.enabled` 默认关)** · M5 ✅ · M6 ✅(M6.2 卡已上线;**M6.6 邮件提示栏升级已落地**;M6.5 待人工真机) ·
> M7 ✅ · **M8 🚧 检查清单已出**(清单属内部运维记录,不随包发布)
> 测试:**2636 断言 / 30 套件**(`node test/run.mjs`,全离线),PATH node(24.3)与 **DSH 宿主 node(v24.21.0)** 双运行时全绿。
> 存储 schema 版本:v8(`messages.otp/otp_ttl` 验证码列 + `notice_ledger` 通知幂等账本;`notices.items` 逐封留痕,2026-10-30)。工具面:**13 个**(`write.enabled=true` 时 15 个)。
> 现网状态(实测):watcher 常驻中(单实例锁 + 水位 uid 980 + `archive.db` 正常);`dshIm` **已就绪**
> 但**未指定投递目标** ⇒ 通知当前退化为"只留痕"(`mailbox_notify action="targets"` 列候选);
> 部署账户 = 测试期自备邮箱 `me@example.org` + `peer@example.org`。

---

## 0. 决策记录

| # | 议题 | 决策 |
|---|---|---|
| D1 | 通知渠道 | **DSH 原生 dshIm 主动投递**:`ctx.dshIm.send(botId, targetId, text)`;不走裸 Telegram Bot API |
| D2 | 提醒形态 | 新邮件通知须带**重要信息摘要**:启发式摘要先行,LLM 摘要为可选增强(M7) |
| D3 | 本地能力 | **归档** + **状态统计** + **标签** + **facts** + **全文检索**,全部纳入(受 D12 模式约束) |
| D4 | 标签来源 | **规则 → 手动 → 语义理解**,分阶段(M4 规则+手动,M7 语义) |
| D5 | facts | 查询须给**最准确信息**:带证据指针 + 查询时回查核验 + **修订链**(v1.1 新增) |
| D6 | 状态 UI | **输入窗口上方的邮件提示栏**(`conversation.input.dock`,全宽带),可展开/收缩;**按邮箱切换**汇总;**点选邮件把坐标插进输入框**;展开**限高 + 内部滚动**,不遮挡历史对话(2026-10-27 由 M6.4 浮层升级) |
| D7 | 配置 UI | 设置 → 插件 里的配置页(settings namespace + client 卡片) |
| D8 | 账户 | me + peer 双账户同配 |
| D9 | 旧实现 | 插件验收后退役(停自启,旧仓库保留作回滚) |
| **D10** | **历史回补** | **暂不回补**。M2 首轮只建水位;`archive.backfill` 开关保留但默认关 |
| **D11** | **旧归档迁移** | **不迁移**旧实现的归档(那是当时策略的产物,非通用);按新模型重新归档 |
| **D12** | **本地化模式** | **三档 `archive.mode`: `online` / `metadata` / `full`**,配置页可选,详见 §7.1 |
| **D13** | **服务器写操作** | **已定案**:暴露 `mailbox_mark`(已读/未读)+ `mailbox_move`(移动),由 `write.enabled` **默认关闭**门控;**不做删除、不做规则驱动的自动分拣**(详见 §4-M4.5) |
| **D14** | **产品定位** | **通用** Outlook/Hotmail 邮件插件:只做邮件协议本身,不做行业/流程定制;归档由插件独立建立 |
| **D15** | **配置页机制**(v1.3 定案,取代 §2.3 阶段二的三选一) | **宿主原生**:`Config` 里**恰好一个 `.volatile()` 对象节点**(拟名 `runtime`)承载 16 个运行时字段;命名空间 = Loader 行 id `mailbox`;写入落 profile 的 `cordis.patch.yml`;插件侧监听 `loader/volatile-update` 热应用。**不做** `ctx.settings.register`(该 API 不存在);**不保留** `settings.json` 作为长期真相(降级为一次性迁移源) |
| **D16** | **浏览器半边与依赖口径** | 允许一个受控例外:`mailbox/client.js` 消费 `react`(来自外壳**冻结平台表**,无需打包机),并声明 `exports["./client"]` + `dsh.client{platform:"web"}`;**host 业务层继续零依赖**。`Config` schema 改用 `@deepseek-ai/schemastery@3.18.4`(装进 `mailbox/node_modules`,与 `link:` 安装方式不冲突;profile 那份是 3.18.2 且**无 `volatile`**) |

## 1. Phase 1 基线(已完成)

- 6 个工具(auth/folders/list/read/search/send)双账户实测通过。
- 13 个缺陷已修复并回归(附录 A)。
- ⚠️ 回归脚本此前散落在 `.tmp/` → ✅ **已搬进 `test/`**(M0-②,见 §4-M0)。
- ~~已知残留:文件夹名 modified-UTF7 未解码(`&W1hoYw-` 应显示「存档」)~~ → ✅ **M1 已修**(`lib/mutf7.js` 双向编解码,列表解码、发命令编码,并有往返护栏测试)。

## 2. 技术地基(全部实测验证,非推测)

| 能力 | 结论 | 验证依据 |
|---|---|---|
| 常驻定时器 | ✅ `ctx.interval(fn, ms)`,随 fiber 自动 dispose | `cordis-plugin-timer` types |
| 主动投递 | ✅ `inject:['dshIm']` → `ctx.dshIm.send(botId, targetId, text)`;另有 `listBots/listTargets`、HTTP `POST /api/dsh-im/delivery/messages` | `dsh-im/PROACTIVE_DELIVERY.md`;本会话 IM 渠道已通 |
| LLM 调用 | ✅ `Context { llm: LlmRuntime }` 可注入 | `dsh-llm/lib/types/index.d.ts` |
| 设置页机制 | ✅ **host**:`Config.<字段>.volatile()` + 宿主 `settings` 服务(命名空间 = Loader 行 id;公开面 `describe/update/replace/mutate/write/configure`,**没有 `register`**)∩ **client**:`ctx.configForms.whileServed` + `plugins.row.config` 卡 | `dsh-settings@0.2.0-rc.2/lib/index.js:322,330,413,470,479,488,538` 与 `lib/types/schema.js:19,43,78`;`dsh-client-ui-settings/lib/client.js:1284,1330`;`dsh-client-ui-plugin-manager/README.md:58-70` |
| SQLite | ✅ **host 内实测**:捆绑 host Node **v24.21.0**,`node:sqlite`/WAL/中文往返全通过 | 直接跑 `runtime/primary-runtime/.../node.exe` |
| 全文检索 | ⚠️ FTS5 可用但 **trigram 不支持 2 字中文词**(`外汇` 0 命中)→ **自建二元分词倒排** | host Node 实测 |
| 客户端插槽 | ✅ **已定论(2026-10-15 实测,2026-10-27 升级)**:邮件提示栏 = **`conversation.input.dock`**(`kind:'list'`,`scope:'session'`,**输入框卡片上方的全宽带**;官方 QueueDock 也挂这里);老外壳无此槽位时回退 `conversation.input.overlay`(输入框内浮层,展开会盖住历史对话);插件页配置卡三选一 = `plugins.row.config`(键 `<包名>#<行 id>`,**首选**)/ `plugins.bundle.config`(键=包名)/ `plugins.item`(list)。❌ `settings.plugin.item`、裸 `plugins.row`、裸 `settings.plugins` 在本版本**均不存在** | 槽位权威表在 `dsh-cordis-client-runner/lib/client.js`(实测 90 个 key);`dsh-client-ui-conversation/lib/client.js` 的 `registerConversationContent`(dock 子槽)与 `QueueDock` |
| **运行版本** | ✅ **DSH Desktop 0.2.0-rc.2**(asar 内 `dsh/package.json` 实测);cordis 4.0.4 / loader 1.0.5 / cosmokit 1.8.5 / schemastery 3.18.4 | `resources/app.asar:dsh/package.json` |
| **服务器写操作** | ✅ **能力已具备**:`imap.js` 已有 `setSeen()`(UID STORE ±FLAGS)与 `move()`(UID MOVE,无 MOVE 时 COPY+\Deleted+EXPUNGE);scope `IMAP.AccessAsUser.All` 本就含写权限 | Phase 1 已实现的代码 |

### 2.1 Desktop / Web 双端兼容性(已核实)

**结论:插件形态与服务面两端完全一致,一套代码;差异只在"怎么装、怎么生效、数据放哪"。**

| 维度 | Desktop profile | Web profile | 兼容 |
|---|---|---|---|
| 基础 bundle | `dsh-base` + `dsh-web-app` | **同左** | ✅ |
| `@deepseek-ai` 解析 | 共用 `profiles/node_modules/@deepseek-ai` junction | 同左(web 无自有 @deepseek-ai,向上解析) | ✅ 版本零漂移 |
| timer / settings / llm | ✅ | ✅ | ✅ |
| `dshIm` 主动投递 | ✅ 已装 **v4.38.0**(锁 commit `a45a53f6`,来源 `github:xmanrui/dsh-im`) | ✅ 已装 **v4.20.2** 且在 bundles | ✅ |
| 客户端半边 | 同一 web 前端 | 同一 web 前端 | ✅ `dsh.client` 两端共用 |
| 安装方式 | **CLI 被拒**:`dsh plugin --profile desktop` → `profile "desktop" is managed exclusively by the Electron application`;须走 GUI 插件管理器 | `dsh plugin --profile web add/link ...` | ⚠️ 部署差异 |
| patch 生效 | 改 patch 须**重启 App** | `"patchReload": "live"` 可热重载 | ⚠️ 部署差异 |
| 数据根 | `…/profiles/desktop` | `…/profiles/web` | ⚠️ 各存一份,见 §4-M2 单实例 |
| dshIm 目标 | 各自配一次(botId/targetId) | 各自配一次 | ⚠️ |
| 零依赖 | 必须(junction 解析不到裸标识符) | 同样建议 | ✅ 消除依赖布局差异 |
| **Electron host Node** | v24.21.0(实测) | 同一捆绑运行时 | ✅ |
| **DSH 版本** | **0.2.0-rc.2**(asar 实测,2026-10-15) | 同一捆绑运行时 | ✅ |

### 2.2 Desktop 插件的真实安装机制(2026-10-15 查 dsh-im 时逐层扒开)

Desktop profile **本身就是一个 npm 包**:`C:\Users\me\.dsh\profiles\desktop\package.json`

```jsonc
{
  "name": "dsh-profile-desktop",
  "dsh": { "profile": { "bundles": [                 // ← bundles 数组 = 插件加载顺序;现为 6 项
    "@deepseek-ai/dsh-base",                          //  1
    "@deepseek-ai/dsh-web-app",                       //  2
    "@xmanrui/dsh-im",                                //  3  dsh-im 在我们前面
    "@deepseek-ai/dsh-experimental-agent-team-profile",
    "@deepseek-ai/dsh-experimental-auto-review",
    "@deepseek-ai/dsh-experimental-schedule-bundle"
  ]}},
  "dependencies": {
    "dsh-postbox": "link:C:/Users/me/my-postbox",          // junction → 源码实时生效
    "@opencode2dsh/dsh-plugin": "0.3.12",                          // ← 现成的"行配置卡"样本
    "@xmanrui/dsh-im": "github:xmanrui/dsh-im",                    // GitHub 源(无 tag)
    "@yejiming/dsh-data-agent": "github:omdsh-dev/dsh-data-agent",
    "billion-context": "0.1.197",
    "dsh-deepseek-web-login": "https://codeload.github.com/cv-superding/dsh-deepseek-web-login/tar.gz/f693ddf2…",
    "dsh-our-free-model": "github:Ebony-Vinyl/dsh-our-free-model",
    "opencode2dsh": "https://codeload.github.com/FishBottle7/opencode2dsh/tar.gz/v0.3.12"
  }
}
```

⚠️ **v1.2 在这里写错了(v1.3 二次修正,2026-10-16 真机验证)**:`bundles` 里**有没有** `dsh-postbox` 会随插件管理器操作变化 —— 现在**有**(`profiles/desktop/package.json` 第 13 行)。真正要记住的是**两处 patch 的分工**:

| 位置 | 形状 | 作用(依据) |
|---|---|---|
| `mailbox/cordis.patch.yml`(包内 patch,包在 `bundles` 里时加载) | **`- insert:`** | **创建**加载行 —— `applyEntryPatches` 只有 `insert` 会 append(`dsh-app-boot/lib/index.js:74-89`) |
| profile 的 `cordis.patch.yml` | **顶层普通行**(`- id: mailbox / name: … / config: …`) | **覆盖 config**,且是配置页的**唯一写入目标**(`dsh-config-editor/lib/index.js:98`) |

- 普通行**不会创建行**:找不到同 id 目标就 warn 并跳过(`dsh-app-boot/lib/index.js:95-98`)。
  两处都写成普通行 ⇒ 行消失,插件页显示"不包含任何组件"(2026-10-16 实测)。
- 只在 profile 里用 `insert:` 创建 ⇒ 行在,但保存永远被拒:
  `settings/rejected: Configuration for "mailbox" is overridden by a home patch or command-line overlay`
  (编辑器跳过 insert 行 → 另加顶层行 → 一致性校验拿"组合后第一个同 id 行"的 config 比对,永不相等)。
- 命名空间 = 行 id `mailbox`(宿主的 `settings` 服务读 `entry.options.id`),与上面两种形状无关。

分五层理解,排错时按层查:

| 层 | 事实 | 排错用途 |
|---|---|---|
| 1. 清单 | `dsh.profile.bundles` 决定**加载顺序**;`dependencies` 里每个 bundle 都要有对应声明 | 改 bundles 换顺序 / 加新插件 |
| 2. 来源 | dsh-im 是 `github:xmanrui/dsh-im`(**无 tag**)→ pnpm 拉 `codeload.github.com/<repo>/tar.gz/<sha>`;别的用 `link:`(junction)或钉 SHA 的 codeload URL | 判断"升不升级/锁不锁版本" |
| 3. 锁定 | `pnpm-lock.yaml` 钉到具体 commit(dsh-im 实测 `a45a53f6…` = v4.38.0) | 想知道当前到底跑的哪个提交就查它 |
| 4. 落盘 | profile 自带 `pnpm-workspace.yaml`(`packages: ['.']`、`nodeLinker: hoisted`)→ 安装只影响本 profile 的 `node_modules`;`link:` 依赖落成 junction,`github:` 依赖落成**真实目录** | 判断改动是否实时生效:junction=实时,真实目录=要重装 |
| 5. 谁在管 | 应用内插件管理器 `.plugin-manager/`(每次操作一个 `operation-*` / `github-connection-*` 日志目录) | 查上一次安装到底干了什么/失败在哪 |

**升级插件的两条路**(以 dsh-im 4.38.0 → 4.39.0 为例):
- **A. 应用内更新器(推荐)**:DSH → 设置 → IM机器人 → 「检查更新」。dsh-im 从 4.24.0 起自带更新器,自己下载安装并提示手动重启;pnpm/lockfile 由它维护,不和运行中的 DSH 抢文件。
- **B. 命令行手动**:先**完全退出 DSH**,备份 `package.json` + `pnpm-lock.yaml`,再 `pnpm add github:xmanrui/dsh-im#v4.39.0`(精确锁 tag,避免浮动 HEAD 再次漂移)。
- ⚠️ Desktop 是 Electron 独占,`dsh plugin --profile desktop` 一律被拒 → 只能 GUI 或上面这条手动 pnpm。

**`dshIm` 何时才可用**(M3 排错的关键前提):
dsh-im host 插件在 `apply()` **开头就同步** `ctx.provide('dshIm', { send, listBots, listTargets, describeBot, sendChecked, … })`,
且 dsh-im 在 bundles 里**排在本插件之前** → 理论上一开机服务就在。
所以「没有 dshIm 服务」不是加载顺序问题,而是**读法问题**:直接 `ctx.dshIm` 对未 `inject` 声明的服务会被 cordis 抛错,
必须走 `ctx.get(name)`(见 `index.js` 的 `probe`,优先 `c.get`)。`checkImStateSync()` 同样只用 `ctx.get`。

⚠️ **注意**:`dsh.compatibility.profiles` 里 dsh-im 只声明了 `["web"]`,却实际跑在 desktop bundles 里
(因为 desktop 也 bundle 了 `dsh-web-app`)。别把这个声明当作"能不能装"的依据,要看 profile 的 `dependencies` + `bundles`。

### 2.3 从 dsh-im 学到的架构模式(2026-10-15,直接决定 M3.3/M6 方案)

**勘误**:此前本文档写过"桌面版没有插件自带的配置页,只能手编辑 cordis.patch.yml"——**错**。
dsh-im 的客户端半边就在 Desktop 注册了完整设置页。四条可复用的模式:

| # | dsh-im 的做法 | 对我们的意义 |
|---|---|---|
| 1 | **客户端半边注册设置页**:`ctx.slots.inject('settings.section', …)` → `slots.register({name:'settings.section', id, order:21, label:'IM机器人', locale})`;另有 `main` 全局面板槽 + `plugins.detail.actions` 插件详情按钮槽 | Desktop 能放配置页。`order:21` 说明各插件的 section 靠 order 排序共存,不冲突 |
| 2 | **配置分两层**:cordis `config`(管理员默认值)⊕ **插件自己的 JSON store**(用户运行时值)。频道数据落 `$DSH_HOME/integrations/dsh-{channel}/`(`config.json`+`workspaces.json`+`state.json`),插件全局落 `$DSH_HOME/integrations/dsh-im/settings.json` | **这正是我们卡住的根因**:notify 目标写在 cordis.patch.yml 里 → 改一次要重启。应该挪进插件自己的 store,免重启生效 |
| 3 | **设置页明确区分"即时生效"与"需重启"**:页面「重新读取」仅查状态,**不会**重载配置文件;文档明说"修复后需要重启 DSH" | 照抄这个 UX:哪些字段 live、哪些要重启,必须在界面/工具输出里讲清楚,而不是让用户猜 |
| 4 | **专用 RPC 通道 + 白名单字段**:`/dsh-im-settings`,形如 `settings.image-input.get/set`;诊断字段白名单,关联标识只进本地日志 | 配置页与 host 通信走独立 RPC channel,和工具(`ctx.tools`)是两条独立通路,后端 store 可共用 |
| 5 | **每个字段都校验 + 持久化**:4.39.0 专门修了"7 个设置字段保存时未校验也未保留,重载后全变 undefined" | 我们做 settings store 时,**每个字段都要有 round-trip 测试**,这是他们踩过的坑 |
| 6 | **凭据进 DSH 凭据存储**:`ctx.credentials.resolve/set/unset`,ref 形如 `DSH_TELEGRAM_BOT_TOKEN`,明文 token 不进配置文件 | 我们现在 OAuth token 是 `tokenDir/*.json` 明文。可选的加固项(需迁移) |
| 7 | **投递用带回执的接口**:`dshIm` 契约同时提供 `send` 与 `sendChecked`,后者可判定"未提交/已接收/结果未知" | 我们现在只判断 `res.sent === false`,判不了"结果未知"。应改用 `sendChecked` |

**新方案(M3.3,分两阶段):**

**阶段一 · 免重启运行时设置层 —— ✅ 已完成(2026-10-15)**

落地情况(与下面的设计略有出入,以这段为准):

- **`lib/settings.js`**(不是原计划的 `settings-store.js`:落盘、字段表、校验、分层、diff 都在一个文件里,
  因为它们是同一件事的五个面,拆开反而要多传参):`SETTINGS_FIELDS` 单一事实来源 → `normalizeSettings()`
  逐字段校验 → `SettingsStore` 原子写(tmp+rename,带 `version`)→ `applySettings()` 分层叠加并标 `sources`
  → `diffLive()` 算差异。**16 个可免重启字段**,`STRUCTURAL_FIELDS` 明确列出"只能改 YAML 并重启"的字段。
- **`lib/config.js`**:`resolveTop()` 保持不动(仍是纯部署层解析),叠加由 `applySettings(top, settings, rawConfig)`
  完成 —— 这样 332 条旧断言一行没改。优先级 **`settings.json` > cordis > DEFAULTS**,每个值标来源层。
- **`index.js`**:`applySettingsChange()` 重算分层 → `diffLive()` 出差异 → 分派给
  `settingsListeners`(通知器)+ `Watcher.applyRuntimeSettings()`(间隔/暂停/归档模式)。
  **不再用 settingsVersion/mtime 轮询** —— 进程内直接热应用,比轮询更即时也更简单。
- **工具 `mailbox_notify` 取代 `mailbox_im_status`**(旧名已下线,避免两个工具做半件同样的事):
  `status` / `targets` / `set-target` / `set` / `off` / `on` / `reset` 七个 action。
- **`Watcher.applyRuntimeSettings(patch)`**:轮询间隔、`watcher.enabled`(语义=**暂停**,保留锁/快照/日报)、
  `archive.mode`(同步改 `store.flags`,否则模式变了存储还按旧的写)、`snippet`/`retentionDays`/`maxBytes`。
  `notify.*` 不归它管(由通知器自己接)。

**为什么用工具而不是先做 UI**:在 agentic harness 里"工具就是配置页",用户通过对话就能配完;
Desktop/Web 两端行为完全一致,零构建成本。阶段二的页面只是同一套后端换一张皮。

**实测教训(都写进测试了)**:
1. `watcher.pollIntervalSeconds` 在 `top` 上是**顶层** `top.pollIntervalSeconds`,不在 `top.watcher.*` 下 ——
   少了显式 `top` 路径映射,改间隔会写进没人读的角落,**静默失效**。测试盯死这条。
2. 扁平点号键(`{"notify.x":1}`)与规范嵌套都要接受,但便利形态**不等于放松校验**(非法值照样拒)。
3. 宽松读盘(lenient)必须**同时**跳过未知键和越界值,否则手滑一个字段就让整份设置失效。
4. 测试套件此前**完全不 import `index.js`**,语法错误/重复声明/接线圈漏都能全套件绿着溜过去
   (本次就抓到重复 `const bootWatcher` 与重复 `let digester`)。已补 `test/notify-tool.test.mjs` 钉住。

**阶段二 · 真正的配置页(M6)** —— 🚧 **已勘误并开工(2026-10-15)**

v1.2 在这里列的三条路**全部作废**,因为第 1 条的前提(存在 `ctx.settings.register`)不成立。
实测到的真实契约见 **§2.4** 与 内部复核记录(含文件/行号/复现命令):

1. ~~`ctx.settings.register(ns, schema)` schema 驱动表单~~ → **该 API 不存在**。真实做法是
   `Config` 里**恰好一个** `.volatile()` 对象节点;表单**只**暴露该子树
   (`dsh-settings/lib/types/schema.js:43` `volatileForm`);命名空间 = Loader 行 id;
   写入走 `settings.mutate → configEditor.edit` 落 `profiles/desktop/cordis.patch.yml`。
2. ~~纯 ESM + `React.createElement`,未必需要构建~~ → **半对**。不写 JSX、**可以不打包**成立;
   但产物必须是 `window.__ModuleLoader__.load({ id, factory })` **闭包工厂**,
   `react` 从外壳**冻结平台表** `require`(不是 `import`)。"把 mailbox 改成真实安装"**不需要**(见 §2.4 的 9 个平台种子)。
3. **不做重型页面,把工具流做透** → **仍然成立**:卡片只装"我们自己的那几项",
   IM 目标的挑选继续复用 dsh-im 已有的设置页(我们只做引用:先 `action="targets"` 列候选,再 `action="set-target"`)。

**阶段三 · 投递可靠性(可选)** —— ⏸ **明确不在本次范围**(可选增强,不影响 M0–M8 收口)
- `deliver` 从 `send` 改用 `sendChecked`,拿到回执后区分"未提交/已接收/结果未知",只对"未提交"重试,
  "结果未知"不重试(避免重复推送)。
- 现状缓解:通知失败**不推水位**(下一轮会重新抓到 → 天然补偿),且失败会留痕到 `notices`。
  真正的"结果未知"重复推送窗口极窄(当前 `send` 成功后即视为送达)。

### 2.4 DSH 0.2.0-rc.2 的配置页契约(权威版 · 2026-10-15 实测)

> 本节是 v1.3 新增,用来顶替 v1.2 的错误结论(D15/D16)。深度版(逐条引文、行号、失败模式、复现命令)
> 在 内部复核记录;独立复核报告在 `.tmp/dsh-verify/REPORT.md`(102 个文件与 asar 头部 SHA-256 对齐)。

**host 半边**

| 事项 | 事实 |
|---|---|
| 有没有 `ctx.settings.register` | ❌ **没有**。服务是 `SettingsForms`(`super(ctx,"settings")`),公开面 `configure / describe / update / replace / mutate / write` |
| 命名空间 | **Loader 行 id**(`entry.options.id`)= `cordis.patch.yml` 里该行的 `id:` ⇒ mailbox 用 `mailbox` |
| 哪些字段可编辑 | **只有 `.volatile()` 节点的子树**;写非 volatile 路径抛 `Config field "x" is not volatile` |
| 对 `Config` 的硬要求 | `"toJSON" in Config` 必须为真,且节点需 `dict`/`meta`(schemastery 形状)⇒ 自造 facade 必须补齐,或直接换真 schemastery |
| 落盘位置 | `configEditor.edit()` → profile 的 Cordis patch(`profiles/desktop/cordis.patch.yml`),**不是插件自己的文件** |
| 免重启怎么来的 | Loader 判"只改了 config 且差异**仅在 volatile**"(`equalExceptVolatile`)→ `updateVolatile(ref, source)` + emit `loader/volatile-update`(fiber 作用域),**不重挂 fiber** |
| 并发冲突 | 陈旧 revision 抛 `SettingsConflictError`(客户端保留草稿) |
| 自带页面时 | `ctx.inject(['settings'], s => s.settings.configure({ auto: false }, ctx.fiber))`,避免宿主再生成一份自动表单 |

**client 半边**

| 事项 | 事实 |
|---|---|
| 声明 | `exports["./client"]` + `dsh.client { platform:"web", inject?, external?, immediately? }`;校验实现都在 `dsh-client-modules`(`dsh-package-manifest` 只有类型,不做解析) |
| 产物 | `window.__ModuleLoader__.load({ id, factory: (require) => … })`;**可零构建**,只 `require('react')` |
| 平台种子(9 个) | `react` · `react/jsx-runtime` · `react-dom` · `react-dom/client` · `@deepseek-ai/cordis` · `@deepseek-ai/dsh-client-store` · `@deepseek-ai/dsh-client-ui-slots` · `@deepseek-ai/dsh-client-ui-primitives` · `@deepseek-ai/dsh-client-ui-dockkit` |
| 表单 | `ctx.configForms.get(ns)` → `{ state:{value,base,user,revision,writable,mode}, set, unset, mutate }`;**`whileServed([ns], register)` 的返回 disposer 必须由调用方 `ctx.effect` 包住** |
| 卡槽 | `plugins.row.config`(键 `<包名>#<行 id>`;props `{ view:'summary'\|'page', form? }`)、`plugins.bundle.config`(键 = 包名)、`plugins.item`(list)。❌ `settings.plugin.item` 不存在 |
| 邮件提示栏 | **`conversation.input.dock`**(`kind:'list'`,`scope:'session'`;输入框卡片**上方**的全宽带,展开不遮挡历史对话)。老外壳回退 `conversation.input.overlay`(输入框内浮层)。会话级 prop `inputActions` = `{captureInsertion, insertText, setDraft, …}` → 点选邮件把坐标插进输入框 |
| 远程限制 | 非 loopback 页面 `mode === 'memory'`,设置写**不落 host**;桌面/loopback 才是 `host` |
| 自建数据通道 | 官方通道**只承载配置**;状态与动作走 **loopback-only webServer 路由** + 同源 `fetch`(范本:`opencode2dsh/src/ip-pool-settings/bridge.ts`,信任判定 = loopback socket + 规范 Host + same-origin) |

## 3. 目标架构

```
mailbox/ (单包双半边)
├─ index.js         host:13 工具(auth/folders/list/read/search/send/notify/update
│                    + stats/archive_search/tag/facts/digest;write.enabled 时再 +mark/move = 15)
│                    + watcher + 回环桥 + 运行时设置热应用  ← ✅ 已有(M6.1/M6.3)
├─ client.js        browser:输入区浮动栏(conversation.input.overlay)+ 行配置卡  ← ✅ M6.2/M6.4
├─ package.json     增 exports["./client"] + dsh.client 声明                    ← ✅ M6.0
├─ schema.js(CH)    改 import 真 schemastery(3.18.4,装进 mailbox/node_modules) ← ✅ M6.0
├─ test/            ✅ 已入库:24 个套件 + harness.mjs + run.mjs(**1545 断言**)
│   ├─ run.mjs              一键跑全部(纯离线:不联网、不需要令牌)
│   ├─ parser/literal/stream/mime/search-local/mutf7   Phase 1 缺陷护栏 + 真实字节夹具
│   ├─ store/sync/notify/settings/notify-tool/update/log/smtp-guards
│   │                      存储/watcher/通知/运行时设置/工具端到端/自更新/日志/SMTP 护栏
│   ├─ volatile-config/client-bundle/client-card/host-settings/bridge/client-bar   M6 配置链与 UI
│   ├─ ft/tools-m4/llm     M5 检索 / M4 工具面 / M7 语义与隐私护栏
│   ├─ docs                文档守卫:套件清单↔run.mjs、工具面 13/15、schema 版本、md 无 BOM/乱码
│   └─ fixtures/fetch_raw.bin   真实 IMAP 响应与邮件字节(勿改)
├─ tools/docs-audit.mjs   ✅ 跑全套并比对文档里写的断言数/套件数(0=一致;M6.5 收口命令)
└─ lib/
   ├─ imap.js / smtp.js / mime.js / oauth.js   ✅ 已有(Phase 1 已修)
   ├─ mutf7.js ✅ · schema.js(M6.0 起改真 schemastery)· tool.js ✅ · log.js ✅(M2.1)
   ├─ config.js   ✅ 部署层 schema + 默认值 + profile 检测 + IM 同步状态
   ├─ settings.js ✅(M3.3)**运行时设置层**:字段表/校验/原子落盘/分层叠加/diff
   │                ← M6.1 起降级为"volatile 快照的规范化 + 无 settings 服务时的兜底 + 一次性迁移源"
   ├─ store.js ✅ **存储适配层** · backend-sqlite.js ✅(唯一使用 node:sqlite 的文件)
   ├─ sync.js  ✅ watcher:水位/增量/健康/退避/单实例 + 运行时热应用
   ├─ importance.js ✅ 重要性评分(规则打分) · digest.js ✅ 启发式摘要 + (M7) LLM 摘要
   ├─ ft.js    ✅(M5)二元分词倒排索引 + 字段权重 · search.js ✅ 归档检索门面(q/tag/日期 + 模式提示)
   ├─ llm.js   ✅(M7)脱敏/外送封装/隐私闸门/审计/串行队列/降级
   ├─ notify.js ✅ dshIm 投递 + 过滤 + 批次 + 失败不推水位
   ├─ host-settings.js ✅(M6.1)宿主配置单一真相(读/写/迁移) · bridge.js ✅(M6.3)回环 HTTP 桥
   ├─ update.js ✅(M4)**插件自更新**(status/check/install/reset;不自动重启 DSH)
   └─ tags.js / facts.js ❌ **v1.2 的计划已取消**:标签与 facts 直接落在 store.js 的领域接口 + tools-m4.js 的
      工具层(不单独成文件);语义打标在 llm.js。**树里不再画不存在的文件**。

数据布局(DSH_PROFILE_DIR 下):
  mailbox/archive.db                        归档/元数据/标签/facts/索引
  mailbox/eml/<账户>/<文件夹>/uid_<n>.eml   仅 archive.mode=full
  mailbox/attachments/                      可选
  mailbox/tokens/                           现有
  mailbox/state.json                        运行健康(浮动栏快读)
  mailbox/watcher.lock                      单实例互斥(见 M2)
```

## 4. 模块分解

### M0 · 探针 spike(0.5–1 天,**先做**)
- **① 浮动栏锚点调研** → ✅ **已定论(2026-10-15)**:
  - **锚点 = `conversation.input.overlay`**(输入区浮动层);备选 `conversation.composer.dock` / `conversation.input.dock` / `conversation.input.attachments`。
  - ⚠️ **2026-10-27 升级(M6.6)**:锚点改到 **`conversation.input.dock`**(输入框卡片上方的全宽带)。原因:`overlay` 的展开浮板是**绝对定位**,会**盖住上方历史对话**;`dock` 在正常流里,展开只**压矮聊天区**(聊天区自己滚动),历史照样能看能滚。老外壳没有 dock 槽位时仍回退 overlay(行为不倒退)。
  - 注册契约(取自官方 `dsh-client-ui-input-trigger` 真实范例):
    ```js
    scope.slots.inject("conversation.input.overlay", () => scope.slots.register({
      name: "conversation.input.overlay",
      id: "mailbox-statusbar",     // 本条目唯一 id
      order: 10,                   // 排序
      locale: NS,                  // 可选:locale namespace(组件拿 t)
      inject: (sessionId) => ({ … }) // 每 session 的 props(可返回 store/回调)
    }, Component));                // React 组件
    ```
  - 关键语义(官方注释原话):**"Closed state renders null (the overlay slot stays mounted)"** —— 槽常驻、组件自行返回 null 表示收起,天然支持"可展开/可收缩"。
  - ✅ **原开放问题已解(2026-10-15 实测于 0.2.0-rc.2)**:客户端半边**不 import 裸标识符**,而是
    `window.__ModuleLoader__.load({ id, factory: (require) => … })` **闭包工厂**,用 `require()` 从外壳
    **冻结平台表**取依赖 —— 实测 9 个种子:`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、
    `@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots`、
    `@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-dockkit`。
    ⇒ **可以零构建**(手写 CJS 闭包 + `React.createElement`,不写 JSX),不需要打包步骤;
    `ctx.slots` 同样来自该表。依据 `dsh-client-modules/README.md:34,46,80`;
    槽位权威表在 `dsh-cordis-client-runner/lib/client.js`(实测 90 个 key)。
  - ⚠️ **仍需在 M6.0 验证的一点**:外壳是否在**桌面版**同样 seed 这张表(现成的 opencode2dsh 0.3.12
    行配置卡在桌面版可用,已构成强证据,但 spike 要拿到本插件自己的实证)。
- **② 回归测试入库** → ✅ **已完成(2026-10-15,并持续增长到 24 个套件 / 1545 断言)**:`test/` 下 **24 个套件** + `harness.mjs` + `run.mjs`,**1545 个断言全绿**,覆盖 Phase 1 全部 13 个缺陷,并带真实字节夹具(`fixtures/fetch_raw.bin`:22498 B 真实 IMAP 响应 / 22430 B 真实邮件)。运行方式:**`node test/run.mjs`**(纯离线,不联网、不需要令牌)。
- **③ M0 期间额外发现并修复**:原始 8bit 头部(非 encoded-word 的裸 UTF-8)被解成乱码 → 会让**本地中文检索漏命中**、列表主题显示异常;已在 `mime.js` 加 `fixRaw8bit()`(带替换字符保护,不误伤 latin1/GBK),并补了真实邮件字节端到端用例。
- 验收:✅ 一条命令跑完全部回归(68/68);✅ 锚点有明确结论。
- **M0 状态:✅ 完成 → 进入 M1**

### M1 存储层(store.js + backend-sqlite.js)
- `store.js` 只暴露领域接口(`upsertMessage / queryStats / tag / fact / index / search / state`),**node:sqlite 只出现在 backend-sqlite.js** —— 它是 experimental API,DSH 升级可能变;换后端不动业务代码。
- 表结构与迁移幂等;modified-UTF7 文件夹名解码。
- **保留策略**:`retentionDays` / `maxBytes` / `pruneRaw`(修剪 .eml 保留元数据+索引);按 `message_id` 跨文件夹去重。
- **facts 修订链**:`facts` + `facts_history`,新值 supersede 旧值,查询返回最新已验证 + 可追溯历史。
- 处理 `node:sqlite` 的 ExperimentalWarning 噪音(统一收敛,不污染 host 日志)。
- 验收:三档模式各建库正确;重复写入幂等;保留策略按配置生效;事实修订可追溯;`test/store` 全绿。
- **✅ 已完成(2026-10-15)**。交付:
  - `lib/store.js`(领域接口 + SQL + 迁移 + 保留策略)、`lib/backend-sqlite.js`(**唯一**接触 `node:sqlite` 的文件,并吞掉 ExperimentalWarning)、`lib/mutf7.js`(双向编解码)。
  - 迁移按 `meta.schema_version` 递增,重复打开幂等;`tokens` 倒排表已预建(M5 用)。
  - `modeFlags(mode)` 把三档模式落成 `{metadata, raw}` 两个开关:`online` 不写消息行/不落原文且打标签明确报错;`metadata` 落信封不落原文;`full` 全落。
  - 保留策略只剪原文、**保留元数据与索引行**;按 `retentionDays` 与 `maxBytes` 两条路径,并带"记录异常不死循环"的保护。
  - `upsertMessage` 采用**局部更新**语义(只覆盖显式提供的字段),避免轻量重写把 `date_ts` 等抹成 NULL。
  - 测试:`test/store.test.mjs` + `test/mutf7.test.mjs`,全套 **139 断言**在 PATH node(24.3)与 **DSH host node(24.21)** 上均全绿。

### M2 watcher(sync.js)
- `inject:['tools','timer','settings',…]`,apply 内 `ctx.interval(pollIntervalSeconds)`。
- 每轮:逐账户/文件夹 → STATUS → `SEARCH UID (last+1):*` → 按 `archive.mode` 决定抓取深度 → 入库/打标/评分 → 摘要 → 通知 → 推水位。
- **首轮只建水位**(D10:不回补);`archive.backfill` 保留为显式开关,默认关。
- **单实例互斥**:`watcher.enabled` 开关 + `watcher.lock`(绝对路径 + pid + 心跳过期),避免 desktop/web 双 profile 同时跑导致**双份提醒 + 双份归档**。
- 健康与退避:连续失败×2 指数退避(上限 30min);`UIDVALIDITY` 变更 → 水位作废重扫;状态写 `sync_state` + `state.json`。**R3/R4(2026-11-30)**:`lib/errors.js` 把裸错误分成六类(auth/throttled/folder-missing/tls/provider-quirk/network)并各给一句可执行提示;`sync.js` 按账号停泊(令牌失效 → `health=auth-error`、30 分钟后再试;被限流 → 指数退避),健康账号不再被坏账号拖进全局退避。
- **影子期起点**:M2 完成即让插件 watcher 常驻运行(通知关),与旧实现并行攒证据,持续到 M8。
- 验收:新邮件 ≤ interval+5s 检出;重启不重不漏;拔网线 5 分钟恢复后追平;双实例只有一把锁。
- **✅ 已完成(2026-10-15)**。交付:`lib/sync.js`(水位/基线/UIDVALIDITY 重扫/单封失败容忍/健康退避/单实例锁/保留策略/`state.json` 快照);`lib/imap.js` 增 `searchUidsSince()`(含 **Exchange `UID n:*` 越界返回全部**的著名坑,按 uid 再过滤);`lib/config.js` 扩 `folders/pollIntervalSeconds/watcher/archive`;`index.js` 用 `ctx.inject(["timer"])` 起 watcher(软依赖:没有 timer 也不影响 6 个工具)。
  - 两处**离线测试抓不到、实盘才暴露**的真 bug 已修:① 忘了调 `client.connect()`(假客户端不需要连接);② `start()` 返回对象的 `stop()` 里 `this` 指向该对象而非 watcher → `releaseLock(undefined)` 静默失败、**锁永久泄漏**。
  - 实盘验证(真实 IMAP,自备测试邮箱):首轮建基线 uid 4518 → 无新邮件 → 水位人为回退后正确抓到 uid 4515 入库;快照/锁/释放全部符合预期;临时库已清理。
  - 测试:`test/sync.test.mjs`(16 组场景)。
  - ⚠️ 已知差异:单实例锁在**配置的数据目录**里。desktop/web 两个 profile 若各自用默认目录,锁互相看不见 → 想真正互斥(也是共用归档)需在 config 里把 `dataDir` 写成**同一个绝对路径**。
  - **首次真机启动失败的真根因(2026-10-15,靠读库反推)**:`scope.dshIm` 直接访问**未注入**的服务属性 → cordis 抛 `cannot get property "dshIm" without inject` → bootWatcher 的 IIFE 崩在"开库之后、启动 watcher 之前"(库里 schema v2 已建、`sync_state` 为空、无 lock/state.json)。
    修法:① 读宿主服务一律用 **`ctx.get(name)`**(官方非抛错入口);② 通知初始化整段 try/catch(**绝不允许拖垮 watcher**);③ `resolveImTarget` 加 5s 超时;④ timer API 校验,拿不到就明确报错。
  - **可见性(M2.1)**:新增 `lib/log.js`(落盘 `<dataDir>/mailbox.log`,512 KB 轮转,写失败降级;同时回显 console 与 cordis `ctx.logger`)与 `tools/inspect.mjs`(一条命令看日志/快照/库统计)。
    教训:**桌面版 host 的 stdout 不落盘**(`AppData\Roaming\@deepseek-ai\dsh-desktop\logs` 只有崩溃日志),没有日志文件就只能靠读库反推。

### M3 通知(notify.js + importance.js + digest.js)
- **重要性评分**(v1.1 新增,直系"重要信息"诉求):规则打分 —— 已知联系人/标签命中、行动词(截止/invoice/验证码/urgent/reply needed)、附件数、是否回复我方邮件、发件人域名白/黑名单。
- 分发策略:高分**立即推**;低分**合并进日报**(不打扰);阈值可配;支持静音时段。
- `ctx.dshIm.send(botId, targetId, text)`;单轮多封合并(batch=5)。
- 摘要:发件人、主题、正文关键行(剥离页脚/导航/签名)、附件清单、操作词高亮。
- 过滤:`notify.filter.skip/only`(与 tags 规则同语法)。
- **全部通道失败 → 不推水位**,下轮重发。
- 验收:高/低分邮件走了不同路径;实发邮件收到带摘要通知;filter 生效;断网收尾不丢报。
- **✅ 已完成(2026-10-15,代码与离线测试)**。交付:`lib/importance.js`(确定性评分 + 规则标签 + 营销压制)、`lib/digest.js`(去页脚/关键句/摘要/日报组装)、`lib/notify.js`(过滤 → 评分分流 → 静音时段 → 文本组装 → 注入式投递)。
  - 关键语义:**通知先于水位提交** —— 投递失败(`ok:false`)时不推进水位,下轮重发(宁重复不漏);而邮件本身已入库,数据不会丢(有跨模块测试锁住)。
  - 产品判断:验证码权重给到 **+70**,单独就能越过默认阈值 60 —— 10 分钟有效的码进日报毫无意义;营销/批量邮件压到 ≤20,永不打扰。
  - `archive.snippet`(默认 true):即使 metadata/online 模式也抓一次正文抽 snippet(**不落盘**),否则通知只能重复标题。
  - 投递通道注入式:dshIm 缺失或未配 `botId/targetId` 时**只关闭通知**,不阻断归档,并打印获取目标的指引。
  - 测试:`test/notify.test.mjs` + `sync.test.mjs` 的 T15/T16(通知失败/成功 × 水位推进)。
  - ⚠️ **决策已定(2026-10-15):采用 B —— 真正的「每日汇总」**。低优先邮件缓冲进 `digest_queue` 表,到 `notify.dailyDigest.at`(默认 08:00)**每天汇总一条**;投递失败**不记账、不清缓冲**,下轮重试。日报与 IMAP 解耦(数据在本地缓冲),所以 IMAP 挂了也能发。
- **投递通道注入式**（M3 修复）:dshIm 缺失或未配 `botId/targetId` 时**只关闭通知**,不阻断归档,并打印获取目标的指引。
  - 如果 `botId/targetId` 留空,插件会调用 `resolveImTarget` 自动发现,并列出候选供用户选择(详见下文 M3.1)。
  - 如果不想启用 IM,直接关 `notify.enabled` → 只留痕,浮动栏显示。
- **目标自动发现**(M3.1,响应用户提议):没手填 `botId/targetId` 时,用 `ctx.dshIm.listBots()` + `listTargets(botId)` 自动挑选 —— 优先名字像邮箱的候选,其次唯一候选;多个候选则**列出候选供用户选择**,通过 `mailbox_notify(action="targets")` 展示给用户,再用 `action="set-target"` 选定(**免重启**,写入设置层)。
  - ⚠️ **v1.2 勘误**:此条曾说"Desktop 版没有插件自带的图形化配置页 UI,只能改 `cordis.patch.yml` 并重启"。
    **该结论已被证伪**:同一台桌面版上,`@opencode2dsh/dsh-plugin@0.3.12` 的"IP 池"配置卡、`@xmanrui/dsh-im@4.38.0` 的
    "IM机器人"设置分区**都在 Desktop 里正常工作**。真正的原因不是"Desktop 不支持",而是我们当时**没接对宿主契约**
    (见 §2.4 / 内部复核记录)。
  - ✅ **现状(实测)**:`dshIm` 服务已就绪;本机目标未选定(`pending-auto-discovery`)⇒ 通知只留痕。
    在 M6.1 完成前,仍可用 `mailbox_notify(action="set-target")` 免重启选定。
- **浮动栏兜底**(M3.2,响应用户提议):每条通知**无论 IM 是否可用都先写 `notices` 表**,`state.json` 快照里带 `notices` 与 `digestQueue`;M6 的输入框浮动栏直接读它展示"有什么新邮件"。没有投递通道时 `ok=true`(绝不能因为没通道就把水位卡死)。
  - 存储迁移升到 **v2**(`digest_queue` + `notices`)。测试:316 断言(含 T17 日报调度:未到点/空缓冲/当天已发/成功清空/失败保留)。

### M4 工具面扩展 —— ✅ **已完成(2026-10-16)**
> **状态**:5 个工具全部上线(`lib/tools-m4.js`,约 700 行),`mailbox_search` 已加 `source: live|archive`。
> 实现要点与验收证据见 `test/tools-m4.test.mjs`(离线:真 store + 假 IMAP)。

| 新工具 | 说明 | 状态 |
|---|---|---|
| `mailbox_stats` | 各账户/文件夹计数、未读、最近一封、健康、上次检查、索引规模、LLM 开关;`action=reindex` 重建索引;`action=llm_audit` 看外送审计 | ✅ |
| `mailbox_archive_search` | 本地检索(可用范围取决于 `archive.mode`);命中字段/分数可见 | ✅ |
| `mailbox_tag` | action=list/set/unset/show/auto;规则标签自动打(幂等,不覆盖手动) | ✅ |
| `mailbox_facts` | action=list/show/digest/set/verify;证据回查 + 修订链 + 改动即清核验标记 | ✅ |
| `mailbox_digest` | 时间窗要点汇总(LLM 可选,启发式兜底);`queued=true` 看日报积压 | ✅ |
- 现有工具保持;`mailbox_search` 加 `source: live|archive`(live 下传 `q`/`tag` **明确报错**,不静默忽略)。
- 验收:facts 每条带证据与核验结论 ✅;检索命中测试集(2 字中文词/英文/发件人/日期)✅。

### M4.5 写操作工具 —— ✅ **已落地(D13,2026-10-16)**
**能力现状**:协议层已实现 `setSeen()` 与 `move()`(Phase 1 就在),scope 已含写权限 —— **技术上没有障碍,差别只在工具面是否暴露**。

已实现(`lib/tools-m4.js` 的 `buildWriteTools`):
- 暴露 `mailbox_mark`(已读/未读)与 `mailbox_move`(移动到文件夹);
- **`write.enabled: false` 默认关闭**,开启后才注册这两个工具(实测:关时 13 个工具、开时 15 个);
- **不做**:删除邮件(EXPUNGE 不可逆)、规则驱动的自动分拣(那是 agent 业务逻辑,不属通用插件);
- 工具描述写明"**仅在用户明确要求时调用**;本插件不做删除";
- 附带体验:标记**同步更新本地归档行**(拿不到也不报错),移动**明确告知"本地旧记录仍在原文件夹"**(不假装同步);
- 验收:开关关时工具不存在 ✅;开启后命令形状与幂等有测试断言 ✅;**真机网页端可见性待一次人工确认**(与 M6.5 的 checklist 合并执行)。

### M5 全文检索(ft.js) —— ✅ **已完成(2026-10-16)**
- **二元分词(CJK)+ 分词(latin)倒排索引**(`lib/ft.js`),字段权重 subject 5 > from 4 > to 3 > attachment 2 > body 1;`MAX_TERMS=24`。
- **与 D12 强耦合**:正文**只在 `archive.mode=full`** 下入索引;`metadata` 只索引标题/发件人/收件人;`online` 完全不落索引(§7.1)。
  非 full 模式下所有检索入口都会**明确回**"当前 archive.mode=…:正文未入索引"。
- 文本类附件(txt/html/csv)纳入;**PDF 文字层**列开放问题(§8-2)。
- 存储侧:`tokens` 表 + `indexMessage/deleteIndex/tokenRows/indexStats/filterRefs`;入库当轮同写索引,失败只丢一封不影响抓取;
  `mailbox_stats action=reindex` 可从老归档**本地重建**(full 模式会重解析 .eml 补正文词条)。
- 验收:**固定 20 封语料 × 10 条查询命中率 ≥95%** ✅(实测 100%);**5000 封查询 <300ms** ✅(实测见 `test/ft.test.mjs` 预算断言);
  非 full 模式明确回话 ✅。

### M6 UI(client.js)—— 🚧 **已勘误并拆成 M6.0–M6.5(2026-10-15)**

> **权威细节全部在 内部复核记录**(契约、证据、验收、风险、回滚)。此处只留索引与顺序。
> v1.2 写的"GUID 改配置即时生效(desktop 需重启 App)"**是错的**:走宿主 volatile 链路时
> **免重启且不重挂 fiber**(见 §2.4);"desktop 需重启"只适用于**改 `cordis.patch.yml` 手写行**的场景。

| 子步骤 | 内容 | 人日 | 完成判据 |
|---|---|---|---|
| **M6.0** | Spike:`mailbox/node_modules` 装 `schemastery@3.18.4`;`Config` 加**一个** volatile 节点(拟名 `runtime`);加最小 `client.js` + `dsh.client` 声明;重启桌面版看"配置"控件 | 0.5 | ①卡片出现 ②改值落 `profiles/desktop/cordis.patch.yml` ③日志有 `loader/volatile-update` 且**无** `partial-dispose` · **✅ ①②③ 均已在 2026-10-15 真机确认**(宿主侧 16/16 字段验证通过,见 内部复核记录 §M6.0 实测结果);回归确认并入**附录 B** |
| **M6.1** | host 单一真相:16 个运行时字段收进 volatile 节点;`apply()` 读 `{get()}` + 订阅 `loader/volatile-update`;`mailbox_notify` 改经 `ctx.get('settings')` 写;`settings.json` 降级为一次性迁移源 | 1 | `mailbox_notify status` 与卡片同源;旧文件导入幂等;断言全绿 · **✅ 已完成**:`lib/host-settings.js` + `lib/config.js resolveTop` 单一来源,`settings.json` 首次启动自动迁移为 `settings.json.imported` 并留档,冲突**绝不回退写文件**(e2e 用例在 `test/host-settings.test.mjs`) |
| **M6.2** | 行配置卡(零构建 `client.js`):`whileServed(['mailbox'])` + `plugins.row.config`,key `dsh-postbox#mailbox`;`summary`/`page` 两档;离线 bundle 测试 | 1–1.5 | 真机改 3 个字段免重启生效;远程 Web 明确禁用;未服务时页面无痕 · **✅ 已完成**:`client.js`(React 来自外壳冻结平台表)+ `test/volatile-config.test.mjs` / `test/client-bundle.test.mjs` / `test/client-card.test.mjs`;真机改值落 `profiles/desktop/cordis.patch.yml` 已实测;**远程 Web(`mode:'memory'`)只读**由 `isWritable()` 判定 + 中英文提示条,已离线断言(控件 `disabled`、提示条渲染) |
| **M6.3** | host↔client 数据通道:loopback-only webServer 路由(`/api/mailbox/status`、`/check`) | 0.5 | 非 loopback 403;同源可用;`check` 后水位快照前进 · **✅ 已完成**:`lib/bridge.js`,host 侧注册在 `index.js`;非 loopback → 403、未知路由 → 404、无 webServer → **静默不注册**(不污染日志),`test/bridge.test.mjs` 覆盖 |
| **M6.4** | 浮动栏:`conversation.input.overlay`,收缩/展开;数据源 = M6.3 | 1 | 新邮件 ≤ 周期+5s 反映;无通道降级不报错 · **✅ 已完成**:`client.js` 注册 `conversation.input.overlay`(`id=dsh-postbox#status-bar`,order 60),3 次轮询失败自动隐藏,**关通知仍显示计数(只留痕)**,`test/client-bar.test.mjs` 覆盖;**2026-10-27 起降级为"老外壳回退路径"(新外壳走 M6.6)** |
| **M6.5** | 文档与验收收口(含本次勘误的落地核对) | 0.5 | 勘误全部生效;人工 checklist 通过 · **🚧 文档侧已完成 + 口径已上守卫**:本文档 + README + 内部复核记录 全部更新;新增 `test/docs.test.mjs`(套件清单 ↔ `run.mjs`、工具面 13/15、`schema v3`、**md 无 BOM/无乱码**)与 `tools/docs-audit.mjs`(文档里写的断言数/套件数 == 真实运行);**附录 B 的 A 组需一次真机操作,自动化测不到** |
| **M6.6** | **邮件提示栏升级**(用户提出:在对话框上方加邮件信息栏):① 槽位从 `conversation.input.overlay` 换成 **`conversation.input.dock`**(输入框卡片**上方**的全宽带)—— 展开**不再遮挡历史对话**,只压矮聊天区;② **按邮箱切换**汇总与最近邮件(桥 `/status` 支持 `account` 过滤);③ **点选邮件把坐标插进输入框**(`inputActions.captureInsertion` + `insertText`,参数名直写,模型可直接调 `mailbox_read`);④ 展开面板**限高 `min(38vh,320px)` + 内部滚动**,老外壳无 dock 槽位时回退 M6.4 浮层 | 1 | 切账号显示该账号的汇总与最近邮件;点一封邮件 → 输入框里出现该邮件坐标;展开面板不覆盖历史对话 · **✅ 已完成**:`client.js` 注册 `conversation.input.dock`(`id=dsh-postbox#mail-dock`,order 10)+ `lib/bridge.js` 的 `account` 过滤;离线断言在 `test/client-bar.test.mjs`(⑥a–⑥d)与 `test/bridge.test.mjs`。**在线核对(2026-10-27,`cordis_inspect_query` + 回环桥探针)**:① `conversation.input.dock` 的 occupants 里确有 `dsh-postbox#mail-dock`(order 10,`active:true`),与官方 `todo`/`goal`/`queue` 并列;② 该槽位 catalog 的 standardProps 含 `inputActions` → 点选插入的依赖成立;③ 旧槽 `conversation.input.overlay` 已无 mailbox 条目(不会出现两个邮箱指示);④ 桥 `POST /api/mailbox/status` 带 `account` 时按账号收窄(0 封的账号 → `recent: []` 且无告警),不带 / 空白 / 非字符串 → 全局列表且 `recentAccount: null`。**唯一未做的是"肉眼看着它长什么样"**(本会话无浏览器控制) |
| **M6.7** | **提示栏四修**(用户实测反馈):① **选中页签没高亮、没选中的反被框住** —— 根因是每个页签都带 `border:1px solid transparent`、选中态只补 `borderColor`,于是"有没有边框"被当成选中信号,而点击后的**焦点环**留在旧页签上 ⇒ 改为**实心填充**区分(所有页签 `border:none` + `outline:none`,选中 = `bg-layer-2` 实心 + 主色 + 加粗),未读徽标从报错红换成品牌色;② `dock_last_check` 口径简化为 **`Last Check`**(不再中英混排);③ **"立刻检查"名不副实** —— 桥的 `/check` 回传的 `status` 用 `recentLimit:0` 构建 ⇒ recent 恒空、界面闪一下,且客户端**失败被吞掉**(失败 `setError` 紧接着 `/status` 成功又 `setError(null)`);改为回传真实 recent + `after:{fetched,failures,folders,watcherRunning,at}`,客户端把结果说成人话(「已同步:N 封新邮件」/「已同步:没有新邮件」/「同步失败:<原因>」)并在**收起态也能看见**;④ 展开/收起与立刻同步改成**图标**(手写 SVG 箭头/刷新,图标包不在客户端冻结平台表里) | 0.5 | 选中态一眼可辨;时间口径统一英文;点"同步"能看出真的连了服务器并给出回执 · **✅ 已完成**:离线断言在 `test/client-bar.test.mjs`(页签高亮/图标/口径/回执文案)与 `test/bridge.test.mjs`(`check` 回传 `after` 与真实 recent)。⚠️ **宿主半边要重启 DSH 才生效**(2026-10-27 实测:运行中的宿主仍只有旧的 `/check`;客户端半边刷新页面即生效) |
| **M6.8** | **顶栏汇总重做**(用户反馈:提示框前端的未读/合计要随布局样式优化):把「3 封未读 · 共 12」这种**句子**拆成**对齐的指标块** —— 数字 `tabular-nums` 固定字宽(位数变化不再让整行抖动)、单位降级为次要色小字、指标之间用细分隔线;新增纯函数 `summaryParts(view, sel, unseen)` 承载规则(① 未读为 0 **不出现**(0 没有信息量),② 有新留痕时「N 新」用醒目实底药丸排在最前 —— 它是 channel=local 时唯一的提醒面,③ 合计恒显)。同时**去重**:未读/合计此前在"左侧句子 + 页签徽标 + 右侧 meta"三处重复,现在左侧只出指标、页签只留未读徽标、右侧只留账号名/时间语境;状态点按钮收成 18×18 正方形热区(里面已无文字,不必再撑成药丸) | 0.5 | 数字位对齐、扫读一眼抓到未读与合计;不再三处复述同一件事 · **✅ 已完成**:离线断言在 `test/client-bar.test.mjs`(⑥b2 指标块规则 + 渲染文案),四种状态(常规/有新留痕/零未读/单账号)实渲染核对 |
| **M6.9** | **提示栏整个消失(真机回归修复)**:DSH 重启后端口从 55801 变 52681,`inspect Slots` 显示 `conversation.input.dock` **没有**任何 occupant(配置卡在、提示栏没了)。**根因**:`apply()` 里拿 `slots.spec(DOCK_SLOT) !== undefined` 当"外壳有没有这个槽位"的守卫,而 renderer 的 `slots.spec(key)`(`SlotRegistry.spec` → `_core.spec`)**只查 register 声明过的** spec;`conversation.input.dock` 由 **factory**(`conversation.content`)动态声明、渲染期走的是 `_core.specDynamic` ⇒ `spec()` 返回 `undefined` ⇒ `hasDock=false`;同时 `conversation.input.overlay` 也是动态声明(`an entry in "conversation.composer.bar"`)⇒ `hasOverlay=false` ⇒ **两条分支都不成立、什么都不注册**。(`plugins.row.config` 是 register 声明,所以它照常工作 —— 这正是"卡片在、提示栏没了"的原因。)**修法**:判据改成"spec 说没有 dock **但有** overlay ⇒ 老外壳走浮层;否则一律押 dock"(该形态下两个 spec 都是 undefined ⇒ 押 dock),与官方 QueueDock 的"不加守卫直接 inject+register"一致。**回归用例**:`test/client-bar.test.mjs` ⑥a 新增"spec 查不到 dock(factory 声明)→ 仍要注册提示栏"等 3 条 | 0.5 | 提示栏在任何外壳形态下都挂在正确槽位 · **✅ 已完成**:4 种外壳形态(spec 全 undefined+dock 在 / spec 查得到 dock / 只有 overlay / 两槽位都没有)离线逐一核对,断言 1935 全绿 |
| **M6.10** | **账号配置迁移到运行层**(用户提出:可否把邮箱配置都放进运行层、别写部署层,这样好维护管理):两处 `cordis.patch.yml` 的**部署层 `accounts` 全部清空**(包内 `insert:` 行改成 `config: {}`,profile 普通行删掉 `accounts:`、只留 `runtime:`);两个账号(**`Peer`** / `c_c`)完整写进 `config.runtime.accounts`,即运行层。**机制依据**:`index.js:224-231` 的 `runtimeRawOf()` 先把 volatile 运行层的 `accounts` 按 email 并进 `raw.accounts`,**之后**才交给 `resolveTop` ⇒ 部署层留空也能解析(`lib/config.js:90` 的"accounts 为空"抛错不会触发)。**注意与 `STRUCTURAL_FIELDS` 的关系**:`lib/settings.js:60-62` 把 `accounts` 列为结构性字段,指的是**宿主配置页自身的字段模型**(配置页不把 accounts 当普通可编辑项),**不是**说运行层读不到它 —— 两条路径不同,别混。**令牌不受影响**:`token_<email>_at_outlook.com.json` 按 email 命名,与配置放哪一层无关 ⇒ 迁移不丢授权。**部署层清空的收益**:账号增删改改一处即可,且运行层改动免重启。<br>⚠️ **首次交付翻车并已修复(2026-10-28,重要教训)**:按上述改完后真机**插件整个激活失败** —— `ValidationError: invalid config: $.accounts missing required value (at accounts)` / `dsh: warning: 1 entry did not activate mailbox (dsh-postbox)`。**根因**:`index.js` 的 `Config` schema 把 `accounts` 标了 `.required()`,而 **Schema 校验发生在 `apply()` 之前、只看部署层 config 本身**,看不到 volatile 的 `runtime.accounts` ⇒ "部署层留空"直接被判非法,`runtimeRawOf` 根本没机会跑。**当初为什么没测出来**:验证只调了 `resolveTop(runtimeRawOf(cfg))`,**跳过了 schema 这一层** —— 而那正是唯一会拒绝的环节(离线用例 B/D 全绿,因为它们压根没经过 schema)。**修法**:去掉 `.required()`;「至少一个账号」的语义交给 `resolveTop()`(`lib/config.js:90`)兜底,它看得到合并后的结果。**回归用例**:`test/volatile-config.test.mjs` ⑨ 新增 11 条(1935 = 1924 + 11),且**必须走 `Config()` 完整 schema**;已实测"把 `.required()` 加回去 ⇒ 用例立刻报 `$.accounts missing required value`",证明是真护栏而非摆设 | 0.5 | 部署层不再出现任何邮箱;改账号只需动运行层一处 · **✅ 已完成(含回归修复)**:两处 patch 清空并留注释;`Config(runtime-only)` 通过、`Config({})` + `resolveTop({})` 仍拒绝空账号(兜底未削弱);`run.mjs` **1935 断言全绿**,docs-audit ✓。⚠️ **宿主半边需重启 DSH 才生效** |
| **M6.11** | **诊断面包屑 + dock order**(用户授权"改上去"):`client.js` 的 `apply(ctx)` 里两处静默失败点(`ctx.slots` 不可用直接 return、`slots.inject/register` 抛异常被吞)加 `[mailbox-client]` 面包屑(info 级,不刷红);`DOCK_ORDER` 10→**15**(避开 goal=10,与 todo(0)/queue(20) 错开)。**回归用例**:`test/client-bar.test.mjs` ⑥c 新增 6 组(不可用留面包屑/成功路径至少 4 条/✔ 已注册/order、id 一致/info 级),**变异测试**证明还原任一修复点对应用例立刻变红 | 0.5 | 静默失败可从 console 定位 · **✅ 已完成**:断言 1921→**1956** 全绿 |
| **M6.12** | **提示栏"重启后不出现"的真根因**:`mailbox/package.json` 的 `dsh.client` 只有 `inject:[settings, plugin-manager]`、**没有 `immediately:true`** ⇒ 按加载模型(dsh-client-modules 浏览器半边:boot manifest 把行分 `modules`(immediately=true ⇒ 开机物化)与 `plugins`(仅 create loader 条目,物化延迟到 inject 条目激活)),mailbox 客户端模块只在**打开设置/插件管理页**时才物化 ⇒ 新鲜页面上 `apply` 永不运行 ⇒ dock 永不注册。这解释了历次"重启后提示栏消失""打开设置才出现/报 TDZ"(设置页物化时撞上旧字节)。**修法**:`package.json` 加 `"immediately": true`(与 `dsh-client-hmr` 同形)。**机制依据**:`.tmp/cmclient.js` L137-140(`plugins.push`→`modules` 分流)、L526-539(`reconcile` 只对 `manifest.modules` 行 prefetch+import+create)。**包元数据宿主侧缓存到重启** ⇒ 需重启 DSH 生效 | 0.5 | 开机即物化,提示栏不依赖设置页 · **✅ 代码已改**,待真机复验 |
| **M6.13** | **账号网格删除 + 已读可视化 + 「标为已读」写回**(用户截图反馈):① 展开面板里那张「Accounts Monitor」网格(`c_c (Inbox:2) | Peer (Inbox:9)`)与顶部账号页签**信息重复**,而且整块**不可操作**(既不切号也不跳转)⇒ **整块删除**,账号维度统一交给页签(色点 + 未读徽标),`accountGridCells` 保留为纯函数备用;② **不同邮箱不同色** —— `ACCOUNT_ACCENTS` 固定调色板按 `view.accounts` 顺序取色,页签色点、邮件行左竖条、别名小字共用同一色(`accountAccent` 纯函数,顺序稳定 ⇒ 颜色不跳);③ **已读/未读深浅区分** —— 未读 = 账户色 3px 左竖条 + 主色加粗 + 别名加粗,已读 = 竖条透明 + `opacity .55`,去掉原来那个脏兮兮的 `● ` 前缀;④ **未读行右侧「标为已读」** —— 走新路由 `POST /api/mailbox/mark-seen`(`makeBridgeHandlers.markSeen`),只翻服务器 `\Seen`(单封 `setSeen` / 整文件夹 `setSeenBulk` 每批 200),随后 `syncSeenFlags` + `ackNoticesForSeen` 同步本地归档,再重拉 `/status` 让徽标/页签/行深浅一起变;⑤ 顺带把"看详情算不算已读"的口径写进工具描述:`mailbox_read` 默认**不**改状态,用户明确要求看某封内容时应传 `markSeen=true` | 0.5 | 面板不再重复、不同邮箱一眼可分、未读一眼可辨、不点详情也能标已读 · **✅ 已完成**:离线断言在 `test/client-bar.test.mjs`(网格已删/两户仍在页签/色点唯一/未读竖条/已读降透明/未读行有「标为已读」而已读行没有)与 `test/bridge.test.mjs`(十条路由 + `markSeen` 的 missing-account/not-supported/bad-uid/默认 seen=true/整文件夹/失败码),`run.mjs` **2636 断言全绿**。⚠️ 宿主半边(桥路由 + 工具描述)**要重启 DSH 才生效**;客户端半边刷新页面即生效 |
| **M6.14** | **附件可点开 + 落盘位置/上限修正** (用户 m03234 需求): ① 修 **B14 落盘路径错位** —— 旧实现把 `dir` 的末段删掉再拼 `uid_N`,附件散落在 profile 根 (实测 5 个 `uid_*` 目录),改为 `path.join(dir, "uid_" + uid)`,历史目录已迁进 `attachments/`; ② 加**单封上限** `attachMaxBytes`(默认 25 MB,0=不限,结构性配置),超限记 `too-large` 不写盘; ③ 面板行上的 **📎 徽标可点**:只有一个附件直接打开,多个展开文件名按钮; ④ 新桥路由 `POST /api/mailbox/attachments`(清单)与 `POST /api/mailbox/attachment`(单件 base64), 浏览器解成 Blob 用新标签打开,**不落盘**,单件 >10 MB 拒传并提示改用 `mailbox_read saveAttachments=true`; ⑤ 顺带修 `mailbox_read` 输出里 `payload: undefined` 导致 DSH 报 `value is not lossless JSON`  | 0.5 | 附件落在该落的地方、不会悄悄撑爆磁盘、面板里点一下就看得见 · **✅ 已完成**: `test/attach-reply.test.mjs`(路径/幂等/上限/路径穿越)+ `test/bridge.test.mjs`(12 条路由、附件两 handler 的校验与错误码) + `test/client-bar.test.mjs`(徽标只在带附件的行、可点、展开列出多个附件),**2636 断言全绿**; ⚠️ 宿主半边(桥路由 + 面板数据)**要重启 DSH 才生效**,客户端半边刷新页面即可 |
| **M6.15** | **附件改为面板内预览(废弃弹窗)**(用户 m03638 反馈"点 📎 弹出另存为、多附件来回开关窗口很麻烦"):① 删掉 `openWindowSync` / `openAttachmentFile` 与新标签页方案,`client.js` 里**不再有 `window.open`**(源码看守钉住);② 新增 `previewKindOf(contentType, name)` —— 按 MIME + 扩展名把附件分成 `image / pdf / text / html / other`,**只有浏览器真能内嵌的类型才预览**,其余类型明说"不能内嵌"而不是让浏览器弹另存为(BUG 根因:PDF 走 `window.open(blob)` 时被浏览器当成下载);③ 预览区在提示栏里就地渲染:图片 `<img>`、PDF/文本/HTML `<iframe>`(HTML 附 `sandbox=""`)、其它给「下载」;④ 单附件点开即预览,多附件在行下展开名字条并**自动预览第一个**,点名字切换(选中项描边高亮),`closePreview()` 统一回收 objectURL(防内存泄漏);⑤ 「下载」按钮走 `<a download>`(唯一可靠的存盘方式);⑥ 顺带修 `attachList` 与预览的联动:换行/收起都会先释放旧的 blob URL | 0.4 | 点 📎 直接看到内容、不再另存为、多附件不再开一堆窗口 · **✅ 已完成**:`test/client-bar.test.mjs`(不再 `window.open`、按 MIME 分类、图片 `<img>`、`<iframe>` 带 sandbox、`<a download>`、多附件切换、预览态渲染出 `img[src=blob:…]` 与「下载/关闭」),`run.mjs` **2636 断言全绿**; 仅客户端半边,刷新页面即生效 |
| **M6.16** | **架构三险(B5/B6/B7)**：① **B5 连接复用** —— `runFolder` 新增 `session` 参数，同账号所有文件夹共用一条 IMAP 连接（`openSession()`），TLS 握手 + XOAUTH2 从「每个文件夹一次」降到「每个账号一次」；建连接失败自动退回逐文件夹连接（失败仍按文件夹记账）；认证/网络类失败当轮直接收尾（不在坏连接上继续撞）。② **B6 单实例锁** —— 拿不到锁时日志从 `warn` 升到 `error` 并给出处置办法（关掉那个窗口 / 删 `watcher.lock`），新增 `this.lockHeld`，**`tick()` 在锁被另一个活进程持有时直接拒绝**（以前浮动栏「立刻检查」会绕过锁 → 两个实例同时抓同一批信、重复推送），返回值带 `refused:"lock-held-by-other"`；陈旧锁（持有者已死）照常接管。③ **B7 元数据维护** —— 新增 `archive.maintenanceDays`（默认 180 天，0 = 关）：`store.purgeGone()` 清「服务器上早已没有」的邮件行 + 标签 + 倒排词条，`pruneNotices()` 清陈年通知，`vacuum()` 把空间真正还给磁盘；挂在每轮 tick 里，只有真清掉东西才 VACUUM（且必须在事务外）。 | 1.2 | 多文件夹不再重复握手、第二实例不再重复推送、库不再只涨不缩且能收缩 · **✅ 已完成**：`test/sync.test.mjs` T22（2 个文件夹 = 1 次 connect / 2 次 open / 收尾关 1 次；建连接失败退回逐文件夹；auth 失败不再撞第二个文件夹）、T23（活进程持锁 → 拒绝且零命令；陈旧锁接管；`start()` 记 `error`），`test/store.test.mjs`（purgeGone 的窗口/词条/标签/不误删正常邮件、pruneNotices、VACUUM），`run.mjs` **2636 断言全绿**；`archive.maintenanceDays` 同时进了配置卡片与 `mailbox_notify action=status` 的字段表 |
| **M6.17** | **可配置参数 + 连接状态搬进配置页**(用户 m04404「我希望将可以配置的参数，链接状态等放到配置页面里，方便用户调配自己习惯的」): ① **运行层扩展** —— `SETTINGS_FIELDS` 加 `mail.bodyLimit`(200–20000,默认 4000)与 `mail.attachMaxBytes`(0 = 不限,默认 25 MB), `topPathOf()` 用 `top: bodyLimit/attachMaxBytes` 映射回 `resolveTop()` 的既有字段(两者都在调用时现取 → **下一次读信/落盘就生效**), `runtimeToConfigLayer()` 同步透传 `mail` 组,`Config` Schema 补部署层入口 `mail.bodyLimit/attachMaxBytes`; `writePath()` 改成缺中间节点时自建(踩过 `Cannot set properties of undefined (setting 'bodyLimit')` —— 运行层出现新分组时旧实现会炸); ② **状态卡** —— `buildStatusView` 新增 `health[]`(`store.listSyncState()` 的 health/lastOkAt/lastError)、`mail{}` 回显、`readonly{writeEnabled,llmSummary,llmSemantic,updateSource}`; 配置卡顶部新增「🔗 连接与同步状态」:后台检查在跑/暂停/锁、通知通道就绪、归档模式,逐「账户/文件夹」显示健康(正常/暂时失败/需重新授权/被限流)+ 授权与令牌剩余 + 上次成功同步(相对时间)+ 最近一次错误,并带「立刻检查」按钮; ③ **收发与内容组** —— 正文截断(字符)与附件上限(**MB 输入、内部存字节**的 `mbCtl`),外加两条只读回显:写工具开关(`write.enabled`,工具注册期读)与 LLM 语义(worker 快照),都写明「需重启」而不是假装能热改; ④ `mailbox_notify action=status` 的字段表补 `mail.bodyLimit` / `mail.attachMaxBytes` 两行; ⑤ `STRUCTURAL_FIELDS` 去掉 `bodyLimit`(它现在是运行层字段) | 0.6 | 卡片上能直接改「正文截断/附件上限」并立刻生效;一眼看出哪个账号需要重新授权 · **✅ 已完成**:`test/settings.test.mjs`(20 字段清单、样例覆盖、diff 全量)、`test/client-card.test.mjs`(21 项 == SETTINGS_FIELDS、4 组、状态卡/`/status`/`healthText`/`mbCtl`/只读回显 12 条源码看守)、`test/bridge.test.mjs`(`health[]` 与 `mail{}`/`readonly{}` 回显)、`test/notify-tool.test.mjs`(status 列出新增两项),`run.mjs` **2636 断言全绿** |

| **M6.19** | **验证码显示开关**(用户 2026-11-30 决定「加开关,默认给、可关掉」): 运行层新增 `notify.includeCodes`(bool,默认 true,免重启);`formatNotification()` 与 `dailyDigest()` 都接受 `includeCodes`,关掉时不再输出 `🔑 验证码 …` 行,且**摘要里同一串数字打码成 `••••`**(只藏 🔑 行不够 —— 2FA 正文本来就是「code: 184408」);`Notifier` 的 `includeCodes` 允许传函数(卡片改完下一条推送即生效);`mailbox_notify action=status` 与配置卡「验证码」行可查看/切换;分级不受影响 —— 含验证码的邮件仍「永远立即推」 | 0.2 | 关掉后 IM 里看不到验证码数字,含码邮件照样立刻提醒 · **✅ 已完成**:`test/notify.test.mjs` 6 条、`test/settings.test.mjs` 字段数 21、`test/client-card.test.mjs` 21 项 == volatile 叶子 |
| **M6.18** | **配置页第二批:通道自测 / 体检清单 / 账户卡置顶 / 导出设置**(用户 m04777「继续完善,」): ① **通道自测抽出共用实现** —— `notifyTestCore({top,im})` 返回结构化 `{ok,code,message,botId,targetId,source,stamp}`,`mailbox_notify action=test` 与新增的第 13 条桥路由 `POST /api/mailbox/notify-test` 共用它(以前这段逻辑只活在工具分支里,配置页想加按钮就得复制一份 → 复制就有分歧);桥侧未暴露 `deps.notifyTest` 时回 `not-supported`,宿主抛错保留原文; ② **体检清单** —— 状态卡顶部按「能修的问题」列出:没绑账号 / N 个账号未授权 / 通知通道没配好(方式 ≠ local 但 `notify.targetReady=false`)/ 后台检查停了(`watcher.reason`)/ N 个文件夹同步失败(取第一行 `lastError`)/ 宿主配置页不可写;每条右侧给「→ 去哪儿修」,全通过显示绿字「✅ 体检通过」; ③ **账户卡置顶** —— 渲染顺序改 `accountsCard → statusCard → notifyCard → advancedCard`(先看装了谁,再看链路,最后策略); ④ **导出设置** —— 运行层字段导出成 `{exportedAt, plugin, settings}`,浏览器侧 Blob + `a.download` 落盘、**不含令牌**,导入/重置留后续 | 0.4 | 配置页里能自证"通道到底通不通",坏在哪儿一眼看见 · **✅ 已完成**:`test/bridge.test.mjs`(13 条路由、`notifyTest` 成功/未发送/抛错三态、`notifyTestCore` 共用看守)、`test/client-card.test.mjs`(发测试消息/`/notify-test`/6 条体检项/账户卡顺序/导出·导入 9 条源码看守),`run.mjs` **2636 断言全绿** |

**卡片装什么**(仍然遵循 v1.2 第 3 条"不做重型页面"):轮询间隔、归档模式三档(D12,旁注"online/metadata 搜不了正文")、
保留策略、通知开关/阈值/静默/日报、`snippet` 开关。**不装**:账户增删与主机端口(部署层,仍走 patch)、
IM 机器人接入(dsh-im 自己的页面)、标签规则(M4 开工后再进 volatile 节点)。

### M7 语义能力(ctx.llm) —— ✅ **已完成(2026-10-16)**
**实现**:`lib/llm.js`(核心,零依赖)+ `LlmWorker` + store v3 的 `llm_audit`/`llm_summary`。
- **LLM 摘要**:`llm.digest {enabled, provider, model, maxChars, maxPerRun}` —— 1 句「重要信息」总结;
  入库钩子 `Watcher.onIngested` 把新邮件丢进**串行队列**(`maxQueue=50`),不阻塞抓取;失败降级启发式。
- **语义标签**:`llm.semantic {enabled, candidates[], maxTags, …}` —— **只认候选**里的标签(模型乱造的直接丢),写进 `message_tags(source=llm)`,幂等。
- **隐私护栏(必做,已实现)**:默认**关**;只送 `subject + 发件人 + 收件人 + 正文前 N 字`;**附件永不外送**(连开关都不提供,`allowAttachments` 显式 true 也被拒);
  可按账户/文件夹排除;发送前**脱敏**(验证码/口令/API Key/JWT/身份证/手机号/卡号);每次外送写审计(哪封、送了哪些字段、脱敏几处、模型、耗时、成败)。
- **成本护栏**:默认关 ⇒ `ctx.get("llm")` **一次都不碰**(测试断言:调用数 0、审计 0);批处理;**单封失败不阻塞入库**;超时 20s(AbortController)。
- **可解释**:`mailbox_stats action=llm_audit` 列出外送流水(成功/失败/脱敏处数);status 显示 `LLM 语义:摘要 开/关 · 语义标签 开/关 · 模型 … · 审计 N 成功/M 失败`。
- **验收**:摘要质量人工抽查 20 封(**待人工**);打标一致性抽查(待人工);关闭后零 LLM 调用(✅ 自动化:计数器断言);审计记录可查(✅ 自动化)。
- 测试:`test/llm.test.mjs`(脱敏 6 类规则/截断不劈 emoji/外送边界/闸门/超时/清洗/队列/审计/降级)。

### M8 切换与收尾 —— 🚧 等人工执行

- 影子期在 M2 已启动并贯穿 M4–M7,此处只剩核对与切换:核对水位一致性 → 停旧实现 → 开插件通知。
- 可执行清单、回滚命令属**内部运维记录,不随包发布**。
- 验收:影子期累计无双发/漏发;用户确认后宣告切换完成。
- 已知差异:旧实现靠系统登录自启,不依赖 DSH;插件随 DSH 常驻,**退出 DSH 即无提醒**。

### 7.1 三档本地化模式(D12)

| 模式 | 本地存什么 | 磁盘 | 正文全文检索 | 离线 | 适用场景 |
|---|---|---|---|---|---|
| `online` | 仅标签 / facts / 统计(信封不落盘) | ≈0 | ❌(只能在线按主题/发件人查且中文受限) | ❌ | 只要提醒与查询,不建库 |
| `metadata` **(建议默认)** | 信封(主题/发件人/日期/附件标志/大小)+ 标签 + facts + 统计 | 极小(千封约百 KB) | ⚠️ 仅主题/发件人 | ⚠️ 列表可离线,正文需在线 | 要统计+标签+提醒,不占盘 |
| `full` | 以上 + 正文 .eml(+可选附件) | 每封约 10KB–2MB | ✅ 正文 + 文本类附件 | ✅ 完全离线 | 要归档 + 全文检索(原 D3 目标) |

**必须让用户看到的耦合**:`online`/`metadata` 模式下**搜不了正文**——配置页的模式选择项旁直接标注这句。

## 8. 风险与开放问题

1. ~~**浮动栏锚点**~~ → ✅ **已定论(2026-10-15,0.2.0-rc.2 实测)**:锚点 = `conversation.input.overlay`
   (`kind:'list'`,`scope:'session'`);组件仍按"锚点无关"设计,最坏降级为会话顶部常驻条。
2. **PDF 附件文字层**:零依赖提取无现成方案;首版只索引文本类附件,PDF 后续(评估 office-skills/LibreOffice 或 pdf.js)。
3. ~~node:sqlite 可用性~~ → **已消除**:host Node v24.21.0 实测通过;但仍需**适配层隔离**(experimental API,DSH 升级要复验,列维护项)。
4. ~~**ctx.llm 调用细节**(GenerateOptions/流式组装):M7 动工前读运行时源码对齐。~~ → ✅ **已消除(2026-10-16)**:
   从 `app.asar` 的 `dsh-llm/lib/types/index.d.ts` 读到 `GenerateOptions`/`StreamChunk` 形状(`stream()` 返回 `AsyncIterable`,
   `messages[].content` 是 content block 数组,流式 chunk 为 `text-delta`/`finish`/`usage`),`lib/llm.js` 按此实现并有假服务测试。
   ⚠️ 仍是 experimental 面,**按可选依赖访问**(`ctx.get("llm")`,拿不到就退化为启发式,绝不抛异常)。
5. **dsh-im 目标配置**:依赖用户先在 IM 插件设置建好 Bot/Target;每个 profile 各配一次。
6. **双 profile 双实例**:由 `watcher.lock` + `watcher.enabled` 规避(若不锁,会双份提醒+双份归档)。
7. **退出 DSH = 无提醒**:旧实现靠系统登录自启,插件随 DSH 常驻;README 与配置页显著标注。
8. **性能**:一个响应里的多字面量未支持 → 一封一次 FETCH。**因 D10 不回补**,影响限于新邮件与手动导入;若未来要批量回补,再评估批量 FETCH。
9. **远程 Web 不持久化设置**(0.2.0-rc.2 实测):非 loopback 页面 `mode === 'memory'`,写设置**不发 host**
   ⇒ 卡片必须识别并禁用 + 明确提示,不能给用户"保存成功了"的错觉。
10. **双真相(迁移期)**:`settings.json` 与宿主 settings 文档并存 ⇒ 迁移后立即改名 `settings.json.imported`,
    且 `mailbox_notify status` 只报宿主值并标注来源层。
11. **依赖口径变化**:host 业务层仍零依赖,但 `Config` 需要 `schemastery@3.18.4`、client 需要消费 **平台种子**里的 `react`(D16)
    ⇒ README 的"零依赖"表述必须同步修订,避免读者以为"连 schema 都不该用库"。
12. **stale revision 冲突**:卡片与 `mailbox_notify` 同时改同一字段 ⇒ 双方都走宿主 `mutate` 并带 revision,
    冲突时给明确话术(保留草稿),绝不静默覆盖。

## 9. 里程碑与顺序

```
M0 探针(锚点 + 回归入库)          ✅ 已完成(锚点已在 0.2.0-rc.2 复验)
→ M1 存储层                        ✅ 已完成
→ M2 watcher(回补关 + 单实例锁)   ✅ 已完成 ← 影子期从这里开始,与后面并行(现网在跑)
→ M3 通知 + 重要性评分             ✅ 已完成(M3.1/M3.2/M3.3 亦落地)
→ M4 工具面                        ✅ 已完成(stats/archive_search/tag/facts/digest + search.source)
→ M4.5 写工具                      ✅ 已完成(D13:write.enabled 默认关,mark/move)
→ M5 全文检索(受 D12 模式约束)    ✅ 已完成(倒排 + 字段权重 + 可达性提示)
→ M6 UI                            ✅ 已完成(M6.1 单一真相 · M6.2 卡片 · M6.3 回环桥 · M6.4 浮动栏;M6.5 待人工清单)
→ M7 语义(LLM 摘要/标签 + 隐私护栏)✅ 已完成(默认关 · 脱敏 · 附件不外送 · 审计)
→ M8 切换收尾                      🚧 清单属内部运维记录,等人工执行
```
每个里程碑独立可验收、可回滚;**每个里程碑必须附 `test/` 下的自动化用例**(Phase 1 的教训:13 个 bug 全靠实测才发现)。
M1–M3 完成即具备「接管提醒」最小闭环。

> **当前基线(2026-11-27)**:`node test/run.mjs` → **2636 断言 / 30 套件 / 0 失败**,全离线(不联网、不需要令牌)。
> 文档侧另有一条独立核对:`node tools/docs-audit.mjs` → 跑完全套(46s)后比对**两份公开文档里写的断言数/套件数**是否等于真实运行结果。
> 唯一自动化测不到的部分:M6.5 的**人工真机 checklist**(内部复核记录 附录 B 的 A 组,7 项)与
> M7 的**摘要/打标质量人工抽查**、M8 的**人工切换动作**。

## 10. 不做(范围边界)

- ❌ 服务器端**规则驱动的自动分拣**(非通用能力)
- ❌ **删除邮件**(EXPUNGE 不可逆)
- ❌ **POP3 收信**(插件只做 IMAP;POP 开不开无关)
- ❌ 任何**行业/业务流程规则**(如特定分类、单据状态)
- ❌ 旧归档/索引的**迁移导入**(D11)
- ❌ **历史回补**(D10,暂;开关保留)

## 11. 工作量粗估(人日,保守)

| M0 | M1 | M2 | M3 | M4 | M4.5 | M5 | M6 | M7 | M8 |
|---|---|---|---|---|---|---|---|---|---|
| 0.5–1 | 1.5–2 | 1.5–2 | 1–1.5 | 1.5–2 | 0.5–1 | 2–3 | 2–3 | 1–2 | 0.5 |

合计约 **13–19 人日** + 影子观察期(M2 起并行,建议 ≥7 天)。

**已用 / 剩余(2026-10-15 估算)**:M0–M3.3 已消耗约 **6.5–9.5 人日**(M0 0.5 · M1 1.5–2 · M2 1.5–2 · M3 1–1.5 · M2.1/M3.1/M3.2/M3.3 约 1–2);
M4 自更新约 **0.5**;M6 复核 + 勘误(本轮)约 **0.5**。
**M6 细分(M6.0–M6.5)**:0.5 + 1 + 1~1.5 + 0.5 + 1 + 0.5 ≈ **4.5–5.5 人日**,其中 M6.0 的
"契约复核 + 工具链"已完成,只剩装依赖与最小闭环验证。

## 附录 A · Phase 1 修复清单(14 项,均实测复现后修复;含 M0 期间发现)

| # | 文件 | 缺陷 → 后果 |
|---|---|---|
| 1 | imap.js | `setEncoding(null)` 切成字符串模式 → `ERR_INVALID_ARG_TYPE` 未捕获 → **打崩 host**(503 崩溃弹窗根因) |
| 2 | imap.js | 字面量正则少结尾 `\}` → `{N}` 永不匹配 → FETCH 正文/头部全丢 |
| 3 | imap.js | 字面量跨 chunk `take=0` → **死循环卡死 host**(修 #2 后必触发) |
| 4 | imap.js | 字面量收尾后未拼回续行 → FLAGS/UID 丢失(已读/未读全错) |
| 5 | imap.js | LIST 不认带引号分隔符 `"/"` → 文件夹恒为空 |
| 6 | imap.js | STATUS 不认裸原子名+尾空格 → 计数恒 `{}` |
| 7 | imap.js | `has()` 读错对象 → MOVE 能力恒 false |
| 8 | imap.js | SELECT 回 `EXISTS` 被当 `MESSAGES` → 邮件数恒 0 |
| 9 | mime.js | 默认分支用 utf8 还原 latin1 视图 → **中文正文全乱码**;另加 charset 支持 |
| 10 | smtp.js | `AUTH XOAUTH2 *` 的 `*` 是取消记号 → `501 Authentication cancelled` |
| 11 | smtp.js | 点填充正则作用全文 → 句点全部翻倍,正文损坏 |
| 12 | smtp.js | QUIT 收尾 500 被当失败 → **假失败+换服重发=重复投递** |
| 13 | imap.js | SEARCH 拒绝裸 UTF-8(中文)→ 本地过滤回退(回扫 80 封) |
| 14 | mime.js | 原始 8bit 头部(裸 UTF-8,非 encoded-word)被解成乱码 → 本地中文检索漏命中;**M0 期间由 `test/mime.test.mjs` 发现**,加 `fixRaw8bit()` 修复 |
