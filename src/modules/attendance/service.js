import {
  dateLabel,
  dayOfWeek,
  isWeeklyOff,
  isValidIsoDate,
  isValidMonth,
  monthDates,
  monthOf,
  weekdayShort,
} from '../../lib/dates.js';
import { writeAudit } from '../audit/service.js';

export class AttendanceError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'AttendanceError';
    this.statusCode = statusCode;
  }
}

/**
 * Attendance = a MAIN entry marked in the morning (P present, L leave, D paid holiday, W weekly off)
 * plus an optional SUB-entry added later without replacing it (H half-day leave, OH / OF overtime).
 * Stored in the existing columns (Director decision 2026-11-17):
 *   P + H  -> status 'half_day'              P + OH / OF -> 'present' with ot_half_units 1 / 2
 *   D + OH / OF -> 'holiday' with units      W + OH / OF -> 'weekly_off' with units
 * An "option" is the text form of one combination, e.g. 'present', 'ot_half' (= P + OH),
 * 'holiday+ot_full' (= D + OF), 'weekly_off'. '' means nothing is marked.
 */
export const MAIN_ENTRIES = Object.freeze({
  present: Object.freeze({ code: 'P', label: 'Present' }),
  leave: Object.freeze({ code: 'L', label: 'Leave' }),
  holiday: Object.freeze({ code: 'D', label: 'Paid holiday' }),
  weekly_off: Object.freeze({ code: 'W', label: 'Weekly off' }),
});

export const SUB_ENTRIES = Object.freeze({
  half_day: Object.freeze({ code: 'H', label: 'Half-day leave', otHalfUnits: 0 }),
  ot_half: Object.freeze({ code: 'OH', label: 'Overtime half day', otHalfUnits: 1 }),
  ot_full: Object.freeze({ code: 'OF', label: 'Overtime full day', otHalfUnits: 2 }),
});

export const ADDON_VALUES = Object.freeze(Object.keys(SUB_ENTRIES));

// Which sub-entries each main entry accepts. A leave day takes none; work on a paid day (D or W)
// is overtime, so only OH / OF.
const SUBS_ALLOWED = Object.freeze({
  present: ['half_day', 'ot_half', 'ot_full'],
  leave: [],
  holiday: ['ot_half', 'ot_full'],
  weekly_off: ['ot_half', 'ot_full'],
});

/** { main, sub } for an option string, or null when it is not a valid combination. */
export function parseOption(option) {
  const text = String(option ?? '');
  if (text === '') return { main: '', sub: '' };
  if (ADDON_VALUES.includes(text)) return { main: 'present', sub: text }; // 'half_day', 'ot_half', 'ot_full'
  if (Object.hasOwn(MAIN_ENTRIES, text)) return { main: text, sub: '' };
  const [main, sub, extra] = text.split('+');
  if (extra === undefined && Object.hasOwn(SUBS_ALLOWED, main) && SUBS_ALLOWED[main].includes(sub)) {
    return { main, sub };
  }
  return null;
}

/** The option for a main entry and an optional sub-entry; null when the pair is not allowed. */
export function composeOption(main, sub = '') {
  const mainText = String(main ?? '');
  const subText = String(sub ?? '');
  if (mainText === '') return subText === '' ? '' : null;
  if (!Object.hasOwn(MAIN_ENTRIES, mainText)) return null;
  if (subText === '') return mainText;
  if (!SUBS_ALLOWED[mainText].includes(subText)) return null;
  return mainText === 'present' ? subText : mainText + '+' + subText;
}

export function optionToRecord(value) {
  const parsed = parseOption(value);
  if (!parsed || parsed.main === '') return null;
  if (parsed.main === 'present' && parsed.sub === 'half_day') return { status: 'half_day', otHalfUnits: 0 };
  return { status: parsed.main, otHalfUnits: parsed.sub ? SUB_ENTRIES[parsed.sub].otHalfUnits : 0 };
}

/** Inverse of optionToRecord, for pre-selecting the form from a stored row. */
export function recordToOption(status, otHalfUnits) {
  const subOf = (units) => (units === 2 ? 'ot_full' : units === 1 ? 'ot_half' : '');
  if (status === 'leave') return 'leave';
  if (status === 'half_day') return 'half_day';
  if (status === 'present') return composeOption('present', subOf(otHalfUnits));
  if (status === 'holiday' || status === 'weekly_off') return composeOption(status, subOf(otHalfUnits));
  return '';
}

