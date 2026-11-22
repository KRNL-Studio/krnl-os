//! Hosted witness values shared by the native log and backup transport.

use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};

use crate::{Domain, Hash32, Sig, SignPub, WorkspaceId};

pub const MAX_COUNTER: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointRef {
    pub generation: u64,
    pub digest: Hash32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReceiptKind {
    Activate,
    Control,
    Recover,
    Disable,
}

impl ReceiptKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Activate => "activate",
            Self::Control => "control",
            Self::Recover => "recover",
            Self::Disable => "disable",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlReceipt {
    pub kind: ReceiptKind,
    pub workspace: WorkspaceId,
    pub backup_id: Hash32,
    pub predecessor: Hash32,
    pub successor: Hash32,
    pub generation: u64,
    pub authority: Option<SignPub>,
    pub checkpoint: Option<CheckpointRef>,
    pub at_ms: u64,
    pub request_id: [u8; 16],
    pub signature: Sig,
}

impl ControlReceipt {
    // All strings here are fixed ASCII or lower-case hex. Fields are in canonical JSON order.
    pub fn signing_bytes(&self) -> Vec<u8> {
        let key = self.authority.map_or_else(|| "null".into(), |key| format!(r#""{}""#, key.hex()));
        let checkpoint = self.checkpoint.map_or_else(
            || "null".into(),
            |point| format!(r#"{{"digest":"{}","generation":{}}}"#, point.digest.hex(), point.generation),
        );
        format!(
            concat!(
                r#"{{"atMs":{},"authorityKey":{},"backupId":"{}","checkpoint":{},"generation":{},"kind":"{}","#,
                r#""predecessor":"{}","requestId":"{}","successor":"{}","workspace":"{}"}}"#
            ),
            self.at_ms,
            key,
            self.backup_id.hex(),
            checkpoint,
            self.generation,
            self.kind.name(),
            self.predecessor.hex(),
            hex::encode(self.request_id),
            self.successor.hex(),
            self.workspace.0.hex(),
        )
        .into_bytes()
    }

    pub fn verify(&self, key: SignPub) -> Result<()> {
        ensure!(
            (1..=MAX_COUNTER).contains(&self.generation)
                && self.at_ms <= MAX_COUNTER
                && self.checkpoint.is_none_or(|point| (1..=MAX_COUNTER).contains(&point.generation)),
            "invalid backup receipt counter"
        );
        ensure!(self.predecessor != self.successor, "backup receipt does not advance the head");
        ensure!(
            (self.kind == ReceiptKind::Disable) == self.authority.is_none()
                && (self.kind == ReceiptKind::Recover) == self.checkpoint.is_some(),
            "invalid backup receipt fields"
        );
        key.verify(Domain::BackupControlReceipt, &self.signing_bytes(), &self.signature)
    }
}

/// A native opt-in signed by the owner and acknowledged by every device live at its frontier.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OptIn {
    pub backup_id: Hash32,
    pub receipt_key: SignPub,
    pub acknowledgements: Vec<(crate::DeviceId, Sig)>,
}

impl OptIn {
    pub fn acknowledgement_bytes(&self, workspace: WorkspaceId, predecessor: Hash32) -> Vec<u8> {
        postcard::to_stdvec(&(workspace, predecessor, self.backup_id, self.receipt_key))
            .expect("fixed-size acknowledgement")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Change {
    Activate(OptIn),
    Recover { device: crate::SignedCard, checkpoint: CheckpointRef, cuts: Vec<crate::ScopeCut> },
    Disable,
    Enrol(crate::SignedCard),
    Remove { device: crate::DeviceId, cuts: Vec<crate::ScopeCut> },
}

#[derive(Clone, Debug)]
pub struct Witness {
    pub owner: crate::UserId,
    pub receipt_key: SignPub,
    pub activation: Hash32,
    pub recovered: bool,
    pub receipt: ControlReceipt,
}

impl Witness {
    pub fn enabled(&self) -> bool {
        self.receipt.kind != ReceiptKind::Disable
    }
}
