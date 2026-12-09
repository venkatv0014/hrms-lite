import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPayrollMonth,
  countAttendanceForEmployee,
  ensureRun,
  isMonthFinalized,
  readPayrollSettings,
  PayrollError,
} from '../src/modules/payroll/service.js';
import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import { createTestEmployee, makeTestApp } from './helpers.js';

function mark(db, employeeId, date, status, otHalfUnits = 0) {
  db.prepare(
    `INSERT INTO attendance (employee_id, work_date, status, ot_half_units)
     VALUES (?, ?, ?, ?)`,
  ).run(employeeId, date, status, otHalfUnits);
}

function setSetting(db, key, value) {
  db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(String(value), key);
}

const NOVEMBER_DATES = monthDates('2026-11'); // 30 days, Sundays 1, 8, 15, 22, 29

test('default settings are the documented values', async (t) => {
  const { db } = makeTestApp(t);
  assert.deepEqual(readPayrollSettings(db), {
    paidLeavesPerMonth: 0,
    otMultiplierBp: 10000,
    weeklyOffDay: 0,
  });

  setSetting(db, 'paid_leaves_per_month', '3');
  setSetting(db, 'ot_multiplier_bp', '15000');
  setSetting(db, 'weekly_off_day', '6');
  assert.deepEqual(readPayrollSettings(db), {
    paidLeavesPerMonth: 3,
    otMultiplierBp: 15000,
    weeklyOffDay: 6,
  });
});

test('builds the V1 worked example straight from attendance and adjustments', async (t) => {
  const { db } = makeTestApp(t);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000, joinedOn: '2026-01-05' });

  // PAYROLL.md §4 V1 is the rule engine shown with one paid leave; the confirmed default
  // is zero paid leaves (PRD §7 Q4), so the vector is pinned explicitly here.
  setSetting(db, 'paid_leaves_per_month', '1');

  for (const date of NOVEMBER_DATES) {
    if (dayOfWeek(date) === 0) continue; // Sundays need no entry
    if (['2026-11-02', '2026-11-03', '2026-11-04'].includes(date)) {
      mark(db, employee.id, date, 'leave');
    } else if (date === '2026-11-05') {
      mark(db, employee.id, date, 'half_day');
    } else if (date === '2026-11-06') {
      mark(db, employee.id, date, 'present', 2); // one full OT day
    } else if (date === '2026-11-09') {
      mark(db, employee.id, date, 'present', 1); // one half OT day
    } else {
      mark(db, employee.id, date, 'present');
    }
  }
  // Sundays stay unmarked on purpose: they must not count as unmarked days.

  const run = ensureRun(db, '2026-11');
  db.prepare(
    `INSERT INTO payroll_items
       (run_id, employee_id, bonus_paise, incentive_paise, other_deduction_paise, adjustment_note)
     VALUES (?, ?, 200000, 50000, 30000, 'Festival bonus')`,
  ).run(run.id, employee.id);

  const payroll = buildPayrollMonth(db, '2026-11');
  assert.equal(payroll.rows.length, 1);
  assert.equal(payroll.finalized, false);

  const row = payroll.rows[0];
  assert.equal(row.employee.empCode, employee.emp_code);
  assert.equal(row.input.leaveDays, 3);
  assert.equal(row.input.halfDayCount, 1);
  assert.equal(row.input.otHalfUnits, 3);
  assert.equal(row.input.unmarkedDays, 0, 'weekly offs need no attendance');
  assert.equal(row.input.notCoveredDays, 0);
  assert.equal(row.result.leaveDeductionPaise, 250_000);
  assert.equal(row.result.otPayPaise, 150_000);
  assert.equal(row.result.netPaise, 3_120_000);
  assert.equal(row.note, 'Festival bonus');
});

test('with the confirmed default (0 paid leaves) every leave day is loss of pay', async (t) => {
  const { db } = makeTestApp(t);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000, joinedOn: '2026-01-05' });

  for (const date of NOVEMBER_DATES) {
    if (dayOfWeek(date) === 0) continue;
    if (['2026-11-02', '2026-11-03', '2026-11-04'].includes(date)) {
      mark(db, employee.id, date, 'leave');
    } else if (date === '2026-11-05') {
      mark(db, employee.id, date, 'half_day');
    } else {
      mark(db, employee.id, date, 'present');
    }
  }

  const payroll = buildPayrollMonth(db, '2026-11');
  const row = payroll.rows[0];

  assert.equal(row.result.paidLeaveDays, 0);
  assert.equal(row.result.unpaidLeaveDays, 3);
  assert.equal(row.result.lopHalfUnits, 7, '3 unpaid leaves + 1 half day');
  assert.equal(row.result.leaveDeductionPaise, 350_000);
  // November 2026 has 5 Sundays; 3 leave days cut one of them (basic ÷ 30 = 100,000).
  assert.equal(row.input.weeklyOffDays, 5);
  assert.equal(row.result.sundayCutDays, 1);
  assert.equal(row.result.sundayDeductionPaise, 100_000);
  assert.equal(row.result.netPaise, 2_550_000);
});

