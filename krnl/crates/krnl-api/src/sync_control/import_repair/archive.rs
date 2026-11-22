//! Read the same archive twice. The tagged hash is the namespace used by the old importer.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use anyhow::{ensure, Context, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::Refusal;

pub(super) struct Archive {
    file: File,
    pub digest: [u8; 32],
    pub namespace: String,
}

impl Archive {
    pub fn open(path: &Path) -> Result<Self> {
        let unavailable = || {
            Refusal::new("import_archive_unavailable", "Select the original workspace export file. If it is unavailable, this profile can still be used locally.")
        };
        ensure!(path.is_absolute() && path.metadata().is_ok_and(|metadata| metadata.is_file()), unavailable());
        let mut file = File::open(path).map_err(|_| unavailable())?;
        ensure!(file.metadata().is_ok_and(|metadata| metadata.is_file()), unavailable());
        let mut reader = Hashing::new(&mut file);
        io::copy(&mut reader, &mut io::sink()).map_err(|_| unavailable())?;
        let digest = reader.full.finalize().into();
        let namespace = hex::encode(&reader.legacy.finalize()[..8]);
        file.seek(SeekFrom::Start(0))?;
        Ok(Self { file, digest, namespace })
    }

    pub fn read(&mut self, mut visit: impl FnMut(Value) -> Result<()>) -> Result<()> {
        let mut archive = BufReader::new(flate2::read::MultiGzDecoder::new(Hashing::new(&mut self.file)));
        let mut line = String::new();
        while archive.read_line(&mut line)? != 0 {
            visit(serde_json::from_str(&line).context("invalid archive line")?)?;
            line.clear();
        }
        let mut reader = archive.into_inner().into_inner();
        io::copy(&mut reader, &mut io::sink())?;
        ensure!(<[u8; 32]>::from(reader.full.finalize()) == self.digest, Refusal::mismatch());
        Ok(())
    }
}

struct Hashing<R> {
    inner: R,
    full: Sha256,
    legacy: Sha256,
}

impl<R> Hashing<R> {
    fn new(inner: R) -> Self {
        let mut legacy = Sha256::new();
        legacy.update(b"krnl-import\0");
        Self { inner, full: Sha256::new(), legacy }
    }
}

impl<R: Read> Read for Hashing<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buf)?;
        self.full.update(&buf[..count]);
        self.legacy.update(&buf[..count]);
        Ok(count)
    }
}
