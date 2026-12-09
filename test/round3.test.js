// Round 3 (2026-11-17): Director/Admin roles, weekly-off rule, add-on entries and change trail,
// pay date, payroll review, e-mail reports.
import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import { saveAttendance } from '../src/modules/attendance/service.js';
import {
  buildPayrollMonth,
  buildPayrollReview,
  resolvePayDate,
} from '../src/modules/payroll/service.js';
import { buildDailyMail, runScheduledReports } from '../src/modules/reports/delivery.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
  verifyAllPayroll,
} from './helpers.js';

function as(app, db, user) {
  const session = sessionFor(db, user.id);
  return {
    session,
    get: (url) => app.inject({ method: 'GET', url, headers: { cookie: cookieFor(session) } }),
    post: (url, payload = {}) =>
      post(app, { url, cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload }),
  };
}

function fillMonth(db, employeeId, month) {
  for (const date of monthDates(month)) {
    if (dayOfWeek(date) === 0) continue;
    db.prepare(
      "INSERT INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, ?, 'present', 0) " +
        "ON CONFLICT (employee_id, work_date) DO UPDATE SET status = 'present'",
    ).run(employeeId, date);
  }
}

function fakeMail(app) {
  const sent = [];
  app.mailTransportFactory = () => ({
    sendMail: async (message) => {
      sent.push(message);
    },
    close() {},
  });
  return sent;
}

/* ---------------- roles ---------------- */

test('Admin reaches every tab except Payroll and never sees pay', async (t) => {
  const { app, db } = makeTestApp(t);
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 4_500_000 });
  const me = as(app, db, admin);

  for (const url of ['/', '/employees', '/employees/new', '/attendance', '/reports?type=daily', '/users', '/settings', '/audit']) {
    assert.equal((await me.get(url)).statusCode, 200, `admin should reach ${url}`);
  }
  for (const url of ['/payroll', '/payroll/2026-11', '/reports?type=payroll', '/reports?type=pf', '/employees/archived']) {
    assert.equal((await me.get(url)).statusCode, 403, `admin must not reach ${url}`);
  }

  const list = await me.get('/employees');
  assert.doesNotMatch(list.body, /₹/);
  assert.doesNotMatch(list.body, /Basic pay/);
  const dashboard = await me.get('/');
  assert.doesNotMatch(dashboard.body, /Payroll ·/);
  const nav = await me.get('/attendance');
  assert.match(nav.body, /href="\/users"/);
  assert.doesNotMatch(nav.body, /href="\/payroll"/);
  assert.match(nav.body, /<div class="user-role">Admin<\/div>/);
});

test('the Director is shown as Director; the stored role stays owner', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const page = await as(app, db, owner).get('/attendance');
  assert.match(page.body, /<div class="user-role">Director<\/div>/);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(owner.id).role, 'owner');
});

test('an Admin adds and edits employees without ever setting or seeing salary or PF', async (t) => {
  const { app, db } = makeTestApp(t);
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  const me = as(app, db, admin);

  const form = await me.get('/employees/new');
  assert.doesNotMatch(form.body, /name="basic_salary"/);
  assert.doesNotMatch(form.body, /name="pf_enabled"/);
  assert.match(form.body, /managed by the Director/);

  // A forged salary and PF in the post are ignored.
  const created = await me.post('/employees', {
    name: 'Neha Singh',
    designation: 'Clerk',
    mobile: '9876500001',
    basic_salary: '99999',
    pf_enabled: '1',
    pf_number: 'FORGED-1',
    pf_amount: '5000',
  });
  assert.equal(created.statusCode, 302);
  const row = db.prepare("SELECT * FROM employees WHERE name = 'Neha Singh'").get();
  assert.equal(row.basic_salary_paise, 0);
  assert.equal(row.pf_enabled, 0);
  assert.equal(row.pf_number, null);

  // Existing pay survives an Admin edit.
  db.prepare("UPDATE employees SET basic_salary_paise = 3000000, pf_enabled = 1, pf_number = 'PF-1', pf_deduction_paise = 180000 WHERE id = ?").run(row.id);
  const edit = await me.post(`/employees/${row.id}`, {
    name: 'Neha S. Singh',
    designation: 'Senior Clerk',
    mobile: '9876500001',
    basic_salary: '1',
    pf_amount: '1',
  });
  assert.equal(edit.statusCode, 302);
  const after = db.prepare('SELECT * FROM employees WHERE id = ?').get(row.id);
  assert.equal(after.name, 'Neha S. Singh');
  assert.equal(after.basic_salary_paise, 3_000_000);
  assert.equal(after.pf_enabled, 1);
  assert.equal(after.pf_deduction_paise, 180_000);

  const editPage = await me.get(`/employees/${row.id}/edit`);
  assert.doesNotMatch(editPage.body, /30000\.00/);
  assert.equal((await me.post(`/employees/${row.id}/archive`)).statusCode, 403);
});

