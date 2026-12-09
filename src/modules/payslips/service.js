import { isValidMonth, monthLabel, timestampLabel } from '../../lib/dates.js';
import { amountInWords } from '../../lib/money.js';
import { writeAudit } from '../audit/service.js';
import {
  buildPayrollMonth,
  ensureRun,
  getRun,
} from '../payroll/service.js';

export class PayslipError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'PayslipError';
    this.statusCode = statusCode;
  }
}

/** Company header for the payslip (Settings, Phase 9). */
export function readCompany(db) {
  const rows = db
    .prepare("SELECT key, value FROM settings WHERE key IN ('company_name', 'company_address')")
    .all();
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return {
    name: values.get('company_name') || 'Company',
    address: values.get('company_address') || '',
  };
}

function ensureItem(db, runId, employeeId, actorId) {
  const existing = db
    .prepare('SELECT * FROM payroll_items WHERE run_id = ? AND employee_id = ?')
    .get(runId, employeeId);
  if (existing) return existing;

  db.prepare(
    'INSERT INTO payroll_items (run_id, employee_id, updated_by) VALUES (?, ?, ?)',
  ).run(runId, employeeId, actorId);
  return db
    .prepare('SELECT * FROM payroll_items WHERE run_id = ? AND employee_id = ?')
    .get(runId, employeeId);
}

/** Everything printed on the payslip — nothing is read from live tables afterwards. */
export function buildSnapshot({ row, payroll, company, payslipNo, version, generatedAt, actor }) {
  const result = row.result;
  return {
    payslipNo,
    version,
    month: payroll.month,
    monthText: monthLabel(payroll.month),
    generatedAt,
    generatedAtText: timestampLabel(generatedAt),
    generatedByName: actor.fullName,
    payDate: payroll.payDate ?? null,
    company: { name: company.name, address: company.address },
    employee: {
      name: row.employee.name,
      empCode: row.employee.empCode,
      designation: row.employee.designation,
      pfNumber: result.pfDeductionPaise > 0 ? row.employee.pfNumber || '' : '',
    },
    attendance: {
      daysInMonth: result.daysInMonth,
      workedDaysText: result.workedDaysText,
      leaveDays: result.leaveDays,
      paidLeaveDays: result.paidLeaveDays,
      unpaidLeaveDays: result.unpaidLeaveDays,
      halfDays: result.halfDayCount,
      otDaysText: result.otDaysText,
    },
    amounts: {
      basicPaise: result.basicPaise,
      bonusPaise: result.bonusPaise,
      incentivePaise: result.incentivePaise,
      otPayPaise: result.otPayPaise,
      totalEarningsPaise: result.totalEarningsPaise,
      leaveDeductionPaise: result.leaveDeductionPaise,
      extraDayPayPaise: result.extraDayPayPaise ?? 0,
      sundayDeductionPaise: result.sundayDeductionPaise ?? 0,
      pfDeductionPaise: result.pfDeductionPaise ?? 0,
      otherDeductionPaise: result.otherDeductionPaise,
      totalDeductionsPaise: result.totalDeductionsPaise,
      netPaise: result.netPaise,
    },
    amountInWords: amountInWords(result.netPaise),
    note: row.note || '',
  };
}

/** True when two snapshots print exactly the same figures (the version, number and time are ignored). */
function sameContent(a, b) {
  const pick = (s) =>
    JSON.stringify([s.month, s.company, s.employee, s.attendance, s.amounts, s.amountInWords, s.note, s.payDate ?? null]);
  return pick(a) === pick(b);
}

/**
 * Generates a new payslip version. Works for draft months (current values) and finalized
 * months (frozen values). Older versions are kept forever (payslips are immutable).
 */
