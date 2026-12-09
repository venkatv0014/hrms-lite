import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Opens the SQLite file and applies the pragmas required by docs/DATABASE.md.
 * The database is never opened read-only at runtime, so a failed write fails loudly.
 */
export function openDatabase({ dbPath } = {}) {
  if (!dbPath) throw new Error('openDatabase requires a dbPath');

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  return db;
}
