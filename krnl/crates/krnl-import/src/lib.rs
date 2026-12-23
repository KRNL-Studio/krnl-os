//! Moving in: a workspace exported from os.krnl.studio (`krnl/tools/export`) into this device's
//! database, in one transaction, with every row counted on both sides.
//!
//! A workspace moves in once, and only as new rows of its own:
//! - A database that has held the workspace before (moved in, or synced from another device) refuses
//!   it. To move in a newer export, import it into a new database.
//! - Every row's id is new here, except a person already here (the same person in another workspace),
//!   whose row is left as it is.
//! - A row of a table that names a workspace names this one, and nothing in any row points at a row
//!   this database already has, other than a person. A link to a member, project, folder, channel,
//!   grant or workspace, a row's link to its parent (a description's issue, a board op's board: the
//!   links of the hosted app's cascade map), and a person a text mentions (`<@memberId>`), must be to
//!   a row of the file itself, so nothing arriving later (by sync) can complete it. A row that names
//!   no workspace is of its parent's, so it must have one. So a file can add a workspace, and never
//!   add to, change or reach into another.
//!
//! Where the rows go:
//! - Rows of the tables the core has go into them through the change log (`Write::apply`), with their
//!   own ids and creation times, so sync sends them on like any other change. Their clock readings
//!   come from the export's time and their place in the file, under a device id made from the file's
//!   own bytes: two devices importing the same file write the same changes, and two different files
//!   never share a reading.
//! - Rows of tables the core has not ported yet go into `importedRows` as they came, and the bytes of
//!   the files they name into `importedFiles`, each checked against its size and SHA-256. A module that
//!   ports one of those tables moves its rows out (krnl-store's `schema/import.rs`).
//! - Some rows and fields the core does have a table for are kept aside instead: agent keys, whose
//!   secrets stayed with the hosted app (the export leaves them out), so they could never be used here;
//!   runs that had not ended, which an agent here could otherwise claim and run a second time; an
//!   issue's work queue job that was still open, for the same reason (the issue moves in without it);
//!   and a scheduled job, which the export never carries and which would run here again. A
//!   database moves in without the time its next round of clock formulas was due, as that round's
//!   job stayed behind; it is noted (`TIME_REFRESH`), and the round starts again here.
//! - Only the operator's hosted move into a fresh database admits device and workspace keys.
//!   Withheld keys arrive without credentials and stay aside. The move drops deleted projects
//!   from a key's scope, keeping the scope even if empty. Form links go into private publication
//!   state by hash. A link to a page the workspace no longer has stays as it was written, and is
//!   counted: every other import refuses it. The desktop entry point always refuses such an archive.
//! - The person running the app is one of the workspace's people (a member not removed), named by
//!   their email: their account becomes this device's through a local sign-in binding, made after
//!   the rows. A binding to an account the app made at an earlier launch gives way only when no
//!   local rows name that account; the account stays for other devices. An account already here
//!   becomes this device's only if it was already: an email in a file proves nothing.
//!
//! The file is checked from its header to its footer: its format, version and time, each row once,
//! no field the export never carries, each table's count against the footer's, each file's bytes. Then
//! each row is looked for where it went. Anything wrong rolls the whole import back.
//!
//! A row of a table the hosted app validates must match that table's validator as this build has it
//! (`row_schema`, from hub/convex/schema.ts): every required field, no undeclared one, each of the right
//! type, its id of its table. A row the hosted app reads with `.unique()` (a person's membership, a
//! page's source, a file's claim) is the only one with its key in the file. An export names the
//! validators it was made under (its header's `schemaDigest`): one made under others, by a different
//! version of the app, is refused before any row is read.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, ensure, Context, Result};
use base64::Engine as _;
use krnl_core::managed_refs::Inventory;
use krnl_core::parents::parents;
use krnl_core::sync_types::ImportOrigin;
use krnl_core::{table_number_of, Hlc, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::sign_in::{self, Binding, Via};
use krnl_store::{Op, Store, Write};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub mod import_origin;
mod row_schema;

const FORMAT: &str = "krnl-os-workspace";
const VERSION: u64 = 1;
/// The clock readings one millisecond holds: the counter's six digits.
const PER_MILLI: u64 = 1_000_000;
/// 2024-01-01, before the hosted app could export anything.
const EARLIEST: u64 = 1_704_067_200_000;
/// How far ahead of this device's clock an export's time may be: another computer's clock running fast.
const AHEAD: u64 = 5 * 60 * 1000;
/// How far apart rows dated after their export are placed, just after the export's time: more than the
/// few units of precision a time this size has, so each keeps its own place.
const FUTURE_STEP: f64 = 0.001;
/// The table under which `importedRows` keeps an issue's open work queue job.
pub const QUEUE_JOBS: &str = "issues.workQueue";
/// The table under which `importedRows` notes, by database id, a database whose round of clock
/// formulas is to start again here (krnl-api's database_move_in.rs starts it).
pub const TIME_REFRESH: &str = "databases.timeRefresh";

/// What an import did, table by table.
#[derive(Debug)]
pub struct Report {
    pub archive_sha256: [u8; 32],
    pub workspace: String,
    pub name: String,
    /// The account that is now this device's person.
    pub me: String,
    pub email: String,
    /// The account this device signed in as before its binding moved to `me`. The account stays.
    pub replaced: Option<String>,
    pub tables: BTreeMap<String, Count>,
    pub files: u64,
    pub bytes: u64,
    /// Files rows name that the hosted app no longer had (the export's footer).
    pub missing_files: u64,
    /// People this database had already (from another workspace), whose rows were left as they were.
    pub people_here: u64,
    /// Issues whose work queue job was still open, moved in without it (kept aside under `QUEUE_JOBS`).
    pub queue_jobs: u64,
    /// Rows dated after the export was made, moved in just after its time, in their order.
    pub future_dated: u64,
    /// Links installed in private publication state during a hosted move.
    pub form_links: u64,
    /// Links to a page the workspace no longer has, left as they were written during a hosted move.
    /// One link counts once for each copy of the page's text: its body, its editor state and its history.
    pub dead_links: u64,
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
    import_file(store, file, email, false)
}

/// Only for the operator running krnl-import --hosted-move on a trusted export.
/// The app always calls `import`. No field in the file can select this path.
pub fn import_hosted_move(store: &Store, file: &Path, email: &str) -> Result<Report> {
    import_file(store, file, email, true)
}

fn import_file(store: &Store, file: &Path, email: &str, hosted_move: bool) -> Result<Report> {
    let now = u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
    let token = format!("local|{}", store.device());
    let mut opened = File::open(file).with_context(|| format!("opening {}", file.display()))?;
    // The file is read twice: first for the device id of its clock readings, then to import it. The
    // second reading is hashed too and must match, so what moves in is what the id was made from.
    let (digest, legacy_digest) = digest_of(&mut opened).with_context(|| format!("reading {}", file.display()))?;
    opened.seek(SeekFrom::Start(0))?;
    let device = u64::from_be_bytes(legacy_digest[..8].try_into().expect("8 bytes"));
    let origin = ImportOrigin { archive_sha256: digest, importer_plan: import_origin::IMPORTER_PLAN };
    store.write(|w| {
        let mut reader = BufReader::new(flate2::read::MultiGzDecoder::new(Hashing::new(opened)));
        let mut run = Run::new(w, token, email, device, now);
        run.hosted_move = hosted_move;
        for (n, line) in (&mut reader).lines().enumerate() {
            let at = || format!("line {} of {}", n + 1, file.display());
            let line = line.with_context(at)?;
            let value: Value = serde_json::from_str(&line).with_context(at)?;
            run.take(value).with_context(at)?;
        }
        let report = run.finish(origin).with_context(|| format!("importing {}", file.display()))?;
        let mut rest = reader.into_inner().into_inner();
        io::copy(&mut rest, &mut io::sink()).with_context(|| format!("reading {}", file.display()))?;
        ensure!(rest.finish() == (digest, legacy_digest), "{} changed while it was being imported", file.display());
        Ok(report)
    })
}

/// Hash the exact export and retain its legacy clock namespace. The legacy tag
/// and 64-bit device suffix stay readable by standalone profiles.
struct Hashing<R> {
    inner: R,
    hash: Sha256,
    legacy: Sha256,
}

impl<R> Hashing<R> {
    fn new(inner: R) -> Self {
        let mut hash = Sha256::new();
        hash.update(b"krnl-import\0");
        Hashing { inner, hash: Sha256::new(), legacy: hash }
    }

    fn finish(self) -> ([u8; 32], [u8; 32]) {
        (self.hash.finalize().into(), self.legacy.finalize().into())
    }
}

impl<R: Read> Read for Hashing<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hash.update(&buf[..n]);
        self.legacy.update(&buf[..n]);
        Ok(n)
    }
}

