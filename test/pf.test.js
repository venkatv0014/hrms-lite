// Provident Fund (Owner request 2026-11-17): calculation, payroll list and payslip snapshot.
import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import { calcPayroll } from '../src/modules/payroll/calc.js';
import { buildPayrollMonth } from '../src/modules/payroll/service.js';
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

const SETTINGS = { paidLeavesPerMonth: 1, otMultiplierBp: 10000 };

function input(overrides = {}) {
  return {
    basicPaise: 3_000_000,
    daysInMonth: 30,
    presentHalfUnits: 60,
    leaveDays: 0,
    halfDayCount: 0,
    otHalfUnits: 0,
    notCoveredDays: 0,
    unmarkedDays: 0,
    settings: SETTINGS,
    bonusPaise: 0,
    incentivePaise: 0,
    otherDeductionPaise: 0,
    ...overrides,
  };
}

function fillMonth(db, employeeId, month) {
  for (const date of monthDates(month)) {
    if (dayOfWeek(date) === 0) continue;
    db.prepare(
      `INSERT INTO attendance (employee_id, work_date, status, ot_half_units)
       VALUES (?, ?, 'present', 0)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET status = 'present'`,
    ).run(employeeId, date);
  }
}

function enablePf(db, employeeId, number = 'MH/BAN/0012345', amountPaise = 180_000) {
  db.prepare('UPDATE employees SET pf_enabled = 1, pf_number = ?, pf_deduction_paise = ? WHERE id = ?').run(
    number,
    amountPaise,
    employeeId,
  );
}

test('V15 — PF is a fixed monthly deduction on top of the other deductions', () => {
  const result = calcPayroll(input({ pfDeductionPaise: 180_000, otherDeductionPaise: 30_000 }));
  assert.equal(result.pfDeductionPaise, 180_000);
  assert.equal(result.totalEarningsPaise, 3_000_000);
  assert.equal(result.totalDeductionsPaise, 210_000);
  assert.equal(result.netPaise, 2_790_000);
});

test('V15b — PF is not reduced by leave and is zero when absent or invalid', () => {
  const unpaid = { paidLeavesPerMonth: 0, otMultiplierBp: 10000 };
  const withLeave = calcPayroll(input({ leaveDays: 1, pfDeductionPaise: 180_000, settings: unpaid }));
  assert.equal(withLeave.leaveDeductionPaise, 100_000);
  assert.equal(withLeave.totalDeductionsPaise, 280_000);
  assert.equal(calcPayroll(input()).pfDeductionPaise, 0);
  assert.equal(calcPayroll(input({ pfDeductionPaise: -5 })).pfDeductionPaise, 0, 'negative PF is ignored');
  assert.equal(calcPayroll(input({ pfDeductionPaise: 'x' })).pfDeductionPaise, 0, 'no NaN');
});

test('V15c — PF larger than the pay produces the negative-net warning', () => {
  const result = calcPayroll(input({ basicPaise: 100_000, pfDeductionPaise: 150_000 }));
  assert.equal(result.netPaise, -50_000);
  assert.deepEqual(result.warnings, ['NEGATIVE_NET']);
});

test('PF shows in the payroll list totals and reduces net pay; PF off changes nothing', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const withPf = createTestEmployee(db, { basicSalaryPaise: 3_000_000, name: 'Asha Rao' });
  const withoutPf = createTestEmployee(db, { basicSalaryPaise: 3_000_000, name: 'Ravi Kumar' });
  enablePf(db, withPf.id);
  // Stored but switched off: the amount must not be deducted.
  db.prepare('UPDATE employees SET pf_number = ?, pf_deduction_paise = ? WHERE id = ?').run('OFF-1', 99_999, withoutPf.id);
  fillMonth(db, withPf.id, '2026-11');
  fillMonth(db, withoutPf.id, '2026-11');

  const payroll = buildPayrollMonth(db, '2026-11');
  const [first, second] = payroll.rows;
  assert.equal(first.result.pfDeductionPaise, 180_000);
  assert.equal(first.result.netPaise, 2_820_000);
  assert.equal(second.result.pfDeductionPaise, 0);
  assert.equal(second.result.netPaise, 3_000_000);
  assert.equal(payroll.totals.pfPaise, 180_000);

  const page = await app.inject({
    method: 'GET',
    url: '/payroll/2026-11',
    headers: { cookie: cookieFor(session) },
  });
  assert.match(page.body, /<th class="num">PF<\/th>/);
  assert.match(page.body, /₹1,800\.00/);
  assert.match(page.body, /₹28,200\.00/);

  const editor = await app.inject({
    method: 'GET',
    url: `/payroll/2026-11/employee/${withPf.id}`,
    headers: { cookie: cookieFor(session) },
  });
  assert.match(editor.body, /Provident Fund \(PF\)/);
  assert.match(editor.body, /MH\/BAN\/0012345/);
});

test('PF employees get the deduction, the PF number and a PF row on the payslip', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner', fullName: 'Owner One' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { name: 'Asha Rao', basicSalaryPaise: 3_000_000 });
  enablePf(db, employee.id);
  fillMonth(db, employee.id, '2026-11');

  const generate = () =>
    post(app, {
      url: `/payroll/2026-11/items/${employee.id}/payslip`,
      cookie: cookieWithCsrf(session),
      csrf: session.csrfToken,
    });
  const slips = () => db.prepare('SELECT * FROM payslips ORDER BY id').all();

  assert.equal((await generate()).statusCode, 302);
  const v1 = JSON.parse(slips()[0].snapshot_json);
  assert.equal(v1.amounts.pfDeductionPaise, 180_000);
  assert.equal(v1.amounts.totalDeductionsPaise, 180_000);
  assert.equal(v1.amounts.netPaise, 2_820_000);
  assert.equal(v1.employee.pfNumber, 'MH/BAN/0012345');

  // Switching PF off later never rewrites the issued payslip; new versions follow the switch.
  db.prepare('UPDATE employees SET pf_enabled = 0 WHERE id = ?').run(employee.id);
  assert.equal(JSON.parse(slips()[0].snapshot_json).amounts.pfDeductionPaise, 180_000);

  assert.equal((await generate()).statusCode, 302);
  const v2 = JSON.parse(slips()[1].snapshot_json);
  assert.equal(v2.amounts.pfDeductionPaise, 0);
  assert.equal(v2.employee.pfNumber, '');

  const pdf = await app.inject({
    method: 'GET',
    url: `/payslips/${slips()[0].id}/pdf`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.rawPayload.subarray(0, 5).toString('latin1'), '%PDF-');
});

test('a finalized month keeps its frozen PF even if the employee record changes', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000 });
  enablePf(db, employee.id);
  fillMonth(db, employee.id, '2026-11');
  await verifyAllPayroll(db, owner, '2026-11');

  const finalize = await post(app, {
    url: '/payroll/2026-11/finalize',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(finalize.statusCode, 302);

  db.prepare('UPDATE employees SET pf_enabled = 0, pf_deduction_paise = 0 WHERE id = ?').run(employee.id);
  const payroll = buildPayrollMonth(db, '2026-11');
  assert.equal(payroll.rows[0].result.pfDeductionPaise, 180_000, 'frozen result wins');
  assert.equal(payroll.totals.pfPaise, 180_000);
});
