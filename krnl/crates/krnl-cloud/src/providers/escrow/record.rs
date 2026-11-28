//! Version 1 escrow envelope. See docs/cloud.md for the byte layout.

use aes_gcm::{aead::Tag, AeadInOut, Aes256Gcm};
use chacha20::{rand_core::SeedableRng, ChaCha20Rng};
use curve25519_dalek::{montgomery::MontgomeryPoint, traits::IsIdentity};
#[cfg(any(unix, test))]
use hpke::{aead::AeadTag, OpModeR};
use hpke::{inout::InOutBuf, Deserializable, Kem as _, OpModeS, Serializable};
use rand::{rngs::OsRng, RngCore};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::providers::{Error, Result};

type Kem = hpke::kem::X25519HkdfSha256;
type Aead = hpke::aead::AesGcm256;
type Kdf = hpke::kdf::HkdfSha256;
pub(super) type PublicKey = <Kem as hpke::Kem>::PublicKey;
pub(super) type PrivateKey = <Kem as hpke::Kem>::PrivateKey;

const MAGIC: &[u8; 8] = b"KRNLESC1";
const INFO: &[u8] = b"KRNL Cloud escrow v1 recovery";
const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const RECOVERY_BYTES: usize = KEY_BYTES * 2 + PAYLOAD_BYTES + TAG_BYTES;
pub(super) const PAYLOAD_BYTES: usize = 96;
pub(super) const RECORD_BYTES: usize = MAGIC.len() + RECOVERY_BYTES + NONCE_BYTES + PAYLOAD_BYTES + TAG_BYTES;
pub(super) type Payload = Zeroizing<[u8; PAYLOAD_BYTES]>;

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Keys,
    R2,
}

impl Kind {
    pub(super) fn object(self, workspace: Uuid) -> String {
        match self {
            Self::Keys => workspace.to_string(),
            Self::R2 => format!("{workspace}/r2"),
        }
    }

    fn binding(self, workspace: Uuid) -> [u8; 25] {
        let mut binding = [0; 25];
        binding[..8].copy_from_slice(MAGIC);
        binding[8..24].copy_from_slice(workspace.as_bytes());
        binding[24] = match self {
            Self::Keys => 1,
            Self::R2 => 2,
        };
        binding
    }
}

pub(super) fn public_key(bytes: &[u8; KEY_BYTES]) -> Result<PublicKey> {
    let point = MontgomeryPoint(*bytes).to_edwards(0).ok_or(Error::Escrow)?;
    // Compare bytes because Montgomery point equality can reduce non-canonical inputs.
    if point.is_identity() || !point.is_torsion_free() || point.to_montgomery().as_bytes() != bytes {
        return Err(Error::Escrow);
    }
    PublicKey::from_bytes(bytes).map_err(|_| Error::Escrow)
}

pub(super) fn private_key(bytes: &[u8; KEY_BYTES]) -> Result<PrivateKey> {
    if *bytes == [0; KEY_BYTES] {
        return Err(Error::Escrow);
    }
    PrivateKey::from_bytes(bytes).map_err(|_| Error::Escrow)
}

pub(super) fn derive_public_key(private: &PrivateKey) -> PublicKey {
    Kem::sk_to_pk(private)
}

