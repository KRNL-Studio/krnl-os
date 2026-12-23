//! Hosted backup v2 envelope. See docs/backup-protocol.md for the byte layout.

use std::fs::File;
use std::io::{Read, Seek, Write};

use aes_gcm::{aead::Nonce, AeadInOut, Aes256Gcm, KeyInit};
use anyhow::{anyhow, ensure, Context, Result};
use ring::{hkdf, rand};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

pub(super) const MAGIC: &[u8; 8] = b"KRNLBKP2";
pub(super) const CHUNK: usize = 1024 * 1024;
const LEVEL: i32 = 1;
const DOMAIN: &[u8] = b"KRNL OS hosted backup v2 AES-256-GCM";
pub(super) const HEADER: usize = 48;
const TAG: usize = 16;
const FOOTER: usize = 40;

struct FrameKey {
    key: Aes256Gcm,
    header: [u8; HEADER],
    binding: [u8; 32],
}

impl FrameKey {
    fn new(header: [u8; HEADER], key: &[u8; 32], bucket: &str, object: &str) -> Result<Self> {
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, &header[8..40]);
        let prk = salt.extract(key);
        let info = [DOMAIN];
        let okm = prk.expand(&info, hkdf::HKDF_SHA256).map_err(|_| anyhow!("deriving the backup key"))?;
        let mut raw = Zeroizing::new([0u8; 32]);
        okm.fill(&mut raw[..]).map_err(|_| anyhow!("deriving the backup key"))?;
        let key = Aes256Gcm::new((&*raw).into());
        let binding = Sha256::new()
            .chain_update((bucket.len() as u64).to_be_bytes())
            .chain_update(bucket)
            .chain_update(object)
            .finalize()
            .into();
        Ok(Self { key, header, binding })
    }

    fn frame(&self, index: u64, footer: bool, size: [u8; 4]) -> (Nonce<Aes256Gcm>, [u8; 93]) {
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&index.to_be_bytes());
        let mut aad = [0u8; 93];
        aad[..HEADER].copy_from_slice(&self.header);
        aad[48..80].copy_from_slice(&self.binding);
        aad[80..88].copy_from_slice(&index.to_be_bytes());
        aad[88] = u8::from(footer);
        aad[89..].copy_from_slice(&size);
        (nonce.into(), aad)
    }
}

pub(super) struct Writer<'a> {
    out: &'a mut File,
    cipher: FrameKey,
    database_bytes: u64,
    written: u64,
    frames: u64,
    database_hash: Sha256,
    object_hash: Sha256,
    compressor: zstd::bulk::Compressor<'static>,
    compressed: Zeroizing<Vec<u8>>,
}

impl<'a> Writer<'a> {
    pub(super) fn new(
        out: &'a mut File,
        key: &[u8; 32],
        bucket: &str,
        object: &str,
        database_bytes: u64,
    ) -> Result<Self> {
        ensure!(database_bytes > 0, "the backup database is empty");
        let mut header = [0u8; HEADER];
        header[..8].copy_from_slice(MAGIC);
        rand::SecureRandom::fill(&rand::SystemRandom::new(), &mut header[8..40])
            .map_err(|_| anyhow!("generating backup salt"))?;
        header[40..].copy_from_slice(&database_bytes.to_be_bytes());
        let cipher = FrameKey::new(header, key, bucket, object)?;
        out.write_all(&header)?;
        Ok(Self {
            out,
            cipher,
            database_bytes,
            written: 0,
            frames: 0,
            database_hash: Sha256::new(),
            object_hash: Sha256::new().chain_update(header),
            compressor: zstd::bulk::Compressor::new(LEVEL)?,
            compressed: Zeroizing::new(Vec::with_capacity(zstd::zstd_safe::compress_bound(CHUNK) + TAG)),
        })
    }

    pub(super) fn chunk(&mut self, data: &[u8]) -> Result<()> {
        let expected = (self.database_bytes - self.written).min(CHUNK as u64);
        ensure!(expected > 0 && data.len() as u64 == expected, "the backup database changed size");
        self.database_hash.update(data);
        self.written += expected;
        self.compressed.clear();
        self.compressor.compress_to_buffer(data, &mut *self.compressed)?;
        self.write_frame(false)
    }

    fn write_frame(&mut self, footer: bool) -> Result<()> {
        let size = u32::try_from(self.compressed.len() + TAG)?.to_be_bytes();
        let index = self.frames;
        self.frames = index.checked_add(1).context("too many backup frames")?;
        let (nonce, aad) = self.cipher.frame(index, footer, size);
        self.cipher
            .key
            .encrypt_in_place(&nonce, &aad, &mut *self.compressed)
            .map_err(|_| anyhow!("encrypting a backup frame"))?;
        self.out.write_all(&size)?;
        self.out.write_all(&self.compressed)?;
        self.object_hash.update(size);
        self.object_hash.update(&self.compressed);
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<(u64, String)> {
        ensure!(self.written == self.database_bytes, "the backup database is cut short");
        self.compressed.clear();
        self.compressed.extend_from_slice(&self.written.to_be_bytes());
        self.compressed.extend_from_slice(&std::mem::take(&mut self.database_hash).finalize());
        self.write_frame(true)?;
        Ok((self.out.metadata()?.len(), hex::encode(self.object_hash.finalize())))
    }
}

fn read_frame<'a>(
    input: &mut impl Read,
    cipher: &FrameKey,
    index: u64,
    footer: bool,
    encrypted: &'a mut Vec<u8>,
) -> Result<&'a [u8]> {
    let mut size = [0; 4];
    input.read_exact(&mut size).context("the backup frame is cut short")?;
    let length = u32::from_be_bytes(size) as usize;
    if footer {
        ensure!(length == FOOTER + TAG, "the backup footer has an invalid length");
    } else {
        ensure!(
            (TAG + 1..=zstd::zstd_safe::compress_bound(CHUNK) + TAG).contains(&length),
            "the backup frame has an invalid length"
        );
    }
    encrypted.as_mut_slice().zeroize();
    encrypted.resize(length, 0);
    input.read_exact(encrypted).context("the backup frame is cut short")?;
    let (nonce, aad) = cipher.frame(index, footer, size);
    cipher.key.decrypt_in_place(&nonce, &aad, encrypted).map_err(|_| anyhow!("backup authentication failed"))?;
    Ok(encrypted)
}