export function generatePayslip(db, actor, month, employeeId, ip = null) {
  if (!isValidMonth(month)) throw new PayslipError('Enter a valid month (YYYY-MM).');

  const payroll = buildPayrollMonth(db, month);
  const row = payroll.rows.find((item) => item.employee.id === employeeId);
  if (!row) throw new PayslipError('That employee is not part of this month’s payroll.', 404);

  const run = getRun(db, month) ?? ensureRun(db, month);
  const item = ensureItem(db, run.id, employeeId, actor.id);

  const latest = db
    .prepare('SELECT id, version, payslip_no, snapshot_json FROM payslips WHERE item_id = ? ORDER BY version DESC LIMIT 1')
    .get(item.id);

  const next =
    db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM payslips WHERE item_id = ?').get(item.id)
      .version;
  const payslipNo = `PS-${month.replace('-', '')}-${row.employee.empCode}-v${next}`;
  const generatedAt = `${new Date().toISOString().slice(0, 19)}Z`;

  const snapshot = buildSnapshot({
    row,
    payroll,
    company: readCompany(db),
    payslipNo,
    version: next,
    generatedAt,
    actor,
  });

  // The payslip shown to the user is always the latest one. If nothing it prints has changed, no new
  // version is stored (older versions are kept, since issued payslips are immutable, but never listed).
  if (latest && sameContent(JSON.parse(latest.snapshot_json), snapshot)) {
    return { id: latest.id, version: latest.version, payslipNo: latest.payslip_no, month, unchanged: true };
  }

  const info = db
    .prepare(
      `INSERT INTO payslips (item_id, version, payslip_no, generated_at, generated_by, snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(item.id, next, payslipNo, generatedAt, actor.id, JSON.stringify(snapshot));

  writeAudit(db, {
    actor,
    action: 'payslip.generate',
    entity: 'payslip',
    entityId: payslipNo,
    detail: `${month} ${row.employee.empCode} version ${next}`,
    ip,
  });

  return { id: Number(info.lastInsertRowid), version: next, payslipNo, month };
}

/** One payslip with its parsed snapshot, for the PDF endpoint. */
export function getPayslip(db, id) {
  const row = db
    .prepare(
      `SELECT p.id, p.version, p.payslip_no, p.generated_at, p.snapshot_json,
              i.employee_id, r.month
       FROM payslips p
       JOIN payroll_items i ON i.id = p.item_id
       JOIN payroll_runs r ON r.id = i.run_id
       WHERE p.id = ?`,
    )
    .get(id);
  if (!row) return null;

  return {
    id: row.id,
    version: row.version,
    payslipNo: row.payslip_no,
    month: row.month,
    employeeId: row.employee_id,
    generatedAt: row.generated_at,
    snapshot: JSON.parse(row.snapshot_json),
  };
}

/** Generated payslips for a month, grouped by employee id (newest version last). */
export function listPayslipsForMonth(db, month) {
  const rows = db
    .prepare(
      `SELECT p.id, p.version, p.payslip_no, p.generated_at, i.employee_id
       FROM payslips p
       JOIN payroll_items i ON i.id = p.item_id
       JOIN payroll_runs r ON r.id = i.run_id
       WHERE r.month = ?
       ORDER BY i.employee_id, p.version`,
    )
    .all(month);

  const byEmployee = new Map();
  for (const row of rows) {
    if (!byEmployee.has(row.employee_id)) byEmployee.set(row.employee_id, []);
    byEmployee.get(row.employee_id).push({
      id: row.id,
      version: row.version,
      payslipNo: row.payslip_no,
      generatedAt: row.generated_at,
    });
  }
  return byEmployee;
}

export function logPayslipDownload(db, actor, payslip, ip = null) {
  writeAudit(db, {
    actor,
    action: 'payslip.download',
    entity: 'payslip',
    entityId: payslip.payslipNo,
    detail: `${payslip.month} ${payslip.payslipNo}`,
    ip,
  });
}

/** Filename required by PAYROLL.md §7. */
export function payslipFilename(snapshot) {
  const safeCode = String(snapshot.employee.empCode).replace(/[^A-Za-z0-9_-]/g, '');
  return `Payslip_${safeCode}_${snapshot.month}_v${snapshot.version}.pdf`;
}
