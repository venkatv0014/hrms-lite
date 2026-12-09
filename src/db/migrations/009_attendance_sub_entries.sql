-- Director request 2026-11-17: attendance has MAIN entries (P present, L leave, D paid holiday, W weekly
-- off) marked in the morning, and SUB-entries (H half-day leave, OH / OF overtime) that are added later
-- without replacing the main entry. This migration:
--  * adds the 'weekly_off' status (W) and lets D and W carry overtime (work on a paid day = OH / OF);
--  * remembers who added the sub-entry and when, separately from who marked the main entry.
-- SQLite cannot change a CHECK in place, so the table is rebuilt with the same data.
CREATE TABLE attendance_new (
  id INTEGER PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  work_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('present','leave','half_day','holiday','weekly_off')),
  ot_half_units INTEGER NOT NULL DEFAULT 0 CHECK (ot_half_units IN (0,1,2)),
  marked_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  sub_marked_by INTEGER REFERENCES users(id),
  sub_updated_at TEXT,
  UNIQUE (employee_id, work_date),
  CHECK (status IN ('present','holiday','weekly_off') OR ot_half_units = 0)
);
INSERT INTO attendance_new (id, employee_id, work_date, status, ot_half_units, marked_by, updated_at, sub_marked_by, sub_updated_at)
  SELECT id, employee_id, work_date, status, ot_half_units, marked_by, updated_at,
         CASE WHEN status = 'half_day' OR ot_half_units > 0 THEN marked_by END,
         CASE WHEN status = 'half_day' OR ot_half_units > 0 THEN updated_at END
  FROM attendance;
DROP TABLE attendance;
ALTER TABLE attendance_new RENAME TO attendance;
CREATE INDEX idx_attendance_date ON attendance(work_date);
