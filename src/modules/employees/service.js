import { formatAadhaar, isValidAadhaar, normaliseAadhaar } from '../../lib/aadhaar.js';
import { isValidIsoDate, monthLabel, todayIso } from '../../lib/dates.js';
import { MoneyError, formatINR, paiseToRupees, parseRupeesToPaise } from '../../lib/money.js';
import { hasPermission } from '../../permissions.js';
import { writeAudit } from '../audit/service.js';

export class EmployeeError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'EmployeeError';
    this.statusCode = statusCode;
  }
}

const BASE_COLUMNS =
  'id, emp_code, name, designation, joined_on, status, archived_at, created_at, aadhaar_last4, mobile, address, pf_enabled, pf_number, employment_type, left_on';
const SALARY_COLUMN = 'basic_salary_paise';
const PF_AMOUNT_COLUMN = 'pf_deduction_paise';
const NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')";

/**
 * Maps a DB row to the shape templates use. The salary fields are only present when
 * the caller is allowed to see them (ROLES.md §1.4 — filtering happens here, not in EJS).
 */
function mapRow(row) {
  const employee = {
    id: row.id,
    empCode: row.emp_code,
    name: row.name,
    designation: row.designation,
    joinedOn: row.joined_on,
    status: row.status,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    mobile: row.mobile ?? '',
    address: row.address ?? '',
    employmentType: row.employment_type ?? 'direct',
    leftOn: row.left_on ?? null,
    working: !row.left_on,
    pfEnabled: row.pf_enabled === 1,
    pfNumber: row.pf_number ?? '',
    aadhaarLast4: row.aadhaar_last4,
    maskedAadhaar: row.aadhaar_last4 ? `XXXX XXXX ${row.aadhaar_last4}` : 'XXXX XXXX XXXX',
  };

  if (Object.hasOwn(row, SALARY_COLUMN)) {
    employee.basicSalaryPaise = row.basic_salary_paise;
    employee.basicSalaryDisplay = formatINR(row.basic_salary_paise);
    employee.basicSalaryInput = paiseToRupees(row.basic_salary_paise);
  }
  // PF amount is pay information: it is selected (and so exposed) only with the salary column.
  if (Object.hasOwn(row, PF_AMOUNT_COLUMN)) {
    employee.pfDeductionPaise = row.pf_deduction_paise;
    employee.pfDeductionDisplay = formatINR(row.pf_deduction_paise);
    employee.pfDeductionInput = row.pf_deduction_paise > 0 ? paiseToRupees(row.pf_deduction_paise) : '';
  }
  return employee;
}

function selectColumns(includeSalary) {
  return includeSalary ? `${BASE_COLUMNS}, ${SALARY_COLUMN}, ${PF_AMOUNT_COLUMN}` : BASE_COLUMNS;
}