fn digest_of(file: &mut File) -> io::Result<([u8; 32], [u8; 32])> {
    let mut hashing = Hashing::new(file);
    io::copy(&mut hashing, &mut io::sink())?;
    Ok(hashing.finish())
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
    /// The fields the export left out of each table (its header's `removed`).
    removed: HashMap<String, HashSet<String>>,
    /// Whether the header named compatible validators (`schemaDigest`). An older exporter names none.
    digested: bool,
    millis: u64,
    /// The export's own time (`exportedAt`), in milliseconds, by the exporting computer's clock. The
    /// export takes it once its transaction has found every row it carries, so a row dated later came
    /// from a clock that ran ahead (or from a hosted server's clock a little ahead of the exporting
    /// computer's).
    exported: f64,
}

/// A row dated after its export (`Header::exported`), landed once every such row is known, so they can
/// keep their order just after the export's time.
struct LateRow {
    place: Place,
    table: String,
    id: String,
    created: f64,
    /// The row itself, or `None` for a row staged in `sync_import_pending_refs_v2`, which lands there.
    doc: Option<krnl_store::Doc>,
    person_here: bool,
    first_clock: u64,
}

/// A file whose bytes are arriving.
struct Pending {
    id: String,
    size: u64,
    sha256: Option<String>,
    content_type: Option<String>,
    data: Vec<u8>,
}

struct Run<'a, 'c> {
    w: &'a Write<'c>,
    token: String,
    email: String,
    device: u64,
    now: u64,
    hosted_move: bool,
    token_hashes: HashSet<String>,
    form_links: u64,
    header: Option<Header>,
    footer: Option<Value>,
    seq: u64,
    /// Each row of the file so far, and its table.
    ids: HashMap<String, String>,
    identities: row_schema::Identities,
    placed: Vec<(Place, String, String)>,
    reused_people: HashSet<String>,
    relation_edges: HashSet<(String, String, String)>,
    counts: BTreeMap<String, Count>,
    /// Each member's person, and whether they are still a member.
    members: HashMap<String, bool>,
    /// Each member row by its id, for checks across rows.
    member_rows: HashMap<String, Map<String, Value>>,
    /// Each form, by its id: its actor must be its own (`check_forms`).
    forms: Vec<(String, Map<String, Value>)>,
    me: Option<String>,
    /// Whether `me` was here before the import.
    me_here: bool,
    /// Ids rows point at that must be among the file's own rows by its end: (which row, the id, and
    /// the table it must be a row of when it is the row's parent).
    needed: Vec<(String, String, Option<&'static str>)>,
    people_here: u64,
    queue_jobs: u64,
    future: Vec<LateRow>,
    /// `_storage` rows: their size and SHA-256, for their bytes to match.
    storage: BTreeMap<String, (Option<u64>, Option<String>)>,
    files_seen: HashSet<String>,
    pending: Option<Pending>,
    files: u64,
    bytes: u64,
}

impl<'a, 'c> Run<'a, 'c> {
    fn new(w: &'a Write<'c>, token: String, email: &str, device: u64, now: u64) -> Self {
        Run {
            w,
            token,
            email: email.trim().to_lowercase(),
            device,
            now,
            hosted_move: false,
            token_hashes: HashSet::new(),
            form_links: 0,
            header: None,
            footer: None,
            seq: 0,
            ids: HashMap::new(),
            identities: row_schema::Identities::default(),
            placed: Vec::new(),
            reused_people: HashSet::new(),
            relation_edges: HashSet::new(),
            counts: BTreeMap::new(),
            members: HashMap::new(),
            member_rows: HashMap::new(),
            forms: Vec::new(),
            me: None,
            me_here: false,
            needed: Vec::new(),
            people_here: 0,
            queue_jobs: 0,
            future: Vec::new(),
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
        if self.hosted_move {
            ensure!(h["hostedMove"] == true, "--hosted-move requires a hosted move export");
        } else {
            ensure!(h.get("hostedMove").is_none(), "a hosted move export requires krnl-import --hosted-move");
        }
        // The validators its rows were made under (export.mts digestFor). An export made under
        // others is refused whole, before its first row, not row by row.
        let digest = h.get("schemaDigest");
        ensure!(
            if self.hosted_move {
                digest == Some(&row_schema::snapshot()["hostedDigest"])
            } else {
                digest.is_none_or(row_schema::same_schema)
            },
            "This export was made by a different version of KRNL OS than this app. Update the app, export again, \
             and import again."
        );
        let exported = text(h, "exportedAt")?;
        let millis = millis_of(exported).with_context(|| format!("exportedAt {exported} is not a time"))?;
        // A time that can't be right is refused. One a little ahead (another computer's clock running
        // fast) is taken, but the rows' clock readings start no later than this computer's clock: this
        // device's clock never goes back behind a reading it has seen, even from an import that is
        // then refused, so a reading ahead would stamp every change made here after with it.
        ensure!(
            (EARLIEST..=self.now + AHEAD).contains(&millis),
            "the export says it was made at {exported}, which is not a time it could have been made \
             (this computer's clock says {})",
            iso_of(self.now)
        );
        let workspace = text(&h["workspace"], "id")?.to_owned();
        let name = text(&h["workspace"], "name")?.to_owned();
        ensure!(table_number_of(&workspace) == Some(Table::Workspaces.number()), "{workspace} is not a workspace id");
        // Anything of it here, its own row or a row that names it, arrived by sync or not.
        let mut checks = vec![
            ("select 1 from workspaces where id = ?1".to_owned(), &workspace),
            ("select 1 from importedRows where workspaceId = ?1 limit 1".to_owned(), &workspace),
            ("select 1 from importedFiles where workspaceId = ?1 limit 1".to_owned(), &workspace),
        ];
        for t in Table::ALL.into_iter().filter(|t| t.in_workspace()) {
            let sql = format!("select 1 from {} where doc ->> '$.workspaceId' = ?1 limit 1", t.name());
            checks.push((sql, &workspace));
        }
        let conn = self.w.conn();
        if self.hosted_move {
            // Accounts and token lookups are global. Check inside the same write as the import.
            let private =
                ["databaseFormPublications", "importedRows", "importedFiles", "ops", "known_rows", "known_workspaces"];
            for table in Table::ALL.into_iter().map(Table::name).chain(private) {
                let sql = format!("select exists(select 1 from {table})");
                ensure!(!conn.query_row(&sql, [], |r| r.get::<_, bool>(0))?, "a hosted move requires a fresh database");
            }
        }
        let mut before = self.w.workspace_in_history(&workspace)?;
        for (sql, param) in &checks {
            before |= conn.prepare_cached(sql)?.query_row([param], |_| Ok(())).optional()?.is_some();
        }
        ensure!(
            !before,
            "workspace \"{name}\" ({workspace}) has been in this database before: a workspace moves in once, \
             so nothing changed here since is undone. To move in a newer export, import it into a new \
             database (krnl-desktop --db NEW.db --import FILE --as EMAIL)."
        );
        let tables = h["tables"].as_array().context("the header lists no tables")?;
        for table in tables.iter().filter_map(Value::as_str) {
            table_of(table)?;
        }
        let removed = h["removed"].as_array().into_iter().flatten().filter_map(|r| {
            let fields = r["fields"].as_array()?.iter().filter_map(Value::as_str).map(str::to_owned).collect();
            Some((r["table"].as_str()?.to_owned(), fields))
        });
        self.w.conn().execute_batch(
            "create table sync_import_pending_refs_v2 (
                seq integer primary key, tbl text not null, tableNumber integer, id text not null,
                created real not null, doc text not null, firstClock integer not null
             )",
        )?;
        self.header = Some(Header {
            name,
            workspace,
            tables: tables.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            removed: removed.collect(),
            digested: digest.is_some(),
            millis: millis.min(self.now),
            exported: millis as f64,
        });
        Ok(())
    }

