// lib/imap.js — 纯 Node IMAP over TLS(面向 Outlook/Hotmail 个人邮箱)。
//
// 协议层:tagged 命令 + 无标签响应 + {N} 字面量状态机。
//   行尾字面量声明: … {N} \r\n → 紧接 N 字节(可含换行)→ 回行模式
//   独立字面量行:   {N} → 同上
// 认证: AUTHENTICATE XOAUTH2 <base64>(一步完成,2xx 直接收尾)。
// 全部 FETCH 用 BODY.PEEK 变体,读写 SELECT 下也不翻 \Seen。
// MOVE: 有 MOVE 能力直接 UID MOVE;否则 COPY + \Deleted + EXPUNGE 兜底。

import tls from "node:tls";
import { decodeHeaderWord, parseHeaders, parseMime } from "./mime.js";
import { decodeMutf7, encodeMutf7 } from "./mutf7.js";

export class ImapError extends Error {}

/** TLS 连接器:默认 `tls.connect`,测试里换成 `net.connect` 就能对**明文假服务器**
 *  跑真实协议对话(R2,2026-11-29)。生产路径永远走默认值。 */
let tlsConnector = (opts, cb) => tls.connect(opts, cb);
export function setConnectorForTest(fn) {
  tlsConnector = typeof fn === "function" ? fn : (opts, cb) => tls.connect(opts, cb);
}

const XOAUTH2_B64 = (user, token) =>
  Buffer.from(`user=${user}\u0001auth=Bearer ${token}\u0001\u0001`).toString("base64");

class ImapConnection {
  constructor() {
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.tag = 0;
    this.pending = new Map(); // tag → command 状态
    this.current = null;      // 正在等待完成的命令
    this.litLeft = 0;
    this.litChunks = [];
    this.afterLiteral = false; // 字面量收尾后,下一行是同一响应的续行
    this.destroyed = false;
  }

  /** 连接 + XOAUTH2 认证 + CAPABILITY。 */
  connect(host, port, user, token) {
    const self = this;
    return new Promise((resolve, reject) => {
      const sock = tlsConnector({ host, port: port || 993, servername: host }, () => {
        self.sock = sock;
        // 绝不调用 sock.setEncoding(...):哪怕传 null 也会把流切成「字符串模式」
        // (底层 StringDecoder 默认按 utf8 解码),_onData 收到的就是 string 而非 Buffer,
        // Buffer.concat 立刻抛 ERR_INVALID_ARG_TYPE;而这个异常发生在 socket 的 data
        // 事件里、不在任何 Promise 链上,会直接打死 host 进程(GUI 随即 503)。
        // 不设编码即拿到 Buffer —— IMAP 是二进制安全的,字面量必须按字节处理。
        sock.on("data", (d) => self._onData(d));
        sock.on("error", (e) => self._fatal(e));
        sock.on("end", () => self._fatal(new ImapError("connection closed by server")));
        sock.setTimeout(30_000, () => self._fatal(new ImapError("socket timeout")));
        self.command("CAPABILITY").then((cap) => {
          // 服务器的 greeting("* OK ... ready")可能与 CAPABILITY 响应同批到达并被
          // 记进 lines,只取真正的 CAPABILITY 行,否则能力集会被 greeting 污染。
          self.capabilities = cap.lines
            .filter((l) => /^\* CAPABILITY\b/i.test(l))
            .join("\n").toUpperCase();
          return self.command(`AUTHENTICATE XOAUTH2 ${XOAUTH2_B64(user, token)}`);
        }).then((auth) => {
          void auth;
          resolve(self);
        }).catch(reject);
      });
      sock.on("error", (e) => { if (!self.sock) reject(e); }); // 握手前
    });
  }

  _fatal(err) {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    try { this.sock?.destroy(); } catch {}
  }

