import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATTENDANCE_OPTIONS,
  AttendanceError,
  getMonthlyMatrix,
  optionToRecord,
  recordToOption,
  saveAttendance,
} from '../src/modules/attendance/service.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

function rows(db, date) {
  return db
    .prepare('SELECT * FROM attendance WHERE work_date = ? ORDER BY employee_id')
    .all(date);
}

function rowFor(db, date, employeeId) {
  return db
    .prepare('SELECT * FROM attendance WHERE work_date = ? AND employee_id = ?')
    .get(date, employeeId);
}

function auditRows(db) {
  return db.prepare('SELECT * FROM audit_log ORDER BY id').all();
}

function save(app, session, payload) {
  return post(app, {
    url: '/attendance',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload,
  });
}

test('the five UI options map to (status, ot_half_units) exactly as DATABASE.md', () => {
  assert.deepEqual(
    ATTENDANCE_OPTIONS.map((option) => [option.value, option.status, option.otHalfUnits]),
    [
      ['present', 'present', 0],
      ['leave', 'leave', 0],
      ['half_day', 'half_day', 0],
      ['ot_half', 'present', 1],
      ['ot_full', 'present', 2],
      ['holiday', 'holiday', 0],
      ['holiday+ot_half', 'holiday', 1],
      ['holiday+ot_full', 'holiday', 2],
      ['weekly_off', 'weekly_off', 0],
      ['weekly_off+ot_half', 'weekly_off', 1],
      ['weekly_off+ot_full', 'weekly_off', 2],
    ],
  );

  assert.deepEqual(optionToRecord('present'), { status: 'present', otHalfUnits: 0 });
  assert.deepEqual(optionToRecord('leave'), { status: 'leave', otHalfUnits: 0 });
  assert.deepEqual(optionToRecord('half_day'), { status: 'half_day', otHalfUnits: 0 });
  assert.deepEqual(optionToRecord('ot_half'), { status: 'present', otHalfUnits: 1 });
  assert.deepEqual(optionToRecord('ot_full'), { status: 'present', otHalfUnits: 2 });
  assert.equal(optionToRecord('absent'), null, 'unknown values are rejected');
  assert.equal(optionToRecord('PRESENT'), null, 'values are case-sensitive');

  // Round-trip for the form, so a saved day renders the same option the user picked.
  for (const option of ATTENDANCE_OPTIONS) {
    const record = optionToRecord(option.value);
    assert.equal(recordToOption(record.status, record.otHalfUnits), option.value);
  }
  assert.equal(recordToOption('leave', 1), 'leave');
});

test('saving each option writes one attendance row per employee and date', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { name: 'Asha Rao' });

  for (const option of ATTENDANCE_OPTIONS) {
    const date = '2026-11-02';
    db.prepare('DELETE FROM attendance').run();

    const response = await save(app, session, {
      date,
      [`status_${employee.id}`]: option.value,
    });
    assert.equal(response.statusCode, 302, option.label);
    assert.equal(response.headers.location, `/attendance/day?date=${date}&notice=saved`);

    const stored = rows(db, date);
    assert.equal(stored.length, 1, `${option.label} writes exactly one row`);
    assert.equal(stored[0].status, option.status, `${option.label} status`);
    assert.equal(stored[0].ot_half_units, option.otHalfUnits, `${option.label} OT units`);
    assert.equal(stored[0].marked_by, owner.id);
  }
});

test('saving the same date twice overwrites instead of duplicating', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db);

  await save(app, session, { date: '2026-11-03', [`status_${employee.id}`]: 'present' });
  await save(app, session, { date: '2026-11-03', [`status_${employee.id}`]: 'ot_full' });

  const stored = rows(db, '2026-11-03');
  assert.equal(stored.length, 1, 'no duplicate row');
  assert.equal(stored[0].status, 'present');
  assert.equal(stored[0].ot_half_units, 2);
});

test('a blank option removes the row for that employee and date only', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });

  await save(app, session, {
    date: '2026-11-04',
    [`status_${asha.id}`]: 'present',
    [`status_${ravi.id}`]: 'leave',
  });

  await save(app, session, {
    date: '2026-11-04',
    [`status_${asha.id}`]: '',
    [`status_${ravi.id}`]: 'half_day',
  });

  const stored = rows(db, '2026-11-04');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].employee_id, ravi.id);
  assert.equal(stored[0].status, 'half_day');
});

