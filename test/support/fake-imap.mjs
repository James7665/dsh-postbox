// test/support/fake-imap.mjs — 进程内**真实** IMAP4rev1 服务器(明文 TCP)。
//
// 为什么(R2,2026-11-29):本项目最贵的一类 bug 全在**线协议**上 —— 字面量 `{N}`
// 少了结尾的 `}` 导致正文全丢、字面量跨 chunk 时 `_feed` 死循环、FETCH 一个响应
// 里要求两个字面量、APPEND 的 `+` 续行时序、UID STORE 的集合语法、modified UTF-7
// 的文件夹名。桩掉 ImapClient 这些一个都测不出来。
//
// 用法:测试里 `setConnectorForTest((opts, cb) => net.connect({ port }, cb))` 之后
// 直接 new ImapClient(...).connect()。服务器能完整应答 CAPABILITY / AUTHENTICATE
// XOAUTH2 / LIST / STATUS / SELECT / UID SEARCH / UID FETCH / UID STORE / UID MOVE /
// APPEND(同步字面量),并把每条命令行、每个字面量按字节记下来供断言。

import net from "node:net";

const CRLF = "\r\n";

/**
 * @param {{ folders?, sent?: { uidValidity?, uidNext?, messages? }, appendUid?, failAppend? }} opts
 *   folders: [{ name, flags?: string[], separator?, uidValidity?, uidNext?, messages?: [] }]
 *   messages: [{ uid, raw, headers?, flags?: string[] }]
 */