/** "P + OH" style text for an option (screens, audit trail). */
export function optionShort(option) {
  const parsed = parseOption(option);
  if (!parsed || parsed.main === '') return '—';
  return MAIN_ENTRIES[parsed.main].code + (parsed.sub ? '+' + SUB_ENTRIES[parsed.sub].code : '');
}

export function optionLabel(option) {
  const parsed = parseOption(option);
  if (!parsed || parsed.main === '') return 'Not marked';
  return MAIN_ENTRIES[parsed.main].label + (parsed.sub ? ' + ' + SUB_ENTRIES[parsed.sub].label.toLowerCase() : '');
}

// Every valid option, for validation and for the reports.
export const ATTENDANCE_OPTIONS = Object.freeze(
  ['present', 'leave', 'half_day', 'ot_half', 'ot_full', 'holiday', 'holiday+ot_half', 'holiday+ot_full', 'weekly_off', 'weekly_off+ot_half', 'weekly_off+ot_full'].map(
    (value) => {
      const record = optionToRecord(value);
      return Object.freeze({ value, label: optionLabel(value), code: optionShort(value), status: record.status, otHalfUnits: record.otHalfUnits });
    },
  ),
);

export const OPTION_SHORT = new Proxy(
  {},
  { get: (_target, key) => optionShort(key === '' ? '' : String(key)) },
);

const SUB_KIND = Object.freeze({ half_day: 'half', ot_half: 'ot-half', ot_full: 'ot-full' });

