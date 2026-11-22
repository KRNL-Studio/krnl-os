//! Out-of-band exchange of the existing signed backup opt-in acknowledgements.

use std::collections::BTreeSet;

use anyhow::{ensure, Context, Result};
use krnl_identity::backup::OptIn;
use krnl_identity::{DeviceId, DeviceKeys, Domain, Hash32, Role, Sig, SignPub, State, WorkspaceId};
use serde::{Deserialize, Serialize};

use crate::sync_host::SyncHost;

const MAX_REQUEST_BYTES: usize = 4 * 1024;
const MAX_APPROVALS_BYTES: usize = 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    workspace: WorkspaceId,
    predecessor: Hash32,
    backup_id: Hash32,
    receipt_key: SignPub,
    authority: DeviceId,
    signature: Sig,
}

impl Request {
    fn bytes(&self) -> Vec<u8> {
        OptIn { backup_id: self.backup_id, receipt_key: self.receipt_key, acknowledgements: vec![] }
            .acknowledgement_bytes(self.workspace, self.predecessor)
    }

    fn verify(&self, state: &State, expected_pin: SignPub) -> Result<()> {
        let controls = state.shared_controls().context("backup workspace controls are unavailable")?;
        ensure!(
            state.workspace == self.workspace
                && state.members.values().filter(|member| !member.removed).count() == 1
                && controls.head == Some(self.predecessor)
                && controls.authority.is_some_and(|pin| pin.device == self.authority)
                && state.live_device(&self.authority).is_some_and(|(_, member)| member.role == Role::Owner)
                && controls.backup.as_ref().is_none_or(|witness| !witness.enabled())
                && self.receipt_key == expected_pin,
            "backup approval request does not match the current workspace"
        );
        self.authority.0.verify(Domain::BackupAcknowledgement, &self.bytes(), &self.signature)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    device: DeviceId,
    signature: Sig,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApprovalDraft {
    request: String,
    waiting_devices: Vec<String>,
    devices: Vec<BackupDevice>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupDevice {
    device_id: String,
    name: String,
    state: &'static str,
}

pub(crate) fn devices(state: &State, local: DeviceId, approved: &BTreeSet<DeviceId>) -> Vec<BackupDevice> {
    let Some((local_device, _)) = state.live_device(&local) else { return Vec::new() };
    state
        .devices
        .iter()
        .filter(|(_, device)| device.card.user == local_device.card.user)
        .map(|(id, device)| BackupDevice {
            device_id: id.0.hex(),
            name: device.card.name.clone(),
            state: if *id == local {
                "local"
            } else if state.live_device(id).is_none() {
                "retired"
            } else if approved.contains(id) {
                "approved"
            } else {
                "waiting"
            },
        })
        .collect()
}

pub(super) fn prepare(
    host: &SyncHost,
    state: &State,
    backup_id: Hash32,
    expected_pin: SignPub,
    approved: &BTreeSet<DeviceId>,
) -> Result<ApprovalDraft> {
    let signer = &host.profile().device;
    let predecessor = state.controls.head.context("backup workspace controls are unavailable")?;
    let mut request = Request {
        workspace: state.workspace,
        predecessor,
        backup_id,
        receipt_key: expected_pin,
        authority: signer.id(),
        signature: Sig([0; 64]),
    };
    request.signature = signer.sign(Domain::BackupAcknowledgement, &request.bytes());
    request.verify(state, expected_pin)?;
    let devices = devices(state, signer.id(), approved);
    let waiting_devices =
        devices.iter().filter(|device| device.state == "waiting").map(|device| device.name.clone()).collect();
    Ok(ApprovalDraft { request: serde_json::to_string(&request)?, waiting_devices, devices })
}

pub(crate) fn approve(host: &SyncHost, input: &str, expected_pin: SignPub) -> Result<String> {
    ensure!(input.len() <= MAX_REQUEST_BYTES, "invalid backup approval request");
    let request: Request = serde_json::from_str(input).context("invalid backup approval request")?;
    let state = host.enrollment().backup_state()?.context("backup workspace is unavailable")?;
    sign_approval(&state, &host.profile().device, &request, expected_pin)
}

fn sign_approval(state: &State, signer: &DeviceKeys, request: &Request, expected_pin: SignPub) -> Result<String> {
    request.verify(state, expected_pin)?;
    let local = signer.id();
    ensure!(
        request.authority != local && state.live_device(&local).is_some_and(|(_, member)| member.role == Role::Owner),
        "backup approval requires another live device of this owner"
    );
    let signature = signer.sign(Domain::BackupAcknowledgement, &request.bytes());
    Ok(serde_json::to_string(&Approval { device: local, signature })?)
}

pub(crate) fn decode_approvals(text: &str) -> Result<Vec<(DeviceId, Sig)>> {
    ensure!(text.len() <= MAX_APPROVALS_BYTES, "invalid backup approvals");
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            let approval: Approval = serde_json::from_str(line).context("invalid backup approval")?;
            Ok((approval.device, approval.signature))
        })
        .collect()
}

pub(super) fn check_approvals(
    state: &State,
    local: DeviceId,
    backup_id: Hash32,
    receipt_key: SignPub,
    approvals: &[(DeviceId, Sig)],
) -> Result<BTreeSet<DeviceId>> {
    let predecessor = state.controls.head.context("backup workspace controls are unavailable")?;
    let opt_in = OptIn { backup_id, receipt_key, acknowledgements: vec![] };
    let bytes = opt_in.acknowledgement_bytes(state.workspace, predecessor);
    let waiting: BTreeSet<_> = state.sealing_to().map(|(id, _)| *id).filter(|id| *id != local).collect();
    let mut acknowledged = BTreeSet::new();
    for (device, signature) in approvals {
        ensure!(
            waiting.contains(device) && acknowledged.insert(*device),
            "backup device approvals contain a duplicate or unknown device"
        );
        device
            .0
            .verify(Domain::BackupAcknowledgement, &bytes, signature)
            .context("backup device approvals no longer match this backup request")?;
    }
    Ok(acknowledged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_core::{new_id, sync_types::FORMAT, Table};
    use krnl_identity::crypto::SignSecret;
    use krnl_identity::log::{genesis, Body, SignedCard};
    use krnl_identity::{replay, Bootstrap, Control, ControlRecord, DeviceRoot, SignedEntry, UserKeys};

    #[test]
    fn backup_approvals_exchange_only_the_device_and_signature() -> Result<()> {
        let secret = SignSecret::from_seed(&krnl_identity::crypto::random32());
        let bytes = b"fixture acknowledgement";
        let signature = secret.sign(Domain::BackupAcknowledgement, bytes);
        let device = DeviceId(secret.public());
        let printable = serde_json::to_string(&Approval { device, signature })?;
        let decoded = decode_approvals(&format!("  {printable}\n"))?;
        assert_eq!(decoded, vec![(device, signature)]);
        decoded[0].0 .0.verify(Domain::BackupAcknowledgement, bytes, &decoded[0].1)?;
        assert!(decode_approvals(&printable.replace("signature", "recoveryWords")).is_err());
        Ok(())
    }

    #[test]
    fn backup_approvals_bind_the_exact_head_and_require_every_live_device() -> Result<()> {
        let (owner, _) = UserKeys::create();
        let primary = DeviceKeys::from_root(DeviceRoot::generate());
        let secondary = DeviceKeys::from_root(DeviceRoot::generate());
        let stranger = DeviceKeys::from_root(DeviceRoot::generate());
        let start =
            genesis("Workspace", &owner, "Owner", SignedCard::new(&primary, owner.id(), "Primary"), 1, None, None);
        let workspace = WorkspaceId(start.hash());
        let enrol = SignedEntry::sign(
            Some(workspace),
            vec![start.hash()],
            2,
            &Body::EnrolDevice { device: SignedCard::new(&secondary, owner.id(), "Secondary") },
            &primary,
        );
        let bootstrap = SignedEntry::sign_control(
            workspace,
            vec![enrol.hash()],
            3,
            &ControlRecord {
                predecessor: workspace.0,
                change: Control::Bootstrap(Bootstrap {
                    workspace_row: new_id(Table::Workspaces),
                    origin: None,
                    baseline: Hash32([1; 32]),
                    authority: primary.id(),
                    protocol_floor: FORMAT,
                }),
            },
            &primary,
        );
        let predecessor = bootstrap.hash();
        let state = replay(&workspace, &[start, enrol, bootstrap])?;
        let receipt_key = SignSecret::from_seed(&krnl_identity::crypto::random32()).public();
        let backup_id = Hash32([2; 32]);
        let mut request = Request {
            workspace,
            predecessor,
            backup_id,
            receipt_key,
            authority: primary.id(),
            signature: Sig([0; 64]),
        };
        request.signature = primary.sign(Domain::BackupAcknowledgement, &request.bytes());
        assert!(sign_approval(&state, &primary, &request, receipt_key).is_err());
        assert!(sign_approval(&state, &stranger, &request, receipt_key).is_err());
        let response = sign_approval(&state, &secondary, &request, receipt_key)?;
        let approvals = decode_approvals(&response)?;
        let confirmed = check_approvals(&state, primary.id(), backup_id, receipt_key, &approvals)?;
        assert_eq!(confirmed, BTreeSet::from([secondary.id()]));
        let waiting = check_approvals(&state, primary.id(), backup_id, receipt_key, &[])?;
        assert!(waiting.is_empty());
        assert_eq!(
            devices(&state, primary.id(), &waiting)
                .iter()
                .find(|d| d.device_id == secondary.id().0.hex())
                .unwrap()
                .state,
            "waiting"
        );
        assert_eq!(
            devices(&state, primary.id(), &confirmed)
                .iter()
                .find(|d| d.device_id == secondary.id().0.hex())
                .unwrap()
                .state,
            "approved"
        );
        let mut removed = state.clone();
        removed.devices.get_mut(&secondary.id()).unwrap().removed = true;
        assert_eq!(
            devices(&removed, primary.id(), &confirmed)
                .iter()
                .find(|d| d.device_id == secondary.id().0.hex())
                .unwrap()
                .state,
            "retired"
        );
        assert!(check_approvals(&removed, primary.id(), backup_id, receipt_key, &approvals).is_err());
        assert!(check_approvals(&state, primary.id(), Hash32([3; 32]), receipt_key, &approvals).is_err());
        assert!(check_approvals(&state, primary.id(), backup_id, receipt_key, &[approvals[0]; 2]).is_err());
        request.predecessor = workspace.0;
        assert!(sign_approval(&state, &secondary, &request, receipt_key).is_err());
        Ok(())
    }
}
