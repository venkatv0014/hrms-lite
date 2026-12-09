// Round 2 of owner requests (2026-11-17): registration with approval, paid holiday "D", month grid
// edit mode, leave patterns, draft payroll cleanup, reports.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildReport, toCsv } from '../src/modules/reports/service.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  getCookie,
  login,
  makeTestApp,
  post,
  sessionFor,
  TEST_PASSWORD,
} from './helpers.js';

async function register(app, payload) {
  const page = await app.inject({ method: 'GET', url: '/register' });
  const csrf = getCookie(page, 'csrf');
  return post(app, { url: '/register', cookie: `csrf=${csrf}`, csrf, payload });
}

const NEW_USER = {
  full_name: 'Rita Sharma',
  username: 'rita',
  role: 'manager',
  password: 'a long password 1',
  password_confirm: 'a long password 1',
};

test('registration creates an inactive pending user who cannot sign in until the Owner approves', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });

  const page = await app.inject({ method: 'GET', url: '/register' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Request an account/);

  const response = await register(app, NEW_USER);
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/login?registered=1');

  const row = db.prepare("SELECT * FROM users WHERE username = 'rita'").get();
  assert.equal(row.is_active, 0);
  assert.equal(row.approval_status, 'pending');
  assert.equal(row.role, 'manager');

  // Right password, but still pending: a clear message, no session.
  const attempt = await login(app, db, 'rita', 'a long password 1');
  assert.equal(attempt.token, null);
  assert.equal(attempt.response.statusCode, 401);
  assert.match(attempt.response.body, /waiting for the Director/);
  assert.equal(db.prepare('SELECT failed_logins FROM users WHERE username = ?').get('rita').failed_logins, 0);

  // The Owner sees it, approves it as Accounts, and the person can sign in.
  const session = sessionFor(db, owner.id);
  const list = await app.inject({ method: 'GET', url: '/users', headers: { cookie: cookieFor(session) } });
  assert.match(list.body, /Waiting for approval/);
  assert.match(list.body, /Rita Sharma/);

  const approve = await post(app, {
    url: `/users/${row.id}/approve`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { role: 'accounts' },
  });
  assert.equal(approve.statusCode, 302);
  const after = db.prepare("SELECT * FROM users WHERE username = 'rita'").get();
  assert.equal(after.is_active, 1);
  assert.equal(after.approval_status, 'approved');
  assert.equal(after.role, 'accounts');

  const ok = await login(app, db, 'rita', 'a long password 1');
  assert.ok(ok.token, 'approved user signs in');

  const actions = db.prepare('SELECT action FROM audit_log').all().map((r) => r.action);
  assert.ok(actions.includes('user.register'));
  assert.ok(actions.includes('user.approve'));
});