/** The cell shown in the month grid and calendar for a stored record: main code, sub code, colour. */
function cellFor(status, otHalfUnits) {
  const option = recordToOption(status, otHalfUnits);
  const { main, sub } = parseOption(option) ?? { main: '', sub: '' };
  if (main === '') return { code: '—', main: '', sub: '', mainValue: '', subValue: '', kind: 'unmarked', option: '' };
  let kind = 'present';
  if (main === 'leave') kind = 'leave';
  else if (main === 'holiday') kind = 'holiday';
  else if (main === 'weekly_off') kind = 'weekly-off';
  else if (sub) kind = SUB_KIND[sub];
  const mainCode = MAIN_ENTRIES[main].code;
  const subCode = sub ? SUB_ENTRIES[sub].code : '';
  return { code: subCode ? mainCode + '+' + subCode : mainCode, main: mainCode, sub: subCode, mainValue: main, subValue: sub, kind, option };
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')";

export function readWeeklyOffDay(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'weekly_off_day'").get();
  const day = Number.parseInt(row?.value ?? '0', 10);
  return Number.isInteger(day) && day >= 0 && day <= 6 ? day : 0;
}

export function isMonthFinalized(db, month) {
  const run = db.prepare('SELECT status FROM payroll_runs WHERE month = ?').get(month);
  return run?.status === 'finalized';
}

/**
 * Employees to mark: active ones who are still working on or after `from` (a date). Someone who stopped
 * coming on 12 Nov appears up to the 12th and no longer after it.
 */
export function listActiveEmployees(db, { from = '' } = {}) {
  return db
    .prepare(
      "SELECT id, emp_code, name, designation FROM employees WHERE status = 'active' AND (left_on IS NULL OR left_on >= ?) ORDER BY emp_code",
    )
    .all(from)
    .map((row) => ({
      id: row.id,
      empCode: row.emp_code,
      name: row.name,
      designation: row.designation,
    }));
}

/** "ot_half" -> { main: 'present', plus: 'ot_half' }: the main entry plus its sub-entry. */
export function splitOption(option) {
  const parsed = parseOption(option) ?? { main: '', sub: '' };
  return { main: parsed.main, plus: parsed.sub };
}

function recordsForDate(db, date) {
  const rows = db
    .prepare('SELECT employee_id, status, ot_half_units FROM attendance WHERE work_date = ?')
    .all(date);
  return new Map(rows.map((row) => [row.employee_id, row]));
}

/**
 * One row per active employee for a date. `overrides` (Map id -> option) is used to
 * re-render a rejected POST without losing the user's choices.
 */
export function getDaySheet(db, date, { preselectAll = '', overrides = null } = {}) {
  const weeklyOffDay = readWeeklyOffDay(db);
  const existing = recordsForDate(db, date);

  const rows = listActiveEmployees(db, { from: date }).map((employee) => {
    const record = existing.get(employee.id);
    let option = record ? recordToOption(record.status, record.ot_half_units) : '';
    if (!record && preselectAll) option = preselectAll;
    if (overrides && overrides.has(employee.id)) option = overrides.get(employee.id);
    return { ...employee, option, ...splitOption(option) };
  });

  return {
    date,
    weeklyOff: isWeeklyOff(date, weeklyOffDay),
    rows,
  };
}

function halfUnitsText(units) {
  return `${Math.floor(units / 2)}${units % 2 === 1 ? '.5' : ''}`;
}

/** Employees × days matrix for one month, with W on unmarked weekly offs. */
export function getMonthlyMatrix(db, month) {
  const weeklyOffDay = readWeeklyOffDay(db);
  const dates = monthDates(month);
  const weeklyOffs = dates.map((date) => isWeeklyOff(date, weeklyOffDay));

  const records = db
    .prepare(
      `SELECT employee_id, work_date, status, ot_half_units
       FROM attendance WHERE work_date BETWEEN ? AND ?`,
    )
    .all(`${month}-01`, dates[dates.length - 1]);
  const byKey = new Map(
    records.map((row) => [`${row.employee_id}|${row.work_date}`, row]),
  );

  const rows = listActiveEmployees(db, { from: dates[0] }).map((employee) => {
    const totals = { presentDays: 0, leaveDays: 0, halfDays: 0, holidayDays: 0, otHalfUnits: 0 };

    const cells = dates.map((date, index) => {
      const record = byKey.get(`${employee.id}|${date}`);
      if (!record) {
        return weeklyOffs[index]
          ? { code: 'W', main: 'W', sub: '', mainValue: '', subValue: '', kind: 'weekly-off', option: '' }
          : { code: '—', main: '', sub: '', mainValue: '', subValue: '', kind: 'unmarked', option: '' };
      }

      if (record.status === 'present') totals.presentDays += 1;
      else if (record.status === 'leave') totals.leaveDays += 1;
      else if (record.status === 'half_day') totals.halfDays += 1;
      else if (record.status === 'holiday') totals.holidayDays += 1;
      totals.otHalfUnits += record.ot_half_units;

      return cellFor(record.status, record.ot_half_units);
    });

    return {
      ...employee,
      cells,
      totals: { ...totals, otDaysText: halfUnitsText(totals.otHalfUnits) },
    };
  });

  return {
    month,
    columns: dates.map((date) => ({
      date,
      day: Number(date.slice(8, 10)),
      weekday: weekdayShort(date),
      weeklyOff: isWeeklyOff(date, weeklyOffDay),
    })),
    rows,
    finalized: isMonthFinalized(db, month),
  };
}

/* ------------------------------------------------------------------ */
/* month overview (all employees) and employee calendar                */
/* ------------------------------------------------------------------ */

const KIND_LABEL = {
  present: 'Present',
  leave: 'Leave',
  half: 'Half day',
  'ot-half': 'Overtime half',
  'ot-full': 'Overtime full',
  'weekly-off': 'Weekly off',
  holiday: 'Paid holiday',
  unmarked: 'Not marked',
};

/** Totals shown above the overview: how complete is this month's attendance? */
function summariseMatrix(rows, columns) {
  let unmarkedWorkingDays = 0;
  let leaveDays = 0;
  let halfDays = 0;
  let otHalfUnits = 0;
  const dayTotals = columns.map(() => ({ present: 0, leave: 0, half: 0, holiday: 0, unmarked: 0 }));

  for (const row of rows) {
    leaveDays += row.totals.leaveDays;
    halfDays += row.totals.halfDays;
    otHalfUnits += row.totals.otHalfUnits;
    row.cells.forEach((cell, index) => {
      const bucket = dayTotals[index];
      if (cell.kind === 'unmarked') {
        unmarkedWorkingDays += 1;
        bucket.unmarked += 1;
      } else if (cell.kind === 'leave') bucket.leave += 1;
      else if (cell.kind === 'half') bucket.half += 1;
      else if (cell.kind === 'holiday') bucket.holiday += 1;
      else if (cell.kind !== 'weekly-off') bucket.present += 1;
    });
  }
  return {
    unmarkedWorkingDays,
    leaveDays,
    halfDays,
    otDaysText: halfUnitsText(otHalfUnits),
    dayTotals,
  };
}

/** The monthly overview: the matrix, optional name filter, and completeness totals. */
export function getMonthOverview(db, month, { search = '' } = {}) {
  const matrix = getMonthlyMatrix(db, month);
  const term = String(search ?? '').trim().toLowerCase().slice(0, 60);
  const rows = term
    ? matrix.rows.filter(
        (row) => row.name.toLowerCase().includes(term) || row.empCode.toLowerCase().includes(term),
      )
    : matrix.rows;
  return { ...matrix, rows, summary: summariseMatrix(rows, matrix.columns), search: term };
}

function getEmployeeBasics(db, id) {
  const row = db
    .prepare('SELECT id, emp_code, name, designation, joined_on, left_on, status FROM employees WHERE id = ?')
    .get(id);
  if (!row) return null;
  return {
    id: row.id,
    empCode: row.emp_code,
    name: row.name,
    designation: row.designation,
    joinedOn: row.joined_on,
    leftOn: row.left_on ?? null,
    status: row.status,
  };
}

/**
 * Calendar for one employee and month: weeks start on Monday, so the Sunday weekly off sits in
 * the last column. `overrides` (Map date -> option) re-renders a rejected POST without losing edits.
 */
export function getEmployeeCalendar(db, month, employeeId, { overrides = null, today = null } = {}) {
  const employee = getEmployeeBasics(db, employeeId);
  if (!employee || employee.status !== 'active') return null;

  const weeklyOffDay = readWeeklyOffDay(db);
  const dates = monthDates(month);
  const records = db
    .prepare(
      `SELECT a.work_date, a.status, a.ot_half_units, a.sub_updated_at,
              m.full_name AS main_by, s.full_name AS sub_by
       FROM attendance a
       LEFT JOIN users m ON m.id = a.marked_by
       LEFT JOIN users s ON s.id = a.sub_marked_by
       WHERE a.employee_id = ? AND a.work_date BETWEEN ? AND ?`,
    )
    .all(employeeId, dates[0], dates[dates.length - 1]);
  const byDate = new Map(records.map((row) => [row.work_date, row]));

  const totals = { present: 0, leave: 0, half: 0, holiday: 0, otHalfUnits: 0, unmarked: 0, working: 0 };
  const days = dates.map((date) => {
    const record = byDate.get(date);
    let option = record ? recordToOption(record.status, record.ot_half_units) : '';
    if (overrides?.has(date)) option = overrides.get(date);

    const weeklyOff = isWeeklyOff(date, weeklyOffDay);
    const beforeJoin = Boolean(employee.joinedOn && date < employee.joinedOn);
    const afterLeft = Boolean(employee.leftOn && date > employee.leftOn);
    const inactive = beforeJoin || afterLeft;
    const stored = option ? optionToRecord(option) : null;
    const cell = stored
      ? cellFor(stored.status, stored.otHalfUnits)
      : { code: weeklyOff ? 'W' : '—', main: weeklyOff ? 'W' : '', sub: '', kind: weeklyOff ? 'weekly-off' : 'unmarked' };
    const parts = parseOption(option) ?? { main: '', sub: '' };
    const trail = record
      ? 'Marked by ' + (record.main_by ?? 'unknown') +
        (record.sub_by ? '; sub-entry by ' + record.sub_by + (record.sub_updated_at ? ' at ' + record.sub_updated_at.slice(11, 16) + ' UTC' : '') : '')
      : '';

    if (!inactive) {
      if (stored?.status === 'present') totals.present += 1;
      else if (stored?.status === 'leave') totals.leave += 1;
      else if (stored?.status === 'half_day') totals.half += 1;
      else if (stored?.status === 'holiday') totals.holiday += 1;
      totals.otHalfUnits += stored?.otHalfUnits ?? 0;
      if (!weeklyOff) totals.working += 1;
      if (!stored && !weeklyOff) totals.unmarked += 1;
    }

    return {
      date,
      day: Number(date.slice(8, 10)),
      option,
      mainValue: parts.main,
      subValue: parts.sub,
      code: cell.code,
      mainCode: cell.main,
      subCode: cell.sub,
      trail,
      kind: cell.kind,
      kindLabel: KIND_LABEL[cell.kind] ?? 'Not marked',
      weeklyOff,
      beforeJoin: inactive,
      inactiveReason: beforeJoin ? 'Before the joining date' : afterLeft ? 'After the last working day' : '',
      isToday: date === today,
    };
  });

  // Pad to whole Monday-first weeks.
  const leading = (dayOfWeek(dates[0]) + 6) % 7;
  const cells = [...Array(leading).fill(null), ...days];
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = [];
  for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7));

  const roster = listActiveEmployees(db, { from: dates[0] });
  const position = roster.findIndex((item) => item.id === employeeId);

  return {
    employee,
    month,
    weeks,
    days,
    totals: { ...totals, otDaysText: halfUnitsText(totals.otHalfUnits) },
    roster,
    previous: position > 0 ? roster[position - 1] : null,
    next: position >= 0 && position < roster.length - 1 ? roster[position + 1] : null,
    finalized: isMonthFinalized(db, month),
  };
}

