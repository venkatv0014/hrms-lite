// Main entries (P / L / D / W) marked in the morning; sub-entries (H / OH / OF) added later without
// replacing them. Who added what is tracked separately.
import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import {
  composeOption,
  optionToRecord,
  parseOption,
  recordToOption,
} from '../src/modules/attendance/service.js';
import { buildPayrollMonth, buildPayrollReview } from '../src/modules/payroll/service.js';
import { buildReport } from '../src/modules/reports/service.js';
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

const row = (db, date, employeeId) =>
  db.prepare('SELECT * FROM attendance WHERE work_date = ? AND employee_id = ?').get(date, employeeId);

test('the option grammar: main entries, allowed sub-entries and the stored form', () => {
  assert.deepEqual(parseOption('present'), { main: 'present', sub: '' });
  assert.deepEqual(parseOption('ot_half'), { main: 'present', sub: 'ot_half' });
  assert.deepEqual(parseOption('half_day'), { main: 'present', sub: 'half_day' });
  assert.deepEqual(parseOption('holiday+ot_full'), { main: 'holiday', sub: 'ot_full' });
  assert.deepEqual(parseOption('weekly_off+ot_half'), { main: 'weekly_off', sub: 'ot_half' });
  for (const bad of ['leave+ot_half', 'holiday+half_day', 'weekly_off+half_day', 'present+x', 'x', 'a+b+c']) {
    assert.equal(parseOption(bad), null, bad);
  }

  assert.equal(composeOption('present', ''), 'present');
  assert.equal(composeOption('present', 'half_day'), 'half_day');
  assert.equal(composeOption('present', 'ot_full'), 'ot_full');
  assert.equal(composeOption('holiday', 'ot_half'), 'holiday+ot_half');
  assert.equal(composeOption('weekly_off', 'ot_full'), 'weekly_off+ot_full');
  assert.equal(composeOption('leave', 'ot_half'), null);
  assert.equal(composeOption('', 'ot_half'), null, 'a sub-entry needs a main entry');
  assert.equal(composeOption('', ''), '');

  // Stored form round-trips.
  for (const option of ['present', 'leave', 'half_day', 'ot_half', 'ot_full', 'holiday', 'holiday+ot_half', 'holiday+ot_full', 'weekly_off', 'weekly_off+ot_half', 'weekly_off+ot_full']) {
    const record = optionToRecord(option);
    assert.equal(recordToOption(record.status, record.otHalfUnits), option, option);
  }
  assert.deepEqual(optionToRecord('weekly_off+ot_full'), { status: 'weekly_off', otHalfUnits: 2 });
  assert.deepEqual(optionToRecord('half_day'), { status: 'half_day', otHalfUnits: 0 });
});

