// Acceptance rehearsal: end-to-end walk through the main flows.
// Each test walks one line of the checklist the Owner signs off by hand, so the same
// journey is re-runnable on any machine before go-live.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import { runBackup } from '../scripts/backup.js';
import { restoreBackup } from '../scripts/restore.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestUser,
  post,
  sessionFor,
} from './helpers.js';

const MONTH = '2026-11';
const DATES = monthDates(MONTH);
const PASSWORD = 'correct horse battery';

/** A file-backed app, because the backup and restore drill needs a real database file. */
function makeAcceptanceApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrms-acceptance-'));
  const dbPath = path.join(dir, 'hrms.db');
  const db = openDatabase({ dbPath });
  migrate(db);

  const app = buildApp({
    db,
    config: {
      ...config,
      dataDir: dir,
      dbPath,
      secretKeyPath: path.join(dir, 'secret.key'),
      backupsDir: path.join(dir, 'backups'),
    },
    logger: false,
  });

  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { app, db, dir, dbPath };
}

async function createEmployeeViaForm(app, session, { name, designation, salary, aadhaar, joinedOn }) {
  const response = await post(app, {
    url: '/employees',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: {
      name,
      designation,
      basic_salary: salary,
      joined_on: joinedOn,
      aadhaar,
      mobile: `98765${aadhaar.slice(-5)}`, // distinct per person, or the review flags a duplicate
    },
  });
  assert.equal(response.statusCode, 302, `creating ${name} should succeed`);
  return response;
}

function markAttendance(app, session, date, statuses) {
  const payload = { date };
  for (const [employeeId, status] of Object.entries(statuses)) {
    payload[`status_${employeeId}`] = status;
  }
  return post(app, { url: '/attendance', cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload });
}

test('acceptance 1 — three users exist and the ROLES.md matrix holds', async (t) => {
  const { app, db } = makeAcceptanceApp(t);

  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });

  const sessions = {
    owner: sessionFor(db, owner.id),
    accounts: sessionFor(db, accounts.id),
    manager: sessionFor(db, manager.id),
  };

  // Owner: everything.
  for (const url of ['/', '/employees', '/attendance', '/payroll/2026-11', '/users', '/settings', '/audit']) {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: cookieFor(sessions.owner) },
    });
    assert.equal(response.statusCode, 200, `owner should reach ${url}`);
  }

  // Accounts: attendance, payroll and payslips — but no users, settings, audit or unlock.
  for (const url of ['/', '/employees', '/attendance', '/payroll/2026-11']) {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: cookieFor(sessions.accounts) },
    });
    assert.equal(response.statusCode, 200, `accounts should reach ${url}`);
  }
  for (const url of ['/users', '/settings', '/audit']) {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: cookieFor(sessions.accounts) },
    });
    assert.equal(response.statusCode, 403, `accounts must not reach ${url}`);
  }

  // Manager (Owner decision 2026-11-17): attendance only.
  for (const url of ['/attendance', '/attendance/day']) {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: cookieFor(sessions.manager) },
    });
    assert.equal(response.statusCode, 200, `manager should reach ${url}`);
  }
  for (const url of ['/', '/employees', '/payroll', '/payroll/2026-11', '/users', '/settings', '/audit']) {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: cookieFor(sessions.manager) },
    });
    assert.equal(response.statusCode, 403, `manager must not reach ${url}`);
  }

  const unlock = await post(app, {
    url: '/payroll/2026-11/unlock',
    cookie: cookieWithCsrf(sessions.accounts),
    csrf: sessions.accounts.csrfToken,
    payload: { reason: 'accounts must not unlock' },
  });
  assert.equal(unlock.statusCode, 403, 'accounts must not unlock a month');

  const reveal = await post(app, {
    url: '/employees/1/reveal-aadhaar',
    cookie: cookieWithCsrf(sessions.manager),
    csrf: sessions.manager.csrfToken,
  });
  assert.equal(reveal.statusCode, 403, 'manager must not reveal Aadhaar');
});

test('acceptance 2 — a disabled user is kicked out on the next click', async (t) => {
  const { app, db } = makeAcceptanceApp(t);
  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });

  const accountsSession = sessionFor(db, accounts.id);
  const before = await app.inject({
    method: 'GET',
    url: '/attendance',
    headers: { cookie: cookieFor(accountsSession) },
  });
  assert.equal(before.statusCode, 200);

  const ownerSession = sessionFor(db, owner.id);
  const disable = await post(app, {
    url: `/users/${accounts.id}/disable`,
    cookie: cookieWithCsrf(ownerSession),
    csrf: ownerSession.csrfToken,
  });
  assert.equal(disable.statusCode, 302);

  const after = await app.inject({
    method: 'GET',
    url: '/attendance',
    headers: { cookie: cookieFor(accountsSession) },
  });
  assert.equal(after.statusCode, 302, 'the open tab is kicked out');
  assert.equal(after.headers.location, '/login');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(accounts.id).n, 0);
});

