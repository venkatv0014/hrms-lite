// Working / Not working: someone who stops coming mid-month is paid for the days worked, stays in payroll
// until the final month is paid, and is archived only after that.
import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import { getTodayCounts } from '../src/modules/dashboard/service.js';
import { buildPayrollMonth } from '../src/modules/payroll/service.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

function as(app, db, user) {
  const session = sessionFor(db, user.id);
  return {
    get: (url) => app.inject({ method: 'GET', url, headers: { cookie: cookieFor(session) } }),
    post: (url, payload = {}) => post(app, { url, cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload }),
  };
}

function presentUpTo(db, employeeId, lastDate) {
  for (const date of monthDates('2026-11')) {
    if (date > lastDate || dayOfWeek(date) === 0) continue;
    db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, ?, 'present')").run(employeeId, date);
  }
}

async function setup(t) {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  return { app, db, owner, asha, me: as(app, db, owner) };
}

test('marking Not working needs a valid last working day, and only the Director can do it', async (t) => {
  const { app, db, asha, me } = await setup(t);
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });

  assert.equal((await as(app, db, admin).post(`/employees/${asha.id}/not-working`, { left_on: '2026-11-20' })).statusCode, 403);
  assert.equal((await as(app, db, accounts).post(`/employees/${asha.id}/not-working`, { left_on: '2026-11-20' })).statusCode, 403);

  for (const bad of ['', '20-11-2026', '2026-02-30', '2025-12-31']) {
    const response = await me.post(`/employees/${asha.id}/not-working`, { left_on: bad });
    assert.equal(response.statusCode, 400, bad); // 2025-12-31 is before the joining date 2026-01-05
  }
  assert.equal(db.prepare('SELECT left_on FROM employees').get().left_on, null);

  const edit = await me.get(`/employees/${asha.id}/edit`);
  assert.match(edit.body, /Mark as not working/);

  assert.equal((await me.post(`/employees/${asha.id}/not-working`, { left_on: '2026-11-20' })).statusCode, 302);
  assert.equal(db.prepare('SELECT left_on FROM employees').get().left_on, '2026-11-20');
  assert.match((await me.get(`/employees/${asha.id}/edit`)).body, /Mark as working again/);

  const list = (await me.get('/employees')).body;
  assert.match(list, /Not working · last day 2026-11-20/);
  assert.match((await me.get('/employees?work=left')).body, />Asha Rao</);
  assert.doesNotMatch((await me.get('/employees?work=working')).body, />Asha Rao</);

  assert.equal((await me.post(`/employees/${asha.id}/return-to-work`)).statusCode, 302);
  assert.equal(db.prepare('SELECT left_on FROM employees').get().left_on, null);
  assert.equal((await me.post(`/employees/${asha.id}/return-to-work`)).statusCode, 409);

  const actions = db.prepare("SELECT action FROM audit_log WHERE action LIKE 'employee.%' ORDER BY id").all().map((r) => r.action);
  assert.ok(actions.includes('employee.not_working'));
  assert.ok(actions.includes('employee.return_to_work'));
});

test('the days worked are paid, the days after the last working day are not, and next month drops them', async (t) => {
  const { db, asha } = await setup(t);
  presentUpTo(db, asha.id, '2026-11-20');
  db.prepare("UPDATE employees SET left_on = '2026-11-20' WHERE id = ?").run(asha.id);

  const november = buildPayrollMonth(db, '2026-11');
  assert.equal(november.rows.length, 1, 'still in November payroll, even though not working');
  const result = november.rows[0].result;
  assert.equal(november.rows[0].input.unmarkedDays, 0, 'nothing is unmarked after the last working day');
  assert.equal(result.notCoveredDays, 10, 'the 21st to the 30th');
  assert.equal(result.leaveDeductionPaise, 1_000_000); // 10 days of 30,000 / 30
  assert.equal(result.netPaise, 2_000_000);
  assert.equal(november.rows[0].employee.leftOn, '2026-11-20');

  assert.equal(buildPayrollMonth(db, '2026-12').rows.length, 0, 'not in the month after they left');
  assert.equal(buildPayrollMonth(db, '2026-10').rows.length, 1, 'still in earlier months');
});

