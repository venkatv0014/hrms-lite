# DATABASE — HRMS Lite (final schema v1)

SQLite, WAL mode. Pragmas set on every connection:
`journal_mode=WAL; foreign_keys=ON; busy_timeout=5000; synchronous=NORMAL;`

Conventions: dates `YYYY-MM-DD`, months `YYYY-MM`, timestamps UTC ISO-8601 (`strftime('%Y-%m-%dT%H:%M:%SZ','now')`),
money = integer **paise** (₹1 = 100). Half-day quantities are stored as **half-day units** (integers) so
no floating point is ever needed.

Put the SQL below in `src/db/migrations/001_init.sql`. Never edit an applied migration; add `002_…sql`.

```sql
CREATE TABLE schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','accounts','manager')),
  password_hash TEXT NOT NULL,                 -- "scrypt$N$r$p$saltB64$hashB64"
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending','approved')), -- added in 005: self-registration
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,                 -- sha256 hex of the cookie token
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,                    -- absolute expiry
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE employees (
  id INTEGER PRIMARY KEY,
  emp_code TEXT NOT NULL UNIQUE,               -- e.g. EMP000001 (generated, never reused)
  name TEXT NOT NULL,
  designation TEXT NOT NULL,
  basic_salary_paise INTEGER NOT NULL CHECK (basic_salary_paise >= 0),
  aadhaar_enc BLOB,                            -- AES-256-GCM: iv(12)|tag(16)|ciphertext
  aadhaar_last4 TEXT CHECK (aadhaar_last4 IS NULL OR length(aadhaar_last4) = 4),
  aadhaar_hash TEXT UNIQUE,                    -- HMAC-SHA256 hex, duplicate detection only
  joined_on TEXT,                              -- YYYY-MM-DD, optional (default: creation date)
  mobile TEXT,                                 -- added in 003: 10 digits; required by app code, nullable for old rows
  address TEXT,                                -- added in 003: optional, max 300 chars
  employment_type TEXT NOT NULL DEFAULT 'direct' CHECK (employment_type IN ('direct','agent')), -- added in 008
  pf_enabled INTEGER NOT NULL DEFAULT 0,       -- added in 004: Provident Fund switch (0/1)
  pf_number TEXT,                              -- added in 004: required by app code when pf_enabled = 1
  pf_deduction_paise INTEGER NOT NULL DEFAULT 0, -- added in 004: fixed monthly PF deduction
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  archived_at TEXT,
  archived_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_employees_status ON employees(status);

CREATE TABLE attendance (
  id INTEGER PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  work_date TEXT NOT NULL,                     -- YYYY-MM-DD
  status TEXT NOT NULL CHECK (status IN ('present','leave','half_day','holiday','weekly_off')), -- 'holiday' (D) added in 006, 'weekly_off' (W) in 009; 'half_day' = P + H
  ot_half_units INTEGER NOT NULL DEFAULT 0 CHECK (ot_half_units IN (0,1,2)), -- 0 none, 1 half, 2 full
  marked_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (employee_id, work_date),
  CHECK (status IN ('present','holiday','weekly_off') OR ot_half_units = 0)  -- overtime sub-entry only on P, D or W (009)
  -- 009 also adds sub_marked_by / sub_updated_at: who added the sub-entry (H / OH / OF) and when
);
CREATE INDEX idx_attendance_date ON attendance(work_date);

CREATE TABLE payroll_runs (
  id INTEGER PRIMARY KEY,
  month TEXT NOT NULL UNIQUE,                  -- YYYY-MM
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','finalized')),
  finalized_at TEXT,
  finalized_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- One row per employee per month: manual adjustments live here; computed numbers are recalculated
-- from attendance by calc.js while the run is a draft, and frozen into this row on finalize.
CREATE TABLE payroll_items (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES payroll_runs(id),
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  bonus_paise INTEGER NOT NULL DEFAULT 0 CHECK (bonus_paise >= 0),
  incentive_paise INTEGER NOT NULL DEFAULT 0 CHECK (incentive_paise >= 0),
  other_deduction_paise INTEGER NOT NULL DEFAULT 0 CHECK (other_deduction_paise >= 0),
  adjustment_note TEXT,
  frozen_json TEXT,                            -- full calc result, set on finalize
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (run_id, employee_id)
);

CREATE TABLE payslips (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES payroll_items(id),
  version INTEGER NOT NULL,                    -- 1, 2, 3 … new version each (re)generation
  payslip_no TEXT NOT NULL UNIQUE,             -- PS-YYYYMM-<emp_code>-v<version>
  generated_at TEXT NOT NULL,
  generated_by INTEGER NOT NULL REFERENCES users(id),
  snapshot_json TEXT NOT NULL,                 -- everything printed on the payslip
  UNIQUE (item_id, version)
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- keys: company_name, company_address, emp_id_prefix ('EMP00'), emp_id_digits ('4'),
--       emp_id_next ('1'), weekly_off_day ('0' = Sunday), paid_leaves_per_month ('0'),
--       ot_multiplier_bp ('10000'), session_idle_minutes ('30'), session_max_hours ('12')
--       (paid_leaves_per_month is seeded as '1' in 001 and corrected to '0' by 002 — PRD §7 Q4)

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  user_id INTEGER,
  username TEXT,
  action TEXT NOT NULL,                        -- e.g. employee.archive, payroll.finalize
  entity TEXT,
  entity_id TEXT,
  detail TEXT,                                 -- short human-readable summary; never secrets/Aadhaar
  ip TEXT
);
CREATE INDEX idx_audit_at ON audit_log(at);

-- Immutability guards
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER payslips_no_update BEFORE UPDATE ON payslips
BEGIN SELECT RAISE(ABORT, 'payslips are immutable'); END;
CREATE TRIGGER payslips_no_delete BEFORE DELETE ON payslips
BEGIN SELECT RAISE(ABORT, 'payslips are immutable'); END;
```

## Rules enforced in code (not expressible in SQL)
- Employee ID generation: inside a transaction read `emp_id_next`, build `prefix + zero-padded number`,
  insert, increment. IDs are never reused, even after archive.
- Archive sets `status='archived'`, `archived_at`, `archived_by`; no `DELETE FROM employees` anywhere.
- Attendance writes are rejected when `payroll_runs.status='finalized'` for that date's month.
- A payslip may be generated only for a month whose run exists; generating inserts a new `version`.
- Defaults inserted by the first migration for every `settings` key listed above.
- Seed no users. The first Owner is created via `/setup` or `npm run create-owner`.