test('an Admin cannot create, promote, change or reset a Director', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  const me = as(app, db, admin);

  const create = await me.post('/users', { username: 'boss2', full_name: 'Boss Two', role: 'owner', password: 'a long password 1' });
  assert.equal(create.statusCode, 400);
  assert.match(create.body, /Only a Director/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'boss2'").get().n, 0);

  assert.equal((await me.post(`/users/${owner.id}/password`, { password: 'another long password' })).statusCode, 400);
  assert.equal((await me.post(`/users/${owner.id}/disable`)).statusCode, 400);
  assert.equal((await me.post(`/users/${owner.id}/role`, { role: 'manager' })).statusCode, 400);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(owner.id).role, 'owner');

  // But Admin can create a Manager and approve registrations (never as Director).
  const ok = await me.post('/users', { username: 'mgr', full_name: 'Mgr One', role: 'manager', password: 'a long password 1' });
  assert.equal(ok.statusCode, 302);
  const page = await me.get('/users');
  assert.doesNotMatch(page.body, /<option value="owner"/);
  assert.match(page.body, /Only a Director can manage this account/);
});

test('Admin cannot change pay rules or e-mail settings; the Director can', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner', role: 'owner' });
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  const base = {
    company_name: 'Acme Co',
    company_address: '',
    emp_id_prefix: 'EMP00',
    emp_id_digits: '4',
    session_idle_minutes: '30',
    session_max_hours: '12',
  };

  const adminSave = await as(app, db, admin).post('/settings', {
    ...base,
    weekly_off_day: '3',
    paid_leaves_per_month: '9',
    ot_multiplier_bp: '30000',
    report_morning_time: '10:00',
    report_evening_time: '20:00',
    report_email_to: 'attacker@example.com',
    smtp_host: 'evil.example.com',
  });
  assert.equal(adminSave.statusCode, 302);
  const get = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key).value;
  assert.equal(get('weekly_off_day'), '0');
  assert.equal(get('paid_leaves_per_month'), '0');
  assert.equal(get('ot_multiplier_bp'), '10000');
  assert.equal(get('report_email_to'), '');
  assert.equal(get('smtp_host'), '');

  const adminPage = await as(app, db, admin).get('/settings');
  assert.match(adminPage.body, /only the Director can change them/);
  assert.doesNotMatch(adminPage.body, /E-mail reports/);

  const ownerSave = await as(app, db, owner).post('/settings', { ...base, weekly_off_day: '6', paid_leaves_per_month: '1', ot_multiplier_bp: '10000', report_morning_time: '11:00', report_evening_time: '21:00', smtp_port: '587' });
  assert.equal(ownerSave.statusCode, 302);
  assert.equal(get('weekly_off_day'), '6');
});

/* ---------------- attendance rules ---------------- */

