//! What changed since the newest whole copy, sent about every half minute (scheduler.rs `start_changes`).
//!
//! A whole copy takes a minute or two of a small machine's processor. The hourly look makes one when the last is some
//! hours old or a lot was written since (`Changes::whole_is_enough`), and at least once a day. Between two of them the
//! store notes which pages of the database file each write changed (krnl-store `changed_pages`), and
//! `Changes::send` copies those pages, as they stood at one moment between two writes, into one encrypted
//! object: `{prefix}/changes/{the whole copy's name}/{number}.krnl-pages.zenc`, in the same envelope as a
//! whole copy (format.rs), which ties it to its name and bucket. Each one names the SHA-256 of the one before it,
//! and the first names the whole copy's.
//!
//! A restore of the newest backup puts them on top of the whole copy in order, up to the first that is
//! missing or damaged, and then makes the same checks as without them (`super::restore_inner`). Should the
//! result fail those checks, the whole copy is restored by itself.
//!
//! An update of the core needs its final backup quickly, as nobody can write until it is there. So a whole copy is
//! made for it while people still write, and behind the fence `Changes::finish` adds only the last changes. It reads
//! all of them back as a restore would, writes a receipt beside the last one (`{its name}.ok`) and ends the chain:
//! nothing is ever added to what a receipt stands for. The name of those last changes names that state, and a
//! restore of it uses exactly the changes up to them, or fails.
//!
//! A file an earlier copy names is still there: the offloader deletes an object only once every whole copy kept was
//! made after the object was given up (`BackupGc`), and changes are always newer than their own whole copy.
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OpenFlags};
use krnl_store::{PageMark, PagesUnknown};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::{
    format, pages, with_retry, BackupConfig, BackupInfo, BackupMismatch, PrivateFile, MARKER, TRANSFER_BYTES, V2_SUFFIX,
};
use crate::snapshot;
use crate::storage_s3::S3Client;
use crate::App;

const MAGIC: &[u8; 8] = b"KRNLCHG1";
const HEAD: usize = 64;
const SUFFIX: &str = ".krnl-pages.zenc";
/// More than this at once is as much work as a whole copy.
const LARGEST: u64 = 256 * 1024 * 1024;
/// More changes than this on one whole copy are too many to rest a restore on, which gets them one by one. A device
/// that is connected all day makes about 576.
const LONGEST: u32 = 600;
/// How old a whole copy may be for the hourly look to let it stand while people go on writing. What they write is sent
/// all the same. Half an hour less than six, so that looks a little early or late still make four a day.
const STANDS: Duration = Duration::from_secs(5 * 60 * 60 + 30 * 60);
/// All the changes on it may take one part in this many of its size by then. A restore gets and checks them all.
const LIGHT: u64 = 2;
/// If none got through for this long, a whole copy is tried. KRNL Cloud raises `changes_not_sent` after as long.
const UNSENT: Duration = Duration::from_secs(15 * 60);
/// How many of the newest whole copies keep their changes. A restore takes the newest that is sound. Changes with a
/// receipt stay for as long as their whole copy does.
const KEPT: usize = 3;
/// How long an update may take to come after its copy was made. Until then the hourly backup leaves the chain to it.
const UPDATE_WITHIN: Duration = Duration::from_secs(15 * 60);

/// What a restore put on top of a whole copy.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub count: u32,
    /// The moment the restored database is from, in milliseconds.
    pub until_ms: i64,
}

fn root(client: &S3Client) -> String {
    let backups = super::backups_prefix(client);
    format!("{}changes/", backups.strip_suffix("backups/").unwrap_or(&backups))
}

/// Where the changes after the whole copy `base` go. None for a copy too old to have any.
fn directory(client: &S3Client, base: &str) -> Option<String> {
    let name = base.strip_prefix(&super::backups_prefix(client))?.strip_suffix(V2_SUFFIX)?;
    Some(format!("{}{name}/", root(client)))
}

