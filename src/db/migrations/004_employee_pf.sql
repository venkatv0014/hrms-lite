-- Owner request (2026-11-17): Provident Fund per employee. PF can be switched on or off for each
-- employee; when on it needs a PF number and a fixed monthly PF deduction amount (paise).
-- Existing employees default to PF off, so no historical payroll changes.

ALTER TABLE employees ADD COLUMN pf_enabled INTEGER NOT NULL DEFAULT 0 CHECK (pf_enabled IN (0,1));
ALTER TABLE employees ADD COLUMN pf_number TEXT;
ALTER TABLE employees ADD COLUMN pf_deduction_paise INTEGER NOT NULL DEFAULT 0 CHECK (pf_deduction_paise >= 0);