test('work on the weekly off must be Present + OH or OF; unchanged old records never block a save', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const me = as(app, db, owner);
  const sunday = '2026-11-08'; // a Sunday

  for (const option of ['present', 'half_day', 'leave', 'holiday']) {
    const response = await me.post('/attendance', { date: sunday, [`status_${asha.id}`]: option });
    assert.equal(response.statusCode, 400, `${option} on a Sunday is refused`);
    assert.match(response.body, /weekly off/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attendance').get().n, 0);

  const plusOnLeave = await me.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'leave', [`plus_${asha.id}`]: 'ot_half' });
  assert.equal(plusOnLeave.statusCode, 400, 'an add-on needs Present');

  const ok = await me.post('/attendance', { date: sunday, [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: 'ot_full' });
  assert.equal(ok.statusCode, 302);
  assert.equal(db.prepare('SELECT ot_half_units FROM attendance WHERE work_date = ?').get(sunday).ot_half_units, 2);

  // An old plain-Present Sunday record already in the database does not block saving that month.
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-15', 'present')").run(asha.id);
  const month = await me.post(`/attendance/employee/${asha.id}`, {
    month: '2026-11',
    'day_2026-11-15': 'present',
    'day_2026-11-02': 'present',
  });
  assert.equal(month.statusCode, 302);

  // ...but changing it to anything other than overtime is refused.
  const change = await me.post(`/attendance/employee/${asha.id}`, { month: '2026-11', 'day_2026-11-15': 'leave' });
  assert.equal(change.statusCode, 400);

  // The month grid and the calendar offer only W / P+OH / P+OF on a weekly off.
  const calendar = await me.get(`/attendance/employee/${asha.id}?month=2026-11`);
  const mainSelect = calendar.body.match(/<select id="day-2026-11-22"[\s\S]*?<\/select>/)[0];
  const subSelect = calendar.body.match(/<select id="sub-2026-11-22"[\s\S]*?<\/select>/)[0];
  assert.match(mainSelect, /value="weekly_off"/);
  assert.doesNotMatch(mainSelect, /value="(present|leave|holiday)"/);
  assert.match(subSelect, /value="ot_half"/);
  assert.doesNotMatch(subSelect, /value="half_day"/);
});

test('the add-on on the day sheet is stored as one record and every change is traced', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const me = as(app, db, owner);

  await me.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: '' });
  await me.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: 'ot_half' });
  await me.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: 'half_day' });

  const rows = db.prepare('SELECT * FROM attendance').all();
  assert.equal(rows.length, 1, 'P, then P+OH, then P+H is always the same single record');
  assert.equal(rows[0].status, 'half_day');
  assert.equal(rows[0].ot_half_units, 0);

  const trail = db.prepare("SELECT detail FROM audit_log WHERE action = 'attendance.save' ORDER BY id").all().map((r) => r.detail);
  assert.match(trail[0], new RegExp(`${asha.emp_code} —→P`));
  assert.match(trail[1], /P→P\+OH/);
  assert.match(trail[2], /P\+OH→P\+H/);

  // Saving the same value again changes nothing and keeps who marked it.
  const before = db.prepare('SELECT marked_by, updated_at FROM attendance').get();
  saveAttendance(db, owner, { date: '2026-11-04', entries: new Map([[asha.id, 'half_day']]) });
  assert.deepEqual(db.prepare('SELECT marked_by, updated_at FROM attendance').get(), before);
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'attendance.save' ORDER BY id DESC").get().detail, /no changes/);

  const page = await me.get('/attendance/day?date=2026-11-04');
  assert.match(page.body, new RegExp(`name="status_${asha.id}" value="present" checked`));
  assert.match(page.body, new RegExp(`name="plus_${asha.id}" value="half_day" checked`));
});

