//! The user key, sealed to one of that person's devices. This is how the user key reaches a device
//! the person adds, and how every device keeps it at rest: sealed to the device's own key, which
//! lives in the OS keychain, so a copied disk holds nothing that opens.
//!
//! HPKE's base mode does not say who sealed it, so the seal is not what makes it trustworthy:
//! opening checks that the seeds inside make exactly the person the device expected. Anyone can
//! seal some keys to a device, but only that person's own keys pass as theirs.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

use crate::crypto::{seal_to, Domain, KemPub, Sealed};
use crate::device::{DeviceId, DeviceKeys};
use crate::user::{UserId, UserKeys, UserSeeds};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct UserKeyTransfer {
    pub user: UserId,
    pub device: DeviceId,
    pub sealed: Sealed,
}

impl UserKeyTransfer {
    /// Seal `user`'s keys to the device `device`, whose HPKE public key is `device_kem` (from its
    /// device card, or this device's own).
    pub fn seal(user: &UserKeys, device: DeviceId, device_kem: &KemPub) -> Result<UserKeyTransfer> {
        let seeds = zeroize::Zeroizing::new(postcard::to_stdvec(user.seeds())?);
        let sealed = seal_to(device_kem, Domain::UserKeyTransfer, &place(&user.id(), &device, device_kem), &seeds)?;
        Ok(UserKeyTransfer { user: user.id(), device, sealed })
    }

    /// Open on `device`, expecting the person `expect`. Refused if it was sealed for another device
    /// or another person, if anything in it changed, or if the keys inside are not `expect`'s.
    pub fn open(&self, device: &DeviceKeys, expect: &UserId) -> Result<UserKeys> {
        if self.device != device.id() {
            return Err(anyhow!("this user key was sealed for another device"));
        }
        if &self.user != expect {
            return Err(anyhow!("this is another person's user key"));
        }
        let seeds =
            device.open(Domain::UserKeyTransfer, &place(expect, &device.id(), device.kem_pub()), &self.sealed)?;
        let seeds: UserSeeds = postcard::from_bytes(&seeds).map_err(|_| anyhow!("a damaged user key"))?;
        let keys = UserKeys::from_seeds(seeds);
        if &keys.id() != expect {
            return Err(anyhow!("the keys inside are not this person's"));
        }
        Ok(keys)
    }
}

/// What the seal is bound to: whose key, for which device and which device key.
fn place(user: &UserId, device: &DeviceId, device_kem: &KemPub) -> Vec<u8> {
    postcard::to_stdvec(&(user, device, device_kem)).expect("serialises")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::DeviceRoot;

    fn device(seed: u8) -> DeviceKeys {
        DeviceKeys::from_root(DeviceRoot::from_bytes([seed; 32]))
    }

    #[test]
    fn the_user_key_opens_only_on_its_device_and_only_as_its_person() {
        let (rohit, _) = UserKeys::create();
        let laptop = device(1);
        let t = UserKeyTransfer::seal(&rohit, laptop.id(), laptop.kem_pub()).unwrap();
        let opened = t.open(&laptop, &rohit.id()).unwrap();
        assert_eq!(opened.id(), rohit.id());
        assert_eq!(opened.kem_pub(), rohit.kem_pub());

        let phone = device(2);
        assert!(t.open(&phone, &rohit.id()).is_err(), "another device");
        let mut relabelled = t.clone();
        relabelled.device = phone.id();
        assert!(relabelled.open(&phone, &rohit.id()).is_err(), "relabelled for another device");

        let (alex, _) = UserKeys::create();
        assert!(t.open(&laptop, &alex.id()).is_err(), "expecting someone else");
        let mut renamed = t.clone();
        renamed.user = alex.id();
        assert!(renamed.open(&laptop, &alex.id()).is_err(), "relabelled as someone else");

        let mut damaged = t.clone();
        damaged.sealed.ct[0] ^= 1;
        assert!(damaged.open(&laptop, &rohit.id()).is_err());
    }

    /// Anyone who knows the device's public key can seal keys to it; only the expected person's own
    /// keys are accepted.
    #[test]
    fn someone_else_cannot_seal_their_keys_to_a_device_as_another_person() {
        let (rohit, _) = UserKeys::create();
        let (mallory, _) = UserKeys::create();
        let laptop = device(1);
        let forged = UserKeyTransfer {
            user: rohit.id(),
            device: laptop.id(),
            sealed: seal_to(
                laptop.kem_pub(),
                Domain::UserKeyTransfer,
                &place(&rohit.id(), &laptop.id(), laptop.kem_pub()),
                &postcard::to_stdvec(mallory.seeds()).unwrap(),
            )
            .unwrap(),
        };
        let err = forged.open(&laptop, &rohit.id()).unwrap_err();
        assert!(err.to_string().contains("not this person's"), "{err:#}");
    }

    #[test]
    fn a_seal_made_for_an_old_device_key_does_not_open_under_the_current_one() {
        let (rohit, _) = UserKeys::create();
        let laptop = device(1);
        let old = device(9);
        let t = UserKeyTransfer::seal(&rohit, laptop.id(), old.kem_pub()).unwrap();
        assert!(t.open(&laptop, &rohit.id()).is_err());
    }
}
