import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === '1' || raw.toLowerCase() === 'true') return true;
  if (raw === '0' || raw.toLowerCase() === 'false') return false;
  throw new Error(`${name} must be 0 or 1`);
}

function envPort(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

const https = envBool('HTTPS', false);
// Relative DATA_DIR is resolved from the app root, so the service behaves the same
// no matter which working directory it was started from. Absolute paths pass through.
const dataDir = path.resolve(rootDir, process.env.DATA_DIR || 'data');

export const config = Object.freeze({
  rootDir,
  dataDir,
  dbPath: path.join(dataDir, 'hrms.db'),
  secretKeyPath: path.join(dataDir, 'secret.key'),
  backupsDir: path.join(dataDir, 'backups'),
  viewsDir: path.join(rootDir, 'src', 'views'),
  publicDir: path.join(rootDir, 'src', 'public'),
  host: process.env.HOST || '127.0.0.1',
  port: envPort('PORT', 3000),
  https,
  secureCookies: https,
  isProduction: process.env.NODE_ENV === 'production',
  bodyLimitBytes: 100 * 1024,
});
