-- The email wave engine resolves recipients with
--   WHERE LOWER(email) IN (...)
-- which a plain contacts(email) index cannot serve: each 90-address chunk
-- was a full 33k-row scan, ~190 of them per wave, every minute while a
-- campaign sends. 9.5 billion rows read in one day tripped D1's overload
-- limit (error 7429) and starved the admin dashboard (2026-11-30).
-- Applied to production manually that morning; kept here for other envs.
CREATE INDEX IF NOT EXISTS idx_contacts_email_lower ON contacts(LOWER(email));