    /// A key can precede its projects, just as a page can precede the files it links to.
    fn needs_inventory(&self, table: &str) -> bool {
        import_origin::managed_payload(table) || (self.hosted_move && table == "apiKeys")
    }

    fn row(&mut self, r: Value) -> Result<()> {
        // Hosted JSONB exports cannot contain NUL. Refuse it before classification and references.
        krnl_store::refuse_nul(&r, true)?;
        let table = text(&r, "table")?.to_owned();
        let id = text(&r, "id")?.to_owned();
        let created = r["creationTime"].as_f64().with_context(|| format!("{table} {id} has no creation time"))?;
        let Some(Value::Object(mut doc)) = r.get("doc").cloned() else { bail!("{table} {id} has no fields") };
        let header = self.header.as_ref().expect("checked in take");
        ensure!(
            created.is_finite() && created >= 0.0,
            "{table} {id} says it was made at {created}, which is not a time it could have been made"
        );
        // A row dated after the export was made: the hosted data holds it so, from a clock that ran ahead.
        // Taken as it is, its time would become the floor of every creation time this database gives out
        // after (the store opens on the largest it holds), so every new row would sort as if made in that
        // future, for good. Refused, the workspace could not move until that date. It is placed just after
        // the export's time instead, once every such row is known, keeping its order among them and after
        // every other row; the export's time is never more than a little ahead of this computer's clock
        // (`header`). A row only seconds after it (the two clocks a little apart) moves by those seconds.
        let future = created > header.exported;
        let (workspace, digested) = (header.workspace.clone(), header.digested);
        ensure!(header.tables.contains(&table), "a row of {table}, which the header does not list");
        ensure!(self.ids.insert(id.clone(), table.clone()).is_none(), "{table} {id} is in the file twice");
        ensure!(!doc.keys().any(|k| k.starts_with('_')), "{table} {id} has a field whose name starts with _");
        let removed = header.removed.get(&table);
        if let Some(field) =
            doc.keys().find(|f| omitted(&table, f, self.hosted_move) || removed.is_some_and(|r| r.contains(*f)))
        {
            // A person's sign-in, a run's claim, a key's hash: a row carrying one did not come from an
            // export, and here it could act.
            bail!("{table} {id} has {field}, which an export never carries");
        }
        // Legacy keys share a label and creator. The exporter records the original kind outside
        // the document so dropping a workspace key's scope cannot turn it into a device key.
        let hosted_key = self.hosted_move && table == "apiKeys";
        if hosted_key {
            let kind = if doc.contains_key("scope") { "workspace" } else { "device" };
            ensure!(r["keyKind"] == kind, "apiKeys {id}: missing or inconsistent key kind");
        }
        let withheld = hosted_key && r["withheld"] == true;
        let mut place = if hosted_key && !withheld { Place::Store(Table::ApiKeys) } else { place(&table, &doc)? };
        if table == "databaseRelationEdges" {
            // An older export may contain two rows for one logical edge. Keep
            // the extra ID as provenance until native projection consumes it.
            if let (Some(source), Some(property), Some(target)) = (
                doc.get("sourceId").and_then(Value::as_str),
                doc.get("propertyId").and_then(Value::as_str),
                doc.get("targetId").and_then(Value::as_str),
            ) {
                if !self.relation_edges.insert((source.to_owned(), property.to_owned(), target.to_owned())) {
                    place = Place::Kept;
                }
            }
        }
        // Of this workspace, and no other.
        let named = doc.get("workspaceId");
        match place {
            Place::Store(Table::Workspaces) => {
                ensure!(id == workspace, "a second workspace, {id}, in the export of {workspace}")
            }
            Place::Store(t) if t.in_workspace() => ensure!(
                named.and_then(Value::as_str) == Some(workspace.as_str()),
                "{table} {id} is not of workspace {workspace}"
            ),
            _ => {
                ensure!(named.is_none_or(|n| n == &workspace), "{table} {id} is not of workspace {workspace}");
                // A row that names no workspace is of its parent's: without one in the file, it could
                // be of any workspace's, even one that arrives here later. A person, a file's row (its
                // bytes are kept under this workspace) and a scheduled job (kept aside, never run) are
                // no one's children.
                let parent = || parents(&table).iter().any(|(field, _)| doc.get(*field).is_some_and(|v| !v.is_null()));
                let unowned = matches!(table.as_str(), "users" | "_storage" | "_scheduled_functions");
                ensure!(
                    named.is_some() || unowned || parent(),
                    "{table} {id} names no workspace and no parent: an import only adds a workspace of its own"
                );
            }
        }
        let staged = self.needs_inventory(&table);
        if !staged {
            self.ensure_points_inside(&table, &id, &doc)?;
        }
        // A withheld key must match the ordinary export, with neither hash nor hint.
        row_schema::validate(&table, &id, &doc, digested, self.hosted_move && !withheld)?;
        self.identities.check(self.w, &table, &id, &doc)?;
        let person_here = table == "users" && self.person_here(&id, &doc)?;
        if !person_here {
            ensure!(!self.here(&id)?, "{table} {id} is in this database already: an import only adds rows");
        }
        self.counts.entry(table.clone()).or_default().in_file += 1;
        match table.as_str() {
            "members" => {
                if let Some(user) = doc.get("userId").and_then(Value::as_str) {
                    let active = doc.get("removed").and_then(Value::as_bool) != Some(true);
                    *self.members.entry(user.to_owned()).or_default() |= active;
                }
                self.member_rows.insert(id.clone(), doc.clone());
            }
            "apiKeys" if place == Place::Store(Table::ApiKeys) => {
                let creator = doc["createdBy"].as_str().context("missing key creator")?;
                self.needed.push((format!("{table} {id}"), creator.to_owned(), Some("members")));
                self.check_hash(doc["tokenHash"].as_str().context("missing key hash")?)?;
                ensure!(doc["hint"].as_str().is_some_and(|s| s.len() == 4), "invalid key hint");
                if let Some(scope) = doc.get("scope") {
                    ensure!(scope["expiresAt"].as_f64().is_some(), "invalid workspace key expiry");
                }
            }
            "databaseForms" => {
                if self.hosted_move {
                    // The core uses the form id for a legacy publication. Keep the hash out of
                    // the form document and its change log, just as database_forms/003 does.
                    if let Some(Value::String(hash)) = doc.remove("tokenHash") {
                        self.check_hash(&hash)?;
                        ensure!(doc.contains_key("publishedBy"), "form link has no publisher");
                        self.form_links += self.w.conn().execute(
                            "insert into databaseFormPublications (formId, publicationId, token, tokenHash)
                             values (?1, ?1, null, ?2)",
                            params![id, hash],
                        )? as u64;
                    } else {
                        ensure!(doc["enabled"] == false && !doc.contains_key("publishedBy"), "missing form link hash");
                    }
                }
                self.forms.push((id.clone(), doc.clone()));
            }
            "users" => {
                let email = doc.get("email").and_then(Value::as_str).map(|e| e.trim().to_lowercase());
                if email.as_deref() == Some(self.email.as_str()) {
                    ensure!(self.me.is_none(), "two people in the export have the email {}", self.email);
                    self.me = Some(id.clone());
                    self.me_here = person_here;
                }
            }
            "issues" if open_queue_job(&doc) => {
                let job = doc.remove("workQueue").expect("an open job");
                self.keep(&id, QUEUE_JOBS, created, &Map::from_iter([("workQueue".to_owned(), job)]))?;
                self.queue_jobs += 1;
            }
            // When the hosted app's next round of clock formulas is due. The export carries the time but
            // not the scheduled job, and here a recent one would read as a round already booked, so
            // those values would not move again until something started a new round. The database is
            // noted instead, and its round starts once the import is in (TS:
            // hub/convex/lib/databaseComputed.ts:405 scheduleTimeRefresh).
            "databases" => {
                doc.remove("timeRefreshAt");
                self.keep(&id, TIME_REFRESH, created, &Map::new())?;
            }
            "_storage" => {
                let size = doc.get("size").and_then(Value::as_u64);
                let sha256 = doc.get("sha256").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
                self.storage.insert(id.clone(), (size, sha256));
            }
            _ => {}
        }
        if staged {
            let first_clock = self.seq;
            if matches!(place, Place::Store(_)) {
                self.seq += doc.len() as u64 + 1;
            }
            let number = match place {
                Place::Store(table) => Some(table.number()),
                Place::Kept => None,
            };
            self.w
                .conn()
                .prepare_cached(
                    "insert into sync_import_pending_refs_v2 (tbl, tableNumber, id, created, doc, firstClock)
                 values (?1, ?2, ?3, ?4, ?5, ?6)",
                )?
                .execute(params![table, number, id, created, serde_json::to_string(&doc)?, first_clock])?;
            if future {
                let (table, id) = (table.clone(), id.clone());
                self.future.push(LateRow { place, table, id, created, doc: None, person_here: false, first_clock });
            }
        } else if future {
            // The clock readings landing it takes now, so later rows' readings stay as they were.
            let first_clock = self.seq;
            if matches!(place, Place::Store(_)) {
                self.seq += doc.len() as u64 + 1;
            }
            let (table, id) = (table.clone(), id.clone());
            self.future.push(LateRow { place, table, id, created, doc: Some(doc), person_here, first_clock });
        } else {
            self.land(place, &table, &id, created, doc, person_here)?;
        }
        self.placed.push((place, table, id));
        Ok(())
    }

