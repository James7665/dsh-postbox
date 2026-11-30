// dsh-postbox — 浏览器半边(host 是 index.js)。
//
// 形态由 DSH 0.2.0-rc.2 的客户端模块系统决定(内部复核记录 §2.2,不随包发布):
//   · 产物必须是**闭包工厂**:`window.__ModuleLoader__.load({ id, factory })`,
//     factory 返回本插件的模块导出(`{ inject, apply }`)。**不是**普通 ESM 模块。
//   · 依赖只能用 `require()` 从外壳**冻结平台表**取(实测 9 个种子:react / react/jsx-runtime /
//     react-dom / react-dom/client / @deepseek-ai/cordis / dsh-client-store / dsh-client-ui-slots /
//     dsh-client-ui-primitives / dsh-client-ui-dockkit)。因此**不需要打包机**:
//     只用 `React.createElement`(不写 JSX),文件本身就是可加载产物。
//   · `package.json` 声明 `exports["./client"]` + `dsh.client { platform:"web" }`,缺一不可。
//
// 挂载点:`plugins.row.config`(键 `<包名>#<行 id>`)—— 设置 → 插件 → dsh-postbox 那一行的
// 「配置」控件。只在宿主**服务 `mailbox` 命名空间**期间注册(`configForms.whileServed`)。
//
// ── 真机三轮踩过的坑(都留在这里,别再踩)──────────────────────────────────────────
//  ① **表单值的键是 volatile 节点名 `runtime`**,不是命名空间 `mailbox`。
//     首版用 SETTINGS_NAMESPACE 索引 `state.value` ⇒ 字段全空。
//  ② **页面给的 `form.state` 可能是挂载时的快照**(实测保存失败后 revision 仍显示 0)
//     ⇒ 不能拿它当 revision 来源。改为**自己调 `remote.settings.describe()`** 取权威 revision;
//     `remote.settings` 对任意客户端插件可用(dsh-client-ui-settings 注释:"every caller declare
//     `remote.settings` in its own inject")。
//  ③ **乐观并发失败只返回 true/false,不给原因** ⇒ 直连 RPC 还拿到 `{ok:false,code,error}`,
//     卡片把 code/message 显示出来,不再靠猜("宿主仍在并发修改"就是这么来的)。
//  ④ 字段表要覆盖 volatile 节点的**全部叶子**;通知方式(notify.channel)是用户明确要的项。