/// The whole copy that the changes `object` go on top of. None: this is not the name of any changes.
pub(super) fn whole_under(client: &S3Client, object: &str) -> Option<String> {
    let (name, number) = object.strip_prefix(&root(client))?.split_once('/')?;
    let number = number.strip_suffix(SUFFIX)?;
    if number.len() != 6 || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let whole = format!("{}{name}{V2_SUFFIX}", super::backups_prefix(client));
    super::created_ms(client, &whole).ok()?;
    Some(whole)
}

/// What stands for one state of the database: a whole copy and the changes up to `object`.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    /// The last changes in it.
    pub(super) object: String,
    pub(super) bytes: u64,
    pub(super) sha256: String,
    pub(super) number: u32,
    /// The moment it holds everything up to, in seconds.
    pub(super) created_at: i64,
}

/// The receipt of the state that `object` names. The caller checks the whole copy under it.
pub(super) fn receipt(client: &S3Client, object: &str) -> Result<Receipt> {
    let name = format!("{object}{MARKER}");
    let size = client.head(&name)?.context(BackupMismatch("these changes have no receipt".into()))?;
    ensure!((2..=64 * 1024).contains(&size), BackupMismatch("the receipt of these changes is not one".into()));
    let read: Receipt = serde_json::from_slice(&client.get_range_of(&name, 0, size - 1, Some(size))?)
        .context(BackupMismatch("the receipt of these changes is not valid".into()))?;
    ensure!(read.object == object, BackupMismatch("the receipt names other changes".into()));
    super::check_object_size(client, object, read.bytes)?;
    Ok(read)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Head {
    number: u32,
    page_size: u32,
    /// How many pages the database had at this moment.
    page_count: u32,
    changed: u32,
    at_ms: i64,
    previous: [u8; 32],
}

impl Head {
    fn bytes(&self) -> [u8; HEAD] {
        let mut out = [0; HEAD];
        out[..8].copy_from_slice(MAGIC);
        out[8..12].copy_from_slice(&self.number.to_be_bytes());
        out[12..16].copy_from_slice(&self.page_size.to_be_bytes());
        out[16..20].copy_from_slice(&self.page_count.to_be_bytes());
        out[20..24].copy_from_slice(&self.changed.to_be_bytes());
        out[24..32].copy_from_slice(&self.at_ms.to_be_bytes());
        out[32..].copy_from_slice(&self.previous);
        out
    }

    fn read(from: &[u8]) -> Result<Self> {
        ensure!(from.len() >= HEAD && from.starts_with(MAGIC), "these are not a backup's changes");
        let number = |at: usize| u32::from_be_bytes([from[at], from[at + 1], from[at + 2], from[at + 3]]);
        let head = Self {
            number: number(8),
            page_size: number(12),
            page_count: number(16),
            changed: number(20),
            at_ms: i64::from_be_bytes(from[24..32].try_into()?),
            previous: from[32..HEAD].try_into()?,
        };
        ensure!((512..=65536).contains(&head.page_size) && head.page_size.is_power_of_two(), "a bad page size");
        ensure!(head.page_count > 0 && head.changed > 0 && head.changed <= head.page_count, "a bad page count");
        Ok(head)
    }

    fn total(&self) -> u64 {
        HEAD as u64 + u64::from(self.changed) * (4 + u64::from(self.page_size))
    }
}

/// The whole copy that changes are being added to, and the last of them.
struct Chain {
    base: String,
    /// The moment the whole copy began. It holds everything written before.
    began: PageMark,
    /// How big it is, and all the changes on it so far, as they lie in the store.
    whole_bytes: u64,
    bytes: u64,
    /// SHA-256 of the object before the next one.
    previous: [u8; 32],
    sent: PageMark,
    next: u32,
}

/// The whole copy made for an update, and the stored files it was checked with.
struct Prepared {
    whole: BackupInfo,
    files: snapshot::AttachmentChecks,
    at: Instant,
}

/// The state of a fenced database: the name for it, and the moment it holds everything up to, in seconds.
pub(super) struct Finished {
    pub(super) reference: String,
    pub(super) created_at: i64,
}

pub(crate) enum Sent {
    /// Nothing was written since the last time.
    Nothing,
    Pages {
        number: u32,
        pages: u32,
        bytes: u64,
    },
    /// Changes alone are not enough, for this reason: a whole copy has to come first.
    Whole(&'static str),
}

/// What the changes job knows. A core starts without a chain, so its first copy after a start is a whole one.
#[derive(Default)]
pub(crate) struct Changes {
    chain: Option<Chain>,
    reader: Option<(Connection, pages::PageLayout)>,
    /// The moment a whole copy that is being made now began, or was about to.
    whole: Option<PageMark>,
    prepared: Option<Prepared>,
}

/// Ends the read transaction however the copy ends, so that it cannot hold up the log.
struct EndRead<'a>(&'a Connection);

impl Drop for EndRead<'_> {
    fn drop(&mut self) {
        if !self.0.is_autocommit() {
            if let Err(error) = self.0.execute_batch("rollback") {
                tracing::error!("[backup] the changes' read did not end: {error}");
            }
        }
    }
}

