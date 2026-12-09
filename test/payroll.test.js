import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import {
  buildPayrollMonth,
  getRun,
} from '../src/modules/payroll/service.js';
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

function fillMonth(db, employeeId, month) {
  for (const date of monthDates(month)) {
    if (dayOfWeek(date) === 0) continue;
    db.prepare(
      `INSERT INTO attendance (employee_id, work_date, status, ot_half_units)
       VALUES (?, ?, 'present', 0)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET status = 'present', ot_half_units = 0`,
    ).run(employeeId, date);
  }
}

function auditActions(db) {
  return db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((row) => row.action);
}

function submit(app, session, url, payload = {}) {
  return post(app, {
    url,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload,
  });
}

test('the payroll list renders calculated amounts from attendance', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000, name: 'Asha Rao' });
  fillMonth(db, employee.id, '2026-11');

  const page = await app.inject({
    method: 'GET',
    url: '/payroll/2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Asha Rao/);
  assert.match(page.body, /₹30,000\.00/);
  assert.match(page.body, /Draft/);

  // Viewing a month writes nothing; the run appears only when something is adjusted or finalized.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payroll_runs').get().n, 0);
});

test('adjustments are saved, recalculated and audited', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000 });
  fillMonth(db, employee.id, '2026-11');

  const response = await submit(
    app,
    session,
    `/payroll/2026-11/items/${employee.id}`,
    { bonus: '2000', incentive: '500.50', other_deduction: '300', note: 'Festival bonus' },
  );
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/payroll/2026-11?notice=adjusted');

  const item = db.prepare('SELECT * FROM payroll_items').get();
  assert.equal(item.bonus_paise, 200_000);
  assert.equal(item.incentive_paise, 50_050);
  assert.equal(item.other_deduction_paise, 30_000);
  assert.equal(item.adjustment_note, 'Festival bonus');

  const payroll = buildPayrollMonth(db, '2026-11');
  assert.equal(payroll.rows[0].result.netPaise, 3_000_000 + 200_000 + 50_050 - 30_000);
  assert.ok(auditActions(db).includes('payroll.adjust'));

  const page = await app.inject({
    method: 'GET',
    url: '/payroll/2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.match(page.body, /₹32,200\.50/);
});

test('an invalid adjustment is rejected and changes nothing', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db);
  fillMonth(db, employee.id, '2026-11');

  const response = await submit(
    app,
    session,
    `/payroll/2026-11/items/${employee.id}`,
    { bonus: '-50' },
  );
  assert.equal(response.statusCode, 400);
  assert.match(response.body, /Enter an amount/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM payroll_items').get().count, 0);
});

test('adjustments for an employee outside the month are rejected', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const future = createTestEmployee(db, { joinedOn: '2026-12-01' });

  const response = await submit(
    app,
    session,
    `/payroll/2026-11/items/${future.id}`,
    { bonus: '100' },
  );
  assert.equal(response.statusCode, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM payroll_items').get().count, 0);
});

test('finalize is blocked while working days are unmarked', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db);
  // Only one day marked; the month has 25 working days.
  db.prepare(
    "INSERT INTO attendance (employee_id, work_date, status) VALUES (?, '2026-11-02', 'present')",
  ).run(employee.id);

  const response = await submit(app, session, '/payroll/2026-11/finalize');
  assert.equal(response.statusCode, 409);
  assert.match(response.body, /working day\(s\) still have no attendance/);
  assert.equal(getRun(db, '2026-11').status, 'draft');
});

test('finalize freezes values, locks edits and is audited', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000 });
  fillMonth(db, employee.id, '2026-11');

  // Not verified yet: the month cannot be approved.
  const early = await submit(app, session, '/payroll/2026-11/finalize');
  assert.equal(early.statusCode, 409);
  assert.match(early.body, /not verified/);
  await verifyAllPayroll(db, owner, '2026-11');

  const response = await submit(app, session, '/payroll/2026-11/finalize', { pay_date: '2026-12-15' });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/payroll/2026-11?notice=finalized');
  assert.equal(getRun(db, '2026-11').pay_date, '2026-12-15');

  const run = getRun(db, '2026-11');
  assert.equal(run.status, 'finalized');
  assert.equal(run.finalized_by, owner.id);
  assert.ok(auditActions(db).includes('payroll.finalize'));

  const item = db.prepare('SELECT * FROM payroll_items WHERE employee_id = ?').get(employee.id);
  const frozen = JSON.parse(item.frozen_json);
  assert.equal(frozen.netPaise, 3_000_000);

  // Later attendance changes never alter the frozen amount.
  db.prepare("UPDATE attendance SET status = 'leave' WHERE employee_id = ? AND work_date = '2026-11-02'").run(
    employee.id,
  );
  const payroll = buildPayrollMonth(db, '2026-11');
  assert.equal(payroll.rows[0].result.netPaise, 3_000_000);

  const adjust = await submit(app, session, `/payroll/2026-11/items/${employee.id}`, { bonus: '100' });
  assert.equal(adjust.statusCode, 409);
  assert.match(adjust.body, /finalized/);
});

test('unlock needs a reason, clears frozen values and reopens attendance', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db);
  fillMonth(db, employee.id, '2026-11');
  await verifyAllPayroll(db, owner, '2026-11');
  await submit(app, session, '/payroll/2026-11/finalize');

  const missingReason = await submit(app, session, '/payroll/2026-11/unlock', { reason: '' });
  assert.equal(missingReason.statusCode, 400);
  assert.equal(getRun(db, '2026-11').status, 'finalized');

  const unlocked = await submit(app, session, '/payroll/2026-11/unlock', {
    reason: 'Correction: wrong OT entry',
  });
  assert.equal(unlocked.statusCode, 302);
  assert.equal(getRun(db, '2026-11').status, 'draft');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM payroll_items WHERE frozen_json IS NOT NULL').get().count,
    0,
  );

  const unlockAudit = db.prepare("SELECT * FROM audit_log WHERE action = 'payroll.unlock'").get();
  assert.match(unlockAudit.detail, /Correction: wrong OT entry/);

  // Attendance and adjustments are editable again.
  const attendance = await submit(app, session, '/attendance', {
    date: '2026-11-03',
    [`status_${employee.id}`]: 'leave',
  });
  assert.equal(attendance.statusCode, 302);
  const adjust = await submit(app, session, `/payroll/2026-11/items/${employee.id}`, { bonus: '100' });
  assert.equal(adjust.statusCode, 302);
});

test('/payroll?month= redirects to the month page and invalid months are 404', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const redirect = await app.inject({
    method: 'GET',
    url: '/payroll?month=2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, '/payroll/2026-11');

  const bad = await app.inject({
    method: 'GET',
    url: '/payroll/2026-13',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(bad.statusCode, 404);

  // The Payroll tab opens the current month directly.
  const index = await app.inject({ method: 'GET', url: '/payroll', headers: { cookie: cookieFor(session) } });
  assert.equal(index.statusCode, 302);
  assert.match(index.headers.location, /^\/payroll\/\d{4}-\d{2}$/);
});
