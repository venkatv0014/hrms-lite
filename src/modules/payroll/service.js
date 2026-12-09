import {
  addMonths,
  dayOfWeek,
  daysInMonth,
  isValidIsoDate,
  isWeeklyOff,
  isValidMonth,
  monthDates,
  monthOf,
  todayIso,
} from '../../lib/dates.js';
import { MoneyError, parseRupeesToPaise } from '../../lib/money.js';
import { writeAudit } from '../audit/service.js';
import { calcPayroll } from './calc.js';

export class PayrollError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'PayrollError';
    this.statusCode = statusCode;
  }
}

const SETTING_KEYS = ['paid_leaves_per_month', 'ot_multiplier_bp', 'weekly_off_day'];

/** Settings that affect money, read once per page. */
export function readPayrollSettings(db) {
  const rows = db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${SETTING_KEYS.map(() => '?').join(',')})`)
    .all(...SETTING_KEYS);
  const values = new Map(rows.map((row) => [row.key, row.value]));

  const paid = Number.parseInt(values.get('paid_leaves_per_month') ?? '0', 10);
  const multiplier = Number.parseInt(values.get('ot_multiplier_bp') ?? '10000', 10);
  const weeklyOff = Number.parseInt(values.get('weekly_off_day') ?? '0', 10);

  return {
    paidLeavesPerMonth: Number.isInteger(paid) && paid >= 0 ? paid : 0,
    otMultiplierBp: Number.isInteger(multiplier) && multiplier >= 0 ? multiplier : 10000,
    weeklyOffDay: Number.isInteger(weeklyOff) && weeklyOff >= 0 && weeklyOff <= 6 ? weeklyOff : 0,
  };
}

export function getRun(db, month) {
  return db.prepare('SELECT * FROM payroll_runs WHERE month = ?').get(month) ?? null;
}

export function isMonthFinalized(db, month) {
  return getRun(db, month)?.status === 'finalized';
}

/** Opening a month creates its draft run (PAYROLL.md §5). */
export function ensureRun(db, month) {
  const existing = getRun(db, month);
  if (existing) return existing;
  db.prepare("INSERT INTO payroll_runs (month, status) VALUES (?, 'draft')").run(month);
  return getRun(db, month);
}

/**
 * Employees in the month's payroll: active, plus those archived during or after the month.
 * Employees who join after the month ends are excluded (PAYROLL.md §5).
 */
function listEligibleEmployees(db, month) {
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;

  return db
    .prepare(
      `SELECT id, emp_code, name, designation, basic_salary_paise, joined_on, status, archived_at,
              left_on, COALESCE(left_on, substr(archived_at, 1, 10)) AS ended_on,
              pf_enabled, pf_number, pf_deduction_paise
       FROM employees
       WHERE (joined_on IS NULL OR joined_on <= ?)
         AND (COALESCE(left_on, substr(archived_at, 1, 10)) IS NULL
              OR COALESCE(left_on, substr(archived_at, 1, 10)) >= ?)
       ORDER BY emp_code`,
    )
    .all(monthEnd, monthStart);
}

function attendanceForMonth(db, month) {
  const dates = monthDates(month);
  const rows = db
    .prepare(
      `SELECT employee_id, work_date, status, ot_half_units
       FROM attendance
       WHERE work_date BETWEEN ? AND ?`,
    )
    .all(`${month}-01`, dates[dates.length - 1]);

  const byEmployee = new Map();
  for (const row of rows) {
    if (!byEmployee.has(row.employee_id)) byEmployee.set(row.employee_id, new Map());
    byEmployee.get(row.employee_id).set(row.work_date, row);
  }
  return byEmployee;
}

function adjustmentsForRun(db, runId) {
  if (!runId) return new Map();
  const rows = db
    .prepare(
      `SELECT id, employee_id, bonus_paise, incentive_paise, other_deduction_paise,
              adjustment_note, frozen_json
       FROM payroll_items WHERE run_id = ?`,
    )
    .all(runId);
  return new Map(rows.map((row) => [row.employee_id, row]));
}

/**
 * Counts for one employee in one month. Working days are the days the person was covered
 * by the firm; weekly offs need no entry and are never "unmarked" (PAYROLL.md §3 rule 9).
 */
export function countAttendanceForEmployee({
  dates,
  weeklyOffDay,
  records,
  joinedOn,
  archivedAt,
}) {
  const first = dates[0];
  const last = dates[dates.length - 1];
  const coveredFrom = joinedOn && joinedOn > first ? joinedOn : first;
  const archivedDate = archivedAt ? String(archivedAt).slice(0, 10) : null;
  const coveredTo = archivedDate && archivedDate < last ? archivedDate : last;

  let presentHalfUnits = 0;
  let leaveDays = 0;
  let halfDayCount = 0;
  let otHalfUnits = 0;
  let notCoveredDays = 0;
  let unmarkedDays = 0;

  for (const date of dates) {
    const record = records?.get(date);

    if (date < coveredFrom || date > coveredTo) {
      notCoveredDays += 1;
      continue;
    }

    if (record) {
      if (record.status === 'present') presentHalfUnits += 2;
      else if (record.status === 'half_day') {
        presentHalfUnits += 1;
        halfDayCount += 1;
      } else if (record.status === 'leave') leaveDays += 1;
      // A 'holiday' (paid public holiday, "D") adds nothing: it is paid inside the monthly basic,
      // is not worked, not leave, and is never "unmarked".
      otHalfUnits += record.ot_half_units;
      continue;
    }

    if (!isWeeklyOff(date, weeklyOffDay)) unmarkedDays += 1;
  }

  return {
    presentHalfUnits,
    leaveDays,
    halfDayCount,
    otHalfUnits,
    notCoveredDays,
    unmarkedDays,
  };
}

/**
 * The payroll list for a month (PAYROLL.md §5). Recomputed from attendance on every call
 * while the run is a draft; finalized runs are read from their frozen snapshot §6.
 */
export function buildPayrollMonth(db, month) {
  if (!isValidMonth(month)) throw new PayrollError('Enter a valid month (YYYY-MM).');

  const dates = monthDates(month);
  const settings = readPayrollSettings(db);
  // Viewing a month writes nothing: the run row appears only when someone adjusts, issues a
  // payslip or finalizes. (Older versions left an empty "draft" behind for every month opened.)
  const run = getRun(db, month) ?? { id: null, status: 'draft' };
  const finalized = run.status === 'finalized';
  const attendance = attendanceForMonth(db, month);
  const adjustments = adjustmentsForRun(db, run.id);

  const rows = listEligibleEmployees(db, month).map((employee) => {
    const item = adjustments.get(employee.id) ?? null;
    const counts = countAttendanceForEmployee({
      dates,
      weeklyOffDay: settings.weeklyOffDay,
      records: attendance.get(employee.id),
      joinedOn: employee.joined_on,
      // The last working day: the day they stopped coming (left_on), or the archive date for old records.
      archivedAt: employee.ended_on,
    });

    const input = {
      basicPaise: employee.basic_salary_paise,
      daysInMonth: dates.length,
      ...counts,
      weeklyOffDays: dates.filter((date) => isWeeklyOff(date, settings.weeklyOffDay)).length,
      settings,
      bonusPaise: item?.bonus_paise ?? 0,
      incentivePaise: item?.incentive_paise ?? 0,
      otherDeductionPaise: item?.other_deduction_paise ?? 0,
      // PF is a fixed monthly amount on the employee; it is zero while PF is switched off.
      pfDeductionPaise: employee.pf_enabled === 1 ? employee.pf_deduction_paise : 0,
    };

    const result = finalized && item?.frozen_json ? JSON.parse(item.frozen_json) : calcPayroll(input);

    return {
      employee: {
        id: employee.id,
        empCode: employee.emp_code,
        name: employee.name,
        designation: employee.designation,
        status: employee.status,
        joinedOn: employee.joined_on,
        leftOn: employee.left_on ?? null,
        pfEnabled: employee.pf_enabled === 1,
        pfNumber: employee.pf_number ?? '',
      },
      itemId: item?.id ?? null,
      note: item?.adjustment_note ?? '',
      input,
      result,
    };
  });

  return {
    month,
    daysInMonth: dates.length,
    status: run.status,
    finalized,
    payDate: run.pay_date ?? null,
    settings,
    rows,
    unmarkedTotal: rows.reduce((sum, row) => sum + row.input.unmarkedDays, 0),
    negativeTotal: rows.filter((row) => row.result.netPaise < 0).length,
    totals: sumTotals(rows),
  };
}

/** Column sums for the summary cards. Pure addition of already-calculated results. */
function sumTotals(rows) {
  const total = { earningsPaise: 0, deductionsPaise: 0, netPaise: 0, pfPaise: 0, bonusPaise: 0 };
  for (const { result } of rows) {
    total.earningsPaise += result.totalEarningsPaise;
    total.deductionsPaise += result.totalDeductionsPaise;
    total.netPaise += result.netPaise;
    total.pfPaise += result.pfDeductionPaise ?? 0;
    total.bonusPaise += (result.bonusPaise ?? 0) + (result.incentivePaise ?? 0);
  }
  return total;
}

/**
 * One employee's row for the full-page editor, with the neighbours for "previous / next"
 * and the month's attendance day by day (read-only calendar on the editor page).
 */
export function buildPayrollEmployee(db, month, employeeId) {
  const payroll = buildPayrollMonth(db, month);
  const index = payroll.rows.findIndex((row) => row.employee.id === employeeId);
  if (index === -1) return null;

  const records = attendanceForMonth(db, month).get(employeeId) ?? new Map();
  const days = monthDates(month).map((date) => {
    const record = records.get(date);
    return {
      date,
      day: Number(date.slice(8, 10)),
      weekday: dayOfWeek(date),
      weeklyOff: isWeeklyOff(date, payroll.settings.weeklyOffDay),
      status: record?.status ?? '',
      otHalfUnits: record?.ot_half_units ?? 0,
    };
  });

  return {
    payroll,
    row: payroll.rows[index],
    position: index + 1,
    previous: payroll.rows[index - 1]?.employee ?? null,
    next: payroll.rows[index + 1]?.employee ?? null,
    days,
  };
}

/** Today's month, used as the default selection. */
export function currentPayrollMonth(now = new Date()) {
  return monthOf(todayIso(now));
}

/* ------------------------------------------------------------------ */
/* adjustments, finalize, unlock (PAYROLL.md §6)                       */
/* ------------------------------------------------------------------ */

function parseAmount(raw, label) {
  const text = String(raw ?? '').trim();
  if (!text) return 0;
  try {
    return parseRupeesToPaise(text);
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new PayrollError(`${label}: ${error.message}`);
    }
    throw error;
  }
}

function normaliseNote(raw) {
  const note = String(raw ?? '').trim();
  if (note.length > 200) throw new PayrollError('The note must be 200 characters or fewer.');
  return note;
}

function eligibleEmployee(db, month, employeeId) {
  const monthEnd = `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;
  return (
    db
      .prepare(
        `SELECT id, emp_code, name FROM employees
         WHERE id = ?
           AND (joined_on IS NULL OR joined_on <= ?)
           AND (COALESCE(left_on, substr(archived_at, 1, 10)) IS NULL
                OR COALESCE(left_on, substr(archived_at, 1, 10)) >= ?)`,
      )
      .get(employeeId, monthEnd, `${month}-01`) ?? null
  );
}

