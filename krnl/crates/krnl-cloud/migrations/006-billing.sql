CREATE TABLE billing_installation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    environment TEXT NOT NULL CHECK (environment IN ('test', 'live'))
) STRICT;

ALTER TABLE workspaces ADD COLUMN billing_access_until INTEGER;

CREATE TABLE billing_customers (
    environment TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES accounts(id),
    customer_id TEXT NOT NULL,
    PRIMARY KEY (environment, owner_id),
    UNIQUE (environment, customer_id)
) STRICT;

CREATE TABLE checkout_attempts (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    owner_id TEXT NOT NULL REFERENCES accounts(id),
    environment TEXT NOT NULL,
    generation INTEGER NOT NULL,
    product_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    amount INTEGER NOT NULL CHECK (amount > 0),
    trial_days INTEGER NOT NULL CHECK (trial_days IN (0, 14)),
    expected_customer TEXT,
    created_at INTEGER NOT NULL,
    session_id TEXT,
    checkout_url TEXT,
    state TEXT NOT NULL CHECK (state IN ('open', 'bound', 'closed')),
    UNIQUE (environment, session_id)
) STRICT;
CREATE UNIQUE INDEX checkout_one_open ON checkout_attempts(workspace_id) WHERE state = 'open';

-- Hold the trial before the network call. Once a mandate is verified this claim is permanent.
CREATE TABLE owner_trials (
    owner_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),
    attempt_id TEXT NOT NULL UNIQUE REFERENCES checkout_attempts(id),
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1))
) STRICT;

CREATE TABLE subscriptions (
    environment TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL UNIQUE REFERENCES checkout_attempts(id),
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    customer_id TEXT NOT NULL,
    current INTEGER NOT NULL CHECK (current IN (0, 1)),
    state TEXT NOT NULL,
    trial_end INTEGER,
    paid_through INTEGER,
    grace_due INTEGER,
    grace_end INTEGER,
    PRIMARY KEY (environment, subscription_id)
) STRICT;
CREATE UNIQUE INDEX subscriptions_current ON subscriptions(workspace_id) WHERE current = 1;

CREATE TABLE billing_payments (
    environment TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    invoice_id TEXT,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    period_start INTEGER,
    period_end INTEGER,
    PRIMARY KEY (environment, payment_id),
    FOREIGN KEY (environment, subscription_id) REFERENCES subscriptions(environment, subscription_id)
) STRICT;
CREATE INDEX billing_payments_by_subscription ON billing_payments(environment, subscription_id, period_start);

CREATE TABLE billing_refunds (
    environment TEXT NOT NULL,
    refund_id TEXT NOT NULL,
    payment_id TEXT NOT NULL,
    state TEXT NOT NULL,
    amount INTEGER,
    currency TEXT,
    PRIMARY KEY (environment, refund_id),
    FOREIGN KEY (environment, payment_id) REFERENCES billing_payments(environment, payment_id)
) STRICT;

CREATE TABLE webhook_inbox (
    environment TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    details TEXT NOT NULL,
    result TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY (environment, delivery_id)
) STRICT;

CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    environment TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('webhook', 'checkout', 'subscription', 'provision')),
    reference TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id),
    generation INTEGER,
    run_after INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    UNIQUE (environment, action, reference)
) STRICT;
CREATE INDEX billing_jobs_due ON jobs(environment, run_after);
