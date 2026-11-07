//! Invite links. The secret sits after the `#`, which no browser or link preview sends to a server,
//! and the app parses the link itself without fetching anything. The link names the workspace by
//! the hash of its first entry, so a joiner can tell the log it is handed is the real one, and the
//! one device that may admit the joiner: the inviter's, where the invite was made (GATE-SYNC
//! question 2).
//!
//! The link is secret until it is used or ends, like a pairing offer: it is written only by
//! `encode`, into a buffer wiped when dropped, and the struct wipes its secret when dropped.

use anyhow::{anyhow, Result};
use base64::Engine;
use krnl_identity::crypto::{derive, random32, SignSecret};
use krnl_identity::{Hash32, WorkspaceId};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

const PREFIX: &str = "krnl:join#k1.";

/// Workspace, admitting endpoint, end time and secret; the workspace's name follows.
const FIXED_LEN: usize = 32 + 32 + 8 + 32;

#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct InviteLink {
    #[zeroize(skip)]
    pub workspace: WorkspaceId,
    #[zeroize(skip)]
    pub name: String,
    /// The iroh endpoint id of the device that admits the joiner.
    #[zeroize(skip)]
    pub admit_by: [u8; 32],
    #[zeroize(skip)]
    pub expires_ms: u64,
    secret: [u8; 32],
}

impl std::fmt::Debug for InviteLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "InviteLink({:?}, {:?}, ends {})", self.workspace, self.name, self.expires_ms)
    }
}

impl InviteLink {
    /// A new link with a fresh secret.
    pub fn new(workspace: WorkspaceId, name: &str, admit_by: [u8; 32], expires_ms: u64) -> InviteLink {
        InviteLink { workspace, name: name.into(), admit_by, expires_ms, secret: *random32() }
    }

    /// The key whose public half the invite entry records and whose signature proves a joiner holds
    /// the link.
    pub fn key(&self) -> SignSecret {
        SignSecret::from_seed(&derive(&self.secret, "krnl invite key v1"))
    }

    pub fn encode(&self) -> Zeroizing<String> {
        let mut bytes = Zeroizing::new(Vec::with_capacity(FIXED_LEN + self.name.len()));
        bytes.extend_from_slice(&self.workspace.0 .0);
        bytes.extend_from_slice(&self.admit_by);
        bytes.extend_from_slice(&self.expires_ms.to_le_bytes());
        bytes.extend_from_slice(&self.secret);
        bytes.extend_from_slice(self.name.as_bytes());
        // Sized once, so the text is never moved to a larger buffer, leaving a copy behind.
        let mut text = Zeroizing::new(String::with_capacity(PREFIX.len() + bytes.len().div_ceil(3) * 4));
        text.push_str(PREFIX);
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode_string(&*bytes, &mut *text);
        text
    }

    /// Accepts the link as `krnl:join#k1.…`, or any `…#k1.…` form a web page might wrap it in.
    pub fn parse(text: &str) -> Result<InviteLink> {
        let damaged = || anyhow!("this invite link is damaged");
        let fragment =
            text.trim().split_once("#k1.").map(|(_, f)| f).ok_or_else(|| anyhow!("not a KRNL OS invite link"))?;
        let bytes =
            Zeroizing::new(base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(fragment).map_err(|_| damaged())?);
        if bytes.len() < FIXED_LEN {
            return Err(damaged());
        }
        let part = |at: usize| -> [u8; 32] { bytes[at..at + 32].try_into().expect("32 bytes") };
        let mut link = InviteLink {
            workspace: WorkspaceId(Hash32(part(0))),
            admit_by: part(32),
            expires_ms: u64::from_le_bytes(bytes[64..72].try_into().expect("8 bytes")),
            name: String::from_utf8(bytes[FIXED_LEN..].to_vec()).map_err(|_| damaged())?,
            secret: [0; 32],
        };
        link.secret.copy_from_slice(&bytes[72..FIXED_LEN]);
        Ok(link)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A link reads back from its text, keeps its secret after the `#`, and reads inside a web
    /// address too; a short one is refused.
    #[test]
    fn a_link_round_trips_and_keeps_its_secret_after_the_hash() {
        let link = InviteLink::new(WorkspaceId(Hash32([1; 32])), "KRNL", [3; 32], 42);
        let text = link.encode();
        let (before, _) = text.split_once('#').unwrap();
        assert_eq!(before, "krnl:join");
        assert_eq!(InviteLink::parse(&text).unwrap(), link);
        assert_eq!(
            InviteLink::parse(&format!("https://example.org/join{}", &text["krnl:join".len()..])).unwrap(),
            link
        );
        assert_eq!(InviteLink::parse(&text).unwrap().key().public(), link.key().public());
        assert!(InviteLink::parse("krnl:join#k1.AAAA").is_err());
    }
}