/**
 * Bonus / incentive / other deduction for one employee. While the month is a draft these
 * values are recalculated with attendance on every view. The route validates the ids and
 * permission; this function re-validates the employee against the month (SECURITY.md §2 B-01).
 */
export function updateAdjustment(db, actor, month, employeeId, body = {}, ip = null) {
  if (!isValidMonth(month)) throw new PayrollError('Enter a valid month (YYYY-MM).');
  const run = ensureRun(db, month);
  if (run.status === 'finalized') {
    throw new PayrollError('This month is finalized. Ask the Director to unlock it before adjusting pay.', 409);
  }

  const employee = eligibleEmployee(db, month, employeeId);
  if (!employee) throw new PayrollError('That employee is not part of this month’s payroll.', 404);

  const bonusPaise = parseAmount(body.bonus, 'Bonus');
  const incentivePaise = parseAmount(body.incentive, 'Incentive');
  const otherDeductionPaise = parseAmount(body.other_deduction, 'Other deduction');
  const note = normaliseNote(body.note);

  db.prepare(
    `INSERT INTO payroll_items
       (run_id, employee_id, bonus_paise, incentive_paise, other_deduction_paise, adjustment_note, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (run_id, employee_id) DO UPDATE SET
       bonus_paise = excluded.bonus_paise,
       incentive_paise = excluded.incentive_paise,
       other_deduction_paise = excluded.other_deduction_paise,
       adjustment_note = excluded.adjustment_note,
       updated_by = excluded.updated_by,
       updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`,
  ).run(run.id, employee.id, bonusPaise, incentivePaise, otherDeductionPaise, note, actor.id);

  writeAudit(db, {
    actor,
    action: 'payroll.adjust',
    entity: 'payroll',
    entityId: `${month}:${employee.emp_code}`,
    detail: `${month} ${employee.emp_code}: bonus ${bonusPaise} paise, incentive ${incentivePaise} paise, other deduction ${otherDeductionPaise} paise`,
    ip,
  });

  return { employee, bonusPaise, incentivePaise, otherDeductionPaise, note };
}

