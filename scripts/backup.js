// Online SQLite backup (SECURITY.md §8, DESIGN.md §8). Usage: npm run backup
// Uses better-sqlite3's backup API so the app can keep running; keeps the last 30 copies.
// scripts/ are allowed to use fs/node sqlite only: no network, no shell, no child_process.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { config } from '../src/config.js';

export const KEEP = 30;
export const FILE_PATTERN = /^hrms-.*\.db$/;

/** A sortable timestamp: hrms-2026-11-12_05-41-56Z.db */
export function stamp() {
  return new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-') + 'Z';
}

/** Copies the live database with the online backup API. */
async function copyDatabase(dbPath, target) {
  const source = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(target);
  } finally {
    source.close();
  }
}

/** Opens the copy read-only and reports what is inside it. */
export function inspectDatabase(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    const tables = db
      .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'")
      .get().count;
    const migrations = db
      .prepare('SELECT name FROM schema_migrations ORDER BY name')
      .all()
      .map((row) => row.name);
    return { integrity, tables, migrations };
  } finally {
    db.close();
  }
}

/** ROLES.md §6 requires a `backup.run` audit entry; it never breaks a good backup. */
function writeAuditEntry(dbPath, { file, size, tables }, warn) {
  try {
    const live = new Database(dbPath);
    try {
      live
        .prepare(
          `INSERT INTO audit_log (user_id, username, action, entity, entity_id, detail)
           VALUES (NULL, 'console', 'backup.run', 'backup', ?, ?)`,
        )
        .run(path.basename(file), `${size} bytes, integrity_check ok, ${tables} tables`);
    } finally {
      live.close();
    }
  } catch (error) {
    warn(`could not write the backup.run audit entry (${error.message})`);
  }
}

/** Keeps only the newest `keep` backups; names are timestamped, so sorting works. */
function pruneBackups(backupsDir, keep) {
  const removed = fs
    .readdirSync(backupsDir)
    .filter((name) => FILE_PATTERN.test(name))
    .sort()
    .reverse()
    .slice(keep);

  for (const name of removed) {
    fs.rmSync(path.join(backupsDir, name), { force: true });
  }
  return removed;
}

/**
 * Makes one verified backup copy.
 * @returns {Promise<{file: string, size: number, tables: number, migrations: string[]}>}
 */
export async function runBackup({
  dbPath = config.dbPath,
  backupsDir = config.backupsDir,
  secretKeyPath = config.secretKeyPath,
  keep = KEEP,
  log = console.log,
  warn = console.warn,
} = {}) {
  if (!fs.existsSync(dbPath)) throw new Error(`database not found at ${dbPath}`);

  fs.mkdirSync(backupsDir, { recursive: true });
  const target = path.join(backupsDir, `hrms-${stamp()}.db`);

  await copyDatabase(dbPath, target);

  const { integrity, tables, migrations } = inspectDatabase(target);
  if (integrity !== 'ok') {
    fs.rmSync(target, { force: true });
    throw new Error(`integrity_check returned "${integrity}" for the new copy; it was deleted`);
  }

  const size = fs.statSync(target).size;
  log(`backup: ${target}`);
  log(`  size: ${size} bytes, integrity_check: ok, tables: ${tables}`);

  // The entry is written after the copy so the backup file stays byte-identical to the
  // moment of copying.
  writeAuditEntry(dbPath, { file: target, size, tables }, warn);

  for (const name of pruneBackups(backupsDir, keep)) {
    log(`  pruned: ${name}`);
  }

  if (!fs.existsSync(secretKeyPath)) {
    warn(
      `warning: ${secretKeyPath} does not exist yet. Back up data/secret.key separately from the database — without it encrypted Aadhaar values cannot be recovered.`,
    );
  } else {
    log('  remember: copy data/secret.key separately (never into a shared backup folder).');
  }

  return { file: target, size, tables, migrations };
}

export async function main() {
  try {
    await runBackup();
  } catch (error) {
    console.error(`backup failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
