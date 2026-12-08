use std::collections::{HashMap, HashSet};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use krnl_api::storage_s3::{Listed, S3Client, S3Config};
use krnl_store::rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{now, DatabaseConfig};

const ENDPOINT: &str = "KRNL_CLOUD_OPS_S3_ENDPOINT";
const BUCKET: &str = "KRNL_CLOUD_OPS_S3_BUCKET";
const ACCESS_ID: &str = "KRNL_CLOUD_OPS_S3_ACCESS_KEY_ID";
const ACCESS_SECRET: &str = "KRNL_CLOUD_OPS_S3_SECRET_ACCESS_KEY";
const REGION: &str = "KRNL_CLOUD_OPS_S3_REGION";
const PREFIX: &str = "KRNL_CLOUD_OPS_S3_PREFIX";
const INTERVAL: &str = "KRNL_CLOUD_OPS_BACKUP_INTERVAL_SECS";
const DEFAULT_INTERVAL: u64 = 900;
const RETAIN: usize = 96;
const ORPHAN_GRACE_SECS: i64 = 3600;
const MAX_VERIFY_SECS: u64 = 1800;
const DIRECTORY: &str = "control-db";
const MARKER_SUFFIX: &str = ".verified.json";
const PART_SIZE: u64 = 16 * 1024 * 1024;

pub(crate) struct Bucket {
    client: S3Client,
    interval: Duration,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Manifest {
    version: u32,
    pub(super) created_at: i64,
    object: String,
    sha256: String,
    bytes: u64,
}

#[derive(Serialize)]
pub(super) struct Drill {
    backup: Manifest,
    integrity: &'static str,
    counts: Counts,
}

#[derive(Serialize)]
struct Counts {
    accounts: u64,
    workspaces: u64,
    subscriptions: u64,
    resources: u64,
    jobs: u64,
}

impl Bucket {
    pub(super) fn read(get: impl Fn(&str) -> Option<String>) -> Result<Option<Self>> {
        if [ENDPOINT, BUCKET, ACCESS_ID, ACCESS_SECRET, REGION, PREFIX, INTERVAL].iter().all(|name| get(name).is_none())
        {
            return Ok(None);
        }
        let required = |name| crate::required(&get, name);
        let endpoint = Url::parse(&required(ENDPOINT)?).map_err(|_| anyhow::anyhow!("{ENDPOINT} is invalid"))?;
        let loopback = endpoint.scheme() == "http" && matches!(endpoint.host_str(), Some("127.0.0.1" | "[::1]"));
        ensure!(
            (endpoint.scheme() == "https" || loopback)
                && endpoint.has_host()
                && endpoint.username().is_empty()
                && endpoint.password().is_none()
                && endpoint.path() == "/"
                && endpoint.query().is_none()
                && endpoint.fragment().is_none(),
            "{ENDPOINT} must be an HTTPS origin or a loopback HTTP origin"
        );
        let bucket = required(BUCKET)?;
        ensure!(
            (3..=63).contains(&bucket.len())
                && bucket.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.'))
                && bucket.starts_with(|c: char| c.is_ascii_alphanumeric())
                && bucket.ends_with(|c: char| c.is_ascii_alphanumeric())
                && !bucket.contains("..")
                && bucket.parse::<std::net::Ipv4Addr>().is_err()
                && !bucket.starts_with("krnl-ws-")
                && get("KRNL_CLOUD_ESCROW_S3_BUCKET").as_deref() != Some(bucket.as_str()),
            "{BUCKET} must name a dedicated operations bucket"
        );
        let access_key_id = Zeroizing::new(required(ACCESS_ID)?);
        let secret_access_key = Zeroizing::new(required(ACCESS_SECRET)?);
        let region = get(REGION).unwrap_or_else(|| "auto".into());
        let signing_name = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_');
        ensure!(access_key_id.bytes().all(signing_name), "{ACCESS_ID} is invalid");
        ensure!(secret_access_key.bytes().all(|byte| byte.is_ascii_graphic()), "{ACCESS_SECRET} is invalid");
        ensure!(!region.is_empty() && region.bytes().all(signing_name), "{REGION} is invalid");
        let prefix = get(PREFIX).unwrap_or_default();
        ensure!(
            prefix.len() <= 512
                && (prefix.is_empty() || prefix.split('/').all(|s| !s.is_empty() && s.bytes().all(signing_name))),
            "{PREFIX} must use plain segments separated by single slashes"
        );
        let seconds = get(INTERVAL).map_or(Ok(DEFAULT_INTERVAL), |value| value.parse::<u64>()).context(INTERVAL)?;
        ensure!(seconds > 0 && seconds <= 86_400, "{INTERVAL} must be between 1 and 86400");
        let client = S3Client::new(S3Config {
            endpoint,
            bucket,
            prefix,
            access_key_id: access_key_id.to_string(),
            secret_access_key: secret_access_key.to_string(),
            region,
            multipart_threshold: PART_SIZE,
            part_bytes: PART_SIZE,
            legacy_bucket: None,
        });
        Ok(Some(Self { client, interval: Duration::from_secs(seconds) }))
    }

