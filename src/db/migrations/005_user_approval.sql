-- Self-registration (Owner request 2026-11-17): a person can request an account; it stays
-- inactive until the Owner approves it. Existing users are all 'approved'.
ALTER TABLE users ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'approved'
  CHECK (approval_status IN ('pending','approved'));