(function bootstrap() {
  const ID = "dsh-postbox";
  const NS = "settings.mailbox";
  /** 宿主服务这个命名空间 = cordis.patch.yml 里 `id: mailbox`(浏览器包不能 import host 包)。 */
  const SETTINGS_NAMESPACE = "mailbox";
  /** ⚠️ `Config` 里那个 volatile 节点的名字 —— 表单值与写入路径的第一段都是它。 */
  const VOLATILE_KEY = "runtime";
  /** `plugins.row.config` 的键 = `<包名>#<行 id>`。 */
  const ROW_KEY = `${ID}#${SETTINGS_NAMESPACE}`;

  const DICT = {
    zh: {
      summary: "个人邮箱运行时设置", save: "保存", revert: "撤销改动", refresh: "重新读取",
      saved: "已保存(免重启)", retried: "已自动重试并保存", conflict: "宿主拒绝了这次写入",
      noread: "当前部署不提供可编辑设置", readonlyRemote: "该页面不持久化设置(远程 Web 只读)",
      nochange: "没有改动", state: "原始状态", reload: "刷新",
      group_notify: "通知", group_watcher: "轮询", group_archive: "归档与保留",
      hint_channel: "auto=有 IM 就走 IM;im=必须走 IM(没目标时只留痕并提示);local=只在 DSH 内留痕",
      hint_mode: "online / metadata 模式下搜不了正文(M5 耦合)",
      hint_bot: "留空 = 自动发现;先用 mailbox_notify(action=\"targets\") 看候选",
      hint_botid: "留空 = 自动发现;或从下拉选(下拉来自 dsh-im 的真实列表)",
      hint_targetid: "留空 = 自动发现;或从下拉选;目标需在 dsh-im 的「投递设置 → 新建目标」里创建",
      hint_list: "多个值用逗号分隔", hint_quiet: "如 23:00-08:00;留空 = 不静音",
      bar_title: "邮箱", bar_check: "立刻检查", bar_checking: "检查中…", bar_close: "关闭",
      bar_none: "还没有归档的邮件", bar_unread: "封未读", bar_total: "共",
      // M6.6:对话框上方的邮件提示栏(conversation.input.dock)
      dock_title: "邮箱", dock_all: "全部", dock_expand: "展开", dock_collapse: "收起",
      dock_insert: "点击把邮件坐标插进输入框", dock_inserted: "已插进输入框", dock_copied: "已复制坐标(请粘贴到输入框)",
      dock_failed: "插入失败,请手动复制坐标", dock_empty: "这个邮箱还没有归档邮件",
      dock_scope: "范围", dock_last_check: "Last Check", dock_never: "还没跑过第一轮",
      dock_check_title: "立刻同步邮箱:真的去连服务器抓一轮(不是刷新显示)",
      dock_checked: "已同步", dock_checked_none: "已同步:没有新邮件",
      dock_check_failed: "同步失败:",
      // 账号管理
      label_account_email: "邮箱地址", label_account_alias: "别名", label_account_imap_host: "IMAP 主机",
      label_account_imap_port: "IMAP 端口", label_account_smtp_host: "SMTP 主机",
      label_account_smtp_port: "SMTP 端口", label_account_default_folder: "默认文件夹",
      placeholder_email: "yourname@outlook.com", placeholder_alias: "主邮箱",
      hint_account_email: "Outlook/Hotmail 等 Microsoft 个人邮箱",
      hint_account_alias: "工具中用来指代这个账号,留空则用邮箱地址",
      hint_account_imap: "默认 outlook.office365.com:993",
      hint_account_smtp: "默认 smtp-mail.outlook.com:587",
      hint_account_folder: "默认 INBOX",
      btn_add_account: "添加账号", btn_auth: "认证", btn_delete: "删除", btn_refresh_accounts: "刷新账号列表",
      account_col_email: "邮箱", account_col_alias: "别名", account_col_status: "授权状态",
      account_col_action: "操作", account_authorized: "已授权", account_unauthorized: "未授权",
      account_no_accounts: "暂无账号。先在下方填写邮箱地址,点「添加账号」,再点「认证」完成 OAuth2 授权。",
      account_adding: "添加中...", account_auth_started: "设备码流已启动:打开验证链接,输入验码,完成后点「完成认证」",
      account_auth_done: "授权成功,token 已保存。下一轮轮询即可抓取该账号邮件。",
      account_auth_failed: "认证失败:",
      account_add_failed: "添加账号失败:",
      account_delete_failed: "删除账号失败:",
      account_fetch_failed: "获取账号列表失败:",
      account_confirm_delete: "确定要删除账号",
      btn_resync_hint: "重置水位并回填该账户监控文件夹的全部历史邮件(≤重置时刻的邮件只入库不通知)",
      account_confirm_resync: "回填该账户监控文件夹的全部历史邮件?(下一轮轮询开始,分多轮补完)",
      account_resync_done: "已重置水位,下一轮起回填历史(≤重置时刻水位的邮件只入库不通知)…",
      account_resync_failed: "重置水位失败:",
      account_source_runtime: "运行时层(可在此增删)",
      account_source_deploy: "部署层(改 cordis.patch.yml + 重启)",
      account_delete_deploy_hint: "该账号来自 cordis.patch.yml(部署层),配置页删不掉;请改文件里的 accounts 后重启 DSH。",
      account_added: "已保存(免重启),请点「认证」完成 OAuth2 授权(微软设备码流,无需密码)。",
      account_advanced_toggle: "高级选项:IMAP/SMTP 端点(一般保持默认)",
      account_advanced_hint: "授权始终走微软 OAuth2 设备码流(Thunderbird 公共 Client ID,免注册、无需密码);下面的端点只对 Outlook/Hotmail 等 Microsoft 个人邮箱有效,非 Microsoft 邮箱不支持。",
    },
    en: {
      summary: "Mailbox runtime settings", save: "Save", revert: "Revert", refresh: "Reload",
      saved: "Saved (no restart)", retried: "Saved after automatic retry", conflict: "Host refused the write",
      noread: "This deployment serves no editable settings", readonlyRemote: "Settings are not persisted here (remote Web is read-only)",
      nochange: "No changes", state: "raw state", reload: "reload",
      group_notify: "Notifications", group_watcher: "Polling", group_archive: "Archive & retention",
      hint_channel: "auto = IM when available; im = IM only; local = in-app record only",
      hint_mode: "online / metadata cannot full-text search bodies (M5)",
      hint_bot: "empty = auto-discover; list candidates with mailbox_notify(action=\"targets\")",
      hint_botid: "empty = auto-discover; or pick from the dropdown (loaded from dsh-im)",
      hint_targetid: "empty = auto-discover; or pick from the dropdown; create targets in dsh-im's Delivery settings → New target",
      hint_list: "comma separated", hint_quiet: "e.g. 23:00-08:00; empty = no quiet hours",
      bar_title: "Mailbox", bar_check: "Check now", bar_checking: "Checking…", bar_close: "Close",
      bar_none: "No archived mail yet", bar_unread: "unread", bar_total: "total",
      // M6.6:mail info bar above the composer (conversation.input.dock)
      dock_title: "Mailbox", dock_all: "All", dock_expand: "Expand", dock_collapse: "Collapse",
      dock_insert: "Click to insert the mail coordinate into the composer", dock_inserted: "Inserted into the composer",
      dock_copied: "Coordinate copied (paste it into the composer)", dock_failed: "Insert failed — copy the coordinate manually",
      dock_empty: "No archived mail for this account",
      dock_scope: "Scope", dock_last_check: "Last Check", dock_never: "never ran yet",
      dock_check_title: "Sync now: really connects to the servers for a full round",
      dock_checked: "Synced", dock_checked_none: "Synced: no new mail",
      dock_check_failed: "Sync failed:",
      // Account management
      label_account_email: "Email", label_account_alias: "Alias", label_account_imap_host: "IMAP Host",
      label_account_imap_port: "IMAP Port", label_account_smtp_host: "SMTP Host",
      label_account_smtp_port: "SMTP Port", label_account_default_folder: "Default Folder",
      placeholder_email: "yourname@outlook.com", placeholder_alias: "Main mailbox",
      hint_account_email: "Outlook/Hotmail or other Microsoft personal mailbox",
      hint_account_alias: "Alias used by tools to refer to this account; leave empty to use email",
      hint_account_imap: "Default outlook.office365.com:993",
      hint_account_smtp: "Default smtp-mail.outlook.com:587",
      hint_account_folder: "Default INBOX",
      btn_add_account: "Add Account", btn_auth: "Auth", btn_delete: "Delete", btn_refresh_accounts: "Refresh accounts",
      account_col_email: "Email", account_col_alias: "Alias", account_col_status: "Auth status",
      account_col_action: "Action", account_authorized: "Authorized", account_unauthorized: "Not authorized",
      account_no_accounts: "No accounts yet. Fill in an email below, click \"Add Account\", then click \"Auth\" to complete OAuth2.",
      account_adding: "Adding...", account_auth_started: "Device code flow started: open the verification link, enter the code, then click \"Complete Auth\"",
      account_auth_done: "Authorization succeeded, token saved. Next poll will fetch this account's mail.",
      account_auth_failed: "Auth failed:",
      account_add_failed: "Add account failed:",
      account_delete_failed: "Delete account failed:",
      account_fetch_failed: "Fetch account list failed:",
      account_confirm_delete: "Delete account",
      account_source_runtime: "Runtime (add/remove here)",
      account_source_deploy: "Deployed (edit cordis.patch.yml + restart)",
      account_delete_deploy_hint: "This account comes from cordis.patch.yml (deploy layer) and cannot be deleted here; edit accounts there and restart DSH.",
      account_added: "Saved (no restart). Click \"Auth\" to finish OAuth2 (Microsoft device-code flow, no password).",
      account_advanced_toggle: "Advanced: IMAP/SMTP endpoints (defaults usually fine)",
      account_advanced_hint: "Authorization always uses the Microsoft OAuth2 device-code flow (Thunderbird public Client ID, no registration, no password). The endpoints below only apply to Microsoft personal mail (Outlook/Hotmail); non-Microsoft IMAP accounts are not supported.",
    },
  };

  /** 字段全集 = volatile 节点的全部叶子(与 host 的 SETTINGS_FIELDS 一一对应;有测试断言两者相等)。
   *  路径相对 volatile 节点 ⇒ 写入路径 = `[VOLATILE_KEY, ...path]`。 */
  const GROUPS = [
    {
      id: "notify", fields: [
        { path: ["notify", "enabled"], label: "通知开关", type: "bool" },
        { path: ["notify", "channel"], label: "通知方式", type: "enum", options: ["auto", "im", "local"], hintKey: "hint_channel" },
        { path: ["notify", "importanceThreshold"], label: "重要度阈值(0-100;0=全部即时推)", type: "int", min: 0, max: 100 },
        { path: ["notify", "batch"], label: "单批合并条数", type: "int", min: 1, max: 50 },
        { path: ["notify", "includeCodes"], label: "推送里显示验证码", type: "bool" },
        { path: ["notify", "botId"], label: "投递机器人", type: "str", hintKey: "hint_botid" },
        { path: ["notify", "targetId"], label: "投递目标", type: "str", hintKey: "hint_targetid" },
        { path: ["notify", "dailyDigest", "enabled"], label: "每日汇总开关", type: "bool" },
        { path: ["notify", "dailyDigest", "at"], label: "每日汇总时间(HH:MM)", type: "str" },
        { path: ["notify", "quietHours"], label: "静音时段", type: "str", hintKey: "hint_quiet" },
        { path: ["notify", "filter", "skip"], label: "跳过关键词", type: "list", hintKey: "hint_list" },
        { path: ["notify", "filter", "only"], label: "只看关键词", type: "list", hintKey: "hint_list" },
      ],
    },
    {
      id: "watcher", fields: [
        { path: ["watcher", "enabled"], label: "watcher 开关", type: "bool" },
        { path: ["watcher", "pollIntervalSeconds"], label: "轮询间隔(秒)", type: "int", min: 5 },
      ],
    },
    {
      id: "archive", fields: [
        { path: ["archive", "mode"], label: "归档模式", type: "enum", options: ["online", "metadata", "full"], hintKey: "hint_mode" },
        { path: ["archive", "snippet"], label: "抓正文抽摘要(snippet)", type: "bool" },
        { path: ["archive", "retentionDays"], label: "原文保留天数(0=不修剪)", type: "int", min: 0 },
        { path: ["archive", "maxBytes"], label: "原文大小上限(字节,0=不限)", type: "int", min: 0 },
        { path: ["archive", "maintenanceDays"], label: "元数据维护天数(0=不清)", type: "int", min: 0 },
      ],
    },
    {
      // 2026-11-30:用户要「按自己习惯调配」。这两项以前藏在 cordis.patch.yml 顶层,
      // 现在走运行层,改了下一轮/下一次调用就生效(不用重启)。
      id: "mail", fields: [
        { path: ["mail", "bodyLimit"], label: "正文截断字符数(默认 4000)", type: "int", min: 200, max: 20000 },
        { path: ["mail", "attachMaxBytes"], label: "附件落盘上限(字节,0=不限)", type: "int", min: 0 },
      ],
    },
  ];
  const FIELDS = GROUPS.flatMap((group) => group.fields);
  const keyOf = (field) => field.path.join(".");
  const getIn = (obj, path) => path.reduce((node, key) => (node === null || node === undefined ? undefined : node[key]), obj);

  /** 表单值 → runtime 子树(首选 volatile 节点名;命名空间键只作兜底)。 */
  function resolveRuntimeSection(stateValue) {
    const root = stateValue && typeof stateValue === "object" ? stateValue : {};
    const section = root[VOLATILE_KEY] ?? root[SETTINGS_NAMESPACE];
    return section && typeof section === "object" ? section : {};
  }

  /** 候选 → 下拉选项(**纯函数**,便于离线断言)。
   *  机器人列表来自 dsh-im 的 `listBots`,目标列表来自 `listTargets`;两者**独立** ——
   *  有机器人但还没建投递目标时,机器人依然必须可选(否则界面上看不出"已经拿到机器人")。 */
  function candidateOptions(cand, currentBot) {
    const bots = Array.isArray(cand?.bots) ? cand.bots : [];
    const targets = Array.isArray(cand?.targets) ? cand.targets : [];
    const ids = bots.length ? bots.map((b) => b.botId) : [...new Set(targets.map((t) => t.botId))];
    const labelOf = (id) => {
      const b = bots.find((x) => x.botId === id);
      if (!b) return id;
      const user = b.username ? ` (@${String(b.username).replace(/^@/, "")})` : "";
      return `${id}${b.name ? ` · ${b.name}` : ""}${user}`;
    };
    return {
      botOptions: ids.filter(Boolean).map((id) => ({ value: id, label: labelOf(id) })),
      targetOptions: targets.filter((t) => !currentBot || t.botId === currentBot),
    };
  }

  /** Telegram bot token 形状:`<数字>:<35 位左右>`。
   *  实测有人把 token 粘进 botId(2026-10-16)—— 卡片必须当场点出来,而不是等他去猜为什么没提醒。 */
  function looksLikeTelegramToken(value) {
    return /^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(String(value ?? "").trim());
  }

  /** 相对时间:**只用于"上次成功同步"这类粗粒度提示**,精确到分钟足够。
   *  配置卡里的状态卡用它显示"3 分钟前",避免用户对着时间戳做减法。 */
  function agoText(ts, now = Date.now()) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "从未";
    const sec = Math.max(0, Math.round((Number(now) - n) / 1000));
    if (sec < 60) return "刚刚";
    const min = Math.round(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr} 小时前`;
    return `${Math.round(hr / 24)} 天前`;
  }

  /** 同步健康的用户话术(sync_state.health 的取值见 lib/sync.js / lib/errors.js)。 */
  function healthText(health) {
    switch (String(health ?? "")) {
      case "ok": return "正常";
      case "warn": return "暂时失败,还在重试";
      case "error": return "失败";
      case "auth-error": return "需重新授权";
      case "throttled": return "被服务商限流";
      default: return String(health || "未知");
    }
  }

  /* ── 设置卡移植(ui-design/MailboxSettings.jsx → 原生 h();展示层纯函数) ─────── */

  /** 枚举值的友好文案(存储值不变,只换显示;未知值原样回显)。 */
  function friendlyLabel(key, value) {
    const v = String(value ?? "");
    const table = {
      "notify.channel": { auto: "自动选择(推荐)", im: "仅即时消息", local: "仅本地记录" },
      "archive.mode": { online: "仅计数,不存正文(纯在线)", metadata: "存元数据与摘要", full: "全量(本地落库)" },
    };
    return table[key]?.[v] ?? v;
  }

  /** "HH:MM" 规范化:<input type="time"> 只吃零填充两位;非法输入回 ""(控件显示为空)。 */
  function hhmm(value) {
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(value ?? "").trim());
    if (!m) return "";
    const hh = Number(m[1]), mm = Number(m[2]);
    if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) return "";
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  /** 关键词逗号串 → Tag 数组(仅展示;提交仍走 coerce 的 list 语义)。半角/全角逗号都切。 */
  function splitKeywords(value) {
    return String(value ?? "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  }

  /** 账号表单播种:添加 = 全默认;编辑 = 预填该账号(folders 拷贝成数组,勾选列表直接吃)。 */
  function seedAccountDraft(acc) {
    return {
      email: acc?.email ?? "",
      alias: acc?.alias ?? "",
      imapHost: acc?.imapHost ?? "outlook.office365.com",
      imapPort: acc?.imapPort ?? 993,
      smtpHost: acc?.smtpHost ?? "smtp-mail.outlook.com",
      smtpPort: acc?.smtpPort ?? 587,
      defaultFolder: acc?.defaultFolder ?? "INBOX",
      folders: Array.isArray(acc?.folders) ? [...acc.folders] : [],
    };
  }

  /** 按字段类型把输入框的值转成 schema 认的类型;不合法返回 undefined(该字段跳过,不写 NaN)。 */
  function coerce(field, raw) {
    if (field.type === "int") {
      if (raw === "" || raw === undefined || raw === null) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    if (field.type === "bool") return raw === true || raw === "true";
    if (field.type === "list") {
      if (Array.isArray(raw)) return raw;
      return String(raw ?? "").split(/[,,\s]+/).map((s) => s.trim()).filter(Boolean);
    }
    // 字符串类一律 trim:实测有人把 " DSH(O)"(前导空格)写进了 targetId ⇒ 发不出去。
    return raw === undefined || raw === null ? "" : String(raw).trim();
  }

  /** 只提交"变了"的字段。 */
  function buildOps(draft, runtimeValue) {
    const ops = [];
    for (const field of FIELDS) {
      const key = keyOf(field);
      if (!Object.hasOwn(draft, key)) continue;
      const next = coerce(field, draft[key]);
      if (next === undefined) continue;
      const current = getIn(runtimeValue, field.path);
      if (JSON.stringify(current ?? null) === JSON.stringify(next)) continue;
      ops.push({ op: "set", path: [VOLATILE_KEY, ...field.path], value: next });
    }
    return ops;
  }

  /** 页面能否写:远程 Web 的宿主只给 `mode:'memory'`(**不持久化**)⇒ 必须禁用控件 + 明确提示,
   *  绝不能让用户以为"保存成功了"。ROADMAP §8-9 的验收点,单独抽出来是为了能离线测。
   *  live(自己 RPC 读到的)优先,缺哪个字段就退回页面给的;两者都为 undefined 时视为可写。 */
  function isWritable(live, pageState) {
    const l = live ?? {};
    const p = pageState ?? {};
    return (l.writable ?? p.writable) !== false && (l.mode ?? p.mode) !== "memory";
  }

  /** 把宿主 `{ok:false,...}` 翻译成一行可读的原因(这是三轮里最缺的东西)。 */
  function describeRefusal(response) {
    if (!response) return "no response";
    const code = response.code ?? response.error?.code;
    const message = response.error?.message ?? response.message;
    const parts = [code, message].filter(Boolean);
    return parts.length ? parts.join(": ") : JSON.stringify(response).slice(0, 240);
  }

  /** 读宿主的权威命名空间视图(含 revision / value / user / base)。 */
  async function readNamespaceView(settings, ns) {
    if (!settings || typeof settings.describe !== "function") return { ok: false, message: "remote.settings 不可用" };
    try {
      const response = await settings.describe();
      if (!response?.ok) return { ok: false, message: describeRefusal(response) };
      const view = response.value?.namespaces?.find((row) => row.ns === ns);
      return view ? { ok: true, view } : { ok: false, message: `宿主未服务命名空间 ${ns}` };
    } catch (e) {
      return { ok: false, message: String(e?.message ?? e) };
    }
  }

  /** 直连 RPC 保存:**每次写入前现读 revision**(页面给的快照可能是挂载时的),失败重读再试一次。
   *  @returns { accepted, attempts, value?, reason?, firstReason? } */
  async function saveViaRemote(settings, ns, ops) {
    if (!ops || ops.length === 0) return { accepted: true, attempts: 0, reason: "nochange" };
    if (!settings || typeof settings.mutate !== "function") return { accepted: false, attempts: 0, reason: "remote.settings 不可用" };
    const before = await readNamespaceView(settings, ns);
    let response = await settings.mutate(ns, ops, before.ok ? before.view.revision : undefined);
    if (response?.ok) return { accepted: true, attempts: 1, value: response.value, reason: describeRefusal(response) };
    const firstReason = describeRefusal(response);
    const again = await readNamespaceView(settings, ns);
    response = await settings.mutate(ns, ops, again.ok ? again.view.revision : undefined);
    if (response?.ok) return { accepted: true, attempts: 2, value: response.value, firstReason };
    return { accepted: false, attempts: 2, reason: describeRefusal(response), firstReason };
  }

  /** 退路:没有 `remote.settings` 时用页面给的 form(行为与上一版一致)。 */
  async function saveWithRetry(form, ops, revision) {
    if (!ops || ops.length === 0) return { accepted: true, attempts: 0, reason: "nochange" };
    if (!form || typeof form.mutate !== "function") return { accepted: false, attempts: 0, reason: "no form" };
    let accepted = await form.mutate(ops, revision);
    if (accepted) return { accepted: true, attempts: 1 };
    accepted = await form.mutate(ops);
    return accepted ? { accepted: true, attempts: 2, reason: "retried" } : { accepted: false, attempts: 2, reason: "conflict" };
  }

  window.__ModuleLoader__.load({
    id: ID,
    factory: (require) => {
      const React = require("react");
      const h = React.createElement;

      /** 由 apply() 在 remote.settings 就绪时填上(整个浏览器半边共享一份)。 */
      let remoteSettings = null;

      const S = {
        wrap: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "46em" },
        status: { fontSize: "12px", opacity: 0.65, fontFamily: "ui-monospace, monospace" },
        group: { border: "1px solid rgba(128,128,128,0.25)", borderRadius: "6px", padding: "8px 10px" },
        groupTitle: { fontSize: "12px", fontWeight: 600, opacity: 0.75, marginBottom: "4px" },
        row: { display: "grid", gridTemplateColumns: "minmax(12em, 18em) 1fr", gap: "8px", alignItems: "center", margin: "4px 0" },
        label: { fontSize: "13px" },
        hint: { gridColumn: "2", fontSize: "11px", opacity: 0.6, marginTop: "-2px" },
        actions: { display: "flex", gap: "8px", alignItems: "center" },
        msg: { fontSize: "12px" },
        err: { fontSize: "12px", color: "#c0392b", whiteSpace: "pre-wrap" },
        raw: { maxHeight: "16em", overflow: "auto", fontSize: "11px", opacity: 0.85 },
      };

      // ── 设置卡移植样式(MailboxSettings.jsx 的 Card/Modal/Tag/Badge → 原生内联) ────
      const M = {
        card: { border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.25))", borderRadius: "8px", padding: "10px 12px", background: "var(--dsw-alias-bg-layer-1, transparent)" },
        cardHead: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "8px", marginBottom: "6px" },
        cardTitle: { fontSize: "13px", fontWeight: 600 },
        cardExtra: { fontSize: "11px", opacity: 0.6 },
        muted: { fontSize: "11px", opacity: 0.6 },
        info: { display: "inline-flex", width: "14px", height: "14px", marginLeft: "5px", borderRadius: "50%", border: "1px solid rgba(128,128,128,0.5)", color: "var(--dsw-alias-label-secondary, inherit)", fontSize: "10px", lineHeight: "12px", justifyContent: "center", cursor: "help", userSelect: "none", verticalAlign: "1px" },
        subcard: { border: "1px dashed var(--dsw-alias-border-l1, rgba(128,128,128,0.3))", borderRadius: "6px", padding: "8px 10px", margin: "6px 0" },
        subcardTitle: { fontSize: "12px", fontWeight: 600, marginBottom: "4px" },
        row: { display: "flex", flexWrap: "wrap", gap: "6px 10px", alignItems: "center", margin: "6px 0" },
        rowLabel: { minWidth: "7.5em", fontSize: "12px", opacity: 0.85 },
        acctRow: { display: "flex", alignItems: "center", gap: "8px", padding: "6px 4px", borderBottom: "1px solid rgba(128,128,128,0.15)" },
        acctName: { fontWeight: 600, fontSize: "12px" },
        acctSub: { fontSize: "11px", opacity: 0.65 },
        badge: { display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px" },
        badgeDot: (color) => ({ width: "7px", height: "7px", borderRadius: "50%", background: color, flex: "0 0 auto" }),
        tag: { fontSize: "10px", padding: "0 6px", borderRadius: "999px", border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.3))", opacity: 0.8 },
        chip: { display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "11px", padding: "0 4px 0 8px", borderRadius: "999px", background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12))" },
        chipX: { border: "none", background: "transparent", cursor: "pointer", font: "inherit", padding: "0 3px", opacity: 0.7 },
        mask: { position: "fixed", top: 0, right: 0, bottom: 0, left: 0, zIndex: 1000, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" },
        modal: { width: "min(560px, 94vw)", maxHeight: "84vh", overflow: "auto", background: "var(--dsw-alias-bg-layer-1, #fff)", color: "var(--dsw-alias-label-primary, inherit)", border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))", borderRadius: "10px", padding: "14px 16px", boxShadow: "0 12px 40px rgba(0,0,0,0.35)" },
        modalHead: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" },
        modalTitle: { fontSize: "14px", fontWeight: 600 },
        foot: { display: "flex", gap: "8px", alignItems: "center", justifyContent: "flex-end", marginTop: "10px" },
        banner: { background: "rgba(183,121,31,0.12)", border: "1px solid rgba(183,121,31,0.4)", borderRadius: "6px", padding: "8px 10px", marginBottom: "10px", fontSize: "12px" },
        primary: { background: "var(--dsw-alias-brand-primary, #3b82f6)", borderColor: "transparent", color: "#fff" },
        breath: "mbx-auth-breath",
        zone: "mbx-folder-zone",
      };
      // 只放动画/过渡(内联 style 写不了 @keyframes);其余全走内联,不依赖外部样式表。
      const SETTINGS_CSS = [
        "@keyframes mbx-breath { 0%,100% { box-shadow: 0 0 0 0 rgba(59,130,246,0.45); } 50% { box-shadow: 0 0 0 6px rgba(59,130,246,0); } }",
        ".mbx-auth-breath { animation: mbx-breath 1.6s ease-in-out infinite; }",
        ".mbx-folder-zone { overflow: hidden; transition: max-height .24s ease, opacity .18s ease; }",
        '.mbx-folder-zone[data-open="false"] { max-height: 0; opacity: 0; }',
        '.mbx-folder-zone[data-open="true"] { max-height: 320px; opacity: 1; }',
      ].join("\n");

      // ── M6.4:输入框浮动栏 ──────────────────────────────────────────────────────
      // 挂 `conversation.input.overlay`(list / session 作用域 / "composer 卡片里的浮层")。
      //
      // 为什么走 HTTP 而不是 host.call:我们这个半边是**闭包工厂**形态
      // (window.__ModuleLoader__.load),factory 只拿到 `require` —— 平台冻结表里只有 9 个模块,
      // `host.call` / `ctx` / `styles` 那套内建是给「动态客户端半边」的,这里拿不到。
      // 所以运行时状态只能走 M6.3 的回环桥(/api/mailbox/status|check)。
      //
      // 降噪原则(别让浮层变成噪音):**拿不到数据就什么都不画**。
      // 主页面上没装 mailbox、或宿主没挂桥(403/404)时返回 null,而不是画一个红色错误块。
      const BAR_PREFIX = "/api/mailbox";
      const BAR_SLOT = "conversation.input.overlay";
      const BAR_ID = `${ID}#status-bar`;
      const BAR_POLL_MS = 30_000;

      const B = {
        wrap: { display: "flex", justifyContent: "flex-end", alignItems: "center", gap: "6px", fontSize: "12px" },
        pill: {
          display: "inline-flex", alignItems: "center", gap: "6px", padding: "2px 8px",
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.3))", borderRadius: "999px",
          background: "var(--dsw-alias-bg-layer-1, transparent)", color: "var(--dsw-alias-label-secondary, inherit)",
          cursor: "pointer", font: "inherit", lineHeight: "1.6",
        },
        dot: { width: "7px", height: "7px", borderRadius: "50%", flex: "0 0 auto" },
        panel: {
          position: "absolute", right: "12px", bottom: "calc(100% + 6px)", zIndex: 40,
          width: "min(24em, 80vw)", maxHeight: "18em", overflow: "auto", padding: "8px 10px",
          border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))", borderRadius: "8px",
          background: "var(--dsw-alias-bg-overlay, rgba(24,24,26,0.98))",
          color: "var(--dsw-alias-label-primary, inherit)",
          boxShadow: "0 6px 24px rgba(0,0,0,0.28)", textAlign: "left",
        },
        head: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" },
        title: { fontWeight: 600, fontSize: "12px" },
        kv: { fontSize: "11px", color: "var(--dsw-alias-label-secondary, inherit)", lineHeight: "1.7" },
        row: { borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))", padding: "4px 0", fontSize: "12px" },
        sub: { fontSize: "11px", color: "var(--dsw-alias-label-secondary, inherit)" },
        btn: {
          font: "inherit", fontSize: "11px", padding: "1px 8px", cursor: "pointer", borderRadius: "5px",
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.3))",
          background: "var(--dsw-alias-bg-layer-2, transparent)", color: "inherit",
        },
        err: { color: "var(--dsw-alias-state-error-primary, #c0392b)", fontSize: "11px", marginTop: "4px" },
      };
      const TONE = {
        idle: "var(--dsw-alias-state-idle-primary, #8a8a8a)",
        ok: "var(--dsw-alias-state-success-primary, #2e8b57)",
        warn: "var(--dsw-alias-state-warn-primary, #b7791f)",
        error: "var(--dsw-alias-state-error-primary, #c0392b)",
        // 2026-10-27:barSummary 在"有新留痕"时返回 tone="alert",此前 TONE 里没有
        // 这个键 → 落回 idle(灰点),最该被看见的状态反而不显眼。补上。
        alert: "var(--dsw-alias-state-warn-primary, #b7791f)",
      };

      /** 秒 → 中文"多久以前"。纯函数,便于离线断言。 */
      function formatAgo(seconds) {
        const s = Number(seconds);
        if (!Number.isFinite(s) || s < 0) return "(未知)";
        if (s < 60) return `${Math.round(s)} 秒前`;
        if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
        if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
        return `${Math.round(s / 86400)} 天前`;
      }

      /** 视图 → 一粒徽标的文案/颜色/提示。纯函数(渲染之外的全部判断都在这里,好测)。 */
      function barSummary(view, error) {
        if (!view) {
          const silent = error?.silent === true || error == null;
          return {
            text: silent ? "" : "邮箱:读取失败", tone: silent ? "idle" : "error",
            title: silent ? "" : String(error?.message ?? error?.code ?? "读取失败"),
            detail: "", silent,
          };
        }
        const c = view.counts ?? {};
        // M6.7(2026-10-30):**服务器实时数优先**(view.live 来自最近一轮 watcher 的
        // STATUS)。没有实时数(首轮没跑/watcher 未运行)才退回报归档计数 —— online
        // 模式下归档计数是切换前遗留的旧档,直接展示会误导。
        const live = view.live && view.live.counts && view.live.at ? view.live : null;
        const src = live ? live.counts : c;
        const unread = Number(src.unread ?? 0);
        const total = Number(src.messages ?? 0);
        const unseen = Number(c.noticesUnseen ?? 0);
        const running = view.watcher?.running === true && view.watcher?.paused !== true;
        const lc = view.lastCheck;
        const failed = Number(lc?.failures ?? 0);
        // ⚠️ channel=local 时浮动栏是**唯一的提醒面**:未看留痕必须在最显眼的位置(2026-10-16)
        const text = unseen > 0
          ? `📬 ${unseen} 新` + (unread > 0 ? ` · ${unread} 封未读` : "")
          : `${unread > 0 ? `${unread} 封未读` : "无未读"} · 共 ${total}`;
        const tone = unseen > 0 ? "alert" : ((view.warnings?.length || failed) ? "warn" : (running ? "ok" : "idle"));
        const bits = [];
        bits.push(running ? "轮询中" : (view.watcher?.reason ? `未轮询(${view.watcher.reason})` : "未轮询"));
        bits.push(`每 ${view.watcher?.pollIntervalSeconds ?? 0}s`);
        // 计数来源标注:让「这些数字哪来的」一眼可考(2026-10-30 用户被旧档数字迷惑过)
        if (live) {
          const ago = Math.max(0, Math.round((Number(view.at ?? 0) - Number(live.at ?? 0)) / 1000));
          bits.push(`实时(服务器,${formatAgo(ago)})`);
          if (live.counts?.known === false) bits.push("部分文件夹未读数未知");
        } else if (view.archiveMode === "online") {
          bits.push("归档计数(online 模式,首轮未跑前可能停旧)");
        }
        if (lc) bits.push(`上次检查 ${formatAgo(lc.agoSeconds)}取到 ${lc.fetched} 封${failed ? `,${failed} 个文件夹失败` : ""}`);
        else bits.push("还没跑过第一轮");
        if (unseen > 0) bits.push(`留痕 ${c.notices ?? 0} 条,未看 ${unseen} 条`);
        // 多账户(2026-10-23):悬停提示给出分账户明细;徽标本体保持聚合短文案
        const perAccount = accountsRows(view);
        if (perAccount.length) bits.push(perAccount.join(" · "));
        const title = `邮箱:${text}\n${bits.join(" · ")}`;
        return { text, tone, title, detail: bits.join(" · "), silent: false };
      }

      /** 多账户时的分账户明细行(纯函数,2026-10-23)。
       *  2026-10-30 监控文件夹选项:账户行追加**分文件夹**细分「(INBOX 230/1 · Projects 78/18)」
       *  —— 只有一个账户但配了多个监控文件夹时也要出明细(否则看不到各文件夹的隔离数据)。
       *  unread 为 null(STATUS 没给)显示 "?";只轮询到一个文件夹时不细分(等于聚合行)。 */
      function folderBreakdownText(a) {
        const fs = Array.isArray(a.folders) ? a.folders : [];
        if (fs.length < 2) return "";
        return "（" + fs.map((f) => `${f.folder || "?"} ${Number(f.total ?? 0)}/${f.unread == null ? "?" : Number(f.unread)}`).join(" · ") + "）";
      }

      /** 监控文件夹按「大小写不敏感」去重(纯函数,2026-10-30 需求,与 lib/config.js dedupeFolders 同口径):
       *  Outlook/Exchange 邮箱名不分大小写,"INBOX"/"inbox" 是同一文件夹,重复会造成双轮询与同义标签。
       *  保留首个书写形式;空白项丢弃;非数组安全返回 []。 */
      function dedupeFoldersCase(list) {
        const seen = new Set();
        const out = [];
        for (const raw of Array.isArray(list) ? list : []) {
          if (raw == null) continue;   // String(null)="null" 会混进真文件夹,先拦
          const f = String(raw).trim();
          if (!f) continue;
          const key = f.toLowerCase();
          if (!seen.has(key)) { seen.add(key); out.push(f); }
        }
        return out;
      }
      function accountsRows(view) {
        const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
        const multi = accounts.length >= 2 || accounts.some((a) => Array.isArray(a.folders) && a.folders.length > 1);
        if (!multi) return [];
        return accounts.map((a) =>
          `${a.alias || a.account}:未读 ${a.unread == null ? "?" : Number(a.unread ?? 0)} · 共 ${Number(a.messages ?? 0)}${folderBreakdownText(a)}`);
      }

      /**
       * 收起态「严格单行流」的四个键值块(纯函数,2026-10-30 需求 5)。
       * 收起时界面只保留:🔄 监控状态 | ⏱️ 上次同步 | 📧 分账户未读 | 💡 提示;
       * 文件夹数字/留痕数/日报缓冲这类 log 级调试信息全部退场(悬停 title 或展开面板里才给)。
       * accounts 每项 {label, unread}:unread>0 渲染高亮色,0/null 浅灰。
       */
      function collapsedBlocks(view) {
        const w = view?.watcher ?? {};
        const running = w.running === true && w.paused !== true;
        const monitor = running
          ? `🔄 自动监控中 (${Number(w.pollIntervalSeconds ?? 0)}s)`
          : "⏸️ 自动监控未运行";
        const lc = view?.lastCheck ?? null;
        const sync = view
          ? `⏱️ 上次同步: ${lc ? formatAgo(Number(lc.agoSeconds ?? 0)) : "还没跑过"}`
          : "";
        const accounts = (Array.isArray(view?.accounts) ? view.accounts : [])
          .filter((a) => String(a?.account ?? ""))
          .map((a) => ({ label: String(a.alias || a.account), unread: a.unread == null ? null : Number(a.unread) }));
        const unseen = Number(view?.counts?.noticesUnseen ?? 0);
        // 有未看留痕时,第 4 块要扛起「提醒」职责(否则 channel=local 的用户在收起态没有任何新邮件信号)
        const hint = unseen > 0
          ? { text: `💡 ${unseen} 封新邮件在「未看提示」里`, unseen }
          : { text: "💡 详情请展开「未看提示」列表", unseen: 0 };
        return { monitor, sync, accounts, hint, running };
      }

      /** 展开面板的「多账户 × 多文件夹」网格数据(纯函数)。folders 缺省 → 回退聚合数。 */
      function accountGridCells(view) {
        const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
        return accounts.filter((a) => String(a?.account ?? "")).map((a) => ({
          label: String(a.alias || a.account),
          unread: a.unread == null ? null : Number(a.unread ?? 0),
          total: Number(a.messages ?? 0),
          folders: Array.isArray(a.folders) ? a.folders.map((f) => ({
            folder: String(f.folder ?? "?"),
            total: Number(f.total ?? 0),
            unread: f.unread == null ? null : Number(f.unread),
          })) : [],
        }));
      }

      /** 展开面板顶部的一句话状态(纯函数,2026-10-30 需求 6):去日志化后的三段摘要。
       *  「🔄 后台检测中 (每60s) | ⏱️ 上次检查: 21秒前 | 🔒 归档: 纯在线模式 (无本地落库)」
       *  替代旧面板里 未读/共/留痕/日报缓冲/归档模式/设置真相 那坨 log 级文本。 */
      function panelStatusLine(view) {
        const w = view?.watcher ?? {};
        const monitor = (w.running === true && w.paused !== true)
          ? `🔄 后台检测中 (每${Number(w.pollIntervalSeconds ?? 0)}s)`
          : "⏸️ 后台检测未运行";
        const lc = view?.lastCheck ?? null;
        const last = lc ? `⏱️ 上次检查: ${formatAgo(Number(lc.agoSeconds ?? 0))}` : "⏱️ 上次检查: 还没跑过";
        const mode = view?.archiveMode === "online" ? "🔒 归档: 纯在线模式 (无本地落库)"
          : view?.archiveMode === "local" ? "🔒 归档: 纯本地模式"
          : "🔒 归档: 全量模式 (本地落库)";
        return [monitor, last, mode];
      }

      /** dock 展开面板的状态行(2026-10-31 用户反馈去重):收起态单行已展示
       *  「🔄 自动监控中 / ⏱️ 上次同步」,面板不再重复这两段;只保留面板独有的
       *  归档模式说明,且仅纯在线模式有解释价值(解释"为什么没有本地明细、
       *  计数为何是服务器实时"),metadata/full 模式下面板不出现状态行。 */
      function dockPanelStatusLine(view) {
        if (view?.archiveMode !== "online") return [];
        return panelStatusLine(view).filter((seg) => seg.startsWith("🔒"));
      }

      /** 未看通知留痕块(2026-10-30 需求 6 深度升级):
       *  高密度卡片行:第一行粗体 ✉️ 主题;第二行小字 👤 发件人 · 📧 账户 / 📂 文件夹 · ⏰ 时间。
       *  整行可点(uid 在手)= onPick 插入输入框;行尾「已看」= 单条消费
       *  (opts.onConsume(key,id) 由 dock 注入淡出动画;缺省直呼 onAckOne,浮层用)。
       *  opts.onAckAll = 列表底部「全部标记为已看」;opts.hover/setHover/acking = dock 注入
       *  的悬停高亮与消费中淡出状态;浮层不注入 → 纯静态行。纯展示组件,异常全吞。 */
      function noticesBlock(view, onAckOne, onPick, opts = {}) {
        const items = Array.isArray(view?.notices) ? view.notices : [];
        if (items.length === 0) return null;
        return h("div", { style: { marginTop: "6px" } },
          h("div", { style: D.sub },
            view?.recentUnavailable
              ? `📬 未看提示 ${items.length} 封(online 模式不落库:徽标上的新邮件在这里,点一封即可追问)`
              : `📬 未看提示 ${items.length} 封`),
          items.map((n) => {
            const pickable = n.uid != null;
            const key = `n:${n.id}-${n.uid ?? "x"}`;
            const refText = pickable ? mailRefText(n) : "";
            const consuming = opts.acking?.has?.(key) === true;
            return h("div", {
              key,
              role: pickable ? "button" : undefined,
              tabIndex: pickable ? 0 : undefined,
              style: {
                ...D.mailRow,
                ...(pickable && opts.hover === key ? D.mailRowHover : {}),
                ...(pickable ? { cursor: "pointer" } : {}),
                opacity: consuming ? 0 : 1,
                transition: "opacity .18s ease",
              },
              title: pickable
                ? `${refText}\n${n.noticeTitle ?? ""}\n点击把邮件坐标插进输入框,即可对这封继续提问/操作`
                : (n.body || n.noticeTitle || ""),
              onMouseEnter: pickable && typeof opts.setHover === "function" ? () => opts.setHover(key) : undefined,
              onMouseLeave: pickable && typeof opts.setHover === "function" ? () => opts.setHover("") : undefined,
              onClick: pickable ? () => { try { onPick?.(n); } catch { /* 展示块不抛 */ } } : undefined,
              onKeyDown: pickable ? (e) => { if (e?.key === "Enter") { try { onPick?.(n); } catch { /* ignore */ } } } : undefined,
            },
              h("div", { style: D.subject }, `${pickable ? "✉️" : "🔔"} ${n.subject || "(无主题)"}`),
              h("div", { style: D.metaLine },
                [
                  `👤 ${n.from || "(未知发件人)"}`,
                  `📧 ${n.account}${n.folder ? ` / 📂 ${n.folder}` : ""}`,
                  n.at ? `⏰ ${new Date(n.at).toLocaleString()}` : "",
                ].filter(Boolean).map((txt, i, arr) =>
                  h("span", { key: i }, txt + (i < arr.length - 1 ? "  ·  " : "")))),
              h("button", { type: "button", style: { ...D.iconBtn, padding: "0 6px" },
                title: "只把这条通知标为已看(徽标与上方网格数字随之减少)",
                onClick: (e) => {
                  e?.stopPropagation?.();
                  if (consuming) return;
                  if (typeof opts.onConsume === "function") { try { opts.onConsume(key, n.id); } catch { /* 展示块不抛 */ } }
                  else { try { onAckOne?.(n.id); } catch { /* 展示块不抛 */ } }
                } },
              "已看"));
          }),
          typeof opts.onAckAll === "function"
            ? h("div", { style: { display: "flex", justifyContent: "flex-end", marginTop: "4px" } },
                h("button", { type: "button", style: { ...D.iconBtn, padding: "2px 8px" },
                  title: "把列表里的通知全部标为已看(徽标清零)",
                  onClick: () => { try { opts.onAckAll(); } catch { /* 展示块不抛 */ } } },
                "📋 全部标记为已看"))
            : null);
      }

      /** 邮件坐标文本(点 📋 复制,粘到对话里 AI 即可定位读/回这封)。纯函数。 */
      function mailRefText(m) {
        return `${m?.account ?? "?"}/${m?.folder ?? "?"}/uid=${m?.uid ?? "?"}`;
      }

      /** 调桥。**静默失败**(403/404 表示宿主没挂桥:这个 profile 里没有邮件功能,不该报警)。 */
      async function bridgeCall(action, body, method = "POST") {
        try {
          const opts = {
            method,
            headers: { "content-type": "application/json" },
            credentials: "same-origin",
          };
          if (method === "POST" || method === "PUT" || method === "DELETE") {
            opts.body = JSON.stringify(body ?? {});
          }
          const res = await fetch(`${BAR_PREFIX}${action}`, opts);
          if (res.status === 403 || res.status === 404) return { ok: false, silent: true, code: `http-${res.status}` };
          if (!res.ok) return { ok: false, code: `http-${res.status}`, message: `宿主返回 ${res.status}` };
          const data = await res.json();
          // 不是对象 ⇒ 桥没在回答(可能是别的服务/反代接手了)。同样按"拿不到数据"处理。
          return data && typeof data === "object"
            ? data
            : { ok: false, silent: true, code: "bad-response", message: "响应不是对象" };
        } catch (e) {
          // 网络层失败(页面刚启动 / 宿主还没监听)也算静默:下次轮询再试,不打扰用户
          return { ok: false, silent: true, code: "network", message: String(e?.message ?? e) };
        }
      }

      /** 浮动栏的轮询调度:**可见时**按 BAR_POLL_MS 轮询;**页面隐藏时停表**(不白烧),
       *  重新可见时先立刻刷一次再恢复。抽成纯函数是为了能离线断言(假定时器 + 假 document)。 */
      function makeBarPoller({
        load, intervalMs = BAR_POLL_MS,
        doc = (typeof document === "undefined" ? null : document),
        setTimer = setInterval, clearTimer = clearInterval,
      }) {
        let timer = null;
        const hidden = () => doc?.visibilityState === "hidden";
        const tick = () => { void load(); };
        const arm = () => { if (timer === null && !hidden()) timer = setTimer(tick, intervalMs); };
        const disarm = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
        const onVisibilityChange = () => { if (hidden()) disarm(); else { tick(); arm(); } };
        return {
          arm, disarm, onVisibilityChange,
          armed: () => timer !== null,
          attach() { doc?.addEventListener?.("visibilitychange", onVisibilityChange); arm(); },
          detach() { doc?.removeEventListener?.("visibilitychange", onVisibilityChange); disarm(); },
        };
      }

      function MailboxFloatingBar() {
        const [view, setView] = React.useState(null);
        const [error, setError] = React.useState(null);
        const [open, setOpen] = React.useState(false);
        const [busy, setBusy] = React.useState(false);

        React.useEffect(() => {
          let alive = true;
          const load = async () => {
            const r = await bridgeCall("/status", { limit: 5 });
            if (!alive) return;
            if (r.ok) { setView(r.value ?? null); setError(null); } else setError(r);
          };
          const poller = makeBarPoller({ load });
          poller.attach();          // 隐藏态启动则只挂监听,不轮询;变可见时自己补一次
          void load();
          return () => { alive = false; poller.detach(); };
        }, []);

        const s = barSummary(view, error);
        if (s.silent && !view) return null;       // 这个 profile 没有 mailbox:不画任何东西

        const tt = (key, fallback) => (DICT.zh[key] ?? fallback ?? key);
        const doCheck = async () => {
          setBusy(true);
          const r = await bridgeCall("/check", {});
          if (r.ok) setView(r.value?.status ?? view); else setError(r);
          const after = await bridgeCall("/status", { limit: 5 });
          if (after.ok) { setView(after.value ?? null); setError(null); }
          setBusy(false);
        };

        const c = view?.counts ?? {};
        const panel = open ? h("div", { style: B.panel, key: "panel" },
          h("div", { style: B.head },
            h("span", { style: B.title }, tt("bar_title", "邮箱")),
            h("button", { type: "button", style: B.btn, disabled: busy, onClick: () => { void doCheck(); } },
              busy ? tt("bar_checking", "检查中…") : tt("bar_check", "立刻检查")),
            (c.noticesUnseen ?? 0) > 0
              ? h("button", {
                  type: "button", style: { ...B.btn, fontWeight: 600 },
                  onClick: async () => {
                    const r = await bridgeCall("/ack", {});
                    if (r.ok) { const after = await bridgeCall("/status", { limit: 5 }); if (after.ok) setView(after.value ?? null); }
                  },
                }, `📬 标为已看(${c.noticesUnseen})`)
              : null,
            h("button", { type: "button", style: B.btn, onClick: () => setOpen(false) }, tt("bar_close", "关闭"))),
          h("div", { style: B.kv },
            // 需求 6(2026-10-30):浮层面板同步去日志化 —— 一句话状态摘要替代 计数/留痕/日报缓冲/设置真相 行
            h("div", { style: { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }, title: panelStatusLine(view).join("  |  ") },
              panelStatusLine(view).map((seg, i, arr) => h("span", { key: i, style: B.sub }, seg + (i < arr.length - 1 ? "  |  " : "")))),
            view?.notify ? h("div", { style: B.sub }, `通知 ${view.notify.enabled ? "开" : "关"}(${view.notify.channel}${view.notify.targetReady ? "" : ",通道未就绪"})`) : null,
            view?.warnings?.length ? h("div", { style: B.err }, view.warnings.join(" / ")) : null),
          // 多账户:分账户明细行(单账户时不渲染)
          accountsRows(view).length ? h("div", { style: { ...B.sub, marginTop: "4px" } },
            accountsRows(view).map((line) => h("div", { key: line }, line))) : null,
          (view?.recent?.length ?? 0) === 0
            ? h("div", { style: B.sub },
                view?.recentUnavailable
                  ? "online 模式不落库:无本地邮件明细(上方计数为服务器实时)"
                  : "还没有归档的邮件")
            : view.recent.map((m) => h("div", {
                style: B.row, key: `${m.account}/${m.folder}/${m.uid}`,
                title: `${mailRefText(m)}\n${m.snippet ?? ""}\n点 📋 复制坐标,粘到对话即可让 AI 读/回这封`,
              },
              h("div", null, m.seen ? "" : "● ", m.subject || "(无主题)"),
              h("div", { style: B.sub },
                `${(Array.isArray(view?.accounts) && view.accounts.length > 1) ? `[${m.alias || m.account}] ` : ""}${m.from || "(未知发件人)"} · ${m.dateTs ? new Date(m.dateTs).toLocaleString() : "(无日期)"}`
                + `${m.hasAttachment ? " · 📎" : ""}${m.importance != null ? ` · 重要度 ${m.importance}` : ""}`),
              h("button", {
                type: "button", style: { ...B.btn, padding: "0 6px", float: "right", marginLeft: "6px" },
                title: "复制坐标(账户/文件夹/uid),粘贴到对话即可让 AI 读这封",
                onClick: () => { if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(mailRefText(m)).catch(() => {}); },
              }, "📋"))),
          // 未看通知留痕块(与 dock 面板同源):online 模式下徽标上的新邮件在这里逐条列出。
          // 浮层没有输入框动作面,选中 = 复制坐标(粘到对话即可让 AI 读这封)
          noticesBlock(view, async (id) => {
            await bridgeCall("/ack", { ids: [id] });
            const after = await bridgeCall("/status", { limit: 5 });
            if (after.ok) setView(after.value ?? null);
          }, (m) => { clipboardCopy(mailInsertText(m)); }),
          error && !error.silent ? h("div", { style: B.err }, String(error.message ?? error.code ?? "读取失败")) : null)
          : null;

        return h("div", { style: { ...B.wrap, position: "relative", padding: "0 8px 4px" } },
          h("button", {
            type: "button", style: B.pill, title: s.title,
            "aria-expanded": open, onClick: () => setOpen((v) => !v),
          },
          h("span", { style: { ...B.dot, background: TONE[s.tone] ?? TONE.idle } }),
          h("span", null, s.text || tt("bar_title", "邮箱"))),
          panel);
      }

      // ── M6.6:对话框上方的邮件提示栏(conversation.input.dock) ──────────────────
      //
      // 为什么从「输入框里的浮层」升级到「输入框上方的整条」:
      //   ① `conversation.input.overlay`(M6.4 用的那个)是**输入框卡片内部的浮层** ——
      //      展开的浮板是绝对定位 + z-index,会**盖住上方的历史对话**:用户想回头看
      //      刚才 AI 说了什么,得先收起浮板,两边只能二选一。
      //   ② `conversation.input.dock` 是**输入框卡片上方的全宽带**(官方队列栏 QueueDock
      //      就挂在这里)。展开时它**不覆盖任何东西**,只是把聊天区**压矮** ——
      //      聊天区本身是 flex:1 + 独立滚动,历史记录照样能滚到、能看完。
      // 所以:提示栏挂 dock;展开面板**限高**(min(38vh, 320px))并内部滚动,永不吃掉整屏。
      //
      // 账号切换:桥的 `/status` 支持 `account` 过滤(见 lib/bridge.js),切账号 = 重拉
      // 该账号的最近邮件;顶栏的汇总数字取 `view.accounts` 里的分账户合计。
      //
      // 点选邮件 = 把**邮件坐标**插进输入框(`inputActions.captureInsertion` +
      // `insertText`;由 dsh-client-ui-conversation 以会话级 prop 提供),用户不用复制
      // 粘贴;坐标里直接写明参数名,模型一看就知道该调 mailbox_read(account, folder, uid)。
      const DOCK_SLOT = "conversation.input.dock";
      const DOCK_ID = `${ID}#mail-dock`;
      // 15:避开内建 goal dock 的 order 10(list 槽位按 order 升序,同序不保证相对位置)。
      const DOCK_ORDER = 15;
      const DOCK_RECENT_LIMIT = 20;
      /** "全部"账号的哨兵值(空串 = 不按账号过滤)。 */
      const ALL_ACCOUNTS = "";

      const D = {
        // 几何对齐官方 QueueDock(dock 条与输入框卡片同宽、同居中)
        wrap: {
          boxSizing: "border-box",
          width: "calc(100% - var(--dsh-composer-side-clearance, 16px) - var(--dsh-composer-side-clearance, 16px) - var(--dsh-composer-dock-inset, 8px) - var(--dsh-composer-dock-inset, 8px))",
          maxWidth: "calc(var(--dsh-composer-card-max-width, 760px) - var(--dsh-composer-dock-inset, 8px) - var(--dsh-composer-dock-inset, 8px))",
          margin: "0 auto",
          padding: "0 var(--dsh-composer-dock-inset, 8px)",
          flex: "none",
        },
        card: {
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.25))",
          borderRadius: "10px",
          background: "var(--dsw-alias-bg-layer-1, transparent)",
          overflow: "hidden",
        },
        // 顶行 = 严格单行流(需求 5):flex 横排、禁止换行、两端对齐;
        // 左侧「状态块组」可在窄窗口下压缩(账号块省略号),右侧「提示 + 操作」不换行。
        row: {
          display: "flex", alignItems: "center", gap: "8px", padding: "5px 8px", fontSize: "12px", minHeight: "30px",
          flexWrap: "nowrap", justifyContent: "space-between",
        },
        // 左侧状态块组(🔄 监控 | ⏱️ 同步 | 📧 账户):整体可收缩,块内禁止换行
        flow: { display: "flex", alignItems: "center", gap: "8px", flex: "1 1 auto", minWidth: "0px", overflow: "hidden" },
        // 右侧(💡 提示 + 同步/展开按钮):不参与换行;提示条在极窄时可省略号
        flowRight: { display: "flex", alignItems: "center", gap: "4px", flex: "0 1 auto", minWidth: "0px", overflow: "hidden" },
        blk: {
          whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flex: "0 1 auto",
          color: "var(--dsw-alias-label-secondary, inherit)", fontVariantNumeric: "tabular-nums", fontFeatureSettings: '"tnum" 1',
        },
        blkHot: { color: "var(--dsw-alias-brand-primary, #3b82f6)", fontWeight: "600" },
        blkDim: { color: "var(--dsw-alias-label-secondary, inherit)", opacity: 0.75 },
        // 状态点按钮:里面只有一颗圆点(文字已移出),所以收成正方形热区,
        // 不再撑成一颗带内边距的"药丸",免得左侧看起来像少画了字。
        pill: {
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          width: "18px", height: "18px", padding: 0, flex: "0 0 auto",
          border: "none", borderRadius: "999px", background: "transparent",
          color: "inherit", cursor: "pointer", font: "inherit", lineHeight: 0,
        },
        dot: { width: "8px", height: "8px", borderRadius: "50%", flex: "0 0 auto" },
        // 左侧"汇总"区(2026-10-27 重做):不再写成「3 封未读 · 共 12」这种句子 ——
        // 句子宽度随位数抖动(jitter),还和页签徽标、右侧 meta 三处重复同一件事。
        // 现在拆成**对齐的指标块**:数字用 tabular-nums 固定字宽,单位弱化,靠 gap 分列。
        stats: { display: "inline-flex", alignItems: "center", gap: "10px", flex: "0 0 auto", whiteSpace: "nowrap" },
        stat: { display: "inline-flex", alignItems: "baseline", gap: "3px", lineHeight: "1.5" },
        statNum: {
          fontSize: "12.5px", fontWeight: "600", letterSpacing: "0.2px",
          fontVariantNumeric: "tabular-nums", fontFeatureSettings: '"tnum" 1',
          color: "var(--dsw-alias-label-primary, inherit)",
        },
        statNumHot: { color: "var(--dsw-alias-brand-primary, #3b82f6)" },
        statUnit: { fontSize: "11px", color: "var(--dsw-alias-label-secondary, inherit)" },
        // 「N 新」是 channel=local 时**唯一**的提醒面,单独给个实底药丸,不能被数字流淹掉
        statNew: {
          display: "inline-flex", alignItems: "baseline", gap: "3px", padding: "0 6px",
          borderRadius: "999px", background: "var(--dsw-alias-state-warn-primary, #b7791f)", color: "#fff",
        },
        statNewNum: {
          fontSize: "12px", fontWeight: "700", fontVariantNumeric: "tabular-nums",
          fontFeatureSettings: '"tnum" 1',
        },
        statNewUnit: { fontSize: "10.5px", opacity: 0.92 },
        sep: { width: "1px", height: "11px", background: "var(--dsw-alias-border-l1, rgba(128,128,128,0.3))", flex: "0 0 auto" },
        tabs: { display: "flex", alignItems: "center", gap: "2px", flex: "0 1 auto", overflow: "hidden", minWidth: 0 },
        // ⚠️ 2026-10-27 修「选中的没高亮、没选中的反而被框住」:
        // 旧写法让**每个**页签都带 `border:1px solid transparent`,再给选中的那个补 `borderColor`
        // —— 于是"有没有边框"被当成选中态,而点击后**焦点环**留在旧页签上,看起来就是"没选中的
        // 那个被框住了"。现在改成**用填充色区分**、所有页签都不画边框(只保留 outline:none
        // 消掉浏览器默认焦点环),选中 = 实心填充 + 主色文字 + 加粗。
        tab: {
          display: "inline-flex", alignItems: "center", gap: "4px", padding: "2px 9px", borderRadius: "999px",
          border: "none", background: "transparent", outline: "none",
          color: "var(--dsw-alias-label-secondary, inherit)", cursor: "pointer", font: "inherit",
          fontSize: "12px", lineHeight: "1.6", whiteSpace: "nowrap", opacity: 0.85,
        },
        tabOn: {
          background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.18))",
          color: "var(--dsw-alias-label-primary, inherit)", fontWeight: "600", opacity: 1,
        },
        // 未读数用中性强调色而不是报错红:每一封未读都标红会让人以为出错了
        badge: {
          minWidth: "16px", padding: "0 4px", borderRadius: "999px",
          background: "var(--dsw-alias-brand-primary, #3b82f6)", color: "#fff",
          fontSize: "10px", lineHeight: "16px", textAlign: "center", fontWeight: "600",
        },
        spacer: { flex: "1 1 auto" },
        meta: {
          color: "var(--dsw-alias-label-secondary, inherit)", whiteSpace: "nowrap",
          overflow: "hidden", textOverflow: "ellipsis",
        },
        btn: {
          font: "inherit", fontSize: "11px", padding: "1px 8px", cursor: "pointer", borderRadius: "5px",
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.3))",
          background: "var(--dsw-alias-bg-layer-2, transparent)", color: "inherit", whiteSpace: "nowrap",
        },
        // 图标按钮:方块热区 + 只画图标(展开/收起、立刻同步)
        iconBtn: {
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          width: "22px", height: "22px", padding: 0, cursor: "pointer", borderRadius: "6px",
          border: "none", background: "transparent",
          color: "var(--dsw-alias-label-secondary, inherit)", flex: "0 0 auto",
        },
        // ⚠️ 限高 + 内部滚动 = 展开时**只压矮聊天区**,绝不覆盖历史对话。
        // 需求 5(2026-10-30):面板做成**动画包装**(maxHeight 0⇄min(38vh,320px) + 淡入),
        // 点[展开]时平滑拉出;内容只在展开时挂载,收起零 DOM。动画层只管高度/透明度,
        // padding/边框放内层,避免 padding 撑住 max-height:0 导致收不干净。
        panelAnim: { overflow: "hidden", transition: "max-height 0.22s ease, opacity 0.18s ease" },
        panelOpen: { maxHeight: "min(38vh, 320px)", opacity: 1, overflowY: "auto" },
        panelClosed: { maxHeight: "0px", opacity: 0, overflowY: "hidden" },
        panelInner: {
          borderTop: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.25))",
          padding: "6px 8px 8px",
        },
        // (2026-11-29)网格相关的样式(grid/gridCell/gridHead/gridRow/acctRow/tag/tagHot/tagDim)
        // 随"Accounts Monitor"网格一起删除 —— 账号维度只由页签承担,别留没人用的死样式。
        mailRow: {
          display: "block", width: "100%", textAlign: "left", padding: "4px 6px", borderRadius: "6px",
          border: "1px solid transparent", background: "transparent", color: "inherit",
          font: "inherit", fontSize: "12px", cursor: "pointer",
        },
        mailRowHover: { background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12))" },
        subject: { fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
        sub: { fontSize: "11px", color: "var(--dsw-alias-label-secondary, inherit)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
        // 需求 6(2026-10-30):展开面板去日志化的一组样式
        // 2026-10-30 需求:摘要拉平成横向单行 —— nowrap,每段独立省略号,悬停 title 看全文
        statusLine: { display: "flex", flexWrap: "nowrap", alignItems: "center", gap: "0 8px", fontSize: "11px", color: "var(--dsw-alias-label-secondary, inherit)", marginBottom: "6px", overflow: "hidden" },
        statusSeg: { whiteSpace: "nowrap", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", flexShrink: 1, flexBasis: "auto" },
        metaLine: { display: "flex", flexWrap: "wrap", fontSize: "11px", color: "var(--dsw-alias-label-secondary, inherit)", overflow: "hidden", whiteSpace: "nowrap" },
        // 账户色点(需求 2026-11-29):每个账户一个稳定色,页签/邮件行共用同一个颜色,
        // 用户在混排列表里一眼就能分出"这封是哪个邮箱的",不用去读小字。
        acctDot: { width: "7px", height: "7px", borderRadius: "50%", flex: "0 0 auto", display: "inline-block" },
        // 未读/已读的视觉分层(需求 2026-11-29):未读 = 账户色左侧竖条 + 主色文字 + 加粗;
        // 已读 = 整体降透明度、不加竖条。**只用颜色深浅区分,不靠"●"符号**(符号在等宽字体下很脏)。
        mailRowUnread: { borderLeft: "3px solid currentColor", paddingLeft: "5px" },
        mailRowRead: { borderLeft: "3px solid transparent", paddingLeft: "5px", opacity: 0.55 },
        markBtn: {
          font: "inherit", fontSize: "10.5px", padding: "0 6px", borderRadius: "999px", cursor: "pointer",
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.35))",
          background: "transparent", color: "var(--dsw-alias-label-secondary, inherit)",
          whiteSpace: "nowrap", flex: "0 0 auto",
        },
        hint: { fontSize: "11px", marginTop: "4px", color: "var(--dsw-alias-label-secondary, inherit)" },
        err: { color: "var(--dsw-alias-state-error-primary, #c0392b)", fontSize: "11px", marginTop: "4px" },
        // 2026-11-29 需求:带附件的邮件行出现 📎 徽标,点开即看(多个附件时展开一行名字)。
        attachBadge: {
          font: "inherit", fontSize: "11px", padding: "0 5px", borderRadius: "999px", cursor: "pointer",
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.35))",
          background: "transparent", color: "var(--dsw-alias-label-secondary, inherit)",
          whiteSpace: "nowrap", flex: "0 0 auto",
        },
        attachStrip: { display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "3px", paddingLeft: "2px" },
        attachItem: {
          font: "inherit", fontSize: "10.5px", padding: "0 6px", borderRadius: "999px", cursor: "pointer",
          border: "1px dashed var(--dsw-alias-border-l1, rgba(128,128,128,0.35))",
          background: "transparent", color: "var(--dsw-alias-label-secondary, inherit)",
          maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
        },
        attachItemOn: {
          borderStyle: "solid",
          borderColor: "var(--dsw-alias-brand-primary, rgba(80,120,255,0.65))",
          color: "var(--dsw-alias-label-primary, inherit)",
        },
        // 2026-11-30 真机反馈:点 📎 变成"另存为"、多附件来回开关窗口很烦
        // → 改成面板内嵌预览(图片 <img>、PDF/文本/HTML <iframe>,其它类型只给下载)。
        previewBox: {
          marginTop: "6px", padding: "6px",
          border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.35))",
          borderRadius: "8px",
          background: "var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.06))",
        },
        previewHead: {
          display: "flex", alignItems: "center", gap: "6px", minWidth: 0,
          fontSize: "11px", marginBottom: "4px",
        },
        previewName: {
          flex: "1 1 auto", minWidth: 0,
          overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          fontWeight: 600,
        },
        previewImg: {
          display: "block", maxWidth: "100%", maxHeight: "260px", margin: "0 auto",
          borderRadius: "6px", objectFit: "contain",
        },
        previewFrame: {
          width: "100%", height: "260px", border: "0", borderRadius: "6px",
          background: "#fff",
        },
      };

      /**
       * 一个 12×12 的线性图标(手写 SVG,不引第三方图标包 —— 客户端半边只能 require
       * 外壳冻结平台表里的模块,图标包不在表里)。
       * @param {"chevronDown"|"chevronUp"|"refresh"} name - 图标名。
       */
      function icon(name) {
        const common = {
          width: 12, height: 12, viewBox: "0 0 16 16", fill: "none",
          stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
          "aria-hidden": "true", focusable: "false", style: { flex: "0 0 auto", display: "block" },
        };
        const paths = name === "chevronUp" ? [["path", { d: "M4 10l4-4 4 4" }]]
          : name === "refresh" ? [["path", { d: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9" }], ["path", { d: "M13.5 2.5V5H11" }]]
          : [["path", { d: "M4 6l4 4 4-4" }]];
        return h("svg", common, paths.map(([tag, attrs], i) => h(tag, { key: i, ...attrs })));
      }

      /**
       * 顶栏左侧的**指标块**(纯函数):把汇总拆成"数字 + 单位"的对齐小块,而不是一句话。
       * 为什么要拆:`3 封未读 · 共 12` 这种句子,① 位数一变整行就跟着挪;② 单位和数字同权重,
       * 扫读时抓不到重点;③ 和页签徽标、右侧 meta 三处重复。
       * 规则:未读 > 0 才出未读(为 0 时数字没有信息量,只留"共 N");有新留痕出最显眼的"新"块。
       * @param {object} view - /status 视图。
       * @param {object} sel - summaryFor() 的结果(选中账号或全局)。
       * @param {number} [unseen] - 未看留痕数。
       */
      function summaryParts(view, sel, unseen = 0) {
        const parts = [];
        const news = Number(unseen ?? 0);
        if (news > 0) parts.push({ kind: "new", num: String(news), unit: "新" });
        const unread = Number(sel?.unread ?? 0);
        if (unread > 0) parts.push({ kind: "unread", num: String(unread), unit: "未读" });
        parts.push({ kind: "total", num: String(Number(sel?.messages ?? 0)), unit: "共" });
        return parts;
      }

      /** 汇总口径:选中某个账号 → 该账号的合计;否则 → 全局合计(纯函数)。 */
      function summaryFor(view, account) {
        const c = view?.counts ?? {};
        const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
        const key = String(account ?? "");
        if (key) {
          const row = accounts.find((a) => String(a?.account ?? "") === key);
          return {
            account: key, alias: row?.alias || key,
            unread: Number(row?.unread ?? 0), messages: Number(row?.messages ?? 0), scoped: true,
          };
        }
        return {
          account: null, alias: "", unread: Number(c.unread ?? 0),
          messages: Number(c.messages ?? 0), scoped: false,
        };
      }

      /** 账户配色(需求 2026-11-29):按 `view.accounts` 的**固定顺序**取色,同一个账户在
       *  页签与每一封邮件行上始终是同一个颜色(顺序不变 ⇒ 颜色不会跳动)。 */
      const ACCOUNT_ACCENTS = ["#3b82f6", "#10b981", "#f59e0b", "#a855f7", "#ec4899", "#0891b2"];
      function accountAccent(view, account) {
        const key = String(account ?? "");
        if (!key) return "";
        const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
        const i = accounts.findIndex((a) => String(a?.account ?? "") === key);
        if (i < 0) return "";
        return ACCOUNT_ACCENTS[i % ACCOUNT_ACCENTS.length];
      }

      /** 账号页签(纯函数)。**单账号不返回页签** —— 聚合行已够用,不加噪音。 */
      function accountTabs(view, selected) {
        const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
        if (accounts.length < 2) return [];
        const all = summaryFor(view, ALL_ACCOUNTS);
        const tabs = [{
          key: ALL_ACCOUNTS, label: "全部", alias: "", account: null,
          unread: all.unread, messages: all.messages, active: !selected, accent: "",
        }];
        for (const a of accounts) {
          const key = String(a?.account ?? "");
          if (!key) continue;
          const s = summaryFor(view, key);
          tabs.push({ key, label: a?.alias || key, alias: a?.alias || key, account: key, unread: s.unread, messages: s.messages, active: key === selected, accent: accountAccent(view, key) });
        }
        return tabs;
      }

      /** 插进输入框的坐标文本:参数名直写,模型一看就知道该调 mailbox_read(account, folder, uid)。 */
      function mailInsertText(m) {
        const base = `【邮件】account=${m?.account ?? "?"} folder=${m?.folder ?? "?"} uid=${m?.uid ?? "?"}`;
        const subject = String(m?.subject ?? "").trim();
        return subject ? `${base} — ${subject}` : base;
      }

      /** 剪贴板复制(浏览器里才有)。返回是否真的写进去了。 */
      function clipboardCopy(text) {
        try {
          const clip = typeof navigator !== "undefined" ? navigator.clipboard : null;
          if (!clip || typeof clip.writeText !== "function") return false;
          const p = clip.writeText(text);
          if (p && typeof p.catch === "function") p.catch(() => {});
          return true;
        } catch { return false; }
      }

      /**
       * 把"这一轮同步到底抓到了什么"说成人话(纯函数,好测)。
       * 0 封也要明说"同步过了",否则用户分不清"同步了没新邮件"和"按钮没生效"。
       * @param {{fetched?:number, failures?:number}} [after] - 宿主 /check 回传的 after。
       */
      function checkHint(after) {
        const fetched = Number(after?.fetched ?? 0);
        const failures = Number(after?.failures ?? 0);
        const head = fetched > 0 ? `已同步:${fetched} 封新邮件` : "已同步:没有新邮件";
        return failures > 0 ? `${head} · ${failures} 个文件夹失败` : head;
      }

      /**
       * 把邮件坐标送进输入框:优先走输入框动作面(captureInsertion + insertText),
       * 拿不到就退回复制。返回 {ok, mode:"insert"|"copy"|"fail", text}(纯函数,好测)。
       */
      function insertMailRef(actions, m, copy) {
        const text = mailInsertText(m);
        try {
          if (actions && typeof actions.captureInsertion === "function" && typeof actions.insertText === "function") {
            const span = actions.captureInsertion();
            if (span && typeof span === "object" && actions.insertText(text, span) !== false) {
              return { ok: true, mode: "insert", text };
            }
          }
        } catch { /* 落到复制 */ }
        try {
          if (typeof copy === "function" && copy(text) !== false) return { ok: true, mode: "copy", text };
        } catch { /* ignore */ }
        return { ok: false, mode: "fail", text };
      }

      /** 对话框上方的邮件提示栏。 */
      function MailboxDockBar(props) {
        const tt = (key, fallback) => {
          try { return props?.t ? props.t(key) : (DICT.zh[key] ?? fallback ?? key); } catch { return fallback ?? key; }
        };
        const actions = props?.inputActions ?? null;
        // hook 顺序固定(离线测试按这个顺序预置):view / error / account / expanded / busy / hint / hover
        const [view, setView] = React.useState(null);
        const [error, setError] = React.useState(null);
        const [account, setAccount] = React.useState(ALL_ACCOUNTS);
        const [expanded, setExpanded] = React.useState(false);
        const [busy, setBusy] = React.useState(false);
        const [hint, setHint] = React.useState("");
        const [hover, setHover] = React.useState("");
        // 未看提示「已看」的淡出动画状态(需求 6):Set<rowKey>,行在集合里 = 正在淡出
        const [acking, setAcking] = React.useState(null);
        // (2026-11-29 追加,只在上面这些之后 —— 离线测试按前 8 个 hook 预置 seed)
        // 附件:attachFor = 当前展开附件清单的行键,attachList = 那一行的附件元数据
        const [attachFor, setAttachFor] = React.useState("");
        const [attachList, setAttachList] = React.useState([]);

        // (2026-11-30 再追加)附件内嵌预览:不再开新窗口(那样 PDF 往往直接变"另存为",
        // 多附件还得来回开关窗口)。preview = { mail, list, index, name, contentType, size, kind, url, busy, error }
        const [preview, setPreview] = React.useState(null);

        /**
         * 判断怎么预览。浏览器只有少数类型肯内嵌显示,其余(office/zip/eml…)一律只给下载,
         * 否则用户看到的还是"另存为"——这正是 2026-11-30 反馈的现象。
         * @param {string} contentType - 服务器给的 MIME(可能为空/ octet-stream)。
         * @param {string} name - 文件名,用于按扩展名兜底。
         * @returns {"image"|"pdf"|"text"|"html"|"other"}
         */
        const previewKindOf = (contentType, name) => {
          const ct = String(contentType ?? "").toLowerCase().split(";")[0].trim();
          const ext = String(name ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
          if (ct.startsWith("image/")) return "image";
          if (ct === "application/pdf") return "pdf";
          if (ct === "text/html" || ct === "application/xhtml+xml") return "html";
          if (ct.startsWith("text/")) return "text";
          if (ct === "application/json" || ct === "application/xml" || ct === "text/xml") return "text";
          if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg"].includes(ext)) return "image";
          if (ext === "pdf") return "pdf";
          if (["html", "htm"].includes(ext)) return "html";
          if (["txt", "log", "csv", "md", "json", "xml", "yaml", "yml", "ini", "ics"].includes(ext)) return "text";
          return "other";
        };

        const freePreviewUrl = (p) => {
          if (p?.url) { try { URL.revokeObjectURL(p.url); } catch { /* 忽略 */ } }
        };

        /** 关掉预览(顺手回收 blob URL,否则整个会话都在泄漏内存)。 */
        const closePreview = () => {
          setPreview((prev) => { freePreviewUrl(prev); return null; });
          setAttachFor("");
        };

        /** 把字节塞进 `<a download>`:唯一可靠的"存到本地",不依赖弹窗权限。 */
        const downloadAttachment = (p) => {
          if (!p?.url) { setHint("还没取到文件内容,稍等或重试"); return; }
          try {
            const a = document.createElement("a");
            a.href = p.url;
            a.download = String(p.name || `attachment-${p.index ?? 1}`);
            a.rel = "noopener";
            a.style.display = "none";
            document.body?.appendChild?.(a);
            a.click();
            a.remove?.();
            setHint(`已下载 ${a.download}(在下载目录里找)`);
          } catch (e) { setHint(`下载失败:${e?.message ?? e}`); }
        };

        /**
         * 取一封邮件的某个附件并在面板里预览。
         * @param {object} m - 邮件行(recent 项)。
         * @param {Array} list - 该邮件的附件清单(用于切换)。
         * @param {number} index - 附件序号(1 起)。
         */
        const showAttachment = async (m, list, index) => {
          const meta = (Array.isArray(list) ? list : []).find((a) => Number(a?.index) === Number(index)) ?? {};
          setHint("");
          setPreview((prev) => {
            freePreviewUrl(prev);
            return {
              mail: m, list: Array.isArray(list) ? list : [], index,
              name: String(meta.name ?? ""), size: Number(meta.size ?? 0) || 0,
              contentType: String(meta.contentType ?? ""),
              kind: previewKindOf(meta.contentType, meta.name),
              url: "", busy: true, error: "",
            };
          });
          const r = await bridgeCall("/attachment", { account: m.account, folder: m.folder, uid: m.uid, index });
          if (!r?.ok) {
            setPreview((prev) => (prev ? {
              ...prev, busy: false,
              error: r?.code === "attachment-too-large"
                ? (r.message || "附件超过预览上限,点「下载」或先 mailbox_read saveAttachments=true 落盘")
                : (r?.message || "读不到附件内容"),
            } : prev));
            return;
          }
          const v = r.value ?? {};
          let url = "";
          let err = "";
          try {
            const bin = atob(String(v.base64 ?? ""));
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const ct = String(v.contentType || meta.contentType || "application/octet-stream");
            url = URL.createObjectURL(new Blob([bytes], { type: ct }));
          } catch (e) {
            err = `附件解码失败:${e?.message ?? e}`;
          }
          setPreview((prev) => {
            if (!prev || Number(prev.index) !== Number(index)) { if (url) { try { URL.revokeObjectURL(url); } catch { /* 忽略 */ } } return prev; }
            freePreviewUrl(prev);
            const name = String(v.name ?? prev.name ?? "");
            const ct = String(v.contentType ?? prev.contentType ?? "");
            return {
              ...prev, busy: false, url, error: err, name, contentType: ct,
              size: Number(v.size ?? prev.size) || 0,
              kind: previewKindOf(ct, name),
            };
          });
        };

        /**
         * 📎 徽标:拉清单 → 展开该行的附件名字条 → 立刻预览第一个。
         * 不再开新窗口;多附件时点名字条切换,单附件也能直接看到内容。
         */
        const openAttachments = async (m, ev) => {
          ev?.stopPropagation?.();
          const key = `${m.account}/${m.folder}/${m.uid}`;
          if (attachFor === key) { closePreview(); return; }
          setHint("");
          setPreview((prev) => { freePreviewUrl(prev); return null; });
          const r = await bridgeCall("/attachments", { account: m.account, folder: m.folder, uid: m.uid });
          if (!r?.ok) { setHint(r?.message || "读不到附件清单"); return; }
          const list = Array.isArray(r.value?.attachments) ? r.value.attachments : [];
          if (!list.length) { setHint("这封邮件没有附件"); return; }
          setAttachFor(key);
          setAttachList(list);
          await showAttachment(m, list, list[0].index);
        };

        React.useEffect(() => {
          let alive = true;
          const load = async () => {
            const r = await bridgeCall("/status", { limit: DOCK_RECENT_LIMIT, account });
            if (!alive) return;
            if (r.ok) {
              const v = r.value ?? null;
              setView(v);
              setError(null);
              // 选中的账号被删了 → 回到"全部"(否则面板一直空着,用户以为坏了)
              if (account && !(Array.isArray(v?.accounts) ? v.accounts : []).some((a) => String(a?.account ?? "") === account)) {
                setAccount(ALL_ACCOUNTS);
              }
            } else setError(r);
          };
          const poller = makeBarPoller({ load });
          poller.attach();          // 隐藏态启动则只挂监听,不轮询;变可见时自己补一次
          void load();
          return () => { alive = false; poller.detach(); };
        }, [account]);

        const s = barSummary(view, error);
        if (s.silent && !view) return null;       // 这个 profile 没有 mailbox:不画任何东西

        const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
        const active = account && accounts.some((a) => String(a?.account ?? "") === account) ? account : ALL_ACCOUNTS;
        const tabs = accountTabs(view, active);
        const sel = summaryFor(view, active);
        // 双保险:宿主新版本会按 account 过滤 recent;旧宿主忽略过滤、返回全局列表 ——
        // 这里再按账号筛一次,切账号在任何宿主版本上都显示对的那一批。
        const rows = (Array.isArray(view?.recent) ? view.recent : [])
          .filter((m) => !active || String(m?.account ?? "") === active);
        const c = view?.counts ?? {};
        // (2026-11-29)原先这里算 accountGridCells(view) 画「多账户 × 多文件夹」网格,
        // 与账号页签信息重复且整块不可操作,已删。accountGridCells 仍保留为纯函数
        // (__test 里有断言、也留给将来的"账号详情"复用),只是不再参与渲染。

        /**
         * 立刻检查 = **真的同步一轮**(宿主一侧走 watcher.tick(),与定时轮次同一条路径),
         * 然后把"这一轮到底抓到了什么"如实说出来:
         *   · 成功 → 「已同步:N 封新邮件 · M 个文件夹」(0 封也说清楚是同步过了)
         *   · 失败 → 「同步失败:<宿主给的原因>」(watcher 没运行/已暂停/抓取报错)
         * ⚠️ 旧实现把失败吞掉了:失败时 setError(r),紧接着的 /status 成功又 setError(null),
         * 于是点了按钮**什么都不显示**,看起来像"只是刷新了历史状态"。
         */
        const doCheck = async () => {
          setBusy(true);
          setHint("");
          try {
            const r = await bridgeCall("/check", {});
            if (!r.ok) {
              setError(r);
              setHint(`${tt("dock_check_failed", "同步失败:")} ${r.message ?? r.code ?? "未知原因"}`);
              return;
            }
            if (r.value?.status) setView(r.value.status);
            setError(null);
            // 本轮过滤后的账号再拉一次,保证列表与当前页签一致
            const after = await bridgeCall("/status", { limit: DOCK_RECENT_LIMIT, account: active });
            if (after.ok) setView(after.value ?? null);
            setHint(checkHint(r.value?.after));
          } catch (e) {
            setHint(`${tt("dock_check_failed", "同步失败:")} ${String(e?.message ?? e)}`);
          } finally {
            setBusy(false);
          }
        };

        const pickMail = (m) => {
          const res = insertMailRef(actions, m, (text) => clipboardCopy(text));
          setHint(res.mode === "insert" ? tt("dock_inserted", "已插进输入框")
            : res.mode === "copy" ? tt("dock_copied", "已复制坐标(请粘贴到输入框)")
            : tt("dock_failed", "插入失败,请手动复制坐标"));
        };

        // 需求 5(2026-10-30):收起态 = 严格单行流。右侧只放「提示 + 双图标按钮」;
        // 未读/合计/页签/Scope 全部退到展开面板,顶行不再复述数字。
        const blocks = collapsedBlocks(view);
        const lc2 = view?.lastCheck ?? null;
        const syncTitle = lc2
          ? `上次同步:${formatAgo(lc2.agoSeconds)} · 抓到 ${lc2.fetched ?? 0} 封${(lc2.failures?.length ?? 0) ? `,${lc2.failures.length} 个文件夹失败` : ""}`
          : "还没跑过第一轮";
        // 悬停账号块 = 分文件夹明细(accountsRows 的多行文本),收起时不必占宽度
        const accountsTitle = accountsRows(view).join("\n") || "全部账户的未读/合计在展开面板里";

        return h("div", { style: D.wrap, "data-mailbox-dock": "" },
          h("div", { style: D.card },
            // 顶行(始终可见,严格单行):状态点 + 三块状态 + 提示块 + 双图标按钮
            h("div", { style: D.row },
              // ① 状态点(可点开合):只承担"健康度 + 开合"
              h("button", {
                type: "button", style: D.pill, title: s.title, "aria-expanded": expanded,
                "aria-label": `${s.text || tt("dock_title", "邮箱")} — ${expanded ? tt("dock_collapse", "收起") : tt("dock_expand", "展开")}`,
                onClick: () => setExpanded((v) => !v),
              },
              h("span", { style: { ...D.dot, background: TONE[s.tone] ?? TONE.idle } })),
              // ②③④ 单行状态块组:🔄 监控 | ⏱️ 上次同步 | 📧 分账户未读
              h("div", { style: D.flow },
                h("span", { style: { ...D.blk, ...(blocks.running ? {} : D.blkDim) }, title: "后台自动检测状态" }, blocks.monitor),
                h("span", { style: D.sep }),
                h("span", { style: D.blk, title: syncTitle }, blocks.sync),
                blocks.accounts.length ? [
                  h("span", { key: "sep-acc", style: D.sep }),
                  h("span", { key: "acc", style: D.blk, title: accountsTitle },
                    "📧 账户: ",
                    ...blocks.accounts.flatMap((a, i) => {
                      const seg = h("span", {
                        key: `acc-${a.label}`, style: a.unread > 0 ? D.blkHot : D.blkDim,
                      }, `${a.label} (${a.unread == null ? "?" : a.unread})`);
                      return i === 0 ? [seg] : [h("span", { key: `adot-${i}`, style: D.blkDim }, " · "), seg];
                    })),
                ] : null),
              // 右侧:提示块(有未看 → 高亮) + 同步/展开
              h("div", { style: D.flowRight },
                h("span", {
                  style: { ...D.blk, ...(blocks.hint.unseen > 0 ? D.blkHot : D.blkDim) },
                  title: blocks.hint.unseen > 0 ? "展开面板查看逐封可点选的未看提示" : "展开查看最近邮件/账户明细/未看提示",
                }, blocks.hint.text),
                h("button", {
                  type: "button", style: D.iconBtn, disabled: busy,
                  title: busy ? tt("bar_checking", "检查中…") : tt("dock_check_title", "立刻同步邮箱(真的去连服务器抓一轮)"),
                  "aria-label": busy ? tt("bar_checking", "检查中…") : tt("bar_check", "立刻检查"),
                  onClick: () => { void doCheck(); },
                }, icon("refresh")),
                h("button", {
                  type: "button", style: D.iconBtn, "aria-expanded": expanded,
                  title: expanded ? tt("dock_collapse", "收起") : tt("dock_expand", "展开"),
                  "aria-label": expanded ? tt("dock_collapse", "收起") : tt("dock_expand", "展开"),
                  onClick: () => setExpanded((v) => !v),
                }, icon(expanded ? "chevronDown" : "chevronUp")))),
            // 展开面板:动画包装(maxHeight 0⇄min(38vh,320px)),内容展开才挂载 → 平滑拉出
            h("div", {
              style: { ...D.panelAnim, ...(expanded ? D.panelOpen : D.panelClosed) },
              "aria-hidden": !expanded,
            },
              expanded ? h("div", { style: D.panelInner },
                // ① 面板独有信息(2026-10-31 去重):仅纯在线模式给归档说明;
                //    监控状态/上次同步收起态单行已有,面板不再重复(dockPanelStatusLine 为空数组时不渲染)
                dockPanelStatusLine(view).length
                  ? h("div", { style: D.statusLine, title: dockPanelStatusLine(view).join("  |  ") }, dockPanelStatusLine(view).map((seg, i, arr) =>
                      h("span", { key: i, style: D.statusSeg }, seg + (i < arr.length - 1 ? "  |  " : ""))))
                  : null,
                // ② 账号过滤页签(按账号看最近邮件)
                tabs.length ? h("div", { style: D.tabs, role: "tablist" }, tabs.map((tab) => h("button", {
                  type: "button", role: "tab", "aria-selected": tab.active, key: tab.key || "all",
                  style: { ...D.tab, ...(tab.active ? D.tabOn : {}) },
                  title: `${tab.label}:未读 ${tab.unread} · 共 ${tab.messages}`,
                  onClick: () => { setAccount(tab.key); setHint(""); },
                },
                h("span", { key: "dot", style: { ...D.acctDot, ...(tab.accent ? { background: tab.accent } : { background: "var(--dsw-alias-label-secondary, #9aa4b2)" }) } }),
                h("span", null, tab.label),
                tab.unread > 0 ? h("span", { style: D.badge }, String(tab.unread)) : null))) : null,

                // ③ (已移除,2026-11-29)这里原有一张「多账户 × 多文件夹」网格:与上面的账号页签
                //    信息重复,而且整块不可操作(既不切号也不跳转),用户反馈"红框内容重复却没操控"。
                //    账号维度统一交给 ② 的页签(色点 + 未读徽标),邮件维度交给 ④ 的行。
                rows.length === 0
                ? h("div", { style: { ...D.sub, marginTop: "6px" } },
                    view?.recentUnavailable
                      ? "online 模式不落库:无本地邮件明细(下方「未看提示」即徽标上的新邮件)"
                      : tt("dock_empty", "这个邮箱还没有归档邮件"))
                : h("div", { style: { marginTop: "6px" } }, rows.map((m) => {
                  const key = `${m.account}/${m.folder}/${m.uid}`;
                  const text = mailInsertText(m);
                  const unread = !m.seen;
                  const accent = accountAccent(view, m.account);
                  // 需求 2026-11-29:标为已读要真的写服务器(handler /mark-seen → ImapClient.setSeen),
                  // 成功后就地重拉 /status,徽标、页签数字、行的深浅一起变。
                  const markRead = async (ev) => {
                    ev?.stopPropagation?.();
                    const r = await bridgeCall("/mark-seen", { account: m.account, folder: m.folder, uid: m.uid, seen: true });
                    if (!r?.ok) { setHint(r?.message || "标为已读失败"); return; }
                    const after = await bridgeCall("/status", { limit: DOCK_RECENT_LIMIT, account });
                    if (after.ok) setView(after.value ?? null);
                  };
                  return h("button", {
                    type: "button", key,
                    style: {
                      ...D.mailRow,
                      ...(unread ? D.mailRowUnread : D.mailRowRead),
                      ...(hover === key ? D.mailRowHover : {}),
                      ...(unread && accent ? { color: accent } : {}),
                    },
                    title: `${text}\n${m.snippet ?? ""}\n${tt("dock_insert", "点击把邮件坐标插进输入框")}`,
                    onMouseEnter: () => setHover(key),
                    onMouseLeave: () => setHover((v) => (v === key ? "" : v)),
                    onClick: () => pickMail(m),
                  },
                  h("div", { style: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0 } },
                    h("div", { style: { ...D.subject, flex: "1 1 auto", minWidth: 0, ...(unread ? {} : { fontWeight: "500" }) } }, m.subject || "(无主题)"),
                    // 2026-11-29 需求:带附件的邮件行给一个可点的 📎 —— 单个附件直接打开,
                    // 多个展开一行名字(见下方 attachStrip)。行本身是 <button>,所以用 span+role。
                    m.hasAttachment ? h("span", {
                      role: "button", tabIndex: 0, style: D.attachBadge,
                      title: attachFor === key ? "收起附件与预览" : "展开附件并在面板内预览",
                      onClick: (ev) => void openAttachments(m, ev),
                      onKeyDown: (ev) => { if (ev?.key === "Enter" || ev?.key === " ") { ev.preventDefault?.(); void openAttachments(m, ev); } },
                    }, "📎") : null,
                    // 未读行右侧给一个"标为已读":面板里不点进详情也能把状态写回服务器。
                    // (行本身是 <button>,所以这里用 span + role="button",避免按钮套按钮)
                    unread ? h("span", {
                      role: "button", tabIndex: 0, style: D.markBtn,
                      title: "在服务器上标记为已读(会同步到其他客户端)",
                      onClick: markRead,
                      onKeyDown: (ev) => { if (ev?.key === "Enter" || ev?.key === " ") { ev.preventDefault?.(); void markRead(ev); } },
                    }, "标为已读") : null),
                  attachFor === key && attachList.length
                    ? h("div", { style: D.attachStrip }, attachList.map((a) => h("span", {
                      key: `att-${a.index}`, role: "button", tabIndex: 0,
                      style: { ...D.attachItem, ...(preview && attachFor === key && Number(preview.index) === Number(a.index) ? D.attachItemOn : {}) },
                      title: `${a.name} · ${a.size ? `${(a.size / 1024).toFixed(1)} KB` : "大小未知"} · ${a.contentType ?? ""}`,
                      onClick: (ev) => { ev?.stopPropagation?.(); void showAttachment(m, attachList, a.index); },
                      onKeyDown: (ev) => {
                        if (ev?.key === "Enter" || ev?.key === " ") { ev.preventDefault?.(); ev?.stopPropagation?.(); void showAttachment(m, attachList, a.index); }
                      },
                    }, `📄 ${a.name}`)))
                    : null,
                  h("div", { style: D.sub },
                    `${m.from || "(未知发件人)"} · ${m.dateTs ? new Date(m.dateTs).toLocaleString() : "(无日期)"}`
                    + `${m.hasAttachment ? " · 📎" : ""}${m.importance != null ? ` · 重要度 ${m.importance}` : ""}`,
                    tabs.length
                      ? h("span", { style: { color: accent || "inherit", fontWeight: unread ? 600 : 500 } }, ` · ${m.alias || m.account}`)
                      : null),
                  );
                })),
              noticesBlock(view,
                null, // onAckOne 由 onConsume 接管(带淡出动画);浮层才走直呼路径
                // 选中某封 = 把坐标插进输入框(和 recent 行同一个 pickMail:插入失败自动退回复制)
                (m) => pickMail(m),
                {
                  hover, setHover, acking,
                  // 单条已看(带淡出):先标消费中(行 opacity→0),180ms 后 ack 并重拉 /status,
                  // 徽标/网格/列表一起响应式递减;完成后移出消费集合(失败也移,防卡死)
                  onConsume: (key, id) => {
                    setAcking((prev) => { const next = new Set(prev ?? []); next.add(key); return next; });
                    setTimeout(() => {
                      void (async () => {
                        try {
                          await bridgeCall("/ack", { ids: [id] });
                          const after = await bridgeCall("/status", { limit: DOCK_RECENT_LIMIT, account });
                          if (after.ok) setView(after.value ?? null);
                        } finally {
                          setAcking((prev) => { const next = new Set(prev ?? []); next.delete(key); return next.size ? next : null; });
                        }
                      })();
                    }, 180);
                  },
                  // 全部标记为已看(列表底部右侧按钮)
                  onAckAll: async () => {
                    await bridgeCall("/ack", {});
                    const after = await bridgeCall("/status", { limit: DOCK_RECENT_LIMIT, account });
                    if (after.ok) setView(after.value ?? null);
                  },
                }),
              // 附件内嵌预览(2026-11-30):图片 <img>、PDF/文本/HTML <iframe>,其它类型只给下载。
              preview
                ? h("div", { style: D.previewBox },
                    h("div", { style: D.previewHead },
                      h("span", { style: D.previewName, title: preview.name }, `📄 ${preview.name || "附件"}`),
                      h("span", { style: D.sub }, `${preview.size ? `${(preview.size / 1024).toFixed(1)} KB` : ""}${preview.contentType ? ` · ${preview.contentType}` : ""}`),
                      h("span", {
                        role: "button", tabIndex: 0, style: D.markBtn, title: "下载到本地(浏览器下载目录)",
                        onClick: () => downloadAttachment(preview),
                        onKeyDown: (ev) => { if (ev?.key === "Enter" || ev?.key === " ") { ev.preventDefault?.(); downloadAttachment(preview); } },
                      }, "下载"),
                      h("span", {
                        role: "button", tabIndex: 0, style: D.markBtn, title: "关闭预览",
                        onClick: closePreview,
                        onKeyDown: (ev) => { if (ev?.key === "Enter" || ev?.key === " ") { ev.preventDefault?.(); closePreview(); } },
                      }, "关闭")),
                    preview.busy ? h("div", { style: D.sub }, "读取附件内容…")
                      : preview.error ? h("div", { style: D.err }, preview.error)
                      : preview.kind === "image" ? h("img", { src: preview.url, alt: preview.name || "附件图片", style: D.previewImg })
                      : preview.kind === "other"
                        ? h("div", { style: D.sub }, "这个类型浏览器不能内嵌显示,点上面的「下载」保存后用本地程序打开。")
                        : h("iframe", {
                            src: preview.url, style: D.previewFrame, title: preview.name || "附件预览",
                            // HTML 附件当文档看,不给脚本权限(下载下来的邮件附件不该跑 JS)
                            sandbox: preview.kind === "html" ? "" : undefined,
                          }))
                : null,
              hint ? h("div", { style: D.hint }, hint) : null,
              error && !error.silent ? h("div", { style: D.err }, String(error.message ?? error.code ?? "读取失败")) : null)
              : null)));
      }

      function MailboxSettingsCard(props) {
        const { t, view, form } = props;
        const tt = (key, fallback) => {
          try { return t ? t(key) : (DICT.zh[key] ?? fallback ?? key); } catch { return fallback ?? key; }
        };
        if (view === "summary") return h("span", null, tt("summary", "Mailbox runtime settings"));

        const pageState = form?.state ?? {};
        const [live, setLive] = React.useState(null);       // 自己读到的权威视图
        const [draft, setDraft] = React.useState({});
        const [message, setMessage] = React.useState("");
        const [error, setError] = React.useState("");
        const [busy, setBusy] = React.useState(false);
        const [showRaw, setShowRaw] = React.useState(false);
        // 账号管理:列表 / 添加表单 / 认证进行中
        const [accountsList, setAccountsList] = React.useState([]);
        const [accountDraft, setAccountDraft] = React.useState({});
        const [authPending, setAuthPending] = React.useState(null);   // {email, alias} 正在等待完成认证
        const [accountBusy, setAccountBusy] = React.useState(false);
        const [accountMessage, setAccountMessage] = React.useState("");
        const [accountError, setAccountError] = React.useState("");
        // 添加表单的高级选项(IMAP/SMTP 端点):默认收起 —— 授权走设备码流,端点保持默认即可
        const [showAdvanced, setShowAdvanced] = React.useState(false);
        // 连接与同步状态(2026-11-30):/status 的快照,配置卡顶部那块"链路健康"用它
        const [statusView, setStatusView] = React.useState(null);
        // 通道自测(2026-11-30):「发测试消息」的结果就地显示,不弹窗、不写进 save 状态
        const [testResult, setTestResult] = React.useState(null);
        // 移植(ui-design/MailboxSettings.jsx):高级策略折叠 / 添加·编辑 Modal / Tag 输入草稿
        const [advOpen, setAdvOpen] = React.useState(false);            // ▶ 展开高级策略配置
        const [modal, setModal] = React.useState(null);                 // null | {editing, needAuth}
        const [tagText, setTagText] = React.useState({});               // 关键词 Tag 输入框的临时文本
        const [folderZoneOpen, setFolderZoneOpen] = React.useState(true); // 自定义同步文件夹展开区
        // dsh-im 的真实候选(走 /api/mailbox/targets 回环桥)—— botId/targetId 改成可选,堵住"填错字段"
        const [cand, setCand] = React.useState(null);
        const [candNote, setCandNote] = React.useState("");
        // 监控文件夹多选(2026-10-30):「从服务器读取」真连 IMAP 拉文件夹名(/folders 桥)。
        // 形如 {email, folders: string[]|null, note} —— folders=null 表示没读到(退回手输文本框)。
        const [folderOpts, setFolderOpts] = React.useState(null);
        const [folderLoading, setFolderLoading] = React.useState(false);
        const loadFolderOpts = React.useCallback(async (email) => {
          const acct = String(email ?? "").trim();
          if (!acct) { setFolderOpts({ email: "", folders: null, note: "先填邮箱地址" }); return; }
          setFolderLoading(true);
          try {
            const r = await bridgeCall("/folders", { account: acct });
            if (r?.ok && Array.isArray(r.value?.folders)) {
              setFolderOpts({ email: acct, folders: dedupeFoldersCase(r.value.folders), note: "" });
              setFolderZoneOpen(true);   // 读到了就原地展开勾选区(参考实现 FolderPicker 的行为)
            }
            else setFolderOpts({ email: acct, folders: null, note: r?.silent ? "宿主没挂邮件桥" : (r?.message ?? r?.code ?? "读取失败") });
          } finally { setFolderLoading(false); }
        }, []);

        const currentValue = live?.value ?? pageState.value;
        const runtimeValue = resolveRuntimeSection(currentValue);
        const revision = live?.revision ?? pageState.revision;
        const writable = isWritable(live, pageState);

        const refresh = React.useCallback(async () => {
          if (!remoteSettings) return;
          const read = await readNamespaceView(remoteSettings, SETTINGS_NAMESPACE);
          if (read.ok) setLive(read.view);
          else setError(read.message);
        }, []);

        React.useEffect(() => { void refresh(); }, [refresh]);
        React.useEffect(() => { void refresh(); }, [pageState.revision, refresh]);

        /** 拉 dsh-im 候选(机器人与投递目标)。失败时只提示,不影响手填。 */
        const loadCandidates = React.useCallback(async () => {
          setCandNote("读取候选…");
          const r = await bridgeCall("/targets", {});
          if (r?.ok && r.value) {
            setCand(r.value);
            const n = r.value.targets?.length ?? 0;
            setCandNote(n ? "" : (r.value.bots?.length
              ? "机器人已接入,但**还没有投递目标** —— 到 设置 → IM机器人 → 该机器人 →「投递设置」→「新建目标」,从已聊过的会话里建一个,再点刷新"
              : "dsh-im 里还没接入机器人(到 设置 → IM机器人 接入)"));
          } else {
            setCand(null);
            setCandNote(r?.silent ? "拿不到候选(宿主没挂邮件桥)" : (r?.message ?? r?.code ?? "读取候选失败"));
          }
        }, []);
        React.useEffect(() => { void loadCandidates(); }, [loadCandidates]);

        // ============== 账号管理:免重启添加/删除账号 + OAuth2 认证 ==============

        /** 拉账号列表(带 token 授权状态)。返回账号数组,供保存后判断"是否已完成授权"。 */
        const fetchAccounts = React.useCallback(async () => {
          const r = await bridgeCall("/accounts", {});
          if (r?.ok && r.value) {
            const list = r.value.accounts ?? [];
            setAccountsList(list);
            setAccountError("");
            return list;
          }
          setAccountsList([]);
          setAccountError(r?.silent ? tt("account_fetch_failed", "获取账号列表失败:") + " (宿主没挂邮件桥)"
            : (r?.message ?? r?.code ?? tt("account_fetch_failed", "获取账号列表失败:")));
          return [];
        }, []);

        React.useEffect(() => { void fetchAccounts(); }, [fetchAccounts]);

        /** 拉一次桥状态(watcher / 每账户同步健康 / IM 通道)。失败不打扰:状态卡只是辅助信息。 */
        const fetchStatus = React.useCallback(async () => {
          try {
            const r = await bridgeCall("/status", { limit: 0 });
            setStatusView(r?.ok && r.value ? r.value : null);
          } catch { setStatusView(null); }
        }, []);

        React.useEffect(() => { void fetchStatus(); }, [fetchStatus]);

        /** 添加/更新账号:POST /api/mailbox/accounts  action=put。 */
        const handleAddAccount = async () => {
          if (!writable || accountBusy) return;
          const email = String(accountDraft.email ?? "").trim();
          if (!email) { setAccountError(tt("account_add_failed", "添加账号失败:") + " 邮箱地址不能为空"); return; }
          setAccountBusy(true); setAccountError(""); setAccountMessage("");
          const body = {
            action: "put",
            email,
            alias: String(accountDraft.alias ?? "").trim() || email,
            imapHost: String(accountDraft.imapHost ?? "outlook.office365.com").trim() || "outlook.office365.com",
            imapPort: Number(accountDraft.imapPort ?? 993) || 993,
            smtpHost: String(accountDraft.smtpHost ?? "smtp-mail.outlook.com").trim() || "smtp-mail.outlook.com",
            smtpPort: Number(accountDraft.smtpPort ?? 587) || 587,
            defaultFolder: String(accountDraft.defaultFolder ?? "INBOX").trim() || "INBOX",
          };
          // 监控文件夹(2026-10-30):勾选列表模式 = 数组直传(含空数组=明确清空→回默认文件夹);
          // 文本框模式(没读到列表) = 逗号/中文逗号分隔;留空 = 不传 → 后端沿用该账号已配置的范围
          if (Array.isArray(accountDraft.folders)) {
            // 勾选列表模式:数组直传(含空数组=明确清空→回默认文件夹);先按大小写不敏感去重
            body.folders = dedupeFoldersCase(accountDraft.folders);
          } else {
            // 文本框模式(没读到列表) = 逗号/中文逗号分隔;留空 = 不传 → 后端沿用该账号已配置的范围
            const folders = dedupeFoldersCase(String(accountDraft.folders ?? "").split(/[,，]/));
            if (folders.length) body.folders = folders;   // 非空才放(空 = 沿用/默认,后端语义)
          }
          try {
            const r = await bridgeCall("/accounts", body);
            if (r?.ok) {
              // 旧文案 bug:成功分支曾以「添加账号失败:」开头(account_add_failed),
              // 添加成功也显示成失败 —— 与 DEFAULT_SCOPES 崩溃叠加,用户完全没法判断(2026-10-17 真机反馈)
              const list = await fetchAccounts();
              const authorized = !!list.find((a) => a.email === email)?.authorized;
              setAccountMessage(authorized
                ? tt("account_saved", "已保存(免重启)。")
                : tt("account_added", "已保存(免重启),请完成 OAuth2 授权。"));
              if (authorized) {
                // 已授权:收尾关 Modal(参考实现 onSave → onClose)
                setAccountDraft({});
                setModal(null);
                setFolderOpts(null);
                setShowAdvanced(false);
              } else {
                // 已保存但未授权:Modal 留着,顶部亮横幅 + 「立即授权」呼吸按钮强引导
                setModal((m) => (m ? { ...m, needAuth: true } : m));
              }
            } else {
              setAccountError(tt("account_add_failed", "添加账号失败:") + " " + (r?.message ?? r?.code ?? "未知错误"));
            }
          } catch (e) {
            setAccountError(tt("account_add_failed", "添加账号失败:") + " " + String(e?.message ?? e));
          } finally {
            setAccountBusy(false);
          }
        };

        /** 发起设备码流:POST /api/mailbox/auth/device。 */
        const handleAuthDevice = async (email) => {
          setAccountBusy(true); setAccountError(""); setAccountMessage("");
          try {
            const r = await bridgeCall("/auth/device", { email });
            if (r?.ok) {
              setAuthPending({ email, alias: accountsList.find((a) => a.email === email)?.alias ?? email, userCode: r.userCode, verificationUri: r.verificationUri });
              setAccountMessage(tt("account_auth_started", "设备码流已启动:")
                + `\n1. 打开 ${r.verificationUri}\n2. 输入验证码 ${r.userCode}\n3. 完成后点「完成认证」`);
            } else {
              setAccountError(tt("account_auth_failed", "认证失败:") + " " + (r?.message ?? r?.code ?? "未知错误"));
            }
          } catch (e) {
            setAccountError(tt("account_auth_failed", "认证失败:") + " " + String(e?.message ?? e));
          } finally {
            setAccountBusy(false);
          }
        };

        /** 完成认证:POST /api/mailbox/auth/complete。 */
        const handleAuthComplete = async (email) => {
          setAccountBusy(true); setAccountError(""); setAccountMessage("");
          try {
            const r = await bridgeCall("/auth/complete", { email });
            if (r?.ok) {
              setAccountMessage(tt("account_auth_done", "授权成功,token 已保存。"));
              setAuthPending(null);
              await fetchAccounts();
            } else {
              setAccountError(tt("account_auth_failed", "认证失败:") + " " + (r?.message ?? r?.code ?? "未知错误"));
            }
          } catch (e) {
            setAccountError(tt("account_auth_failed", "认证失败:") + " " + String(e?.message ?? e));
          } finally {
            setAccountBusy(false);
          }
        };

        /** 删除账号:DELETE /api/mailbox/accounts。 */
        const handleDeleteAccount = async (email) => {
          if (!window.confirm(`${tt("account_confirm_delete", "确定要删除账号")} ${email}?`)) return;
          setAccountBusy(true); setAccountError(""); setAccountMessage("");
          try {
            const r = await bridgeCall("/accounts", { action: "delete", email }, "DELETE");
            if (r?.ok) {
              setAccountMessage("已删除(免重启生效)。");
              await fetchAccounts();
            } else {
              setAccountError(tt("account_delete_failed", "删除账号失败:") + " " + (r?.message ?? r?.code ?? "未知错误"));
            }
          } catch (e) {
            setAccountError(tt("account_delete_failed", "删除账号失败:") + " " + String(e?.message ?? e));
          } finally {
            setAccountBusy(false);
          }
        };

        /** 重置水位回填历史(2026-10-31):POST /api/mailbox/resync。
         *  让本地归档与邮箱内容保持一致 —— 下一轮轮询起分批抓全部历史(≤重置时刻
         *  水位的邮件只入库不通知,不会灌爆通知)。幂等,随时可再点。 */
        const handleResyncAccount = async (email) => {
          if (!window.confirm(`${tt("account_confirm_resync", "回填该账户监控文件夹的全部历史邮件?(下一轮轮询开始,分多轮补完)")} (${email})`)) return;
          setAccountBusy(true); setAccountError(""); setAccountMessage("");
          try {
            const r = await bridgeCall("/resync", { account: email });
            if (!r?.ok) throw new Error(r?.message ?? r?.code ?? "未知错误");
            const n = r.value?.reset?.length ?? 0;
            setAccountMessage(n > 0
              ? tt("account_resync_done", "已重置水位,下一轮起回填历史(≤重置时刻水位的邮件只入库不通知)…")
              : "该账户还没有已跟踪的文件夹(watcher 跑过一轮后再来),无需回填。");
          } catch (e) {
            setAccountError(tt("account_resync_failed", "重置水位失败:") + " " + String(e?.message ?? e));
          } finally {
            setAccountBusy(false);
          }
        };

        // revision 变化 ⇒ 只补"用户没编辑过"的字段,绝不覆盖草稿
        React.useEffect(() => {
          const patch = {};
          for (const field of FIELDS) {
            const key = keyOf(field);
            if (Object.hasOwn(draft, key)) continue;
            const current = getIn(runtimeValue, field.path);
            if (current !== undefined) patch[key] = Array.isArray(current) ? current.join(", ") : current;
          }
          if (Object.keys(patch).length) setDraft((prev) => ({ ...patch, ...prev }));
        }, [revision, currentValue]);

        const onSave = async () => {
          if (!writable || busy) return;
          const ops = buildOps(draft, runtimeValue);
          if (ops.length === 0) { setMessage(tt("nochange", "no changes")); setError(""); return; }
          setBusy(true); setError("");
          try {
            // 优先直连 RPC(权威 revision + 真实错误);没有该服务时才退回页面的 form
            const result = remoteSettings
              ? await saveViaRemote(remoteSettings, SETTINGS_NAMESPACE, ops)
              : await saveWithRetry(form, ops, pageState.revision);
            if (!result.accepted) {
              setMessage(tt("conflict", "refused"));
              setError(`${result.reason}${result.firstReason ? `\n第一次: ${result.firstReason}` : ""}`);
            } else {
              setMessage(result.attempts === 2 ? tt("retried", "saved after retry") : tt("saved", "saved"));
              setDraft({});
              await refresh();
            }
          } catch (e) {
            setMessage(tt("conflict", "refused"));
            setError(String((e && e.message) || e));
          } finally {
            setBusy(false);
          }
        };

        // ── 移植:展示层控件(值全部落在 draft 平键上,buildOps/coerce 语义不变) ──────
        const disp = (key) => {
          const field = FIELDS.find((f) => keyOf(f) === key);
          const raw = Object.hasOwn(draft, key) ? draft[key] : getIn(runtimeValue, key.split("."));
          return field?.type === "list" && Array.isArray(raw) ? raw.join(", ") : String(raw ?? "");
        };
        const gv = (key, fb = "") => (Object.hasOwn(draft, key) ? draft[key] : (getIn(runtimeValue, key.split(".")) ?? fb));
        const sv = (key, val) => setDraft((prev) => ({ ...prev, [key]: val }));
        /** ⓘ 技术释义收容所:黑话一律不进常驻 DOM(hover title)。 */
        const info = (text) => (text ? h("span", { style: M.info, title: text, "aria-label": "说明" }, "i") : null);
        const boolLabel = (key, text) => h("label", { style: { display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "12px" } },
          boolCtl(key), text);

        const numCtl = (key, opts = {}) => h("input", {
          type: "number", disabled: !writable || busy,
          min: opts.min, max: opts.max, placeholder: opts.placeholder ?? "",
          value: String(gv(key, "")), style: { width: opts.width ?? "7em" },
          onChange: (e) => sv(key, e.target.value),
        });
        /** 字节字段的 MB 输入(附件上限这类"填字节数"太反人类):显示 MB,回写字节。 */
        const mbCtl = (key, opts = {}) => {
          const bytes = Number(gv(key, 0));
          const mb = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / (1024 * 1024)) : 0;
          return h("input", {
            type: "number", disabled: !writable || busy, min: 0, max: opts.max ?? 1024,
            value: String(mb), style: { width: opts.width ?? "7em" },
            onChange: (e) => sv(key, Math.max(0, Math.round(Number(e.target.value) || 0)) * 1024 * 1024),
          });
        };
        const textCtl = (key, opts = {}) => h("input", {
          type: "text", disabled: !writable || busy, placeholder: opts.placeholder ?? "",
          value: disp(key), style: { width: opts.width ?? "16em" },
          onChange: (e) => sv(key, e.target.value),
        });
        const boolCtl = (key) => h("input", {
          type: "checkbox", disabled: !writable || busy, checked: gv(key) === true,
          onChange: (e) => sv(key, e.target.checked),
        });
        const timeCtl = (key) => h("input", {
          type: "time", step: 300, disabled: !writable || busy, value: hhmm(disp(key)),
          onChange: (e) => sv(key, e.target.value),
        });
        const selectCtl = (key, options) => h("select", {
          disabled: !writable || busy, value: String(gv(key, "")),
          onChange: (e) => sv(key, e.target.value),
        }, options.map((o) => h("option", { key: o.value, value: o.value }, o.label)));

        /** 关键词 Tag 输入:UI 内是 Tag 数组(回车加/✕删),提交仍是逗号串(list 语义不变)。 */
        const tagCtl = (key, placeholder) => {
          const tags = splitKeywords(disp(key));
          const inputText = tagText[key] ?? "";
          const commit = () => {
            const word = inputText.trim().replace(/,/g, "");
            setTagText((p) => ({ ...p, [key]: "" }));
            if (!word || tags.includes(word)) return;
            sv(key, [...tags, word].join(","));
          };
          return h("span", { style: { display: "inline-flex", flexWrap: "wrap", gap: "4px", alignItems: "center" } },
            tags.map((tg) => h("span", { key: tg, style: M.chip }, tg,
              h("button", {
                type: "button", style: M.chipX, title: "移除", disabled: !writable || busy,
                onClick: () => sv(key, tags.filter((x) => x !== tg).join(",")),
              }, "✕"))),
            h("input", {
              type: "text", disabled: !writable || busy, value: inputText,
              placeholder, style: { width: "12em", fontSize: "12px" },
              onChange: (e) => setTagText((p) => ({ ...p, [key]: e.target.value })),
              onKeyDown: (e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } },
            }),
            h("button", { type: "button", style: B.btn, disabled: !writable || busy, onClick: commit }, "添加"));
        };

        /** botId:有候选 → 下拉(代替文本框,不再两套同时出现);没有 → 退回文本框。 */
        const botCtl = () => {
          const curBotId = disp("notify.botId");
          if (!cand?.bots?.length) {
            return h("input", {
              type: "text", disabled: !writable || busy, value: curBotId,
              placeholder: "(留空 = 自动发现)", style: { width: "18em" },
              onChange: (e) => sv("notify.botId", e.target.value),
            });
          }
          const matched = cand.bots.some((b) => b.botId === curBotId);
          return h("select", {
            disabled: !writable || busy, value: matched ? curBotId : "",
            onChange: (e) => setDraft((prev) => ({ ...prev, "notify.botId": e.target.value, "notify.targetId": "" })),
          }, [
            h("option", { key: "_auto", value: "" }, "(留空 = 自动发现)"),
            ...cand.bots.map((b) => h("option", {
              key: b.botId, value: b.botId,
            }, `${b.botId}${b.name ? ` · ${b.name}` : ""}${b.username ? ` (@${String(b.username).replace(/^@/, "")})` : ""}`)),
            // 当前值不在候选里(可能是手填/旧的):保留为一个选项,用户能看到并改掉
            ...(matched || !curBotId ? [] : [h("option", { key: "_current", value: curBotId }, `${curBotId} (不在候选列表)`)]),
          ]);
        };
        /** targetId:同上;候选按当前 botId 过滤。 */
        const targetCtl = () => {
          const botIdNow = Object.hasOwn(draft, "notify.botId") ? draft["notify.botId"] : getIn(runtimeValue, ["notify", "botId"]);
          const forBot = (cand?.targets ?? []).filter((x) => !botIdNow || x.botId === botIdNow);
          const curTargetId = disp("notify.targetId");
          if (!(cand?.targets?.length)) {
            return h("input", {
              type: "text", disabled: !writable || busy, value: curTargetId,
              placeholder: "(留空 = 自动发现)", style: { width: "18em" },
              onChange: (e) => sv("notify.targetId", e.target.value),
            });
          }
          const matched = forBot.some((x) => x.targetId === curTargetId);
          return h("select", {
            disabled: !writable || busy, value: matched ? curTargetId : "",
            onChange: (e) => sv("notify.targetId", e.target.value),
          }, [
            h("option", { key: "_auto", value: "" }, forBot.length ? "(选择目标)" : "(该机器人还没有投递目标)"),
            ...forBot.map((x) => h("option", {
              key: `${x.botId}/${x.targetId}`, value: x.targetId,
            }, `${x.targetId}${x.name ? ` · ${x.name}` : ""}${x.kind ? ` (${x.kind})` : ""}`)),
            ...(matched || !curTargetId ? [] : [h("option", { key: "_current", value: curTargetId }, `${curTargetId} (不在候选列表)`)]),
          ]);
        };

        /** Modal 开合(添加/编辑账号抽离出主信息流;编辑时邮箱主键只读)。 */
        const openAdd = () => { setAccountDraft(seedAccountDraft(null)); setModal({ editing: null, needAuth: false }); };
        const openEdit = (a) => { setAccountDraft(seedAccountDraft(a)); setModal({ editing: a, needAuth: false }); };
        const closeModal = () => { setModal(null); setAccountDraft({}); setFolderOpts(null); setShowAdvanced(false); };

        /** 设备码流指引横幅:Modal 打开时画在 Modal 里,否则画在账号卡里(同一个节点两处择一)。 */
        const authBanner = authPending ? h("div", { style: { margin: "8px 0", padding: "8px 10px", background: "rgba(59,130,246,0.1)", borderRadius: "6px" } },
          h("div", { style: { fontSize: "12px", marginBottom: "4px" } }, `${tt("account_auth_started", "设备码流已启动:")} ${authPending.email}`),
          // 2026-10-23 修复:横幅此前只写「打开验证链接」却不给链接和验证码。现在链接可点、验证码常显。
          h("div", { style: { fontSize: "12px", marginBottom: "2px" } },
            "1. 打开验证链接 ",
            h("a", {
              href: authPending.verificationUri ?? "https://www.microsoft.com/link",
              target: "_blank", rel: "noopener noreferrer",
              style: { textDecoration: "underline", wordBreak: "break-all" },
            }, authPending.verificationUri ?? "https://www.microsoft.com/link")),
          h("div", { style: { fontSize: "12px", marginBottom: "2px" } },
            "2. 输入微软验证码 ",
            h("span", { style: { fontFamily: "monospace", fontSize: "13px", fontWeight: 600, letterSpacing: "1px", userSelect: "all" } }, authPending.userCode ?? "?")),
          h("div", { style: { fontSize: "12px" } }, "3. 完成后点下方「完成认证」"),
          h("div", { style: S.actions, marginTop: "4px" },
            h("button", {
              type: "button",
              disabled: accountBusy,
              onClick: () => void handleAuthComplete(authPending.email),
            }, tt("btn_auth", "完成认证")),
            h("button", {
              type: "button",
              onClick: () => setAuthPending(null),
            }, tt("revert", "取消")),
            accountMessage ? h("span", { style: { ...S.msg, marginLeft: "8px" } }, accountMessage) : null
          )) : null;

        // ============== 移植:卡片化设置树(参考 ui-design/MailboxSettings.jsx,antd → h()) ==============
        const rowOf = (label, control, key, hint) => h("div", { key, style: M.row },
          h("label", { style: M.rowLabel }, label), control,
          hint ? h("div", { style: S.hint }, hint) : null);

        const notifyCard = h("div", { style: M.card },
          h("div", { style: M.cardHead },
            h("span", { style: M.cardTitle }, "📬 通知与消息投递"),
            h("button", { type: "button", style: B.btn, onClick: () => { void loadCandidates(); }, title: "拉取 dsh-im 机器人/投递目标候选" }, "刷新候选")),
          rowOf("投递机器人", botCtl(), "notify.botId", candNote || undefined),
          rowOf("投递目标", targetCtl(), "notify.targetId"),
          rowOf("通知", boolLabel("notify.enabled", "开启邮件通知"), "notify.enabled"),
          rowOf("重要性阈值", h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            numCtl("notify.importanceThreshold", { min: 0, max: 100, width: "6em" }),
            h("span", { style: M.muted }, `${String(gv("notify.importanceThreshold", 0))} / 100`, info("0=全部通知;数字越大,只有越重要的邮件才打扰你"))), "notify.importanceThreshold"),
          rowOf("节流间隔", h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            numCtl("notify.batch", { min: 1, max: 50, width: "6em" }),
            h("span", { style: M.muted }, "分钟内最多提醒一次", info("同一账号短时间来了一堆邮件时,合并成一条提醒"))), "notify.batch"),
          rowOf("验证码", boolLabel("includeCodes", "推送里直接给出验证码"), "notify.includeCodes", "关掉后推送里不再出现 🔑 验证码(含验证码的邮件仍会马上提醒)"),
          rowOf("每日汇总", boolLabel("dailyDigest.enabled", "每天早上发一封汇总"), "dailyDigest.enabled"),
          rowOf("汇总时间", timeCtl("dailyDigest.at"), "dailyDigest.at", "HH:MM(本地时区)"),
          rowOf("免打扰时段", textCtl("notify.quietHours", { width: "12em", placeholder: "23:00-07:30" }), "notify.quietHours", "该时段只记录不推送(格式 起-止)"));

        const advNotify = h("div", { style: M.subcard },
          h("div", { style: M.subcardTitle }, "通知策略"),
          rowOf("通知渠道", selectCtl("notify.channel", [
            { value: "auto", label: "自动选择(推荐)" },
            { value: "im", label: "仅即时消息" },
            { value: "local", label: "仅本地记录" },
          ]), "notify.channel"),
          rowOf("过滤:跳过关键词", tagCtl("filter.skip", "输入关键词回车添加"), "filter.skip", "标题或正文命中就不提醒"),
          rowOf("过滤:只看关键词", tagCtl("filter.only", "输入关键词回车添加"), "filter.only", "只提醒命中的邮件(留空=不过滤)"));

        const advWatcher = h("div", { style: M.subcard },
          h("div", { style: M.subcardTitle }, "后台检测"),
          rowOf("自动监控", boolLabel("watcher.enabled", "后台定时检查新邮件"), "watcher.enabled"),
          rowOf("轮询间隔", h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            numCtl("watcher.pollIntervalSeconds", { min: 5, max: 3600, width: "8em" }),
            h("span", { style: M.muted }, "秒")), "watcher.pollIntervalSeconds"));

        const advArchive = h("div", { style: M.subcard },
          h("div", { style: M.subcardTitle }, "归档与保留"),
          rowOf("归档模式", selectCtl("archive.mode", [
            { value: "online", label: "仅计数,不存正文(纯在线)" },
            { value: "metadata", label: "存元数据与摘要" },
            { value: "full", label: "全量(本地落库)" },
          ]), "archive.mode"),
          rowOf("正文快照", boolLabel("archive.snippet", "归档时保存正文开头片段"), "archive.snippet", "「存元数据与摘要 / 全量」模式生效"),
          rowOf("保留天数", numCtl("archive.retentionDays", { min: 1, max: 3650, width: "8em" }), "archive.retentionDays", "0 = 永久保留"),
          rowOf("库容量上限", h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            numCtl("archive.maxBytes", { min: 0, max: 1073741824, width: "12em" }),
            h("span", { style: M.muted }, "字节", info("0 = 不限;非 0 时超过该体积自动清理最旧的原文"))), "archive.maxBytes"),
          rowOf("元数据维护", numCtl("archive.maintenanceDays", { min: 0, max: 3650, width: "8em" }), "archive.maintenanceDays", "服务器上早已没有的邮件、陈年通知超过这么多天就清掉(连带索引),0 = 不清"));

        // 2026-11-30「可配置参数搬进配置页」:收发与内容(两项热生效)+ 只能重启生效的开关(只读回显)
        const ro = statusView?.readonly ?? {};
        const advMail = h("div", { style: M.subcard },
          h("div", { style: M.subcardTitle }, "收发与内容"),
          rowOf("正文截断", h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            numCtl("mail.bodyLimit", { min: 200, max: 20000, width: "8em" }),
            h("span", { style: M.muted }, "字符", info("读信时正文最多显示多少字符;默认 4000。改完下一次读信就生效"))), "mail.bodyLimit"),
          rowOf("附件落盘上限", h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            mbCtl("mail.attachMaxBytes", { max: 1024 }),
            h("span", { style: M.muted }, "MB", info("单封邮件附件落盘上限(0 = 不限);超出的附件跳过并提示,已在面板预览的 10 MB 上限另算"))), "mail.attachMaxBytes"),
          rowOf("写工具开关", h("span", { style: M.muted }, ro.writeEnabled
            ? "已开启(只读:改部署层 write.enabled 后重启)"
            : "未开启(只读:改部署层 write.enabled 后重启)"), "readonly.write"),
          rowOf("LLM 语义", h("span", { style: M.muted }, (ro.llmSummary || ro.llmSemantic)
            ? `摘要 ${ro.llmSummary ? "开" : "关"} · 语义标签 ${ro.llmSemantic ? "开" : "关"}(宿主配置页改,重启生效)`
            : "全关(零外送;宿主配置页开启后重启生效)"), "readonly.llm"));

        const advancedCard = h("div", { style: M.card },
          h("div", { style: { ...M.cardHead, cursor: "pointer" }, onClick: () => setAdvOpen((v) => !v) },
            h("span", { style: M.cardTitle }, "▶ 高级策略"),
            h("span", { style: M.muted }, advOpen ? "收起" : "展开")),
          advOpen ? h("div", null, advNotify, advWatcher, advArchive, advMail) : null);

        // ── 🔗 连接与同步状态(2026-11-30):把"链路到底通不通"搬到配置页,不再只能翻日志 ──
        const statusHealth = Array.isArray(statusView?.health) ? statusView.health : [];
        const statusWs = statusView?.watcher ?? null;
        const authRowOf = (email) => accountsList.find((a) => String(a.email) === String(email)) ?? null;
        const authText = (a) => {
          if (!a) return "账号不在配置里";
          if (!a.authorized) return "未授权(点下方账户卡的「立即授权」)";
          const m = Math.round(Number(a.remainSeconds ?? 0) / 60);
          return m > 0 ? `已授权(令牌约剩 ${m} 分钟)` : "已授权";
        };
        // 体检清单(2026-11-30):把「为什么收不到信 / 发不出通知」拆成可执行的几条。
        // 只报能修的问题,并按"修它的地方"给提示 —— 不堆无关信息。
        const issues = [];
        if (typeof window !== "undefined") { /* 浏览器侧永远成立,留着给 SSR 兜底 */ }
        if (!statusView) {
          issues.push({ key: "no-bridge", text: "宿主没挂邮件桥:面板状态未知(工具面仍可用),重启 DSH 后回来刷新。", fix: "重启 DSH" });
        } else {
          if (accountsList.length === 0) issues.push({ key: "no-account", text: "还没有绑定邮箱账户。", fix: "点下方「添加邮箱账户」" });
          const unauth = accountsList.filter((a) => !a.authorized);
          if (unauth.length) {
            issues.push({ key: "unauth", text: `${unauth.length} 个账号未完成授权(${unauth.map((a) => a.alias || a.email).join("、")}),收不到新邮件。`, fix: "点账户卡的「立即授权」" });
          }
          const ch = String(gv("notify.channel", "auto") ?? "auto");
          if (ch !== "local" && statusView.notify && statusView.notify.targetReady === false) {
            issues.push({ key: "im", text: `通知通道没配好(方式=${ch || "auto"},但没有可投递的 bot/target)。`, fix: "在本卡「通知与消息投递」里选目标,或去 设置 → IM机器人 接入" });
          }
          if (statusWs && !statusWs.running) {
            issues.push({ key: "watcher", text: `后台检查没在跑:${statusWs.reason || "未知原因"}`, fix: statusWs.reason?.includes("开关") ? "把「后台检查」打开并保存" : "重启 DSH,或关掉另一个占着归档的窗口" });
          }
          const bad = statusHealth.filter((x) => x.health === "auth-error" || x.health === "error");
          if (bad.length) {
            issues.push({ key: "bad", text: `${bad.length} 个文件夹同步失败(最近错误:${String(bad[0].lastError || "未知").slice(0, 80)})。`, fix: bad[0].health === "auth-error" ? "重新授权该账号" : "看一眼「最近一次错误」,按提示处理" });
          }
          if (statusView.settingsTarget === "file") {
            issues.push({ key: "settings", text: "宿主配置页不可写,改动只落在 settings.json(本插件照常生效)。", fix: "如需宿主托管,检查 DSH 版本/权限" });
          }
        }
        const testChannel = async () => {
          setTestResult({ ok: null, text: "发送中…" });
          try {
            const r = await bridgeCall("/notify-test", {});
            if (r?.ok && r.value) {
              setTestResult({ ok: r.value.ok === true, text: r.value.message || (r.value.ok ? "已发送" : "未发送") });
            } else {
              setTestResult({ ok: false, text: `${r?.message ?? "测试失败"}${r?.code ? `(${r.code})` : ""}` });
            }
          } catch (e) {
            setTestResult({ ok: false, text: `测试失败:${e?.message ?? e}` });
          }
        };
        const statusCard = h("div", { style: M.card },
          h("div", { style: M.cardHead },
            h("span", { style: M.cardTitle }, "🔗 连接与同步状态"),
            h("button", {
              type: "button", style: { ...M.chipX, width: "auto", padding: "0 8px" },
              disabled: busy || accountBusy || testResult?.text === "发送中…",
              title: "往当前通知渠道发一条测试消息(和 mailbox_notify action=test 同一条路径)",
              onClick: () => void testChannel(),
            }, "发测试消息"),
            h("button", {
              type: "button", style: { ...M.chipX, width: "auto", padding: "0 8px" },
              disabled: busy || accountBusy,
              title: "立刻让后台抓一轮(和浮动栏的「立刻检查」是同一个动作)",
              onClick: async () => {
                try { await bridgeCall("/check", {}); } catch { /* 桥没挂就算了,下面重拉会显示状态未知 */ }
                await fetchStatus(); await fetchAccounts();
              },
            }, "立刻检查")),
          testResult
            ? h("div", {
                style: {
                  fontSize: "12px", padding: "4px 8px", marginBottom: "6px", borderRadius: "6px",
                  background: testResult.ok === true ? "rgba(34,197,94,0.12)" : testResult.ok === false ? "rgba(192,57,43,0.10)" : "rgba(0,0,0,0.05)",
                  color: testResult.ok === true ? "#15803d" : testResult.ok === false ? "#c0392b" : "inherit",
                },
              }, `${testResult.ok === true ? "✅" : testResult.ok === false ? "⚠️" : "…"} ${testResult.text}`)
            : null,
          issues.length
            ? h("div", { style: { marginBottom: "8px" } },
                issues.map((it) => h("div", { key: `is-${it.key}`, style: { fontSize: "12px", padding: "2px 0", display: "flex", gap: "8px" } },
                  h("span", { style: { color: "#c0392b" } }, "⛔"),
                  h("span", { style: { flex: "1", minWidth: "0" } }, it.text),
                  h("span", { style: { opacity: 0.7, whiteSpace: "nowrap" } }, `→ ${it.fix}`))))
            : h("div", { style: { fontSize: "12px", color: "#15803d", marginBottom: "8px" } }, "✅ 体检通过:账号、通道、后台检查都没发现问题"),
          !statusView
            ? h("div", { style: M.muted }, "宿主没挂邮件桥或还没起来 —— 状态未知(工具面仍可用)")
            : h("div", null,
              h("div", { style: { fontSize: "12px", display: "flex", gap: "10px", flexWrap: "wrap", marginBottom: "6px" } },
                h("span", null, statusWs
                  ? (statusWs.running ? `后台检查:运行中(每 ${statusWs.pollIntervalSeconds ?? "?"} 秒)` : `后台检查:${statusWs.reason || "未运行"}`)
                  : "后台检查:未知"),
                h("span", null, `通知通道:${statusView.notify?.targetReady ? "就绪" : "未就绪"}`),
                h("span", null, `归档模式:${statusView.archiveMode ?? "?"}`)),
              statusHealth.length === 0
                ? h("div", { style: M.muted }, "还没有同步记录(等第一轮抓取,或点上面的「立刻检查」)")
                : statusHealth.map((x) => {
                    const a = authRowOf(x.account);
                    const bad = x.health === "auth-error" || x.health === "error";
                    return h("div", {
                      key: `h-${x.account}-${x.folder}`,
                      style: { fontSize: "12px", display: "flex", gap: "10px", justifyContent: "space-between", padding: "2px 0", opacity: bad ? 1 : 0.9 },
                    },
                      h("span", null, `${a?.alias || x.alias || x.account} · ${x.folder}`),
                      h("span", { style: { color: bad ? "#c0392b" : "inherit" } },
                        `${healthText(x.health)} · ${authText(a)} · 上次成功 ${agoText(x.lastOkAt)}`));
                  }),
              statusHealth.some((x) => x.lastError)
                ? h("div", { style: { fontSize: "11.5px", opacity: 0.75, marginTop: "4px" } },
                    `最近一次错误:${String(statusHealth.find((x) => x.lastError)?.lastError ?? "").slice(0, 160)}`)
                : null,
              Array.isArray(statusView.warnings) && statusView.warnings.length
                ? h("div", { style: { fontSize: "11.5px", opacity: 0.75, marginTop: "4px" } },
                    statusView.warnings.slice(0, 3).map((w, i) => h("div", { key: `w-${i}` }, `⚠️ ${w}`)))
                : null));

        const accountsCard = h("div", { style: M.card },
          h("div", { style: M.cardHead },
            h("span", { style: M.cardTitle }, "📧 已绑定的邮箱账户")),
          accountError ? h("div", { style: S.err }, accountError) : null,
          accountsList.length === 0
            ? h("div", { style: M.muted }, tt("account_no_accounts", "还没有绑定邮箱。点「添加邮箱账户」开始。"))
            : h("div", null, accountsList.map((a) => {
              const foldersNow = Array.isArray(a.folders) && a.folders.length ? a.folders : [a.defaultFolder || "INBOX"];
              return h("div", { key: a.email, style: M.acctRow },
                h("span", { style: M.badge, title: a.authorized ? "OAuth2 已授权" : "尚未完成授权" },
                  h("span", { style: M.badgeDot(a.authorized ? "#22c55e" : "#f59e0b") }), a.authorized ? "已授权" : "未授权"),
                h("div", { style: { flex: "1", minWidth: "0" } },
                  h("div", { style: M.acctName }, a.alias && a.alias !== a.email ? a.alias : a.email,
                    a.alias && a.alias !== a.email ? h("span", { style: M.acctSub }, ` ${a.email}`) : null),
                  h("div", { style: M.acctSub },
                    a.source === "deploy" ? h("span", { style: M.tag, title: tt("account_delete_deploy_hint", "部署层账号在宿主配置页管理,这里删不掉") }, "部署配置") : null,
                    `同步 ${foldersNow.length} 个文件夹`, ` · ${foldersNow.join(", ")}`)),
                !a.authorized
                  ? h("button", {
                      type: "button", className: M.breath, disabled: accountBusy || authPending?.email === a.email,
                      onClick: () => void handleAuthDevice(a.email),
                    }, authPending?.email === a.email ? "认证中…" : "立即授权")
                  : null,
                h("button", {
                  type: "button", title: tt("btn_edit_hint", "修改别名 / 监控文件夹 / 端点"),
                  disabled: accountBusy,
                  onClick: () => openEdit(a),
                }, "📝"),
                h("button", {
                  type: "button", title: tt("btn_resync_hint", "重置水位并回填该账户监控文件夹的全部历史邮件(≤重置时刻的邮件只入库不通知)"),
                  disabled: accountBusy,
                  onClick: () => void handleResyncAccount(a.email),
                }, "🔄"),
                h("button", {
                  type: "button", style: { opacity: a.source === "deploy" ? 0.35 : 0.6 },
                  disabled: accountBusy || a.source === "deploy",
                  title: a.source === "deploy" ? tt("account_delete_deploy_hint", "部署层账号在宿主配置页管理,这里删不掉") : tt("btn_delete", "删除"),
                  onClick: () => void handleDeleteAccount(a.email),
                }, "🗑️"));
            })),
          // 认证横幅:Modal 没开时画在账号卡里(Modal 开着时画在 Modal 里,同一个节点二选一)
          (!modal && authBanner) ? authBanner : null,
          h("div", { style: { marginTop: "10px" } },
            h("button", { type: "button", style: M.primary, disabled: !writable || accountBusy, onClick: openAdd },
              tt("btn_add_account", "添加邮箱账户"))));

        return h("div", { style: S.wrap },
          h("style", null, SETTINGS_CSS),
          // 状态行只留用户需要关心的:能不能写、当前 revision(有变化时对不上就说明有并发)
          h("div", { style: S.status },
            `${writable ? "可编辑" : "只读(远程 Web 不持久化)"} · revision=${String(revision)}`),
          // 账户卡放最上面(2026-11-30 用户要求):先看"装了谁",再看链路,最后才是策略
          accountsCard,
          statusCard,
          notifyCard,
          advancedCard,
          h("div", { style: S.actions },
            h("button", { type: "button", disabled: !writable || busy, onClick: onSave }, tt("save", "Save")),
            h("button", { type: "button", onClick: () => { setDraft({}); setMessage(""); setError(""); } }, tt("revert", "Revert")),
            h("button", { type: "button", onClick: () => { void refresh(); } }, tt("refresh", "Reload")),
            h("button", {
              type: "button",
              title: "把当前生效的运行层设置导成 JSON(账户密码/令牌不在里面)",
              onClick: () => {
                // 导出只给"可复制走的一份快照":运行层字段 + 时间戳,不含 token。
                try {
                  const payload = { exportedAt: new Date().toISOString(), plugin: "mailbox", settings: runtimeValue ?? {} };
                  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `mailbox-settings-${new Date().toISOString().slice(0, 10)}.json`;
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  setTimeout(() => URL.revokeObjectURL(url), 30_000);
                  setMessage("已导出设置 JSON(不含令牌)");
                } catch (e) {
                  setError(`导出失败:${e?.message ?? e}`);
                }
              },
            }, "导出设置"),
            h("button", {
              type: "button",
              title: "选一个导出的 JSON:只回填表单,点「Save」才真正生效",
              onClick: () => {
                // 导入只回填草稿:认 SETTINGS_FIELDS 里存在的路径(未知键一律忽略,防脏数据),
                // 不直接写盘 —— 用户还能改、能撤销,点 Save 才落 runtime,避免"一导入就生效"的惊吓。
                try {
                  const input = document.createElement("input");
                  input.type = "file";
                  input.accept = "application/json,.json";
                  input.onchange = async () => {
                    const file = input.files && input.files[0];
                    if (!file) return;
                    try {
                      const parsed = JSON.parse(await file.text());
                      const src = parsed && typeof parsed === "object" && parsed.settings && typeof parsed.settings === "object"
                        ? parsed.settings
                        : null;
                      if (!src) { setError("这个 JSON 里没有 settings 字段,不是本插件导出的格式"); return; }
                      const patch = {};
                      let n = 0;
                      for (const field of FIELDS) {
                        const value = getIn(src, field.path);
                        if (value === undefined || value === null) continue;
                        if (value !== null && typeof value === "object") continue;
                        patch[keyOf(field)] = field.type === "bool" ? Boolean(value) : String(value);
                        n += 1;
                      }
                      if (!n) { setError("导入的文件里没有可识别的设置项"); return; }
                      setDraft((prev) => ({ ...prev, ...patch }));
                      setError("");
                      setMessage(`已读入 ${n} 项设置,点「Save」后生效`);
                    } catch (e) {
                      setError(`导入失败:${e?.message ?? e}`);
                    }
                  };
                  input.click();
                } catch (e) {
                  setError(`导入失败:${e?.message ?? e}`);
                }
              },
            }, "导入设置"),
            h("button", { type: "button", onClick: () => setShowRaw((v) => !v) }, tt("state", "raw state")),
            message ? h("span", { style: S.msg }, message) : null),
          error ? h("div", { style: S.err }, error) : null,
          showRaw ? h("pre", { style: S.raw },
            JSON.stringify({ live, page: { value: pageState.value, user: pageState.user, base: pageState.base, revision: pageState.revision }, draft }, null, 2)) : null,
          !writable ? h("div", { style: { fontSize: "12px", opacity: 0.8 } }, tt("readonlyRemote", "read-only")) : null,
          // ============== 添加/编辑账号 Modal(主信息流外;backdrop 点击关闭) ==============
          modal ? h("div", { style: M.mask, onClick: (e) => { if (e.target === e.currentTarget) closeModal(); } },
            h("div", { style: M.modal, role: "dialog", "aria-modal": "true" },
              h("div", { style: M.modalHead },
                h("span", { style: M.modalTitle },
                  modal.editing ? tt("btn_edit", "编辑账号") : tt("btn_add_account", "添加邮箱账户")),
                h("button", { type: "button", style: M.chipX, onClick: closeModal }, "✕")),
              modal.needAuth ? h("div", { style: M.banner },
                "账号已保存,但还没完成授权 —— 只有授权后才能收新邮件。点下方「立即授权」:") : null,
              authBanner,
              h("div", { style: M.row },
                h("label", { style: M.rowLabel }, tt("label_account_email", "邮箱地址")),
                modal.editing ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: "8px" } },
                  h("span", { style: { fontWeight: 600 } }, modal.editing.email),
                  h("span", { style: M.muted }, "邮箱是账号主键,编辑时不可改"))
                  : h("input", {
                      type: "text", disabled: !writable || accountBusy,
                      value: accountDraft.email ?? "", style: { width: "240px" },
                      placeholder: tt("placeholder_email", "yourname@outlook.com"),
                      onChange: (e) => setAccountDraft((prev) => ({ ...prev, email: e.target.value })),
                    })),
              h("div", { style: M.row },
                h("label", { style: M.rowLabel }, tt("label_account_alias", "别名")),
                h("input", {
                  type: "text", disabled: !writable || accountBusy,
                  value: accountDraft.alias ?? "", style: { width: "240px" },
                  placeholder: tt("placeholder_alias", "主邮箱"),
                  onChange: (e) => setAccountDraft((prev) => ({ ...prev, alias: e.target.value })),
                }),
                h("span", { style: M.muted }, tt("hint_account_alias", "工具中用来指代这个账号,留空则用邮箱地址"))),
              // ---- 监控文件夹:FolderPicker(参考实现;INBOX 常驻 + 勾选区可折叠) ----
              h("div", { style: M.row },
                h("label", { style: M.rowLabel }, tt("label_account_folders", "同步文件夹")),
                h("button", {
                  type: "button", style: { ...B.btn, opacity: 0.8 },
                  disabled: accountBusy || folderLoading || !String(accountDraft.email ?? "").trim(),
                  title: tt("hint_account_folders_btn", "真连该邮箱列一遍 IMAP 文件夹,勾选要监控的"),
                  onClick: () => void loadFolderOpts(accountDraft.email),
                }, folderLoading ? "读取中…" : "📁 从服务器读取文件夹")),
              h("div", { key: "folder-zone", className: M.zone, "data-open": folderZoneOpen ? "true" : "false" },
                folderOpts?.email === String(accountDraft.email ?? "").trim() && Array.isArray(folderOpts.folders)
                  ? h("div", { style: { padding: "6px 2px" } },
                      h("div", { style: { marginBottom: "6px" } },
                        h("label", { style: { display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px" } },
                          h("input", { type: "checkbox", checked: true, disabled: true }),
                          "INBOX",
                          h("span", { style: M.muted }, "默认收件箱,始终监控"))),
                      h("div", { style: { display: "flex", flexWrap: "wrap", gap: "4px 12px" } },
                        folderOpts.folders.filter((name) => name !== "INBOX").map((name) => {
                          const cur = Array.isArray(accountDraft.folders) ? accountDraft.folders : [];
                          const checked = cur.includes(name);
                          return h("label", { key: name, style: { display: "flex", alignItems: "center", gap: "4px", fontSize: "12px", cursor: "pointer" } },
                            h("input", {
                              type: "checkbox", disabled: !writable || accountBusy, checked,
                              onChange: () => setAccountDraft((prev) => {
                                const cur2 = Array.isArray(prev.folders) ? prev.folders : [];
                                return { ...prev, folders: cur2.includes(name) ? cur2.filter((f) => f !== name) : [...cur2, name] };
                              }),
                            }),
                            name);
                        })),
                      h("div", { style: S.hint }, tt("hint_account_folders_checks",
                        "全不勾保存 = 清空监控范围(回默认文件夹);保存后下一轮轮询生效,免重启")))
                  : h("div", { style: { padding: "6px 2px" } },
                      h("div", { style: S.row },
                        h("input", {
                          type: "text", disabled: !writable || accountBusy,
                          value: Array.isArray(accountDraft.folders) ? accountDraft.folders.join(", ") : (accountDraft.folders ?? ""),
                          style: { width: "260px" }, placeholder: tt("placeholder_folders", "INBOX, INBOX/Projects"),
                          onChange: (e) => setAccountDraft((prev) => ({ ...prev, folders: e.target.value })),
                        }),
                        h("span", { style: M.muted }, folderOpts?.note
                          ? `读取失败(${folderOpts.note}),可手动输入`
                          : "逗号分隔;留空=只监控 INBOX")),
                      h("div", { style: S.hint }, tt("hint_account_folders_form",
                        "名称与 IMAP 一致(子文件夹用 / ,如 INBOX/Projects)。保存后下一轮轮询生效,免重启")))),
              h("div", { style: M.row },
                h("button", {
                  type: "button", style: { ...B.btn, opacity: 0.75 },
                  onClick: () => setShowAdvanced((v) => !v),
                }, tt("account_advanced_toggle", "高级选项:IMAP/SMTP 端点(一般保持默认)") + (showAdvanced ? " ▾" : " ▸"))),
              ...(showAdvanced ? [
                h("div", { key: "adv-hint", style: S.hint },
                  tt("account_advanced_hint", "授权始终走微软 OAuth2 设备码流(Thunderbird 公共 Client ID,免注册、无需密码);下面的端点只对 Outlook/Hotmail 等 Microsoft 个人邮箱有效,非 Microsoft 邮箱不支持。")),
                h("div", { key: "adv-imap", style: M.row },
                  h("label", { style: M.rowLabel }, tt("label_account_imap_host", "IMAP 主机")),
                  h("input", {
                    type: "text", disabled: !writable || accountBusy,
                    value: accountDraft.imapHost ?? "outlook.office365.com", style: { width: "150px" },
                    onChange: (e) => setAccountDraft((prev) => ({ ...prev, imapHost: e.target.value })),
                  }),
                  h("label", { style: M.rowLabel }, tt("label_account_imap_port", "端口")),
                  h("input", {
                    type: "number", disabled: !writable || accountBusy,
                    value: accountDraft.imapPort ?? 993, style: { width: "80px" },
                    onChange: (e) => setAccountDraft((prev) => ({ ...prev, imapPort: Number(e.target.value) || 993 })),
                  }),
                  h("span", { style: M.muted }, tt("hint_account_imap", "默认 outlook.office365.com:993"))),
                h("div", { key: "adv-smtp", style: M.row },
                  h("label", { style: M.rowLabel }, tt("label_account_smtp_host", "SMTP 主机")),
                  h("input", {
                    type: "text", disabled: !writable || accountBusy,
                    value: accountDraft.smtpHost ?? "smtp-mail.outlook.com", style: { width: "150px" },
                    onChange: (e) => setAccountDraft((prev) => ({ ...prev, smtpHost: e.target.value })),
                  }),
                  h("label", { style: M.rowLabel }, tt("label_account_smtp_port", "端口")),
                  h("input", {
                    type: "number", disabled: !writable || accountBusy,
                    value: accountDraft.smtpPort ?? 587, style: { width: "80px" },
                    onChange: (e) => setAccountDraft((prev) => ({ ...prev, smtpPort: Number(e.target.value) || 587 })),
                  }),
                  h("span", { style: M.muted }, tt("hint_account_smtp", "默认 smtp-mail.outlook.com:587"))),
                h("div", { key: "adv-folder", style: M.row },
                  h("label", { style: M.rowLabel }, tt("label_account_default_folder", "默认文件夹")),
                  h("input", {
                    type: "text", disabled: !writable || accountBusy,
                    value: accountDraft.defaultFolder ?? "INBOX", style: { width: "120px" },
                    onChange: (e) => setAccountDraft((prev) => ({ ...prev, defaultFolder: e.target.value })),
                  }),
                  h("span", { style: M.muted }, tt("hint_account_folder", "默认 INBOX"))),
              ] : []),
              h("div", { style: M.foot },
                modal.needAuth
                  ? h("button", {
                      type: "button", className: M.breath,
                      disabled: accountBusy || !String(accountDraft.email ?? "").trim(),
                      onClick: () => void handleAuthDevice(String(accountDraft.email ?? "").trim()),
                    }, "立即授权")
                  : null,
                h("button", { type: "button", onClick: closeModal }, tt("revert", "取消")),
                h("button", {
                  type: "button", style: M.primary,
                  disabled: !writable || accountBusy || !accountDraft.email,
                  onClick: () => void handleAddAccount(),
                }, accountBusy ? tt("account_adding", "添加中...")
                  : (modal.editing || (accountDraft.email && accountsList.some((a) => a.email === String(accountDraft.email).trim()))
                    ? tt("btn_save_account", "保存修改")
                    : tt("btn_add_account", "添加账号"))),
                accountMessage ? h("span", { style: S.msg }, accountMessage) : null),
              accountError ? h("div", { style: S.err }, accountError) : null))
            : null);
      }

      const inject = ["slots", "locale"];

      function apply(ctx) {
        // ⚠️ 浏览器半边唯一的诊断出口是 console:`apply` 里任何静默失败都会表现为
        // "提示栏凭空消失",而宿主侧日志完全看不到。所以这里起一条 **[mailbox-client]**
        // 面包屑线,把"走到哪一步、看到什么、注册结果如何"全部打出来 —— 下次再出现
        // 「插件在但提示栏不在」时,先看 console 就能一句话定位,不必再反推槽位树。
        // ⚠️ 必须**先声明再使用**(const 有 TDZ)—— 这里踩过一次,由 client-bar 的
        //    「未抛异常」护栏逮住。
        const trace = (step, detail) => {
          try { console.info(`[mailbox-client] ${step}`, detail === undefined ? "" : detail); } catch { /* console 不可用(极少数宿主) */ }
        };

        try { if (ctx.locale && typeof ctx.locale.register === "function") ctx.locale.register(NS, DICT); } catch { /* 可选 */ }
        trace("apply: 已进入", "");

        const slots = ctx.slots;
        if (!slots || typeof slots.register !== "function") {
          // 这里曾经是静默 return —— 正是「插件加载了但什么都不显示」最难查的一种形态。
          trace("apply: ctx.slots 不可用,放弃注册", { slots: typeof slots, register: typeof slots?.register });
          return;
        }

        // M6.6:邮件提示栏。**优先挂 `conversation.input.dock`**(输入框卡片上方的全宽带):
        // 展开时不覆盖历史对话,只把聊天区压矮(聊天区自己滚动)。
        // 老外壳没有 dock 槽位 → 退回 M6.4 的 `conversation.input.overlay` 浮层
        // (浮层会盖住历史,这是老版本的行为;新外壳一律走 dock)。
        // ⚠️ 2026-10-27 修「提示栏整个不见了」(真机实测:设置里的配置卡在、提示栏没了):
        // 此前拿 `slots.spec(DOCK_SLOT) !== undefined` 当"外壳有没有这个槽位"的守卫,结果是
        // **两条分支都不成立、什么都不注册**。根因:renderer 里 `slots.spec(key)` 只查
        // **register 声明过**的 spec(`SlotRegistry.spec` → `_core.spec`),而
        // `conversation.input.dock` 是由 **factory**(`conversation.content`)动态声明的 ——
        // 渲染期走的是 `specDynamic`,所以 `spec()` 对它返回 undefined。
        // 同一时刻 `plugins.row.config`(register 声明)却能通过,于是表现为"卡片在、提示栏没了"。
        // 补充实测:两个槽位**都是动态声明**的 —— `conversation.input.overlay` 的 declaredBy 是
        // "an entry in \"conversation.composer.bar\"" ⇒ 真机里 spec() 对**两者都**返回 undefined,
        // 所以"两者都查不到"必须押 dock,否则又是什么都不注册。
        // 官方 QueueDock 的写法就是**不加守卫**直接
        // `slots.inject(dock, () => slots.register({...}))`;注册本身也不要求槽位先被声明。
        // 现在:只有当 spec 明说"没有 dock 但有 overlay"(= 老外壳)时才走浮层,其余一律押 dock。
        //
        // ⚠️ 2026-10-30 修「apply: ✘ 槽位注册整体失败」(真机 console 实证,提示栏又没了):
        // 之前这里用 `ctx.effect(reg, ...)` 包注册。但 cordis 插件 fiber 的 apply 是在
        // **构造完成后的下一个 microtask** 才执行(`_reload`:await Promise.resolve() →
        // `_execute`),这中间宿主随时可能把 fiber 卸载(dispose 把 uid 置 null / state=5)。
        // apply 真跑起来时 `ctx.effect` 第一行 `assertActive()` 就同步抛
        // `INACTIVE_EFFECT: cannot create effect on inactive context`,被下面 catch 吃掉 →
        // 什么都不注册 → 提示栏消失,console 只剩这一条 ✘。
        // 修法:**不走 ctx.effect,apply 里直接调 `slots.inject(...)`** ——
        // renderer 的 inject 内部用的是 **renderer 自己的 ctx**(页面存活期间永活),
        // 完全不依赖本插件 fiber 的生死;插件卸载的清理改由 **apply 的返回值**承担
        // (cordis `_execute` 会把 apply 返回的函数收集为 unload disposer)。
        // 这正是官方 QueueDock 的写法 —— 它也在 apply 里直接 inject。
        const disposers = [];
        /** 直接建立 inject 控制器;绝不向上抛,失败返回 undefined。 */
        const safeInject = (slot, id, order, Comp, label) => {
          trace(`apply: 调用 slots.inject(${label})`, { slot, id });
          try {
            const dispose = slots.inject(slot, () => {
              trace(`apply: 槽位已声明,执行 register(${label})`, { slot, id, order });
              return slots.register({ name: slot, id, order, locale: NS }, Comp);
            });
            trace(`apply: ✔ inject 控制器已建立(${label})`, { slot, id, order, dispose: typeof dispose });
            return dispose;
          } catch (e) {
            trace(`apply: ✘ inject/register 抛异常(${label})`, { slot, error: String(e && e.message || e) });
            return undefined;
          }
        };
        // ⚠️ 2026-10-30 二修(用户重启后回贴的完整 TypeError 实锤):
        //   `TypeError: Cannot read properties of undefined (reading '_core') at spec (...)`
        // 旧代码 `const spec = slots.spec; spec(DOCK_SLOT)` 把方法**从对象上摘下来裸调用** ——
        // 但 cordis 给服务方法套了一层"自引用代理"(`Nb`:`new Proxy(t,{apply:(n,s,l)=>
        // (s===r&&(s=i),Reflect.apply(n,s,l))})`):方法调用时它会把接收者换成真实服务对象;
        // **裸调用时接收者是 undefined,替换逻辑跳过**,`spec` 里 `this._core` 直接炸。
        // (V8 把代理 apply 陷阱标成 `Object.apply`,正好是堆栈里 dist:2:8554 那一帧。)
        // 修法:① 永远以 `slots.spec(...)` 方法形式调用,不摘下来;② 即便如此仍包 try/catch ——
        // 探测只是优化,押 dock 兜底永远成立,绝不能让探测失败再次挡住注册。
        const hasSpec = typeof slots.spec === "function";
        let dockKnown = false;
        let overlayKnown = false;
        try {
          dockKnown = hasSpec ? slots.spec(DOCK_SLOT) !== undefined : false;
          overlayKnown = hasSpec ? slots.spec(BAR_SLOT) !== undefined : false;
        } catch (e) {
          trace("apply: spec() 探测抛异常(忽略,押 dock)", { error: String(e && e.message || e) });
        }
        try {
          // 判据(不能只看 spec,原因见上):spec 说"有 dock" ⇒ 一定是新外壳;
          // spec 说"没有 dock,但有 overlay" ⇒ 一定是老外壳,走浮层;
          // 两者都查不到 ⇒ **说不准**(新外壳的 factory 槽位就是查不到),押 dock —— inject 在
          // 槽位真不存在时不会回调,所以押错只是"什么都不显示",不会画错地方。
          const useDock = dockKnown || !overlayKnown;
          trace("apply: 槽位判据", {
            hasSpec, dockKnown, overlayKnown, useDock,
            picked: useDock ? DOCK_SLOT : BAR_SLOT, order: useDock ? DOCK_ORDER : 60,
          });
          if (useDock) disposers.push(safeInject(DOCK_SLOT, DOCK_ID, DOCK_ORDER, MailboxDockBar, "dock"));
          else disposers.push(safeInject(BAR_SLOT, BAR_ID, 60, MailboxFloatingBar, "overlay"));
        } catch (e) {
          // 槽位注册失败绝不影响其余功能,但**必须留下痕迹** —— 静默 catch 会让
          // "提示栏没显示"变成一条没有任何线索的谜题。
          trace("apply: ✘ 槽位注册整体失败", { error: String(e && e.stack || e) });
        }

        // remote.settings:权威 revision 与真实失败原因都从这里来(缺了也不影响渲染,只是退回 form)
        // ⚠️ ctx.inject 内部走 `registry.plugin(...)` → `assertActive()`:ctx 失活时同样会
        // **同步抛 INACTIVE_EFFECT** 并直接把异常甩出 apply(被 cordis _reload 记成插件错误)。
        // 这两段是可选增强,失败只 trace,绝不让它们把 apply 炸掉。
        if (typeof ctx.inject === "function") {
          try {
            ctx.inject(["remote", "remote.settings"], (rc) => {
              remoteSettings = rc.remote?.settings ?? null;
            });
          } catch (e) {
            trace("apply: ✘ ctx.inject(remote.settings) 抛异常", { error: String(e && e.message || e) });
          }
          try {
            ctx.inject(["configForms"], (formCtx) => {
              try {
                const register = () => formCtx.configForms.whileServed([SETTINGS_NAMESPACE], () => {
                  const dispose = slots.inject("plugins.row.config", () => slots.register({
                    name: "plugins.row.config",
                    key: ROW_KEY,
                    locale: NS,
                  }, MailboxSettingsCard));
                  const legacy = slots.spec && slots.spec("plugins.row.config") === undefined
                    ? slots.inject("plugins.item", () => slots.register({ name: "plugins.item", id: SETTINGS_NAMESPACE, order: 30, locale: NS }, MailboxSettingsCard))
                    : () => {};
                  return () => { dispose(); legacy(); };
                });
                if (typeof formCtx.effect === "function") formCtx.effect(register, "mailbox: settings card");
                else register();
              } catch (e) {
                trace("apply: ✘ 设置卡注册抛异常", { error: String(e && e.message || e) });
              }
            });
          } catch (e) {
            trace("apply: ✘ ctx.inject(configForms) 抛异常", { error: String(e && e.message || e) });
          }
        }

        // 插件卸载时统一撤销上面所有 inject 控制器 —— cordis `_execute` 会把 apply 返回的
        // 函数收集为 unload disposer(`_unload` 时逐个调用),与 ctx.effect 时代的清理语义等价。
        return () => {
          for (const d of disposers) { try { d?.(); } catch { /* 单个清理失败不拖累其余 */ } }
        };
      }

      return {
        inject, apply, NS, ID, ROW_KEY, VOLATILE_KEY,
        __test: {
          GROUPS, FIELDS, buildOps, coerce, getIn, resolveRuntimeSection, isWritable, saveWithRetry, saveViaRemote, describeRefusal, readNamespaceView,
          looksLikeTelegramToken, candidateOptions,
          // 2026-10-30 设置卡移植:参考实现的纯函数(标签/时间/关键词/账号草稿种子)
          friendlyLabel, hhmm, splitKeywords, seedAccountDraft,
          // M6.4 浮动栏的纯逻辑 + 常量(渲染之外的全部判断都在这几个函数里)
          barSummary, formatAgo, bridgeCall, MailboxFloatingBar, makeBarPoller, accountsRows, mailRefText,
          // 需求 5(2026-10-30):收起态单行流的块构造 + 展开面板网格数据
          collapsedBlocks, accountGridCells, panelStatusLine, dockPanelStatusLine,
          // 2026-10-30 需求:监控文件夹大小写不敏感去重(与 lib/config.js dedupeFolders 同口径)
          dedupeFoldersCase,
          BAR_SLOT, BAR_ID, BAR_PREFIX, BAR_POLL_MS,
          // M6.6 对话框上方邮件提示栏:纯逻辑 + 常量(账号页签/汇总口径/插入坐标)
          MailboxDockBar, accountTabs, summaryFor, summaryParts, mailInsertText, insertMailRef, clipboardCopy, checkHint, icon,
          DOCK_SLOT, DOCK_ID, DOCK_ORDER, DOCK_RECENT_LIMIT, ALL_ACCOUNTS,
          // 2026-10-30 未看通知留痕块(徽标上的新邮件在面板里逐条列出,online 模式尤其需要)
          noticesBlock,
        },
      };
    },
  });
})();