    pub(super) async fn run(self, database: DatabaseConfig, last: Arc<AtomicI64>) {
        let interval = self.interval;
        let bucket = Arc::new(self);
        let store = bucket.clone();
        let last_known = last.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(Some(manifest)) = store.latest() {
                last_known.fetch_max(manifest.created_at, Ordering::Relaxed);
            }
        })
        .await;
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let store = bucket.clone();
            let database = database.clone();
            match tokio::task::spawn_blocking(move || store.backup_and_retain(&database)).await {
                Ok(Ok(manifest)) => {
                    last.fetch_max(manifest.created_at, Ordering::Relaxed);
                }
                _ => tracing::warn!("control database backup failed"),
            }
        }
    }

    fn directory(&self) -> String {
        self.client.object_key(DIRECTORY)
    }

    fn object_key(&self, name: &str) -> String {
        format!("{}/{name}", self.directory())
    }

    fn list(&self, prefix: &str) -> Result<Vec<Listed>> {
        self.client.list(prefix).map_err(|_| anyhow::anyhow!("could not list control database backups"))
    }

    fn markers<'a>(prefix: &str, objects: &'a [Listed]) -> Vec<(i64, &'a str, &'a str)> {
        let mut markers: Vec<_> = objects
            .iter()
            .filter_map(|entry| {
                let object = entry.key.strip_suffix(MARKER_SUFFIX)?;
                let name = object.strip_prefix(prefix)?;
                let (created_at, _) = object_parts(name)?;
                Some((created_at, object, entry.key.as_str()))
            })
            .collect();
        markers.sort_unstable_by(|a, b| b.cmp(a));
        markers
    }

    pub(super) fn latest(&self) -> Result<Option<Manifest>> {
        let prefix = format!("{}/", self.directory());
        let objects = self.list(&prefix)?;
        Self::markers(&prefix, &objects)
            .first()
            .map(|(_, object, _)| self.manifest(&object[prefix.len()..]))
            .transpose()
    }

    fn manifest(&self, name: &str) -> Result<Manifest> {
        let (created_at, sha256) = object_parts(name).context("invalid control database backup name")?;
        let key = format!("{}{MARKER_SUFFIX}", self.object_key(name));
        let size = self
            .client
            .head(&key)
            .map_err(|_| anyhow::anyhow!("could not inspect the verified marker"))?
            .context("verified control database backup marker was not found")?;
        ensure!((1..=4096).contains(&size), "invalid control database backup marker size");
        let bytes = self
            .client
            .get_range_of(&key, 0, size - 1, Some(size))
            .map_err(|_| anyhow::anyhow!("could not read the verified marker"))?;
        let manifest: Manifest = serde_json::from_slice(&bytes).context("invalid control database backup marker")?;
        ensure!(
            manifest.version == 1
                && manifest.object == name
                && manifest.created_at == created_at
                && manifest.sha256 == sha256
                && manifest.bytes > 0,
            "control database backup marker does not match its name"
        );
        Ok(manifest)
    }

    pub(super) fn backup_and_retain(&self, database: &DatabaseConfig) -> Result<Manifest> {
        let snapshot = TempSnapshot::new()?;
        let created_at = now();
        snapshot.vacuum(database)?;
        inspect(&snapshot.path, &database.key)?;
        let mut file = File::open(&snapshot.path)?;
        let mut digest = Sha256::new();
        let bytes = io::copy(&mut file, &mut digest)?;
        let sha256 = hex::encode(digest.finalize());
        let object = format!("{created_at}-{sha256}.sqlite");
        let key = self.object_key(&object);
        let manifest = Manifest { version: 1, created_at, object, sha256, bytes };

        let started = Instant::now();
        let mut file = File::open(&snapshot.path)?;
        let uploaded = if bytes <= PART_SIZE {
            let mut body = Vec::new();
            file.read_to_end(&mut body)?;
            self.client.put(&key, body.into())
        } else {
            self.client.put_multipart(
                &key,
                bytes,
                |_| Ok(()),
                |_, length| {
                    let mut part = vec![0; length as usize];
                    file.read_exact(&mut part)?;
                    Ok(part)
                },
            )
        };
        uploaded.map_err(|_| anyhow::anyhow!("could not upload the control database snapshot"))?;

        self.verified_download(&manifest, io::sink())?;
        ensure!(
            started.elapsed() < Duration::from_secs(MAX_VERIFY_SECS),
            "control database backup verification exceeded the orphan grace window"
        );
        let marker = serde_json::to_vec(&manifest)?;
        let marker_key = format!("{key}{MARKER_SUFFIX}");
        self.client
            .put(&marker_key, marker.into())
            .map_err(|_| anyhow::anyhow!("could not publish the verified control database backup marker"))?;
        match self.client.head(&key) {
            Ok(Some(size)) if size == bytes => {}
            Ok(_) => {
                if let Err(error) = self.client.delete(&marker_key) {
                    anyhow::bail!(
                        "control database backup object disappeared before marker confirmation, and marker cleanup failed: {error}"
                    );
                }
                anyhow::bail!("control database backup object disappeared before marker confirmation");
            }
            Err(_) => {
                anyhow::bail!("could not confirm control database backup object after marker publication");
            }
        }
        if self.retain(&marker_key, &key, now()).is_err() {
            tracing::warn!("could not prune old control database backups");
        }
        Ok(manifest)
    }

    fn retain(&self, current_marker: &str, current_object: &str, clock: i64) -> Result<()> {
        let prefix = format!("{}/", self.directory());
        let objects = self.list(&prefix)?;
        let modified_at: HashMap<&str, Option<i64>> =
            objects.iter().map(|entry| (entry.key.as_str(), entry.last_modified.map(|at| at.as_second()))).collect();
        let cutoff = clock.saturating_sub(ORPHAN_GRACE_SECS);
        let markers = Self::markers(&prefix, &objects);
        let referenced: HashSet<_> = markers.iter().map(|&(_, object, _)| object).collect();
        let mut result = Ok(());
        let protected = |object: &str, marker: &str| {
            object == current_object
                || marker == current_marker
                || modified_at.get(marker).copied().flatten().is_some_and(|at| at >= cutoff)
        };
        let protected_count = markers.iter().filter(|&&(_, object, marker)| protected(object, marker)).count();
        let keep_older = RETAIN.saturating_sub(protected_count.max(1));
        for (_, object, marker) in
            markers.into_iter().filter(|&(_, object, marker)| !protected(object, marker)).skip(keep_older)
        {
            if let Err(error) = self.client.delete(object).and_then(|()| self.client.delete(marker)) {
                result = Err(error);
            }
        }
        for entry in &objects {
            if entry.key == current_object
                || referenced.contains(entry.key.as_str())
                || entry.last_modified.is_none_or(|at| at.as_second() >= cutoff)
                || entry.key.strip_prefix(&prefix).and_then(object_parts).is_none()
            {
                continue;
            }
            let marker = format!("{}{MARKER_SUFFIX}", entry.key);
            // A concurrent backup may have published a marker since the listing.
            match self.client.head(&marker) {
                Ok(None) => {
                    if let Err(error) = self.client.delete(&entry.key) {
                        result = Err(error);
                    }
                }
                Ok(Some(_)) => {}
                Err(error) => result = Err(error),
            }
        }
        result
    }

    fn verified_download(&self, manifest: &Manifest, mut output: impl Write) -> Result<()> {
        let key = self.object_key(&manifest.object);
        let mut digest = Sha256::new();
        let mut offset = 0;
        while offset < manifest.bytes {
            let length = (manifest.bytes - offset).min(PART_SIZE);
            let bytes = self
                .client
                .get_range_of(&key, offset, offset + length - 1, Some(manifest.bytes))
                .map_err(|_| anyhow::anyhow!("could not read the recorded control database backup bytes"))?;
            digest.update(&bytes);
            output.write_all(&bytes)?;
            offset += length;
        }
        ensure!(hex::encode(digest.finalize()) == manifest.sha256, "control database backup SHA-256 mismatch");
        Ok(())
    }

    pub(super) fn restore_drill(&self, key: &[u8; 32], name: Option<&str>) -> Result<Drill> {
        let backup = match name {
            Some(name) => self.manifest(name)?,
            None => self.latest()?.context("no verified control database backup was found")?,
        };
        let snapshot = TempSnapshot::new()?;
        self.verified_download(&backup, snapshot.create_file()?)?;
        let counts = inspect(&snapshot.path, key)?;
        Ok(Drill { backup, integrity: "ok", counts })
    }
}

