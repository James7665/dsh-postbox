/**
 * ============================================================================
 *  MailboxSettings.jsx — 邮箱插件设置界面 · React 18 参考实现(设计稿级)
 * ============================================================================
 *  【2026-10-30 已移植】用户拍板「将 settings 卡移植到生产」—— 本文件的展示层
 *  已按此参考移植进生产 mailbox/client.js 的 MailboxSettingsCard(antd → h(),
 *  无 JSX、无构建):三卡结构/Modal/FolderPicker/呼吸授权按钮/ⓘ Tooltip 语义
 *  一一对应;字段仍以生产 FIELDS/GROUPS 为准(quietHours 单字段、archive.mode
 *  无 auto 等差异以生产模型为准)。本文件保留为设计参考,不再与生产同步演化。
 *
 *  设计原则:
 *    · 字段与功能完全冻结 —— 与生产 client.js 设置卡一一对应,不增不删;
 *    · 普通用户清晰易用,专业用户可进阶配置(渐进式呈现);
 *    · 所有技术黑话移出常驻 DOM,收进 ⓘ Tooltip;代码变量名不作为界面标题。
 *
 *  组件树(状态职责):
 *    MailboxSettings                          // 根:纯受控,状态全部由宿主持有
 *    ├── <style>                              // 全局微样式(呼吸动画等)
 *    ├── NotificationBasicsCard               // 通知·基础(机器人/目标/汇总/静音)
 *    │    └── RefreshSelect                   // Select + suffixIcon 🔄 局部刷新
 *    ├── AdvancedCollapse(isAdvancedOpen)     // ▶ 展开高级策略配置
 *    │    ├── DeliveryPolicyCard              // 通知方式/重要度阈值/单批合并/关键词
 *    │    │    └── KeywordTagInput            // 逗号串 ⇄ Tag 数组(Enter 加,✕ 删)
 *    │    ├── PollingCard                     // 启用后台自动检测 / 新邮件检查频率
 *    │    └── ArchiveCard                     // 留存策略/抓正文/保留天数/大小上限
 *    └── AccountsCard                         // 已绑定邮箱账户
 *         ├── AccountRow                      // 别名|邮箱|Badge|📝 🗑️
 *         └── AddAccountModal(isOpen)         // 添加/编辑抽离出主信息流
 *              ├── OAuthAlert                 // 未授权高亮横幅 + 认证按钮呼吸
 *              └── FolderPicker               // 默认 INBOX ✓ +「自定义同步文件夹 ▸」
 *
 *  与后端契约(payload 不变):
 *    · 关键词在 UI 内是 Tag 数组,submit 时 .join(",") 拼回逗号分隔字符串;
 *    · 所有时间(汇总时间/静音起止)状态统一为 "HH:MM" 字符串,TimePicker 仅是视图;
 *    · 枚举值(archive.mode: auto/online/metadata;notify.mode: auto/im/local)
 *      保持原值不变,只换显示文案与 ⓘ 解释。
 *    · 键名以生产 client.js 的 settings 映射为准;如有出入,移植时按现有 payload 对齐。
 *
 *  运行环境说明:
 *    · 本文件为 React 18 + antd 5 + dayjs 参考实现,可直接放进任何 Vite/CRA 工程
 *      预览(MailboxSettingsDemo 已内置最小 mock 接线);
 *    · 生产插件 client.js 是宿主运行时加载、无 JSX/无构建,当前用 h() 等价实现。
 *      本文件是设计真源:确认后按「移植对照」逐段转回 h()(或为插件引入构建步骤)。
 * ============================================================================
 */

import React, { useCallback, useMemo, useState } from "react";
import {
  Alert, Badge, Button, Card, Checkbox, Collapse, Divider, Empty, Input,
  InputNumber, List, Modal, Popconfirm, Select, Space, Spin, Switch, Tag,
  TimePicker, Tooltip, Typography,
} from "antd";
import dayjs from "dayjs";

const { Text } = Typography;

/* -------------------------------------------------------------------------- */
/*  全局微样式(仅自绘部分;其余交给 antd)                                        */
/* -------------------------------------------------------------------------- */