/// Hands bytes on in the envelope's own chunk size.
struct Chunks<'a, 'b> {
    out: &'a mut format::Writer<'b>,
    buffer: Zeroizing<Vec<u8>>,
}

impl Chunks<'_, '_> {
    fn push(&mut self, mut data: &[u8]) -> Result<()> {
        while !data.is_empty() {
            let (now, rest) = data.split_at(data.len().min(format::CHUNK - self.buffer.len()));
            self.buffer.extend_from_slice(now);
            data = rest;
            if self.buffer.len() == format::CHUNK {
                self.flush()?;
            }
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if !self.buffer.is_empty() {
            self.out.chunk(&self.buffer)?;
            self.buffer.clear();
        }
        Ok(())
    }
}

impl Changes {
    /// Send the pages changed since the last time, if any. A failure leaves them for the next time.
    pub(crate) fn send(&mut self, app: &App, config: &BackupConfig) -> Result<Sent> {
        let Some(chain) = &mut self.chain else { return Ok(Sent::Whole("there is none for them to go on top of")) };
        let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
        let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
        let store = &app.store;
        let (conn, layout) = match &mut self.reader {
            Some(reader) => reader,
            none => {
                let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                let conn = snapshot::open_keyed(store.path(), &key, flags)?;
                conn.execute_batch(snapshot::MAINTENANCE_PRAGMAS)?;
                none.insert((conn, pages::PageLayout::of_a_new_database(store.path(), &key)?))
            }
        };
        let conn = &*conn;
        let _end = EndRead(conn);
        // Pinned between two writes: the pages listed are exactly those that differ at the moment being read.
        let pinned = store.between_writes(|| {
            conn.execute_batch("begin")?;
            conn.query_row("select count(*) from sqlite_schema", [], |_| Ok(()))?;
            store.pages_changed_since(chain.sent)
        });
        let (mark, mut changed) = match pinned {
            Ok(pinned) => pinned,
            Err(error) if error.is::<PagesUnknown>() => {
                tracing::warn!("[backup] {error:#}");
                self.chain = None;
                return Ok(Sent::Whole("not every change since the last one is known"));
            }
            Err(error) => return Err(error),
        };
        let at_ms = jiff::Timestamp::now().as_millisecond();
        let page_count: u32 = conn.query_row("pragma page_count", [], |row| row.get(0))?;
        let page_size = u32::try_from(layout.page_size)?;
        // A page past the end was given back, and the page with the lock byte is never written.
        changed
            .retain(|page| *page <= page_count && u64::from(*page) != pages::PENDING_BYTE / u64::from(page_size) + 1);
        if !changed.is_empty() {
            let head = Head {
                number: chain.next,
                page_size,
                page_count,
                changed: u32::try_from(changed.len())?,
                at_ms,
                previous: chain.previous,
            };
            if head.total() > LARGEST {
                self.chain = None;
                return Ok(Sent::Whole("too much changed at once"));
            }
            let directory = directory(client, &chain.base).context("the whole copy has another name")?;
            let object = format!("{directory}{:06}{SUFFIX}", chain.next);
            let spool = PrivateFile::new(store.path(), "changes")?;
            let (bytes, sha256) = copy(conn, layout, &head, &changed, &spool, &key, &client.config.bucket, &object)?;
            // The store checks the hash that the upload is signed with. The same name is used again after a
            // failure, so one that did arrive is replaced by one that holds more.
            with_retry("sending what changed", config.attempts, config.backoff, || {
                super::upload_file(client, &object, &spool.0, bytes, &sha256)
            })?;
            hex::decode_to_slice(&sha256, &mut chain.previous)?;
            chain.next += 1;
            chain.bytes += bytes;
            chain.sent = mark;
            store.forget_pages(self.whole.map_or(mark, |whole| whole.min(mark)))?;
            return Ok(Sent::Pages { number: head.number, pages: head.changed, bytes });
        }
        chain.sent = mark;
        store.forget_pages(self.whole.map_or(mark, |whole| whole.min(mark)))?;
        Ok(Sent::Nothing)
    }

