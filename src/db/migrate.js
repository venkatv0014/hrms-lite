import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const MIGRATION_FILE = /^\d{3}_[a-z0-9_]+\.sql$/i;
const TRACKING_TABLE = 'schema_migrations';

function hasTrackingTable(db) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(TRACKING_TABLE),
  );
}

/** Migration files that have not been applied to this database yet. */
export function pendingMigrations(db, { dir = MIGRATIONS_DIR } = {}) {
  const files = fs.readdirSync(dir).filter((name) => MIGRATION_FILE.test(name)).sort();
  const applied = hasTrackingTable(db)
    ? new Set(db.prepare('SELECT name FROM ' + TRACKING_TABLE).all().map((row) => row.name))
    : new Set();
  return files.filter((file) => !applied.has(file));
}

/**
 * Applies pending .sql migrations in filename order, each in its own transaction.
 * Applied names are recorded in schema_migrations, so a second run is a no-op.
 * The first migration creates the tracking table itself (see docs/DATABASE.md).
 */
export function migrate(db, { dir = MIGRATIONS_DIR, log = () => {} } = {}) {
  const files = fs
    .readdirSync(dir)
    .filter((name) => MIGRATION_FILE.test(name))
    .sort();

  if (files.length === 0) throw new Error(`no migrations found in ${dir}`);

  const applied = hasTrackingTable(db)
    ? new Set(db.prepare(`SELECT name FROM ${TRACKING_TABLE}`).all().map((row) => row.name))
    : new Set();

  const newlyApplied = [];

  for (const file of files) {
    if (applied.has(file)) continue;

    const sql = fs.readFileSync(path.join(dir, file), 'utf8');

    // A table rebuild (SQLite cannot alter a CHECK) must run with foreign keys off, and that pragma
    // is ignored inside a transaction. Such a file opts in with a first-line marker; afterwards the
    // pragma is restored and foreign_key_check must come back clean (SQLite's documented procedure).
    const needsFkOff = sql.startsWith('-- migrate:foreign-keys-off');
    if (needsFkOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(sql);
        if (!hasTrackingTable(db)) {
          throw new Error(`${file} did not create the ${TRACKING_TABLE} table`);
        }
        if (needsFkOff) {
          const broken = db.pragma('foreign_key_check');
          if (broken.length > 0) throw new Error(`${file} left ${broken.length} broken foreign key(s)`);
        }
        db.prepare(`INSERT INTO ${TRACKING_TABLE} (name) VALUES (?)`).run(file);
      })();
    } finally {
      if (needsFkOff) db.pragma('foreign_keys = ON');
    }

    newlyApplied.push(file);
    log(`applied ${file}`);
  }

  return { applied: newlyApplied };
}

const isCli = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isCli) {
  const { config } = await import('../config.js');
  const { openDatabase } = await import('./connection.js');

  const db = openDatabase({ dbPath: config.dbPath });
  try {
    const { applied } = migrate(db, { log: (line) => console.log(line) });
    if (applied.length === 0) {
      console.log('database is up to date (no migrations applied)');
    } else {
      console.log(`applied ${applied.length} migration(s)`);
    }
    console.log(`database: ${config.dbPath}`);
  } catch (error) {
    console.error(`migration failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
