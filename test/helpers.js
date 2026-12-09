import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { hashPassword, sha256Hex } from '../src/lib/crypto.js';
import { createSession } from '../src/modules/auth/service.js';

export const TEST_ORIGIN = 'http://localhost';
export const TEST_PASSWORD = 'correct horse battery';

export function makeTestApp(t, { config: overrides = {}, logger = false } = {}) {
  const db = openDatabase({ dbPath: ':memory:' });
  migrate(db);

  // Each test app gets its own secret.key; the real data/ directory is never touched.
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrms-test-'));
  const app = buildApp({
    db,
    config: { ...config, secretKeyPath: path.join(secretDir, 'secret.key'), ...overrides },
    logger,
  });

  t.after(async () => {
    await app.close();
    fs.rmSync(secretDir, { recursive: true, force: true });
  });
  return { app, db };
}

export async function createTestUser(db, overrides = {}) {
  const user = {
    username: 'owner',
    fullName: 'Owner One',
    role: 'owner',
    password: TEST_PASSWORD,
    isActive: true,
    mustChangePassword: false,
    ...overrides,
  };

  const passwordHash = await hashPassword(user.password);
  const info = db
    .prepare(
      `INSERT INTO users (username, full_name, role, password_hash, is_active, must_change_password)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(user.username, user.fullName, user.role, passwordHash, user.isActive ? 1 : 0, user.mustChangePassword ? 1 : 0);

  return db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
}

export function sessionFor(db, userId) {
  return createSession(db, userId);
}

let employeeCounter = 0;

/**
 * Inserts an employee directly (attendance tests do not exercise the employee form).
 * `empCode` is unique per call so tests can create several without caring about IDs.
 */
export function createTestEmployee(db, overrides = {}) {
  employeeCounter += 1;
  const exists = db.prepare('SELECT 1 FROM employees WHERE emp_code = ?');
  let empCode = `EMP${String(employeeCounter).padStart(6, '0')}`;
  while (exists.get(empCode)) {
    employeeCounter += 1;
    empCode = `EMP${String(employeeCounter).padStart(6, '0')}`;
  }

  const employee = {
    empCode,
    name: `Employee ${employeeCounter}`,
    designation: 'Clerk',
    basicSalaryPaise: 4_500_000,
    status: 'active',
    joinedOn: '2026-01-05',
    ...overrides,
  };

  const info = db
    .prepare(
      `INSERT INTO employees (emp_code, name, designation, basic_salary_paise, joined_on, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      employee.empCode,
      employee.name,
      employee.designation,
      employee.basicSalaryPaise,
      employee.joinedOn,
      employee.status,
    );

  return db.prepare('SELECT * FROM employees WHERE id = ?').get(info.lastInsertRowid);
}

export function cookieFor(session) {
  return `sid=${session.token}`;
}

export function cookieWithCsrf(session) {
  return `sid=${session.token}; csrf=${session.csrfToken}`;
}

export function getCookie(response, name) {
  const cookies = response.cookies ?? [];
  return cookies.find((cookie) => cookie.name === name)?.value ?? null;
}

export function hiddenValue(html, name) {
  const match = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  return match ? match[1] : null;
}

export function post(app, { url, cookie = '', csrf = '', payload = {}, origin = TEST_ORIGIN }) {
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    origin,
  };
  if (cookie) headers.cookie = cookie;

  return app.inject({
    method: 'POST',
    url,
    headers,
    payload: new URLSearchParams({ _csrf: csrf, ...payload }).toString(),
  });
}

/** Logs in through the real form and returns the session cookie + CSRF token from the DB. */
export async function login(app, db, username, password = TEST_PASSWORD) {
  const page = await app.inject({ method: 'GET', url: '/login' });
  const csrf = getCookie(page, 'csrf');
  const response = await post(app, {
    url: '/login',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: { username, password },
  });
  const token = getCookie(response, 'sid');
  const row = token
    ? db.prepare('SELECT csrf_token FROM sessions WHERE token_hash = ?').get(sha256Hex(token))
    : null;
  return { response, token, csrfToken: row?.csrf_token ?? null };
}

/** Ticks every payroll row as verified (the review step before a month can be finalized). */
export async function verifyAllPayroll(db, actor, month) {
  const { buildPayrollReview, verifyEmployees } = await import('../src/modules/payroll/service.js');
  const ids = buildPayrollReview(db, month).rows.map((row) => row.employee.id);
  verifyEmployees(db, actor, month, { employeeIds: ids, note: 'test verification' });
}