    /// Whether the whole copy these changes go on top of, which is this old, can stand until the next hourly look. It
    /// can if it holds everything but when someone was last seen since. Otherwise it has to be young and the changes few,
    /// small and getting through.
    pub(crate) fn whole_is_enough(&self, app: &App, age: Duration) -> Result<bool> {
        let Some(chain) = self.chain.as_ref().filter(|chain| chain.next <= LONGEST) else { return Ok(false) };
        let unsent = app.now_ms() / 1000.0 - app.changes_sent_at.load(Ordering::Relaxed) as f64;
        let light = chain.bytes.saturating_mul(LIGHT) <= chain.whole_bytes;
        Ok((age <= STANDS && light && unsent <= UNSENT.as_secs_f64()) || app.store.only_seen_since(chain.began)?)
    }

    /// Call before a whole copy starts to read. What is written from here on may or may not be in it, so all
    /// of it is sent again after it.
    pub(crate) fn whole_begins(&mut self, app: &App) -> Result<()> {
        let mark = match app.store.between_writes(|| Ok(())) {
            Err(error) if error.is::<PagesUnknown>() => {
                tracing::warn!("[backup] {error:#}");
                self.chain = None;
                app.store.between_writes(|| Ok(()))?.0
            }
            other => other?.0,
        };
        self.whole = Some(mark);
        Ok(())
    }

    /// The whole copy is verified, and the next changes go on top of it. None: it failed, and the chain before goes on.
    pub(crate) fn whole_ends(&mut self, app: &App, made: Option<&BackupInfo>) -> Result<()> {
        let (Some(mark), Some(made)) = (self.whole.take(), made) else { return Ok(()) };
        let mut previous = [0; 32];
        hex::decode_to_slice(&made.sha256, &mut previous)?;
        self.chain = Some(Chain {
            base: made.object.clone(),
            began: mark,
            whole_bytes: made.bytes,
            bytes: 0,
            previous,
            sent: mark,
            next: 1,
        });
        app.store.forget_pages(mark)
    }

    /// `whole` was made and checked for an update, with these stored files. `finish` goes on from it.
    pub(super) fn prepared(&mut self, whole: BackupInfo, files: snapshot::AttachmentChecks, at: Instant) {
        self.prepared = Some(Prepared { whole, files, at });
    }

    /// Whether an update is about to finish these changes. Another whole copy now would take the chain from it.
    pub(super) fn update_is_due(&self, now: Instant) -> bool {
        self.prepared.as_ref().is_some_and(|prepared| now.saturating_duration_since(prepared.at) < UPDATE_WITHIN)
    }

