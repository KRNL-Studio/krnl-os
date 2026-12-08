ALTER TABLE checkout_attempts ADD COLUMN verified_email TEXT;
ALTER TABLE slug_reservations ADD COLUMN invite_id TEXT REFERENCES workspace_invites(id);
CREATE UNIQUE INDEX slug_reservations_by_invite ON slug_reservations(invite_id) WHERE invite_id IS NOT NULL;
ALTER TABLE workspaces ADD COLUMN suspended_at INTEGER;
ALTER TABLE billing_payments ADD COLUMN fully_refunded INTEGER NOT NULL DEFAULT 0 CHECK (fully_refunded IN (0, 1));

-- Keep the recorded deadline for workspaces suspended before this migration.
UPDATE workspaces SET suspended_at = retention_deadline - 2592000
 WHERE access_state = 'suspended' AND retention_deadline IS NOT NULL;

CREATE TABLE billing_review (
    environment TEXT NOT NULL,
    reason TEXT NOT NULL,
    provider_reference TEXT NOT NULL,
    attempt_id TEXT NOT NULL REFERENCES checkout_attempts(id),
    PRIMARY KEY (environment, reason, provider_reference, attempt_id)
) STRICT;
CREATE INDEX billing_review_by_attempt ON billing_review(attempt_id, reason);
CREATE INDEX billing_refunds_by_payment ON billing_refunds(environment, payment_id);