/* ------------------------------------------------------------------ */
/* saving: one shared engine for the day sheet, employee calendar, month grid */
/* ------------------------------------------------------------------ */

/**
 * The weekly off is already paid, so on a weekly-off date the entries are: nothing, W, W + OH / OF
 * (worked, paid as overtime), or the older Present + OH / OF. Plain P, L, D and H are refused so
 * nobody works a Sunday unpaid by mistake. Entries unchanged from what is stored never block a save.
 */
function assertWeeklyOffRule(date, weeklyOffDay, option, previous) {
  if (!isWeeklyOff(date, weeklyOffDay) || option === '' || option === previous) return;
  const parsed = parseOption(option);
  if (parsed?.main === 'weekly_off') return;
  if (parsed?.main === 'present' && (parsed.sub === 'ot_half' || parsed.sub === 'ot_full')) return;
  throw new AttendanceError(
    dateLabel(date) +
      ' is the weekly off. Mark W, and add OH or OF if the employee worked (that work is paid as ' +
      'overtime). P, L, D and H are not allowed on that day.',
  );
}

function loadExisting(db, ids, dates) {
  const sorted = [...dates].sort();
  const rows = db
    .prepare(
      'SELECT employee_id, work_date, status, ot_half_units FROM attendance ' +
        'WHERE employee_id IN (' + ids.map(() => '?').join(',') + ') AND work_date BETWEEN ? AND ?',
    )
    .all(...ids, sorted[0], sorted[sorted.length - 1]);
  return new Map(
    rows.map((row) => [row.employee_id + '|' + row.work_date, recordToOption(row.status, row.ot_half_units)]),
  );
}