test('registration is validated, cannot ask for Owner, and a rejected request is removed', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });

  const asOwner = await register(app, { ...NEW_USER, role: 'owner' });
  assert.equal(asOwner.statusCode, 400);
  const mismatch = await register(app, { ...NEW_USER, password_confirm: 'different password 1' });
  assert.equal(mismatch.statusCode, 400);
  assert.match(mismatch.body, /do not match/);
  const weak = await register(app, { ...NEW_USER, password: 'short', password_confirm: 'short' });
  assert.equal(weak.statusCode, 400);
  const taken = await register(app, { ...NEW_USER, username: 'owner' });
  assert.equal(taken.statusCode, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1, 'nothing was created');

  assert.equal((await register(app, NEW_USER)).statusCode, 302);
  const pending = db.prepare("SELECT id FROM users WHERE username = 'rita'").get();

  const session = sessionFor(db, owner.id);
  const enable = await post(app, {
    url: `/users/${pending.id}/enable`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(enable.statusCode, 400, 'a pending user cannot be enabled around the approval');
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = ?').get(pending.id).is_active, 0);

  const reject = await post(app, {
    url: `/users/${pending.id}/reject`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(reject.statusCode, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'rita'").get().n, 0);

  // Approving an unknown or already-approved id is refused.
  const again = await post(app, {
    url: `/users/${owner.id}/approve`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { role: 'manager' },
  });
  assert.equal(again.statusCode, 400);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(owner.id).role, 'owner');
});

test('non-owners cannot approve or reject, and the login page has the new look', async (t) => {
  const { app, db } = makeTestApp(t);
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  await register(app, NEW_USER);
  const pending = db.prepare("SELECT id FROM users WHERE username = 'rita'").get();
  const session = sessionFor(db, accounts.id);

  for (const action of ['approve', 'reject']) {
    const denied = await post(app, {
      url: `/users/${pending.id}/${action}`,
      cookie: cookieWithCsrf(session),
      csrf: session.csrfToken,
      payload: { role: 'manager' },
    });
    assert.equal(denied.statusCode, 403, action);
  }

  const loginPage = await app.inject({ method: 'GET', url: '/login' });
  assert.match(loginPage.body, /HRMS Lite/);
  assert.match(loginPage.body, /<h1>HRMS<\/h1>/);
  assert.match(loginPage.body, /rel="icon" href="\/favicon\.svg"/);
  assert.doesNotMatch(loginPage.body, /given to you by the Owner/);
  assert.doesNotMatch(loginPage.body, /your data stays on this computer/);
  assert.doesNotMatch(loginPage.body, /brand-mark/);
  const icon = await app.inject({ method: 'GET', url: '/favicon.svg' });
  assert.equal(icon.statusCode, 200);
});

test('Paid holiday "D" is stored, shown, and costs nothing in payroll', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });

  const save = await post(app, {
    url: '/attendance',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { date: '2026-11-04', [`status_${asha.id}`]: 'holiday' },
  });
  assert.equal(save.statusCode, 302);
  const stored = db.prepare('SELECT * FROM attendance WHERE work_date = ?').get('2026-11-04');
  assert.equal(stored.status, 'holiday');
  assert.equal(stored.ot_half_units, 0);

  // Work on a paid holiday is overtime (D + OH is allowed), but a leave or half-day can never carry overtime.
  db.prepare("INSERT INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, '2026-11-05', 'holiday', 1)").run(asha.id);
  db.prepare("DELETE FROM attendance WHERE work_date = '2026-11-05'").run();
  for (const status of ['leave', 'half_day']) {
    assert.throws(() =>
      db.prepare('INSERT INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, ?, ?, 1)').run(asha.id, '2026-11-05', status),
    );
  }

  const month = await app.inject({ method: 'GET', url: '/attendance?month=2026-11', headers: { cookie: cookieFor(session) } });
  assert.match(month.body, /cell-holiday[^>]*>.*?<i class="code">D<\/i>/s);
  assert.match(month.body, /Paid holiday/);

  const sheet = await app.inject({ method: 'GET', url: '/attendance/day?date=2026-11-04', headers: { cookie: cookieFor(session) } });
  assert.match(sheet.body, new RegExp(`name="status_${asha.id}" value="holiday" checked`));
  const preset = await app.inject({ method: 'GET', url: '/attendance/day?date=2026-11-10&all=holiday', headers: { cookie: cookieFor(session) } });
  assert.match(preset.body, new RegExp(`name="status_${asha.id}" value="holiday" checked`));

  // Payroll: every working day present except the holiday -> full basic, no deduction, not "unmarked".
  for (let day = 1; day <= 30; day += 1) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    if (date === '2026-11-04' || [1, 8, 15, 22, 29].includes(day)) continue;
    db.prepare("INSERT OR IGNORE INTO attendance (employee_id, work_date, status) VALUES (?, ?, 'present')").run(asha.id, date);
  }
  const { buildPayrollMonth } = await import('../src/modules/payroll/service.js');
  const row = buildPayrollMonth(db, '2026-11').rows[0];
  assert.equal(row.input.unmarkedDays, 0);
  assert.equal(row.result.leaveDeductionPaise, 0);
  assert.equal(row.result.netPaise, 3_000_000);
});

test('the month grid saves many cells at once, audited, and respects the finalized lock', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });
  const gone = createTestEmployee(db, { name: 'Gone Guy', status: 'archived' });
  const send = (payload) =>
    post(app, { url: '/attendance/month', cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload });

  const page = await app.inject({ method: 'GET', url: '/attendance?month=2026-11', headers: { cookie: cookieFor(session) } });
  assert.match(page.body, /data-grid-edit/);
  assert.match(page.body, new RegExp(`data-emp="${asha.id}" data-date="2026-11-02"`));

  const ok = await send({
    month: '2026-11',
    [`cell_${asha.id}_2026-11-02`]: 'present',
    [`cell_${asha.id}_2026-11-03`]: 'ot_full',
    [`cell_${ravi.id}_2026-11-02`]: 'holiday',
    [`cell_${ravi.id}_2026-11-03`]: '',
  });
  assert.equal(ok.statusCode, 302);
  assert.equal(ok.headers.location, '/attendance?month=2026-11&notice=saved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attendance').get().n, 3);
  assert.equal(db.prepare("SELECT ot_half_units FROM attendance WHERE work_date = '2026-11-03'").get().ot_half_units, 2);
  const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'attendance.save'").get();
  assert.match(audit.detail, /grid edit/);

  const bad = await send({ month: '2026-11', [`cell_${asha.id}_2026-12-01`]: 'present' });
  assert.equal(bad.statusCode, 400);
  const badOption = await send({ month: '2026-11', [`cell_${asha.id}_2026-11-04`]: 'absent' });
  assert.equal(badOption.statusCode, 400);
  const archived = await send({ month: '2026-11', [`cell_${gone.id}_2026-11-04`]: 'present' });
  assert.equal(archived.statusCode, 400);
  const empty = await send({ month: '2026-11' });
  assert.equal(empty.statusCode, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attendance').get().n, 3, 'rejected saves write nothing');

  db.prepare("INSERT INTO payroll_runs (month, status) VALUES ('2026-11', 'finalized')").run();
  const locked = await send({ month: '2026-11', [`cell_${asha.id}_2026-11-04`]: 'present' });
  assert.equal(locked.statusCode, 409);
  const lockedPage = await app.inject({ method: 'GET', url: '/attendance?month=2026-11', headers: { cookie: cookieFor(session) } });
  assert.doesNotMatch(lockedPage.body, /data-grid-edit/, 'no edit button on a finalized month');
});