    /// Behind the write fence: send the last changes on top of the copy that was prepared, and check that a restore
    /// would get all of them. The chain ends here, however this goes. An error or None: this cannot stand for the
    /// database as it is now, and a whole copy has to.
    pub(super) fn finish(&mut self, app: &App, config: &BackupConfig) -> Result<Option<Finished>> {
        let Some(prepared) = self.prepared.take() else { return Ok(None) };
        let at = app.fence.time_between_writes().context("the write fence has no lock")?;
        let sent = self.send(app, config);
        let Some(chain) = self.chain.take() else { return Ok(None) };
        if matches!(sent?, Sent::Whole(_)) || chain.base != prepared.whole.object {
            return Ok(None);
        }
        let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
        let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
        let (conn, _) = self.reader.as_ref().context("the changes were not read")?;
        for (object, size) in snapshot::backup_attachments(conn, client)? {
            if prepared.files.get(&object) != Some(&size) {
                with_retry("checking a backup attachment", config.attempts, config.backoff, || {
                    snapshot::check_attachment(client, &object, size)
                })?;
            }
        }
        // The size of the whole copy says that it is still there. Its bytes were read back when it was made.
        super::check_object_size(client, &chain.base, prepared.whole.bytes)?;
        let created_at = at.as_second();
        let number = chain.next - 1;
        if number == 0 {
            return Ok(Some(Finished { reference: chain.base, created_at }));
        }
        let object = format!("{}{number:06}{SUFFIX}", directory(client, &chain.base).context("another name")?);
        let fetched = fetch(client, &prepared.whole, app.store.path(), &key, Some(&object))?;
        let last = fetched.last().context("no changes were read back")?;
        ensure!(last.sha256 == chain.previous, "the bucket holds other changes than were sent");
        let receipt = Receipt { bytes: last.bytes, sha256: hex::encode(last.sha256), object, number, created_at };
        let bytes = serde_json::to_vec(&receipt)?;
        with_retry("writing the receipt of the last changes", config.attempts, config.backoff, || {
            client.put(&format!("{}{MARKER}", receipt.object), bytes.clone().into())?;
            ensure!(self::receipt(client, &receipt.object)? == receipt, "the receipt differs");
            Ok(())
        })?;
        Ok(Some(Finished { reference: receipt.object, created_at }))
    }
}

#[allow(clippy::too_many_arguments)]
fn copy(
    conn: &Connection,
    layout: &pages::PageLayout,
    head: &Head,
    changed: &[u32],
    spool: &PrivateFile,
    key: &[u8; 32],
    bucket: &str,
    object: &str,
) -> Result<(u64, String)> {
    let mut file = std::fs::OpenOptions::new().write(true).open(&spool.0)?;
    let mut out = format::Writer::new(&mut file, key, bucket, object, head.total())?;
    let mut chunks = Chunks { out: &mut out, buffer: Zeroizing::new(Vec::with_capacity(format::CHUNK)) };
    chunks.push(&head.bytes())?;
    let mut read = conn.prepare("select data from sqlite_dbpage where pgno = ?1")?;
    let blank = [0u8; 256];
    for number in changed {
        chunks.push(&number.to_be_bytes())?;
        let mut rows = read.query([number])?;
        let row = rows.next()?.with_context(|| format!("page {number} is not in the database"))?;
        let page = row.get_ref(0)?.as_blob()?;
        ensure!(page.len() == layout.page_size, "page {number} has another size");
        if *number == 1 {
            layout.check_header(page)?;
        }
        // SQLCipher makes new IVs and MACs on restore. The reserve area is not SQLite's data.
        chunks.push(&page[..page.len() - layout.reserve])?;
        chunks.push(&blank[..layout.reserve])?;
    }
    chunks.flush()?;
    drop(chunks);
    out.finish()
}

/// Takes the plain bytes of one object as they come and hands on whole pages.
#[derive(Default)]
struct Pages {
    buffer: Zeroizing<Vec<u8>>,
    head: Option<Head>,
    seen: u32,
    last: u32,
}

impl Pages {
    fn feed(&mut self, data: &[u8], mut page: impl FnMut(u32, &[u8]) -> Result<()>) -> Result<()> {
        self.buffer.extend_from_slice(data);
        let mut at = 0;
        let head = match self.head {
            Some(head) => head,
            None if self.buffer.len() < HEAD => return Ok(()),
            None => {
                at = HEAD;
                *self.head.insert(Head::read(&self.buffer)?)
            }
        };
        let record = 4 + head.page_size as usize;
        while self.buffer.len() - at >= record {
            let (number, bytes) = self.buffer[at..at + record].split_at(4);
            let number = u32::from_be_bytes(number.try_into()?);
            ensure!(number > self.last && number <= head.page_count, "the changed pages are out of order");
            page(number, bytes)?;
            self.last = number;
            self.seen += 1;
            at += record;
        }
        self.buffer.drain(..at);
        Ok(())
    }

