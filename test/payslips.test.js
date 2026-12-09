import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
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

function fillMonth(db, employeeId, month, status = 'present') {
  for (const date of monthDates(month)) {
    if (dayOfWeek(date) === 0) continue;
    db.prepare(
      `INSERT INTO attendance (employee_id, work_date, status, ot_half_units)
       VALUES (?, ?, ?, 0)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET status = excluded.status`,
    ).run(employeeId, date, status);
  }
}

function generate(app, session, month, employeeId) {
  return post(app, {
    url: `/payroll/${month}/items/${employeeId}/payslip`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
}

function payslips(db) {
  return db.prepare('SELECT * FROM payslips ORDER BY id').all();
}

test('generating a payslip stores a snapshot and creates a new version each time', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner', fullName: 'Owner One' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, {
    name: 'Asha Rao',
    empCode: 'EMP000001',
    basicSalaryPaise: 3_000_000,
  });
  fillMonth(db, employee.id, '2026-11');
  db.prepare("UPDATE settings SET value = 'Test Firm Pvt Ltd' WHERE key = 'company_name'").run();
  db.prepare("UPDATE settings SET value = '12 MG Road, Pune' WHERE key = 'company_address'").run();

  const first = await generate(app, session, '2026-11', employee.id);
  assert.equal(first.statusCode, 302);
  assert.equal(first.headers.location, '/payroll/2026-11?notice=payslip');

  // Nothing changed: the same payslip is kept, no second version is stored.
  const same = await generate(app, session, '2026-11', employee.id);
  assert.equal(same.headers.location, '/payroll/2026-11?notice=payslip-same');
  assert.equal(payslips(db).length, 1);

  // After a real change a new version replaces it as the current payslip.
  db.prepare('INSERT INTO payroll_items (run_id, employee_id, bonus_paise) VALUES ((SELECT id FROM payroll_runs WHERE month = ?), ?, ?) ON CONFLICT (run_id, employee_id) DO UPDATE SET bonus_paise = excluded.bonus_paise').run('2026-11', employee.id, 100_000);
  const second = await generate(app, session, '2026-11', employee.id);
  assert.equal(second.statusCode, 302);
  assert.equal(second.headers.location, '/payroll/2026-11?notice=payslip');

  const stored = payslips(db);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].version, 1);
  assert.equal(stored[1].version, 2);
  assert.equal(stored[0].payslip_no, 'PS-202611-EMP000001-v1');
  assert.equal(stored[1].payslip_no, 'PS-202611-EMP000001-v2');
  assert.equal(stored[0].generated_by, owner.id);

  const snapshot = JSON.parse(stored[0].snapshot_json);
  assert.equal(snapshot.company.name, 'Test Firm Pvt Ltd');
  assert.equal(snapshot.company.address, '12 MG Road, Pune');
  assert.equal(snapshot.employee.name, 'Asha Rao');
  assert.equal(snapshot.employee.empCode, 'EMP000001');
  assert.equal(snapshot.monthText, 'November 2026');
  assert.equal(snapshot.payslipNo, 'PS-202611-EMP000001-v1');
  assert.equal(snapshot.generatedByName, 'Owner One');
  assert.equal(snapshot.amounts.netPaise, 3_000_000);
  assert.equal(snapshot.amountInWords, 'Rupees thirty thousand only');
  assert.equal(snapshot.attendance.daysInMonth, 30);
  assert.match(snapshot.generatedAtText, /^\d{2}-[A-Z][a-z]{2}-\d{4}$/);

  const actions = db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((row) => row.action);
  assert.equal(actions.filter((action) => action === 'payslip.generate').length, 2);
});

