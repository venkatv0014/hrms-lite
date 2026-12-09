-- Phase 0 (PRD.md §7 Q4): the Owner confirmed that no leave day is paid — every leave day
-- is loss of pay. The seeded value in 001_init.sql is corrected here so existing
-- installations and fresh ones end up with the same confirmed default.

UPDATE settings SET value = '0' WHERE key = 'paid_leaves_per_month';