/// Authenticate and decompress all frames. Each one is authenticated before `consume` sees it. The whole
/// is only good once this returns, so a consumer must be ready to throw away what it was given.
pub(super) fn read(
    input: &mut File,
    key: &[u8; 32],
    bucket: &str,
    object: &str,
    database_bytes: u64,
    mut consume: impl FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    input.rewind()?;
    let mut header = [0; HEADER];
    input.read_exact(&mut header).context("the backup header is cut short")?;
    ensure!(&header[..8] == MAGIC, "the backup header is invalid");
    ensure!(
        database_bytes > 0 && header[40..] == database_bytes.to_be_bytes(),
        "the backup database length differs from its marker"
    );
    let cipher = FrameKey::new(header, key, bucket, object)?;
    let mut encrypted = Zeroizing::new(Vec::with_capacity(zstd::zstd_safe::compress_bound(CHUNK) + TAG));
    let mut data = Zeroizing::new(vec![0; CHUNK]);
    let mut decompressor = zstd::bulk::Decompressor::new()?;
    let mut hash = Sha256::new();
    let mut remaining = database_bytes;
    let mut index = 0;
    while remaining != 0 {
        let compressed = read_frame(input, &cipher, index, false, &mut encrypted)?;
        let expected = remaining.min(CHUNK as u64) as usize;
        let actual = decompressor.decompress_to_buffer(compressed, &mut data[..expected])?;
        ensure!(actual == expected, "the decompressed backup frame has an invalid length");
        hash.update(&data[..actual]);
        consume(&data[..actual])?;
        data[..actual].zeroize();
        remaining -= actual as u64;
        index += 1;
    }
    let footer = read_frame(input, &cipher, index, true, &mut encrypted)?;
    ensure!(footer[..8] == database_bytes.to_be_bytes(), "the backup footer has an invalid database length");
    ensure!(footer[8..] == hash.finalize()[..], "the backup database does not match its authenticated hash");
    ensure!(input.read(&mut [0])? == 0, "there are extra bytes after the backup footer");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_backup_cipher_has_a_zeroising_drop() {
        fn require_zeroising_drop<T: zeroize::ZeroizeOnDrop>(_: &T) {}
        let frame = FrameKey::new([0; HEADER], &[0; 32], "bucket", "object").unwrap();
        require_zeroising_drop(&frame.key);
    }

    #[test]
    fn frames_are_compatible_with_the_previous_ring_cipher() {
        use ring::aead;

        let mut header = [7; HEADER];
        header[..8].copy_from_slice(MAGIC);
        let input_key = [5; 32];
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, &header[8..40]);
        let prk = salt.extract(&input_key);
        let info = [DOMAIN];
        let mut legacy_key = [0; 32];
        prk.expand(&info, &aead::AES_256_GCM).unwrap().fill(&mut legacy_key).unwrap();
        let legacy = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &legacy_key).unwrap());

        let plaintext = b"compressed page bytes";
        let size = ((plaintext.len() + TAG) as u32).to_be_bytes();
        let index = 9u64;
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&index.to_be_bytes());
        let binding = Sha256::new().chain_update(6u64.to_be_bytes()).chain_update(b"bucket").chain_update(b"object");
        let aad = [header.as_slice(), &binding.finalize(), &index.to_be_bytes(), &[0], &size].concat();
        let mut stored = plaintext.to_vec();
        legacy
            .seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce), aead::Aad::from(aad), &mut stored)
            .unwrap();

        let cipher = FrameKey::new(header, &input_key, "bucket", "object").unwrap();
        let (nonce, aad) = cipher.frame(index, false, size);
        let mut sealed = plaintext.to_vec();
        cipher.key.encrypt_in_place(&nonce, &aad, &mut sealed).unwrap();
        assert_eq!(sealed, stored);
        let encoded = [size.as_slice(), &stored].concat();
        let mut read = Vec::new();
        assert_eq!(read_frame(&mut encoded.as_slice(), &cipher, index, false, &mut read).unwrap(), plaintext);
    }

    #[test]
    fn the_writer_refuses_empty_images_and_exhausted_frame_counters() {
        let dir = krnl_store::test_support::test_dir("krnl-backup-frame-counter-");
        let mut out = File::create(dir.path().join("backup")).unwrap();
        let key = [5; 32];
        let err = Writer::new(&mut out, &key, "bucket", "object", 0).err().unwrap();
        assert!(err.to_string().contains("empty"), "{err:#}");
        assert_eq!(out.metadata().unwrap().len(), 0);
        let mut writer = Writer::new(&mut out, &key, "bucket", "object", 1).unwrap();
        writer.frames = u64::MAX;
        let err = writer.chunk(&[0]).unwrap_err();
        assert!(err.to_string().contains("too many backup frames"), "{err:#}");
        assert_eq!(writer.out.metadata().unwrap().len(), HEADER as u64);
    }
}
