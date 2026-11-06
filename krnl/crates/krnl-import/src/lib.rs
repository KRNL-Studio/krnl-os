//! Moving in: a workspace exported from os.krnl.studio (`krnl/tools/export`) into this device's
//! database, in one transaction, with every row counted on both sides.
//!
//! - Rows of the tables the core has go into them through the change log (`Write::apply`), with their
//!   own ids and creation times, so sync sends them on like any other change. Their clock readings
//!   come from the export's time and their place in the file, so importing the same file again changes
//!   nothing, and a change made here since the import wins over it.
//! - Rows of tables the core has not ported yet go into `importedRows` as they came, and the bytes of
//!   the files they name into `importedFiles`, each checked against its size and SHA-256. A module that
//!   ports one of those tables moves its rows out (krnl-store's `schema/import.rs`).
//! - Two kinds of rows the core does have a table for are kept aside instead: agent keys, whose secrets
//!   stayed with the hosted app (the export leaves them out), so they could never be used here; and
//!   runs that had not ended, which an agent here could otherwise claim and run a second time.
//! - The person running the app is one of the workspace's people, named by their email: their account
//!   becomes this device's (`tokenIdentifier` `local|<device>`). An account the app made for them at an
//!   earlier launch is replaced only when nothing names it.
//!
//! The file is checked from its header to its footer: its format and version, each row once, each
//! table's count against the footer's, each file's bytes. Then each row is looked for where it went.
//! Anything wrong rolls the whole import back.

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use anyhow::{anyhow, bail, ensure, Context, Result};
use base64::Engine as _;
use krnl_core::{table_number_of, Hlc, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Op, Store, Write};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

const FORMAT: &str = "krnl-os-workspace";
const VERSION: u64 = 1;
/// The clock readings one millisecond holds: the counter's six digits.
const PER_MILLI: u64 = 1_000_000;

/// What an import did, table by table.
#[derive(Debug)]
pub struct Report {
    pub workspace: String,
    pub name: String,
    /// The account that is now this device's person.
    pub me: String,
    pub email: String,
    /// An account the app had made before, replaced by `me`.
    pub replaced: Option<String>,
    pub tables: BTreeMap<String, Count>,
    pub files: u64,
    pub bytes: u64,
    /// Files rows name that the hosted app no longer had (the export's footer).
    pub missing_files: u64,
}

/// One table's rows: in the file, and where each went.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Count {
    pub in_file: u64,
    pub in_store: u64,
    pub kept: u64,
}

/// Move the workspace exported to `file` into `store`, as the person with this email.
pub fn import(store: &Store, file: &Path, email: &str) -> Result<Report> {
    let token = format!("local|{}", store.device());
    let opened = File::open(file).with_context(|| format!("opening {}", file.display()))?;
    let lines = BufReader::new(flate2::read::MultiGzDecoder::new(opened)).lines();
    store.write(|w| {
        let mut run = Run::new(w, token, email);
        for (n, line) in lines.enumerate() {
            let at = || format!("line {} of {}", n + 1, file.display());
            let line = line.with_context(at)?;
            let value: Value = serde_json::from_str(&line).with_context(at)?;
            run.take(value).with_context(at)?;
        }
        run.finish().with_context(|| format!("importing {}", file.display()))
    })
}

/// Where a row goes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    Store(Table),
    Kept,
}

struct Header {
    workspace: String,
    name: String,
    tables: HashSet<String>,
    millis: u64,
    device: u64,
}

/// A file whose bytes are arriving.
struct Pending {
    id: String,
    size: u64,
    sha256: String,
    content_type: Option<String>,
    data: Vec<u8>,
}

struct Run<'a, 'c> {
    w: &'a Write<'c>,
    token: String,
    email: String,
    header: Option<Header>,
    footer: Option<Value>,
    seq: u64,
    ids: HashSet<String>,
    placed: Vec<(Place, String, String)>,
    counts: BTreeMap<String, Count>,
    members: HashSet<String>,
    me: Option<String>,
    /// `_storage` rows: their size and SHA-256, for their bytes to match.
    storage: BTreeMap<String, (Option<u64>, Option<String>)>,
    files_seen: HashSet<String>,
    pending: Option<Pending>,
    files: u64,
    bytes: u64,
}

