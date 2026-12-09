// Attendance revamp: employee month calendar, overview, manager-only access.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AttendanceError,
  getEmployeeCalendar,
  getMonthOverview,
  saveEmployeeMonth,
} from '../src/modules/attendance/service.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  login,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

function rows(db, date) {
  return db.prepare('SELECT * FROM attendance WHERE work_date = ? ORDER BY employee_id').all(date);
}

function saveMonth(app, session, employeeId, payload) {
  return post(app, {
    url: `/attendance/employee/${employeeId}`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload,
  });
}

test('the employee calendar saves a whole month in one transaction', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });

  const response = await saveMonth(app, session, asha.id, {
    month: '2026-11',
    'day_2026-11-02': 'present',
    'day_2026-11-03': 'leave',
    'day_2026-11-04': 'half_day',
    'day_2026-11-05': 'ot_full',
    'day_2026-11-06': '',
  });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, `/attendance/employee/${asha.id}?month=2026-11&notice=saved`);
  assert.equal(rows(db, '2026-11-03')[0].status, 'leave');
  assert.equal(rows(db, '2026-11-05')[0].ot_half_units, 2);
  assert.equal(rows(db, '2026-11-06').length, 0, 'a blank day clears the record');

  // Changing and clearing days later overwrites without duplicates.
  await saveMonth(app, session, asha.id, { month: '2026-11', 'day_2026-11-03': '', 'day_2026-11-02': 'leave' });
  assert.equal(rows(db, '2026-11-03').length, 0);
  assert.equal(rows(db, '2026-11-02').length, 1);
  assert.equal(rows(db, '2026-11-02')[0].status, 'leave');

  const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'attendance.save' ORDER BY id").all();
  assert.equal(audit.length, 2);
  assert.equal(audit[0].entity_id, `2026-11:${asha.emp_code}`);
  assert.match(audit[0].detail, /1 half day/);
});

test('save and next goes to the following employee', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao', empCode: 'EMP000201' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar', empCode: 'EMP000202' });

  const response = await saveMonth(app, session, asha.id, {
    month: '2026-11',
    after: 'next',
    'day_2026-11-02': 'present',
  });
  assert.equal(response.headers.location, `/attendance/employee/${ravi.id}?month=2026-11&notice=saved`);
});

test('the employee calendar rejects bad dates, options, archived and unknown employees', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const gone = createTestEmployee(db, { name: 'Gone Guy', status: 'archived' });

  const outside = await saveMonth(app, session, asha.id, {
    month: '2026-11',
    'day_2026-11-02': 'present',
    'day_2026-12-01': 'present',
  });
  assert.equal(outside.statusCode, 400);
  assert.equal(rows(db, '2026-11-02').length, 0, 'the save is atomic');

  const badOption = await saveMonth(app, session, asha.id, { month: '2026-11', 'day_2026-11-02': 'absent' });
  assert.equal(badOption.statusCode, 400);

  const archived = await saveMonth(app, session, gone.id, { month: '2026-11', 'day_2026-11-02': 'present' });
  assert.equal(archived.statusCode, 404, 'archived employees have no calendar and nothing is written');
  assert.equal(rows(db, '2026-11-02').length, 0);

  const unknown = await saveMonth(app, session, 999999, { month: '2026-11', 'day_2026-11-02': 'present' });
  assert.equal(unknown.statusCode, 404);

  const badMonth = await saveMonth(app, session, asha.id, { month: '2026-13', 'day_2026-11-02': 'present' });
  assert.equal(badMonth.statusCode, 404);

  assert.throws(
    () => saveEmployeeMonth(db, owner, { employeeId: asha.id, month: '2026-11', entries: new Map() }),
    AttendanceError,
  );
});

test('a finalized month blocks the employee calendar and renders it read-only', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  db.prepare("INSERT INTO payroll_runs (month, status) VALUES ('2026-11', 'finalized')").run();

  const blocked = await saveMonth(app, session, asha.id, { month: '2026-11', 'day_2026-11-02': 'present' });
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.body, /finalized/);
  assert.equal(rows(db, '2026-11-02').length, 0);

  const page = await app.inject({
    method: 'GET',
    url: `/attendance/employee/${asha.id}?month=2026-11`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /read-only/);
  assert.doesNotMatch(page.body, /<select/);
  assert.doesNotMatch(page.body, /Save month/);
});