/** Refuses archived or unknown ids; returns id -> last working day (null while still working). */
function checkEmployeesActive(db, ids) {
  const found = db
    .prepare('SELECT id, status, left_on FROM employees WHERE id IN (' + ids.map(() => '?').join(',') + ')')
    .all(...ids);
  const active = found.filter((row) => row.status === 'active');
  if (ids.some((id) => !active.some((row) => row.id === id))) {
    throw new AttendanceError('One of the selected employees is archived or unknown.');
  }
  return new Map(active.map((row) => [row.id, row.left_on ?? null]));
}

function assertMonthOpen(db, month) {
  if (isMonthFinalized(db, month)) {
    throw new AttendanceError(
      'This month is finalized. Ask the Director to unlock it before editing attendance.',
      409,
    );
  }
}

/** Turns raw { employeeId, date, option } entries into validated ones; throws on any bad value. */
function normalizeEntries(entries, { inMonth = null } = {}) {
  return entries.map((entry) => {
    if (!Number.isSafeInteger(entry.employeeId) || entry.employeeId < 1) {
      throw new AttendanceError('One of the selected employees is not valid.');
    }
    if (!isValidIsoDate(entry.date) || (inMonth && monthOf(entry.date) !== inMonth)) {
      throw new AttendanceError('One of the submitted dates is not in this month.');
    }
    const option = String(entry.option ?? '');
    const record = option === '' ? null : optionToRecord(option);
    if (option !== '' && !record) {
      throw new AttendanceError('Choose a valid attendance option for every entry.');
    }
    return { employeeId: entry.employeeId, date: entry.date, option, record };
  });
}