impl<'a, 'c> Run<'a, 'c> {
    fn new(w: &'a Write<'c>, token: String, email: &str) -> Self {
        Run {
            w,
            token,
            email: email.trim().to_lowercase(),
            header: None,
            footer: None,
            seq: 0,
            ids: HashSet::new(),
            placed: Vec::new(),
            counts: BTreeMap::new(),
            members: HashSet::new(),
            me: None,
            storage: BTreeMap::new(),
            files_seen: HashSet::new(),
            pending: None,
            files: 0,
            bytes: 0,
        }
    }

    fn take(&mut self, line: Value) -> Result<()> {
        let kind = line.get("kind").and_then(Value::as_str).context("a line with no kind")?.to_owned();
        if kind != "bytes" {
            self.end_file()?;
        }
        if kind == "header" {
            ensure!(self.header.is_none(), "a second header");
            return self.header(&line);
        }
        ensure!(self.header.is_some(), "the file does not start with its header: is it a workspace export?");
        ensure!(self.footer.is_none(), "a {kind} line after the footer");
        match kind.as_str() {
            "row" => self.row(line),
            "file" => self.file(&line),
            "bytes" => self.bytes(&line),
            "footer" => {
                self.footer = Some(line);
                Ok(())
            }
            other => bail!("a line of kind {other}, which this version of the app does not know"),
        }
    }

    fn header(&mut self, h: &Value) -> Result<()> {
        ensure!(h["format"] == FORMAT, "this is not a KRNL OS workspace export (its format is {})", h["format"]);
        ensure!(
            h["version"].as_u64() == Some(VERSION),
            "the export is of version {}, and this app reads version {VERSION}",
            h["version"]
        );
        let exported = text(h, "exportedAt")?;
        let millis = millis_of(exported).with_context(|| format!("exportedAt {exported} is not a time"))?;
        let workspace = text(&h["workspace"], "id")?.to_owned();
        // The import's own clock: one per export, so two exports never share a reading.
        let digest = Sha256::digest(format!("krnl-import\0{workspace}\0{exported}"));
        let device = u64::from_be_bytes(digest[..8].try_into().expect("8 bytes"));
        let tables = h["tables"].as_array().context("the header lists no tables")?;
        self.header = Some(Header {
            name: text(&h["workspace"], "name")?.to_owned(),
            workspace,
            tables: tables.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            millis,
            device,
        });
        Ok(())
    }