test('a sub-entry is added on top of the main entry; who marked each is tracked separately', async (t) => {
  const { app, db } = makeTestApp(t);
  const manager = await createTestUser(db, { username: 'manager', role: 'manager', fullName: 'Meera Manager' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts', fullName: 'Arun Accounts' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const morning = as(app, db, manager);
  const later = as(app, db, accounts);

  // 9-10am: the manager marks the main entry P.
  await morning.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: '' });
  let record = row(db, '2026-11-04', asha.id);
  assert.equal(record.status, 'present');
  assert.equal(record.marked_by, manager.id);
  assert.equal(record.sub_marked_by, null);

  // Later: accounts adds OH. The main entry P stays as it was, marked by the manager.
  await later.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: 'ot_half' });
  record = row(db, '2026-11-04', asha.id);
  assert.equal(record.status, 'present');
  assert.equal(record.ot_half_units, 1);
  assert.equal(record.marked_by, manager.id, 'the morning author of the main entry is kept');
  assert.equal(record.sub_marked_by, accounts.id, 'the sub-entry author is recorded separately');
  assert.ok(record.sub_updated_at);

  // Changing OH to H replaces only the sub-entry.
  await later.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: 'half_day' });
  record = row(db, '2026-11-04', asha.id);
  assert.equal(record.status, 'half_day');
  assert.equal(record.marked_by, manager.id);

  // Removing the sub-entry leaves P.
  await later.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: '' });
  record = row(db, '2026-11-04', asha.id);
  assert.equal(record.status, 'present');
  assert.equal(record.ot_half_units, 0);
  assert.equal(record.marked_by, manager.id);
  assert.equal(record.sub_marked_by, null);

  // Changing the MAIN entry (P to L) is a new main entry by the person who changed it.
  await later.post('/attendance', { date: '2026-11-04', [`status_${asha.id}`]: 'leave' });
  record = row(db, '2026-11-04', asha.id);
  assert.equal(record.status, 'leave');
  assert.equal(record.marked_by, accounts.id);

  const trail = db.prepare("SELECT detail FROM audit_log WHERE action = 'attendance.save' ORDER BY id").all().map((r) => r.detail);
  assert.match(trail[1], /P→P\+OH/);
  assert.match(trail[2], /P\+OH→P\+H/);
  assert.match(trail[3], /P\+H→P/);
  assert.match(trail[4], /P→L/);

  const calendar = await later.get(`/attendance/employee/${asha.id}?month=2026-11`);
  assert.match(calendar.body, /name="day_2026-11-04"/);
  assert.match(calendar.body, /name="sub_2026-11-04"/);
});

test('sub-entries from the calendar and grid keep the main entry and obey the allowed pairs', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const me = as(app, db, owner);

  // Calendar: main (day_) + sub (sub_) fields.
  const calendar = await me.post(`/attendance/employee/${asha.id}`, {
    month: '2026-11',
    'day_2026-11-03': 'present', 'sub_2026-11-03': 'ot_full',
    'day_2026-11-04': 'present', 'sub_2026-11-04': 'half_day',
    'day_2026-11-05': 'holiday', 'sub_2026-11-05': 'ot_half',
    'day_2026-11-06': 'leave', 'sub_2026-11-06': '',
    'day_2026-11-08': 'weekly_off', 'sub_2026-11-08': 'ot_full', // a Sunday worked
  });
  assert.equal(calendar.statusCode, 302);
  assert.deepEqual(
    ['03', '04', '05', '06', '08'].map((d) => {
      const r = row(db, `2026-11-${d}`, asha.id);
      return [r.status, r.ot_half_units];
    }),
    [['present', 2], ['half_day', 0], ['holiday', 1], ['leave', 0], ['weekly_off', 2]],
  );

  for (const bad of [
    { 'day_2026-11-09': 'leave', 'sub_2026-11-09': 'ot_half' },
    { 'day_2026-11-09': 'holiday', 'sub_2026-11-09': 'half_day' },
    { 'day_2026-11-09': '', 'sub_2026-11-09': 'ot_half' },
    { 'day_2026-11-15': 'weekly_off', 'sub_2026-11-15': 'half_day' },
  ]) {
    const response = await me.post(`/attendance/employee/${asha.id}`, { month: '2026-11', ...bad });
    assert.equal(response.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attendance WHERE work_date IN ('2026-11-09','2026-11-15')").get().n, 0);

  // Grid: composite options are accepted (D + OF on a normal day, W on a Sunday).
  const grid = await me.post('/attendance/month', {
    month: '2026-11',
    [`cell_${asha.id}_2026-11-10`]: 'holiday+ot_full',
    [`cell_${asha.id}_2026-11-15`]: 'weekly_off',
  });
  assert.equal(grid.statusCode, 302);
  assert.equal(row(db, '2026-11-10', asha.id).ot_half_units, 2);
  assert.equal(row(db, '2026-11-15', asha.id).status, 'weekly_off');

  const page = await me.get('/attendance?month=2026-11');
  assert.match(page.body, /data-main="holiday" data-sub="ot_full"/);
  assert.match(page.body, /<b class="sub">\+OF<\/b>/);
  assert.match(page.body, /data-mains=/);
  assert.match(page.body, /data-subs=/);
});

test('W is a main entry; on a weekly off only W, W + OH and W + OF are allowed', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao' });
  const me = as(app, db, owner);
  const sunday = '2026-11-08';
  const send = (payload) => me.post('/attendance', { date: sunday, ...payload });

  assert.equal((await send({ [`status_${asha.id}`]: 'weekly_off' })).statusCode, 302);
  assert.equal((await send({ [`status_${asha.id}`]: 'weekly_off', [`plus_${asha.id}`]: 'ot_half' })).statusCode, 302);
  assert.equal(row(db, sunday, asha.id).status, 'weekly_off');
  assert.equal(row(db, sunday, asha.id).ot_half_units, 1);

  for (const payload of [
    { [`status_${asha.id}`]: 'present' },
    { [`status_${asha.id}`]: 'leave' },
    { [`status_${asha.id}`]: 'holiday' },
    { [`status_${asha.id}`]: 'present', [`plus_${asha.id}`]: 'half_day' },
  ]) {
    const response = await send(payload);
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.match(response.body, /Mark W/);
  }

  // The day sheet offers W and locks the other main entries on a weekly off.
  const sheet = (await me.get(`/attendance/day?date=${sunday}`)).body;
  assert.match(sheet, new RegExp(`name="status_${asha.id}" value="weekly_off" checked`));
  assert.match(sheet, new RegExp(`name="status_${asha.id}" value="present"[^>]*disabled`));
  assert.match(sheet, new RegExp(`name="plus_${asha.id}" value="half_day"[^>]*disabled`));
  assert.match(sheet, /Sub-entry \(added later\)/);
});