  command(raw) {
    if (!this.sock) throw new ImapError("not connected");
    const tag = `A${String(++this.tag).padStart(4, "0")}`;
    const state = { tag, lines: [], literal: null, reject: null };
    state.promise = new Promise((resolve, reject) => {
      state.resolve = resolve;
      state.reject = (e) => { this.pending.delete(tag); reject(e); };
    });
    this.pending.set(tag, state);
    this.current = state;
    this.sock.write(`${tag} ${raw}\r\n`);
    return state.promise;
  }

  /** 带字面量的命令(APPEND 用)。
   *
   *  IMAP 的 APPEND 是**同步字面量**:先发命令行 + `{N}`,服务器回 `+ `(续行请求)
   *  之后才把 N 个字节写出去。所以不能复用 command():它一次就把整行写完。
   *  服务器若直接回 tagged NO/BAD(文件夹不存在、超配额),那一步就 reject,
   *  不会干等续行(等不到就会一直挂到 socket 超时)。
   */
  commandWithLiteral(rawHead, bytes) {
    if (!this.sock) throw new ImapError("not connected");
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ""), "utf8");
    const tag = `A${String(++this.tag).padStart(4, "0")}`;
    const state = { tag, lines: [], literal: null, reject: null, onContinue: null };
    state.promise = new Promise((resolve, reject) => {
      state.resolve = resolve;
      state.reject = (e) => { this.pending.delete(tag); reject(e); };
    });
    this.pending.set(tag, state);
    this.current = state;
    state.onContinue = () => {
      try {
        this.sock.write(buf);
        this.sock.write("\r\n"); // 字面量后的行尾(服务器要靠它知道命令结束)
      } catch (e) {
        state.reject(e instanceof Error ? e : new ImapError(String(e)));
      }
    };
    this.sock.write(`${tag} ${rawHead} {${buf.length}}\r\n`);
    return state.promise;
  }

  _onData(chunk) {
    // 兜底:data 事件里抛出的任何异常必须就地转成「本次请求失败」。
    // 宿主进程里一个未捕获异常 = 整个 DSH 崩溃,所以这里不容许漏出去。
    try {
      this._feed(chunk);
    } catch (err) {
      this._fatal(err instanceof Error ? err : new ImapError(String(err)));
    }
  }

  /** 真正的解析状态机;异常统一由 _onData 兜住。 */
  _feed(chunk) {
    // 防御:万一 data 事件给了字符串(编码被意外设置),按 latin1 还原字节
    if (typeof chunk === "string") chunk = Buffer.from(chunk, "latin1");
    this.buf = Buffer.concat([this.buf, chunk]);
    while (true) {
      if (this.litLeft > 0) {
        // 本批数据吃完但字面量还没收全 → 退出等下一批。
        // 少了这一行,take 会恒为 0、litLeft 永不减少,while 变成死循环把
        // host 进程卡死(比崩溃更难查),而字面量跨 chunk 是常态。
        if (this.buf.length === 0) break;
        const take = Math.min(this.litLeft, this.buf.length);
        this.litChunks.push(this.buf.subarray(0, take));
        this.buf = this.buf.subarray(take);
        this.litLeft -= take;
        if (this.litLeft > 0) continue;
        // 字面量收尾后通常紧跟 \r\n(属于字面量后的行尾),剥掉
        if (this.buf.length >= 2 && this.buf[0] === 0x0d && this.buf[1] === 0x0a) this.buf = this.buf.subarray(2);
        if (this.current) this.current.literal = Buffer.concat(this.litChunks);
        this.litChunks = [];
        // 同一响应行的剩余部分(如 " FLAGS (\Seen))"、" UID 4512)")会在下一行
        // 到达,它属于刚才那条 untagged 行,必须拼回去,否则 FLAGS/UID 丢失
        // (mailbox_list 的已读/未读就全是错的)。
        this.afterLiteral = true;
        continue;
      }
      const nl = this.buf.indexOf(0x0a);
      if (nl === -1) break;
      let line = this.buf.subarray(0, nl).toString("latin1");
      this.buf = this.buf.subarray(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (this.afterLiteral) {
        this.afterLiteral = false;
        if (this.current && this.current.lines.length) {
          this.current.lines[this.current.lines.length - 1] += line;
        } else {
          this._routeLine(line);
        }
        // 续行本身也可能再声明一个字面量(一个响应里多段 FETCH)
        const mc = line.match(/(\{(\d+)\*?})\s*$/);
        if (mc && this.current) {
          this.litLeft = parseInt(mc[2], 10);
          this.litChunks = [];
          if (this.litLeft === 0) this.current.literal = Buffer.alloc(0);
        }
        continue;
      }
      // 行尾字面量声明。**必须带结尾的 \}** —— 少了它,真实的 "{22430}" 永远
      // 匹配不上,FETCH 的正文与头部会全部丢失(实测踩过这个坑)。
      const m = line.match(/(\{(\d+)\*?})\s*$/);
      if (m && this.current) {
        const head = line.slice(0, m.index).trimEnd();
        if (head) this._routeLine(head);
        this.litLeft = parseInt(m[2], 10);
        this.litChunks = [];
        if (this.litLeft === 0) {
          this.current.literal = Buffer.alloc(0);
          continue;
        }
        continue;
      }
      // 独立字面量行
      const s = line.match(/^\{(\d+)\*?}$/);
      if (s && this.current) {
        this.litLeft = parseInt(s[1], 10);
        this.litChunks = [];
        if (this.litLeft === 0) this.current.literal = Buffer.alloc(0);
        continue;
      }
      this._routeLine(line);
    }
  }

  _routeLine(line) {
    // 续行请求(`+ Ready for literal data`):带字面量的命令在这里才把正文写出去
    if (line.startsWith("+")) {
      const cur = this.current;
      if (cur && typeof cur.onContinue === "function") {
        const fn = cur.onContinue;
        cur.onContinue = null;
        fn();
      }
      return;
    }
    const tagM = line.match(/^([A-Z]\d+) (OK|NO|BAD)\s?([\s\S]*)$/);
    if (tagM) {
      const state = this.pending.get(tagM[1]);
      this.pending.delete(tagM[1]);
      if (this.current === state) this.current = null;
      if (!state) return; // 迟到/未知 tag:忽略,不能把 data 事件炸成致命错误
      state.onContinue = null; // 已经收尾,不再等续行
      state.done = tagM[3];    // tagged 行的后半段(如 "APPEND completed (APPENDUID 1 2)")
      if (tagM[2] === "OK") state.resolve({ lines: state.lines, literal: state.literal, done: state.done });
      else state.reject(new ImapError(`${tagM[1]} ${tagM[2]}: ${tagM[3].trim()}`));
      return;
    }
    if (line.startsWith("*") && this.current) this.current.lines.push(line);
    // 无标签行路由到最近未完成的命令;乱序/迟到响应 v1 忽略
  }

  close() {
    this.destroyed = true;
    try { this.sock?.end(); } catch {}
    try { this.sock?.destroy(); } catch {}
  }
}