    fn row(&mut self, r: Value) -> Result<()> {
        let table = text(&r, "table")?.to_owned();
        let id = text(&r, "id")?.to_owned();
        let created = r["creationTime"].as_f64().with_context(|| format!("{table} {id} has no creation time"))?;
        let Some(Value::Object(mut doc)) = r.get("doc").cloned() else { bail!("{table} {id} has no fields") };
        let header = self.header.as_ref().expect("checked in take");
        ensure!(header.tables.contains(&table), "a row of {table}, which the header does not list");
        ensure!(self.ids.insert(id.clone()), "{table} {id} is in the file twice");
        ensure!(!doc.keys().any(|k| k.starts_with('_')), "{table} {id} has a field whose name starts with _");
        self.counts.entry(table.clone()).or_default().in_file += 1;
        match table.as_str() {
            "members" => {
                if let Some(user) = doc.get("userId").and_then(Value::as_str) {
                    self.members.insert(user.to_owned());
                }
            }
            "users" => {
                // The export keeps only a person's name, email and picture: an account that says how
                // it signs in did not come from it, and could pass for this device's person.
                ensure!(
                    !doc.contains_key("tokenIdentifier"),
                    "users {id} says how it signs in, which an export never does"
                );
                let email = doc.get("email").and_then(Value::as_str).map(|e| e.trim().to_lowercase());
                if email.as_deref() == Some(self.email.as_str()) {
                    ensure!(self.me.is_none(), "two people in the export have the email {}", self.email);
                    self.me = Some(id.clone());
                    doc.insert("tokenIdentifier".into(), Value::String(self.token.clone()));
                }
            }
            "_storage" => {
                let size = doc.get("size").and_then(Value::as_u64);
                let sha256 = doc.get("sha256").and_then(Value::as_str).map(str::to_owned);
                self.storage.insert(id.clone(), (size, sha256));
            }
            _ => {}
        }
        let place = place(&table, &doc);
        match place {
            Place::Store(t) => {
                ensure!(table_number_of(&id) == Some(t.number()), "{table} {id} is not an id of that table");
                let mut ops = vec![self.op(t, &id, "_creationTime", Value::from(created))];
                for (field, value) in doc {
                    ops.push(self.op(t, &id, &field, value));
                }
                self.w.apply(&ops)?;
            }
            Place::Kept => {
                let workspace = &self.header.as_ref().expect("checked in take").workspace;
                self.w
                    .conn()
                    .prepare_cached(
                        "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)
                         on conflict (id) do update set tbl = excluded.tbl, created = excluded.created,
                         doc = excluded.doc, workspaceId = excluded.workspaceId",
                    )?
                    .execute(params![id, table, created, Value::Object(doc).to_string(), workspace])?;
            }
        }
        self.placed.push((place, table, id));
        Ok(())
    }

    /// One field of a row, stamped with the import's next clock reading.
    fn op(&mut self, table: Table, id: &str, field: &str, value: Value) -> Op {
        let header = self.header.as_ref().expect("checked in take");
        let n = self.seq;
        self.seq += 1;
        let hlc = Hlc { millis: header.millis + n / PER_MILLI, counter: (n % PER_MILLI) as u32, device: header.device };
        Op { hlc: hlc.encode(), table: table.number(), id: id.to_owned(), field: field.to_owned(), value: Some(value) }
    }

    fn file(&mut self, f: &Value) -> Result<()> {
        let id = text(f, "id")?.to_owned();
        ensure!(self.storage.contains_key(&id), "bytes of {id}, which no _storage row before them names");
        ensure!(self.files_seen.insert(id.clone()), "the bytes of {id} are in the file twice");
        self.pending = Some(Pending {
            size: f["size"].as_u64().with_context(|| format!("file {id} has no size"))?,
            sha256: text(f, "sha256")?.to_owned(),
            content_type: f.get("contentType").and_then(Value::as_str).map(str::to_owned),
            data: Vec::new(),
            id,
        });
        Ok(())
    }

    fn bytes(&mut self, b: &Value) -> Result<()> {
        let pending = self.pending.as_mut().context("bytes with no file before them")?;
        let id = text(b, "id")?;
        ensure!(id == pending.id, "bytes of {id} among those of {}", pending.id);
        ensure!(b["at"].as_u64() == Some(pending.data.len() as u64), "the bytes of {id} are out of order");
        let chunk = base64::engine::general_purpose::STANDARD
            .decode(text(b, "data")?)
            .with_context(|| format!("the bytes of {id} are not base64"))?;
        ensure!(pending.data.len() as u64 + chunk.len() as u64 <= pending.size, "{id} has more bytes than its size");
        pending.data.extend_from_slice(&chunk);
        Ok(())
    }

