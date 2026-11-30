// lib/backend-sqlite.js — 唯一接触 `node:sqlite` 的文件。
//
// 为什么要单独一层:`node:sqlite` 在 Node 24 仍是 **experimental**
// (会打印 ExperimentalWarning,API 可能变)。把它关在这一层,store.js 只依赖下面这三个
// 方法(exec / prepare / transaction),将来驱动换实现(或降级 JSON 后端)不用动业务代码。
//
// 已验证:DSH host 运行时 Node v24.21.0,node:sqlite + WAL + 中文往返均通过。

let modPromise = null;

/** 载入 node:sqlite,并吞掉它那一条 ExperimentalWarning(不污染 host 日志)。 */
async function loadSqlite() {
  if (!modPromise) {
    modPromise = (async () => {
      const orig = process.emitWarning;
      process.emitWarning = function (warning, ...rest) {
        const msg = typeof warning === "string" ? warning : warning?.message;
        if (/SQLite/i.test(String(msg ?? ""))) return; // 只吞这一条
        return orig.call(this, warning, ...rest);
      };
      try {
        return await import("node:sqlite");
      } finally {
        process.emitWarning = orig;
      }
    })();
  }
  return modPromise;
}

/** 打开 sqlite 后端。dir 由调用方保证已存在。 */
export async function openSqliteBackend(dbPath) {
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA synchronous=NORMAL");
  db.exec("PRAGMA foreign_keys=ON");

  return {
    kind: "sqlite",
    path: dbPath,
    exec(sql) { db.exec(sql); },
    prepare(sql) {
      const st = db.prepare(sql);
      return {
        run: (...p) => st.run(...p),
        get: (...p) => st.get(...p),
        all: (...p) => st.all(...p),
      };
    },
    /** 事务:回调抛错则整体回滚。 */
    transaction(fn) {
      db.exec("BEGIN");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch { /* 回滚失败也不能掩盖原错 */ }
        throw e;
      }
    },
    close() { try { db.close(); } catch { /* 已关闭 */ } },
  };
}