/** LIKE search: `%` and `_` typed by the user are literals, not wildcards. */
function escapeLike(term) {
  return term.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function searchClause(search) {
  const term = String(search ?? '').trim().slice(0, 60);
  if (!term) return { clause: '', params: [] };
  return {
    clause: " AND (name LIKE ? ESCAPE '\\' OR emp_code LIKE ? ESCAPE '\\')",
    params: [`%${escapeLike(term)}%`, `%${escapeLike(term)}%`],
  };
}

export const EMPLOYMENT_TYPES = Object.freeze([
  { value: 'direct', label: 'Direct' },
  { value: 'agent', label: 'Agent' },
]);

/** Allow-listed list filters: employment type and PF on/off. Anything else is ignored. */
function typeAndPfClause({ type = '', pf = '' }) {
  const parts = [];
  const params = [];
  if (EMPLOYMENT_TYPES.some((item) => item.value === type)) {
    parts.push(' AND employment_type = ?');
    params.push(type);
  }
  if (pf === 'on') parts.push(' AND pf_enabled = 1');
  else if (pf === 'off') parts.push(' AND pf_enabled = 0');
  return { clause: parts.join(''), params };
}

export function listEmployees(db, { status = 'active', search = '', includeSalary = false, type = '', pf = '', work = '' } = {}) {
  const filter = searchClause(search);
  const extra = typeAndPfClause({ type, pf });
  if (work === 'working') extra.clause += ' AND left_on IS NULL';
  else if (work === 'left') extra.clause += ' AND left_on IS NOT NULL';
  filter.clause += extra.clause;
  filter.params.push(...extra.params);
  const rows = db
    .prepare(
      `SELECT ${selectColumns(includeSalary)} FROM employees
       WHERE status = ?${filter.clause}
       ORDER BY emp_code`,
    )
    .all(status, ...filter.params);
  return rows.map(mapRow);
}

export function getEmployee(db, id, { includeSalary = true } = {}) {
  const row = db
    .prepare(`SELECT ${selectColumns(includeSalary)}, aadhaar_enc FROM employees WHERE id = ?`)
    .get(id);
  if (!row) return null;

  const employee = mapRow(row);
  employee.hasAadhaar = Boolean(row.aadhaar_enc);
  return employee;
}

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

/** Indian mobile: 10 digits starting 6–9. A leading +91 / 91 / 0 and spaces or dashes are tolerated. */
function normaliseMobile(raw) {
  let digits = String(raw ?? '').replace(/[\s-]/g, '');
  digits = digits.replace(/^(\+91|91|0)(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(digits) ? digits : '';
}

const PF_NUMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9/ -]{3,29}$/;

/**
 * Provident Fund (Owner request 2026-11-17). When PF is switched off the other PF inputs are
 * ignored; when it is on, a PF number and a monthly deduction amount are both required.
 */
function validatePf(input, basicSalaryPaise) {
  const enabled = ['1', 'on', 'true'].includes(String(input?.pf_enabled ?? '').toLowerCase());
  if (!enabled) return { enabled: false, number: null, deductionPaise: 0 };

  const number = String(input?.pf_number ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  if (!PF_NUMBER_PATTERN.test(number)) {
    throw new EmployeeError('Enter the PF number (4–30 letters, digits, / or -) because PF is switched on.');
  }

  let deductionPaise;
  try {
    deductionPaise = parseRupeesToPaise(String(input?.pf_amount ?? '').trim());
  } catch (error) {
    if (error instanceof MoneyError) throw new EmployeeError(`PF deduction: ${error.message}`);
    throw error;
  }
  if (deductionPaise <= 0) throw new EmployeeError('Enter the monthly PF deduction amount (more than zero).');
  if (deductionPaise > basicSalaryPaise) {
    throw new EmployeeError('The PF deduction cannot be more than the basic salary.');
  }
  return { enabled: true, number, deductionPaise };
}

function validateEmployeeInput(input, { joinedOnFallback, canSetPay, existing = null }) {
  const name = String(input?.name ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 100) {
    throw new EmployeeError('Enter the employee’s full name (2–100 characters).');
  }

  const designation = String(input?.designation ?? '').trim().replace(/\s+/g, ' ');
  if (designation.length < 2 || designation.length > 60) {
    throw new EmployeeError('Enter the designation (2–60 characters).');
  }

  // Pay details (basic salary, PF) are set only by someone allowed to see salaries. For anyone else
  // an edit keeps what is stored, and a new employee starts with salary 0 and PF off until the
  // Director fills them in. Never trust the form: the fields are ignored here, not just hidden.
  let basicSalaryPaise = existing?.basic_salary_paise ?? 0;
  if (canSetPay) {
    try {
      basicSalaryPaise = parseRupeesToPaise(String(input?.basic_salary ?? '').trim());
    } catch (error) {
      if (error instanceof MoneyError) throw new EmployeeError(error.message);
      throw error;
    }
  }

  const joinedOnRaw = String(input?.joined_on ?? '').trim();
  let joinedOn = joinedOnFallback;
  if (joinedOnRaw) {
    if (!isValidIsoDate(joinedOnRaw)) {
      throw new EmployeeError('Enter a valid joining date (YYYY-MM-DD).');
    }
    joinedOn = joinedOnRaw;
  }

  const mobile = normaliseMobile(input?.mobile);
  if (!mobile) throw new EmployeeError('Enter a valid 10-digit mobile number.');

  const address = String(input?.address ?? '').trim().replace(/\s*\n\s*/g, ', ').replace(/,(\s*,)+/g, ',').replace(/\s+/g, ' ');
  if (address.length > 300) throw new EmployeeError('The address can be at most 300 characters.');

  // Aadhaar is optional: blank means "none" (create) or "keep existing" (edit).
  const aadhaar = normaliseAadhaar(String(input?.aadhaar ?? ''));
  if (aadhaar && !isValidAadhaar(aadhaar)) {
    throw new EmployeeError('Enter a valid 12-digit Aadhaar number, or leave it blank.');
  }

  // Employment type: blank keeps what is stored (or 'direct' for a new employee); anything else must
  // be one of the allowed values.
  const typeRaw = String(input?.employment_type ?? '').trim();
  if (typeRaw && !EMPLOYMENT_TYPES.some((item) => item.value === typeRaw)) {
    throw new EmployeeError('Choose Direct or Agent as the employment type.');
  }
  const employmentType = typeRaw || existing?.employment_type || 'direct';

  const pf = canSetPay
    ? validatePf(input, basicSalaryPaise)
    : {
        enabled: existing?.pf_enabled === 1,
        number: existing?.pf_number ?? null,
        deductionPaise: existing?.pf_deduction_paise ?? 0,
      };

  return {
    name,
    designation,
    basicSalaryPaise,
    joinedOn,
    aadhaar,
    mobile,
    address: address || null,
    employmentType,
    pf,
  };
}

/* ------------------------------------------------------------------ */
/* employee ID generation (inside the create transaction)              */
/* ------------------------------------------------------------------ */

function readIdSettings(db) {
  const rows = db
    .prepare(
      "SELECT key, value FROM settings WHERE key IN ('emp_id_prefix','emp_id_digits','emp_id_next')",
    )
    .all();
  const values = new Map(rows.map((row) => [row.key, row.value]));

  const prefix = String(values.get('emp_id_prefix') ?? '');
  const digits = Number.parseInt(values.get('emp_id_digits') ?? '', 10);
  const next = Number.parseInt(values.get('emp_id_next') ?? '', 10);

  if (!/^[A-Za-z0-9-]{1,10}$/.test(prefix)) {
    throw new EmployeeError('The employee ID prefix in Settings is invalid.');
  }
  if (!Number.isInteger(digits) || digits < 1 || digits > 10) {
    throw new EmployeeError('The employee ID digit count in Settings is invalid.');
  }
  if (!Number.isInteger(next) || next < 1) {
    throw new EmployeeError('The next employee ID in Settings is invalid.');
  }
  return { prefix, digits, next };
}

/** A PF account belongs to one person: refuse a number already used by another employee. */
function assertPfNumberFree(db, pf, ownId) {
  if (!pf.enabled) return;
  const clash = db
    .prepare('SELECT 1 FROM employees WHERE pf_number = ? AND pf_enabled = 1 AND id <> ?')
    .get(pf.number, ownId ?? 0);
  if (clash) throw new EmployeeError('That PF number is already used by another employee.');
}

function takeNextEmployeeCode(db, settings) {
  // The counter is read and incremented in the same transaction, so an archive can
  // never cause an ID to be reused (DATABASE.md "Rules enforced in code").
  const empCode = `${settings.prefix}${String(settings.next).padStart(settings.digits, '0')}`;
  db.prepare("UPDATE settings SET value = ? WHERE key = 'emp_id_next'").run(String(settings.next + 1));
  return empCode;
}

/* ------------------------------------------------------------------ */
/* writes                                                              */
/* ------------------------------------------------------------------ */

export function createEmployee(db, actor, input, { cipher, ip = null }) {
  const data = validateEmployeeInput(input, {
    joinedOnFallback: todayIso(),
    canSetPay: hasPermission(actor.role, 'employee:view_salary'),
  });

  const aadhaarHash = data.aadhaar ? cipher.hash(data.aadhaar) : null;

  return db.transaction(() => {
    if (aadhaarHash && db.prepare('SELECT 1 FROM employees WHERE aadhaar_hash = ?').get(aadhaarHash)) {
      throw new EmployeeError('That Aadhaar number is already registered.');
    }

    assertPfNumberFree(db, data.pf, null);

    const settings = readIdSettings(db);
    const empCode = takeNextEmployeeCode(db, settings);

    if (db.prepare('SELECT 1 FROM employees WHERE emp_code = ?').get(empCode)) {
      throw new EmployeeError('That employee ID already exists. Check the ID settings.');
    }

    const info = db
      .prepare(
        `INSERT INTO employees
           (emp_code, name, designation, basic_salary_paise, aadhaar_enc, aadhaar_last4,
            aadhaar_hash, joined_on, mobile, address, pf_enabled, pf_number, pf_deduction_paise,
            employment_type, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      )
      .run(
        empCode,
        data.name,
        data.designation,
        data.basicSalaryPaise,
        data.aadhaar ? cipher.encrypt(data.aadhaar) : null,
        data.aadhaar ? data.aadhaar.slice(-4) : null,
        aadhaarHash,
        data.joinedOn,
        data.mobile,
        data.address,
        data.pf.enabled ? 1 : 0,
        data.pf.number,
        data.pf.deductionPaise,
        data.employmentType,
      );

    writeAudit(db, {
      actor,
      action: 'employee.create',
      entity: 'employee',
      entityId: info.lastInsertRowid,
      detail: `created ${empCode} (${data.name}), ${data.employmentType}${data.pf.enabled ? ', PF on' : ''}`,
      ip,
    });

    return getEmployee(db, info.lastInsertRowid);
  })();
}

export function updateEmployee(db, actor, id, input, { cipher, ip = null }) {
  const existing = db.prepare('SELECT * FROM employees WHERE id = ?').get(id);
  if (!existing) throw new EmployeeError('Employee not found.', 404);
  if (existing.status !== 'active') {
    throw new EmployeeError('Restore this employee before editing.', 409);
  }

  const data = validateEmployeeInput(input, {
    joinedOnFallback: existing.joined_on ?? todayIso(),
    canSetPay: hasPermission(actor.role, 'employee:view_salary'),
    existing,
  });

  let aadhaarEnc = existing.aadhaar_enc;
  let aadhaarLast4 = existing.aadhaar_last4;
  let aadhaarHash = existing.aadhaar_hash;

  if (data.aadhaar) {
    const hash = cipher.hash(data.aadhaar);
    const duplicate = db
      .prepare('SELECT 1 FROM employees WHERE aadhaar_hash = ? AND id <> ?')
      .get(hash, id);
    if (duplicate) throw new EmployeeError('That Aadhaar number is already registered.');

    aadhaarEnc = cipher.encrypt(data.aadhaar);
    aadhaarLast4 = data.aadhaar.slice(-4);
    aadhaarHash = hash;
  }

  // PF switched off keeps the stored number and amount, so switching it on again is one click.
  const pfNumber = data.pf.enabled ? data.pf.number : existing.pf_number;
  const pfDeductionPaise = data.pf.enabled ? data.pf.deductionPaise : existing.pf_deduction_paise;

  return db.transaction(() => {
    assertPfNumberFree(db, data.pf, id);
    db.prepare(
      `UPDATE employees
       SET name = ?, designation = ?, basic_salary_paise = ?, aadhaar_enc = ?,
           aadhaar_last4 = ?, aadhaar_hash = ?, joined_on = ?, mobile = ?, address = ?,
           pf_enabled = ?, pf_number = ?, pf_deduction_paise = ?, employment_type = ?,
           updated_at = ${NOW}
       WHERE id = ?`,
    ).run(
      data.name,
      data.designation,
      data.basicSalaryPaise,
      aadhaarEnc,
      aadhaarLast4,
      aadhaarHash,
      data.joinedOn,
      data.mobile,
      data.address,
      data.pf.enabled ? 1 : 0,
      pfNumber,
      pfDeductionPaise,
      data.employmentType,
      id,
    );

    const changed = [];
    if (existing.name !== data.name) changed.push('name');
    if (existing.designation !== data.designation) changed.push('designation');
    if (existing.employment_type !== data.employmentType) changed.push('employment type');
    if (existing.basic_salary_paise !== data.basicSalaryPaise) changed.push('basic pay');
    if (existing.joined_on !== data.joinedOn) changed.push('joining date');
    if (existing.mobile !== data.mobile) changed.push('mobile');
    if ((existing.address ?? null) !== data.address) changed.push('address');
    if (data.aadhaar) changed.push('Aadhaar');
    if ((existing.pf_enabled === 1) !== data.pf.enabled) changed.push(data.pf.enabled ? 'PF switched on' : 'PF switched off');
    else if (data.pf.enabled && (existing.pf_number !== pfNumber || existing.pf_deduction_paise !== pfDeductionPaise)) {
      changed.push('PF details');
    }

    writeAudit(db, {
      actor,
      action: 'employee.update',
      entity: 'employee',
      entityId: id,
      detail: `updated ${existing.emp_code} (${changed.join(', ') || 'no field changes'})`,
      ip,
    });

    return getEmployee(db, id);
  })();
}

/**
 * Archiving takes someone out of payroll for good, so anyone with attendance or payroll history must first
 * be marked Not working (with the last working day) and have their final month's payslip issued.
 * An employee with no history at all (added by mistake) can be archived straight away.
 */
function assertMayArchive(db, employee) {
  const history =
    db.prepare('SELECT 1 FROM attendance WHERE employee_id = ? LIMIT 1').get(employee.id) ||
    db.prepare('SELECT 1 FROM payroll_items WHERE employee_id = ? LIMIT 1').get(employee.id);
  if (!history) return;

  if (!employee.left_on) {
    throw new EmployeeError(
      employee.name + ' has attendance or payroll history. Mark them Not working (with the last working day) first, ' +
        'pay the final month, and then archive.',
      409,
    );
  }
  const finalMonth = employee.left_on.slice(0, 7);
  const paid = db
    .prepare(
      'SELECT 1 FROM payslips p JOIN payroll_items i ON i.id = p.item_id JOIN payroll_runs r ON r.id = i.run_id ' +
        'WHERE i.employee_id = ? AND r.month = ? LIMIT 1',
    )
    .get(employee.id, finalMonth);
  if (!paid) {
    throw new EmployeeError(
      'Generate ' + employee.name + '’s payslip for ' + monthLabel(finalMonth) + ' (the last month worked) before archiving.',
      409,
    );
  }
}

export function archiveEmployee(db, actor, id, ip = null) {
  const employee = db
    .prepare('SELECT id, emp_code, name, status, left_on FROM employees WHERE id = ?')
    .get(id);
  if (!employee) throw new EmployeeError('Employee not found.', 404);
  if (employee.status === 'archived') {
    throw new EmployeeError('That employee is already archived.', 409);
  }
  assertMayArchive(db, employee);

  return db.transaction(() => {
    db.prepare(
      `UPDATE employees
       SET status = 'archived', archived_at = ${NOW}, archived_by = ?, updated_at = ${NOW}
       WHERE id = ?`,
    ).run(actor.id, id);

    writeAudit(db, {
      actor,
      action: 'employee.archive',
      entity: 'employee',
      entityId: id,
      detail: `archived ${employee.emp_code} (${employee.name})`,
      ip,
    });
    return getEmployee(db, id);
  })();
}

export function restoreEmployee(db, actor, id, ip = null) {
  const employee = db
    .prepare('SELECT id, emp_code, name, status FROM employees WHERE id = ?')
    .get(id);
  if (!employee) throw new EmployeeError('Employee not found.', 404);
  if (employee.status === 'active') {
    throw new EmployeeError('That employee is already active.', 409);
  }

  return db.transaction(() => {
    db.prepare(
      `UPDATE employees
       SET status = 'active', archived_at = NULL, archived_by = NULL, updated_at = ${NOW}
       WHERE id = ?`,
    ).run(id);

    writeAudit(db, {
      actor,
      action: 'employee.restore',
      entity: 'employee',
      entityId: id,
      detail: `restored ${employee.emp_code} (${employee.name})`,
      ip,
    });
    return getEmployee(db, id);
  })();
}

/** Owner-only: decrypts one number and records the reveal. The value is never passed to the audit log. */
export function revealAadhaar(db, actor, id, { cipher, ip = null }) {
  const row = db
    .prepare('SELECT id, emp_code, name, aadhaar_enc FROM employees WHERE id = ?')
    .get(id);
  if (!row) throw new EmployeeError('Employee not found.', 404);
  if (!row.aadhaar_enc) throw new EmployeeError('No Aadhaar number is stored for this employee.');

  const aadhaar = cipher.decrypt(row.aadhaar_enc);

  writeAudit(db, {
    actor,
    action: 'employee.reveal_aadhaar',
    entity: 'employee',
    entityId: id,
    detail: `revealed Aadhaar for ${row.emp_code} (${row.name})`,
    ip,
  });

  return formatAadhaar(aadhaar);
}

/**
 * Working / Not working. "Not working" records the last working day: the employee stays in the system
 * and in payroll up to that day (the days after are unpaid), and attendance after it is closed.
 */
export function markNotWorking(db, actor, id, leftOnRaw, ip = null) {
  const employee = db
    .prepare('SELECT id, emp_code, name, status, joined_on FROM employees WHERE id = ?')
    .get(id);
  if (!employee) throw new EmployeeError('Employee not found.', 404);
  if (employee.status !== 'active') throw new EmployeeError('Restore this employee first.', 409);

  const leftOn = String(leftOnRaw ?? '').trim();
  if (!isValidIsoDate(leftOn)) throw new EmployeeError('Enter the last working day (YYYY-MM-DD).');
  if (employee.joined_on && leftOn < employee.joined_on) {
    throw new EmployeeError('The last working day cannot be before the joining date.');
  }

  db.transaction(() => {
    db.prepare(`UPDATE employees SET left_on = ?, updated_at = ${NOW} WHERE id = ?`).run(leftOn, id);
    writeAudit(db, {
      actor,
      action: 'employee.not_working',
      entity: 'employee',
      entityId: id,
      detail: `${employee.emp_code} (${employee.name}) not working, last working day ${leftOn}`,
      ip,
    });
  })();
  return getEmployee(db, id);
}

export function returnToWork(db, actor, id, ip = null) {
  const employee = db.prepare('SELECT id, emp_code, name, left_on FROM employees WHERE id = ?').get(id);
  if (!employee) throw new EmployeeError('Employee not found.', 404);
  if (!employee.left_on) throw new EmployeeError('That employee is already working.', 409);

  db.transaction(() => {
    db.prepare(`UPDATE employees SET left_on = NULL, updated_at = ${NOW} WHERE id = ?`).run(id);
    writeAudit(db, {
      actor,
      action: 'employee.return_to_work',
      entity: 'employee',
      entityId: id,
      detail: `${employee.emp_code} (${employee.name}) back to work (was last working day ${employee.left_on})`,
      ip,
    });
  })();
  return getEmployee(db, id);
}
