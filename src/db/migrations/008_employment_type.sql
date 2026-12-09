-- Director request 2026-11-17: every employee is either "direct" (on the firm's own payroll) or
-- "agent". Existing employees become 'direct'. Payroll rules are not affected.
ALTER TABLE employees ADD COLUMN employment_type TEXT NOT NULL DEFAULT 'direct'
  CHECK (employment_type IN ('direct','agent'));
