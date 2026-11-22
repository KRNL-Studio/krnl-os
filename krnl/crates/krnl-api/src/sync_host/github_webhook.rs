use anyhow::ensure;
use krnl_core::AppResult;
use krnl_identity::Hash32;
use krnl_store::sync_authority_store::Action;
use serde_json::{json, Value};

use super::{authority, authority_unavailable, is_hosted};
use crate::functions::{github_ingest, github_lib::Digest};
use crate::{scheduler, sync_authority, App};

/// Only the webhook route calls this, after verifying the provider's HMAC.
pub(crate) fn ingest_verified_github(app: &App, delivery: &str, fingerprint: Hash32, event: &Digest) -> AppResult<()> {
    if !app.store.read(|r| Ok(is_hosted(app, r)?))? {
        let (_, writes) = app.store.write_tracked(|w| Ok(github_ingest::ingest(w, delivery, event)?))?;
        scheduler::announce(app, &writes);
        return Ok(());
    }
    let host = app.sync.0.lock().unwrap().upgrade().ok_or_else(authority_unavailable)?;
    let local = host.profile.device.id().0 .0;
    let committed = host
        .sync
        .with_active_policy(|state| {
            let (pin, workspace) = authority(state)?;
            ensure!(pin.device == local, authority_unavailable());
            let resource = b"verified-github-delivery";
            let digest = Hash32::of(&serde_json::to_vec(&(resource, delivery))?);
            let parameters = json!({"delivery":delivery,"fingerprint":fingerprint});
            sync_authority::execute(
                &app.store,
                local,
                sync_authority::Request {
                    workspace: pin.workspace,
                    epoch: pin.epoch,
                    id: digest.0[..16].try_into().expect("16-byte delivery ID"),
                    resource,
                    action: Action::Control,
                    parameters: &parameters,
                },
                |_, _| Ok(sync_authority::Authorized { pin, claimant: local }),
                |_, _, _| Ok(()),
                |write, _| {
                    github_ingest::ingest_authoritative(write, workspace, delivery, event)?;
                    Ok(Value::Null)
                },
            )
        })
        .map_err(crate::rpc::app_error)?;
    scheduler::announce(app, &committed.writes);
    Ok(())
}
