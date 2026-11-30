# Personal Mailbox

把 Outlook / Hotmail 邮箱接进 DSH:读信、搜信、回信、附件预览、后台增量归档,并在 IM 推送里直接给出验证码。

```
📬 新邮件 1 封 · me@example.org
1. 2FA Code Request — AI Account
   🔑 验证码 184408(10 分钟内有效)
   【2FA Code Request】 你的验证码是 184408,10 分钟内有效。
```

## 能做什么

- **读 / 搜 / 回**:`mailbox_list`、`mailbox_read`、`mailbox_search`(服务端 SEARCH + 本地倒排)、`mailbox_send`(`replyToUid` 自动补 `In-Reply-To`/`References`,可选 `replyAll`/`quote`)。
- **本地归档**:可配置 `online` / `metadata` / `full` 三档;`full` 会落原始 `.eml` 并建倒排索引,断网也能搜历史。
- **已读双向**:别的客户端读过,后台每轮把服务器状态同步回本地;在 DSH 里读完可显式标已读。
- **附件**:行内 📎 直接在面板里预览图片 / PDF / 文本 / HTML,其它类型给下载;落盘有体积上限与清理入口。
- **通知**:转给 IM 机器人,含摘要与验证码;重复投递有幂等账本;失败按错误类型退避,不会把账号静默停掉。
- **配置页**:账户卡、链路体检、通道自测、可热改的收发参数、导出/导入设置。

## 前提

- 需要 DSH ≥ 0.2.0(Windows / macOS 均可),Node ≥ 22.19。
- 只支持**微软个人号**(Outlook.com / Hotmail),使用 Thunderbird 的公共 client id 走设备码 OAuth2;企业 M365 / Gmail / QQ 等不在范围内。
- 令牌存在插件自己的 `tokenDir`(默认 0600 + Windows ACL 收紧),不上传任何第三方;`archive.mode=full` 时正文与附件落本机磁盘。

## 安装

从 npm 安装(推荐):

```bash
dsh plugin --profile desktop add npm:dsh-postbox
```

或者跟主干、或 npm 不可达时从 GitHub 装:

```bash
dsh plugin --profile desktop add github:<owner>/dsh-postbox
```

`<owner>` 就是仓库地址里的账号名。

或下载本仓库 Releases 里的 `dsh-postbox-0.2.3.tgz`,在「插件」页里选那个文件安装。

装好后到「设置 → 插件 → 邮箱 · Outlook / Hotmail → 配置」绑定账号(设备码三步)。

## 使用示例

- 「看看我邮箱有没有新邮件」「搜一下上周银行发的水单」
- 「把这封邮件摘要一下,带上验证码」
- 「回复这封,告诉他周五之前给答复」
- 「把这个附件存到本地」

## 文档

- **使用说明(推荐先读)**:`docs/USAGE.md` —— 安装、开 IMAP、设备码授权、配置页每一块、日常说法、验证码与通知、常见问题。
- 完整技术说明(字段、schema、故障排查、设计取舍)见仓库 README;接口面共 14 个工具(`write.enabled=true` 时 16 个)。
