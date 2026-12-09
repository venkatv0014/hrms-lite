-- Director request 2026-11-17: an employee can stop coming mid-month. "Not working" is recorded with the
-- last working day (left_on) while the employee stays in the system and in payroll until the final
-- pay is made; only then is the employee archived. NULL = working.
ALTER TABLE employees ADD COLUMN left_on TEXT;
