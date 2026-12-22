'use strict';
// SQLite, built into Node, so there is nothing to install or run beside the server.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const JSON_FIELDS = { runs: ['steps', 'files', 'filter_notes'], workflows: ['steps'], activity: ['detail'] };

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'workspace.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  // The audit trail cannot be edited or trimmed through the server, even by a bug.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS activity_no_update BEFORE UPDATE ON activity BEGIN SELECT RAISE(ABORT, 'the audit trail is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS activity_no_delete BEFORE DELETE ON activity BEGIN SELECT RAISE(ABORT, 'the audit trail is append-only'); END;
  `);

  const cache = new Map();
  const prepare = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const decode = (table, row) => {
    if (!row) return null;
    const out = { ...row };
    for (const f of JSON_FIELDS[table] || []) out[f] = JSON.parse(out[f]);
    return out;
  };
  const encode = (v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v !== null && typeof v === 'object' ? JSON.stringify(v) : v);

  // Table and column names below always come from this codebase, never from a request.
  return {
    raw: db,
    get: (table, sql, ...args) => decode(table, prepare(`SELECT * FROM ${table} ${sql}`).get(...args)),
    all: (table, sql, ...args) => prepare(`SELECT * FROM ${table} ${sql}`).all(...args).map((r) => decode(table, r)),
    insert(table, row) {
      const cols = Object.keys(row);
      const r = prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => encode(row[c])));
      return Number(r.lastInsertRowid);
    },
    update(table, key, id, patch) {
      const cols = Object.keys(patch);
      return prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE ${key} = ?`).run(...cols.map((c) => encode(patch[c])), id).changes;
    },
    remove: (table, sql, ...args) => prepare(`DELETE FROM ${table} ${sql}`).run(...args).changes,
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    close: () => db.close(),
  };
}

module.exports = { open };