const LAYOUT = {
  wrap: { maxWidth: 760, margin: "0 auto", padding: "16px 8px 40px" },
  stack: { display: "flex", flexDirection: "column", gap: 16 },
  rowLabel: { minWidth: 128, color: "rgba(0,0,0,0.66)", fontSize: 13 },
  muted: { color: "rgba(0,0,0,0.45)", fontSize: 12 },
};

const GLOBAL_CSS = `
  /* OAuth 认证按钮「呼吸」强引导 */
  @keyframes mbx-breath {
    0%, 100% { box-shadow: 0 0 0 0 rgba(22,119,255,0.45); }
    50%      { box-shadow: 0 0 0 6px rgba(22,119,255,0.00); }
  }
  .mbx-auth-breath { animation: mbx-breath 1.6s ease-in-out infinite; }

  /* 文件夹多选区:原地平滑展开 */
  .mbx-folder-zone {
    overflow: hidden; transition: max-height .28s ease, opacity .2s ease;
  }
  .mbx-folder-zone[data-open="false"] { max-height: 0; opacity: 0; }
  .mbx-folder-zone[data-open="true"]  { max-height: 260px; opacity: 1; }

  /* 账号行悬浮态 */
  .mbx-account-row:hover { background: rgba(0,0,0,0.025); }
`;

/* -------------------------------------------------------------------------- */
/*  通用小件                                                                    */
/* -------------------------------------------------------------------------- */

/** ⓘ 图标:技术释义的统一收容所(要求 1-隐藏技术释义 / 4-文案专业化) */
function InfoIcon({ text }) {
  if (!text) return null;
  return (
    <Tooltip title={<span style={{ maxWidth: 320, display: "inline-block" }}>{text}</span>}>
      <span
        style={{
          display: "inline-flex", width: 16, height: 16, marginLeft: 6,
          borderRadius: "50%", border: "1px solid rgba(0,0,0,0.25)",
          color: "rgba(0,0,0,0.45)", fontSize: 11, lineHeight: "14px",
          justifyContent: "center", cursor: "help", userSelect: "none",
        }}
        aria-label="说明"
      >i</span>
    </Tooltip>
  );
}

/** 时间字段:状态永远是 "HH:MM" 字符串,TimePicker 只负责选(要求 A-时间选择器) */
function TimeField({ label, info, value, onChange, disabled, style }) {
  return (
    <Space size={8} style={style}>
      <Text type="secondary" style={{ fontSize: 13 }}>{label}</Text>
      <TimePicker
        value={value ? dayjs(value, "HH:mm") : null}
        onChange={(t) => onChange(t ? t.format("HH:mm") : "")}
        format="HH:mm"
        minuteStep={5}
        allowClear={false}
        disabled={disabled}
        placeholder="HH:MM"
      />
      <InfoIcon text={info} />
    </Space>
  );
}

/** 关键词 Tag 输入:UI 内是数组,对外仍是逗号分隔字符串(要求 B-关键词过滤) */
function KeywordTagInput({ value = "", onChange, placeholder, disabled }) {
  const tags = useMemo(
    () => value.split(",").map((s) => s.trim()).filter(Boolean),
    [value],
  );
  const push = (raw) => {
    const word = raw.trim().replace(/,/g, "");
    if (!word || tags.includes(word)) return;
    onChange([...tags, word].join(","));
  };
  const remove = (word) => onChange(tags.filter((t) => t !== word).join(","));

  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: tags.length ? 6 : 0 }}>
        {tags.map((t) => (
          <Tag key={t} closable onClose={() => remove(t)} style={{ marginInlineEnd: 0 }}>{t}</Tag>
        ))}
      </div>
      <Input.Search
        size="small"
        disabled={disabled}
        placeholder={placeholder}
        enterButton="添加"
        onSearch={push}
        style={{ maxWidth: 280 }}
      />
    </div>
  );
}

