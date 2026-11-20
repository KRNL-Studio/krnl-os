//! The one symmetric cipher sync uses: AES-256-GCM under a key made for exactly one item.

use anyhow::{anyhow, Result};
use zeroize::Zeroizing;

/// A key derived from `ikm` for one item, such as one batch: HKDF-SHA256 with the item as salt.
/// Labels are fixed strings, never data.
pub(crate) fn derive_for(ikm: &[u8], item: &[u8], label: &str) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    hkdf::Hkdf::<sha2::Sha256>::new(Some(item), ikm)
        .expand(label.as_bytes(), out.as_mut())
        .expect("32 bytes is a valid HKDF length");
    out
}

/// AES-256-GCM under a key used for one message only, so a fixed nonce is safe: every caller
/// derives `key` per item with `derive_for`, and an item is sealed once.
pub(crate) fn seal_once(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    use aes_gcm::aead::{Aead as _, KeyInit, Payload};
    let cipher = aes_gcm::Aes256Gcm::new(key.into());
    cipher.encrypt(&Default::default(), Payload { msg: plaintext, aad }).map_err(|_| anyhow!("sealing failed"))
}

pub(crate) fn open_once(key: &[u8; 32], aad: &[u8], ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    use aes_gcm::aead::{Aead as _, KeyInit, Payload};
    let cipher = aes_gcm::Aes256Gcm::new(key.into());
    cipher
        .decrypt(&Default::default(), Payload { msg: ciphertext, aad })
        .map(Zeroizing::new)
        .map_err(|_| anyhow!("this batch does not open: wrong key, or it was changed"))
}