    fn finish(self) -> Result<Head> {
        let head = self.head.context("the changes are cut short")?;
        ensure!(self.buffer.is_empty() && self.seen == head.changed, "the changes are cut short");
        Ok(head)
    }
}

/// One object of changes, here and authenticated.
pub(super) struct Fetched {
    object: String,
    spool: PrivateFile,
    bytes: u64,
    sha256: [u8; 32],
    plain: u64,
    head: Head,
}

/// The changes after the whole copy `base` that can be used: all in order up to the first that is missing or
/// damaged. With `last`, exactly those up to that object, or a `BackupMismatch`. Any other error says that the store
/// did not answer or there is no room, which says nothing about them.
pub(super) fn fetch(
    client: &S3Client,
    base: &BackupInfo,
    near: &Path,
    made_with: &[u8; 32],
    last: Option<&str>,
) -> Result<Vec<Fetched>> {
    let Some(directory) = directory(client, &base.object) else { return Ok(Vec::new()) };
    let mut listed = client.list(&directory)?;
    listed.retain(|item| item.key.ends_with(SUFFIX) && last.is_none_or(|last| item.key.as_str() <= last));
    listed.sort_by(|a, b| a.key.cmp(&b.key));
    let total: u64 = listed.iter().map(|item| item.size).sum();
    if let Some(free) = super::free_bytes(&snapshot::dir_of(near)) {
        ensure!(total.saturating_add(64 * 1024 * 1024) <= free, "no room for the {total} bytes of changes since it");
    }
    let mut previous = [0; 32];
    hex::decode_to_slice(&base.sha256, &mut previous)?;
    let mut fetched = Vec::new();
    for (index, item) in listed.iter().enumerate() {
        let number = u32::try_from(index + 1)?;
        let unusable = if item.key == format!("{directory}{number:06}{SUFFIX}") {
            let (spool, sha256) = match download(client, &item.key, item.size, near) {
                Ok(downloaded) => downloaded,
                Err(error) if super::seen_damaged(&error) => {
                    tracing::warn!("[backup] {} went away: {error:#}", item.key);
                    break;
                }
                Err(error) => return Err(error),
            };
            match check(&spool, made_with, &client.config.bucket, &item.key, number, &previous) {
                Ok((plain, head)) => {
                    previous = sha256;
                    fetched.push(Fetched { object: item.key.clone(), spool, bytes: item.size, sha256, plain, head });
                    continue;
                }
                Err(error) => error,
            }
        } else {
            anyhow::anyhow!("number {number} is missing")
        };
        tracing::warn!(
            "[backup] the changes since {} are used up to number {}, not {}: {unusable:#}",
            base.object,
            number - 1,
            listed.len()
        );
        break;
    }
    if let Some(last) = last {
        ensure!(
            fetched.last().is_some_and(|changes| changes.object == last),
            BackupMismatch(format!("not all changes up to {last} can be used"))
        );
    }
    Ok(fetched)
}

fn download(client: &S3Client, object: &str, size: u64, near: &Path) -> Result<(PrivateFile, [u8; 32])> {
    let spool = PrivateFile::new(near, "changes-read")?;
    let mut file = std::fs::OpenOptions::new().write(true).open(&spool.0)?;
    let mut hash = Sha256::new();
    let mut at = 0;
    while at < size {
        let end = (at + TRANSFER_BYTES).min(size) - 1;
        let part = client.get_range_of(object, at, end, Some(size))?;
        hash.update(&part);
        file.write_all(&part)?;
        at = end + 1;
    }
    Ok((spool, hash.finalize().into()))
}

/// Authenticate all of it and see that it is the one that belongs here, before a page of it is used.
fn check(
    spool: &PrivateFile,
    key: &[u8; 32],
    bucket: &str,
    object: &str,
    number: u32,
    previous: &[u8; 32],
) -> Result<(u64, Head)> {
    let mut file = File::open(&spool.0)?;
    let mut size = [0; 8];
    file.seek(SeekFrom::Start(format::HEADER as u64 - 8))?;
    file.read_exact(&mut size).context("the changes are cut short")?;
    // The envelope authenticates this length with everything else.
    let plain = u64::from_be_bytes(size);
    let mut read = Pages::default();
    format::read(&mut file, key, bucket, object, plain, |data| read.feed(data, |_, _| Ok(())))?;
    let head = read.finish()?;
    ensure!(head.total() == plain && head.number == number, "the changes have another number");
    ensure!(head.previous == *previous, "they do not follow the copy before them");
    Ok((plain, head))
}

/// Put `fetched` on top of the staged whole copy, in one transaction.
pub(super) fn apply(
    staged: &Path,
    key: &[u8; 32],
    made_with: &[u8; 32],
    bucket: &str,
    fetched: &[Fetched],
) -> Result<Option<Applied>> {
    let Some(newest) = fetched.last() else { return Ok(None) };
    let conn = snapshot::open_keyed(staged, key, snapshot::read_write())?;
    conn.execute_batch(snapshot::MAINTENANCE_PRAGMAS)?;
    // The staged file is private, and thrown away if this fails.
    conn.execute_batch("pragma journal_mode = off; pragma synchronous = off; begin exclusive;")?;
    let layout = pages::PageLayout::read(&conn)?;
    let mut insert = conn.prepare("insert into sqlite_dbpage (pgno, data) values (?1, ?2)")?;
    let mut first: Zeroizing<Vec<u8>> = Zeroizing::default();
    for changes in fetched {
        ensure!(changes.head.page_size as usize == layout.page_size, "the changes have another page size");
        let mut read = Pages::default();
        let mut file = File::open(&changes.spool.0)?;
        format::read(&mut file, made_with, bucket, &changes.object, changes.plain, |data| {
            read.feed(data, |number, page| {
                if number == 1 {
                    layout.check_header(page)?;
                    first.clear();
                    first.extend_from_slice(page);
                } else {
                    insert.execute(params![number, page])?;
                }
                Ok(())
            })
        })?;
        read.finish()?;
    }
    if first.is_empty() {
        let count: u32 = conn.query_row("pragma page_count", [], |row| row.get(0))?;
        ensure!(count == newest.head.page_count, "the changes give the database another size and no header");
    } else {
        // As when a whole copy is staged: these pages hold what was in the log, and the size here is the one that
        // counts. Last, as this connection knows the tables only as they were before it.
        first[18..20].fill(1);
        first[28..32].copy_from_slice(&newest.head.page_count.to_be_bytes());
        insert.execute(params![1, first.as_slice()])?;
    }
    drop(insert);
    conn.execute_batch("commit")?;
    conn.close().map_err(|(_, error)| error)?;
    // Pages past the end were given back.
    let file = std::fs::OpenOptions::new().write(true).open(staged)?;
    file.set_len(u64::from(newest.head.page_count) * layout.page_size as u64)?;
    file.sync_all()?;
    Ok(Some(Applied { count: newest.head.number, until_ms: newest.head.at_ms }))
}

/// Delete the changes of all but the newest whole copies and those with a receipt. Returns how many objects went.
pub(super) fn prune(client: &S3Client) -> Result<usize> {
    let whole: Vec<String> = super::verified(client)?.iter().filter_map(|base| directory(client, base)).collect();
    // With nothing verified, nothing is known to be old.
    if whole.is_empty() {
        return Ok(0);
    }
    let listed = client.list(&root(client))?;
    let is_receipt = |key: &str| key.strip_suffix(MARKER).is_some_and(|changes| changes.ends_with(SUFFIX));
    let has_receipt =
        |directory: &str| listed.iter().any(|item| is_receipt(&item.key) && item.key.starts_with(directory));
    let keep: Vec<&String> = whole
        .iter()
        .enumerate()
        .filter(|(newer, directory)| *newer < KEPT || has_receipt(directory))
        .map(|(_, directory)| directory)
        .collect();
    let mut gone = 0;
    for item in &listed {
        let ours = item.key.ends_with(SUFFIX) || is_receipt(&item.key);
        if ours && !keep.iter().any(|directory| item.key.starts_with(directory.as_str())) {
            client.delete(&item.key)?;
            gone += 1;
        }
    }
    Ok(gone)
}

#[cfg(test)]
mod tests;
