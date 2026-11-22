//! The native singleton paths share this check at the ledger's effect boundary.

use std::cell::Cell;
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use krnl_core::AppError;
use krnl_identity::State;
use krnl_store::sync_authority_store::{AuthorityPin, Refusal};
use krnl_sync::backup::client::{Client, Floors, Status};

use super::{authority, SyncHost};
use crate::backup_host::{receipt_pin, HostedTransport};

thread_local! {
    // Forwarded operations already hold the profile gate on this thread. Their native
    // ledger writes must not take it again.
    static CHECKED: Cell<Option<AuthorityPin>> = const { Cell::new(None) };
}

struct Checked(Option<AuthorityPin>);

impl Drop for Checked {
    fn drop(&mut self) {
        CHECKED.set(self.0);
    }
}

pub(crate) fn install(host: &Arc<SyncHost>) {
    let active = Arc::downgrade(host);
    host.profile().store.set_backup_authority_check(move |write, pin, run| {
        if CHECKED.get() == Some(pin) {
            return run();
        }
        let host = active.upgrade().ok_or(Refusal::Unavailable)?;
        if !host.enrollment().backup_authority_required()? {
            return run();
        }
        host.enrollment()
            .with_backup_authority(
                Some(write),
                |state, floors| fresh_status(&host, state, floors),
                |state| {
                    ensure!(authority(state)?.0 == pin, Refusal::Unavailable);
                    Ok(run())
                },
            )
            .map_err(unavailable)?
    });
}

impl SyncHost {
    pub(crate) fn with_native_authority<T>(&self, effect: impl FnOnce(&State) -> Result<T>) -> Result<T> {
        self.enrollment()
            .with_backup_authority(
                None,
                |state, floors| fresh_status(self, state, floors),
                |state| {
                    let pin = authority(state)?.0;
                    let _checked = Checked(CHECKED.replace(Some(pin)));
                    Ok(effect(state))
                },
            )
            .map_err(unavailable)?
    }
}

fn unavailable(error: anyhow::Error) -> AppError {
    tracing::debug!(%error, "native backup authority check refused execution");
    AppError::app("unavailable", "The shared workspace authority could not be verified")
}

fn fresh_status(host: &SyncHost, state: &State, floors: Floors) -> Result<Option<Status>> {
    let Some(witness) = state.controls.backup.as_ref().filter(|w| w.enabled()) else { return Ok(None) };
    ensure!(host.hosted_backup_allowed, "hosted backup is disabled for loopback profiles");
    let sync = host.enrollment();
    let locator = sync.backup_locator()?.context("unlock hosted backup on the authority device")?;
    let pin = receipt_pin()?;
    let client = Client::new(HostedTransport, locator, state.workspace, pin);
    ensure!(
        pin == witness.receipt_key && client.target().backup_id.0 == witness.receipt.backup_id.0,
        "local backup credentials do not match the signed authority"
    );
    // The native ledger is synchronous. A dedicated runtime works from both Tokio blocking
    // workers and standalone calls, and the transport bounds the time this check can take.
    let result = std::thread::scope(|scope| {
        scope
            .spawn(|| {
                tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(client.status(
                    &host.profile().device,
                    None,
                    floors,
                ))
            })
            .join()
    });
    result.map_err(|_| anyhow::anyhow!("hosted backup eligibility check failed"))?.map(Some)
}