/**
 * Finalize: refused while any working day is unmarked or any net is negative, then freezes
 * every calculated result into payroll_items.frozen_json.
 */
/**
 * The pay date is the day the salary is actually paid, recorded when the Director approves the month
 * (usually the 14th, 15th or 17th of the following month). Blank means today.
 */
export function resolvePayDate(month, raw, today = todayIso()) {
  const value = String(raw ?? '').trim() || today;
  if (!isValidIsoDate(value)) throw new PayrollError('Enter a valid pay date (YYYY-MM-DD).');
  if (monthOf(value) < month) throw new PayrollError('The pay date cannot be before the payroll month.');
  if (monthOf(value) > addMonths(month, 3)) throw new PayrollError('The pay date is too far after the payroll month.');
  return value;
}

export function finalizeMonth(db, actor, month, ip = null, { payDate = '' } = {}) {
  if (!isValidMonth(month)) throw new PayrollError('Enter a valid month (YYYY-MM).');
  const run = ensureRun(db, month);
  if (run.status === 'finalized') throw new PayrollError('This month is already finalized.', 409);
  const resolvedPayDate = resolvePayDate(month, payDate);

  const payroll = buildPayrollMonth(db, month);
  if (payroll.unmarkedTotal > 0) {
    throw new PayrollError(
      `Cannot finalize: ${payroll.unmarkedTotal} working day(s) still have no attendance. ` +
        'Mark them in the monthly attendance page first.',
      409,
    );
  }
  if (payroll.negativeTotal > 0) {
    throw new PayrollError(
      'Cannot finalize: at least one employee has a negative net pay. Fix the adjustments first.',
      409,
    );
  }

  const review = buildPayrollReview(db, month);
  if (review.counts.notVerified > 0) {
    throw new PayrollError(
      'Cannot finalize: ' + review.counts.notVerified + ' employee(s) are not verified in the Payroll review ' +
        '(or changed after they were verified). Open the review and verify them first.',
      409,
    );
  }

  return db.transaction(() => {
    const upsert = db.prepare(
      `INSERT INTO payroll_items (run_id, employee_id, frozen_json, updated_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (run_id, employee_id) DO UPDATE SET
         frozen_json = excluded.frozen_json,
         updated_by = excluded.updated_by,
         updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`,
    );
    for (const row of payroll.rows) {
      upsert.run(run.id, row.employee.id, JSON.stringify(row.result), actor.id);
    }

    db.prepare(
      `UPDATE payroll_runs
       SET status = 'finalized', finalized_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), finalized_by = ?,
           pay_date = ?
       WHERE id = ?`,
    ).run(actor.id, resolvedPayDate, run.id);

    writeAudit(db, {
      actor,
      action: 'payroll.finalize',
      entity: 'payroll',
      entityId: month,
      detail: `${month} finalized for ${payroll.rows.length} employee(s), pay date ${resolvedPayDate}`,
      ip,
    });

    return payroll.rows.length;
  })();
}

