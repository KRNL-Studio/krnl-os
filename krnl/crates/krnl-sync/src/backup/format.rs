//! Checkpoint encryption and the public upload manifest from docs/backup-protocol.md §4.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use anyhow::{ensure, Context, Result};
use krnl_identity::backup::{CheckpointRef, MAX_COUNTER};
use krnl_identity::{Hash32, RecoveryWords, WorkspaceId};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::aead::{open_once, seal_once};

pub const PART_BYTES: usize = 2 * 1024 * 1024;
pub const PART_COUNT: usize = 64;
const TAG_BYTES: usize = 16;
pub(crate) const PAYLOAD_BYTES: usize = PART_BYTES - TAG_BYTES;
const WRAP_BYTES: usize = 12 + 32 + TAG_BYTES;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reference {
    pub generation: u64,
    pub digest: Hex<32>,
}

impl From<CheckpointRef> for Reference {
    fn from(point: CheckpointRef) -> Self {
        Self { generation: point.generation, digest: Hex(point.digest.0) }
    }
}

impl From<Reference> for CheckpointRef {
    fn from(point: Reference) -> Self {
        Self { generation: point.generation, digest: Hash32(point.digest.0) }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hex<const N: usize>(#[serde(with = "lower_hex")] pub [u8; N]);

impl<const N: usize> std::fmt::Debug for Hex<N> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Hex(..)")
    }
}

mod lower_hex {
    use super::*;

    pub fn serialize<S: Serializer, const N: usize>(value: &[u8; N], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&hex::encode(value))
    }

    pub fn deserialize<'de, D: Deserializer<'de>, const N: usize>(deserializer: D) -> Result<[u8; N], D::Error> {
        let value = String::deserialize(deserializer)?;
        parse_hex(&value).map_err(serde::de::Error::custom)
    }
}

pub fn parse_hex<const N: usize>(value: &str) -> Result<[u8; N]> {
    ensure!(
        value.len() == 2 * N && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "invalid lower-case backup hex"
    );
    let mut decoded = [0; N];
    hex::decode_to_slice(value, &mut decoded)?;
    Ok(decoded)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    pub size: usize,
    pub sha256: Hex<32>,
}

impl Part {
    pub(crate) fn from_bytes(bytes: &[u8]) -> Self {
        Self { size: bytes.len(), sha256: Hex(sha256(bytes)) }
    }

    pub fn verify(&self, bytes: &[u8]) -> Result<()> {
        ensure!(*self == Self::from_bytes(bytes), "backup part length or digest mismatch");
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub version: u16,
    pub upload_id: Hex<16>,
    pub generation: u64,
    pub control_generation: u64,
    pub head: Hex<32>,
    pub parts: Vec<Part>,
}

impl Manifest {
    pub fn validate(&self) -> Result<()> {
        ensure!(self.version == 1, "unsupported backup manifest version");
        ensure!(
            (1..=MAX_COUNTER).contains(&self.generation) && (1..=MAX_COUNTER).contains(&self.control_generation),
            "invalid backup manifest generation"
        );
        ensure!((1..=PART_COUNT).contains(&self.parts.len()), "invalid backup part count");
        for part in &self.parts {
            ensure!((1..=PART_BYTES).contains(&part.size), "invalid backup part size");
        }
        Ok(())
    }

    pub fn reference(&self) -> Result<CheckpointRef> {
        self.validate()?;
        Ok(CheckpointRef { generation: self.generation, digest: Hash32(sha256(&canonical(self)?)) })
    }

    fn part_parameters(
        &self,
        target: Target,
        index: usize,
        master: &[u8; 32],
    ) -> Result<(Zeroizing<[u8; 32]>, Vec<u8>)> {
        let workspace = Hex(target.workspace.0 .0);
        let info = labelled("part key", &json!([workspace, target.backup_id, self.generation, index]))?;
        let aad = labelled(
            "part aad",
            &json!([
                self.version,
                workspace,
                target.backup_id,
                self.upload_id,
                self.generation,
                self.control_generation,
                self.head,
                index
            ]),
        )?;
        let mut key = Zeroizing::new([0; 32]);
        hkdf::Hkdf::<Sha256>::new(Some(&self.upload_id.0), master)
            .expand(&info, key.as_mut())
            .expect("32 bytes is a valid HKDF length");
        Ok((key, aad))
    }

