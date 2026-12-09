import { config } from './config.js';
import { buildApp } from './app.js';
import { openDatabase } from './db/connection.js';
import { pendingMigrations } from './db/migrate.js';
import { startReportScheduler } from './modules/reports/delivery.js';

const db = openDatabase({ dbPath: config.dbPath });

const migrated = db
  .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
  .get();
if (!migrated) {
  console.error('Database is not initialised. Run "npm run migrate" first.');
  db.close();
  process.exit(1);
}

// A database that is behind the code would fail page by page with confusing errors, so stop here.
const pending = pendingMigrations(db);
if (pending.length > 0) {
  console.error('The database needs ' + pending.length + ' update(s): ' + pending.join(', '));
  console.error('Run:  npm run backup   then   npm run migrate   and start the app again.');
  db.close();
  process.exit(1);
}

const app = buildApp({ db, config, logger: true });
let closing = false;

async function shutdown(signal) {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, 'shutdown failed');
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startReportScheduler(app);

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error({ err: error }, 'failed to start');
  await app.close();
  process.exit(1);
}