/** Unlock (Owner only at the route): back to draft, frozen values cleared, reason audited. */
export function unlockMonth(db, actor, month, reason, ip = null) {
  if (!isValidMonth(month)) throw new PayrollError('Enter a valid month (YYYY-MM).');
  const run = getRun(db, month);
  if (!run) throw new PayrollError('That month has no payroll run.', 404);
  if (run.status !== 'finalized') throw new PayrollError('That month is not finalized.', 409);

  const why = String(reason ?? '').trim();
  if (why.length < 3) throw new PayrollError('Enter a reason for unlocking (at least 3 characters).');
  if (why.length > 200) throw new PayrollError('The reason must be 200 characters or fewer.');

  db.transaction(() => {
    db.prepare("UPDATE payroll_items SET frozen_json = NULL WHERE run_id = ?").run(run.id);
    db.prepare(
      `UPDATE payroll_runs
       SET status = 'draft', finalized_at = NULL, finalized_by = NULL, pay_date = NULL
       WHERE id = ?`,
    ).run(run.id);

    writeAudit(db, {
      actor,
      action: 'payroll.unlock',
      entity: 'payroll',
      entityId: month,
      detail: `${month} unlocked: ${why}`,
      ip,
    });
  })();

  return true;
}

/* ------------------------------------------------------------------ */
/* payroll review: automatic checks + a per-employee "verified" tick   */
/* ------------------------------------------------------------------ */