/**
 * Applies already-validated entries inside the caller's transaction. Only entries that differ from
 * what is stored are written. When only the sub-entry changes, the main entry's "marked by" is left
 * untouched and the sub-entry author is recorded separately. Every real change comes back as
 * before -> after for the audit trail.
 */
function applyEntries(db, actor, entries, weeklyOffDay, labelFor, leftOn = new Map()) {
  const previous = loadExisting(
    db,
    [...new Set(entries.map((entry) => entry.employeeId))],
    entries.map((entry) => entry.date),
  );
  const stamp = new Date().toISOString().slice(0, 19) + 'Z';

  const upsert = db.prepare(
    'INSERT INTO attendance (employee_id, work_date, status, ot_half_units, marked_by, updated_at, sub_marked_by, sub_updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ' + NOW + ', ?, ?) ' +
      'ON CONFLICT (employee_id, work_date) DO UPDATE SET status = excluded.status, ' +
      'ot_half_units = excluded.ot_half_units, marked_by = excluded.marked_by, updated_at = excluded.updated_at, ' +
      'sub_marked_by = excluded.sub_marked_by, sub_updated_at = excluded.sub_updated_at',
  );
  const subOnly = db.prepare(
    'UPDATE attendance SET status = ?, ot_half_units = ?, sub_marked_by = ?, sub_updated_at = ? ' +
      'WHERE employee_id = ? AND work_date = ?',
  );
  const remove = db.prepare('DELETE FROM attendance WHERE employee_id = ? AND work_date = ?');

  const counts = { present: 0, leave: 0, halfDay: 0, holiday: 0, weeklyOff: 0, otHalfUnits: 0, cleared: 0, changed: 0 };
  const changes = [];

  for (const entry of entries) {
    const before = previous.get(entry.employeeId + '|' + entry.date) ?? '';
    assertWeeklyOffRule(entry.date, weeklyOffDay, entry.option, before);
    const lastDay = leftOn.get(entry.employeeId);
    if (lastDay && entry.date > lastDay && entry.option !== '' && entry.option !== before) {
      throw new AttendanceError(
        labelFor(entry) + ' stopped working on ' + dateLabel(lastDay) + '. Attendance after the last working day cannot be marked.',
      );
    }
    if (before === entry.option) continue;

    counts.changed += 1;
    changes.push(labelFor(entry) + ' ' + optionShort(before) + '→' + optionShort(entry.option));

    if (!entry.record) {
      remove.run(entry.employeeId, entry.date);
      counts.cleared += 1;
      continue;
    }

    const after = parseOption(entry.option);
    const was = parseOption(before);
    const subAuthor = after.sub ? actor.id : null;
    const subStamp = after.sub ? stamp : null;
    if (was && was.main !== '' && was.main === after.main) {
      subOnly.run(entry.record.status, entry.record.otHalfUnits, subAuthor, subStamp, entry.employeeId, entry.date);
    } else {
      upsert.run(entry.employeeId, entry.date, entry.record.status, entry.record.otHalfUnits, actor.id, subAuthor, subStamp);
    }

    counts.otHalfUnits += entry.record.otHalfUnits;
    if (entry.record.status === 'present') counts.present += 1;
    else if (entry.record.status === 'leave') counts.leave += 1;
    else if (entry.record.status === 'holiday') counts.holiday += 1;
    else if (entry.record.status === 'weekly_off') counts.weeklyOff += 1;
    else counts.halfDay += 1;
  }
  return { counts, changes };
}

function summaryText(counts, changes) {
  const shown = changes.slice(0, 25).join('; ');
  const more = changes.length > 25 ? '; …and ' + (changes.length - 25) + ' more' : '';
  return (
    counts.present + ' present (' + counts.otHalfUnits + ' OT half-units), ' + counts.leave + ' leave, ' +
    counts.halfDay + ' half day, ' + counts.holiday + ' holiday, ' + counts.weeklyOff + ' weekly off, ' + counts.cleared + ' cleared' +
    (changes.length > 0 ? ' | changes: ' + shown + more : ' | no changes')
  );
}

/**
 * Saves one employee's whole month in a single transaction (the calendar editor). A blank
 * option clears that day. Every date is checked to belong to the month.
 */