test('payroll pays work on D and W as overtime and nothing for a plain W or D', async (t) => {
  const { db } = makeTestApp(t);
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  for (const date of monthDates('2026-11')) {
    if (dayOfWeek(date) === 0) continue;
    db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, ?, 'present')").run(asha.id, date);
  }
  const put = (date, status, ot = 0) =>
    db.prepare('INSERT OR REPLACE INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, ?, ?, ?)').run(asha.id, date, status, ot);
  put('2026-11-03', 'holiday', 0); // D: paid, no change
  put('2026-11-04', 'holiday', 2); // D + OF: +1 day = 100,000
  put('2026-11-08', 'weekly_off', 1); // W + OH on a Sunday: +0.5 day = 50,000
  put('2026-11-15', 'weekly_off', 0); // W: nothing
  put('2026-11-05', 'present', 0);
  db.prepare("UPDATE attendance SET status = 'half_day' WHERE work_date = '2026-11-05'").run(); // P + H: -50,000

  const result = buildPayrollMonth(db, '2026-11').rows[0];
  assert.equal(result.input.unmarkedDays, 0);
  assert.equal(result.result.otPayPaise, 150_000);
  assert.equal(result.result.leaveDeductionPaise, 50_000);
  assert.equal(result.result.netPaise, 3_000_000 + 150_000 - 50_000);
});

test('the review flags weekly-off (W) days outside the standard weekly off; reports label every combination', async (t) => {
  const { db } = makeTestApp(t);
  const asha = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-04', 'weekly_off')").run(asha.id); // a Wednesday
  db.prepare("INSERT INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, '2026-11-02', 'holiday', 2)").run(asha.id);

  const flags = buildPayrollReview(db, '2026-11').rows[0].flags.map((f) => f.code);
  assert.ok(flags.includes('EXTRA_WEEKLY_OFF'));

  const daily = buildReport(db, 'daily', '2026-11-02').report;
  assert.equal(daily.rows[0][3], 'Paid holiday + overtime full day');
  assert.match(daily.summary, /1 paid holiday/);
  const sunday = buildReport(db, 'daily', '2026-11-08').report;
  assert.match(sunday.summary, /1 weekly off/);
});
