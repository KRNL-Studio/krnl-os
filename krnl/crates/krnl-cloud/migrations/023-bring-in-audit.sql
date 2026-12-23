-- The audit row ID identifies an attempt. A missing result means it was interrupted.
ALTER TABLE bring_in_audit ADD COLUMN storage_id TEXT;
ALTER TABLE bring_in_audit ADD COLUMN expected_sha256 TEXT;
ALTER TABLE bring_in_audit ADD COLUMN result TEXT CHECK(result IN ('verified', 'failed'));