test('payroll for a Present + half-day, overtime and holiday mix is exact', async (t) => {
  const { db } = makeTestApp(t);
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  fillMonth(db, asha.id, '2026-11');
  const set = (date, status, ot = 0) =>
    db.prepare('UPDATE attendance SET status = ?, ot_half_units = ? WHERE employee_id = ? AND work_date = ?').run(status, ot, asha.id, date);
  set('2026-11-03', 'half_day'); // P + H: 0.5 day cut = 50,000 paise (30,000 / 30 / 2 * 100)
  set('2026-11-04', 'present', 1); // P + OH: +0.5 day = +50,000
  set('2026-11-05', 'present', 2); // P + OF: +1 day = +100,000
  set('2026-11-06', 'holiday'); // D: paid, no change
  db.prepare("INSERT INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, '2026-11-08', 'present', 2)").run(asha.id); // Sunday worked as OF: +100,000

  const result = buildPayrollMonth(db, '2026-11').rows[0].result;
  assert.equal(result.leaveDeductionPaise, 50_000);
  assert.equal(result.otPayPaise, 50_000 + 100_000 + 100_000);
  assert.equal(result.netPaise, 3_000_000 - 50_000 + 250_000);
});

/* ---------------- pay date and review ---------------- */

test('the pay date is validated, stored on approval, shown, and printed on new payslips', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  fillMonth(db, asha.id, '2026-11');
  await verifyAllPayroll(db, owner, '2026-11');
  const me = as(app, db, owner);

  assert.throws(() => resolvePayDate('2026-11', '2026-10-31'), /before the payroll month/);
  assert.throws(() => resolvePayDate('2026-11', '2027-06-01'), /too far/);
  assert.throws(() => resolvePayDate('2026-11', '15/12/2026'), /valid pay date/);
  assert.equal(resolvePayDate('2026-11', '', '2026-12-02'), '2026-12-02');

  const bad = await me.post('/payroll/2026-11/finalize', { pay_date: '2026-10-31' });
  assert.equal(bad.statusCode, 400);
  assert.equal(db.prepare("SELECT status FROM payroll_runs WHERE month = '2026-11'").get().status, 'draft');

  const ok = await me.post('/payroll/2026-11/finalize', { pay_date: '2026-12-15' });
  assert.equal(ok.statusCode, 302);
  assert.match((await me.get('/payroll/2026-11')).body, /Pay date <strong>2026-12-15<\/strong>/);

  await me.post(`/payroll/2026-11/items/${asha.id}/payslip`);
  const snapshot = JSON.parse(db.prepare('SELECT snapshot_json FROM payslips').get().snapshot_json);
  assert.equal(snapshot.payDate, '2026-12-15');
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'payroll.finalize'").get().detail, /pay date 2026-12-15/);
});