test('an issued payslip never changes when salary or attendance changes', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000 });
  fillMonth(db, employee.id, '2026-11');

  await generate(app, session, '2026-11', employee.id);
  const v1 = JSON.parse(payslips(db)[0].snapshot_json);

  db.prepare('UPDATE employees SET basic_salary_paise = 9_000_000 WHERE id = ?').run(employee.id);
  db.prepare("UPDATE attendance SET status = 'leave' WHERE employee_id = ?").run(employee.id);
  await generate(app, session, '2026-11', employee.id);

  const stored = payslips(db);
  assert.equal(stored.length, 2);
  assert.deepEqual(JSON.parse(stored[0].snapshot_json), v1, 'v1 is untouched');
  const v2 = JSON.parse(stored[1].snapshot_json);
  assert.equal(v2.amounts.basicPaise, 9_000_000);
  assert.notEqual(v2.amounts.netPaise, v1.amounts.netPaise);
});

test('a finalized month generates payslips from the frozen figures', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000 });
  fillMonth(db, employee.id, '2026-11');
  await verifyAllPayroll(db, owner, '2026-11');

  const finalized = await post(app, {
    url: '/payroll/2026-11/finalize',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(finalized.statusCode, 302);

  // Attendance edits are rejected, so the frozen values stay authoritative.
  db.prepare("UPDATE attendance SET status = 'leave' WHERE employee_id = ?").run(employee.id);

  const response = await generate(app, session, '2026-11', employee.id);
  assert.equal(response.statusCode, 302);

  const snapshot = JSON.parse(payslips(db)[0].snapshot_json);
  assert.equal(snapshot.amounts.basicPaise, 3_000_000);
  assert.equal(snapshot.amounts.netPaise, 3_000_000);
  assert.equal(snapshot.attendance.leaveDays, 0, 'frozen attendance summary is used');
});

test('payslip PDF download sends the required headers and a one-page PDF', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { empCode: 'EMP000001' });
  fillMonth(db, employee.id, '2026-11');
  await generate(app, session, '2026-11', employee.id);

  const payslip = payslips(db)[0];
  const response = await app.inject({
    method: 'GET',
    url: `/payslips/${payslip.id}/pdf`,
    headers: { cookie: cookieFor(session) },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/pdf');
  assert.equal(
    response.headers['content-disposition'],
    'attachment; filename="Payslip_EMP000001_2026-11_v1.pdf"',
  );
  assert.equal(response.headers['cache-control'], 'no-store');

  const body = response.rawPayload;
  assert.equal(body.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.ok(body.length > 1000, 'the PDF has content');
  const pageCount = body.toString('latin1').match(/\/Count\s+(\d+)/);
  assert.equal(pageCount?.[1], '1', 'a single A4 page');

  const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'payslip.download'").get();
  assert.ok(audit, 'download is audited');
  assert.equal(audit.entity_id, 'PS-202611-EMP000001-v1');
});

test('unknown payslip ids are 404 and pay is never exposed to the wrong role', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  const ownerSession = sessionFor(db, owner.id);
  const managerSession = sessionFor(db, manager.id);
  const employee = createTestEmployee(db);
  fillMonth(db, employee.id, '2026-11');

  const missing = await app.inject({
    method: 'GET',
    url: '/payslips/9999/pdf',
    headers: { cookie: cookieFor(ownerSession) },
  });
  assert.equal(missing.statusCode, 404);

  await generate(app, ownerSession, '2026-11', employee.id);
  const id = payslips(db)[0].id;

  const asManager = await app.inject({
    method: 'GET',
    url: `/payslips/${id}/pdf`,
    headers: { cookie: cookieFor(managerSession) },
  });
  assert.equal(asManager.statusCode, 403);

  const asManagerGenerate = await generate(app, managerSession, '2026-11', employee.id);
  assert.equal(asManagerGenerate.statusCode, 403);
});

test('generating for an employee outside the month fails with 404', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const future = createTestEmployee(db, { joinedOn: '2026-12-01' });

  const response = await generate(app, session, '2026-11', future.id);
  assert.equal(response.statusCode, 404);
  assert.equal(payslips(db).length, 0);
});
