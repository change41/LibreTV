/**
 * Local Node.js D1-Compatible SQLite Adapter using built-in `node:sqlite`.
 * Exposes the exact same `.prepare(sql).bind(...args).all() / .first() / .run()` interface as Cloudflare D1.
 */

import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDatabaseReady } from './db-init.mjs';

class LocalD1Statement {
  constructor(db, sql, params = []) {
    this._db = db;
    this._sql = sql;
    this._params = params;
  }

  bind(...params) {
    return new LocalD1Statement(this._db, this._sql, params);
  }

  async first(columnName) {
    const stmt = this._db.prepare(this._sql);
    const row = stmt.get(...this._params);
    if (!row) return null;
    if (columnName) return row[columnName] ?? null;
    return { ...row };
  }

  async all() {
    const stmt = this._db.prepare(this._sql);
    const rows = stmt.all(...this._params).map((r) => ({ ...r }));
    return {
      success: true,
      results: rows,
      meta: { rows_read: rows.length },
    };
  }

  async run() {
    const stmt = this._db.prepare(this._sql);
    const info = stmt.run(...this._params);
    return {
      success: true,
      meta: {
        changes: Number(info?.changes ?? 0),
        last_row_id: Number(info?.lastInsertRowid ?? 0),
      },
    };
  }
}

export function createLocalD1Database(dbFilePath = ':memory:') {
  if (dbFilePath !== ':memory:') {
    const dir = path.dirname(dbFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const sqlite = new DatabaseSync(dbFilePath);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  return {
    _sqlite: sqlite,
    prepare(sql) {
      return new LocalD1Statement(sqlite, sql);
    },
    async batch(statements) {
      const results = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of statements) {
          results.push(await s.run());
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    close() {
      sqlite.close();
    },
  };
}

let singletonDb = null;

export async function getLocalDatabase(dbFilePath) {
  if (!singletonDb) {
    const resolvedPath = dbFilePath || path.join(process.cwd(), 'data', 'libretv.db');
    singletonDb = createLocalD1Database(resolvedPath);
    await ensureDatabaseReady(singletonDb);
  }
  return singletonDb;
}
