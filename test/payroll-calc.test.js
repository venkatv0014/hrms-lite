import test from 'node:test';
import assert from 'node:assert/strict';

import { calcPayroll, divRound, halfUnitsToDaysText } from '../src/modules/payroll/calc.js';

const SETTINGS = { paidLeavesPerMonth: 1, otMultiplierBp: 10000 };

function input(overrides = {}) {
  return {
    basicPaise: 3_000_000,
    daysInMonth: 30,
    presentHalfUnits: 44,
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

test('divRound rounds half-up using integers only', () => {
  assert.equal(divRound(0, 1), 0);
  assert.equal(divRound(10, 4), 3, '2.5 rounds up to 3');
  assert.equal(divRound(9, 4), 2, '2.25 rounds down to 2');
  assert.equal(divRound(250_000 * 60, 60), 250_000);
});

test('halfUnitsToDaysText renders half days', () => {
  assert.equal(halfUnitsToDaysText(0), '0');
  assert.equal(halfUnitsToDaysText(1), '0.5');
  assert.equal(halfUnitsToDaysText(45), '22.5');
  assert.equal(halfUnitsToDaysText(46), '23');
});

test('V1 — worked example matches PAYROLL.md §4 exactly', () => {
  const result = calcPayroll(
    input({
      presentHalfUnits: 52,
      leaveDays: 3,
      halfDayCount: 1,
      otHalfUnits: 3,
      bonusPaise: 200_000,
      incentivePaise: 50_000,
      otherDeductionPaise: 30_000,
    }),
  );

  assert.equal(result.paidLeaveDays, 1);
  assert.equal(result.unpaidLeaveDays, 2);
  assert.equal(result.lopHalfUnits, 5);
  assert.equal(result.leaveDeductionPaise, 250_000);
  assert.equal(result.otPayPaise, 150_000);
  assert.equal(result.totalEarningsPaise, 3_400_000);
  assert.equal(result.totalDeductionsPaise, 280_000);
  assert.equal(result.netPaise, 3_120_000);
  assert.deepEqual(result.warnings, []);
});

test('V2 — perfect attendance pays exactly the basic', () => {
  const result = calcPayroll(input({ presentHalfUnits: 60 }));
  assert.equal(result.leaveDeductionPaise, 0);
  assert.equal(result.otPayPaise, 0);
  assert.equal(result.totalEarningsPaise, 3_000_000);
  assert.equal(result.totalDeductionsPaise, 0);
  assert.equal(result.netPaise, 3_000_000);
});

test('V3 — rounding on a 31-day month', () => {
  const result = calcPayroll(
    input({
      basicPaise: 1_000_100,
      daysInMonth: 31,
      presentHalfUnits: 60,
      leaveDays: 1,
      settings: { paidLeavesPerMonth: 0, otMultiplierBp: 10000 },
    }),
  );
  assert.equal(result.lopHalfUnits, 2);
  assert.equal(result.leaveDeductionPaise, 33_337, 'divRound(1000100·2, 2·30): a 31-day month is priced as 30');
  assert.equal(result.extraDayPayPaise, 33_337, 'the paid 31st day is one 30-day-rate day');
  assert.equal(result.netPaise, 1_000_100 + 33_337 - 33_337);
});

test('V4 — February and 31-day months differ per day', () => {
  const february = calcPayroll(
    input({
      basicPaise: 3_100_000,
      daysInMonth: 28,
      presentHalfUnits: 54,
      leaveDays: 1,
      halfDayCount: 1,
    }),
  );
  const march = calcPayroll(
    input({
      basicPaise: 3_100_000,
      daysInMonth: 31,
      presentHalfUnits: 60,
      leaveDays: 1,
      halfDayCount: 1,
    }),
  );

  assert.equal(february.lopHalfUnits, 1, 'the one leave is paid, the half day is LOP');
  assert.equal(march.lopHalfUnits, 1);
  assert.equal(february.leaveDeductionPaise, 55_357);
  assert.equal(march.leaveDeductionPaise, 51_667, 'half a day at basic ÷ 30');
  assert.ok(february.leaveDeductionPaise > march.leaveDeductionPaise);
  assert.equal(february.extraDayPayPaise, 0);
  assert.equal(march.extraDayPayPaise, 103_333, 'one extra paid day at basic ÷ 30');
});

test('V5 — mid-month joiner loses pay for uncovered days', () => {
  const result = calcPayroll(
    input({ notCoveredDays: 10, presentHalfUnits: 40, leaveDays: 0 }),
  );
  assert.equal(result.lopHalfUnits, 20);
  assert.equal(result.leaveDeductionPaise, 1_000_000, '10 of 30 days');
  assert.equal(result.netPaise, 2_000_000);
});

test('V6 — negative net is returned with a warning', () => {
  const result = calcPayroll(input({ otherDeductionPaise: 4_000_000 }));
  assert.equal(result.netPaise, -1_000_000);
  assert.deepEqual(result.warnings, ['NEGATIVE_NET']);
});

test('V7 — paid leaves allowance changes the unpaid count', () => {
  const none = calcPayroll(
    input({ leaveDays: 3, settings: { paidLeavesPerMonth: 0, otMultiplierBp: 10000 } }),
  );
  assert.equal(none.paidLeaveDays, 0);
  assert.equal(none.unpaidLeaveDays, 3);
  assert.equal(none.lopHalfUnits, 6);

  const two = calcPayroll(
    input({ leaveDays: 3, settings: { paidLeavesPerMonth: 2, otMultiplierBp: 10000 } }),
  );
  assert.equal(two.paidLeaveDays, 2);
  assert.equal(two.unpaidLeaveDays, 1);
  assert.equal(two.lopHalfUnits, 2);
});

test('V8 — a 2× overtime multiplier doubles overtime pay', () => {
  const single = calcPayroll(input({ otHalfUnits: 3 }));
  const double = calcPayroll(
    input({ otHalfUnits: 3, settings: { paidLeavesPerMonth: 1, otMultiplierBp: 20000 } }),
  );
  assert.equal(single.otPayPaise, 150_000);
  assert.equal(double.otPayPaise, 300_000);
});

test('V9 — zero salary returns zeros, never NaN', () => {
  const result = calcPayroll(
    input({ basicPaise: 0, presentHalfUnits: 0, bonusPaise: 0, incentivePaise: 0 }),
  );

  for (const [key, value] of Object.entries(result)) {
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `${key} is finite`);
  }
  assert.equal(result.netPaise, 0);
  assert.equal(result.leaveDeductionPaise, 0);
  assert.equal(result.otPayPaise, 0);
  assert.equal(result.workedDaysText, '0');
  assert.deepEqual(result.warnings, []);
});

test('V10 — the confirmed default (paidLeaves = 0) makes every leave day unpaid', () => {
  const result = calcPayroll(
    input({
      presentHalfUnits: 52,
      leaveDays: 3,
      halfDayCount: 1,
      otHalfUnits: 3,
      bonusPaise: 200_000,
      incentivePaise: 50_000,
      otherDeductionPaise: 30_000,
      settings: { paidLeavesPerMonth: 0, otMultiplierBp: 10000 },
    }),
  );

  assert.equal(result.paidLeaveDays, 0);
  assert.equal(result.unpaidLeaveDays, 3);
  assert.equal(result.lopHalfUnits, 7, '2·3 unpaid leave days + 1 half day');
  assert.equal(result.leaveDeductionPaise, 350_000);
  assert.equal(result.otPayPaise, 150_000);
  assert.equal(result.totalEarningsPaise, 3_400_000);
  assert.equal(result.totalDeductionsPaise, 380_000);
  assert.equal(result.netPaise, 3_020_000);
});

test('worked days include overtime days and half days', () => {
  const result = calcPayroll(input({ presentHalfUnits: 45, halfDayCount: 1 }));
  assert.equal(result.workedDaysText, '22.5');
  assert.equal(result.otDaysText, '0');
});

test('V11 — month priced as 30 days; 31-day month adds one paid day; February is 28', () => {
  const basic = 3_000_000;
  const days30 = calcPayroll(input({ basicPaise: basic, daysInMonth: 30 }));
  const days31 = calcPayroll(input({ basicPaise: basic, daysInMonth: 31 }));
  const feb28 = calcPayroll(input({ basicPaise: basic, daysInMonth: 28 }));
  const feb29 = calcPayroll(input({ basicPaise: basic, daysInMonth: 29 }));

  assert.equal(days30.netPaise, 3_000_000);
  assert.equal(days31.netPaise, 3_100_000, 'basic + 1 day (3,000,000 / 30)');
  assert.equal(feb28.netPaise, 3_000_000);
  assert.equal(feb29.extraDayPayPaise, 107_143, 'leap February: 28-day rate, plus one paid day');
  assert.equal(feb29.netPaise, 3_107_143);
  assert.equal(days30.basisDays, 30);
  assert.equal(days31.basisDays, 30);
  assert.equal(feb28.basisDays, 28);
  assert.equal(feb29.basisDays, 28);
});

test('V12 — Sunday pay cut: 3 leave days cut 1 Sunday, 4 cut 2, capped at the Sundays in the month', () => {
  const sundayCut = (leaveDays, weeklyOffDays, overrides = {}) =>
    calcPayroll(
      input({ leaveDays, weeklyOffDays, settings: { paidLeavesPerMonth: 0, otMultiplierBp: 10000 }, ...overrides }),
    );

  assert.equal(sundayCut(0, 4).sundayCutDays, 0);
  assert.equal(sundayCut(2, 4).sundayCutDays, 0, '2 leave days: no Sunday cut');
  assert.equal(sundayCut(3, 4).sundayCutDays, 1);
  assert.equal(sundayCut(4, 4).sundayCutDays, 2);
  assert.equal(sundayCut(5, 4).sundayCutDays, 3);
  assert.equal(sundayCut(6, 4).sundayCutDays, 4);
  assert.equal(sundayCut(9, 4).sundayCutDays, 4, 'never more than the Sundays in the month');
  assert.equal(sundayCut(9, 5).sundayCutDays, 5);

  // 4 leave days in a 30-day month with 4 Sundays: 4 days + 2 Sundays = 6 days of pay lost.
  const four = sundayCut(4, 4);
  assert.equal(four.leaveDeductionPaise, 400_000);
  assert.equal(four.sundayDeductionPaise, 200_000);
  assert.equal(four.totalDeductionsPaise, 600_000);
  assert.equal(four.netPaise, 2_400_000);
});

test('V13 — half days never trigger a Sunday cut; paid leaves reduce the unpaid count first', () => {
  const halves = calcPayroll(input({ halfDayCount: 6, weeklyOffDays: 4, settings: { paidLeavesPerMonth: 0, otMultiplierBp: 10000 } }));
  assert.equal(halves.sundayCutDays, 0);
  assert.equal(halves.leaveDeductionPaise, 300_000, '6 half days = 3 days of pay');

  const paid = calcPayroll(input({ leaveDays: 3, weeklyOffDays: 4, settings: { paidLeavesPerMonth: 1, otMultiplierBp: 10000 } }));
  assert.equal(paid.unpaidLeaveDays, 2);
  assert.equal(paid.sundayCutDays, 0);
});

test('V14 — overtime is a half/full day at the per-day rate (basic ÷ 30, or ÷ 28 in February)', () => {
  const full = calcPayroll(input({ basicPaise: 3_000_000, daysInMonth: 31, otHalfUnits: 2 }));
  assert.equal(full.otPayPaise, 100_000, 'one full OT day = basic ÷ 30');
  const half = calcPayroll(input({ basicPaise: 3_000_000, daysInMonth: 31, otHalfUnits: 1 }));
  assert.equal(half.otPayPaise, 50_000);
  const feb = calcPayroll(input({ basicPaise: 2_800_000, daysInMonth: 28, otHalfUnits: 2 }));
  assert.equal(feb.otPayPaise, 100_000, 'February: basic ÷ 28');
});