const NET_JUMP_PERCENT = 20;

function normalName(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function flag(level, code, text) {
  return { level, code, text };
}

/**
 * Cross-checks one month before it is approved. Reading only: nothing is written. Levels:
 * error = must be fixed first (cannot be verified), warn = needs a written reason to verify,
 * info = shown for awareness.
 */
export function buildPayrollReview(db, month) {
  const payroll = buildPayrollMonth(db, month);
  const run = getRun(db, month);
  const ids = payroll.rows.map((row) => row.employee.id);

  const details = new Map();
  if (ids.length > 0) {
    for (const row of db
      .prepare(
        'SELECT id, name, mobile, pf_number, pf_enabled, aadhaar_hash FROM employees WHERE id IN (' +
          ids.map(() => '?').join(',') + ')',
      )
      .all(...ids)) {
      details.set(row.id, row);
    }
  }

  // Duplicate people: the same name, mobile, PF number or Aadhaar on more than one payroll row.
  const keyGroups = new Map();
  const addKey = (kind, value, row) => {
    if (!value) return;
    const key = kind + '|' + value;
    if (!keyGroups.has(key)) keyGroups.set(key, { kind, rows: [] });
    keyGroups.get(key).rows.push(row);
  };
  for (const row of payroll.rows) {
    const d = details.get(row.employee.id);
    addKey('name', normalName(d?.name), row);
    addKey('mobile', d?.mobile, row);
    addKey('PF number', d?.pf_enabled === 1 ? d.pf_number : '', row);
    addKey('Aadhaar', d?.aadhaar_hash, row);
  }
  const duplicates = [...keyGroups.values()]
    .filter((group) => group.rows.length > 1)
    .map((group) => ({
      kind: group.kind,
      codes: group.rows.map((row) => row.employee.empCode),
      names: group.rows.map((row) => row.employee.name),
    }));
  const dupFlagsByEmployee = new Map();
  for (const group of keyGroups.values()) {
    if (group.rows.length < 2) continue;
    for (const row of group.rows) {
      const others = group.rows.filter((other) => other !== row).map((other) => other.employee.empCode);
      if (!dupFlagsByEmployee.has(row.employee.id)) dupFlagsByEmployee.set(row.employee.id, []);
      dupFlagsByEmployee
        .get(row.employee.id)
        .push(flag('warn', 'DUPLICATE', 'Same ' + group.kind + ' as ' + others.join(', ') + ' (possible duplicate entry)'));
    }
  }

  // Issued payslips per employee for this month.
  const payslipCounts = new Map();
  if (run) {
    for (const row of db
      .prepare(
        'SELECT i.employee_id, COUNT(*) AS n FROM payslips p JOIN payroll_items i ON i.id = p.item_id ' +
          'WHERE i.run_id = ? GROUP BY i.employee_id',
      )
      .all(run.id)) {
      payslipCounts.set(row.employee_id, row.n);
    }
  }

  // Last month, for the "net pay jumped" check.
  const previous = buildPayrollMonth(db, addMonths(month, -1));
  const previousNet = new Map(previous.rows.map((row) => [row.employee.id, row.result.netPaise]));

  // Work on days that are already paid (weekly off, paid holiday) must be overtime.
  const attendance = attendanceForMonth(db, month);
  const dates = monthDates(month);
  const holidayCount = new Map();
  for (const records of attendance.values()) {
    for (const [date, record] of records) {
      if (record.status === 'holiday') holidayCount.set(date, (holidayCount.get(date) ?? 0) + 1);
    }
  }
  const holidayDates = new Set(
    dates.filter((date) => (holidayCount.get(date) ?? 0) >= Math.max(1, Math.ceil(payroll.rows.length / 2))),
  );

  const verifications = new Map();
  if (run) {
    for (const row of db
      .prepare(
        'SELECT v.employee_id, v.net_paise, v.verified_at, v.note, u.full_name FROM payroll_verifications v ' +
          'JOIN users u ON u.id = v.verified_by WHERE v.run_id = ?',
      )
      .all(run.id)) {
      verifications.set(row.employee_id, row);
    }
  }

  const rows = payroll.rows.map((row) => {
    const result = row.result;
    const flags = [...(dupFlagsByEmployee.get(row.employee.id) ?? [])];

    if (result.basicPaise <= 0) flags.push(flag('error', 'ZERO_BASIC', 'Basic salary is not set'));
    if (result.netPaise < 0) flags.push(flag('error', 'NEGATIVE_NET', 'Net pay is negative'));
    else if (result.netPaise === 0 && result.basicPaise > 0) flags.push(flag('warn', 'ZERO_NET', 'Net pay is zero'));
    if (row.input.unmarkedDays > 0) {
      flags.push(flag('error', 'UNMARKED', row.input.unmarkedDays + ' working day(s) have no attendance'));
    }

    const before = previousNet.get(row.employee.id);
    if (before > 0 && Math.abs(result.netPaise - before) * 100 > before * NET_JUMP_PERCENT) {
      flags.push(flag('warn', 'NET_JUMP', 'Net pay differs by more than ' + NET_JUMP_PERCENT + '% from last month'));
    }

    const records = attendance.get(row.employee.id);
    let offDay = 0;
    let holiday = 0;
    let extraOff = 0;
    for (const [date, record] of records ?? []) {
      if (record.status === 'weekly_off' && !isWeeklyOff(date, payroll.settings.weeklyOffDay)) extraOff += 1;
      if (record.status === 'present' && record.ot_half_units === 0) {
        if (isWeeklyOff(date, payroll.settings.weeklyOffDay)) offDay += 1;
        else if (holidayDates.has(date)) holiday += 1;
      }
    }
    if (offDay > 0) {
      flags.push(flag('warn', 'WORKED_OFF_DAY', 'Present on ' + offDay + ' weekly-off day(s) without overtime: that work is not paid extra'));
    }
    if (holiday > 0) {
      flags.push(flag('warn', 'WORKED_HOLIDAY', 'Present on ' + holiday + ' paid-holiday day(s) without overtime: that work is not paid extra'));
    }

    if (extraOff > 0) {
      flags.push(flag('warn', 'EXTRA_WEEKLY_OFF', extraOff + ' weekly-off (W) day(s) outside the standard weekly off: they are paid, so check they are right'));
    }

    const slips = payslipCounts.get(row.employee.id) ?? 0;
    if (slips > 1) flags.push(flag('info', 'MULTI_PAYSLIP', slips + ' payslip versions issued for this month'));

    const verification = verifications.get(row.employee.id) ?? null;
    let status = 'pending';
    if (verification) status = verification.net_paise === result.netPaise ? 'verified' : 'stale';

    const hasError = flags.some((item) => item.level === 'error');
    const hasWarn = flags.some((item) => item.level === 'warn');
    return { ...row, flags, status, verification, hasError, hasWarn };
  });

  const counts = {
    total: rows.length,
    verified: rows.filter((row) => row.status === 'verified').length,
    stale: rows.filter((row) => row.status === 'stale').length,
    errors: rows.filter((row) => row.hasError).length,
    warnings: rows.filter((row) => row.hasWarn && !row.hasError).length,
  };
  counts.notVerified = counts.total - counts.verified;

  return { payroll, rows, duplicates, counts, allVerified: counts.notVerified === 0, netJumpPercent: NET_JUMP_PERCENT };
}

/**
 * Ticks employees as verified against the registry. A row with an error cannot be verified; a row with
 * a warning needs a written reason. The tick remembers the net pay it checked, so any later change to
 * that pay makes it stale again.
 */
export function verifyEmployees(db, actor, month, { employeeIds, note = '' }, ip = null) {
  if (!isValidMonth(month)) throw new PayrollError('Enter a valid month (YYYY-MM).');
  const existingRun = getRun(db, month);
  if (existingRun?.status === 'finalized') throw new PayrollError('This month is finalized.', 409);
  if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
    throw new PayrollError('Select at least one employee to verify.');
  }

  const cleanNote = String(note ?? '').trim();
  if (cleanNote.length > 200) throw new PayrollError('The note must be 200 characters or fewer.');

  const review = buildPayrollReview(db, month);
  const byId = new Map(review.rows.map((row) => [row.employee.id, row]));
  const chosen = [];
  for (const id of new Set(employeeIds)) {
    const row = byId.get(id);
    if (!row) throw new PayrollError('That employee is not part of this month’s payroll.', 404);
    if (row.hasError) {
      throw new PayrollError(row.employee.name + ' has a problem that must be fixed first: ' + row.flags.find((f) => f.level === 'error').text + '.');
    }
    if (row.hasWarn && cleanNote.length < 3) {
      throw new PayrollError(row.employee.name + ' has a warning. Enter a reason (at least 3 characters) to verify anyway.');
    }
    chosen.push(row);
  }

  const run = ensureRun(db, month);
  db.transaction(() => {
    const upsert = db.prepare(
      'INSERT INTO payroll_verifications (run_id, employee_id, net_paise, verified_by, note) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (run_id, employee_id) DO UPDATE SET net_paise = excluded.net_paise, verified_by = excluded.verified_by, ' +
        "verified_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), note = excluded.note",
    );
    for (const row of chosen) upsert.run(run.id, row.employee.id, row.result.netPaise, actor.id, cleanNote || null);
    writeAudit(db, {
      actor,
      action: 'payroll.verify',
      entity: 'payroll',
      entityId: month,
      detail: month + ' verified ' + chosen.map((row) => row.employee.empCode).join(', ') + (cleanNote ? ' (' + cleanNote + ')' : ''),
      ip,
    });
  })();
  return chosen.length;
}