test('the payroll review finds duplicates and gates approval until every row is verified', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const first = createTestEmployee(db, { name: 'Asha  Rao', basicSalaryPaise: 3_000_000 });
  const second = createTestEmployee(db, { name: 'asha rao', basicSalaryPaise: 3_000_000 });
  const third = createTestEmployee(db, { name: 'Ravi Kumar', basicSalaryPaise: 3_000_000 });
  db.prepare("UPDATE employees SET mobile = '9876500001' WHERE id IN (?, ?)").run(second.id, third.id);
  for (const employee of [first, second, third]) fillMonth(db, employee.id, '2026-11');
  const me = as(app, db, owner);

  const review = buildPayrollReview(db, '2026-11');
  assert.equal(review.duplicates.length, 2, 'same name, and same mobile');
  const kinds = review.duplicates.map((group) => group.kind).sort();
  assert.deepEqual(kinds, ['mobile', 'name']);
  const row = (id) => review.rows.find((item) => item.employee.id === id);
  assert.ok(row(first.id).flags.some((f) => f.code === 'DUPLICATE'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payroll_runs').get().n, 0, 'reviewing writes nothing');

  const page = await me.get('/payroll/2026-11/review');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Possible duplicate entries/);
  assert.match(page.body, /Same name as/);

  // verify_clean skips rows with a warning.
  assert.equal((await me.post('/payroll/2026-11/review/verify', { verify_clean: '1' })).statusCode, 400, 'nothing is clean');

  // A warning row needs a reason.
  const noReason = await me.post('/payroll/2026-11/review/verify', { [`verify_${first.id}`]: '1' });
  assert.equal(noReason.statusCode, 400);
  assert.match(noReason.body, /Enter a reason/);
  const withReason = await me.post('/payroll/2026-11/review/verify', {
    [`verify_${first.id}`]: '1',
    [`verify_${second.id}`]: '1',
    [`verify_${third.id}`]: '1',
    note: 'Checked against the registry: three different people',
  });
  assert.equal(withReason.statusCode, 302);
  assert.equal(buildPayrollReview(db, '2026-11').counts.verified, 3);

  // Changing pay after verifying makes the tick stale and blocks approval.
  await me.post(`/payroll/2026-11/items/${third.id}`, { bonus: '500' });
  const stale = buildPayrollReview(db, '2026-11');
  assert.equal(stale.rows.find((r) => r.employee.id === third.id).status, 'stale');
  const blocked = await me.post('/payroll/2026-11/finalize');
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.body, /not verified/);

  await me.post('/payroll/2026-11/review/verify', { [`verify_${third.id}`]: '1', note: 'bonus checked' });
  assert.equal((await me.post('/payroll/2026-11/finalize', { pay_date: '2026-12-14' })).statusCode, 302);

  // Finalized: no more ticking.
  const late = await me.post('/payroll/2026-11/review/verify', { [`verify_${first.id}`]: '1', note: 'x y z' });
  assert.equal(late.statusCode, 409);
});

test('the review flags unpaid weekly-off work, a net jump, unmarked days and a missing salary; errors cannot be verified', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  const zero = createTestEmployee(db, { name: 'Zero Pay', basicSalaryPaise: 0 });
  fillMonth(db, asha.id, '2026-10');
  fillMonth(db, asha.id, '2026-11');
  fillMonth(db, zero.id, '2026-11');
  // A legacy Sunday worked as plain Present (no overtime) and a big leave block.
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-08', 'present')").run(asha.id);
  for (const day of ['03', '04', '05', '06', '07', '09', '10', '11']) {
    db.prepare("UPDATE attendance SET status = 'leave' WHERE employee_id = ? AND work_date = ?").run(asha.id, `2026-11-${day}`);
  }
  db.prepare("DELETE FROM attendance WHERE employee_id = ? AND work_date = '2026-11-12'").run(zero.id);

  const review = buildPayrollReview(db, '2026-11');
  const codes = (id) => review.rows.find((row) => row.employee.id === id).flags.map((f) => f.code);
  assert.ok(codes(asha.id).includes('WORKED_OFF_DAY'));
  assert.ok(codes(asha.id).includes('NET_JUMP'));
  assert.ok(codes(zero.id).includes('ZERO_BASIC'));
  assert.ok(codes(zero.id).includes('UNMARKED'));

  const me = as(app, db, owner);
  const refused = await me.post('/payroll/2026-11/review/verify', { [`verify_${zero.id}`]: '1', note: 'looks fine to me' });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body, /must be fixed first/);
});

test('Accounts can review and verify but a Manager and Admin cannot see the review', async (t) => {
  const { app, db } = makeTestApp(t);
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  assert.equal((await as(app, db, accounts).get('/payroll/2026-11/review')).statusCode, 200);
  assert.equal((await as(app, db, manager).get('/payroll/2026-11/review')).statusCode, 403);
  assert.equal((await as(app, db, admin).get('/payroll/2026-11/review')).statusCode, 403);
});

/* ---------------- e-mail ---------------- */