fn object_parts(name: &str) -> Option<(i64, &str)> {
    let (timestamp, hash) = name.strip_suffix(".sqlite")?.split_once('-')?;
    let created_at = timestamp.parse::<i64>().ok()?;
    (created_at > 0
        && timestamp == created_at.to_string()
        && hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some((created_at, hash))
}

fn open_read_only(path: &Path, key: &[u8; 32]) -> Result<Connection> {
    let conn = krnl_store::open_sqlite(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    let key = Zeroizing::new(format!("PRAGMA key = \"x'{}'\"", &*Zeroizing::new(hex::encode(key))));
    conn.execute_batch(&key).map_err(|_| anyhow::anyhow!("could not set the control database key"))?;
    // Match the application ID used by ControlDb. These paths never initialise or migrate a file.
    let id: i64 = conn
        .pragma_query_value(None, "application_id", |row| row.get(0))
        .context("could not read the encrypted control database")?;
    ensure!(id == 0x4b434c44, "the file is not a KRNL Cloud control database");
    Ok(conn)
}

pub(super) fn open_existing(database: &DatabaseConfig) -> Result<Connection> {
    open_read_only(&database.path, &database.key)
}

fn inspect(path: &Path, key: &[u8; 32]) -> Result<Counts> {
    let mut header = [0; 16];
    File::open(path)?.read_exact(&mut header)?;
    ensure!(&header != b"SQLite format 3\0", "control database backup is not encrypted");
    let conn = open_read_only(path, key)?;
    let integrity: String = conn.pragma_query_value(None, "integrity_check", |row| row.get(0))?;
    ensure!(integrity == "ok", "control database backup failed integrity_check");
    let count = |table| conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0));
    Ok(Counts {
        accounts: count("accounts")?,
        workspaces: count("workspaces")?,
        subscriptions: count("subscriptions")?,
        resources: count("resources")?,
        jobs: count("jobs")?,
    })
}