test('the day sheet lists active employees only and shows saved options', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  createTestEmployee(db, { name: 'Gone Guy', status: 'archived' });

  await save(app, session, { date: '2026-11-05', [`status_${asha.id}`]: 'ot_half' });

  const page = await app.inject({
    method: 'GET',
    url: '/attendance/day?date=2026-11-05',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Asha Rao/);
  assert.doesNotMatch(page.body, /Gone Guy/, 'archived employees are not listed');
  assert.match(page.body, new RegExp(`name="status_${asha.id}"`));
  assert.match(
    page.body,
    new RegExp(`name="status_${asha.id}" value="present" checked`),
    'overtime is shown as the main entry Present...',
  );
  assert.match(
    page.body,
    new RegExp(`name="plus_${asha.id}" value="ot_half" checked`),
    '...plus the OH add-on',
  );
});

test('mark all present preselects rows that have no saved record', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });
  await save(app, session, { date: '2026-11-06', [`status_${asha.id}`]: 'leave' });

  const page = await app.inject({
    method: 'GET',
    url: '/attendance/day?date=2026-11-06&all=present',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(
    page.body,
    new RegExp(`name="status_${ravi.id}" value="present" checked`),
    'unmarked employee is preselected as Present',
  );
  assert.match(
    page.body,
    new RegExp(`name="status_${asha.id}" value="leave" checked`),
    'an existing record is never overwritten by the shortcut',
  );
});

test('monthly matrix marks Sundays as W and keeps recorded codes over the weekly off', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });

  // 1 and 8 November 2026 are Sundays.
  await save(app, session, { date: '2026-11-08', [`status_${asha.id}`]: 'ot_half' });
  await save(app, session, { date: '2026-11-02', [`status_${asha.id}`]: 'present' });
  await save(app, session, { date: '2026-11-03', [`status_${asha.id}`]: 'leave' });
  await save(app, session, { date: '2026-11-04', [`status_${asha.id}`]: 'half_day' });
  await save(app, session, { date: '2026-11-05', [`status_${asha.id}`]: 'ot_half' });
  await save(app, session, { date: '2026-11-06', [`status_${asha.id}`]: 'ot_full' });

  const matrix = getMonthlyMatrix(db, '2026-11');
  assert.equal(matrix.columns.length, 30);
  assert.equal(matrix.columns[0].date, '2026-11-01');
  assert.equal(matrix.columns[0].weeklyOff, true, 'Nov 1 is a Sunday');
  assert.equal(matrix.columns[1].weeklyOff, false, 'Nov 2 is a Monday');

  const row = matrix.rows[0];
  assert.deepEqual(
    row.cells.slice(0, 8).map((cell) => cell.code),
    ['W', 'P', 'L', 'P+H', 'P+OH', 'P+OF', '—', 'P+OH'],
    'W appears only where no record exists',
  );
  assert.deepEqual(row.totals, {
    presentDays: 4,
    leaveDays: 1,
    halfDays: 1,
    holidayDays: 0,
    otHalfUnits: 4,
    otDaysText: '2',
  });

  const page = await app.inject({
    method: 'GET',
    url: '/attendance?month=2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Asha Rao/);
  assert.match(page.body, /November 2026/);
});

