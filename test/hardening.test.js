// Phase 10 guards: turns the SECURITY.md §5/§7 manual greps and the ROLES.md §6 audit
// list into tests, so a future change cannot quietly reintroduce an external host,
// inline script, or unaudited action.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function walk(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function relative(file) {
  return path.relative(root, file).replaceAll('\\', '/');
}

const viewFiles = [...walk(path.join(root, 'src', 'views')), ...walk(path.join(root, 'src', 'public'))];
const sourceFiles = walk(path.join(root, 'src')).filter((file) => file.endsWith('.js'));
const scriptFiles = walk(path.join(root, 'scripts')).filter((file) => file.endsWith('.js'));

test('views and static files reference no external hosts, frames or inline code', () => {
  const offenders = [];
  for (const file of viewFiles) {
    // The SVG namespace declaration is an identifier, not a network reference.
    const text = read(file).replaceAll('xmlns="http://www.w3.org/2000/svg"', '');
    const checks = [
      [/https?:\/\//, 'external URL'],
      // Only the one vendored script served from our own origin is allowed (CSP script-src 'self').
      [/<script\b(?![^>]*\ssrc="\/js\/[a-z-]+\.js")/i, 'inline or external script tag'],
      [/\son[a-z]+\s*=/i, 'inline event handler'],
      [/javascript:/i, 'javascript: URL'],
      [/\sstyle\s*=/i, 'inline style attribute'],
      [/@import|url\s*\(/i, 'external CSS resource'],
    ];
    for (const [pattern, label] of checks) {
      if (pattern.test(text)) offenders.push(`${relative(file)}: ${label}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('server code has no eval, dynamic code, shell or network calls', () => {
  const offenders = [];
  for (const file of sourceFiles) {
    const text = read(file);
    const checks = [
      [/\beval\s*\(/, 'eval'],
      [/\bnew Function\b/, 'new Function'],
      [/child_process/, 'child_process'],
      [/\bfetch\s*\(/, 'fetch'],
      [/https?\.request/, 'http(s).request'],
      [/\bnet\.connect\b/, 'net.connect'],
      [/\brequire\s*\(/, 'require'],
    ];
    for (const [pattern, label] of checks) {
      if (pattern.test(text)) offenders.push(`${relative(file)}: ${label}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('every audited action listed in ROLES.md §6 is written by the code', () => {
  const roles = read(path.join(root, 'docs', 'ROLES.md'));
  const section = roles.split('## 6. Audited actions')[1]?.split('## 7.')[0] ?? '';
  const actions = [...section.matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((match) => match[1]);

  assert.ok(actions.length >= 20, `expected the full audit list, found ${actions.length}`);

  const code = [...sourceFiles, ...scriptFiles].map(read).join('\n');
  const missing = actions.filter((action) => !code.includes(`'${action}'`) && !code.includes(`"${action}"`));
  assert.deepEqual(missing, [], 'each documented action is written somewhere');

  // The backup runs from the console, so it must audit itself explicitly.
  const backup = read(path.join(root, 'scripts', 'backup.js'));
  assert.match(backup, /backup\.run/);
});

test('no plain Aadhaar number can be stored: the column is a BLOB and the cipher is used', () => {
  const init = read(path.join(root, 'src', 'db', 'migrations', '001_init.sql'));
  assert.match(init, /aadhaar_enc BLOB/);
  assert.match(init, /aadhaar_last4 TEXT/);
  assert.match(init, /aadhaar_hash TEXT UNIQUE/);

  const employees = read(path.join(root, 'src', 'modules', 'employees', 'service.js'));
  assert.ok(employees.includes('cipher.encrypt(data.aadhaar)'), 'Aadhaar is encrypted before the insert');
  assert.ok(employees.includes('data.aadhaar.slice(-4)'), 'only the last four digits are stored in clear');
});

test('the audit log is append-only at the database level', () => {
  const init = read(path.join(root, 'src', 'db', 'migrations', '001_init.sql'));
  assert.match(init, /audit_no_update BEFORE UPDATE ON audit_log/);
  assert.match(init, /audit_no_delete BEFORE DELETE ON audit_log/);
  assert.match(init, /payslips_no_update BEFORE UPDATE ON payslips/);
  assert.match(init, /payslips_no_delete BEFORE DELETE ON payslips/);
});
