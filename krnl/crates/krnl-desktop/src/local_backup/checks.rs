//! A disposable record of successful checks. Restore never consults it.
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::Result;
use hmac::{Hmac, Mac};
use krnl_api::snapshot::{local, write_durably};
use sha2::Sha256;

type Record = BTreeMap<u64, (u64, SystemTime)>;

pub(super) struct Checks<'a> {
    path: PathBuf,
    key: &'a [u8; 32],
    passed: Record,
    dirty: bool,
}

// A different database key or even a valid JSON edit invalidates the whole record.
fn signature(key: &[u8; 32], data: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(b"krnl-local-backup-checks-v1");
    mac.update(data);
    mac
}

fn read(path: &Path, key: &[u8; 32]) -> Option<Record> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 64 * 1024 {
        return None;
    }
    let file = fs::read(path).ok()?;
    let (tag, data) = file.split_at_checked(32)?;
    signature(key, data).verify_slice(tag).ok()?;
    serde_json::from_slice(data).ok()
}

impl<'a> Checks<'a> {
    pub fn load(dir: &Path, key: &'a [u8; 32]) -> Self {
        let path = dir.join(".verified");
        let passed = read(&path, key).unwrap_or_default();
        Self { path, key, passed, dirty: false }
    }

    pub fn save(&self) {
        if self.dirty {
            if let Err(e) = self.write() {
                tracing::warn!("could not save local backup checks: {e:#}");
            }
        }
    }

    fn write(&self) -> Result<()> {
        let data = serde_json::to_vec(&self.passed)?;
        let mut bytes = signature(self.key, &data).finalize().into_bytes().to_vec();
        bytes.extend(data);
        write_durably(&self.path, &bytes)
    }

    pub fn forget(&mut self, at: u64) {
        self.dirty |= self.passed.remove(&at).is_some();
    }

    pub fn remember(&mut self, at: u64, meta: &fs::Metadata) {
        if let Ok(modified) = meta.modified() {
            self.passed.insert(at, (meta.len(), modified));
            self.dirty = true;
        }
    }

    pub fn verified(&mut self, at: u64, path: &Path, meta: &fs::Metadata) -> bool {
        let stamp = meta.modified().ok().map(|time| (meta.len(), time));
        if stamp.is_some() && stamp.as_ref() == self.passed.get(&at) && fs::File::open(path).is_ok() {
            return true;
        }
        self.forget(at);
        if local::verify(path, self.key).is_err() {
            return false;
        }
        self.remember(at, meta);
        true
    }
}
