//! A device's keys. A device has one random 32-byte root, made on its first launch and kept in the
//! OS keychain through krnl-keys: the macOS Keychain, the Windows Credential Manager, or the Secret
//! Service on Linux. It never touches the disk in the clear and never leaves the device.
//!
//! Every device key is derived from the root under a label of its own, so no key serves two
//! protocols, and each can be made again from the root alone.

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::crypto::{derive, open_sealed, random32, Domain, KemPub, KemSecret, Sealed, Sig, SignPub, SignSecret};

/// The device signing key: signs what this device writes, such as sealed change batches. Its public
/// half is the device's id.
const SIGN: &str = "krnl device sign v1";
/// The device HPKE key: what a person's other device seals the user key to.
const KEM: &str = "krnl device kem v1";
/// The iroh endpoint key: the id others dial, and the QUIC TLS identity.
const ENDPOINT: &str = "krnl device iroh v1";
/// The SQLCipher key for the sync database.
const SYNC_DATABASE: &str = "krnl device sync database v1";

/// A device root. Wiped when dropped, and never printed.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct DeviceRoot([u8; 32]);

impl DeviceRoot {
    /// A new root from the OS's random source, for a device's first launch.
    pub fn generate() -> DeviceRoot {
        DeviceRoot(*random32())
    }

    /// A root read back from the keychain.
    pub fn from_bytes(bytes: [u8; 32]) -> DeviceRoot {
        DeviceRoot(bytes)
    }

    /// The bytes, to keep in the keychain. Nothing else should need them.
    pub fn to_bytes(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(self.0)
    }
}

impl std::fmt::Debug for DeviceRoot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DeviceRoot(..)")
    }
}

/// A device, named by its signing key.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct DeviceId(pub SignPub);

pub struct DeviceKeys {
    root: DeviceRoot,
    sign: SignSecret,
    kem: KemSecret,
    kem_pub: KemPub,
}

impl DeviceKeys {
    pub fn from_root(root: DeviceRoot) -> DeviceKeys {
        let (kem, kem_pub) = KemSecret::from_seed(&derive(&root.0, KEM));
        DeviceKeys { sign: SignSecret::from_seed(&derive(&root.0, SIGN)), kem, kem_pub, root }
    }

    pub fn id(&self) -> DeviceId {
        DeviceId(self.sign.public())
    }

    pub fn sign(&self, domain: Domain, msg: &[u8]) -> Sig {
        self.sign.sign(domain, msg)
    }

    /// The public key others seal secrets to for this device.
    pub fn kem_pub(&self) -> &KemPub {
        &self.kem_pub
    }

    /// Open a secret sealed to this device.
    pub fn open(&self, domain: Domain, aad: &[u8], sealed: &Sealed) -> anyhow::Result<Zeroizing<Vec<u8>>> {
        open_sealed(&self.kem, domain, aad, sealed)
    }

    /// The seed of this device's iroh endpoint key.
    pub fn endpoint_seed(&self) -> Zeroizing<[u8; 32]> {
        derive(&self.root.0, ENDPOINT)
    }

    /// The key of this device's sync database.
    pub fn sync_database_key(&self) -> Zeroizing<[u8; 32]> {
        derive(&self.root.0, SYNC_DATABASE)
    }
}

impl std::fmt::Debug for DeviceKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "DeviceKeys({:?})", self.id())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_keys_are_the_same_from_the_same_root_and_differ_per_purpose() {
        let d = DeviceKeys::from_root(DeviceRoot::from_bytes([7; 32]));
        let again = DeviceKeys::from_root(DeviceRoot::from_bytes([7; 32]));
        assert_eq!(d.id(), again.id());
        assert_eq!(d.kem_pub(), again.kem_pub());
        assert_eq!(*d.endpoint_seed(), *again.endpoint_seed());
        assert_eq!(*d.sync_database_key(), *again.sync_database_key());

        let secrets = [*d.endpoint_seed(), *d.sync_database_key(), *derive(&[7; 32], SIGN), *derive(&[7; 32], KEM)];
        for (i, a) in secrets.iter().enumerate() {
            assert_ne!(a, &[7; 32], "no key is the root itself");
            for b in &secrets[i + 1..] {
                assert_ne!(a, b);
            }
        }
        let other = DeviceKeys::from_root(DeviceRoot::from_bytes([8; 32]));
        assert_ne!(other.id(), d.id());
        assert_ne!(*other.endpoint_seed(), *d.endpoint_seed());
    }

    #[test]
    fn a_root_survives_the_keychain_and_never_prints() {
        let root = DeviceRoot::generate();
        let bytes = root.to_bytes();
        let id = DeviceKeys::from_root(root).id();
        assert_eq!(DeviceKeys::from_root(DeviceRoot::from_bytes(*bytes)).id(), id);
        assert_eq!(format!("{:?}", DeviceRoot::from_bytes(*bytes)), "DeviceRoot(..)");
        assert!(!format!("{:?}", DeviceKeys::from_root(DeviceRoot::from_bytes(*bytes))).contains(&hex::encode(*bytes)));
    }
}