export function saveEmployeeMonth(db, actor, { employeeId, month, entries }, ip = null) {
  if (!isValidMonth(month)) throw new AttendanceError('Enter a valid month.');
  if (!(entries instanceof Map) || entries.size === 0) {
    throw new AttendanceError('No attendance was submitted.');
  }

  const employee = getEmployeeBasics(db, employeeId);
  if (!employee) throw new AttendanceError('Employee not found.', 404);
  if (employee.status !== 'active') throw new AttendanceError('That employee is archived.', 409);
  assertMonthOpen(db, month);

  const normalized = normalizeEntries(
    [...entries].map(([date, option]) => ({ employeeId, date, option })),
    { inMonth: month },
  );
  const weeklyOffDay = readWeeklyOffDay(db);

  return db.transaction(() => {
    const { counts, changes } = applyEntries(db, actor, normalized, weeklyOffDay, (entry) => employee.empCode + ' ' + entry.date.slice(8), new Map([[employee.id, employee.leftOn]]));
    writeAudit(db, {
      actor,
      action: 'attendance.save',
      entity: 'attendance',
      entityId: month + ':' + employee.empCode,
      detail: month + ' ' + employee.empCode + ': ' + summaryText(counts, changes),
      ip,
    });
    return counts;
  })();
}

/**
 * Saves a whole day in one transaction. A blank option deletes that employee's row
 * (the user explicitly marked them "not marked").
 */
export function saveAttendance(db, actor, { date, entries }, ip = null) {
  if (!isValidIsoDate(date)) throw new AttendanceError('Enter a valid date.');
  if (!(entries instanceof Map)) throw new AttendanceError('No attendance was submitted.');
  assertMonthOpen(db, monthOf(date));
  if (entries.size === 0) throw new AttendanceError('There are no employees to save attendance for.');

  const normalized = normalizeEntries([...entries].map(([employeeId, option]) => ({ employeeId, date, option })));
  const leftOn = checkEmployeesActive(db, [...new Set(normalized.map((entry) => entry.employeeId))]);
  const weeklyOffDay = readWeeklyOffDay(db);
  const codes = new Map(
    db
      .prepare('SELECT id, emp_code FROM employees WHERE id IN (' + [...entries.keys()].map(() => '?').join(',') + ')')
      .all(...entries.keys())
      .map((row) => [row.id, row.emp_code]),
  );

  return db.transaction(() => {
    const { counts, changes } = applyEntries(db, actor, normalized, weeklyOffDay, (entry) => codes.get(entry.employeeId), leftOn);
    writeAudit(db, {
      actor,
      action: 'attendance.save',
      entity: 'attendance',
      entityId: date,
      detail: date + ': ' + summaryText(counts, changes),
      ip,
    });
    return counts;
  })();
}

/**
 * Saves edits made in the month overview grid (edit mode): many employees and days in one
 * transaction. `entries` is an array of { employeeId, date, option }; a blank option clears the day.
 */
export function saveMonthGrid(db, actor, { month, entries }, ip = null) {
  if (!isValidMonth(month)) throw new AttendanceError('Enter a valid month.');
  if (!Array.isArray(entries) || entries.length === 0) throw new AttendanceError('Nothing was changed.');
  if (entries.length > 8000) throw new AttendanceError('Too many changes in one save.');
  assertMonthOpen(db, month);

  const normalized = normalizeEntries(entries, { inMonth: month });
  const ids = [...new Set(normalized.map((entry) => entry.employeeId))];
  const leftOn = checkEmployeesActive(db, ids);
  const weeklyOffDay = readWeeklyOffDay(db);
  const codes = new Map(
    db
      .prepare('SELECT id, emp_code FROM employees WHERE id IN (' + ids.map(() => '?').join(',') + ')')
      .all(...ids)
      .map((row) => [row.id, row.emp_code]),
  );

  return db.transaction(() => {
    const { counts, changes } = applyEntries(
      db,
      actor,
      normalized,
      weeklyOffDay,
      (entry) => codes.get(entry.employeeId) + ' ' + entry.date.slice(8),
      leftOn,
    );
    writeAudit(db, {
      actor,
      action: 'attendance.save',
      entity: 'attendance',
      entityId: month,
      detail: month + ' grid edit (' + ids.length + ' employee(s)): ' + summaryText(counts, changes),
      ip,
    });
    return { changed: counts.changed - counts.cleared, cleared: counts.cleared, employees: ids.length };
  })();
}
