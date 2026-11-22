# Sync transport diagnostics

Set `KRNL_SYNC_RELAY_ONLY=1` when launching an opted-in profile to force its v2 sync endpoint
to relay. The endpoint uses its configured relay service and opens no direct IP transports.
The setting is off by default and takes effect when the endpoint starts. Start the profile
without `--sync-loopback` for a relay run.

Set `RUST_LOG=krnl_sync::net::framing=debug` to log the selected path at the end of each completed
or bounded partial pull. The `path` field is `relay`, `direct`, `other`, or `unknown` if iroh has
no selected path to report. A positive `committed` count identifies a pull that processed items.
For a direct-path check, leave relay-only mode off and use a pull logged with `path="direct"`.