test('counts covered, uncovered and unmarked days against the weekly off', () => {
  const counts = countAttendanceForEmployee({
    dates: NOVEMBER_DATES,
    weeklyOffDay: 0,
    records: new Map([['2026-11-02', { status: 'present', ot_half_units: 1 }]]),
    joinedOn: '2026-11-11',
    archivedAt: null,
  });

  // Joined on the 11th: 1–10 are not covered (10 days, Sundays included).
  assert.equal(counts.notCoveredDays, 10);
  // Working days 11–30: 20 calendar days minus Sundays 15, 22, 29 = 17; one marked.
  assert.equal(counts.unmarkedDays, 17);
  // The present day on the 2nd is outside the covered window, so it is ignored.
  assert.equal(counts.presentHalfUnits, 0);
});

test('mid-month joiner and archived employee are handled per PAYROLL.md §5', async (t) => {
  const { db } = makeTestApp(t);
  const joiner = createTestEmployee(db, { joinedOn: '2026-11-11' });
  const archivedDuring = createTestEmployee(db, {
    status: 'archived',
    joinedOn: '2026-10-01',
  });
  db.prepare(
    "UPDATE employees SET archived_at = '2026-11-16T09:00:00Z' WHERE id = ?",
  ).run(archivedDuring.id);
  const archivedBefore = createTestEmployee(db, { status: 'archived', joinedOn: '2026-01-01' });
  db.prepare(
    "UPDATE employees SET archived_at = '2026-10-31T09:00:00Z' WHERE id = ?",
  ).run(archivedBefore.id);
  const future = createTestEmployee(db, { joinedOn: '2026-12-01' });

  const payroll = buildPayrollMonth(db, '2026-11');
  const ids = payroll.rows.map((row) => row.employee.id);
  assert.deepEqual(ids, [joiner.id, archivedDuring.id], 'archived-before and future joiners are excluded');

  const joinerRow = payroll.rows.find((row) => row.employee.id === joiner.id);
  assert.equal(joinerRow.input.notCoveredDays, 10);

  const archivedRow = payroll.rows.find((row) => row.employee.id === archivedDuring.id);
  assert.equal(archivedRow.input.notCoveredDays, 14, '17–30 are uncovered');
  assert.equal(archivedRow.employee.status, 'archived');
  assert.ok(!ids.includes(future.id));
});

test('a finalized run reads its frozen snapshot, not the live attendance', async (t) => {
  const { db } = makeTestApp(t);
  const employee = createTestEmployee(db, { basicSalaryPaise: 3_000_000 });
  const run = ensureRun(db, '2026-11');

  const frozen = {
    basicPaise: 3_000_000,
    netPaise: 2_900_000,
    leaveDeductionPaise: 100_000,
    totalEarningsPaise: 3_000_000,
    totalDeductionsPaise: 100_000,
    warnings: [],
  };
  db.prepare(
    `INSERT INTO payroll_items (run_id, employee_id, frozen_json) VALUES (?, ?, ?)`,
  ).run(run.id, employee.id, JSON.stringify(frozen));
  db.prepare("UPDATE payroll_runs SET status = 'finalized' WHERE id = ?").run(run.id);

  mark(db, employee.id, '2026-11-02', 'leave');

  const payroll = buildPayrollMonth(db, '2026-11');
  assert.equal(payroll.finalized, true);
  assert.equal(payroll.rows[0].result.netPaise, 2_900_000, 'frozen value wins');
  assert.equal(isMonthFinalized(db, '2026-11'), true);
});

test('opening a month twice reuses the same draft run', async (t) => {
  const { db } = makeTestApp(t);
  const first = ensureRun(db, '2026-10');
  const second = ensureRun(db, '2026-10');
  assert.equal(first.id, second.id);
  assert.equal(first.status, 'draft');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM payroll_runs').get().count, 1);
});

test('invalid months are rejected before any write', async (t) => {
  const { db } = makeTestApp(t);
  assert.throws(() => buildPayrollMonth(db, '2026-13'), PayrollError);
  assert.throws(() => buildPayrollMonth(db, 'November'), PayrollError);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM payroll_runs').get().count, 0);
});

test('no eligible employees yields an empty, non-erroring list', async (t) => {
  const { db } = makeTestApp(t);
  const payroll = buildPayrollMonth(db, '2026-11');
  assert.deepEqual(payroll.rows, []);
  assert.equal(payroll.unmarkedTotal, 0);
});