/** Select + suffixIcon 🔄:点击仅做局部异步刷新,不弹下拉(要求 A-刷新联动) */
function RefreshSelect({ value, onChange, options, onRefresh, refreshing, placeholder, style }) {
  return (
    <Select
      value={value}
      onChange={onChange}
      options={options}
      placeholder={placeholder}
      style={{ minWidth: 200, ...style }}
      notFoundContent={refreshing ? <Spin size="small" /> : "暂无可选项"}
      suffixIcon={
        <span
          role="button"
          tabIndex={-1}
          title="刷新候选列表"
          onClick={(e) => { e.stopPropagation(); if (!refreshing) onRefresh(); }}
          style={{
            display: "inline-block", padding: "0 2px",
            transform: refreshing ? "rotate(0deg)" : "none",
            animation: refreshing ? "mbx-spin 0.8s linear infinite" : "none",
            cursor: refreshing ? "wait" : "pointer",
          }}
        >🔄</span>
      }
    />
  );
}

/* -------------------------------------------------------------------------- */
/*  A.【通知与消息投递模块】—— 基础卡:普通用户日常只看这里                       */
/* -------------------------------------------------------------------------- */

function NotificationBasicsCard({ config, patch, targetsModel }) {
  return (
    <Card
      size="small"
      title="📬 通知与消息投递"
      extra={<Text type="secondary" style={LAYOUT.muted}>新邮件如何送到你手上</Text>}
    >
      <Space direction="vertical" size={14} style={{ width: "100%" }}>

        <Space wrap size={8}>
          <span style={LAYOUT.rowLabel}>投递机器人</span>
          <RefreshSelect
            value={config.notify.botId}
            onChange={(v) => patch({ notify: { ...config.notify, botId: v } })}
            options={targetsModel.bots}
            onRefresh={targetsModel.refresh}
            refreshing={targetsModel.refreshing}
            placeholder="选择接收通知的机器人"
          />
          <span style={LAYOUT.rowLabel}>投递目标</span>
          <RefreshSelect
            value={config.notify.targetId}
            onChange={(v) => patch({ notify: { ...config.notify, targetId: v } })}
            options={targetsModel.targets}
            onRefresh={targetsModel.refresh}
            refreshing={targetsModel.refreshing}
            placeholder="选择具体会话"
          />
        </Space>

        <Space wrap size={16}>
          <Space size={8}>
            <span style={LAYOUT.rowLabel}>每日邮件汇总</span>
            <Switch
              checked={config.notify.digestEnabled}
              onChange={(v) => patch({ notify: { ...config.notify, digestEnabled: v } })}
            />
          </Space>
          <TimeField
            label="汇总发送时间"
            value={config.notify.digestTime}
            onChange={(v) => patch({ notify: { ...config.notify, digestTime: v } })}
            disabled={!config.notify.digestEnabled}
            info="每天在该时刻发送一封汇总前一日低重要度邮件的日报。"
          />
        </Space>

        <Space wrap size={8}>
          <span style={LAYOUT.rowLabel}>免打扰时段</span>
          <TimeField
            label="开始"
            value={config.notify.quietStart}
            onChange={(v) => patch({ notify: { ...config.notify, quietStart: v } })}
            info="时段内的普通通知会合并进下一次日报,验证码等高重要度邮件不受影响。"
          />
          <Text type="secondary">—</Text>
          <TimeField
            label="结束"
            value={config.notify.quietEnd}
            onChange={(v) => patch({ notify: { ...config.notify, quietEnd: v } })}
          />
        </Space>

      </Space>
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/*  B.【专业配置折叠面板】—— 默认收起,普通用户完全无感                            */
/* -------------------------------------------------------------------------- */

/** 通知策略:方式/阈值/合并/关键词(要求 B-默认隐藏 + 4-文案替换) */
function DeliveryPolicyCard({ config, patch }) {
  const n = config.notify;
  const setN = (k, v) => patch({ notify: { ...n, [k]: v } });
  return (
    <Card size="small" title="通知策略" type="inner">
      <Space direction="vertical" size={14} style={{ width: "100%" }}>

        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>投递通道优先策略</span>
          <Select
            value={n.mode}
            onChange={(v) => setN("mode", v)}
            style={{ minWidth: 160 }}
            options={[
              { value: "auto", label: "自动选择(推荐)" },
              { value: "im", label: "仅即时消息" },
              { value: "local", label: "仅本地记录" },
            ]}
          />
          <InfoIcon text={
            "auto = 优先走绑定的 IM 通道,失败自动退回本地记录并稍后重发;" +
            "im = 只走 IM,发送失败不重试;local = 只写本地通知记录,不外发。"
          } />
        </Space>

        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>重要度阈值</span>
          <InputNumber
            min={0} max={100} value={n.importanceThreshold}
            onChange={(v) => setN("importanceThreshold", v)}
            placeholder="0–100"
            style={{ width: 110 }}
          />
          <InfoIcon text="达到该分值才即时推送;设为 0 表示全部即时推,100 表示仅验证码级别。" />
        </Space>

        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>单批合并条数</span>
          <InputNumber
            min={0} value={n.batchMax}
            onChange={(v) => setN("batchMax", v)}
            placeholder="如 5"
            style={{ width: 110 }}
          />
          <InfoIcon text="同一邮箱连续多封邮件合并成一条通知;设为 0 表示不合并、逐封即时推。" />
        </Space>

        <Divider style={{ margin: "4px 0" }} />

        <div>
          <Space size={4} align="center" style={{ marginBottom: 6 }}>
            <span style={LAYOUT.rowLabel}>屏蔽以下关键词</span>
            <InfoIcon text="主题或发件人命中任一关键词的邮件不产生通知与汇总。" />
          </Space>
          <KeywordTagInput
            value={n.skipKeywords}
            onChange={(v) => setN("skipKeywords", v)}
            placeholder="输入后回车添加,如:订阅、广告"
          />
        </div>

        <div>
          <Space size={4} align="center" style={{ marginBottom: 6 }}>
            <span style={LAYOUT.rowLabel}>仅接收以下关键词</span>
            <InfoIcon text="填写后只推送命中的邮件,其余一律静默;留空表示不过滤。" />
          </Space>
          <KeywordTagInput
            value={n.onlyKeywords}
            onChange={(v) => setN("onlyKeywords", v)}
            placeholder="输入后回车添加,如:验证码、账单"
          />
        </div>

      </Space>
    </Card>
  );
}

/** 轮询模块(要求 4-watcher 文案替换) */
function PollingCard({ config, patch }) {
  const w = config.watcher;
  const setW = (k, v) => patch({ watcher: { ...w, [k]: v } });
  return (
    <Card size="small" title="后台检测" type="inner">
      <Space direction="vertical" size={14} style={{ width: "100%" }}>
        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>启用后台自动检测</span>
          <Switch checked={w.enabled} onChange={(v) => setW("enabled", v)} />
          <InfoIcon text="关闭后不再自动检查新邮件,手动检查与每日汇总仍可用。" />
        </Space>
        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>新邮件检查频率</span>
          <InputNumber
            min={30} max={3600} value={w.pollIntervalSeconds}
            onChange={(v) => setW("pollIntervalSeconds", v)}
            addonAfter="秒"
            style={{ width: 140 }}
          />
          <InfoIcon text="每隔该秒数连一次邮箱服务器;值越小到货越快,过大则省电。" />
        </Space>
      </Space>
    </Card>
  );
}

/** 归档与保留模块(要求 4-边界值进 placeholder/ⓘ) */
function ArchiveCard({ config, patch }) {
  const a = config.archive;
  const setA = (k, v) => patch({ archive: { ...a, [k]: v } });
  return (
    <Card size="small" title="归档与保留" type="inner">
      <Space direction="vertical" size={14} style={{ width: "100%" }}>
        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>邮件留存策略</span>
          <Select
            value={a.mode}
            onChange={(v) => setA("mode", v)}
            style={{ minWidth: 170 }}
            options={[
              { value: "auto", label: "自动(推荐)" },
              { value: "online", label: "仅计数,不存正文" },
              { value: "metadata", label: "存元数据与摘要" },
            ]}
          />
          <InfoIcon text={
            "auto = 邮件正文完整存本地,可离线检索与追问;" +
            "online = 只保留计数与实时状态,本机不存邮件内容;" +
            "metadata = 存主题/发件人/时间与摘要,不存正文原文。"
          } />
        </Space>

        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>抓取正文摘要</span>
          <Switch checked={a.snippet} onChange={(v) => setA("snippet", v)} />
          <InfoIcon text="开启后为每封邮件截取一段正文预览,便于在列表里快速识别。" />
        </Space>

        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>原文保留天数</span>
          <InputNumber
            min={0} value={a.retainDays}
            onChange={(v) => setA("retainDays", v)}
            placeholder="设为 0 表示永久保留"
            style={{ width: 190 }}
          />
          <InfoIcon text="超过该天数的本地原文自动清理;设为 0 表示永久保留。" />
        </Space>

        <Space wrap size={8} align="center">
          <span style={LAYOUT.rowLabel}>单封原文大小上限</span>
          <InputNumber
            min={0} value={a.rawMaxBytes}
            onChange={(v) => setA("rawMaxBytes", v)}
            placeholder="设为 0 表示无限制"
            addonAfter="字节"
            style={{ width: 220 }}
          />
          <InfoIcon text="超过该大小的原文只保留元数据;设为 0 表示无限制。" />
        </Space>
      </Space>
    </Card>
  );
}

/** 高级折叠面板(要求 B:isAdvancedOpen 单状态控制) */
function AdvancedCollapse({ isAdvancedOpen, onToggle, config, patch }) {
  return (
    <Collapse
      activeKey={isAdvancedOpen ? ["adv"] : []}
      onChange={(keys) => onToggle(keys.includes("adv"))}
      items={[{
        key: "adv",
        label: <Text strong>{isAdvancedOpen ? "▾ 收起高级策略配置" : "▶ 展开高级策略配置"}</Text>,
        children: (
          <Space direction="vertical" size={16} style={{ width: "100%" }}>
            <DeliveryPolicyCard config={config} patch={patch} />
            <PollingCard config={config} patch={patch} />
            <ArchiveCard config={config} patch={patch} />
          </Space>
        ),
      }]}
    />
  );
}

/* -------------------------------------------------------------------------- */
/*  C.【账号管理】—— 列表精致化 + Modal 抽离 + FolderPicker + OAuth 强引导        */
/* -------------------------------------------------------------------------- */

/** FolderPicker:默认只亮 INBOX,「自定义同步文件夹 ▸」原地平滑展开(要求 C) */
function FolderPicker({ email, value, onChange, onFetchFolders }) {
  const [expanded, setExpanded] = useState(false);
  const [options, setOptions] = useState(null);      // string[] | null
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const selected = value.length ? value : [];        // Set 语义用数组承载
  const toggle = (name) =>
    onChange(selected.includes(name) ? selected.filter((f) => f !== name) : [...selected, name]);

  const load = useCallback(async () => {
    if (!email) { setError("请先填写邮箱地址,再从服务器读取文件夹列表"); return; }
    setLoading(true); setError("");
    try {
      const list = await onFetchFolders(email);       // 网络极快,原地渲染
      setOptions(list?.length ? list : ["INBOX"]);
      setExpanded(true);
    } catch (e) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  }, [email, onFetchFolders]);

  return (
    <div>
      <Space size={8} align="center" wrap>
        <Checkbox checked disabled>INBOX(收件箱)</Checkbox>
        <Button type="link" size="small" loading={loading} onClick={load}>
          {expanded ? "重新读取" : "从服务器读取文件夹"}
        </Button>
        {options && (
          <a onClick={() => setExpanded(!expanded)} style={{ fontSize: 13 }}>
            自定义同步文件夹 {expanded ? "▾" : "▸"}
          </a>
        )}
      </Space>

      {email && !options && !loading && (
        <div style={{ ...LAYOUT.muted, marginTop: 2 }}>
          填写邮箱后可从服务器读取完整文件夹列表,默认仅同步收件箱。
        </div>
      )}

      <div className="mbx-folder-zone" data-open={String(expanded && !!options)}>
        {options && (
          <Checkbox.Group
            value={selected}
            onChange={(v) => onChange(v)}
            style={{ display: "flex", flexDirection: "column", gap: 4, padding: "8px 2px" }}
            options={options.map((name) => ({ label: name, value: name }))}
          />
        )}
      </div>

      {error && <Alert type="warning" showIcon message={error} style={{ marginTop: 6 }} />}
      <div style={{ ...LAYOUT.muted, marginTop: 4 }}>
        不勾选任何自定义文件夹 = 仅同步收件箱;勾选后只监控所选文件夹,其余完全隔离。
      </div>
    </div>
  );
}

/** 添加/编辑账号 Modal(要求 C:抽离主信息流 + OAuth 强引导) */
function AddAccountModal({
  open, editing, onClose, onSave, onAuthorize, onFetchFolders,
}) {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [needAuth, setNeedAuth] = useState(false);   // 保存成功但未授权 → 横幅+呼吸

  // 打开时以 editing 账号(或空账号)播种
  const seed = (acc) => ({
    email: acc?.email ?? "",
    alias: acc?.alias ?? "",
    defaultFolder: acc?.defaultFolder ?? "INBOX",
    imapHost: acc?.imapHost ?? "outlook.office365.com",
    imapPort: acc?.imapPort ?? 993,
    smtpHost: acc?.smtpHost ?? "smtp.office365.com",
    smtpPort: acc?.smtpPort ?? 587,
    folders: acc?.folders?.length ? [...acc.folders] : [],
  });
  // open 变化时重置(open 受控,常见受控 Modal 手法)
  if (open && draft === null) setDraft(seed(editing));
  if (!open && draft !== null) { setDraft(null); setNeedAuth(false); }

  const set = (k) => (v) => setDraft((d) => ({ ...d, [k]: v }));

  const save = async () => {
    if (!draft.email.trim()) return;
    setSaving(true);
    try {
      const authorized = await onSave({
        ...draft,
        email: draft.email.trim(),
        folders: draft.folders,                      // 数组直传(空数组=明确回默认)
      });
      if (authorized === false) setNeedAuth(true);   // 保存成功但未授权 → 强引导
      else onClose();
    } finally {
      setSaving(false);
    }
  };

  const isEdit = Boolean(editing?.email);

  return (
    <Modal
      open={open}
      title={isEdit ? `编辑邮箱账户 · ${editing?.alias || editing?.email}` : "添加邮箱账户"}
      onCancel={onClose}
      onOk={save}
      okText={isEdit ? "保存修改" : "添加账户"}
      cancelText="取消"
      confirmLoading={saving}
      destroyOnClose
      width={560}
    >
      {needAuth && (
        <Alert
          type="warning" showIcon banner
          message="账户已保存,尚未完成授权"
          description="该账户还没有完成 Microsoft 授权,收不到邮件。点击下方高亮的「立即授权」按钮,在弹出的页面输入设备码完成登录即可。"
          style={{ marginBottom: 16 }}
        />
      )}

      <Space direction="vertical" size={14} style={{ width: "100%" }}>
        <Space size={8} align="center">
          <span style={{ ...LAYOUT.rowLabel, width: 96 }}>邮箱地址</span>
          <Input
            value={draft.email}
            onChange={(e) => set("email")(e.target.value)}
            placeholder="name@outlook.com"
            disabled={isEdit}                    /* 邮箱是主键,编辑时不允许改 */
            style={{ width: 320 }}
          />
        </Space>
        <Space size={8} align="center">
          <span style={{ ...LAYOUT.rowLabel, width: 96 }}>账户别名</span>
          <Input
            value={draft.alias}
            onChange={(e) => set("alias")(e.target.value)}
            placeholder="给这个邮箱起个好认的名字(可选)"
            style={{ width: 320 }}
          />
        </Space>

        <Divider style={{ margin: "2px 0" }} />

        <div>
          <Space size={4} align="center" style={{ marginBottom: 6 }}>
            <span style={LAYOUT.rowLabel}>同步文件夹</span>
            <InfoIcon text="决定检测哪些文件夹里的新邮件;默认仅收件箱,可多选实现数据隔离。" />
          </Space>
          <FolderPicker
            email={draft.email.trim()}
            value={draft.folders}
            onChange={set("folders")}
            onFetchFolders={onFetchFolders}
          />
        </div>

        <Divider style={{ margin: "2px 0" }} />

        <Space size={8} align="center" wrap>
          <span style={{ ...LAYOUT.rowLabel, width: 96 }}>服务器参数</span>
          <Input value={draft.imapHost} onChange={(e) => set("imapHost")(e.target.value)} addonBefore="IMAP" style={{ width: 210 }} />
          <InputNumber value={draft.imapPort} onChange={set("imapPort")} style={{ width: 84 }} />
        </Space>
        <Space size={8} align="center" wrap>
          <span style={{ ...LAYOUT.rowLabel, width: 96 }} />
          <Input value={draft.smtpHost} onChange={(e) => set("smtpHost")(e.target.value)} addonBefore="SMTP" style={{ width: 210 }} />
          <InputNumber value={draft.smtpPort} onChange={set("smtpPort")} style={{ width: 84 }} />
        </Space>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Text type="secondary" style={LAYOUT.muted}>
            一般无需修改服务器参数;个人 Outlook 账户保持默认即可。
          </Text>
          {isEdit && (
            <Button
              type={needAuth ? "primary" : "default"}
              className={needAuth ? "mbx-auth-breath" : ""}
              onClick={() => onAuthorize(editing.email)}
            >
              立即授权
            </Button>
          )}
        </div>
      </Space>
    </Modal>
  );
}

/** 已绑定邮箱账户(要求 C:List + Badge + 图标操作;严禁 group_accounts 上界面) */
function AccountsCard({ accounts, onEdit, onDelete, onAdd, onAuthorize }) {
  return (
    <Card
      size="small"
      title="📧 已绑定邮箱账户"
      extra={<Button type="primary" size="small" onClick={onAdd}>+ 添加邮箱账户</Button>}
    >
      {accounts.length === 0 ? (
        <Empty description="尚未绑定邮箱账户" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <List
          dataSource={accounts}
          renderItem={(acc) => (
            <List.Item
              className="mbx-account-row"
              style={{ padding: "8px 6px", borderRadius: 6 }}
              actions={[
                <Tooltip key="edit" title="编辑账户与同步文件夹">
                  <Button type="text" size="small" onClick={() => onEdit(acc)}>📝</Button>
                </Tooltip>,
                <Popconfirm
                  key="del"
                  title="删除该账户?"
                  description="仅解除绑定,不删除服务器上任何邮件。"
                  okText="删除" cancelText="取消"
                  onConfirm={() => onDelete(acc.email)}
                >
                  <Button type="text" size="small" danger>🗑️</Button>
                </Popconfirm>,
              ]}
            >
              <List.Item.Meta
                title={
                  <Space size={8}>
                    <Text strong>{acc.alias || acc.email}</Text>
                    {!acc.alias && null}
                    {acc.source === "deploy" && (
                      <Tag style={{ marginInlineEnd: 0 }}>部署配置</Tag>
                    )}
                  </Space>
                }
                description={
                  <Space size={10}>
                    <Text type="secondary" style={{ fontSize: 13 }}>{acc.email}</Text>
                    <Badge
                      status={acc.authorized ? "success" : "warning"}
                      text={
                        acc.authorized
                          ? <Text type="secondary" style={{ fontSize: 12 }}>已授权</Text>
                          : <Text type="warning" style={{ fontSize: 12 }}>待授权</Text>
                      }
                    />
                    {acc.folders?.length > 1 && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        同步 {acc.folders.length} 个文件夹
                      </Text>
                    )}
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      )}
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/*  根组件:纯受控;所有可变性由宿主 state 持有,便于与桥接层(bridge)对接          */
/* -------------------------------------------------------------------------- */

export default function MailboxSettings({
  config, onPatch,                       // settings 受控:{notify,watcher,archive}
  accounts, onSaveAccount, onDeleteAccount, onAuthorize, onFetchFolders,
  targetsModel,                          // {bots,targets,refreshing,refresh}
}) {
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);   // 要求 B
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);

  const openAdd = () => { setEditing(null); setModalOpen(true); };
  const openEdit = (acc) => { setEditing(acc); setModalOpen(true); };

  return (
    <div style={LAYOUT.wrap}>
      <style>{GLOBAL_CSS}</style>
      <Space direction="vertical" size={16} style={{ width: "100%" }}>

        <NotificationBasicsCard config={config} patch={onPatch} targetsModel={targetsModel} />

        <AdvancedCollapse
          isAdvancedOpen={isAdvancedOpen}
          onToggle={setIsAdvancedOpen}
          config={config}
          patch={onPatch}
        />

        <AccountsCard
          accounts={accounts}
          onAdd={openAdd}
          onEdit={openEdit}
          onDelete={onDeleteAccount}
          onAuthorize={onAuthorize}
        />

      </Space>

      <AddAccountModal
        open={modalOpen}
        editing={editing}
        onClose={() => setModalOpen(false)}
        onSave={onSaveAccount}
        onAuthorize={onAuthorize}
        onFetchFolders={onFetchFolders}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  submit payload 组装:UI 内部形态 → 后端契约形态(关键词 join、时间 HH:MM)      */
/* -------------------------------------------------------------------------- */

export function buildPayload(config) {
  return {
    notify: {
      ...config.notify,
      skipKeywords: config.notify.skipKeywords,   // 已是逗号串(TagInput onChange 时 join)
      onlyKeywords: config.notify.onlyKeywords,
      digestTime: config.notify.digestTime,       // "HH:MM"
      quietStart: config.notify.quietStart,       // "HH:MM"
      quietEnd: config.notify.quietEnd,           // "HH:MM"
    },
    watcher: { ...config.watcher },
    archive: { ...config.archive },
  };
}

/* -------------------------------------------------------------------------- */
/*  Demo:最小 mock 接线,便于在任何 React 18 工程里直接预览                       */
/* -------------------------------------------------------------------------- */

export function MailboxSettingsDemo() {
  const [config, setConfig] = useState({
    notify: {
      botId: "bot-1", targetId: "tgt-1", mode: "auto",
      importanceThreshold: 70, batchMax: 5,
      digestEnabled: true, digestTime: "08:00",
      quietStart: "23:00", quietEnd: "07:30",
      skipKeywords: "订阅,广告", onlyKeywords: "",
    },
    watcher: { enabled: true, pollIntervalSeconds: 60 },
    archive: { mode: "auto", snippet: true, retainDays: 30, rawMaxBytes: 0 },
  });
  const [accounts, setAccounts] = useState([
    { email: "peer@example.org", alias: "Acme 科技", authorized: true, source: "runtime", folders: ["INBOX"] },
    { email: "me@example.org", alias: "", authorized: false, source: "runtime", folders: ["INBOX", "INBOX/Projects"] },
  ]);
  const [refreshing, setRefreshing] = useState(false);

  const targetsModel = {
    bots: [{ value: "bot-1", label: "工作助手 Bot" }],
    targets: [{ value: "tgt-1", label: "Telegram · 私聊" }],
    refreshing,
    refresh: () => { setRefreshing(true); setTimeout(() => setRefreshing(false), 600); },
  };

  const onFetchFolders = async (email) => {
    await new Promise((r) => setTimeout(r, 400));          // 真实实现:POST /api/mailbox/folders
    return ["INBOX", "INBOX/Projects", "Junk", "Sent", "Deleted", "Archive"];
  };

  const onSaveAccount = async (acc) => {
    setAccounts((list) => {
      const i = list.findIndex((a) => a.email === acc.email);
      const merged = { ...(i >= 0 ? list[i] : {}), ...acc, authorized: i >= 0 ? list[i].authorized : false };
      return i >= 0 ? list.map((a, j) => (j === i ? merged : a)) : [...list, merged];
    });
    return false;                                          // 新账户未授权 → 触发强引导
  };

  const onDeleteAccount = async (email) =>
    setAccounts((list) => list.filter((a) => a.email !== email));

  const onAuthorize = (email) => {
    console.log("OAuth2 设备码流:", email);                 // 真实实现:打开授权引导
    setAccounts((list) => list.map((a) => (a.email === email ? { ...a, authorized: true } : a)));
  };

  return (
    <>
      <MailboxSettings
        config={config}
        onPatch={(patch) => setConfig((c) => ({
          notify: { ...c.notify, ...patch.notify },
          watcher: { ...c.watcher, ...patch.watcher },
          archive: { ...c.archive, ...patch.archive },
        }))}
        accounts={accounts}
        onSaveAccount={onSaveAccount}
        onDeleteAccount={onDeleteAccount}
        onAuthorize={onAuthorize}
        onFetchFolders={onFetchFolders}
        targetsModel={targetsModel}
      />
      <div style={{ maxWidth: 760, margin: "16px auto", textAlign: "center" }}>
        <Button
          type="primary"
          onClick={() => console.log("submit payload =", JSON.stringify(buildPayload(config), null, 2))}
        >
          保存设置(打印 payload)
        </Button>
      </div>
    </>
  );
}
