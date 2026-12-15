-- The operator alerts last emailed and when, so a restart neither repeats nor loses a notice.
CREATE TABLE ops_alert_notices (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    alerts TEXT NOT NULL,
    sent_at INTEGER NOT NULL
) STRICT;
