import test from 'node:test';
import assert from 'node:assert/strict';

import { barChart } from '../src/lib/svg-charts.js';
import { addMonths, lastMonths } from '../src/lib/dates.js';
import {
  getMonthlyTrend,
  getOnLeaveToday,
  getTodayCounts,
} from '../src/modules/dashboard/service.js';
import { cookieFor, createTestEmployee, createTestUser, makeTestApp, sessionFor } from './helpers.js';

function mark(db, employeeId, date, status, otHalfUnits = 0) {
  db.prepare(
    `INSERT INTO attendance (employee_id, work_date, status, ot_half_units)
     VALUES (?, ?, ?, ?)`,
  ).run(employeeId, date, status, otHalfUnits);
}

test('addMonths and lastMonths roll over years', () => {
  assert.equal(addMonths('2026-11', 1), '2026-12');
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(addMonths('2026-11', -12), '2025-11');
  assert.equal(addMonths('bad', 1), '');

  const months = lastMonths(12, new Date(2026, 10, 12));
  assert.equal(months.length, 12);
  assert.equal(months[0], '2025-12');
  assert.equal(months[11], '2026-11');
});

test('today counts and the on-leave list use the given date only', async (t) => {
  const { db } = makeTestApp(t);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });
  createTestEmployee(db, { name: 'Gone Guy', status: 'archived' });

  mark(db, asha.id, '2026-11-12', 'present');
  mark(db, ravi.id, '2026-11-12', 'leave');
  mark(db, ravi.id, '2026-11-11', 'leave');

  assert.deepEqual(getTodayCounts(db, '2026-11-12'), {
    activeEmployees: 2,
    presentToday: 1,
    leaveToday: 1,
    halfToday: 0,
    holidayToday: 0,
    overtimeToday: 0,
    markedToday: 2,
    notMarkedToday: 0,
  });

  const onLeave = getOnLeaveToday(db, '2026-11-12');
  assert.equal(onLeave.length, 1);
  assert.equal(onLeave[0].name, 'Ravi Kumar');
  assert.equal(onLeave[0].empCode, ravi.emp_code);
  assert.equal(onLeave[0].designation, 'Clerk');

  assert.deepEqual(getOnLeaveToday(db, '2026-11-10'), []);
  assert.equal(getTodayCounts(db, '2026-11-10').presentToday, 0);
  assert.equal(getTodayCounts(db, '2026-11-10').leaveToday, 0);
});

test('monthly trend fills empty months and ignores other months', async (t) => {
  const { db } = makeTestApp(t);
  const employee = createTestEmployee(db);

  mark(db, employee.id, '2026-11-02', 'present');
  mark(db, employee.id, '2026-11-03', 'present');
  mark(db, employee.id, '2026-11-04', 'leave');
  mark(db, employee.id, '2026-10-05', 'present');
  mark(db, employee.id, '2025-01-05', 'present'); // outside the 12-month window

  const trend = getMonthlyTrend(db, 12, new Date(2026, 10, 12));
  assert.equal(trend.length, 12);
  assert.deepEqual(
    trend.map((row) => row.month).slice(-2),
    ['2026-10', '2026-11'],
  );

  const october = trend.find((row) => row.month === '2026-10');
  const november = trend.find((row) => row.month === '2026-11');
  assert.equal(october.presentDays, 1);
  assert.equal(october.leaveDays, 0);
  assert.equal(november.presentDays, 2);
  assert.equal(november.leaveDays, 1);
  assert.equal(november.label, 'Nov');
  assert.equal(trend.find((row) => row.month === '2025-12').presentDays, 0);
});

test('bar chart renders accessible inline SVG with no external references', () => {
  const svg = barChart({
    title: 'Present days by month',
    series: [
      { label: 'Oct', value: 10 },
      { label: 'Nov', value: 0 },
      { label: '<script>', value: 3 },
    ],
  });

  assert.match(svg, /^<svg /);
  assert.match(svg, /role="img"/);
  assert.match(svg, /aria-label="Present days by month"/);
  assert.match(svg, /<rect /);
  assert.match(svg, /Oct: 10 days/);
  assert.match(svg, /&lt;script&gt;/, 'labels are XML-escaped');
  assert.doesNotMatch(svg, /<script>/);
  assert.doesNotMatch(svg, /https?:\/\//);
  assert.doesNotMatch(svg, /\son\w+=/);
});

test('dashboard renders cards, the leave list and both charts', async (t) => {
  const { app, db } = makeTestApp(t);
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  const session = sessionFor(db, accounts.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });

  const today = new Date();
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  mark(db, asha.id, iso, 'present');
  mark(db, ravi.id, iso, 'leave');

  const page = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(session) } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Active employees/);
  assert.match(page.body, /Present today/);
  assert.match(page.body, /Ravi Kumar/);
  assert.match(page.body, /Present days by month/);
  assert.match(page.body, /Leave days by month/);
  assert.match(page.body, /<svg class="chart"/);
  assert.doesNotMatch(page.body, /₹|basic/i, 'the dashboard never shows pay');
});

test('empty dashboard shows friendly empty states, not errors', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const page = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(session) } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Nobody is marked on leave today/);
  assert.match(page.body, /No active employees yet/);
  assert.doesNotMatch(page.body, /<svg class="chart"/);
});
