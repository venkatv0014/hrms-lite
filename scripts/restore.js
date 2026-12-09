// Restore a backup copy (SECURITY.md §8, docs/OPERATIONS.md §3). Usage:
//   npm run restore -- data/backups/hrms-<timestamp>.db            -> restores into a temp folder
//   npm run restore -- data/backups/hrms-<timestamp>.db --in-place -> replaces the live database
// The source file is never modified. The live database is only overwritten with --in-place,
// and even then the current file is kept as <name>.before-restore.db first.
// scripts/ are allowed to use fs/node sqlite only: no network, no shell, no child_process.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { config } from '../src/config.js';
import { inspectDatabase } from './backup.js';

/** Row counts that show at a glance whether the copy really contains the data. */
function summarise(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const count = (table) => {
      const exists = db
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      return exists ? db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n : null;
    };
    return {
      employees: count('employees'),
      attendance: count('attendance'),
      payrollRuns: count('payroll_runs'),
      payslips: count('payslips'),
      users: count('users'),
    };
  } finally {
    db.close();
  }
}

/**
 * Restores a backup copy and verifies it.
 * @returns {object} where the copy was written and what it contains
 */
export function restoreBackup({
  backupFile,
  targetDir = os.tmpdir(),
  dbPath = config.dbPath,
  inPlace = false,
  log = console.log,
} = {}) {
  if (!backupFile) throw new Error('Give the backup file to restore.');
  if (!fs.existsSync(backupFile)) throw new Error(`backup file not found: ${backupFile}`);

  const before = inspectDatabase(backupFile);
  if (before.integrity !== 'ok') {
    throw new Error(`the backup file fails integrity_check ("${before.integrity}"); nothing was restored`);
  }

  const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-') + 'Z';
  let target;

  if (inPlace) {
    const safety = `${dbPath}.before-restore.db`;
    if (fs.existsSync(dbPath)) {
      fs.copyFileSync(dbPath, safety);
      log(`safety copy: ${safety}`);
    }
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.rmSync(`${dbPath}${suffix}`, { force: true });
    }
    target = dbPath;
  } else {
    fs.mkdirSync(targetDir, { recursive: true });
    target = path.join(targetDir, `hrms-restored-${stamp}.db`);
  }

  fs.copyFileSync(backupFile, target);

  const after = inspectDatabase(target);
  if (after.integrity !== 'ok') {
    throw new Error(`the restored copy fails integrity_check ("${after.integrity}")`);
  }

  const contents = summarise(target);
  log(`restored: ${target}`);
  log(`  source: ${backupFile}`);
  log(`  size: ${fs.statSync(target).size} bytes, integrity_check: ok, tables: ${after.tables}`);
  log(`  migrations: ${after.migrations.join(', ') || 'none'}`);
  log(`  rows: employees=${contents.employees}, attendance=${contents.attendance}, payroll_runs=${contents.payrollRuns}, payslips=${contents.payslips}, users=${contents.users}`);

  if (!inPlace) {
    log('  this is a copy for inspection only; the live database was not touched');
  }

  return { file: target, source: backupFile, integrity: after.integrity, migrations: after.migrations, contents };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  return {
    backupFile: args.find((arg) => !arg.startsWith('--')),
    inPlace: args.includes('--in-place'),
  };
}

export async function main() {
  const { backupFile, inPlace } = parseArgs(process.argv);
  try {
    restoreBackup({ backupFile, inPlace });
  } catch (error) {
    console.error(`restore failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
