import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';

const MIGRATIONS = ['001_init.sql', '002_paid_leaves_default.sql', '003_employee_contact.sql', '004_employee_pf.sql', '005_user_approval.sql', '006_paid_holiday.sql', '007_roles_paydate_review.sql', '008_employment_type.sql', '009_attendance_sub_entries.sql', '010_employee_left_on.sql'];

const EXPECTED_TABLES = [
  'attendance',
  'audit_log',
  'employees',
  'payroll_items',
  'payroll_runs',
  'payroll_verifications',
  'payslips',
  'schema_migrations',
  'sessions',
  'settings',
  'users',
];

const EXPECTED_SETTINGS = {
  company_name: '',
  company_address: '',
  emp_id_prefix: 'EMP00',
  emp_id_digits: '4',
  emp_id_next: '1',
  weekly_off_day: '0',
  // Phase 0 (PRD §7 Q4): the Owner confirmed that no leave day is paid.
  paid_leaves_per_month: '0',
  ot_multiplier_bp: '10000',
  session_idle_minutes: '30',
  session_max_hours: '12',
  // Report e-mail settings (migration 007): everything off and empty by default.
  report_email_to: '',
  smtp_host: '',
  smtp_port: '587',
  smtp_secure: '0',
  smtp_user: '',
  smtp_pass_enc: '',
  smtp_from: '',
  report_morning_time: '11:00',
  report_evening_time: '21:00',
  report_daily_enabled: '0',
  report_monthly_enabled: '0',
};

function withTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrms-test-'));
  const dbPath = path.join(dir, 'hrms.db');
  const db = openDatabase({ dbPath });
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dbPath };
}

test('migrate creates every table and the default settings', (t) => {
  const { db } = withTempDb(t);

  const result = migrate(db);
  assert.deepEqual(result.applied, MIGRATIONS);

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.deepEqual(tables, EXPECTED_TABLES);

  const settings = Object.fromEntries(
    db.prepare('SELECT key, value FROM settings').all().map((row) => [row.key, row.value]),
  );
  assert.deepEqual(settings, EXPECTED_SETTINGS);
});

test('running migrate twice is a no-op', (t) => {
  const { db } = withTempDb(t);

  const first = migrate(db);
  const second = migrate(db);

  assert.deepEqual(first.applied, MIGRATIONS);
  assert.deepEqual(second.applied, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, MIGRATIONS.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settings').get().n, Object.keys(EXPECTED_SETTINGS).length);
});

test('migrate is a no-op after reopening the database file', (t) => {
  const { db, dbPath } = withTempDb(t);
  migrate(db);
  db.close();

  const reopened = openDatabase({ dbPath });
  try {
    assert.deepEqual(migrate(reopened).applied, []);
  } finally {
    reopened.close();
  }
});

test('connection applies the required SQLite pragmas', (t) => {
  const { db } = withTempDb(t);

  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  assert.equal(db.pragma('synchronous', { simple: true }), 1); // NORMAL
});

test('schema enforces keys, constraints and immutability triggers', (t) => {
  const { db } = withTempDb(t);
  migrate(db);

  const user = db
    .prepare('INSERT INTO users (username, full_name, role, password_hash) VALUES (?, ?, ?, ?)')
    .run('owner1', 'Owner One', 'owner', 'scrypt$test');
  const employee = db
    .prepare(
      'INSERT INTO employees (emp_code, name, designation, basic_salary_paise) VALUES (?, ?, ?, ?)',
    )
    .run('EMP000001', 'Asha Rao', 'Developer', 5_000_000);

  // Enum and money guards from DATABASE.md.
  assert.throws(
    () =>
      db
        .prepare('INSERT INTO employees (emp_code, name, designation, basic_salary_paise) VALUES (?, ?, ?, ?)')
        .run('EMP000002', 'Bad Row', 'Developer', -1),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.prepare('INSERT INTO users (username, full_name, role, password_hash) VALUES (?, ?, ?, ?)').run('x', 'X', 'superuser', 'h'),
    /CHECK constraint failed/,
  );

  // Overtime is only allowed with "present" (DATABASE.md).
  assert.throws(
    () =>
      db
        .prepare('INSERT INTO attendance (employee_id, work_date, status, ot_half_units) VALUES (?, ?, ?, ?)')
        .run(employee.lastInsertRowid, '2026-11-09', 'leave', 1),
    /CHECK constraint failed/,
  );

  // Foreign keys are on.
  assert.throws(
    () =>
      db
        .prepare('INSERT INTO attendance (employee_id, work_date, status) VALUES (?, ?, ?)')
        .run(9999, '2026-11-09', 'present'),
    /FOREIGN KEY constraint failed/,
  );

  // audit_log is append-only.
  const audit = db.prepare("INSERT INTO audit_log (action, detail) VALUES ('test', 'row')").run();
  assert.throws(() => db.prepare("UPDATE audit_log SET detail = 'changed' WHERE id = ?").run(audit.lastInsertRowid), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM audit_log WHERE id = ?').run(audit.lastInsertRowid), /append-only/);

  // Payslips are immutable.
  const run = db.prepare("INSERT INTO payroll_runs (month) VALUES ('2026-11')").run();
  const item = db
    .prepare('INSERT INTO payroll_items (run_id, employee_id) VALUES (?, ?)')
    .run(run.lastInsertRowid, employee.lastInsertRowid);
  const payslip = db
    .prepare(
      'INSERT INTO payslips (item_id, version, payslip_no, generated_at, generated_by, snapshot_json) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(item.lastInsertRowid, 1, 'PS-202611-EMP000001-v1', '2026-11-01T00:00:00Z', user.lastInsertRowid, '{}');

  assert.throws(() => db.prepare('UPDATE payslips SET version = 2 WHERE id = ?').run(payslip.lastInsertRowid), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM payslips WHERE id = ?').run(payslip.lastInsertRowid), /immutable/);
});