export function clearVerification(db, actor, month, employeeId, ip = null) {
  const run = getRun(db, month);
  if (!run) return false;
  if (run.status === 'finalized') throw new PayrollError('This month is finalized.', 409);
  const removed = db
    .prepare('DELETE FROM payroll_verifications WHERE run_id = ? AND employee_id = ?')
    .run(run.id, employeeId).changes;
  if (removed > 0) {
    writeAudit(db, {
      actor,
      action: 'payroll.verify',
      entity: 'payroll',
      entityId: month,
      detail: month + ' verification removed for employee ' + employeeId,
      ip,
    });
  }
  return removed > 0;
}

/**
 * The Edit-all screen: bonus, incentive, other deduction and note for every employee at once, saved in
 * one transaction. A row nobody touched (all zero, no note, no existing record) is not stored. Any
 * invalid amount rejects the whole save and names the employee.
 */
export function updateAdjustmentsBulk(db, actor, month, rows, ip = null) {
  if (!isValidMonth(month)) throw new PayrollError('Enter a valid month (YYYY-MM).');
  const existingRun = getRun(db, month);
  if (existingRun?.status === 'finalized') {
    throw new PayrollError('This month is finalized. Ask the Director to unlock it before adjusting pay.', 409);
  }
  if (!Array.isArray(rows) || rows.length === 0) throw new PayrollError('Nothing to save.');

  const parsed = [];
  for (const row of rows) {
    const employee = eligibleEmployee(db, month, row.employeeId);
    if (!employee) throw new PayrollError('One of the employees is not part of this month’s payroll.', 404);
    const label = employee.name;
    const wrap = (field, raw) => {
      try {
        return parseAmount(raw, label + ' · ' + field);
      } catch (error) {
        if (error instanceof PayrollError) throw error;
        throw error;
      }
    };
    parsed.push({
      employee,
      bonus: wrap('Bonus', row.bonus),
      incentive: wrap('Incentive', row.incentive),
      other: wrap('Other deduction', row.other),
      note: normaliseNote(row.note),
    });
  }

  const run = ensureRun(db, month);
  return db.transaction(() => {
    const current = new Map(
      db
        .prepare('SELECT employee_id, bonus_paise, incentive_paise, other_deduction_paise, adjustment_note FROM payroll_items WHERE run_id = ?')
        .all(run.id)
        .map((item) => [item.employee_id, item]),
    );
    const upsert = db.prepare(
      'INSERT INTO payroll_items (run_id, employee_id, bonus_paise, incentive_paise, other_deduction_paise, adjustment_note, updated_by) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, employee_id) DO UPDATE SET bonus_paise = excluded.bonus_paise, ' +
        'incentive_paise = excluded.incentive_paise, other_deduction_paise = excluded.other_deduction_paise, ' +
        "adjustment_note = excluded.adjustment_note, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')",
    );
    const changed = [];
    for (const item of parsed) {
      const before = current.get(item.employee.id);
      const same =
        before &&
        before.bonus_paise === item.bonus &&
        before.incentive_paise === item.incentive &&
        before.other_deduction_paise === item.other &&
        (before.adjustment_note ?? '') === item.note;
      const empty = item.bonus === 0 && item.incentive === 0 && item.other === 0 && item.note === '';
      if (same || (!before && empty)) continue;
      upsert.run(run.id, item.employee.id, item.bonus, item.incentive, item.other, item.note, actor.id);
      changed.push(item.employee.emp_code);
    }
    writeAudit(db, {
      actor,
      action: 'payroll.adjust',
      entity: 'payroll',
      entityId: month,
      detail: month + ' bulk edit: ' + (changed.length ? changed.join(', ') : 'no changes'),
      ip,
    });
    return changed.length;
  })();
}