pub(super) fn seal(
    cipher: &Aes256Gcm,
    public: &PublicKey,
    kind: Kind,
    workspace: Uuid,
    plain: &Payload,
) -> Result<Vec<u8>> {
    let binding = kind.binding(workspace);
    let mut nonce = [0; NONCE_BYTES];
    OsRng.try_fill_bytes(&mut nonce).map_err(|_| Error::Random)?;
    let mut seed = Zeroizing::new([0; KEY_BYTES]);
    OsRng.try_fill_bytes(seed.as_mut()).map_err(|_| Error::Random)?;
    let mut rng = ChaCha20Rng::from_seed(*seed);
    let mut offline = Zeroizing::new(**plain);
    let (enc, offline_tag) = hpke::single_shot_seal_inout_detached_with_rng::<Aead, Kdf, Kem>(
        &OpModeS::Base,
        public,
        INFO,
        InOutBuf::from(offline.as_mut()),
        &binding,
        &mut rng,
    )
    .map_err(|_| Error::Escrow)?;

    let mut record = Vec::with_capacity(RECORD_BYTES);
    record.extend_from_slice(MAGIC);
    record.extend_from_slice(&public.to_bytes());
    record.extend_from_slice(&enc.to_bytes());
    record.extend_from_slice(offline.as_slice());
    record.extend_from_slice(&offline_tag.to_bytes());
    record.extend_from_slice(&nonce);

    // Authenticate the recovery copy and recipient before the worker can use the record.
    let aad = [binding.as_slice(), &record[MAGIC.len()..]].concat();
    let mut worker = Zeroizing::new(**plain);
    let worker_tag = cipher
        .encrypt_inout_detached(&nonce.into(), &aad, InOutBuf::from(worker.as_mut()))
        .map_err(|_| Error::Escrow)?;
    record.extend_from_slice(worker.as_slice());
    record.extend_from_slice(&worker_tag);
    Ok(record)
}

struct Record<'a> {
    recovery: &'a [u8; RECOVERY_BYTES],
    nonce: &'a [u8; NONCE_BYTES],
    worker: &'a [u8; PAYLOAD_BYTES + TAG_BYTES],
}

impl<'a> Record<'a> {
    fn parse(record: &'a [u8], public: &PublicKey) -> Result<Self> {
        let rest = record.strip_prefix(MAGIC).ok_or(Error::Escrow)?;
        let (recovery, rest) = rest.split_first_chunk::<RECOVERY_BYTES>().ok_or(Error::Escrow)?;
        let (nonce, worker) = rest.split_first_chunk::<NONCE_BYTES>().ok_or(Error::Escrow)?;
        let worker = worker.try_into().map_err(|_| Error::Escrow)?;
        if recovery[..KEY_BYTES] != public.to_bytes()[..] {
            return Err(Error::Escrow);
        }
        Ok(Self { recovery, nonce, worker })
    }
}

pub(super) fn open_worker(
    cipher: &Aes256Gcm,
    public: &PublicKey,
    kind: Kind,
    workspace: Uuid,
    bytes: &[u8],
) -> Result<Payload> {
    let record = Record::parse(bytes, public)?;
    let (ciphertext, tag) = record.worker.split_at(PAYLOAD_BYTES);
    let tag = Tag::<Aes256Gcm>::try_from(tag).map_err(|_| Error::Escrow)?;
    let binding = kind.binding(workspace);
    let aad = [binding.as_slice(), record.recovery, record.nonce].concat();
    let mut plain = Zeroizing::new([0; PAYLOAD_BYTES]);
    cipher
        .decrypt_inout_detached(
            &(*record.nonce).into(),
            &aad,
            InOutBuf::new(ciphertext, plain.as_mut()).map_err(|_| Error::Escrow)?,
            &tag,
        )
        .map_err(|_| Error::Escrow)?;
    Ok(plain)
}

#[cfg(any(unix, test))]
pub(super) fn open_recovery(private: &PrivateKey, kind: Kind, workspace: Uuid, bytes: &[u8]) -> Result<Payload> {
    let record = Record::parse(bytes, &derive_public_key(private))?;
    let enc = <Kem as hpke::Kem>::EncappedKey::from_bytes(&record.recovery[KEY_BYTES..2 * KEY_BYTES])
        .map_err(|_| Error::Escrow)?;
    let (ciphertext, tag) = record.recovery[2 * KEY_BYTES..].split_at(PAYLOAD_BYTES);
    let tag = AeadTag::<Aead>::from_bytes(tag).map_err(|_| Error::Escrow)?;
    let mut plain = Zeroizing::new([0; PAYLOAD_BYTES]);
    hpke::single_shot_open_inout_detached::<Aead, Kdf, Kem>(
        &OpModeR::Base,
        private,
        &enc,
        INFO,
        InOutBuf::new(ciphertext, plain.as_mut()).map_err(|_| Error::Escrow)?,
        &kind.binding(workspace),
        &tag,
    )
    .map_err(|_| Error::Escrow)?;
    Ok(plain)
}