// ---- 高层客户端 ----------------------------------------------------------

const ENVELOPE_FIELDS = "FROM TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES MIME-VERSION CONTENT-TYPE";

/** 非 ASCII(中文)检索走本地过滤时最多回扫多少封。
 *  每封一次 FETCH(状态机不支持一个响应里多个字面量),所以不能设太大。
 *  R7(2026-11-30):中文检索只能走这条路,所以从 80 提到 200(每封一次 FETCH,
 *  信封只有头部几百字节;实测 200 封约 2~4 秒,可接受)。 */
const LOCAL_SCAN_CAP = 200;
/** 正文条件(中文)时最多抓几封整封来比对:整封是大对象,别把 200 封都拖下来。 */
const LOCAL_BODY_CAP = 30;
/** 搜索条件的字符串归一(undefined/null → "")。 */
function strOf(v) {
  return v === undefined || v === null ? "" : String(v).trim();
}

export class ImapClient {
  constructor(account, token) {
    this.account = account;
    this.token = token;
    this.conn = new ImapConnection();
    this._folder = null;
  }

  async connect() {
    await this.conn.connect(this.account.imapHost, this.account.imapPort, this.account.email, this.token);
    return this;
  }

  close() { this.conn.close(); }

  has(cap) { return (this.conn.capabilities ?? "").includes(cap); }