const MAIL_SETTINGS = {
  company_name: 'Acme Co',
  company_address: '',
  emp_id_prefix: 'EMP00',
  emp_id_digits: '4',
  weekly_off_day: '0',
  paid_leaves_per_month: '0',
  ot_multiplier_bp: '10000',
  session_idle_minutes: '30',
  session_max_hours: '12',
  report_email_to: 'director@example.com',
  smtp_from: 'hr@example.com',
  smtp_host: 'smtp.example.com',
  smtp_port: '587',
  smtp_user: 'hr@example.com',
  smtp_pass: 'app-password-123',
  report_morning_time: '11:00',
  report_evening_time: '21:00',
  report_daily_enabled: '1',
  report_monthly_enabled: '1',
};

test('e-mail settings are validated and the password is stored encrypted, never shown', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const me = as(app, db, owner);

  for (const bad of [
    { report_email_to: 'not-an-email' },
    { smtp_from: 'a b@c.com' },
    { smtp_host: 'bad host!' },
    { smtp_port: '8080' },
    { report_morning_time: '25:00' },
    { smtp_host: '' },
    { smtp_pass: '' },
  ]) {
    const response = await me.post('/settings', { ...MAIL_SETTINGS, ...bad });
    assert.equal(response.statusCode, 400, JSON.stringify(bad));
  }

  const ok = await me.post('/settings', MAIL_SETTINGS);
  assert.equal(ok.statusCode, 302);
  const stored = db.prepare("SELECT value FROM settings WHERE key = 'smtp_pass_enc'").get().value;
  assert.ok(stored.length > 20);
  assert.ok(!stored.includes('app-password-123'));
  const dump = db.prepare('SELECT key, value FROM settings').all().map((r) => `${r.key}=${r.value}`).join('\n');
  assert.ok(!dump.includes('app-password-123'));

  const page = await me.get('/settings');
  assert.ok(!page.body.includes('app-password-123'));
  assert.match(page.body, /saved \(leave blank to keep\)/);
  const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'settings.update'").get().detail;
  assert.ok(!audit.includes('app-password-123'));

  // Blank password keeps the saved one; the remove box clears it.
  const keep = await me.post('/settings', { ...MAIL_SETTINGS, smtp_pass: '' });
  assert.equal(keep.statusCode, 302);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'smtp_pass_enc'").get().value, stored);
});

test('test e-mail, e-mail this report, and role limits', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  const sent = fakeMail(app);
  createTestEmployee(db, { name: 'Asha Rao' });

  const notSet = await as(app, db, accounts).post('/reports/email', { type: 'daily', period: '2026-11-02' });
  assert.match(notSet.headers.location, /notice=no-mail/);
  assert.equal(sent.length, 0);

  await as(app, db, owner).post('/settings', MAIL_SETTINGS);

  const test1 = await as(app, db, owner).post('/settings/test-email');
  assert.match(test1.headers.location, /notice=test-sent/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'director@example.com');
  assert.equal((await as(app, db, admin).post('/settings/test-email')).statusCode, 403);

  const report = await as(app, db, accounts).post('/reports/email', { type: 'payroll', period: '2026-11' });
  assert.match(report.headers.location, /notice=emailed/);
  assert.equal(sent.length, 2);
  assert.match(sent[1].attachments[0].filename, /report-payroll-2026-11\.csv/);
  assert.equal(sent[1].to, 'director@example.com', 'the recipient comes from Settings, never from the request');

  const forbidden = await as(app, db, admin).post('/reports/email', { type: 'payroll', period: '2026-11' });
  assert.equal(forbidden.statusCode, 403);
  assert.equal(sent.length, 2);

  app.mailTransportFactory = () => ({ sendMail: async () => { throw new Error('boom'); }, close() {} });
  const failed = await as(app, db, accounts).post('/reports/email', { type: 'daily', period: '2026-11-02' });
  assert.match(failed.headers.location, /notice=mail-failed/);
});

