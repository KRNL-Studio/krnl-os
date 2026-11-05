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
use crate::keys::UserId;
use crate::log::WorkspaceId;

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
    use crate::keys::UserKeys;
    use crate::log::{genesis, replay};

    /// A throwaway license key, like the release key in the release tests.
    #[test]
    fn a_license_rides_in_the_first_entry_and_reads_only_under_its_key() {
        let license_key = SignSecret::from_seed([42; 32]);
        let (owner, _) = UserKeys::create();
        let terms = LicenseTerms { workspace: None, owner: owner.id(), seats: 10, ends_ms: 1_800_000_000_000 };
        let g = genesis("KRNL", &owner, "Rohit", Some(License::issue(&terms, &license_key)));
        let state = replay(&WorkspaceId(g.hash()), &[g]).unwrap();
        let license = state.license.expect("kept in the state");
        assert_eq!(license.read(&license_key.public()).unwrap(), terms);
        assert!(license.read(&SignSecret::from_seed([43; 32]).public()).is_err());
    }
}
