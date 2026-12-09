// THE ONLY place pay is computed (PAYROLL.md §1–§3).
// Pure function: no DB, no clock, no floating point money. All money is integer paise and
// all quantities are integer half-day units.

/**
 * Integer division rounded half-up for n ≥ 0, d > 0 (PAYROLL.md §1).
 * Uses integer arithmetic only: floor((2n + d) / 2d).
 */
export function divRound(n, d) {
  return Math.floor((2 * n + d) / (2 * d));
}

/** 5 -> "2.5", 4 -> "2": a half-unit count as a human-readable day count. */
export function halfUnitsToDaysText(halfUnits) {
  const units = Math.trunc(Number(halfUnits));
  return `${Math.trunc(units / 2)}${units % 2 === 0 ? '' : '.5'}`;
}

/**
 * Pay basis (Owner rules, 2026-11): the basic is the pay for a 30-day month and every month
 * is priced as 30 days, except February which is priced as 28. A 31-day month (or a 29-day
 * leap February) has ONE extra day that is paid on top of the basic.
 */
export function payBasisDays(daysInMonth) {
  return daysInMonth <= 29 ? 28 : 30;
}

/** Sunday pay cut: from the 3rd unpaid leave day on, each extra day costs one weekly off. */
export const LEAVE_DAYS_BEFORE_WEEKLY_OFF_CUT = 2;

function int(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

/**
 * @param {object} input see PAYROLL.md §2. Every field is required except the adjustments,
 *   which default to zero.
 * @returns {object} every amount the payroll list and the payslip need, including the
 *   attendance summary and `warnings`.
 */
export function calcPayroll(input) {
  const basicPaise = int(input.basicPaise);
  const daysInMonth = int(input.daysInMonth);
  const presentHalfUnits = int(input.presentHalfUnits);
  const leaveDays = int(input.leaveDays);
  const halfDayCount = int(input.halfDayCount);
  const otHalfUnits = int(input.otHalfUnits);
  const notCoveredDays = int(input.notCoveredDays);
  const unmarkedDays = int(input.unmarkedDays);
  const weeklyOffDays = Math.max(0, int(input.weeklyOffDays)); // Sundays (or the chosen off day) in the month

  const paidLeavesPerMonth = int(input.settings?.paidLeavesPerMonth);
  const otMultiplierBp = int(input.settings?.otMultiplierBp);

  const bonusPaise = int(input.bonusPaise);
  const incentivePaise = int(input.incentivePaise);
  const otherDeductionPaise = int(input.otherDeductionPaise);
  // Fixed monthly Provident Fund amount set on the employee (0 when PF is switched off).
  const pfDeductionPaise = Math.max(0, int(input.pfDeductionPaise));

  if (daysInMonth < 1) throw new Error('daysInMonth must be a positive integer');

  // Rules 1–3: paid leave allowance, then loss of pay in half-units.
  const paidLeaveDays = Math.min(Math.max(0, leaveDays), Math.max(0, paidLeavesPerMonth));
  const unpaidLeaveDays = Math.max(0, leaveDays - paidLeaveDays);
  const lopHalfUnits = 2 * (unpaidLeaveDays + Math.max(0, notCoveredDays)) + Math.max(0, halfDayCount);

  // Rules 4–5: per-day rate is basic ÷ pay-basis days (30, or 28 in February).
  const basisDays = payBasisDays(daysInMonth);
  const leaveDeductionPaise = divRound(basicPaise * lopHalfUnits, 2 * basisDays);
  const otPayPaise = divRound(
    basicPaise * Math.max(0, otHalfUnits) * Math.max(0, otMultiplierBp),
    2 * basisDays * 10000,
  );

  // Rule 11: the 31st day (or 29th of a leap February) is a paid extra day.
  const extraPaidDays = daysInMonth - basisDays;
  const extraDayPayPaise = divRound(basicPaise * extraPaidDays, basisDays);

  // Rule 12: unpaid leave beyond 2 days cuts one weekly-off (Sunday) day each, capped at the
  // number of weekly-off days in the month. Half days never count toward this.
  const sundayCutDays = Math.min(
    Math.max(0, unpaidLeaveDays - LEAVE_DAYS_BEFORE_WEEKLY_OFF_CUT),
    weeklyOffDays,
  );
  const sundayDeductionPaise = divRound(basicPaise * sundayCutDays, basisDays);

  // Rules 6–8.
  const totalEarningsPaise = basicPaise + extraDayPayPaise + bonusPaise + incentivePaise + otPayPaise;
  const totalDeductionsPaise =
    leaveDeductionPaise + sundayDeductionPaise + pfDeductionPaise + otherDeductionPaise;
  const netPaise = totalEarningsPaise - totalDeductionsPaise;

  const warnings = [];
  if (netPaise < 0) warnings.push('NEGATIVE_NET');

  return {
    basicPaise,
    daysInMonth,
    presentHalfUnits,
    leaveDays,
    halfDayCount,
    otHalfUnits,
    notCoveredDays,
    unmarkedDays,
    weeklyOffDays,
    bonusPaise,
    incentivePaise,
    otherDeductionPaise,
    pfDeductionPaise,
    settings: { paidLeavesPerMonth, otMultiplierBp },

    paidLeaveDays,
    unpaidLeaveDays,
    lopHalfUnits,
    leaveDeductionPaise,
    basisDays,
    extraPaidDays,
    extraDayPayPaise,
    sundayCutDays,
    sundayDeductionPaise,
    otPayPaise,
    totalEarningsPaise,
    totalDeductionsPaise,
    netPaise,

    // Attendance summary printed on the payslip (PAYROLL.md §3, last paragraph).
    workedDaysText: halfUnitsToDaysText(presentHalfUnits),
    otDaysText: halfUnitsToDaysText(Math.max(0, otHalfUnits)),
    warnings,
  };
}
