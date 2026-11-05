//! Invite links. The secret sits after the `#`, which no browser or link preview sends to a server,
//! and the app parses the link itself without fetching anything. The link names the workspace by
//! the hash of its first entry, so a joiner can tell the log it is handed is the real one, and the
//! one device that may admit the joiner: the inviter's, where the invite was made.

use anyhow::{anyhow, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::crypto::{derive, SignSecret};
use crate::log::WorkspaceId;

const PREFIX: &str = "krnl:join#k1.";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct InviteLink {
    pub workspace: WorkspaceId,
    pub name: String,
    pub secret: [u8; 32],
    /// The iroh endpoint id of the device that admits the joiner.
    pub admit_by: [u8; 32],
    pub expires_ms: u64,
}

impl InviteLink {
    /// The key whose public half the invite entry records and whose signature proves a joiner holds
    /// the link.
    pub fn key(&self) -> SignSecret {
        invite_key(&self.secret)
    }

    pub fn encode(&self) -> String {
        let bytes = postcard::to_stdvec(self).expect("serialises");
        format!("{PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
    }

    /// Accepts the link as `krnl:join#k1.…`, or any `…#k1.…` form a web page might wrap it in.
    pub fn parse(text: &str) -> Result<InviteLink> {
        let fragment =
            text.trim().split_once("#k1.").map(|(_, f)| f).ok_or_else(|| anyhow!("not a KRNL OS invite link"))?;
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(fragment)
            .map_err(|_| anyhow!("this invite link is damaged"))?;
        postcard::from_bytes(&bytes).map_err(|_| anyhow!("this invite link is damaged"))
    }
}

pub fn invite_key(secret: &[u8; 32]) -> SignSecret {
    SignSecret::from_seed(derive(secret, "krnl invite key v1"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::Hash32;

    #[test]
    fn a_link_round_trips_and_keeps_its_secret_after_the_hash() {
        let link = InviteLink {
            workspace: WorkspaceId(Hash32([1; 32])),
            name: "KRNL".into(),
            secret: [2; 32],
            admit_by: [3; 32],
            expires_ms: 42,
        };
        let text = link.encode();
        let (before, _) = text.split_once('#').unwrap();
        assert_eq!(before, "krnl:join");
        assert_eq!(InviteLink::parse(&text).unwrap(), link);
        assert_eq!(
            InviteLink::parse(&format!("https://example.org/join{}", &text["krnl:join".len()..])).unwrap(),
            link
        );
        assert!(InviteLink::parse("krnl:join#k1.AAAA").is_err());
    }
}