    /// The file whose bytes were arriving is whole: checked, and kept.
    fn end_file(&mut self) -> Result<()> {
        let Some(p) = self.pending.take() else { return Ok(()) };
        let size = p.data.len() as u64;
        ensure!(size == p.size, "file {} has {size} bytes of its {}", p.id, p.size);
        let digest = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(&p.data));
        ensure!(digest == p.sha256, "the bytes of file {} are not the ones exported (SHA-256)", p.id);
        let (row_size, row_sha256) = &self.storage[&p.id];
        ensure!(row_size.is_none_or(|s| s == size), "file {} is not the size its row says", p.id);
        ensure!(row_sha256.as_ref().is_none_or(|s| *s == digest), "file {} is not the one its row names", p.id);
        let workspace = &self.header.as_ref().expect("checked in take").workspace;
        self.w
            .conn()
            .prepare_cached(
                "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values (?1, ?2, ?3, ?4, ?5, ?6)
                 on conflict (id) do update set workspaceId = excluded.workspaceId, contentType = excluded.contentType,
                 size = excluded.size, sha256 = excluded.sha256, content = excluded.content",
            )?
            .execute(params![p.id, workspace, p.content_type, size as i64, digest, p.data])?;
        self.files += 1;
        self.bytes += size;
        Ok(())
    }

    fn finish(mut self) -> Result<Report> {
        self.end_file()?;
        let footer = self.footer.take().context("the file ends before its footer: it was cut short")?;
        let header = self.header.take().context("the file is empty")?;
        let rows = footer["rows"].as_object().context("the footer counts no rows")?;
        for (table, n) in rows {
            let here = self.counts.get(table).map_or(0, |c| c.in_file);
            ensure!(n.as_u64() == Some(here), "the footer counts {n} rows of {table}, and the file holds {here}");
        }
        for (table, c) in &self.counts {
            ensure!(
                rows.contains_key(table),
                "the file holds {} rows of {table}, which the footer does not count",
                c.in_file
            );
        }
        ensure!(
            footer["files"].as_u64() == Some(self.files),
            "the footer counts {} files, and the file holds {}",
            footer["files"],
            self.files
        );
        ensure!(
            footer["bytes"].as_u64() == Some(self.bytes),
            "the footer counts {} bytes of files, and the file holds {}",
            footer["bytes"],
            self.bytes
        );
        let without: Vec<&String> = self.storage.keys().filter(|id| !self.files_seen.contains(*id)).collect();
        ensure!(without.is_empty(), "{} files have a row but no bytes, the first {}", without.len(), without[0]);

        let me = self.me.clone().with_context(|| format!("no one in the export has the email {}", self.email))?;
        ensure!(self.members.contains(&me), "{} is not a member of {}", self.email, header.name);
        let replaced = self.replace_earlier_account(&me)?;
        self.check_landed()?;
        Ok(Report {
            workspace: header.workspace,
            name: header.name,
            me,
            email: self.email,
            replaced,
            tables: self.counts,
            files: self.files,
            bytes: self.bytes,
            missing_files: footer["missingFiles"].as_array().map_or(0, |m| m.len() as u64),
        })
    }

    /// The account the app made for this device's person before the import, if any, gives way to
    /// theirs from the export, when nothing names it. When something does (they had started using
    /// the app), the import stops rather than leave those rows pointing at no one.
    fn replace_earlier_account(&self, me: &str) -> Result<Option<String>> {
        let conn = self.w.conn();
        let earlier: Option<String> = conn
            .prepare_cached("select id from users where doc ->> '$.tokenIdentifier' = ?1 and id != ?2")?
            .query_row(params![self.token, me], |r| r.get(0))
            .optional()?;
        let Some(earlier) = earlier else { return Ok(None) };
        let mut naming = Vec::new();
        for table in Table::ALL {
            let n: i64 = conn
                .prepare_cached(&format!(
                    "select count(*) from {} where id != ?1 and instr(doc, ?1) > 0",
                    table.name()
                ))?
                .query_row([&earlier], |r| r.get(0))?;
            if n > 0 {
                naming.push(format!("{n} {}", table.name()));
            }
        }
        ensure!(
            naming.is_empty(),
            "this app already has an account of its own, and {} name it. Import into a new database \
             (krnl-desktop --db NEW.db --import FILE --as EMAIL), so nothing is left pointing at no one.",
            naming.join(", ")
        );
        self.w.delete(Table::Users, &earlier)?;
        Ok(Some(earlier))
    }

    /// Each row of the file, looked for where it went, and each table's rows counted.
    fn check_landed(&mut self) -> Result<()> {
        let conn = self.w.conn();
        let mut lost = Vec::new();
        for (place, table, id) in &self.placed {
            let found: Option<i64> = match place {
                Place::Store(t) => conn
                    .prepare_cached(&format!("select 1 from {} where id = ?1", t.name()))?
                    .query_row([id], |r| r.get(0))
                    .optional()?,
                Place::Kept => conn
                    .prepare_cached("select 1 from importedRows where id = ?1 and tbl = ?2")?
                    .query_row([id, table], |r| r.get(0))
                    .optional()?,
            };
            let count = self.counts.get_mut(table).expect("counted when read");
            match (found, place) {
                (Some(_), Place::Store(_)) => count.in_store += 1,
                (Some(_), Place::Kept) => count.kept += 1,
                (None, _) => lost.push(format!("{table} {id}")),
            }
        }
        ensure!(
            lost.is_empty(),
            "{} rows did not land (deleted on this device before?), the first {}",
            lost.len(),
            lost[0]
        );
        for (table, c) in &self.counts {
            ensure!(
                c.in_store + c.kept == c.in_file,
                "{table}: {} in the file, {} found",
                c.in_file,
                c.in_store + c.kept
            );
        }
        Ok(())
    }
}