  /** SELECT 指定文件夹(全部读操作用 PEEK,不翻 \Seen)。 */
  async open(folder = this.account.defaultFolder) {
    const r = await this.conn.command(`SELECT "${encodeMutf7(folder)}"`);
    const info = { name: folder, messages: 0, uidValidity: null, uidNext: null };
    for (const line of r.lines) {
      // SELECT 回的是 "* 231 EXISTS"(不是 MESSAGES),两者都认
      const mv = line.match(/^\* (\d+) (EXISTS|MESSAGES)$/i);
      if (mv) info.messages = parseInt(mv[1], 10);
      const uv = line.match(/UIDVALIDITY (\d+)/i);
      if (uv) info.uidValidity = parseInt(uv[1], 10);
      const un = line.match(/UIDNEXT (\d+)/i);
      if (un) info.uidNext = parseInt(un[1], 10);
    }
    this._folder = folder;
    return info;
  }

  /** LIST → [{name, flags[], separator?}]
   *  Microsoft 连分隔符都是带引号的(`"/"`),名字可能是带引号字符串或裸原子;
   *  正则必须同时容忍这两种写法 —— 否则一条都匹配不上(mailbox_folders 返回空)。 */
  async listFolders() {
    const r = await this.conn.command('LIST "" "*"');
    const folders = [];
    for (const line of r.lines) {
      const m = line.match(/^\* LIST \(([^)]*)\)\s+(?:"([^"]*)"|(\S+))\s+(.*)$/);
      if (!m) continue;
      const flags = (m[1].match(/[\\$A-Za-z0-9_-]+/g) ?? []).map((s) => s.replace(/^\\/, ""));
      const sep = m[2] ?? m[3] ?? "/";
      let name = (m[4] ?? "").trim();
      if (name.startsWith('"') && name.endsWith('"')) {
        name = name.slice(1, -1).replace(/\\(.)/g, "$1");
      }
      if (!name || /^\{\d+\}$/.test(name)) continue; // 字面量形式的名字取不到(极罕见),跳过
      // 名字是 modified UTF-7:解码后给用户看/给工具用;发命令时再 encode 回去
      folders.push({ name: decodeMutf7(name), flags, separator: sep });
    }
    return folders;
  }

  /** STATUS 指定文件夹。
   *  Microsoft 的名字多为**不带引号**的裸原子(仅含空格时才加引号),行尾还会多一个
   *  空格 —— 两种写法都要认、尾空格也要容忍,否则解析结果恒为 {}。 */
  async status(folder) {
    const r = await this.conn.command(`STATUS "${encodeMutf7(folder)}" (MESSAGES UNSEEN UIDVALIDITY UIDNEXT)`);
    const out = {};
    for (const line of r.lines) {
      const m = line.match(/^\* STATUS (?:"([^"]*)"|(\S+))\s+\(([^)]*)\)\s*$/);
      if (!m) continue;
      for (const tok of (m[3] ?? "").match(/[A-Z]+\s+\d+/g) ?? []) {
        const [k, v] = tok.split(/\s+/);
        out[k.toLowerCase()] = parseInt(v, 10);
      }
      break;
    }
    return out;
  }

  /** UID SEARCH(criteria) → uid[](升序)。
   *
   *  criteria: { unseen, seen, since, until, from, to, subject, body(别名 text) }
   *
   *  **非 ASCII 检索在 Exchange 上没有服务端解法**(2026-11-30 真机探针逐条实测):
   *    ① 裸 UTF-8 字符串            → `A0004 BAD: Command Error. 11`
   *    ② `CHARSET UTF-8` + 引号字符串 → `A0004 BAD: Command Error. 11`
   *    ③ `CHARSET UTF-8` + 字面量     → **连接被服务器直接断开**
   *  所以这里**不**试 CHARSET:每次工具调用都是新连接、尝试必然失败,白付一次
   *  BAD 往返还多一条日志;真支持 CHARSET 的服务器(Gmail/dovecot)等 R5 多服务商
   *  时再按 provider 打开。当前策略分两层:
   *    ① 纯 ASCII:服务端一把梭(含 FROM/TO/SUBJECT/TEXT,覆盖整个文件夹);
   *    ② 含非 ASCII:服务端只筛日期/未读,客户端按子串过滤最近 LOCAL_SCAN_CAP 封;
   *       有正文条件时才抓正文(上限 LOCAL_BODY_CAP 封),没有就不抓。
   *  代价写明在返回值里(`localScan: true`)—— 用户该知道"这次只翻了最近 N 封"。 */
  async uidSearch(criteria = {}) {
    const c = {
      unseen: criteria.unseen === true,
      seen: criteria.seen === true,
      since: criteria.since,
      until: criteria.until,
      from: strOf(criteria.from),
      to: strOf(criteria.to),
      subject: strOf(criteria.subject),
      body: strOf(criteria.body ?? criteria.text),
    };
    const textual = ["from", "to", "subject", "body"].filter((k) => c[k]);
    const nonAscii = textual.some((k) => /[^\x00-\x7F]/.test(c[k]));

    if (!textual.length || !nonAscii) {
      try {
        return await this._searchRaw(ImapClient.searchKeys(c));
      } catch (e) {
        // 纯 ASCII 也被拒(极少见):退回「只按日期/未读筛 + 本地过滤」,别让搜索整个失败
        if (!textual.length) throw e;
        const all = await this._searchRaw(ImapClient.searchKeys(c, { skipText: true }));
        const r = await this._filterLocal(all, c);
        r.localScan = true;
        return r;
      }
    }
    const all = await this._searchRaw(ImapClient.searchKeys(c, { skipText: true }));
    const out = await this._filterLocal(all, c);
    out.localScan = true;
    return out;
  }

  /** 组装 SEARCH 键集(不做 IO)。skipText:只留日期/未读。 */
  static searchKeys(c, { skipText = false } = {}) {
    const parts = [];
    if (c.unseen) parts.push("UNSEEN");
    if (c.seen) parts.push("SEEN");
    if (c.since) parts.push(`SINCE "${ImapClient.imapDate(new Date(c.since))}"`);
    if (c.until) parts.push(`BEFORE "${ImapClient.imapDate(new Date(c.until))}"`);
    if (!skipText) {
      if (c.from) parts.push(`FROM "${escapeImap(c.from)}"`);
      if (c.to) parts.push(`TO "${escapeImap(c.to)}"`);
      if (c.subject) parts.push(`SUBJECT "${escapeImap(c.subject)}"`);
      if (c.body) parts.push(`TEXT "${escapeImap(c.body)}"`);
    }
    return parts.length ? parts.join(" ") : "ALL";
  }

  async _searchRaw(keys) {
    const r = await this.conn.command(`UID SEARCH ${keys}`);
    for (const line of r.lines) {
      const m = line.match(/^\* SEARCH (.*)$/);
      if (m) return m[1].trim() ? m[1].trim().split(/\s+/).map(Number) : [];
    }
    return [];
  }

  /** 客户端过滤:信件头用信封,正文条件才抓整封(上限 LOCAL_BODY_CAP)。 */
  async _filterLocal(uids, c) {
    const need = ["from", "to", "subject", "body"].filter((k) => c[k]);
    if (!need.length || !uids.length) return uids;
    const window = uids.slice(-LOCAL_SCAN_CAP);
    const envs = await this.fetchEnvelopes(window);
    const ok = (hay, want) => String(hay ?? "").toLowerCase().includes(String(want).toLowerCase());
    let hit = envs.filter((e) => {
      if (c.from && !ok(e.from, c.from)) return false;
      if (c.to && !(ok(e.to, c.to) || ok(e.cc, c.to))) return false;
      if (c.subject && !ok(e.subject, c.subject)) return false;
      return true;
    });
    if (c.body) {
      const probe = hit.slice(-LOCAL_BODY_CAP);
      const kept = [];
      for (const e of probe) {
        try {
          const parsed = parseMime(await this.fetchFull(e.uid));
          if (ok(parsed.bodyText, c.body)) kept.push(e);
        } catch { /* 单封读不出来不该拖垮整次搜索 */ }
      }
      hit = kept;
    }
    return hit.map((e) => e.uid);
  }

  /** 水位检索:UID SEARCH UID <since+1>:* → 严格大于水位的 uid(升序,最多 limit 个)。
   *  调用前必须已 open(folder) —— SEARCH 只在 SELECTED 态合法。
   *  ⚠️ Exchange 的坑:当 from 大于当前最大 UID 时,`UID n:*` 会**返回全部邮件**
   *  (而不是空),所以这里必须按 uid > sinceUid 再过滤一遍,否则水位会被打回起点。 */
  async searchUidsSince(sinceUid, limit = 20) {
    const since = Number(sinceUid) || 0;
    const r = await this.conn.command(`UID SEARCH UID ${since + 1}:*`);
    let uids = [];
    for (const line of r.lines) {
      const m = line.match(/^\* SEARCH (.*)$/);
      if (m) { uids = m[1].trim() ? m[1].trim().split(/\s+/).map(Number) : []; break; }
    }
    return uids.filter((u) => Number.isFinite(u) && u > since).slice(0, Math.max(1, Number(limit) || 20));
  }

  /** 状态回同步(2026-10-31):批量取 FLAGS。返回 [{uid, flags, seen}](按 uid 升序);
   *  **服务器已不存在的 uid 不会出现在返回里** —— 调用方据此识别「已移走/删除」。
   *  只取 FLAGS 不碰 BODY,一封几十字节,500 封一次往返也无压力。 */
  async fetchFlags(uids) {
    const list = [...new Set((uids ?? []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
    const out = new Map();
    const CHUNK = 200;
    for (let i = 0; i < list.length; i += CHUNK) {
      const set = list.slice(i, i + CHUNK).join(",");
      const r = await this.conn.command(`UID FETCH ${set} (FLAGS)`);
      for (const line of r.lines) {
        // 形如 `* 5 FETCH (FLAGS (\Seen) UID 42)`;UID 与 FLAGS 顺序服务端自定,都在括号里解析
        const m = line.match(/\bFETCH \((.*)\)\s*$/);
        if (!m) continue;
        const um = m[1].match(/\bUID (\d+)/);
        if (!um) continue;
        const fm = m[1].match(/FLAGS \(([^)]*)\)/);
        const flags = fm && fm[1].trim() ? fm[1].trim().split(/\s+/) : [];
        out.set(Number(um[1]), { uid: Number(um[1]), flags, seen: flags.includes("\\Seen") });
      }
    }
    return [...out.values()].sort((a, b) => a.uid - b.uid);
  }

  /** 取信封:逐 UID 取 HEADER.FIELDS(字面量即头部块)。
   * 返回与 uids 等长的信封数组(顺序一致)。 */
  async fetchEnvelopes(uids) {
    const spec = `BODY.PEEK[HEADER.FIELDS (${ENVELOPE_FIELDS})]`;
    const out = [];
    for (const uid of uids) {
      let literal = null;
      let flags = [];
      try {
        const r = await this.conn.command(`UID FETCH ${uid} (${spec} FLAGS)`);
        literal = r.literal;
        for (const line of r.lines) {
          const fm = line.match(/FLAGS \(([^)]*)\)/);
          if (fm) flags = fm[1].trim() ? fm[1].trim().split(/\s+/) : [];
          // 未置 \Seen 时 Microsoft 回 FLAGS ()
        }
      } catch (e) {
        out.push({ uid, error: String(e.message), flags, seen: false });
        continue;
      }
      // UID 空洞:Exchange/Outlook 的 UID 序列不连续(被删的信会留下空缺),服务端对
      // 不存在的 UID 回的是 `OK` 但**不带任何 FETCH 数据**,于是 literal 为 null。
      // 这种情况必须跳过 —— 否则会造出一个 subject/from 全 null 的"幽灵信封",
      // 混进列表、搜索与 uid 计数里(2026-11-29 清理测试邮件时实测踩到)。
      if (!literal) continue;
      const h = parseHeaders(literal?.toString("latin1") ?? "");
      out.push({
        uid,
        subject: h["subject"] ? decodeHeaderWord(h["subject"]) : null,
        from: h["from"] ? decodeHeaderWord(h["from"]) : null,
        to: h["to"] ? decodeHeaderWord(h["to"]) : null,
        cc: h["cc"] ? decodeHeaderWord(h["cc"]) : null,
        date: h["date"] || null,
        message_id: h["message-id"] || null,
        in_reply_to: h["in-reply-to"] || null,
        references: h["references"] || null,
        content_type: h["content-type"] || null,
        flags,
        seen: flags.includes("\\Seen"),
      });
    }
    return out;
  }

  /** 取整封(BODY.PEEK[]) → 原始字节。 */
  async fetchFull(uid) {
    const r = await this.conn.command(`UID FETCH ${uid} (BODY.PEEK[])`);
    if (!r.literal) throw new ImapError(`fetch uid ${uid} 无正文`);
    return r.literal;
  }

  /** 标记已读/未读。 */
  async setSeen(uid, seen) {
    await this.conn.command(`UID STORE ${uid} ${seen ? "+" : "-"}FLAGS (\\Seen)`);
  }

  /** 批量标已读/未读(R1,2026-11-29):一条 `UID STORE` 打一串 uid。
   *
   *  整文件夹的未读可能有上千封,逐封 STORE 是上千次往返;IMAP 的集合语法
   *  (`1,2,3` / `1:5`)本身就是为这件事设计的。返回实际下发的 uid 个数。 */
  async setSeenBulk(uids, seen) {
    const list = (Array.isArray(uids) ? uids : [])
      .map((u) => Number(u))
      .filter((u) => Number.isFinite(u) && u > 0);
    if (!list.length) return 0;
    await this.conn.command(`UID STORE ${list.join(",")} ${seen ? "+" : "-"}FLAGS (\\Seen)`);
    return list.length;
  }

  /** APPEND 一封邮件到指定文件夹(发信后写「已发送」用,B4/2026-11-29)。
   *
   *  必须与 SMTP 发出去的是**同一份原始字节** —— 抄送自己的方案会在收件箱里多一份
   *  副本、还污染未读与通知,所以宁可在这里追加。
   *  flags 默认 `\Seen`:自己发的信不该在 Sent 里显示未读。
   *  返回服务器给的 uid(UUIDPLUS 的 APPENDUID),拿不到就 null。
   */
  async append(folder, raw, { flags = ["\\Seen"] } = {}) {
    const list = (Array.isArray(flags) ? flags : []).filter(Boolean);
    const head = `APPEND "${encodeMutf7(folder)}"${list.length ? ` (${list.join(" ")})` : ""}`;
    const r = await this.conn.commandWithLiteral(head, raw);
    // UIDPLUS 的 APPENDUID 在 tagged 行里(不在 `* ` 开头的 untagged 行里)
    const done = String(r.done ?? "");
    const m = done.match(/APPENDUID\s+\d+\s+(\d+)/i);
    if (m) return Number(m[1]);
    for (const line of r.lines ?? []) {
      const lm = line.match(/APPENDUID\s+\d+\s+(\d+)/i);
      if (lm) return Number(lm[1]);
    }
    return null;
  }

  /** 找「已发送」文件夹:优先 SPECIAL-USE `\Sent`,再按常见名字回退。
   *  找不到或 LIST 失败时回退 `Sent Items`(Exchange 的默认名)。 */
  async findSentFolder() {
    try {
      const folders = await this.listFolders();
      const byAttr = folders.find((f) => (f.flags ?? []).some((x) => /^sent$/i.test(String(x))));
      if (byAttr) return byAttr.name;
      for (const want of ["Sent Items", "Sent", "已发送", "已发送邮件", "已傳送郵件", "Sent Messages"]) {
        const hit = folders.find((f) => String(f.name).toLowerCase() === want.toLowerCase());
        if (hit) return hit.name;
      }
    } catch { /* LIST 失败(权限/超时)就用默认名兜底,由 APPEND 自己报错 */ }
    return "Sent Items";
  }

  /** 这条 Message-ID 已经在该文件夹里了吗(APPEND 幂等用)→ uid 或 null。
   *  重试/兜底路径会重复调用送出流程,靠它避免同一封信在 Sent 里出现两份。 */
  async findUidByMessageId(folder, messageId) {
    const id = String(messageId ?? "").trim();
    if (!id || !folder) return null;
    await this.open(folder);
    const r = await this.conn.command(`UID SEARCH HEADER Message-ID "${escapeImap(id)}"`);
    for (const line of r.lines ?? []) {
      const m = line.match(/^\* SEARCH (.*)$/);
      if (m && m[1].trim()) return Number(m[1].trim().split(/\s+/)[0]);
    }
    return null;
  }

  /** 「刚发出去的这封」是否已经在文件夹里了 —— 专治 Exchange/Outlook 的**自动存档**。
   *
   *  2026-11-29 真机实测:Outlook 在 SMTP 收下这封信后 1~2 秒会自己往 Sent 存一份
   *  (它重新生成 Message-ID,所以按 Message-ID 查重抓不到),此时再 APPEND 就会出现
   *  两封一模一样的信。判据用「主题完全相同 + 时间在窗口内 + 收件人对得上」,
   *  主题比较**在本地做**(中文主题没法走服务端 SEARCH)。
   *  返回命中的 uid,没有则 null。
   */
  async findJustSent(folder, { subject = "", withinMs = 15 * 60_000, to = [], now = Date.now() } = {}) {
    const want = String(subject ?? "").trim();
    if (!folder || !want) return null;
    const info = await this.open(folder);
    const uidNext = Number(info?.uidNext ?? 0);
    if (!(uidNext > 1)) return null;
    const uids = await this.searchUidsSince(Math.max(0, uidNext - 12), 12);
    const envs = uids.length ? await this.fetchEnvelopes(uids) : [];
    const wantTo = (Array.isArray(to) ? to : []).map((s) => String(s ?? "").toLowerCase()).filter(Boolean);
    for (const e of envs) {
      if (String(e.subject ?? "").trim() !== want) continue;
      const t = Date.parse(String(e.date ?? ""));
      if (Number.isFinite(t) && Math.abs(Number(now) - t) > withinMs) continue;
      const hay = `${e.to ?? ""}\n${e.cc ?? ""}`.toLowerCase();
      if (wantTo.length && !wantTo.some((a) => hay.includes(a))) continue;
      return e.uid;
    }
    return null;
  }

  /** 移动到目标文件夹。 */
  async move(uid, toFolder) {
    if (this.has("MOVE")) {
      await this.conn.command(`UID MOVE ${uid} "${encodeMutf7(toFolder)}"`);
      return "moved";
    }
    await this.conn.command(`UID COPY ${uid} "${encodeMutf7(toFolder)}"`);
    await this.conn.command(`UID STORE ${uid} +FLAGS (\\Deleted)`);
    await this.conn.command("EXPUNGE");
    return "copied+deleted";
  }

  static imapDate(d) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${String(d.getUTCDate()).padStart(2, "0")}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
  }
}

function escapeImap(s) {
  return String(s).replace(/(["\\])/g, "\\$1");
}