test('the calendar editor page renders a select per day with the saved option chosen', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-03', 'leave')").run(asha.id);

  const page = await app.inject({
    method: 'GET',
    url: `/attendance/employee/${asha.id}?month=2026-11`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="day_2026-11-03"/);
  assert.match(page.body, /<option value="leave" selected>/);
  assert.match(page.body, /data-calendar-editor/);
  assert.match(page.body, /Save month/);

  const missing = await app.inject({
    method: 'GET',
    url: '/attendance/employee/999999?month=2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(missing.statusCode, 404);

  const badMonth = await app.inject({
    method: 'GET',
    url: `/attendance/employee/${asha.id}?month=2026-13`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(badMonth.statusCode, 404);
});

test('the calendar lays out Monday-first weeks with the weekly off and totals', async (t) => {
  const { db } = makeTestApp(t);
  const asha = createTestEmployee(db, { name: 'Asha Rao', joinedOn: '2026-11-03' });
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-04', 'present')").run(asha.id);
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-05', 'leave')").run(asha.id);

  const calendar = getEmployeeCalendar(db, '2026-11', asha.id, { today: '2026-11-04' });
  // 1 November 2026 is a Sunday: a Monday-first week starts with six blanks.
  assert.equal(calendar.weeks[0].filter((cell) => cell === null).length, 6);
  assert.equal(calendar.weeks[0][6].date, '2026-11-01');
  assert.equal(calendar.weeks[0][6].weeklyOff, true);
  assert.ok(calendar.weeks.every((week) => week.length === 7));
  assert.equal(calendar.days.length, 30);
  assert.equal(calendar.days[0].beforeJoin, true);
  assert.equal(calendar.days[3].isToday, true);
  assert.equal(calendar.totals.present, 1);
  assert.equal(calendar.totals.leave, 1);
  // Days before the 3rd are not counted at all.
  assert.equal(calendar.totals.unmarked, calendar.totals.working - 2);
  assert.equal(getEmployeeCalendar(db, '2026-11', 999999), null);
});

test('the month overview counts unmarked working days and filters by name', async (t) => {
  const { db } = makeTestApp(t);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  createTestEmployee(db, { name: 'Ravi Kumar' });
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-02', 'leave')").run(asha.id);

  const all = getMonthOverview(db, '2026-11');
  // 25 working days (Mon–Sat) × 2 employees, minus the one marked day.
  assert.equal(all.summary.unmarkedWorkingDays, 49);
  assert.equal(all.summary.leaveDays, 1);
  assert.equal(all.summary.dayTotals.length, 30);

  const filtered = getMonthOverview(db, '2026-11', { search: 'ravi' });
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.rows[0].name, 'Ravi Kumar');
});

test('the old /attendance/month link redirects to the month calendar', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const cookie = cookieFor(sessionFor(db, owner.id));

  const redirect = await app.inject({ method: 'GET', url: '/attendance/month?month=2026-10', headers: { cookie } });
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, '/attendance?month=2026-10');
});

test('a manager lands on attendance, can mark it, and cannot open anything else', async (t) => {
  const { app, db } = makeTestApp(t);
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });

  const signedIn = await login(app, db, 'manager');
  assert.equal(signedIn.response.statusCode, 302);
  assert.equal(signedIn.response.headers.location, '/attendance');

  const session = sessionFor(db, manager.id);
  const cookie = cookieFor(session);
  const page = await app.inject({ method: 'GET', url: '/attendance', headers: { cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /href="\/attendance"/);
  assert.doesNotMatch(page.body, /href="\/employees"/);
  assert.doesNotMatch(page.body, /href="\/payroll"/);
  assert.doesNotMatch(page.body, /href="\/settings"/);
  assert.doesNotMatch(page.body, /₹/);

  const saved = await saveMonth(app, session, asha.id, { month: '2026-11', 'day_2026-11-02': 'present' });
  assert.equal(saved.statusCode, 302);

  for (const url of ['/', '/employees', '/payroll', '/payroll/2026-11', `/payroll/2026-11/employee/${asha.id}`]) {
    const denied = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(denied.statusCode, 403, url);
  }
});

test('the full-page payroll editor saves with stay, next and list redirects', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const first = createTestEmployee(db, { basicSalaryPaise: 3_000_000, name: 'Asha Rao', empCode: 'EMP000101' });
  const second = createTestEmployee(db, { basicSalaryPaise: 3_000_000, name: 'Ravi Kumar', empCode: 'EMP000102' });
  const adjust = (payload) =>
    post(app, {
      url: `/payroll/2026-11/items/${first.id}`,
      cookie: cookieWithCsrf(session),
      csrf: session.csrfToken,
      payload,
    });

  const page = await app.inject({
    method: 'GET',
    url: `/payroll/2026-11/employee/${first.id}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Pay breakdown/);
  assert.match(page.body, /Ravi Kumar ›/, 'next employee link');
  assert.match(page.body, /name="bonus"/);

  const stay = await adjust({ bonus: '1000', after: 'stay' });
  assert.equal(stay.headers.location, `/payroll/2026-11/employee/${first.id}?notice=adjusted`);
  const next = await adjust({ bonus: '1500', after: 'next' });
  assert.equal(next.headers.location, `/payroll/2026-11/employee/${second.id}?notice=adjusted`);
  const list = await adjust({ bonus: '2000', after: 'list' });
  assert.equal(list.headers.location, '/payroll/2026-11?notice=adjusted');

  const bad = await adjust({ bonus: '-1', after: 'stay' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /Pay breakdown/, 'the editor is re-rendered with the error');
  assert.match(bad.body, /value="-1"/, 'the typed value is kept');

  const missing = await app.inject({
    method: 'GET',
    url: '/payroll/2026-11/employee/99999',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(missing.statusCode, 404);

  db.prepare("UPDATE payroll_runs SET status = 'finalized' WHERE month = '2026-11'").run();
  const locked = await app.inject({
    method: 'GET',
    url: `/payroll/2026-11/employee/${first.id}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.match(locked.body, /read-only/);
  assert.match(locked.body, /name="bonus"[^>]*disabled/);
});
