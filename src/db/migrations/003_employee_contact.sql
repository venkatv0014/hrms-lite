-- Owner request: employees get a mobile number (required by the app on create/edit) and an
-- optional address. Both columns are nullable here so employees created before this
-- migration stay valid; the "mobile is mandatory" rule is enforced in employees/service.js.
-- Aadhaar becomes optional in code only; aadhaar_* columns were already nullable.

ALTER TABLE employees ADD COLUMN mobile TEXT;   -- 10 digits, no country code
ALTER TABLE employees ADD COLUMN address TEXT;  -- free text, max 300 chars
