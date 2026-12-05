-- A sign-in started for the desktop app: where the browser returns, and the app's PKCE challenge.
ALTER TABLE auth_flows ADD COLUMN device_request TEXT;

-- A WorkOS sign-in finished for the desktop app, waiting for the app to trade its code. Used once.
CREATE TABLE device_codes (
    digest BLOB PRIMARY KEY CHECK (length(digest) = 32),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    workos_sid TEXT NOT NULL CHECK (length(workos_sid) BETWEEN 1 AND 256),
    access_until INTEGER NOT NULL,
    refresh_ciphertext BLOB NOT NULL,
    code_challenge TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    device_name TEXT NOT NULL,
    expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX device_codes_expiry ON device_codes(expires_at);

-- A desktop app signed in: its grant's digest, the public key it is bound to, and its own WorkOS
-- session, sealed as dashboard sessions are. Revoked grants are kept for the audit trail.
CREATE TABLE device_grants (
    id TEXT PRIMARY KEY NOT NULL,
    digest BLOB NOT NULL UNIQUE CHECK (length(digest) = 32),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    device_name TEXT NOT NULL,
    public_key BLOB NOT NULL CHECK (length(public_key) = 65),
    workos_sid TEXT NOT NULL CHECK (length(workos_sid) BETWEEN 1 AND 256),
    access_until INTEGER NOT NULL,
    refresh_ciphertext BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
) STRICT;
CREATE INDEX device_grants_by_account ON device_grants(account_id, created_at);