test('the dashboard is a plain glance: no to-do cards and no shortcut buttons', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const page = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(sessionFor(db, owner.id)) } });
  assert.equal(page.statusCode, 200);
  for (const gone of ['Needs attention', 'New joiners', 'Most leave this month', 'Mark today', '+ Add employee', 'joined in the last 30 days']) {
    assert.ok(!page.body.includes(gone), gone);
  }
  for (const kept of ['Active employees', 'Today’s attendance', 'On leave today', 'Present days by month']) {
    assert.ok(page.body.includes(kept), kept);
  }
  assert.match(page.body, /stat-grid cols-4/);
});

test('opening a payroll month writes nothing and the Payroll tab goes to the current month', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  const headers = { cookie: cookieFor(session) };

  await app.inject({ method: 'GET', url: '/payroll/2026-11', headers });
  await app.inject({ method: 'GET', url: '/payroll/2026-10', headers });
  await app.inject({ method: 'GET', url: '/payroll/2026-11?edit=1', headers });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payroll_runs').get().n, 0);

  const tab = await app.inject({ method: 'GET', url: '/payroll', headers });
  assert.equal(tab.statusCode, 302);
  assert.match(tab.headers.location, /^\/payroll\/\d{4}-\d{2}$/);
});

test('employee list: PF column is blank when off and shows the amount when on', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const on = createTestEmployee(db, { name: 'Has Pf' });
  createTestEmployee(db, { name: 'No Pf' });
  db.prepare("UPDATE employees SET pf_enabled = 1, pf_number = 'PF-1', pf_deduction_paise = 180000 WHERE id = ?").run(on.id);

  const page = await app.inject({ method: 'GET', url: '/employees', headers: { cookie: cookieFor(sessionFor(db, owner.id)) } });
  assert.match(page.body, /PF deduction/);
  assert.match(page.body, /₹1,800\.00/);
  assert.doesNotMatch(page.body, /badge[^>]*>PF o(n|ff)</, 'no PF badges: the column shows the amount or nothing');
});

test('reports: daily, monthly, payroll and PF views plus a safe CSV download', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  const asha = createTestEmployee(db, { name: '=cmd|calc', basicSalaryPaise: 3_000_000 });
  db.prepare("UPDATE employees SET pf_enabled = 1, pf_number = 'PF-9', pf_deduction_paise = 180000 WHERE id = ?").run(asha.id);
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-02', 'present')").run(asha.id);
  const headers = { cookie: cookieFor(sessionFor(db, owner.id)) };

  for (const [type, period, needle] of [
    ['daily', '2026-11-02', /1 present/],
    ['monthly', '2026-11', /Present days/],
    ['payroll', '2026-11', /Payroll register/],
    ['pf', '2026-11', /PF-9/],
  ]) {
    const page = await app.inject({ method: 'GET', url: `/reports?type=${type}&period=${period}`, headers });
    assert.equal(page.statusCode, 200, type);
    assert.match(page.body, needle, type);
  }

  const bad = await app.inject({ method: 'GET', url: '/reports?type=daily&period=2026-02-30', headers });
  assert.equal(bad.statusCode, 400);
  const unknown = await app.inject({ method: 'GET', url: '/reports?type=secret', headers });
  assert.equal(unknown.statusCode, 403);

  const csv = await app.inject({ method: 'GET', url: '/reports?type=pf&period=2026-11&format=csv', headers });
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /^text\/csv/);
  assert.match(csv.headers['content-disposition'], /report-pf-2026-11\.csv/);
  assert.match(csv.body, /1800\.00/);
  assert.match(csv.body, /'=cmd\|calc/, 'formula-looking text is neutralised');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'report.export'").get().n, 1);

  const denied = await app.inject({ method: 'GET', url: '/reports', headers: { cookie: cookieFor(sessionFor(db, manager.id)) } });
  assert.equal(denied.statusCode, 403);

  // No run was created by reporting on a draft month.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payroll_runs').get().n, 0);
  assert.equal(toCsv(buildReport(db, 'monthly', '2026-11').report).startsWith('﻿'), true);
});