struct TempSnapshot {
    dir: PathBuf,
    path: PathBuf,
}

impl TempSnapshot {
    fn new() -> Result<Self> {
        let dir = std::env::temp_dir().join(format!("krnl-cloud-ops-{}", Uuid::new_v4()));
        let mut builder = DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir)?;
        Ok(Self { path: dir.join("control.sqlite"), dir })
    }

    fn create_file(&self) -> io::Result<File> {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&self.path)
    }

    fn vacuum(&self, database: &DatabaseConfig) -> Result<()> {
        let conn = open_existing(database)?;
        let target = self.path.to_str().context("control backup path must be UTF-8")?;
        drop(self.create_file()?);
        conn.execute("VACUUM INTO ?1", [target]).context("could not snapshot the control database")?;
        Ok(())
    }
}

impl Drop for TempSnapshot {
    fn drop(&mut self) {
        if fs::remove_dir_all(&self.dir).is_err() {
            tracing::warn!("could not clean up an encrypted control database working copy");
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    #[test]
    fn snapshot_and_restore_working_files_are_private() {
        let dir = tempfile::tempdir().unwrap();
        let database = DatabaseConfig { path: dir.path().join("live.sqlite"), key: Zeroizing::new([3; 32]) };
        database.open().unwrap();

        let snapshot = TempSnapshot::new().unwrap();
        snapshot.vacuum(&database).unwrap();
        inspect(&snapshot.path, &database.key).unwrap();
        let restore = TempSnapshot::new().unwrap();
        let restore_file = restore.create_file().unwrap();
        for metadata in [fs::metadata(&snapshot.path).unwrap(), restore_file.metadata().unwrap()] {
            assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        }
    }
}