test('the 11:00 and 21:00 reports go out once per day, inside their window, and failures are retried later', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  createTestEmployee(db, { name: 'Ravi Kumar' });
  await as(app, db, owner).post('/settings', MAIL_SETTINGS);
  const sent = fakeMail(app);
  const cipher = app.getAadhaarCipher();
  const deps = { transportFactory: app.mailTransportFactory };
  const at = (hours, minutes) => new Date(2026, 10, 17, hours, minutes); // 17 Nov 2026, local time

  assert.deepEqual(await runScheduledReports(db, cipher, at(10, 59), deps), [], 'before the time');
  assert.deepEqual(await runScheduledReports(db, cipher, at(11, 0), deps), ['morning']);
  assert.deepEqual(await runScheduledReports(db, cipher, at(11, 1), deps), [], 'not twice');
  assert.deepEqual(await runScheduledReports(db, cipher, at(12, 5), deps), [], 'window passed');
  assert.deepEqual(await runScheduledReports(db, cipher, at(21, 30), deps), ['evening']);
  assert.equal(sent.length, 2);
  assert.match(sent[0].subject, /Attendance report 11:00/);
  assert.match(sent[0].text, /Not marked yet: Asha Rao/);
  assert.match(sent[1].subject, /Attendance report 21:00/);
  assert.match(sent[0].attachments[0].content, /Employee ID,Name,Designation,Status/);

  // Next day sends again.
  assert.deepEqual(await runScheduledReports(db, cipher, new Date(2026, 10, 18, 11, 2), deps), ['morning']);

  // A failure is recorded without secrets and retried only after the retry gap.
  let calls = 0;
  const failing = { transportFactory: () => ({ sendMail: async () => { calls += 1; throw new Error('SMTP down'); }, close() {} }) };
  assert.deepEqual(await runScheduledReports(db, cipher, new Date(2026, 10, 19, 11, 0), failing), []);
  assert.deepEqual(await runScheduledReports(db, cipher, new Date(2026, 10, 19, 11, 5), failing), []);
  assert.equal(calls, 1, 'no retry inside 10 minutes');
  assert.deepEqual(await runScheduledReports(db, cipher, new Date(2026, 10, 19, 11, 11), deps), ['morning']);
  assert.match(String(db.prepare("SELECT value FROM settings WHERE key = 'mail_last_error'").get().value), /^$/);

  assert.ok(buildDailyMail(db, '2026-11-17', '11:00').subject.includes('17 November 2026'));
  assert.ok(asha.id);
});

test('nothing is sent when e-mail is off or half set up', async (t) => {
  const { app, db } = makeTestApp(t);
  createTestEmployee(db, { name: 'Asha Rao' });
  const sent = fakeMail(app);
  const cipher = app.getAadhaarCipher();
  const deps = { transportFactory: app.mailTransportFactory };
  assert.deepEqual(await runScheduledReports(db, cipher, new Date(2026, 10, 17, 11, 0), deps), []);
  db.prepare("UPDATE settings SET value = '1' WHERE key = 'report_daily_enabled'").run();
  assert.deepEqual(await runScheduledReports(db, cipher, new Date(2026, 10, 17, 11, 0), deps), [], 'no server or address yet');
  assert.equal(sent.length, 0);
});

test('approving a month e-mails the attendance and payroll reports with the pay date', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  fillMonth(db, asha.id, '2026-11');
  const me = as(app, db, owner);
  await me.post('/settings', MAIL_SETTINGS);
  const sent = fakeMail(app);
  await verifyAllPayroll(db, owner, '2026-11');

  const response = await me.post('/payroll/2026-11/finalize', { pay_date: '2026-12-15' });
  assert.equal(response.statusCode, 302);
  await new Promise((resolve) => setTimeout(resolve, 50)); // the mail is sent after the redirect

  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /Payroll approved · November 2026/);
  assert.match(sent[0].text, /Pay date: 2026-12-15/);
  assert.match(sent[0].text, /Net payable: ₹30,000\.00/);
  assert.deepEqual(sent[0].attachments.map((a) => a.filename), ['report-monthly-2026-11.csv', 'report-payroll-2026-11.csv']);
});