test('attendance is open up to the last working day and closed after it', async (t) => {
  const { db, asha, me } = await setup(t);
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });
  db.prepare("UPDATE employees SET left_on = '2026-11-10' WHERE id = ?").run(asha.id);

  // Day sheet: listed on the 10th, gone on the 11th.
  assert.match((await me.get('/attendance/day?date=2026-11-10')).body, /Asha Rao/);
  const after = (await me.get('/attendance/day?date=2026-11-11')).body;
  assert.doesNotMatch(after, /Asha Rao/);
  assert.match(after, /Ravi Kumar/);

  // Marking after the last working day is refused (day sheet, calendar and grid).
  const day = await me.post('/attendance', { date: '2026-11-12', [`status_${asha.id}`]: 'present' });
  assert.equal(day.statusCode, 400);
  assert.match(day.body, /stopped working on/);
  const calendar = await me.post(`/attendance/employee/${asha.id}`, { month: '2026-11', 'day_2026-11-12': 'present' });
  assert.equal(calendar.statusCode, 400);
  const grid = await me.post('/attendance/month', { month: '2026-11', [`cell_${asha.id}_2026-11-13`]: 'present' });
  assert.equal(grid.statusCode, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attendance').get().n, 0);

  // Up to and including the last day is fine; the calendar disables the later days.
  assert.equal((await me.post('/attendance', { date: '2026-11-10', [`status_${asha.id}`]: 'present' })).statusCode, 302);
  assert.equal((await me.post(`/attendance/employee/${asha.id}`, { month: '2026-11', 'day_2026-11-09': 'present' })).statusCode, 302);
  const page = (await me.get(`/attendance/employee/${asha.id}?month=2026-11`)).body;
  assert.match(page, /title="After the last working day"/);
  assert.match(page, /id="day-2026-11-12" name="day_2026-11-12" data-main-select disabled/);
  assert.match(page, /id="day-2026-11-10" name="day_2026-11-10" data-main-select>/);

  // Next month the employee is not offered at all.
  assert.doesNotMatch((await me.get('/attendance?month=2026-12')).body, /Asha Rao/);
  assert.ok(ravi.id);
});

test('archiving needs Not working and the final payslip, unless the employee has no history', async (t) => {
  const { db, asha, me } = await setup(t);
  const mistake = createTestEmployee(db, { name: 'Added By Mistake' });

  // No attendance or payroll history: archive straight away.
  assert.equal((await me.post(`/employees/${mistake.id}/archive`)).statusCode, 302);
  assert.equal(db.prepare('SELECT status FROM employees WHERE id = ?').get(mistake.id).status, 'archived');

  presentUpTo(db, asha.id, '2026-11-20');
  const early = await me.post(`/employees/${asha.id}/archive`);
  assert.equal(early.statusCode, 409);
  assert.match(early.body, /Mark them Not working/);

  await me.post(`/employees/${asha.id}/not-working`, { left_on: '2026-11-20' });
  const unpaid = await me.post(`/employees/${asha.id}/archive`);
  assert.equal(unpaid.statusCode, 409);
  assert.match(unpaid.body, /payslip for November 2026/);
  assert.equal(db.prepare('SELECT status FROM employees WHERE id = ?').get(asha.id).status, 'active');

  assert.equal((await me.post(`/payroll/2026-11/items/${asha.id}/payslip`)).statusCode, 302);
  assert.equal((await me.post(`/employees/${asha.id}/archive`)).statusCode, 302);
  assert.equal(db.prepare('SELECT status FROM employees WHERE id = ?').get(asha.id).status, 'archived');

  // The paid month keeps its payroll; later months do not include them.
  assert.ok(buildPayrollMonth(db, '2026-11').rows.some((row) => row.employee.id === asha.id));
  assert.equal(buildPayrollMonth(db, '2026-12').rows.length, 0);
});

test('the dashboard counts only people still working on that day', async (t) => {
  const { db, asha } = await setup(t);
  createTestEmployee(db, { name: 'Ravi Kumar' });
  db.prepare("UPDATE employees SET left_on = '2026-11-10' WHERE id = ?").run(asha.id);
  assert.equal(getTodayCounts(db, '2026-11-10').activeEmployees, 2);
  assert.equal(getTodayCounts(db, '2026-11-11').activeEmployees, 1);
});
