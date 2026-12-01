# dsh-postbox — 通用个人邮箱 DSH 插件

[![test](https://github.com/James7665/dsh-postbox/actions/workflows/test.yml/badge.svg)](https://github.com/James7665/dsh-postbox/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/dsh-postbox.svg)](https://www.npmjs.com/package/dsh-postbox)
[![license](https://img.shields.io/npm/l/dsh-postbox.svg)](LICENSE)

从零实现的**纯 Node、零依赖**通用个人邮箱插件(不需要任何第三方运行时包)。
支持 Outlook/Hotmail 等 Microsoft 个人邮箱,OAuth2 设备码流授权,多账户 + 细节配置,
只提供基础邮件客户端能力:授权、收发、归档检索、通知;不做任何行业或业务流程定制。

> **"零依赖"的口径(v1.3 起)**:host 业务层仍然零依赖(不 import 任何第三方包)。
> 两个受控例外,均为接入宿主契约所必需(ROADMAP D16):
> ① `Config` schema 用 `@deepseek-ai/schemastery`(装在 `mailbox/node_modules`,因为宿主配置页只认
> `.volatile()` 节点);② 浏览器半边 `client.js` 消费外壳**冻结平台表**里的 `react`(不是 npm 依赖)。
> 进度与计划:`ROADMAP.md`(v1.4)。

> **包名变更(2026-11-30)**:本插件原名 `@local/mailbox`(本地联调用),为公开发布改名为
> **`dsh-postbox`**;`cordis.patch.yml` 的 `name:`、客户端注册 id、`lib/update.js` 的
> `PACKAGE_NAME` 都已同步。显示标题仍是「邮箱 · Outlook / Hotmail」——包名中性是为了
> 以后接 Gmail / 自建 IMAP 时不用再改名,关键词里带着 outlook/hotmail/microsoft。

## 安装

**从 npm 装(推荐):**

```powershell
dsh plugin --profile desktop add npm:dsh-postbox
```

需要钉住版本就写 `npm:dsh-postbox@0.2.3`。

**从 GitHub 装(想跟主干,或 npm 不可达时):**

```powershell
dsh plugin --profile desktop add github:<owner>/dsh-postbox
```

把 `<owner>` 换成仓库地址里的账号名(就是本页 URL 里 `github.com/` 后面那一段)。

**从 tarball 装(不想用 git 的话):** 下载 Releases 里的 `dsh-postbox-0.2.3.tgz`,
在「设置 → 插件 → 添加插件」里选这个文件。

装完在 **设置 → 插件 → 「邮箱 · Outlook / Hotmail」→ 配置** 里点「立即授权」,
按设备码提示登录一次即可(账号会写进运行层配置,改账号免重启)。

> 关于 npm 站点:某些网络下 `www.npmjs.com` 会被 Cloudflare 拦(403),那只影响**浏览/登录**,
> 不影响安装 —— `dsh plugin add npm:...` 走的是 `registry.npmjs.org`,始终可达。

> **第一次用看这份**:[`docs/USAGE.md`](docs/USAGE.md) —— 从开 IMAP、设备码授权,
> 到配置页每一块、日常怎么说人话、验证码与通知、常见问题的完整说明(面向使用者,不是开发者)。

## 插件市场索引(format 1)

仓库里自带一份单文件索引 `market/index.json`,把它的 URL 加进 **设置 → 插件市场 → 索引**,
就能在市场里搜到 `dsh-postbox` 并一键安装(索引里只声明 npm 源,安装仍走 `plugin_manager` 的确认流程)。

```
https://cdn.jsdelivr.net/gh/James7665/dsh-postbox@main/market/index.json
https://raw.githubusercontent.com/James7665/dsh-postbox/main/market/index.json
```

- 索引由 `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 校验(格式 1:必须 `format: 1`、
  `title` 至少含 `en`、版本按 SemVer 降序、`publishTimestamp` 是 Unix 秒、图标走 `data:` 内联),
  CI 之外可用 `node tools/market-check.mjs` 本地复验。
- 换版本只改索引里的 `versions`(每条 `version` + `publishTimestamp` + `source`),**不需要重新发版**;
  索引本身不是包的一部分(`files` 白名单不含 `market/`),所以不进 npm tarball。

## ⚠️ 前置条件(必读,否则一定连不上)

**Outlook.com / Hotmail 必须先在网页端开启 POP/IMAP,插件才能收信。**

1. 打开 <https://outlook.com> → 右上角 **设置(齿轮)** → **邮件** → **同步电子邮件(Sync email)**
2. 找到 **POP 和 IMAP** → 勾选 **「允许设备和应用使用 IMAP」** → 保存

不开这个开关,IMAP 会返回:

```
A0002 NO: User is authenticated but not connected.
```

**这句报错不代表授权或令牌有问题** —— 认证其实已经通过了。判定依据(实测):
同一把 OAuth2 令牌走 SMTP 能拿到 `235 Authentication successful`,走 POP3 则报
`unknown user name`,只有 IMAP 被拒 —— 说明卡点是**该邮箱的 IMAP 服务没开**,与 OAuth2 无关。
**OAuth2 只解决「你是谁」,IMAP/POP/SMTP 才是「怎么收发」,两者是正交的两层。**

- 插件**只实现了 IMAP 收信**(没有 POP3 客户端),所以必开的是 **IMAP**;POP 开不开都行。
- 新建邮箱刚在网页端登录后,IMAP 服务可能还需几分钟到数小时就绪;若开关已开仍报此错,稍后重试。

> Phase 2 计划:把这条做成**配置页/状态页里的显著校验项** —— 插件激活时先探一次 IMAP,
> 失败就把这段指引直接呈现给用户,而不是丢一句协议层报错。

## 工具(14 个;`write.enabled=true` 时 16 个)
| 工具 | 说明 |
|---|---|
| `mailbox_auth` | 设备码授权 / 令牌状态 / 登出(action=device/complete/status/signout) |
| `mailbox_folders` | 列文件夹 + 各文件夹计数 |
| `mailbox_resync` | **重置水位回填历史**(2026-10-31):把指定账户(可选 folder)的本地水位归零,下一轮轮询起分批抓全部历史;≤重置时刻水位的邮件只入库不通知。让本地与邮箱内容保持一致 |
| `mailbox_list` | 列最近邮件信封(folder/limit/unreadOnly/since/until) |
| `mailbox_read` | 读单封全文 + 附件清单(folder + uid,saveAttachments,maxBytes);默认**不翻已读**;用户明确要求看某封详情时传 `markSeen=true`(等于"我读了它")。附件落在 `<attachDir>/uid_<n>/`,累计超 `attachMaxBytes`(默认 25 MB)的不写盘并单独告知 |
| `mailbox_search` | 搜索:默认走服务器(live),支持 `from`/`to`/`subject`/`text`/`since`/`until`/`unreadOnly`;`source="archive"` 走本地归档(此时可用 `q` 关键词全文检索、`tag` 过滤)。**中文/非 ASCII 自动退化为「最近 200 封本地过滤」**并标 `localScan`(Exchange 服务端根本不支持,三种写法都实测被拒),要搜更早的中文正文请用 archive |
| `mailbox_send` | SMTP 发信(to/cc/bcc/subject/body/html/attachments 磁盘路径);发完把**同一份原文**补存进「已发送」(服务器已自动存档时跳过,见「已知限制」)。**回复**:给 `replyToUid`(原信 uid)即自动推导收件人、加 `Re:`、写 `In-Reply-To`/`References`(`replyAll=true` 回全部、`quote=true` 附引用原文),此时 `to`/`subject` 可省略 |
| `mailbox_notify` | 通知渠道与运行时设置:`status`/`targets`/`explain`/`test`/`set-target`/`set`/`off`/`on`/`reset`(**改完免重启**) |
| `mailbox_update` | 插件自更新:`status`/`check`/`install`/`reset`(安装由工具完成,但**不会自动重启 DSH**) |
| `mailbox_stats` | 账户/文件夹计数、未读、最近一封、健康、上次检查、索引规模、LLM 开关;`action="reindex"` 重建索引,`action="llm_audit"` 看 LLM 外送审计,`action="sync_seen"` **立刻**向服务器回同步已读状态(不等下一轮轮询),`action="attachments"` 盘点已落盘附件的体积/最老目录,配 `olderThanDays` + `dryRun=false` 才真删 |
| `mailbox_archive_search` | 本地归档检索(命中字段/分数可见;**可用范围取决于 `archive.mode`**) |
| `mailbox_tag` | `list`/`set`/`unset`/`show`/`auto`:手动 + 规则标签(规则不会覆盖手动标签) |
| `mailbox_facts` | `list`/`show`/`set`/`verify`/`digest`:结构化事实,**每条带证据指针**,改动即清核验标记(修订链) |
| `mailbox_digest` | 时间窗要点汇总(启发式;`llm=true` 且开了 `llm.digest` 时补 LLM 摘要),`queued=true` 看日报积压 |
| `mailbox_mark` | **仅在用户明确要求时调用**;标已读/未读;`action="mark_all_read"` 把整个文件夹的未读一次性标已读(一条 `UID STORE` 带 200 个 uid)(**需 `write.enabled=true`**) |
| `mailbox_move` | **仅在用户明确要求时调用**;移动到文件夹(**需 `write.enabled=true`**);不做删除 |

- `mailbox_search` 的 `source="archive"` 在 `archive.mode=metadata` 时**只能搜标题/发件人**,
  工具会明确回"正文未入索引";live 模式下传 `q`/`tag` 会**明确报错**(不会静默忽略参数)。
- `mailbox_mark`/`mailbox_move` 默认**不注册**(工具面里根本不存在);开启方式见下节 `write`。

## 配置(cordis 行 config,见 cordis.patch.yml)
```yaml
accounts:
  - email: your_name@outlook.com       # 必填
    # alias: 默认                     # 可选:工具里用 email 或 alias 指代
    # clientId: "9e5f94bc-e8a4-4e73-b8be-63364c29d753"  # 默认 Thunderbird
    # authority: "https://login.microsoftonline.com/consumers/oauth2/v2.0"
    # scopes: [IMAP.AccessAsUser.All, SMTP.Send, offline_access]
    # imapHost: outlook.office365.com / imapPort: 993
    # smtpHost: smtp-mail.outlook.com / smtpPort: 587
    # defaultFolder: INBOX
    # folders: [INBOX]               # 监控文件夹(2026-10-30):留空=只监控 defaultFolder;
                                    # 填了就只监控这些(数据隔离),子文件夹用 / 如 [INBOX, INBOX/Projects]
# 建议不写 tokenDir = 用默认 <DSH_PROFILE_DIR>/mailbox/tokens(独立目录)
# attachDir: <附件落盘目录>            # 默认 <DSH_PROFILE_DIR>/mailbox/attachments
# bodyLimit: 4000
# 写操作(M4.5/D13)——默认关:关着时 mailbox_mark / mailbox_move **根本不注册**
write:
  enabled: false
# LLM 语义(M7)——默认关:关着时 ctx.llm 一次都不会被调用
llm:
  digest:   { enabled: false, maxChars: 1200, maxPerRun: 5 }   # provider/model 留空 = 跟随 DSH 默认模型
  semantic: { enabled: false, candidates: ["财务", "待办"], maxTags: 3 }
  guard:
    redact: true                 # 外送前脱敏(验证码/口令/API Key/JWT/身份证/手机号/卡号)
    excludeAccounts: []          # 这些账户永不外送
    excludeFolders: []           # 这些文件夹永不外送
    allowAttachments: false      # ⚠️ 恒为 false:附件永不外送(显式 true 也会被拒)
```
- 每账户独立覆盖任意字段;缺省取 Microsoft 个人邮箱默认值。
- **设置卡卡片化**(2026-10-30,参考设计稿移植进生产,antd → h() 无构建):
  「📬 通知与消息投递」基础卡(机器人/目标/刷新候选/每日汇总/免打扰)→ 「▶ 高级策略」折叠
  (通知策略/后台检测/归档与保留)→ 「📧 已绑定的邮箱账户」卡(授权徽标点、部署配置 tag、
  同步 N 个文件夹、📝编辑/🗑️删除;添加/编辑走 Modal:邮箱主键编辑时只读、FolderPicker
  勾选同步文件夹、高级端点折叠、未授权时「立即授权」呼吸按钮 + 设备码横幅)。
  ⓘ 技术释义全部收进悬停提示,黑话不上界面;关键词过滤用 Tag 输入(回车添加/✕移除,
  提交仍是逗号串,半角/全角逗号都切)。
- **验证码显示开关**(2026-11-30,用户诉求「加开关,默认给、可关掉」):`notify.includeCodes`
  默认开 → 推送里那行 `🔑 验证码 …` 照常给;关掉后**那行不出现,摘要里同一串数字也会被打码成
  `••••`**(只藏 🔑 行不够 —— 2FA 邮件正文本来就是「code: 184408」)。
  ⚠️ 它只控制**显示**,不控制分级:含验证码的邮件照样「永远立即推」,关掉开关不会把它降级进日报。
- **监控文件夹选项**(2026-10-30):`folders` 留空 = 只监控 `defaultFolder`(通常 INBOX);
  填了就**只**监控列出的文件夹(更细的数据隔离,Junk/其他子文件夹一概不碰)。
  设置 → 邮箱设置卡 → 账号行「📝」或「添加邮箱账户」→ Modal 里点「📁 从服务器读取文件夹」**勾选**
  (读取失败退回逗号分隔手输),保存免重启,下一轮轮询生效;浮动栏展开后的账号维度由**页签**承担
  (2026-11-29 起;此前那张「Accounts Monitor」网格与页签信息重复、又不可操作,已删除):
  每个页签一个**稳定色点**,不同邮箱不同色,未读数用徽标;邮件行用同一个账户色做左竖条与别名小字。
  文件夹列表**按大小写不敏感去重**(Outlook 邮箱名不分大小写,INBOX/inbox 是同一个文件夹,
  去重避免双轮询与同义标签;配置解析/落库/勾选列表/手输四处统一生效)。
- **展开面板一句话状态**(2026-10-30 需求 6,去日志化;2026-10-31 与收起态去重):
  收起态单行已展示「🔄 自动监控中 / ⏱️ 上次同步」,展开面板**不再重复**这两段——
  仅纯在线模式在面板顶部显示一行归档说明 `🔒 归档: 纯在线模式 (无本地落库)`
  (解释为何没有本地明细、计数为何是服务器实时;metadata/full 模式下面板无状态行)。
  旧外壳浮层(无收起态)仍显示完整三段摘要,替代旧的 未读/留痕/日报缓冲/归档模式/设置真相 调试文本。
- **未看提示列表**(2026-10-30):浮动栏徽标「📬 N 新」的 N 在 online 模式下没有本地邮件明细可看,
  展开面板后「📬 未看提示 N 封」块会**按封列出**(✉️ 主题 + 👤 发件人 · 📧 账户 / 📂 文件夹 · ⏰ 时间,
  数据来自通知留痕的 `items` 逐封结构化字段,schema v4);**点一封 = 把邮件坐标插进输入框**,
  即可对这封继续提问/操作(dock 插入,浮层退回复制);每行「已看」按钮单条 ack
  (行淡出 180ms 后消失,徽标/页签/列表响应式递减);块底部「📋 全部标记为已看」一键清零。
- **已读状态回同步**(2026-11-26 修):在手机 / 网页版 / 其他客户端读过或移走的邮件,
  下一轮轮询会把服务器上的 `\Seen` / 缺席状态同步回本地(`seen` 翻转、`gone` 标记),
  并自动确认对应的通知留痕 —— 徽标不会再"别处看过了却一直亮着"。
  旧实现只在"拍到未读→已读翻转"那一刻确认留痕,而留痕是**同一轮 reconcile 之后**才写的,
  于是那类留痕永远停在未看;现在每轮再按本地当前状态兜底确认(`ackNoticesForSeen`)。
  不想等下一轮时就调 `mailbox_stats action="sync_seen"`,**立刻**问服务器并回同步。
- **已读的方向与"看详情算不算已读"**(2026-11-29):
  - 服务器 → 本地:每轮轮询自动同步,别的客户端标已读后 **≤60s** 这里就变;
  - 本地 → 服务器:**不自动**。`mailbox_read` 默认只读,看一遍不会把邮件变已读
    (否则"扫一眼列表/读个摘要"会把未读糟蹋掉)。用户**明确要求看某封详情**时
    应传 `markSeen=true`;要批量处理用 `mailbox_mark action="mark_all_read"`;
  - 提示栏里每一封未读右侧有「标为已读」按钮,点它走回环桥 `POST /api/mailbox/mark-seen`,
    直接改服务器 `\Seen` 并同步本地归档(不点进详情也能标)。
- **带附件的邮件行有可点的 📎**(2026-11-29 首版,2026-11-30 改为面板内预览):徽标只出现在
  `hasAttachment` 的行上,点它走 `POST /api/mailbox/attachments` 取清单、在该行下展开一排文件名按钮,
  并**立刻在提示栏里内嵌预览第一个附件**:图片走 `<img>`,PDF / 纯文本 / HTML 走 `<iframe>`
  (HTML 加 `sandbox=""` 不给脚本权限),其它类型只显示「这个类型不能内嵌预览」+ 下载按钮。
  多附件点名字条就地切换(选中的那条描边高亮),不用再来回开关窗口。
  字节走 `POST /api/mailbox/attachment` 取 base64,在浏览器里解成 `Blob` + objectURL(关闭预览即释放),
  **不落盘、不留临时文件**;「下载」按钮用 `<a download>` 存到本地下载目录。
  单附件超过 **10 MB** 不传,提示改用 `mailbox_read saveAttachments=true` 落盘再打开
  (落盘路径是 `attachDir/uid_<uid>/`,单封上限 `attachMaxBytes` 默认 25 MB)。
  ⚠️ 旧实现用 `window.open` 打开 blob,PDF 等类型浏览器直接落到"另存为"、多附件时还得反复开关窗口
  —— 用户 2026-11-30 反馈后**废弃弹窗方案**,改为面板内预览(源码看守:`client.js` 里不再出现 `window.open`)。
- **tokenDir 不要和别的程序的数据目录共享**:
  Microsoft 的 refresh token 用一次就轮换,两个进程同时刷新会互相覆盖,
  被覆盖的一方下次刷新报 `invalid_grant`,要重新授权。独立目录最省事。
- 设备码授权:调 `mailbox_auth action=device` 得到 `user_code`,用户在手机输码后反复
  调 `action=complete` 直到成功(插件无状态,跨回合安全)。
- 令牌明文存 `tokenDir/token_<email at 下划线>.json`。

### LLM 语义与隐私(M7)—— 默认关,开了也只送必要字段

`llm.*` 全默认 **false**:此时插件**一次都不会调用 `ctx.llm`**(自动化用例钉住了这条)。开启后:

- **只外送**:主题 + 发件人 + 收件人 + 正文前 `maxChars` 字;**附件永不外送**(`allowAttachments` 写 true 也会被拒)。
- **发送前脱敏**:验证码 / 口令 / API Key / JWT / 身份证 / 手机号 / 卡号,替换为 `***` 并按处计数。
- **可按账户/文件夹排除**(`guard.excludeAccounts` / `excludeFolders`),拉黑后的邮件**既不外送也不写审计**。
- **每次外送留审计**:`mailbox_stats action="llm_audit"` 查"哪封、送了哪些字段、脱敏几处、模型、耗时、成功与否"。
- **降级**:模型超时/报错/空回复 ⇒ 退回启发式摘要,记录 `ok=0` 审计,**永不阻塞收信**。
- **摘要缓存**:算过就存在 `messages.llm_summary`,`mailbox_digest` 只展示缓存;要补算显式传 `llm=true`,且单次最多 `maxPerRun` 封。

## watcher 与通知(M2/M3)

```yaml
pollIntervalSeconds: 60
watcher: { enabled: true }                      # 常驻轮询(单实例由 lock 文件保证)
archive: { mode: metadata, snippet: true }      # online | metadata | full
notify:
  enabled: true
  # botId / targetId 留空 = 自动使用 IM 插件里已配置的投递目标(listBots/listTargets)
  importanceThreshold: 60                       # ≥ 阈值立即推
  dailyDigest: { enabled: true, at: "08:00" }   # 低优先每天汇总一条
```

- **首轮只建水位、不回补历史**(`archive.backfill: true` 才从最旧开始)。
- **没有 IM 投递通道也不会丢提醒**:每条通知都先写入本地 `notices`,`state.json` 里带 `notices`/`digestQueue`,输入框上方的浮动栏(M6)负责展示。
- 投递失败**不推进水位**,下轮重发(宁重复不漏);邮件本身已入库,数据不会丢。
- **推送里带内容摘要 + 验证码**(2026-11-26 修):每封邮件下面那行不再是被 200 字截断的原始
  `snippet`(以前会把 `<h3>` 之类的 HTML 一起推出去,而验证码往往在 200 字之后),
  而是清洗过的 1–2 句关键句(有 `llm_summary` 时优先用它);**验证码单独成行** ——
  `🔑 验证码 184408(10 分钟内有效)`,由入库那一刻抽好并落在 `messages.otp/otp_ttl`(schema v7)。
  有验证码的邮件**永远立即推**,即使阈值被调高、即使它长得像营销邮件(促销压制不会把验证码压进日报)。

## 两层配置:哪些改完要重启,哪些不用(M3.3)

这是本插件最重要的一条使用规则。学自 `@xmanrui/dsh-im` 的分层做法:

| 层 | 位置 | 放什么 | 改完 |
|---|---|---|---|
| **部署层** | `cordis.patch.yml` 的 `config` | `accounts`、`tokenDir`、`imapHost/Port`、`smtpHost/Port`、`clientId/authority/scopes`、`maxBackoffSeconds`、`maxMessagesPerCycle`、`archive.backfill/attachments`、`tags.rules`、`knownDomains` | **要重启 DSH** |
| **运行时层** | **`<dataDir>/settings.json`** | `notify.*`(开关/目标/阈值/批量/静音/日报/过滤)、`watcher.enabled`、`watcher.pollIntervalSeconds`、`archive.mode/snippet/retentionDays/maxBytes` | **下一轮(≤60s)生效,不用重启** |

优先级:**`settings.json` > `cordis.patch.yml` > 代码默认值**。`mailbox_notify(action="status")` 会把每个值是**哪一层说了算**标注出来,不用猜。

> ⚠️ **M6.1 起这条规则会升级**(见 `ROADMAP.md` §2.4):运行时层改为
> **宿主 settings 文档** —— 即 `Config` 里**唯一一个 `.volatile()` 节点**;写入落在
> `profiles/<profile>/cordis.patch.yml`,由**宿主配置页**(设置 → 插件 → `dsh-postbox` → 配置)
> 与 `mailbox_notify` 共同编辑,依旧**免重启、不重挂 fiber**。`<dataDir>/settings.json` 届时降级为
> **一次性迁移源**(导入后改名 `settings.json.imported`)。过渡期内两条路径都可用。

### 为什么要有运行时层

此前 `notify.botId`/`targetId` 只能写在 `cordis.patch.yml` 里 —— 用户每改一个字都要重启 DSH,
实际使用中"配置通知渠道"这件事就被这个成本卡死了。现在改设置是**工具调用**级别的事:

```text
mailbox_notify(action="status")                              # 看当前配置与每层来源
mailbox_notify(action="targets")                             # 列出 dsh-im 里可用的投递目标(多目标时列编号)
mailbox_notify(action="set-target", botId="...", targetId="...")  # 选定 → 写入 settings.json → 免重启
mailbox_notify(action="set", patch={"notify.importanceThreshold": 70})   # 批量改任意可配置项
mailbox_notify(action="off")                                 # 只留痕(浮动栏仍显示,归档不受影响)
mailbox_notify(action="on")
mailbox_notify(action="reset")                               # 清空覆盖,回到部署层
```

- `set` 的 `patch` **两种写法都接受**:扁平点号键 `{"notify.importanceThreshold":70}` 与规范嵌套
  `{"notify":{"importanceThreshold":70}}`。但便利形态**不等于放松校验** —— 写错字段名或越界值会被拒,
  并附上完整可配置项清单。
- `set-target` 会先校验目标是否真属于该 bot(能校验时),避免把不存在的目标写进去然后静默发不出。
- 设置落盘是**原子写**(tmp + rename),并且逐字段校验 + round-trip 测试
  (dsh-im 4.39.0 正是丢过 7 个设置字段,这里每个字段都有回归测试兜着)。

## 配置页:设置 → 插件 → `dsh-postbox` → 「配置」(M6.0)

同一套后端现在有了宿主原生界面。字段与 `mailbox_notify` **完全同源** ——
volatile 节点由 `SETTINGS_FIELDS` 派生,所以卡片上能改的 == 工具能改的。

```text
设置 → 插件 → dsh-postbox 那一行 → 「配置」
├─ 状态行:mailbox · volatile 节点 runtime · revision · mode · writable · 读取来源
├─ 📧 已绑定的邮箱账户(2026-11-30 起置顶:先看装了谁,再看链路)
├─ 🔗 连接与同步状态(2026-11-30):后台检查是否在跑 / 通知通道是否就绪 / 归档模式
│            + [发测试消息](与 mailbox_notify action=test 同一条路径)
│            + [立刻检查](和浮动栏的「立刻检查」同一动作)
│            + 体检清单:没绑账号 / 有账号未授权 / 通道没配好 / 后台检查停了 /
│              同步失败 / 宿主配置页不可写 —— 每条都带「→ 去哪儿修」
│            + 每个「账户/文件夹」一行:健康(正常/暂时失败/需重新授权/被限流)
│              · 授权状态与令牌剩余时间 · 上次成功同步(相对时间) · 最近一次错误
├─ 通知(11):开关 / **通知方式** / 重要度阈值 / 合并条数 / botId / targetId
│            / 每日汇总开关 / 汇总时间 / 静音时段 / 跳过关键词 / 只看关键词
├─ 轮询(2):watcher 开关 / 轮询间隔(秒)
├─ 归档(5):模式 / snippet / 保留天数 / 大小上限 / 元数据维护天数
├─ 收发与内容(2,2026-11-30 新增):正文截断字符数 / 附件落盘上限(MB)
│            + 只读回显:写工具开关(write.enabled)、LLM 摘要与语义标签(均需重启)
└─ [保存] [撤销改动] [重新读取] [导出设置] [导入设置] [原始状态]
```

**「发测试消息」与「体检清单」**(2026-11-30):通道自测以前只能让 agent 代跑
`mailbox_notify action=test`;现在抽成 `notifyTestCore()`,配置页按钮打
`POST /api/mailbox/notify-test`(第 13 条桥路由),结果就地显示绿/红一行 ——
`no-target` / `local-only` / `bot-id-is-token` 三类原因会原样回给用户。体检清单只报
"能修的问题",每条都写清去哪儿修,全通过时显示一行绿字。

**「导出设置」**把当前生效的运行层导出成 JSON(`{exportedAt, plugin, settings}`,**不含令牌**),
在浏览器侧用 Blob + `a.download` 落盘,不经服务端。

**「导入设置」**只做一件事:**回填表单草稿**。它按 `SETTINGS_FIELDS` 的已知路径取值
(`FIELDS`/`keyOf`/`getIn`),文件里多出来的键一律忽略(防脏数据),也不直接写盘 ——
用户还能改、能撤销,点「保存」才落 runtime。少一层"一导入就生效"的惊吓。
**「重置」暂不提供**:清空运行层覆盖需要宿主侧的删除接口,目前用「撤销改动」(放弃未保存的改动)
加手工删 `settings.json` 里的对应键来等价完成 —— 与其做一个假的重置按钮,不如不提供。

**「可配置参数 + 连接状态」都进配置页**(2026-11-30 用户诉求):以前 `bodyLimit` 与
`attachMaxBytes` 只能改 `cordis.patch.yml` 顶层,改完还要重启;现在它们走运行层
(`mail.bodyLimit` / `mail.attachMaxBytes`),`resolveTop()` 把运行层映射回
`top.bodyLimit` / `top.attachMaxBytes`,**下一次读信/落盘就生效**。反过来,`write.enabled`
(工具注册期读)和 `llm.*`(worker 快照)**改不了热** —— 卡片里只读显示当前值并写明"需重启",
不假装能改。

**为什么"链路健康"要放到卡片里**:`sync_state` 里本来就存着每轮抓取的
`health / last_ok_at / last_error`(R3/R4 的产物),但以前只有日志和 `mailbox_stats` 能看。
现在 `/api/mailbox/status` 把 `health[]` 一并吐给前端(`buildStatusView` → `store.listSyncState()`),
用户不用翻日志就能看出"哪个账号需要重新授权"。

**通知方式 `notify.channel`**(2026-10-15 用户诉求):

| 值 | 含义 |
|---|---|
| `auto`(默认) | 配好 IM 目标就走 IM;没通道时自动退化为"只留痕" |
| `im` | 必须走 dsh-im;没配 bot/target 时**只留痕并提示**,绝不卡住水位 |
| `local` | 明确**不进 IM**,只在 DSH 内留痕(输入框浮动栏 M6.4 展示) |

- **改完免重启**:保存 → 宿主写 `profiles/<profile>/cordis.patch.yml` → Loader 把值提交进 volatile 引用
  并 emit `loader/volatile-update` → 插件热应用(**不重挂 fiber**、watcher 不断流)。
- 卡片**每次写入前现读宿主的权威 revision**(`remote.settings.describe()`),所以不会因为页面快照过期而误报冲突;
  万一被拒,会把宿主的 `code: message` 原样显示出来(不再只有"保存失败")。
- `mode=host` 才落盘;远程(非 loopback)Web 是 `mode=memory`,控件会被禁用并提示,避免"假保存"。
- 部署层字段(`accounts` / `tokenDir` / 主机端口 / `clientId` 等)**不会出现在卡片里**,
  它们仍只能写 `cordis.patch.yml` 并重启(这是有意的边界,见 ROADMAP D15)。
- 装了新版本代码后**需要重启一次 DSH** 才能看到卡片(插件与客户端 bundle 都在启动时加载)。
- 排错:卡片不出现 → 看 `mailbox.log` 有没有 `Cannot find package '@deepseek-ai/schemastery'`;
  状态行显示"读取来源=自己 describe()"说明直连 RPC 已生效;保存被拒时错误行会给出宿主原因。
- ⚠️ **两处 patch 的分工别搞反**(2026-10-16 真机踩过两次,各错一半):

  | 位置 | 形状 | 作用 |
  |---|---|---|
  | `mailbox/cordis.patch.yml`(包内,bundle 被列入 `dsh.profile.bundles` 时加载) | **`- insert:`** | **创建**这一行 |
  | profile 的 `cordis.patch.yml` | **顶层普通行** `- id: mailbox / name: … / config: …` | **覆盖 config**,并且是配置页的**唯一写入目标** |

  依据:`dsh-app-boot/lib/index.js:61-99` —— `insert:` 才 append 新条目,普通行只覆盖已存在的同 id 行、**找不到目标就 warn 并跳过**(即普通行永不创建行);
  `dsh-config-editor/lib/index.js:98` 又只把 profile patch 的**顶层普通行**当可写目标(明确跳过 insert 行),`:122` 再拿组合后的 config 做一致性校验。
  **症状对照**:两处都写成普通行 ⇒ 行消失(插件页显示"不包含任何组件");
  只在 profile 里用 `insert:` 创建 ⇒ 行在,但保存永远报 `settings/rejected: … is overridden by a home patch or command-line overlay`。

### IM 通道状态

本插件通过 `ctx.dshIm` 读取 IM 投递通道(`ctx.get("dshIm")`,**不能直接取属性**,见下文):

| 状态 | 含义 | 下一步 |
|---|---|---|
| `configured` | `botId`/`targetId` 已定 | 直接推送 |
| `pending-auto-discovery` | dshIm 就绪但未指定目标 | `action="targets"` 看列表 → `action="set-target"` 选定 |
| `ambiguous` | 自动发现时命中多个候选 | 日志会列出候选,用 `action="targets"` 选定 |
| `im-not-installed` | dshIm 服务未就绪 | 通知退化为**只留痕**(归档/水位不受影响);重启 DSH 后再看 |
| `disabled` | `notify.enabled=false` | 完全不发通知 |

### 排错与自检

```bash
node mailbox/tools/inspect.mjs              # 日志尾部 + 健康快照 + 运行时设置 + IM 配置 + 归档库统计
node mailbox/tools/inspect.mjs --lines 80
```

- **日志落盘**:`<dataDir>/mailbox.log`(超过 512 KB 自动轮转成 `.1`)。
  桌面版 host 的 stdout **不会落盘**(`AppData\Roaming\@deepseek-ai\dsh-desktop\logs` 里只有崩溃日志),
  所以插件自己写文件;同时回显到 console 与 cordis 的 `ctx.logger`。
- **关键状态**:`<dataDir>/state.json` —— 各账户/文件夹的水位、健康、上次成功时间、日报积压、待看通知、是否暂停。
- **运行时设置**:`<dataDir>/settings.json` —— 用户层覆盖,改完免重启。
- 读宿主服务一律走 `ctx.get(name)`:直接访问未注入的服务属性会抛
  `cannot get property "x" without inject`(M2 首次真机启动就是死在这里)。

## 失败处理(R3/R4,2026-11-30)

IMAP/SMTP 报错在真机上是**一锅粥**:服务器会把认证失效说成 `A0002 NO: User is authenticated but not connected.`,
把限流说成 `NO [UNAVAILABLE]`,把语法不支持说成 `BAD Command Argument Error. 11`。所以先分类,再决定"重不重试"。

- **`lib/errors.js`** 把裸错误归成六类,每类给一句能照做的提示:
  `auth`(要重新授权)· `throttled`(被限流)· `folder-missing`(文件夹没了)· `tls`(证书/握手)·
  `provider-quirk`(服务商不接受这条命令)· `network`(网络抖动)。未知错误兜底为 **可重试** ——
  不认识就重试,而不是把账号静默停掉。
- **按账号停泊**(不是全局退避):令牌失效 → 该账号停 30 分钟、`health=auth-error`、**每 6 小时才提醒一次**
  `请运行 mailbox_auth action=device 重新授权`;被限流 → 指数退避 `min(60·2ⁿ, 900s)`,写 `health=throttled`;
  其余不可重试(文件夹不存在、TLS、服务商怪癖)写 `health=error`;**网络抖动只留痕不停泊**,
  否则一次断网会让账号静默半小时。
- 一个账号坏了**不拖累**其他账号:健康账号照每轮准时抓取。停泊状态只存内存(重启后重试一次是对的 ——
  用户可能恰好在重启之间重新授权了)。手动「立即检查」走 `force: true`,无视停泊。
- 停泊/恢复在 `test/sync.test.mjs` 的 T21 里用真实报文 `A0002 NO: User is authenticated but not connected.`
  验证;分类规则在 `test/errors.test.mjs`。

## 连接复用、单实例与库维护(B5/B6/B7,2026-11-30)

三个"平时不响、出事很难查"的结构问题:

- **一条连接抓一个账号的所有文件夹**(B5)。以前是「每文件夹 connect → open → close」——
  监控 3 个文件夹就是 3 次 TLS 握手 + 3 次 XOAUTH2,一轮 60s 里光握手就吃掉十几秒,还更容易被限流。
  现在每个账号开一条连接(`openSession()`),各文件夹只 `open()` 切换;轮末统一关闭。
  建连接失败会**退回**逐文件夹连接(失败仍按文件夹记账,可观测性不变);遇到 `auth` / `network`
  类失败,当轮直接收尾,不在一条坏连接上继续撞。
- **第二实例不再重复抓**(B6)。归档只允许一个进程写(`watcher.lock`)。以前第二个 DSH 窗口拿不到锁时
  只打一条 `warn` 就过去了 —— 但浮动栏的「立刻检查」会绕过锁直接 `tick()`,两个实例于是抓同一批信:
  重复入库、重复推送、水位互相打架。现在拿不到锁会记 **`error`** 并给出处置办法
  (关掉那个窗口;确认它已死就删 `watcher.lock`),而且 `tick()` 发现锁被**另一个活进程**持着会直接拒绝
  (返回 `refused: "lock-held-by-other"`,一条命令都不发)。锁的持有者已死时照常接管。
  提示日志按**持有者**降频:同一个 pid 只在首次拒绝时打一条,之后每 10 分钟一条摘要 ——
  tick 是 60 秒一轮,不降频的话「另一个窗口开着」一天就是 1440 条一模一样的 `warn`,把真告警冲掉。
- **库能收缩了**(B7)。以前 `pruneRaw` 只删 `.eml`,消息行 / 标签 / 倒排词条 / 通知只增不减 ——
  别的客户端把信删掉,本地只标 `gone=1`,那条行和它的词条永远留着(倒排里一堆打不开的 uid)。
  现在 `archive.maintenanceDays`(默认 **180 天**,`0` = 关)每轮顺带做三件事:
  `purgeGone()` 清「服务器上早已没有」的邮件行(连带标签与倒排词条)、`pruneNotices()` 清陈年通知、
  真清掉东西时才 `VACUUM()` 把空间还给磁盘(不能在事务里跑,所以单独一步)。
  这个字段进了配置卡片(高级策略 → 归档与保留)和 `mailbox_notify action=status` 的字段表。

## 插件自更新(M4)

DSH Desktop 的插件管理器**没有更新按钮**(2026-10-15 升级 opencode2dsh 时实测),所以本插件
自己带更新能力,契约照搬 `@xmanrui/dsh-im` 的更新器。

```text
mailbox_update(action="status")                          # 运行/已装/最新版本、安装形态、是否可更新
mailbox_update(action="check")                           # 查最新版,返回确认票据 checkId
mailbox_update(action="install", checkId="<上一步的票据>")  # 执行 pnpm 安装
mailbox_update(action="reset")                           # 清掉卡住的本地更新记录
```

**四条硬规则**:

1. **`install` 必须带 `checkId`** —— 确认票据 10 分钟内有效。防止「查到新版」和「真的去装」
   隔太久,装到一个已经不是当初查到的版本。
2. **绝不自己重启 DSH** —— 装完只报 `restart-required`,重启交给用户。
3. **装前只快照清单文件**(`package.json` / `pnpm-lock.yaml` / `pnpm-workspace.yaml`),
   不碰凭据、不备份整个 home。
4. **装后必须校验** —— 重新读磁盘版本,必须等于目标版本,否则报 `verify-failed`。

**关于更新源**:当前 profile 用 `link:` 把本插件链到本地源码目录,这种形态**没有上游**,
工具会如实返回 `source-install` 并给出配置提示。发布之后在 `cordis.patch.yml` 的 `config` 里写:

```yaml
- insert:
    - id: mailbox
      name: "dsh-postbox"
      config:
        update:
          source: "github:<owner>/dsh-postbox"   # 从 npm 装的话写 "npm:dsh-postbox"
```

不写则按安装形态自动推导(`github:` 装的会从 codeload URL 反解出 owner/repo)。

## 已知限制
- **「已发送」可能由服务器先存**(2026-11-29 B4 实测):Outlook/Exchange 收下 SMTP 的
  这封信后,约 **1~2 秒**会自己往 `Sent` 存一份,而且**重新生成 Message-ID**。
  所以 `mailbox_send` 的顺序是:先按 Message-ID 查重 → 再按「主题完全相同 + 时间窗
  15 分钟 + 收件人/抄送对得上」轮询 4 次(约 1.5 秒)找服务器那份 → 都没有才 `APPEND`。
  真机验证:同一封信在 `Sent` 里**只有一份**(服务器自动存档,工具跳过追加)。
  副作用是发信会多花 1~2 秒;追加失败只影响「已发送」有没有这封,不影响已经发出去的事实。
- **非 ASCII(中文)检索走本地过滤**:Exchange 不接受 SEARCH 里裸的 UTF-8 字符串
  (回 `A0004 BAD: Command Error. 11`),也不支持 `CHARSET UTF-8`。因此中文
  `from`/`subject` 由客户端过滤实现,只回扫最近 **80** 封
  (`lib/imap.js` 的 `LOCAL_SCAN_CAP`)。搜很久以前的中文主题可能漏;**英文检索走
  服务端,无此限制**。
- **一个响应里的多个字面量未支持**,所以信封是一封一次 `FETCH`——批量大了会慢
  (Phase 2 可加批量 + 多字面量支持)。

## 测试(纯离线,不需要网络与令牌)

```bash
node test/run.mjs      # 2636 个断言 / 30 个套件:Phase 1 全部已知缺陷 + 存储层 + watcher + 通知
                       # + 运行时设置层 + 配置页契约 + 浏览器半边 + 配置卡片 + 回环桥 + 邮件提示栏
                       # + 全文检索 + M4 工具面 + M7 语义/隐私护栏 + 自更新 + 日志 + SMTP 护栏 + 文档一致性(纯离线)
node tools/docs-audit.mjs   # 再跑一遍全套并比对**两份公开文档(README/ROADMAP)里写的断言数/套件数**是否等于真实结果
                            # (0 = 一致;文档改动后跑这个,比人工对数可靠)
```

- `test/parser.test.mjs` — LIST(引号分隔符)/ STATUS(裸原子名+尾空格)/ SELECT(EXISTS)/ 能力集 / 中文名往返编码
- `test/literal.test.mjs` — 字面量状态机:真实 22498 B 响应重放、跨 chunk、续行拼接、零长度
- `test/stream.test.mjs` — `setEncoding` 打崩 host 的根因护栏(行为 + 源码双重)
- `test/mime.test.mjs` — UTF-8/QP/GBK/8bit 头部、附件、**真实邮件字节端到端**
- `test/search-local.test.mjs` — 非 ASCII 检索的本地过滤回退(mock 连接)
- `test/mutf7.test.mjs` — modified UTF-7 编解码与往返
- `test/store.test.mjs` — 存储层:消息/标签/facts 修订链/保留策略/三档模式/schema v8 迁移(含 v5 文件夹大小写身份合并、v6 gone 标记、v7 验证码列、v8 通知幂等账本)
- `test/sync.test.mjs` — watcher:水位基线/UIDVALIDITY 重扫/单封失败/退避/单实例锁/**通知失败不推水位**/**M7 入库钩子**/**状态回同步(其他端已读翻转·留痕自动确认·gone)**
- `test/notify.test.mjs` — 评分/摘要/过滤/分流/静音/投递失败
- `test/settings.test.mjs` — **运行时设置层**:逐字段 round-trip / 越界与未知键拒绝 / 原子落盘 / 分层优先级 / watcher 热应用
- `test/volatile-config.test.mjs` — **配置页契约(M6.0)**:`Config` 形状(toJSON/dict/vendor)、**恰好一个** volatile 节点、字段集 == `SETTINGS_FIELDS`、volatile→`resolveTop` 映射
- `test/client-bundle.test.mjs` — **浏览器半边(M6.0)**:假外壳离线加载 `client.js`,钉住闭包工厂 id、平台表依赖、`plugins.row.config` 键、卡片两档视图、写入路径前缀
- `test/client-card.test.mjs` — **配置卡片回归**:取值键必须是 volatile 节点名、字段全集 == `SETTINGS_FIELDS`、冲突自动重试一次(真机首轮 3 个 bug 的看守)、**远程 Web(`mode='memory'`)只读**(`isWritable` + 中英提示条 + 控件 `disabled`)
- `test/host-settings.test.mjs` — **M6.1 单一真相**:写入路由到宿主 settings、revision 冲突**绝不回退写文件**、`settings.json` 一次性迁移与留档、来源层标注
- `test/bridge.test.mjs` — **M6.3 回环桥**:非 loopback 403 / 未知路由 404 / 超大请求拒绝 / 无 webServer 时静默不注册 / 状态视图
- `test/client-bar.test.mjs` — **M6.4/M6.6 邮件提示栏**:`conversation.input.dock` 槽位(dock 优先、老外壳回退浮层)、连续失败静默隐藏、徽标与面板、**账号页签切换**、**点选邮件把坐标插进输入框**、展开面板限高(不遮挡历史对话)
- `test/ft.test.mjs` — **M5 全文检索**:CJK 二元分词/字段权重/打分排序/命中率与性能预算/非 full 模式提示
- `test/tools-m4.test.mjs` — **M4 工具面**:stats/archive_search/tag/facts/digest + M4.5 mark/move(假 IMAP 记录 `setSeen`/`move`)
- `test/llm.test.mjs` — **M7 语义与隐私**:脱敏 6 类规则/外送边界(附件永不外送)/闸门/超时降级/清洗/队列/审计
- `test/notify-tool.test.mjs` — **mailbox_notify 端到端**(import index.js 的套件之一,防语法/重复声明/接线圈漏);含 `write.enabled` 开关前后工具面 13→15
- `test/update.test.mjs` — **插件自更新**:checkId 票据/装后校验/失败原因白名单/绝不自动重启
- `test/log.test.mjs` — 日志落盘与轮转、写失败降级
- `test/attach-reply.test.mjs` — **附件落盘 + 上限 + 回复线程头(2026-11-30 B14/B9/R8)**:附件必须落在 `<attachDir>/uid_<n>/`(`path.join` 拼,不再删掉路径最后一段 —— 真机曾把 5 个 `uid_*` 目录落在 profile 根)、同名同大小幂等 `skipped`、同名异大小 `rewritten`、累计超 `attachMaxBytes`(默认 25 MB,0=不限)记 `too-large` 且**不写盘**、`../../evil.txt` 被拍平在 uid 目录内;回复侧 `addrOf/replySubject/quoteOriginal/replyRecipients` 的地址解析、`Re:` 去重、引用截断与 HTML 兜底、replyAll 去自己;`buildMessage` 写出的 `In-Reply-To`/`References` 必须能被 `parseMime` 原样读回,不带参数时不写线程头。
- `test/smtp-guards.test.mjs` — AUTH 取消记号 / 点填充 / QUIT 收尾
- `test/oauth.test.mjs` — **OAuth 刷新(2026-11-29 B1/B2)**:同账户并发刷新只发 1 个 `/token`(refresh_token 轮换会互相作废)、临时文件名唯一 + 写后回读校验、失败不缓存、token 文件 0600/目录 0700(POSIX);Windows 侧默认只补一条本人显式授权(`icacls /grant`,不动继承链),断继承要显式 `MAILBOX_TOKEN_ACL=strict` 且「收紧后立刻验证可读、读不到自动回滚继承」,逃生阀 `MAILBOX_TOKEN_ACL=inherit`
- `test/append.test.mjs` — **IMAP APPEND 与「已发送」(2026-11-29 B4)**:同步字面量必须等 `+ ` 续行才写正文、服务器直接 NO 时不干等、`APPENDUID` 带回新 uid、`\Sent` SPECIAL-USE 优先再按名字回退、按 Message-ID 查重幂等、**服务器自动存档查重**(同主题 + 时间窗 + 收件人/抄送,只在最近 12 个 uid 里找)
- `test/proto-smtp.test.mjs` — **真实 SMTP 线协议(R2,2026-11-29)**:进程内明文服务器跑完 EHLO→STARTTLS→EHLO→AUTH XOAUTH2→MAIL/RCPT→DATA→QUIT,断言命令序列、凭据只在 base64 行里出现(命令行不泄漏 token)、DATA 正文逐字节一致、**只对行首句点做点填充**(域名里的 `.` 不能被双写)、QUIT 回 500 也算投递成功。故意把点填充改成 `/\./g` 会让 3 条断言立刻变红。
- `test/proto-imap.test.mjs` — **真实 IMAP 线协议(R2,2026-11-29)**:进程内明文服务器应答 CAPABILITY/AUTHENTICATE/LIST/STATUS/SELECT/UID SEARCH/UID FETCH/UID STORE/UID MOVE/APPEND,断言字面量 `{N}` 收尾与 `)` 续行拼回、正文含 `0x00/0xff` 仍逐字节一致、`BODY.PEEK` 不翻已读、APPEND 等 `+ ` 续行后才写正文且 `APPENDUID` 回到 uid、被拒时立刻 reject(不挂到超时)、一条 `UID STORE` 带 200 个 uid 的集合语法、服务器自动存档查重的时间窗匹配。
- `test/errors.test.mjs` — **错误分类(R4,2026-11-30)**:`classifyError` 把裸错误归成 auth/throttled/folder-missing/tls/provider-quirk/network 六类,并给出「能不能重试」与一句可执行提示;`decorate` 把账号/文件夹/阶段拼到消息最前面(幂等),`describeError` 供日志一行输出。Unknown 兜底为可重试 —— 未知错误不静默停泊账号。
- `test/docs.test.mjs` — **文档一致性护栏**:套件清单 ↔ `run.mjs` 逐项对齐、套件数与口径、工具面(14/16)、`schema v8`、**md 无 BOM 且无乱码**(2026-10-16 那次 CP1252 写出事故的看守)
- `test/fixtures/fetch_raw.bin` — 真实抓取的 IMAP 响应与邮件字节(勿改)

> 测试在 **PATH node 与 DSH 宿主 node**(Electron 捆绑的 v24.x)上各跑一遍,两个都必须绿。
> ✅ 当前基线:**2636 passed / 0 failed**(30 套件)。文档里的数字由 `test/docs.test.mjs` + `node tools/docs-audit.mjs` 守住。
> 注:其中 5 条是 Windows 专属的 ACL/权限断言(`hardenWindowsAcl` 在非 Windows 上直接返回),所以在 Linux/macOS 上实跑是 **2631** 条 —— 这是口径差异,不是缺测。
> 自动化测不到的「真机 checklist」属内部运维记录,不随包发布。

## 文件
- `index.js` — bundle 入口(register **13** 工具 + watcher + 回环桥 + 运行时设置热应用;`write.enabled` 时 15)
- `client.js` — **浏览器半边**(输入区浮动栏 + 设置→插件 的行配置卡)
- `lib/oauth.js` — 设备码 / 刷新 / 令牌存取
- `lib/imap.js` — IMAP 协议(字节状态机)
- `lib/smtp.js` — SMTP/STARTTLS
- `lib/mime.js` — MIME 解析/构建、附件、头解码
- `lib/mutf7.js` — IMAP modified UTF-7 编解码(中文文件夹名)
- `lib/store.js` — 存储适配层:归档库领域接口(消息/标签/facts/保留策略/三档模式/倒排索引/LLM 摘要与审计,验证码列,通知幂等账本,schema v8)
- `lib/backend-sqlite.js` — 唯一接触 `node:sqlite` 的文件(experimental API 隔离)
- `lib/sync.js` — 常驻 watcher:水位/增量抓取/健康退避/单实例锁/状态快照/**运行时设置热应用**/**索引重建**/**M7 入库钩子**
- `lib/ft.js` — M5 全文检索:分词/字段权重/打分/未命中解释
- `lib/search.js` — 归档检索门面(q/tag/日期/发件人/标签 + 模式提示)
- `lib/tools-m4.js` — M4/M4.5 工具实现(5 + 2 个)
- `lib/llm.js` — M7 语义核心:脱敏/外送封装/隐私闸门/审计/串行队列/降级
- `lib/bridge.js` — M6.3 回环 HTTP 桥(仅 loopback)
- `lib/host-settings.js` — M6.1 宿主配置单一真相(读/写/迁移)
- `lib/importance.js` — 重要性评分(确定性规则:验证码/行动词/附件/标签/营销压制)
- `lib/digest.js` — 启发式摘要(去页脚、抽关键句、日报组装)
- `lib/notify.js` — 通知:过滤 → 评分分流 → 静音时段 → 投递(通道注入,失败不推水位)
- `lib/errors.js` — 错误分类:`classifyError/decorate/describeError`,六类(auth/throttled/folder-missing/tls/provider-quirk/network)各带一句可执行提示与「能否重试」(R4)
- `lib/log.js` — 插件自己的日志(落盘 + 轮转 + 写失败降级)
- `lib/update.js` — **插件自更新**(status/check/install/reset;checkId 票据 + 装后校验;绝不自动重启 DSH)
- `lib/config.js` — 部署层配置解析/默认值 + profile 检测 + IM 同步状态
- `lib/schema.js` — 最小 standard-schema 门面(M6.0 起由真 schemastery 取代,保留作对照)
- `lib/settings.js` — **运行时设置层**:字段表 / 逐字段校验 / 原子落盘 / 分层叠加 / 差异计算
- `lib/tool.js` — 工具定义辅助(defineTool)
- `tools/inspect.mjs` — 运维自检:日志/健康快照/运行时设置/IM 配置/归档库统计
- `docs/USAGE.md` — **面向使用者的完整使用说明**(安装/授权/配置页/日常用法/验证码/FAQ/隐私)
- `docs/DETAIL.md` — 插件市场详情页(一行功能图 + 能力清单 + 安装)
- `tools/docs-audit.mjs` — 文档口径核对:跑全套后比对两份公开文档(README/ROADMAP)里写的断言数/套件数(0 = 一致)
- `cordis.patch.yml` — cordis 行插入(**注意**:仅当包被列入 profile `bundles` 时生效;当前由 profile 自己的 patch insert)
- `ROADMAP.md` — **Phase 2 计划书**(v1.4;M0–M7 已完成,M8 待收尾)