    fn wrap_aad(&self, target: Target) -> Result<Vec<u8>> {
        labelled("wrap", &json!([Hex(target.workspace.0 .0), target.backup_id, self.upload_id, self.generation]))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub workspace: WorkspaceId,
    pub backup_id: Hex<32>,
}

/// Hold separately from device identity. Both values are needed for unattended checkpoints,
/// because each upload wraps its master key to fresh associated data.
pub struct BackupKeys {
    master: Zeroizing<[u8; 32]>,
    wrapping: Zeroizing<[u8; 32]>,
}

impl BackupKeys {
    pub fn generate(words: &RecoveryWords, workspace: WorkspaceId) -> Self {
        Self { master: krnl_identity::crypto::random32(), wrapping: words.backup_wrapping_key(workspace) }
    }

    pub fn from_keychain(master: Zeroizing<[u8; 32]>, wrapping: Zeroizing<[u8; 32]>) -> Self {
        Self { master, wrapping }
    }

    pub fn keychain_material(&self) -> (&[u8; 32], &[u8; 32]) {
        (&self.master, &self.wrapping)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Ciphertext {
    pub manifest: Manifest,
    pub parts: Vec<Vec<u8>>,
}

impl Ciphertext {
    pub fn verify_parts(&self) -> Result<()> {
        self.manifest.validate()?;
        ensure!(self.parts.len() == self.manifest.parts.len(), "missing or unexpected backup parts");
        for (index, (part, bytes)) in self.manifest.parts.iter().zip(&self.parts).enumerate() {
            part.verify(bytes).with_context(|| format!("checkpoint part {index}"))?;
        }
        Ok(())
    }
}

pub(crate) fn encrypt(
    target: Target,
    base: Option<CheckpointRef>,
    control_generation: u64,
    head: Hash32,
    keys: &BackupKeys,
    private_manifest: &[u8],
    payload: &[u8],
) -> Result<Ciphertext> {
    let random = krnl_identity::crypto::random32();
    let upload_id = Hex(random[..16].try_into()?);
    let nonce = random[16..28].try_into()?;
    let generation = base.map_or(0, |p| p.generation).checked_add(1).context("backup generation exhausted")?;
    let header = Manifest { version: 1, upload_id, generation, control_generation, head: Hex(head.0), parts: vec![] };
    encrypt_with_header(target, keys, header, nonce, private_manifest, payload)
}

fn encrypt_with_header(
    target: Target,
    keys: &BackupKeys,
    mut manifest: Manifest,
    nonce: [u8; 12],
    private_manifest: &[u8],
    payload: &[u8],
) -> Result<Ciphertext> {
    ensure!(
        private_manifest.len() <= PART_BYTES - WRAP_BYTES - TAG_BYTES,
        "private backup manifest exceeds part limit"
    );
    ensure!(payload.len().div_ceil(PAYLOAD_BYTES) < PART_COUNT, "checkpoint exceeds backup part limit");
    let wrapped = Aes256Gcm::new((&*keys.wrapping).into())
        .encrypt((&nonce).into(), Payload { msg: &*keys.master, aad: &manifest.wrap_aad(target)? })
        .map_err(|_| anyhow::anyhow!("backup key wrapping failed"))?;
    let mut parts = Vec::new();
    for (index, plain) in std::iter::once(private_manifest).chain(payload.chunks(PAYLOAD_BYTES)).enumerate() {
        let (key, aad) = manifest.part_parameters(target, index, &keys.master)?;
        let encrypted = seal_once(&key, &aad, plain)?;
        parts.push(if index == 0 { [&nonce[..], &wrapped, &encrypted].concat() } else { encrypted });
    }
    manifest.parts = parts.iter().map(|bytes| Part::from_bytes(bytes)).collect();
    let checkpoint = Ciphertext { manifest, parts };
    checkpoint.verify_parts()?;
    Ok(checkpoint)
}

pub(crate) struct Plaintext {
    pub manifest: Zeroizing<Vec<u8>>,
    pub payload: Zeroizing<Vec<u8>>,
}

pub(crate) fn decrypt(target: Target, words: &RecoveryWords, ciphertext: &Ciphertext) -> Result<Plaintext> {
    ciphertext.verify_parts()?;
    let manifest = &ciphertext.manifest;
    let first = &ciphertext.parts[0];
    ensure!(first.len() >= WRAP_BYTES + TAG_BYTES, "truncated backup key envelope");
    let nonce: &[u8; 12] = first[..12].try_into()?;
    let wrapping = words.backup_wrapping_key(target.workspace);
    let master = Zeroizing::new(
        Aes256Gcm::new((&*wrapping).into())
            .decrypt(nonce.into(), Payload { msg: &first[12..WRAP_BYTES], aad: &manifest.wrap_aad(target)? })
            .map_err(|_| anyhow::anyhow!("backup recovery words or wrapping envelope did not authenticate"))?,
    );
    let master: &[u8; 32] = master.as_slice().try_into()?;
    let (key, aad) = manifest.part_parameters(target, 0, master)?;
    let private_manifest =
        open_once(&key, &aad, &first[WRAP_BYTES..]).context("private backup manifest did not authenticate")?;
    let mut payload = Zeroizing::new(Vec::with_capacity(
        ciphertext.parts.iter().skip(1).map(|part| part.len().saturating_sub(TAG_BYTES)).sum(),
    ));
    for (index, part) in ciphertext.parts.iter().enumerate().skip(1) {
        let (key, aad) = manifest.part_parameters(target, index, master)?;
        let bytes = open_once(&key, &aad, part).with_context(|| format!("backup part {index} did not authenticate"))?;
        payload.extend_from_slice(&bytes);
    }
    Ok(Plaintext { manifest: private_manifest, payload })
}

pub(crate) fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(crate) fn canonical(value: &impl Serialize) -> Result<Vec<u8>> {
    let mut value = serde_json::to_value(value)?;
    value.sort_all_objects();
    Ok(serde_json::to_vec(&value)?)
}

fn labelled(domain: &str, value: &Value) -> Result<Vec<u8>> {
    let mut bytes = format!("krnl backup v1 {domain}\0").into_bytes();
    bytes.extend(canonical(value)?);
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target { workspace: WorkspaceId(Hash32([0x11; 32])), backup_id: Hex([0x22; 32]) }
    }

    #[test]
    fn checkpoint_ciphertext_and_manifest_match_the_node_reference_vector() {
        let recovery_vector = format!("{}art", "abandon ".repeat(23));
        let words = RecoveryWords::parse(&recovery_vector).unwrap();
        let keys = BackupKeys::from_keychain(
            krnl_identity::crypto::derive(&[0x55; 32], "test master vector"),
            words.backup_wrapping_key(target().workspace),
        );
        let manifest = Manifest {
            version: 1,
            upload_id: Hex([0x33; 16]),
            generation: 1,
            control_generation: 7,
            head: Hex([0x44; 32]),
            parts: vec![],
        };
        // Independently encoded with Node AES-GCM/HKDF and backup.test-client.ts hashJson.
        let checkpoint =
            encrypt_with_header(target(), &keys, manifest, [0x66; 12], b"private manifest", b"private history")
                .unwrap();
        assert_eq!(
            checkpoint.manifest.parts.iter().map(|part| (part.size, hex::encode(part.sha256.0))).collect::<Vec<_>>(),
            [
                (92, "808311f76ef1e44a99084335ee6c19d2fc70f9cd4b1be420226b733c0cd4078c".into()),
                (31, "aecd3f979adefd781355099717991a7d678458468478dc1f25b19c863fe0dbac".into()),
            ],
        );
        assert_eq!(
            checkpoint.manifest.reference().unwrap().digest.hex(),
            "658f39869e15ebb95ac328c6a69216c6151ace587a0b7c50991c9e5461d31ec8",
        );
        let opened = decrypt(target(), &words, &checkpoint).unwrap();
        assert_eq!(opened.manifest.as_slice(), b"private manifest");
        assert_eq!(opened.payload.as_slice(), b"private history");
    }

    #[test]
    fn refuses_wrong_words_truncation_and_mixed_ciphertext() {
        let (_, words) = krnl_identity::UserKeys::create();
        let (_, wrong) = krnl_identity::UserKeys::create();
        let keys = BackupKeys::generate(&words, target().workspace);
        let new = || encrypt(target(), None, 1, Hash32([1; 32]), &keys, b"manifest", b"history").unwrap();
        let mut checkpoint = new();
        assert!(decrypt(target(), &wrong, &checkpoint).err().unwrap().to_string().contains("wrapping envelope"));
        assert!(decrypt(Target { workspace: WorkspaceId(Hash32([1; 32])), ..target() }, &words, &checkpoint)
            .err()
            .unwrap()
            .to_string()
            .contains("wrapping envelope"),);

        let other = new();
        checkpoint.parts[1] = other.parts[1].clone();
        checkpoint.manifest.parts[1] = other.manifest.parts[1];
        assert!(decrypt(target(), &words, &checkpoint)
            .err()
            .unwrap()
            .to_string()
            .contains("part 1 did not authenticate"));
        checkpoint.parts[1].pop();
        let failure = decrypt(target(), &words, &checkpoint).err().unwrap();
        assert!(format!("{failure:#}").contains("length or digest mismatch"));
        checkpoint.manifest.version += 1;
        assert!(decrypt(target(), &words, &checkpoint).err().unwrap().to_string().contains("unsupported"));
    }
}
