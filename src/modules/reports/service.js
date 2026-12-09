import { currentMonth, dateLabel, isValidIsoDate, isValidMonth, monthLabel, todayIso } from '../../lib/dates.js';
import { paiseToRupees } from '../../lib/money.js';
import { getDaySheet, getMonthlyMatrix, optionLabel, parseOption } from '../attendance/service.js';
import { buildPayrollMonth } from '../payroll/service.js';

export class ReportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReportError';
    this.statusCode = 400;
  }
}

/** `needs` is the permission that must also be held for the report's data. */
export const REPORT_TYPES = Object.freeze([
  { key: 'daily', label: 'Daily attendance', period: 'date', needs: 'attendance:view' },
  { key: 'monthly', label: 'Monthly attendance', period: 'month', needs: 'attendance:view' },
  { key: 'payroll', label: 'Payroll register', period: 'month', needs: 'payroll:view' },
  { key: 'pf', label: 'PF statement', period: 'month', needs: 'payroll:view' },
]);


function money(paise) {
  return paiseToRupees(paise);
}

function dailyReport(db, date) {
  const sheet = getDaySheet(db, date);
  const counts = { present: 0, leave: 0, half: 0, holiday: 0, weekOff: 0, unmarked: 0 };
  const rows = sheet.rows.map((row) => {
    const parsed = parseOption(row.option) ?? { main: '', sub: '' };
    const status = parsed.main ? optionLabel(row.option) : sheet.weeklyOff ? 'Weekly off' : 'Not marked';
    if (parsed.main === 'present' && parsed.sub === 'half_day') counts.half += 1;
    else if (parsed.main === 'present') counts.present += 1;
    else if (parsed.main === 'leave') counts.leave += 1;
    else if (parsed.main === 'holiday') counts.holiday += 1;
    else if (parsed.main === 'weekly_off' || (parsed.main === '' && sheet.weeklyOff)) counts.weekOff += 1;
    else counts.unmarked += 1;
    return [row.empCode, row.name, row.designation, status];
  });
  return {
    title: `Daily attendance · ${dateLabel(date)}`,
    summary: `${counts.present} present · ${counts.half} half day · ${counts.leave} on leave · ${counts.holiday} paid holiday · ${counts.weekOff} weekly off · ${counts.unmarked} not marked`,
    columns: [
      { label: 'Employee ID' },
      { label: 'Name' },
      { label: 'Designation' },
      { label: 'Status' },
    ],
    rows,
    totals: null,
  };
}

function monthlyReport(db, month) {
  const matrix = getMonthlyMatrix(db, month);
  const rows = matrix.rows.map((row) => [
    row.empCode,
    row.name,
    String(row.totals.presentDays),
    String(row.totals.halfDays),
    String(row.totals.leaveDays),
    String(row.totals.holidayDays),
    row.totals.otDaysText,
    String(row.cells.filter((cell) => cell.kind === 'unmarked').length),
  ]);
  return {
    title: `Monthly attendance · ${monthLabel(month)}`,
    summary: matrix.finalized ? 'Month is finalized.' : 'Month is still open for changes.',
    columns: [
      { label: 'Employee ID' },
      { label: 'Name' },
      { label: 'Present days', num: true },
      { label: 'Half days', num: true },
      { label: 'Leave days', num: true },
      { label: 'Paid holidays', num: true },
      { label: 'Overtime days', num: true },
      { label: 'Not marked', num: true },
    ],
    rows,
    totals: null,
  };
}

function payrollReport(db, month) {
  const payroll = buildPayrollMonth(db, month);
  const rows = payroll.rows.map(({ employee, result }) => [
    employee.empCode,
    employee.name,
    money(result.basicPaise),
    result.workedDaysText,
    String(result.leaveDays),
    money(result.totalEarningsPaise),
    money(result.totalDeductionsPaise),
    money(result.pfDeductionPaise ?? 0),
    money(result.netPaise),
  ]);
  const t = payroll.totals;
  return {
    title: `Payroll register · ${monthLabel(month)}`,
    summary: payroll.finalized ? 'Finalized figures.' : 'Draft figures: they change until the month is finalized.',
    columns: [
      { label: 'Employee ID' },
      { label: 'Name' },
      { label: 'Basic (Rs)', num: true },
      { label: 'Days worked', num: true },
      { label: 'Leave days', num: true },
      { label: 'Earnings (Rs)', num: true },
      { label: 'Deductions (Rs)', num: true },
      { label: 'PF (Rs)', num: true },
      { label: 'Net pay (Rs)', num: true },
    ],
    rows,
    totals: ['', 'Total', '', '', '', money(t.earningsPaise), money(t.deductionsPaise), money(t.pfPaise), money(t.netPaise)],
  };
}

function pfReport(db, month) {
  const payroll = buildPayrollMonth(db, month);
  let total = 0;
  const rows = payroll.rows
    .filter(({ result }) => (result.pfDeductionPaise ?? 0) > 0)
    .map(({ employee, result }) => {
      total += result.pfDeductionPaise;
      return [employee.empCode, employee.name, employee.pfNumber || '', money(result.basicPaise), money(result.pfDeductionPaise)];
    });
  return {
    title: `PF statement · ${monthLabel(month)}`,
    summary: `${rows.length} employee(s) with PF.`,
    columns: [
      { label: 'Employee ID' },
      { label: 'Name' },
      { label: 'PF number' },
      { label: 'Basic (Rs)', num: true },
      { label: 'PF deduction (Rs)', num: true },
    ],
    rows,
    totals: ['', 'Total', '', '', money(total)],
  };
}

/** Picks the report and validates the period (a date, or a YYYY-MM month). */
export function buildReport(db, type, rawPeriod) {
  const definition = REPORT_TYPES.find((item) => item.key === type);
  if (!definition) throw new ReportError('Choose a report.');

  const fallback = definition.period === 'date' ? todayIso() : currentMonth();
  const period = String(rawPeriod ?? '').trim() || fallback;
  if (definition.period === 'date' && !isValidIsoDate(period)) throw new ReportError('Enter a valid date.');
  if (definition.period === 'month' && !isValidMonth(period)) throw new ReportError('Enter a valid month.');

  const builders = { daily: dailyReport, monthly: monthlyReport, payroll: payrollReport, pf: pfReport };
  return { definition, period, report: builders[type](db, period) };
}

/**
 * CSV text. Cells that start with = + - @ are prefixed with an apostrophe so a spreadsheet never
 * treats employee-entered text as a formula.
 */
export function toCsv(report) {
  const cell = (value) => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [report.columns.map((column) => cell(column.label)).join(',')];
  for (const row of report.rows) lines.push(row.map(cell).join(','));
  if (report.totals) lines.push(report.totals.map(cell).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}
