-- The attempt identifies the owner and workspace. Keep the first acceptance of
-- each version pair, even if the owner later resumes the same checkout.
CREATE TABLE checkout_acceptances (
    attempt_id TEXT NOT NULL REFERENCES checkout_attempts(id),
    terms_version INTEGER NOT NULL CHECK (terms_version > 0),
    privacy_version INTEGER NOT NULL CHECK (privacy_version > 0),
    accepted_at INTEGER NOT NULL,
    PRIMARY KEY (attempt_id, terms_version, privacy_version)
) STRICT;