test('acceptance 3–6 — a full month: attendance, payroll, payslip, finalize, unlock, archive', async (t) => {
  const { app, db } = makeAcceptanceApp(t);
  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const session = sessionFor(db, owner.id);

  // Three employees with different salaries.
  await createEmployeeViaForm(app, session, {
    name: 'Asha Rao',
    designation: 'Clerk',
    salary: '30000',
    aadhaar: '999941057058',
    joinedOn: '2026-01-05',
  });
  await createEmployeeViaForm(app, session, {
    name: 'Ravi Kumar',
    designation: 'Accountant',
    salary: '45000',
    aadhaar: '234123412346',
    joinedOn: '2026-01-05',
  });
  await createEmployeeViaForm(app, session, {
    name: 'Neha Singh',
    designation: 'Manager',
    salary: '60000',
    aadhaar: '555123456781',
    joinedOn: '2026-01-05',
  });

  const employees = db.prepare('SELECT * FROM employees ORDER BY emp_code').all();
  assert.equal(employees.length, 3);
  const [asha, ravi, neha] = employees;

  // Attendance: Asha present every working day, Ravi with leave + a half day + OT,
  // Neha with two OT days. Sundays stay empty (weekly off).
  for (const date of DATES) {
    if (dayOfWeek(date) === 0) continue;
    const statuses = { [asha.id]: 'present', [ravi.id]: 'present', [neha.id]: 'present' };
    if (date === '2026-11-03') statuses[ravi.id] = 'leave';
    if (date === '2026-11-04') statuses[ravi.id] = 'half_day';
    if (date === '2026-11-05') statuses[neha.id] = 'ot_full';
    if (date === '2026-11-06') statuses[neha.id] = 'ot_half';
    const response = await markAttendance(app, session, date, statuses);
    assert.equal(response.statusCode, 302, `attendance for ${date}`);
  }

  const monthly = await app.inject({
    method: 'GET',
    url: `/attendance?month=${MONTH}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(monthly.statusCode, 200);
  assert.match(monthly.body, /Ravi Kumar/);

  // Payroll list matches a hand calculation.
  const payrollPage = await app.inject({
    method: 'GET',
    url: `/payroll/${MONTH}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(payrollPage.statusCode, 200);
  // Asha: 25 working days present, no leave -> full basic, no OT.
  assert.match(payrollPage.body, /₹30,000\.00/);
  // Ravi: 1 leave day and 1 half day. With the confirmed default (0 paid leaves) both are
  // loss of pay: daily rate = 45000/30 = 1500 -> 1500 (leave) + 750 (half day) = 2250.
  assert.match(payrollPage.body, /₹2,250\.00/);
  // Neha: 1 full + 1 half OT day at 1.0x -> 60000/30 = 2000 per day -> 2000 + 1000.
  assert.match(payrollPage.body, /₹63,000\.00/);
  const nehaPage = await app.inject({
    method: 'GET',
    url: `/payroll/${MONTH}/employee/${neha.id}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(nehaPage.statusCode, 200);
  assert.match(nehaPage.body, /₹3,000\.00/);

  // Adjust one employee and recalculate.
  const adjust = await post(app, {
    url: `/payroll/${MONTH}/items/${asha.id}`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { bonus: '5000', note: 'Festival bonus' },
  });
  assert.equal(adjust.statusCode, 302);

  const adjusted = await app.inject({
    method: 'GET',
    url: `/payroll/${MONTH}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.match(adjusted.body, /₹35,000\.00/);

  // Generate a payslip and download the PDF.
  const generate = await post(app, {
    url: `/payroll/${MONTH}/items/${asha.id}/payslip`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(generate.statusCode, 302);

  const payslip = db.prepare('SELECT * FROM payslips ORDER BY id DESC LIMIT 1').get();
  const pdf = await app.inject({
    method: 'GET',
    url: `/payslips/${payslip.id}/pdf`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdf.rawPayload.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.ok(pdf.rawPayload.length > 1000);

  // Review: tick every row against the registry through the real form, then approve.
  const review = await app.inject({ method: 'GET', url: `/payroll/${MONTH}/review`, headers: { cookie: cookieFor(session) } });
  assert.equal(review.statusCode, 200);
  const verifyClean = await post(app, {
    url: `/payroll/${MONTH}/review/verify`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { verify_clean: '1' },
  });
  assert.equal(verifyClean.statusCode, 302);

  // Finalize: attendance edits are blocked from now on.
  const finalize = await post(app, {
    url: `/payroll/${MONTH}/finalize`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(finalize.statusCode, 302);

  const blocked = await markAttendance(app, session, '2026-11-07', { [asha.id]: 'leave' });
  assert.equal(blocked.statusCode, 409, 'attendance edits are blocked after finalize');
  assert.match(blocked.body, /finalized/i);

  // Unlock as Owner, edit again, finalize again.
  const unlock = await post(app, {
    url: `/payroll/${MONTH}/unlock`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { reason: 'Acceptance rehearsal: correcting one day' },
  });
  assert.equal(unlock.statusCode, 302);

  const edit = await markAttendance(app, session, '2026-11-07', { [asha.id]: 'leave' });
  assert.equal(edit.statusCode, 302, 'attendance is editable again after the unlock');

  // Asha's pay changed, so her earlier tick is stale and finalizing is refused until she is re-verified.
  const refused = await post(app, { url: `/payroll/${MONTH}/finalize`, cookie: cookieWithCsrf(session), csrf: session.csrfToken });
  assert.equal(refused.statusCode, 409);
  await post(app, { url: `/payroll/${MONTH}/review/verify`, cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload: { verify_clean: '1' } });

  const finalizeAgain = await post(app, {
    url: `/payroll/${MONTH}/finalize`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(finalizeAgain.statusCode, 302);

  // Archive an employee. Someone with history cannot be archived straight away: first Not working
  // (last working day), then the final payslip, then archive.
  const send = (url, payload = {}) =>
    post(app, { url, cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload });
  const tooEarly = await send(`/employees/${neha.id}/archive`);
  assert.equal(tooEarly.statusCode, 409);
  assert.match(tooEarly.body, /Not working/);

  assert.equal((await send(`/employees/${neha.id}/not-working`, { left_on: '2026-11-30' })).statusCode, 302);
  const unpaid = await send(`/employees/${neha.id}/archive`);
  assert.equal(unpaid.statusCode, 409);
  assert.match(unpaid.body, /payslip for November 2026/);

  assert.equal((await send(`/payroll/${MONTH}/items/${neha.id}/payslip`)).statusCode, 302);
  const archive = await send(`/employees/${neha.id}/archive`);
  assert.equal(archive.statusCode, 302);

  const activeList = await app.inject({
    method: 'GET',
    url: '/employees',
    headers: { cookie: cookieFor(session) },
  });
  assert.doesNotMatch(activeList.body, /Neha Singh/);

  const archivedList = await app.inject({
    method: 'GET',
    url: '/employees/archived',
    headers: { cookie: cookieFor(session) },
  });
  assert.match(archivedList.body, /Neha Singh/);

  const history = await app.inject({
    method: 'GET',
    url: `/payroll/${MONTH}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.match(history.body, /Neha Singh/, 'the archived employee keeps their payroll history');

  const restore = await post(app, {
    url: `/employees/${neha.id}/restore`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(restore.statusCode, 302);
  assert.equal(
    db.prepare("SELECT status FROM employees WHERE id = ?").get(neha.id).status,
    'active',
  );
});

test('acceptance 7 — a backup can be restored to a temp folder and opened', async (t) => {
  const { app, db, dir, dbPath } = makeAcceptanceApp(t);
  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const session = sessionFor(db, owner.id);

  await createEmployeeViaForm(app, session, {
    name: 'Asha Rao',
    designation: 'Clerk',
    salary: '30000',
    aadhaar: '999941057058',
    joinedOn: '2026-01-05',
  });

  const backup = await runBackup({
    dbPath,
    backupsDir: path.join(dir, 'backups'),
    secretKeyPath: path.join(dir, 'secret.key'),
    log: () => {},
    warn: () => {},
  });

  assert.ok(fs.existsSync(backup.file), 'the backup file exists');
  assert.equal(backup.integrity ?? 'ok', 'ok');
  assert.ok(backup.size > 0);

  const restored = restoreBackup({
    backupFile: backup.file,
    targetDir: path.join(dir, 'restored'),
    dbPath,
    log: () => {},
  });

  assert.ok(fs.existsSync(restored.file));
  assert.equal(restored.integrity, 'ok');
  assert.equal(restored.contents.employees, 1, 'the restored copy holds the employee');
  assert.equal(restored.contents.users, 1);
  assert.ok(restored.migrations.includes('001_init.sql'));

  // The live database was not touched by the restore into the temp folder.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM employees').get().n, 1);
  assert.equal(fs.existsSync(`${dbPath}.before-restore.db`), false);

  const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'backup.run'").get();
  assert.ok(audit, 'the backup is audited');
});
