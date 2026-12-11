-- Apply once to the existing submissions table. No status backfill.
ALTER TABLE submissions ADD COLUMN verification_status TEXT;
ALTER TABLE submissions ADD COLUMN verification_sha TEXT;
ALTER TABLE submissions ADD COLUMN verification_checked_at TEXT;
ALTER TABLE submissions ADD COLUMN verification_reason TEXT;
ALTER TABLE submissions ADD COLUMN verification_details TEXT;
