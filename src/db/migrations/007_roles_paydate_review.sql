-- migrate:foreign-keys-off
-- Round 3 (2026-11-17):
--  * new role 'admin' (SQLite cannot edit a CHECK in place, so users is rebuilt; foreign keys are
--    switched off by the migrator for this file, as the SQLite documentation requires);
--  * payroll pay date, recorded when the Director approves (finalizes) the month;
--  * per-employee "verified" ticks for the payroll review;
--  * report e-mail settings (all empty/off by default).
CREATE TABLE users_new (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','accounts','manager')),
  password_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending','approved'))
);
INSERT INTO users_new (id, username, full_name, role, password_hash, is_active, must_change_password,
                       failed_logins, locked_until, last_login_at, created_at, updated_at, approval_status)
  SELECT id, username, full_name, role, password_hash, is_active, must_change_password,
         failed_logins, locked_until, last_login_at, created_at, updated_at, approval_status FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

ALTER TABLE payroll_runs ADD COLUMN pay_date TEXT;

CREATE TABLE payroll_verifications (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES payroll_runs(id),
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  net_paise INTEGER NOT NULL,                  -- the net pay that was checked; a later change makes the tick stale
  verified_by INTEGER NOT NULL REFERENCES users(id),
  verified_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  note TEXT,
  UNIQUE (run_id, employee_id)
);

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('report_email_to', ''),
  ('smtp_host', ''),
  ('smtp_port', '587'),
  ('smtp_secure', '0'),
  ('smtp_user', ''),
  ('smtp_pass_enc', ''),
  ('smtp_from', ''),
  ('report_morning_time', '11:00'),
  ('report_evening_time', '21:00'),
  ('report_daily_enabled', '0'),
  ('report_monthly_enabled', '0');