    /// Include rows dated after the export, which have yet to land. Never print the value.
    fn check_hash(&mut self, hash: &str) -> Result<()> {
        ensure!(hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')), "invalid token hash");
        ensure!(self.token_hashes.insert(hash.to_owned()), "duplicate token hash");
        Ok(())
    }

    fn land(
        &mut self,
        place: Place,
        name: &str,
        id: &str,
        created: f64,
        doc: krnl_store::Doc,
        person_here: bool,
    ) -> Result<()> {
        match place {
            Place::Store(Table::DatabaseRelationEdges) => {
                // Keep subsequent archive stamps stable. The edge itself is a local projection.
                self.seq += doc.len() as u64 + 1;
                self.w.insert_moved(Table::DatabaseRelationEdges, id, created, doc)?;
            }
            Place::Store(t) => {
                ensure!(table_number_of(id) == Some(t.number()), "{name} {id} is not an id of that table");
                if person_here {
                    self.seq += doc.len() as u64 + 1;
                    self.people_here += 1;
                    self.reused_people.insert(id.to_owned());
                } else if self.w.may_have_unlogged_rows()? {
                    self.seq += doc.len() as u64 + 1;
                    self.w.insert_moved(t, id, created, doc)?;
                } else {
                    let mut ops = vec![self.op(t, id, "_creationTime", Value::from(created))];
                    for (field, value) in doc {
                        ops.push(self.op(t, id, &field, value));
                    }
                    self.w.apply(&ops)?;
                }
            }
            Place::Kept => self.keep(id, name, created, &doc)?,
        }
        Ok(())
    }

    /// Whether this database has a row, or had one, with this id: in the core's tables or their change
    /// log, or kept aside by an earlier import.
    fn here(&self, id: &str) -> Result<bool> {
        let mut queries = vec![
            "select 1 from importedRows where id = ?1".to_owned(),
            "select 1 from importedFiles where id = ?1".to_owned(),
        ];
        if self.w.row_in_legacy_history(id)? {
            return Ok(true);
        }
        if let Some(t) = table_number_of(id).and_then(Table::from_number) {
            queries.push(format!("select 1 from {} where id = ?1", t.name()));
        }
        for sql in &queries {
            if self.w.conn().prepare_cached(sql)?.query_row([id], |_| Ok(())).optional()?.is_some() {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether this person is here already, from another workspace: then their row stays as it is. It
    /// must be the same person, by email.
    fn person_here(&self, id: &str, doc: &Map<String, Value>) -> Result<bool> {
        let here: Option<Option<String>> = self
            .w
            .conn()
            .prepare_cached("select doc ->> '$.email' from users where id = ?1")?
            .query_row([id], |r| r.get(0))
            .optional()?;
        let Some(email) = here else { return Ok(false) };
        let lower = |e: Option<&str>| e.map(|e| e.trim().to_lowercase());
        ensure!(
            lower(email.as_deref()) == lower(doc.get("email").and_then(Value::as_str)),
            "users {id} is in this database already, with another email"
        );
        Ok(true)
    }

    /// The hosted app leaves a deleted project in a workspace key's scope (lib/purge.ts, KOB-144).
    /// Keep only projects in this file. An empty list grants nothing in krnl-api's own_perms.
    /// Removing the scope itself would turn the key into a device key.
    fn trim_key_scope(&self, id: &str, doc: &mut krnl_store::Doc) -> Result<()> {
        let Some(scope) = doc.get_mut("scope") else { return Ok(()) };
        let projects = scope["projects"].as_array_mut().context("invalid workspace key projects")?;
        for project in std::mem::take(projects) {
            let other = project.as_str().context("invalid workspace key project")?;
            match self.ids.get(other).map(String::as_str) {
                Some("projects") => projects.push(project),
                Some(table) => bail!("apiKeys {id} names {other} as a project, but it is a row of {table}"),
                None => self.check_outside_id("apiKeys", id, other)?,
            }
        }
        Ok(())
    }

    fn check_outside_id(&self, table: &str, id: &str, other: &str) -> Result<()> {
        ensure!(
            !self.here(other)?,
            "{table} {id} points at {other}, which is in this database already and not in the file: \
             an import only adds a workspace of its own"
        );
        Ok(())
    }

    /// Nothing in a row points at a row this database already has, other than a person. A row may
    /// point at one that is not here at all (the hosted app had deleted it), except a row that lets
    /// someone in (a member, a project, a folder, a channel, a grant, a workspace), the row's parent,
    /// or a person a text mentions (`<@memberId>`): those must be among the file's own rows by its
    /// end (but for the project an issue once moved out of), so the import never makes a link into a workspace that only another device has. The
    /// hosted app deletes a row's children with it (lib/purge.ts), so an export has every parent.
    fn ensure_points_inside(&mut self, table: &str, id: &str, doc: &Map<String, Value>) -> Result<()> {
        for &(field, parent) in parents(table) {
            match doc.get(field) {
                None | Some(Value::Null) => {}
                Some(Value::String(other)) => self.needed.push((format!("{table} {id}"), other.clone(), Some(parent))),
                Some(_) => bail!("{table} {id}: its {field} is not an id"),
            }
        }
        let mut named = Vec::new();
        for v in doc.values() {
            ids_in(v, &mut named);
        }
        // The project an issue moved out of is history: the hosted app keeps the record under the issue
        // when that project is later deleted (TS: hub/convex/issueBulk.ts:517, lib/purge.ts:254), so it
        // may be in no export. One this database has from another workspace is still refused below.
        let history = doc.get("projectId").and_then(Value::as_str).filter(|_| table == "issueMoves");
        for (other, mentioned) in named {
            if self.ids.contains_key(other) {
                continue;
            }
            let of = table_number_of(other).and_then(Table::from_number);
            if !mentioned && of == Some(Table::Users) {
                continue;
            }
            self.check_outside_id(table, id, other)?;
            if mentioned || (of.is_some_and(lets_in) && history != Some(other)) {
                self.needed.push((format!("{table} {id}"), other.to_owned(), None));
            }
        }
        Ok(())
    }

    /// A row kept aside as it came, in `importedRows`.
    fn keep(&self, id: &str, table: &str, created: f64, doc: &Map<String, Value>) -> Result<()> {
        let workspace = &self.header.as_ref().expect("checked in take").workspace;
        self.w
            .conn()
            .prepare_cached(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
            )?
            .execute(params![id, table, created, Value::Object(doc.clone()).to_string(), workspace])?;
        Ok(())
    }

    /// One field of a row, stamped with the import's next clock reading.
    fn op(&mut self, table: Table, id: &str, field: &str, value: Value) -> Op {
        let header = self.header.as_ref().expect("checked in take");
        let n = self.seq;
        self.seq += 1;
        let hlc = Hlc { millis: header.millis + n / PER_MILLI, counter: (n % PER_MILLI) as u32, device: self.device };
        Op { hlc: hlc.encode(), table: table.number(), id: id.to_owned(), field: field.to_owned(), value: Some(value) }
    }

    fn file(&mut self, f: &Value) -> Result<()> {
        let id = text(f, "id")?.to_owned();
        ensure!(self.storage.contains_key(&id), "bytes of {id}, which no _storage row before them names");
        ensure!(self.files_seen.insert(id.clone()), "the bytes of {id} are in the file twice");
        self.pending = Some(Pending {
            size: f["size"].as_u64().with_context(|| format!("file {id} has no size"))?,
            // The hosted app records a file's SHA-256 when it stores it; files from before then have none.
            sha256: f.get("sha256").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned),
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
        ensure!(p.sha256.is_none_or(|s| s == digest), "the bytes of file {} are not the ones exported (SHA-256)", p.id);
        let (row_size, row_sha256) = &self.storage[&p.id];
        ensure!(row_size.is_none_or(|s| s == size), "file {} is not the size its row says", p.id);
        ensure!(row_sha256.as_ref().is_none_or(|s| *s == digest), "file {} is not the one its row names", p.id);
        let workspace = &self.header.as_ref().expect("checked in take").workspace;
        self.w
            .conn()
            .prepare_cached(
                "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values (?1, ?2, ?3, ?4, ?5, ?6)",
            )?
            .execute(params![p.id, workspace, p.content_type, size as i64, digest, p.data])?;
        self.files += 1;
        self.bytes += size;
        Ok(())
    }

    fn finish(mut self, origin: ImportOrigin) -> Result<Report> {
        self.end_file()?;
        let footer = self.footer.take().context("the file ends before its footer: it was cut short")?;
        let header = self.header.as_ref().context("the file is empty")?;
        let (workspace, archive_name) = (header.workspace.clone(), header.name.clone());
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
        ensure!(
            self.counts.get("workspaces").is_some_and(|c| c.in_file == 1),
            "the file holds no row of workspace {}",
            header.workspace
        );

        self.land_future()?;
        import_origin::record_archive(self.w, &workspace, &origin)?;
        let targets = import_origin::inventory(&workspace, &self.ids, &self.files_seen);
        let links = import_origin::Links {
            inventory: Inventory { workspace: &workspace, targets: &targets },
            dead: self.hosted_move.then(Default::default),
        };
        let w = self.w;
        {
            let mut scan = w.conn().prepare(
                "select tbl, tableNumber, id, created, doc, firstClock from sync_import_pending_refs_v2 order by seq",
            )?;
            let mut rows = scan.query([])?;
            while let Some(row) = rows.next()? {
                let table: String = row.get(0)?;
                let place = match row.get::<_, Option<u32>>(1)? {
                    Some(n) => Place::Store(Table::from_number(n).context("invalid staged import table")?),
                    None => Place::Kept,
                };
                let id: String = row.get(2)?;
                let created = row.get(3)?;
                let original: String = row.get(4)?;
                let mut doc = serde_json::from_str(&original)?;
                if place == Place::Store(Table::ApiKeys) {
                    self.trim_key_scope(&id, &mut doc)?;
                } else {
                    import_origin::rewrite(&table, &mut doc, &links).with_context(|| format!("{table} {id}"))?;
                }
                let kept = place == Place::Kept;
                let backup = (kept && serde_json::to_string(&doc)? != original).then_some(original);
                self.ensure_points_inside(&table, &id, &doc)?;
                self.seq = row.get(5)?;
                self.land(place, &table, &id, created, doc, false)?;
                import_origin::record_row(w, &workspace, &table, &id, kept, backup)?;
            }
        }
        w.conn().execute_batch("drop table sync_import_pending_refs_v2")?;
        for (place, table, id) in &self.placed {
            if !self.reused_people.contains(id) && !self.needs_inventory(table) {
                import_origin::record_row(w, &workspace, table, id, *place == Place::Kept, None)?;
            }
        }
        let outside: Vec<_> = self.needed.iter().filter(|(_, other, _)| !self.ids.contains_key(other)).collect();
        if let Some((row, other, _)) = outside.first() {
            bail!(
                "{row} points at {other}, which is not in the export of {}: an import only adds a workspace \
                 of its own ({} such links)",
                archive_name,
                outside.len()
            );
        }
        for (row, other, parent) in &self.needed {
            if let Some(parent) = parent {
                let of = &self.ids[other];
                ensure!(of == parent, "{row} has {other} as its parent, which is a row of {of}, not of {parent}");
            }
        }

        let header = self.header.take().expect("checked");

        self.check_forms()?;

        let me = self.me.clone().with_context(|| format!("no one in the export has the email {}", self.email))?;
        match self.members.get(&me) {
            None => bail!("{} is not a member of {}", self.email, header.name),
            Some(false) => bail!("{} was removed from {}", self.email, header.name),
            Some(true) => {}
        }
        let replaced = self.replace_earlier_account(&me)?;
        self.check_landed()?;
        self.check_threads()?;
        self.sign_in(&me)?;
        Ok(Report {
            archive_sha256: origin.archive_sha256,
            workspace: header.workspace,
            name: header.name,
            me,
            email: self.email,
            replaced,
            tables: self.counts,
            files: self.files,
            bytes: self.bytes,
            missing_files: footer["missingFiles"].as_array().map_or(0, |m| m.len() as u64),
            people_here: self.people_here,
            form_links: self.form_links,
            dead_links: links.dead.map_or(0, |n| n.get()),
            queue_jobs: self.queue_jobs,
            future_dated: self.future.iter().filter(|row| !row.person_here).count() as u64,
        })
    }

    /// Places each row dated after the export just after the export's time, in the order a table sorts
    /// rows (creation time, then id), across all tables, so no two such rows change places. Then lands
    /// each, or sets its time where it is staged. The times depend only on the file, so every device
    /// that imports it gives the same.
    fn land_future(&mut self) -> Result<()> {
        if self.future.is_empty() {
            return Ok(());
        }
        let exported = self.header.as_ref().expect("checked").exported;
        let mut order: Vec<usize> = (0..self.future.len()).collect();
        order.sort_by(|&a, &b| {
            let (a, b) = (&self.future[a], &self.future[b]);
            a.created.total_cmp(&b.created).then_with(|| a.id.cmp(&b.id))
        });
        let mut at = vec![0.0; self.future.len()];
        for (rank, &i) in order.iter().enumerate() {
            at[i] = exported + (rank + 1) as f64 * FUTURE_STEP;
        }
        let end = self.seq;
        for (i, created) in at.into_iter().enumerate() {
            let (place, first_clock, person_here) =
                (self.future[i].place, self.future[i].first_clock, self.future[i].person_here);
            let (table, id) = (self.future[i].table.clone(), self.future[i].id.clone());
            match self.future[i].doc.take() {
                Some(doc) => {
                    self.seq = first_clock;
                    self.land(place, &table, &id, created, doc, person_here)?;
                }
                None => {
                    self.w
                        .conn()
                        .prepare_cached("update sync_import_pending_refs_v2 set created = ?1 where id = ?2")?
                        .execute(params![created, id])?;
                }
            }
        }
        self.seq = end;
        Ok(())
    }

    /// Each form's actor is its own: an agent of the form's workspace, named for the form, and no other
    /// form's. Today's backend makes one for each new form and renames it on every save (TS:
    /// hub/convex/databaseForms.ts:125,131), and deleting a form marks its actor removed, which must never
    /// reach a person (TS: hub/tests/membership-gate.test.ts).
    fn check_forms(&self) -> Result<()> {
        let mut actors = HashMap::new();
        for (id, form) in &self.forms {
            let actor = form
                .get("actorId")
                .and_then(Value::as_str)
                .with_context(|| format!("databaseForms {id} has no actor"))?;
            let m = self
                .member_rows
                .get(actor)
                .with_context(|| format!("databaseForms {id}: its actor {actor} is not a member"))?;
            let text = |d: &Map<String, Value>, f: &str| d.get(f).and_then(Value::as_str).map(str::to_owned);
            ensure!(
                text(m, "workspaceId").is_some() && text(m, "workspaceId") == text(form, "workspaceId"),
                "databaseForms {id}: its actor {actor} is not a member of its workspace"
            );
            ensure!(
                text(m, "kind").as_deref() == Some("agent"),
                "databaseForms {id}: its actor {actor} is not an agent"
            );
            // databaseForms.save creates just workspaceId, kind, name and role. In particular
            // a userId or agent record would give this actor another owner.
            ensure!(m.len() == 4 && m["role"] == "member", "databaseForms {id}: {actor} is not a dedicated form actor");
            let name = text(form, "name").unwrap_or_default();
            ensure!(
                text(m, "name") == Some(format!("Form: {name}")),
                "databaseForms {id}: its actor {actor} is not named Form: {name}"
            );
            if let Some(other) = actors.insert(actor, id) {
                bail!("databaseForms {id}: its actor {actor} is the actor of databaseForms {other} too");
            }
        }
        Ok(())
    }

    /// The binding to an account the app made before may give way when no local rows name it.
    /// The account stays: another device may rely on it while this one is offline.
    fn replace_earlier_account(&self, me: &str) -> Result<Option<String>> {
        let conn = self.w.conn();
        let earlier = match sign_in::bound_user(self.w, &self.token)? {
            Binding::Bound { user_id, via } if user_id != me => {
                ensure!(
                    via == Via::Ensure,
                    "this device already signs in as another person from an earlier import. Import into a new \
                     database (krnl-desktop --db NEW.db --import FILE --as EMAIL)."
                );
                Some(user_id)
            }
            Binding::Bound { .. } | Binding::Unbound => None,
        };
        let Some(earlier) = earlier else { return Ok(None) };
        let mut naming = Vec::new();
        // A binding's own reference does not count. Scheduled jobs still count as before.
        let tables = Table::ALL
            .iter()
            .filter(|t| !t.is_local() || **t == Table::ScheduledFunctions)
            .map(|t| (t.name(), "id != ?1 and "))
            .chain([("importedRows", "")]);
        for (table, not_itself) in tables {
            let n: i64 = conn
                .prepare_cached(&format!("select count(*) from {table} where {not_itself}instr(doc, ?1) > 0"))?
                .query_row([&earlier], |r| r.get(0))?;
            if n > 0 {
                naming.push(format!("{n} {table}"));
            }
        }
        ensure!(
            naming.is_empty(),
            "this app already has an account of its own, and {} name it. Import into a new database \
             (krnl-desktop --db NEW.db --import FILE --as EMAIL), so the earlier work is not left behind.",
            naming.join(", ")
        );
        Ok(Some(earlier))
    }

    /// This device's person becomes `me` through its local binding. An existing binding to them
    /// stays as it is, even when their row carries no tokenIdentifier.
    fn sign_in(&self, me: &str) -> Result<()> {
        if matches!(sign_in::bound_user(self.w, &self.token)?, Binding::Bound { user_id, .. } if user_id == me) {
            return Ok(());
        }
        // An email in a file proves nothing about a person already here, whatever their synced
        // tokenIdentifier says. Only the device's binding can make them its person.
        ensure!(
            !self.me_here,
            "{} is in this database already, and this device does not sign in as them: an import \
             never makes an account that came from elsewhere this device's",
            self.email
        );
        let signs_in: Option<String> = self
            .w
            .conn()
            .prepare_cached("select doc ->> '$.tokenIdentifier' from users where id = ?1")?
            .query_row([me], |r| r.get(0))?;
        match signs_in {
            Some(_) => bail!(
                "{} signs in on another device already (their account came here by sync), and one person \
                 on two devices is not supported yet (KOB-18)",
                self.email
            ),
            None => sign_in::bind(self.w, &self.token, me, Via::Import),
        }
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

    /// Each reply of the file answers a thread on its own board, and a thread is a first comment, never a
    /// reply. The hosted app writes them so (boardComments.ts replyInThread); removing a thread removes
    /// every reply naming it, so a reply that named another board's thread would go with that thread.
    fn check_threads(&self) -> Result<()> {
        let conn = self.w.conn();
        let mut stmt = conn.prepare_cached(
            "select r.id, t.id from boardComments r join boardComments t on t.id = r.doc ->> '$.threadId' \
             where r.id = ?1 and (t.doc ->> '$.boardId' is not r.doc ->> '$.boardId' \
             or t.doc ->> '$.threadId' is not null)",
        )?;
        for (place, _, id) in &self.placed {
            if *place != Place::Store(Table::BoardComments) {
                continue;
            }
            let wrong: Option<(String, String)> = stmt.query_row([id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
            if let Some((reply, thread)) = wrong {
                bail!(
                    "boardComments {reply} replies in {thread}, which is not a thread on its canvas: \
                     a reply answers the first comment of a thread on its own canvas"
                );
            }
        }
        Ok(())
    }
}

/// A core table an export may name. Device-local bindings never come from a file, and nor does any
/// other core table a workspace export never carries (a person's own rows, the core's own tables):
/// a row of one would come from no export, and here it could change what another workspace shows.
fn table_of(table: &str) -> Result<Option<Table>> {
    let found = Table::ALL.into_iter().find(|t| t.name() == table);
    ensure!(
        found.is_none_or(|t| !t.is_local() || t == Table::ScheduledFunctions),
        "{table} is a device-local table, which an export never carries"
    );
    ensure!(found.is_none_or(carried), "{table} is a table a workspace export never carries");
    Ok(found)
}

/// The core's tables a workspace export carries: those of the hosted app's cascade map whose rows go
/// in a workspace's export (TS: hub/convex/lib/purge.ts:108 `cascade`, `in: ['workspace']`), and the
/// members' people and stored files (TS: krnl/tools/export/export.mts:230 the header's `tables`). A
/// scheduled job is never carried either, but one is kept aside rather than refused (`place`). A core
/// table the export starts to carry goes here too: `carried_follows_the_cascade_maps_export_rules` fails
/// until it does. MCP client registrations name no workspace or person and are left out, so they
/// never enter a native table through an export (purge.ts:505-509).
fn carried(t: Table) -> bool {
    matches!(
        t,
        Table::ApiKeys
            | Table::BoardComments
            | Table::BoardMedia
            | Table::BoardOps
            | Table::Boards
            | Table::ChangelogEntries
            | Table::Channels
            | Table::DatabaseChanges
            | Table::DatabaseComments
            | Table::DatabaseForms
            | Table::DatabaseRelationEdges
            | Table::DatabaseRows
            | Table::DatabaseTemplates
            | Table::DatabaseViews
            | Table::Databases
            | Table::DocLinks
            | Table::DocMedia
            | Table::DocRevisions
            | Table::Docs
            | Table::Folders
            | Table::GithubInstallations
            | Table::GithubLinks
            | Table::GithubRepos
            | Table::Grants
            | Table::IssueActivity
            | Table::IssueDescriptions
            | Table::IssueMedia
            | Table::IssueMoves
            | Table::Issues
            | Table::Members
            | Table::Messages
            | Table::Pins
            | Table::Projects
            | Table::ReleaseFeeds
            | Table::RetiredKeys
            | Table::Reviews
            | Table::RoomCodes
            | Table::Runs
            | Table::ScheduledFunctions
            | Table::Sites
            | Table::Storage
            | Table::Users
            | Table::WhatsTrueLinks
            | Table::WorkingRules
            | Table::Workspaces
    )
}

/// Where a row of `table` goes: into the core's own table, or kept aside as it came.
fn place(table: &str, doc: &Map<String, Value>) -> Result<Place> {
    let Some(t) = table_of(table)? else { return Ok(Place::Kept) };
    Ok(match t {
        // Its secret stayed with the hosted app: a key here could never be used.
        Table::ApiKeys => Place::Kept,
        // Not ended: an agent here could claim it and do its work a second time.
        Table::Runs if !ended(doc) => Place::Kept,
        // A scheduled job runs when its time comes: here it would run a second time. The export
        // never carries one, so a file that does is kept aside rather than trusted.
        Table::ScheduledFunctions => Place::Kept,
        // Its bytes go into `importedFiles`, which file storage does not read yet: the row stays
        // beside them until both move into storage's own tables (KOB-181).
        Table::Storage => Place::Kept,
        // A page's, a board's or an issue's claim on one of those files waits beside it, so no claim
        // names a file storage does not have, and both move in together (KOB-181).
        Table::DocMedia | Table::BoardMedia | Table::IssueMedia => Place::Kept,
        t => Place::Store(t),
    })
}

/// A run that has ended: done, failed or cancelled, and saying when.
fn ended(run: &Map<String, Value>) -> bool {
    matches!(run.get("status").and_then(Value::as_str), Some("done" | "failed" | "cancelled"))
        && run.get("endedAt").is_some_and(|t| !t.is_null())
}

/// An issue's work queue job that still controls it (krnl-api's issues.rs `open_queue_job`).
fn open_queue_job(issue: &Map<String, Value>) -> bool {
    let state = issue.get("workQueue").and_then(|q| q.get("state")).and_then(Value::as_str);
    matches!(state, Some("queued" | "working" | "in_review"))
}

/// Fields the export never carries (the `never` lists of hub/convex/lib/purge.ts, and of a person only
/// their name, email and picture), for the core's tables whatever the header says.
fn never_carried(table: &str, field: &str) -> bool {
    match table {
        "users" => !matches!(field, "name" | "email" | "avatarUrl"),
        "apiKeys" => matches!(field, "tokenHash" | "hint"),
        "projects" => matches!(field, "whatChanged" | "whatChangedLease" | "whatChangedOpen" | "whatsTrueLease"),
        "runs" => matches!(field, "tokenHash" | "releaseHash" | "claimNonceHash" | "heldOn" | "audience" | "resume"),
        "roomCodes" => matches!(field, "code" | "display"),
        "whatsTrueLinks" => matches!(field, "credential" | "tokenId"),
        "databaseForms" => matches!(field, "token" | "tokenHash"),
        _ => false,
    }
}

/// The only exceptions to the desktop policy, selected by the operator.
fn omitted(table: &str, field: &str, hosted_move: bool) -> bool {
    let extra = matches!((table, field), ("apiKeys", "tokenHash" | "hint") | ("databaseForms", "tokenHash"));
    never_carried(table, field) && !(hosted_move && extra)
}

/// Tables whose rows let someone in, or say where something is.
fn lets_in(t: Table) -> bool {
    matches!(t, Table::Members | Table::Projects | Table::Folders | Table::Channels | Table::Grants | Table::Workspaces)
}

/// The ids in a field's value, at any depth: a value that is an id, and each id a text mentions
/// (`<@memberId>`, as krnl-api's `mention_ids` reads them), marked as mentioned.
fn ids_in<'v>(v: &'v Value, out: &mut Vec<(&'v str, bool)>) {
    match v {
        Value::String(s) => {
            if table_number_of(s).is_some() {
                out.push((s, false));
            }
            let mut rest = s.as_str();
            while let Some(at) = rest.find("<@") {
                let after = &rest[at + 2..];
                let n = after.bytes().take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit()).count();
                if after.as_bytes().get(n) == Some(&b'>') && table_number_of(&after[..n]).is_some() {
                    out.push((&after[..n], true));
                }
                rest = after;
            }
        }
        Value::Array(a) => a.iter().for_each(|v| ids_in(v, out)),
        Value::Object(o) => o.values().for_each(|v| ids_in(v, out)),
        _ => {}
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

/// A time as JavaScript's `toISOString` writes it (Howard Hinnant's civil_from_days).
fn iso_of(millis: u64) -> String {
    let (days, ms) = ((millis / 86_400_000) as i64, millis % 86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (h, min, sec) = (ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{sec:02}.{:03}Z", ms % 1000)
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
            writeln!(f, "this device's sign-in moved from its earlier account ({earlier}); the account was kept")?;
        }
        writeln!(f, "{:<28} {:>11} {:>12} {:>10}", "table", "in the file", "in the store", "kept aside")?;
        for (table, c) in &self.tables {
            writeln!(f, "{table:<28} {:>11} {:>12} {:>10}", c.in_file, c.in_store, c.kept)?;
        }
        writeln!(f, "files: {} ({} bytes), each matching its size and SHA-256, kept aside", self.files, self.bytes)?;
        if self.missing_files > 0 {
            writeln!(f, "files rows name that the hosted app no longer had: {}", self.missing_files)?;
        }
        if self.people_here > 0 {
            writeln!(f, "people this database had already, left as they were: {}", self.people_here)?;
        }
        if self.queue_jobs > 0 {
            writeln!(
                f,
                "issues moved in without their open work queue job, kept aside so it never runs twice: {}",
                self.queue_jobs
            )?;
        }
        if self.future_dated > 0 {
            writeln!(
                f,
                "rows dated after the export was made, moved in just after its time, in their order: {}",
                self.future_dated
            )?;
        }
        if self.dead_links > 0 {
            writeln!(f, "links to pages the workspace no longer has, left as they were: {}", self.dead_links)?;
        }
        writeln!(f, "every row accounted for: {} rows", self.rows())
    }
}

#[cfg(test)]
mod tests;
