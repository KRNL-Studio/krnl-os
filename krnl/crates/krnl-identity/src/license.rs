//! Room for a team license. A license is terms signed by a KRNL license key, an Ed25519 key of its
//! own (not the release key). The workspace's first entry and every invite may carry one, so however
//! paying for the app ends up working, joining needs no change of format.
//!
//! Nothing checks a license yet: every workspace counts as licensed. The rule for any future check:
//! never lock anyone out of data they have. A missing or expired license may only stop adding
//! members and installing updates.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

use crate::crypto::{Domain, Sig, SignPub, SignSecret};
use crate::log::WorkspaceId;
use crate::user::UserId;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct License {
    /// The terms as signed, so nothing is re-encoded before checking.
    pub terms: Vec<u8>,
    pub sig: Sig,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct LicenseTerms {
    /// The workspace, once it exists. A license in the first entry cannot name it, because the
    /// workspace id is that entry's hash, so it names the owner who starts it instead.
    pub workspace: Option<WorkspaceId>,
    pub owner: UserId,
    pub seats: u32,
    pub ends_ms: u64,
}

impl License {
    pub fn issue(terms: &LicenseTerms, license_key: &SignSecret) -> License {
        let terms = postcard::to_stdvec(terms).expect("serialises");
        License { sig: license_key.sign(Domain::License, &terms), terms }
    }

    /// The terms, if `license_key` signed them.
    pub fn read(&self, license_key: &SignPub) -> Result<LicenseTerms> {
        license_key.verify(Domain::License, &self.terms, &self.sig).map_err(|_| anyhow!("not a KRNL license"))?;
        Ok(postcard::from_bytes(&self.terms)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::{DeviceKeys, DeviceRoot};
    use crate::log::{genesis, replay, Body, Role, SignedCard, SignedEntry};
    use crate::user::UserKeys;

    /// A throwaway license key, like the release key in the release tests.
    #[test]
    fn a_license_rides_in_the_first_entry_and_invites_and_reads_only_under_its_key() {
        let license_key = SignSecret::from_seed(&[42; 32]);
        let other_key = SignSecret::from_seed(&[43; 32]).public();
        let (owner, _) = UserKeys::create();
        let device = DeviceKeys::from_root(DeviceRoot::from_bytes([7; 32]));
        let card = SignedCard::new(&device, owner.id(), "laptop");
        let terms = LicenseTerms { workspace: None, owner: owner.id(), seats: 10, ends_ms: 1_800_000_000_000 };
        let g = genesis("KRNL", &owner, "Rohit", card.clone(), 0, Some(License::issue(&terms, &license_key)), None);
        let ws = WorkspaceId(g.hash());
        let more = LicenseTerms { workspace: Some(ws), seats: 20, ..terms.clone() };
        let invite_key = SignSecret::from_seed(&[44; 32]).public();
        let body = Body::Invite {
            key: invite_key,
            role: Role::Member,
            expires_ms: u64::MAX,
            license: Some(License::issue(&more, &license_key)),
        };
        let invite = SignedEntry::sign(Some(ws), vec![g.hash()], 1, &body, &device);
        let state = replay(&ws, &[g, invite]).unwrap();
        let license = state.license.as_ref().expect("kept in the state");
        assert_eq!(license.read(&license_key.public()).unwrap(), terms);
        assert!(license.read(&other_key).is_err());
        let on_invite = state.invites[&invite_key].license.as_ref().expect("kept with the invite");
        assert_eq!(on_invite.read(&license_key.public()).unwrap(), more);
        assert!(on_invite.read(&other_key).is_err());
        assert!(state.refused.is_empty(), "{:?}", state.refused);

        let (owner, _) = UserKeys::create();
        let bare = genesis("KRNL", &owner, "Rohit", SignedCard::new(&device, owner.id(), "laptop"), 0, None, None);
        let state = replay(&WorkspaceId(bare.hash()), &[bare]).unwrap();
        assert!(state.license.is_none() && state.member(&owner.id()).is_some(), "no license refuses nothing");
    }
}