export function startFakeImap({ host = "127.0.0.1", folders = [], appendUid = 900, failAppend = null, charsetOk = false } = {}) {
  const state = {
    commands: [],     // 收到的完整命令行(含 APPEND 头)
    literals: [],     // [{ command, bytes }]
    auth: null,
    selected: null,
    appends: [],      // [{ folder, flags, raw }]
    stores: [],       // 收到的 UID STORE 原文
    searches: [],     // 收到的 UID SEARCH 原文
    options: { charsetOk },
  };

  const dir = folders.map((f) => ({ flags: [], separator: "/", uidValidity: 11, messages: [], ...f }));

  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let pending = null; // { tag, command, bytes } 等 APPEND 字面量
    sock.on("error", () => { /* 客户端断开是常态,别让测试进程炸掉 */ });
    sock.write("* OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] fake ready" + CRLF);

    const out = (s) => sock.write(s);

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (pending) {
          if (buf.length < pending.bytes + 2) return; // 等字面量收全(含尾部 CRLF)
          const body = buf.subarray(0, pending.bytes);
          buf = buf.subarray(pending.bytes + 2);
          state.literals.push({ command: pending.command, bytes: body });
          finishAppend(pending, body);
          pending = null;
          continue;
        }
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
        buf = buf.subarray(nl + 1);
        onLine(line);
      }
    });

    function finishAppend(p, body) {
      if (failAppend) {
        out(`${p.tag} NO ${failAppend}${CRLF}`);
        return;
      }
      const folder = p.folder;
      const target = dir.find((f) => f.name.toLowerCase() === String(folder).toLowerCase());
      if (target) target.messages.push({ uid: appendUid, raw: body, flags: [CRLF] });
      state.appends.push({ folder, flags: p.flags, raw: Buffer.from(body) });
      out(`${p.tag} OK [APPENDUID ${target?.uidValidity ?? 11} ${appendUid}] APPEND completed${CRLF}`);
    }

    function findFolder(quoted) {
      const name = String(quoted ?? "");
      return dir.find((f) => f.name.toLowerCase() === name.toLowerCase()) ?? null;
    }

    function onLine(line) {
      const m = line.match(/^([^\s]+) ([\s\S]*)$/);
      if (!m) return;
      const [, tag, rest] = m;
      state.commands.push(rest);
      const upper = rest.toUpperCase();

      if (upper === "CAPABILITY") {
        out(`* CAPABILITY IMAP4rev1 UIDPLUS MOVE${CRLF}`);
        out(`${tag} OK CAPABILITY completed${CRLF}`);
        return;
      }
      if (upper.startsWith("AUTHENTICATE XOAUTH2 ")) {
        state.auth = decodeXoauth2(rest.slice("AUTHENTICATE XOAUTH2 ".length));
        out(`${tag} OK AUTHENTICATE completed${CRLF}`);
        return;
      }
      if (upper.startsWith('LIST ')) {
        for (const f of dir) {
          const flags = (f.flags ?? []).map((x) => `\\${x.replace(/^\\/, "")}`).join(" ");
          out(`* LIST (${flags}) "/" "${f.name}"${CRLF}`);
        }
        out(`${tag} OK LIST completed${CRLF}`);
        return;
      }
      if (upper.startsWith("STATUS ")) {
        const name = rest.match(/^STATUS "([^"]*)"/)?.[1] ?? rest.split(/\s+/)[1];
        const f = findFolder(name) ?? { messages: [], uidValidity: 11 };
        const unread = f.messages.filter((x) => !(x.flags ?? []).includes("\\Seen")).length;
        out(
          `* STATUS "${f.name ?? name}" (MESSAGES ${f.messages.length} UNSEEN ${unread} UIDVALIDITY ${f.uidValidity ?? 11} UIDNEXT ${uidNextOf(f)})${CRLF}`,
        );
        out(`${tag} OK STATUS completed${CRLF}`);
        return;
      }
      if (upper.startsWith("SELECT ") || upper.startsWith("EXAMINE ")) {
        const name = rest.match(/^(?:SELECT|EXAMINE) "([^"]*)"/i)?.[1] ?? rest.split(/\s+/)[1];
        const f = findFolder(name);
        if (!f) {
          out(`${tag} NO [NONEXISTENT] mailbox not found${CRLF}`);
          return;
        }
        state.selected = f.name;
        out(`* ${f.messages.length} EXISTS${CRLF}`);
        out(`* OK [UIDVALIDITY ${f.uidValidity ?? 11}] UIDs valid${CRLF}`);
        out(`* OK [UIDNEXT ${uidNextOf(f)}] Predicted next UID${CRLF}`);
        out(`${tag} OK [READ-WRITE] SELECT completed${CRLF}`);
        return;
      }
      if (upper.startsWith("UID SEARCH ")) {
        state.searches.push(rest);
        const critLine = rest.slice("UID SEARCH ".length).trim();
        const f = findFolder(state.selected);
        // 像 Outlook 一样拒绝 CHARSET(真机实测 `A0004 BAD: Command Error. 11`)。
        // 测试里用 charsetOk 打开,模拟 Gmail/dovecot 那类支持 CHARSET 的服务器。
        if (/\bCHARSET\b/i.test(critLine) && !state.options.charsetOk) {
          out(`${tag} BAD Command Error. 11${CRLF}`);
          return;
        }
        const list = (f?.messages ?? []).filter((x) => matchesSearch(x, critLine)).map((x) => x.uid);
        out(`* SEARCH ${list.join(" ")}${CRLF}`);
        out(`${tag} OK SEARCH completed${CRLF}`);
        return;
      }
      if (upper.startsWith("UID STORE ")) {
        state.stores.push(rest);
        out(`* OK STORE completed${CRLF}`);
        out(`${tag} OK STORE completed${CRLF}`);
        return;
      }
      if (upper.startsWith("UID MOVE ")) {
        out(`* OK [COPYUID 11 1 2] moved${CRLF}`);
        out(`${tag} OK MOVE completed${CRLF}`);
        return;
      }
      if (upper.startsWith("APPEND ")) {
        const head = rest.match(/^APPEND "([^"]*)"(?: \(([^)]*)\))? \{(\d+)\}$/i);
        if (!head) {
          out(`${tag} BAD APPEND syntax${CRLF}`);
          return;
        }
        const flags = head[2] ? head[2].trim().split(/\s+/) : [];
        out("+ Ready for literal data" + CRLF);
        pending = { tag, command: rest, bytes: Number(head[3]), folder: head[1], flags };
        return;
      }
      if (upper.startsWith("UID FETCH ")) {
        handleFetch(tag, rest);
        return;
      }
      if (upper === "LOGOUT") {
        out(`* BYE logging out${CRLF}`);
        out(`${tag} OK LOGOUT completed${CRLF}`);
        try { sock.end(); } catch { /* 已断 */ }
        return;
      }
      if (upper === "NOOP") { out(`${tag} OK NOOP completed${CRLF}`); return; }
      out(`${tag} BAD Unsupported: ${rest.slice(0, 40)}${CRLF}`);
    }

    function handleFetch(tag, rest) {
      const m = rest.match(/^UID FETCH (\d+)(?::(\d+))? ([\s\S]+)$/i);
      const f = findFolder(state.selected);
      if (!m || !f) { out(`${tag} NO fetch failed${CRLF}`); return; }
      const uid = Number(m[1]);
      const items = m[3] ?? "";
      const msg = f.messages.find((x) => Number(x.uid) === uid);
      if (!msg) {
        // gaps:模拟 Exchange 的 UID 空洞 —— 回 `OK` 但不带任何 FETCH 数据
        if (Array.isArray(f.gaps) && f.gaps.map(Number).includes(uid)) { out(`${tag} OK FETCH completed${CRLF}`); return; }
        out(`${tag} NO no such message${CRLF}`);
        return;
      }
      const flags = (msg.flags ?? []).join(" ");
      if (/BODY\.PEEK\[\]/i.test(items)) {
        const body = Buffer.isBuffer(msg.raw) ? msg.raw : Buffer.from(String(msg.raw ?? ""), "utf8");
        out(`* 1 FETCH (UID ${uid} FLAGS (${flags}) BODY[] {${body.length}}${CRLF}`);
        sock.write(body);
        out(`${CRLF})${CRLF}`);
        out(`${tag} OK FETCH completed${CRLF}`);
        return;
      }
      const headers = Buffer.isBuffer(msg.headers)
        ? msg.headers
        : Buffer.from(String(msg.headers ?? ""), "utf8");
      out(`* 1 FETCH (UID ${uid} FLAGS (${flags}) BODY[HEADER.FIELDS ()] {${headers.length}}${CRLF}`);
      sock.write(headers);
      out(`${CRLF})${CRLF}`);
      out(`${tag} OK FETCH completed${CRLF}`);
    }
  });

  return new Promise((resolve) => {
    server.listen(0, host, () => {
      resolve({
        port: server.address().port,
        state,
        folders: dir,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

function uidNextOf(f) {
  if (Number.isFinite(Number(f.uidNext))) return Number(f.uidNext);
  const max = (f.messages ?? []).reduce((a, x) => Math.max(a, Number(x.uid) || 0), 0);
  return max + 1;
}

export function decodeXoauth2(b64) {
  try {
    const text = Buffer.from(String(b64 ?? "").trim(), "base64").toString("utf8");
    const m = text.match(/^user=(.*)\u0001auth=Bearer (.*)\u0001\u0001$/s);
    return m ? { user: m[1], token: m[2] } : null;
  } catch { return null; }
}

/** 测试用连接器:明文 TCP(生产永远走 tls.connect)。 */
export function plainConnector() {
  return (opts, cb) => net.connect({ host: opts.host, port: opts.port }, cb);
}

/** 极简 SEARCH 求值:够验证「我们发出去的键集对不对」,不追求 IMAP 全集。
 *  支持 UNSEEN/SEEN/UID a:b/FROM/TO/SUBJECT/TEXT/BODY/HEADER <name> <value>/CHARSET。 */
function unquote(s) {
  const v = String(s ?? "");
  return v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(["\\])/g, "$1") : v;
}

function matchesSearch(msg, critLine) {
  const toks = String(critLine).match(/"[^"]*"|[()]|[^\s"]+/g) ?? [];
  const flags = (msg.flags ?? []).map((f) => f.toUpperCase());
  const raw = String(msg.raw?.toString?.("utf8") ?? msg.raw ?? "");
  const head = String(msg.headers ?? raw.split(/\r?\n\r?\n/)[0] ?? "");
  const body = raw.slice(head.length);
  const header = (name) => {
    const m = head.match(new RegExp(`^${name}:\\s*(.*)$`, "im"));
    return m ? m[1].trim() : "";
  };
  const text = `${head}\r\n\r\n${body}`.toLowerCase();
  let ok = true;
  let uidFrom = null;
  let uidTo = Infinity;
  for (let i = 0; i < toks.length;) {
    const t = toks[i].toUpperCase();
    if (t === "CHARSET") { i += 2; continue; }
    if (t === "ALL" || t === "(" || t === ")") { i += 1; continue; }
    if (t === "UNSEEN") { if (flags.includes("\\SEEN")) ok = false; i += 1; continue; }
    if (t === "SEEN") { if (!flags.includes("\\SEEN")) ok = false; i += 1; continue; }
    if (t === "UID") {
      const m = String(toks[i + 1] ?? "").match(/^(\d+):(\*|\d+)$/);
      if (m) { uidFrom = Number(m[1]); uidTo = m[2] === "*" ? Infinity : Number(m[2]); }
      i += 2; continue;
    }
    if (["FROM", "TO", "SUBJECT", "TEXT", "BODY"].includes(t)) {
      const want = unquote(toks[i + 1] ?? "").toLowerCase();
      const hay = t === "FROM" ? header("from")
        : t === "TO" ? `${header("to")} ${header("cc")}`
          : t === "SUBJECT" ? header("subject")
            : t === "BODY" ? body : text;
      if (!String(hay).toLowerCase().includes(want)) ok = false;
      i += 2; continue;
    }
    if (t === "HEADER") { // HEADER Message-ID "<abc@x>"
      if (!header(toks[i + 1] ?? "").includes(unquote(toks[i + 2] ?? ""))) ok = false;
      i += 3; continue;
    }
    i += 1; // SINCE/BEFORE 等:测试不校验
  }
  if (uidFrom !== null) {
    const uid = Number(msg.uid);
    if (!(uid >= uidFrom && uid <= uidTo)) ok = false;
  }
  return ok;
}
