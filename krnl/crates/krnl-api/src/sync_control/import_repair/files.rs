//! Check the original archive byte records for promoted storage rows without a checksum.

use std::collections::BTreeMap;

use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::Refusal;

pub(super) struct FileWitness {
    pub size: u64,
    pub digest: [u8; 32],
}

struct Expected {
    local: FileWitness,
    verified: bool,
}

struct Pending {
    id: String,
    offset: u64,
    hash: Sha256,
    declared: Option<[u8; 32]>,
}

#[derive(Default)]
pub(super) struct FileProofs {
    expected: BTreeMap<String, Expected>,
    pending: Option<Pending>,
}

impl FileProofs {
    pub fn expect(&mut self, id: &str, local: FileWitness) {
        self.expected.insert(id.into(), Expected { local, verified: false });
    }

    pub fn begin(&mut self, line: &Value) -> Result<()> {
        let Some(id) = line["id"].as_str() else { return Ok(()) };
        let Some(expected) = self.expected.get(id) else { return Ok(()) };
        ensure!(!expected.verified && line["size"].as_u64() == Some(expected.local.size), Refusal::attachment(id));
        let declared = match line.get("sha256") {
            None | Some(Value::Null) => None,
            Some(Value::String(sha)) if sha.is_empty() => None,
            Some(Value::String(sha)) => Some(checksum(sha, id)?),
            _ => return Err(Refusal::attachment(id).into()),
        };
        self.pending = Some(Pending { id: id.into(), offset: 0, hash: Sha256::new(), declared });
        Ok(())
    }

    pub fn bytes(&mut self, line: &Value) -> Result<()> {
        let Some(pending) = self.pending.as_mut() else { return Ok(()) };
        let id = &pending.id;
        ensure!(
            line["id"].as_str() == Some(id.as_str()) && line["at"].as_u64() == Some(pending.offset),
            Refusal::attachment(id)
        );
        let data = line["data"].as_str().ok_or_else(|| Refusal::attachment(id))?;
        let chunk = STANDARD.decode(data).map_err(|_| Refusal::attachment(id))?;
        pending.offset = pending.offset.checked_add(chunk.len() as u64).ok_or_else(|| Refusal::attachment(id))?;
        ensure!(pending.offset <= self.expected[id].local.size, Refusal::attachment(id));
        pending.hash.update(chunk);
        Ok(())
    }

    pub fn finish_file(&mut self) -> Result<()> {
        let Some(pending) = self.pending.take() else { return Ok(()) };
        let expected = self.expected.get_mut(&pending.id).expect("only requested files are read");
        let digest: [u8; 32] = pending.hash.finalize().into();
        ensure!(
            pending.offset == expected.local.size
                && digest == expected.local.digest
                && pending.declared.is_none_or(|declared| declared == digest),
            Refusal::attachment(&pending.id)
        );
        expected.verified = true;
        Ok(())
    }

    pub fn verified(&self) -> Result<impl Iterator<Item = &str> + '_> {
        for (id, expected) in &self.expected {
            ensure!(expected.verified, Refusal::attachment(id));
        }
        Ok(self.expected.keys().map(String::as_str))
    }
}

pub(super) fn checksum(value: &str, id: &str) -> Result<[u8; 32]> {
    hex::decode(value)
        .or_else(|_| STANDARD.decode(value))
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| Refusal::attachment(id).into())
}

#[cfg(test)]
mod tests {
    use krnl_core::Table;
    use serde_json::json;

    use super::*;

    const ID: &str = "original-storage-row";

    fn expected() -> FileProofs {
        let mut files = FileProofs::default();
        files.expect(ID, FileWitness { size: 4, digest: Sha256::digest(b"data").into() });
        files
    }

    fn refusal(error: anyhow::Error) {
        let error = error.downcast::<Refusal>().unwrap();
        assert_eq!(error.code, "import_row_unverified");
        assert_eq!(error.row, Some((Table::Storage.name().into(), ID.into())));
    }

    #[test]
    fn sync_repair_accepts_complete_original_bytes_without_a_checksum() {
        let mut files = expected();
        files.begin(&json!({"id":ID,"size":4})).unwrap();
        files.bytes(&json!({"id":ID,"at":0,"data":STANDARD.encode(b"da")})).unwrap();
        files.bytes(&json!({"id":ID,"at":2,"data":STANDARD.encode(b"ta")})).unwrap();
        files.finish_file().unwrap();
        assert_eq!(files.verified().unwrap().collect::<Vec<_>>(), [ID]);
        refusal(files.begin(&json!({"id":ID,"size":4})).unwrap_err());
    }

    #[test]
    fn sync_repair_names_a_promoted_file_with_missing_or_changed_original_bytes() {
        let mut files = expected();
        refusal(files.verified().err().unwrap());
        files.begin(&json!({"id":ID,"size":4})).unwrap();
        files.bytes(&json!({"id":ID,"at":0,"data":STANDARD.encode(b"fake")})).unwrap();
        refusal(files.finish_file().unwrap_err());
        let mut files = expected();
        files.begin(&json!({"id":ID,"size":4})).unwrap();
        files.bytes(&json!({"id":ID,"at":0,"data":STANDARD.encode(b"da")})).unwrap();
        refusal(files.finish_file().unwrap_err());
    }

    #[test]
    fn sync_repair_refuses_out_of_order_or_wrong_file_bytes() {
        let mut files = expected();
        files.begin(&json!({"id":ID,"size":4})).unwrap();
        refusal(files.bytes(&json!({"id":ID,"at":1,"data":STANDARD.encode(b"data")})).unwrap_err());
        refusal(files.bytes(&json!({"id":"other","at":0,"data":STANDARD.encode(b"data")})).unwrap_err());
    }
}
