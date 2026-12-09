-- Owner request 2026-11-17: a paid public holiday ("D" = designated holiday) is a new attendance
-- status. SQLite cannot change a CHECK constraint in place, so the table is rebuilt with the
-- same columns and data.
CREATE TABLE attendance_new (
  id INTEGER PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  work_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('present','leave','half_day','holiday')),
  ot_half_units INTEGER NOT NULL DEFAULT 0 CHECK (ot_half_units IN (0,1,2)),
  marked_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (employee_id, work_date),
  CHECK (status = 'present' OR ot_half_units = 0)
);
INSERT INTO attendance_new (id, employee_id, work_date, status, ot_half_units, marked_by, updated_at)
  SELECT id, employee_id, work_date, status, ot_half_units, marked_by, updated_at FROM attendance;
DROP TABLE attendance;
ALTER TABLE attendance_new RENAME TO attendance;
CREATE INDEX idx_attendance_date ON attendance(work_date);

-- Opening a payroll month used to leave an empty "draft" run behind. Drop those leftovers:
-- a draft run with no adjustments has nothing to lose (it is recreated when needed).
DELETE FROM payroll_runs WHERE status = 'draft' AND id NOT IN (SELECT run_id FROM payroll_items);