/// Where a row of `table` goes: into the core's own table, or kept aside as it came.
fn place(table: &str, doc: &Map<String, Value>) -> Place {
    let Some(t) = Table::ALL.into_iter().find(|t| t.name() == table) else { return Place::Kept };
    match t {
        // Its secret stayed with the hosted app: a key here could never be used.
        Table::ApiKeys => Place::Kept,
        // Not ended: an agent here could claim it and do its work a second time.
        Table::Runs if doc.get("endedAt").is_none_or(Value::is_null) => Place::Kept,
        t => Place::Store(t),
    }
}

fn text<'v>(v: &'v Value, field: &str) -> Result<&'v str> {
    v.get(field).and_then(Value::as_str).ok_or_else(|| anyhow!("no {field}"))
}

/// Milliseconds since 1970 of a time as JavaScript's `toISOString` writes it: `2026-11-06T01:07:28.299Z`.
fn millis_of(iso: &str) -> Option<u64> {
    let b = iso.as_bytes();
    let shape = b.len() == 24
        && [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':'), (19, b'.'), (23, b'Z')]
            .iter()
            .all(|&(i, c)| b[i] == c);
    if !shape {
        return None;
    }
    let num = |from: usize, to: usize| iso.get(from..to)?.parse::<i64>().ok();
    let (y, m, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, min, s, ms) = (num(11, 13)?, num(14, 16)?, num(17, 19)?, num(20, 23)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || h > 23 || min > 59 || s > 60 {
        return None;
    }
    // Days from 1970-01-01 to the date (Howard Hinnant's days_from_civil).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from((((days * 24 + h) * 60 + min) * 60 + s) * 1000 + ms).ok()
}

impl Report {
    pub fn rows(&self) -> u64 {
        self.tables.values().map(|c| c.in_file).sum()
    }
}

impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "moved in workspace \"{}\" ({}) as {} ({})", self.name, self.workspace, self.email, self.me)?;
        if let Some(earlier) = &self.replaced {
            writeln!(f, "the account this app had made before ({earlier}) named nothing, and gave way to it")?;
        }
        writeln!(f, "{:<28} {:>11} {:>12} {:>10}", "table", "in the file", "in the store", "kept aside")?;
        for (table, c) in &self.tables {
            writeln!(f, "{table:<28} {:>11} {:>12} {:>10}", c.in_file, c.in_store, c.kept)?;
        }
        writeln!(f, "files: {} ({} bytes), each matching its size and SHA-256, kept aside", self.files, self.bytes)?;
        if self.missing_files > 0 {
            writeln!(f, "files rows name that the hosted app no longer had: {}", self.missing_files)?;
        }
        writeln!(f, "every row accounted for: {} rows", self.rows())
    }
}

#[cfg(test)]
mod tests;