test('archived employees disappear from the monthly matrix but keep their history', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar' });

  await save(app, session, {
    date: '2026-11-09',
    [`status_${asha.id}`]: 'present',
    [`status_${ravi.id}`]: 'present',
  });
  db.prepare("UPDATE employees SET status = 'archived' WHERE id = ?").run(ravi.id);

  const matrix = getMonthlyMatrix(db, '2026-11');
  assert.equal(matrix.rows.length, 1);
  assert.equal(matrix.rows[0].id, asha.id);
  assert.equal(rows(db, '2026-11-09').length, 2, 'history is untouched');

  const page = await app.inject({
    method: 'GET',
    url: '/attendance?month=2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.doesNotMatch(page.body, /Ravi Kumar/);
});

test('forged employee ids are rejected and nothing is written', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const active = createTestEmployee(db, { name: 'Asha Rao' });
  const archived = createTestEmployee(db, { name: 'Gone Guy', status: 'archived' });

  const unknown = await save(app, session, {
    date: '2026-11-10',
    [`status_${active.id}`]: 'present',
    'status_999999': 'present',
  });
  assert.equal(unknown.statusCode, 400);
  assert.equal(rows(db, '2026-11-10').length, 0, 'the whole save is atomic');

  const archivedResponse = await save(app, session, {
    date: '2026-11-10',
    [`status_${active.id}`]: 'present',
    [`status_${archived.id}`]: 'present',
  });
  assert.equal(archivedResponse.statusCode, 400);
  assert.match(archivedResponse.body, /archived or unknown/);
  assert.equal(rows(db, '2026-11-10').length, 0);

  const invalidOption = await save(app, session, {
    date: '2026-11-10',
    [`status_${active.id}`]: 'absent',
  });
  assert.equal(invalidOption.statusCode, 400);
  assert.equal(rows(db, '2026-11-10').length, 0);
});

test('service rejects a non-integer employee id', async (t) => {
  const { db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  assert.throws(
    () =>
      saveAttendance(db, owner, {
        date: '2026-11-11',
        entries: new Map([['not-a-number', 'present']]),
      }),
    AttendanceError,
  );
});

test('a finalized month blocks attendance writes', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db);

  await save(app, session, { date: '2026-11-12', [`status_${employee.id}`]: 'present' });
  db.prepare("INSERT INTO payroll_runs (month, status) VALUES ('2026-11', 'finalized')").run();

  const response = await save(app, session, {
    date: '2026-11-12',
    [`status_${employee.id}`]: 'leave',
  });
  assert.equal(response.statusCode, 409);
  assert.match(response.body, /finalized/);
  assert.equal(rowFor(db, '2026-11-12', employee.id).status, 'present', 'nothing changed');

  const page = await app.inject({
    method: 'GET',
    url: '/attendance/day?date=2026-11-12',
    headers: { cookie: cookieFor(session) },
  });
  assert.match(page.body, /read-only/);
  assert.match(page.body, /<input[^>]*type="radio"[^>]*disabled/, 'the form is disabled in the browser too');

  db.prepare("UPDATE payroll_runs SET status = 'draft' WHERE month = '2026-11'").run();
  const unlocked = await save(app, session, {
    date: '2026-11-12',
    [`status_${employee.id}`]: 'leave',
  });
  assert.equal(unlocked.statusCode, 302, 'unlocking restores edits');
});

test('each save writes one audit entry with counts and no secrets', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const asha = createTestEmployee(db);
  const ravi = createTestEmployee(db);
  const meera = createTestEmployee(db);

  const response = await save(app, session, {
    date: '2026-11-13',
    [`status_${asha.id}`]: 'present',
    [`status_${ravi.id}`]: 'ot_full',
    [`status_${meera.id}`]: 'leave',
  });
  assert.equal(response.statusCode, 302);

  const entries = auditRows(db).filter((row) => row.action === 'attendance.save');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].entity, 'attendance');
  assert.equal(entries[0].entity_id, '2026-11-13');
  assert.equal(entries[0].user_id, owner.id);
  assert.match(entries[0].detail, /2 present/);
  assert.match(entries[0].detail, /2 OT half-units/);
  assert.match(entries[0].detail, /1 leave/);
});

test('invalid date and month query values are rejected with 400', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const badDate = await app.inject({
    method: 'GET',
    url: '/attendance/day?date=2026-02-30',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(badDate.statusCode, 400);

  const badMonth = await app.inject({
    method: 'GET',
    url: '/attendance?month=2026-13',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(badMonth.statusCode, 400);

  const badSave = await save(app, session, { date: '2026-02-30', 'status_1': 'present' });
  assert.equal(badSave.statusCode, 400);
});

test('a manager can mark attendance (ROLES.md §3)', async (t) => {
  const { app, db } = makeTestApp(t);
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  const session = sessionFor(db, manager.id);
  const employee = createTestEmployee(db);

  const response = await save(app, session, {
    date: '2026-11-16',
    [`status_${employee.id}`]: 'present',
  });
  assert.equal(response.statusCode, 302);
  assert.equal(rows(db, '2026-11-16').length, 1);
});
