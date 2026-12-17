//! The shape of every row an export carries, checked as the hosted engine checks a row it stores: the
//! SDK's decoding (convex/values jsonToConvex), then the engine's validator (hub/server/engine/validate.ts)
//! against the table's `documentType` in hub/server/engine/registry.ts. Those validators come from
//! row_schema.json, which krnl/tools/export/import-schema.mts makes from the hub. A row is checked as it
//! came and never changed.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::OnceLock;

use anyhow::{anyhow, bail, ensure, Context, Result};
use krnl_core::table_number_of;
use krnl_store::Write;
use serde_json::{Map, Value};

pub(super) fn snapshot() -> &'static Value {
    static SNAPSHOT: OnceLock<Value> = OnceLock::new();
    SNAPSHOT.get_or_init(|| serde_json::from_str(include_str!("row_schema.json")).expect("checked schema snapshot"))
}

/// Each table the snapshot names: its number, and the validator of its rows less the fields an export
/// never carries. The two system tables (`_storage`, `_scheduled_functions`) have only their number.
fn tables(hosted_move: bool) -> &'static HashMap<String, (u64, Option<Value>)> {
    type Tables = OnceLock<HashMap<String, (u64, Option<Value>)>>;
    static DESKTOP: Tables = OnceLock::new();
    static HOSTED: Tables = OnceLock::new();
    let cache = if hosted_move { &HOSTED } else { &DESKTOP };
    cache.get_or_init(|| {
        let tables = snapshot()["tables"].as_object().expect("checked schema snapshot");
        let projected = tables.iter().map(|(table, info)| {
            let number = info["number"].as_u64().expect("checked schema snapshot");
            let mut descriptor = info["documentType"].clone();
            // Fixed omissions are importer policy, never exemptions supplied by header.removed.
            if let Some(fields) = descriptor.get_mut("value").and_then(Value::as_object_mut) {
                fields.retain(|field, _| !super::omitted(table, field, hosted_move));
            }
            (table.clone(), (number, (!descriptor.is_null()).then_some(descriptor)))
        });
        projected.collect()
    })
}

/// Whether the export header names this build's validators or a compatible earlier snapshot.
pub(super) fn same_schema(digest: &Value) -> bool {
    // The only descriptor change from this snapshot is optional githubLinks.importSource.
    const BEFORE_IMPORT_SOURCE: &str = "85e6fb68ad01d43faa937de3214b7fc6d2058f861d83378233f553beb51d022a";
    // The only descriptor change from this snapshot is optional agentRuns.outstandingHold.
    const BEFORE_OUTSTANDING_HOLD: &str = "12a009ff0345bb90cf236e802fedc15c07e6a35ad31ac07c9e8d5b774e36a601";
    digest == &snapshot()["digest"]
        || [BEFORE_IMPORT_SOURCE, BEFORE_OUTSTANDING_HOLD].iter().any(|earlier| digest.as_str() == Some(earlier))
}

const UNDECLARED: &str = "expected no undeclared field";

/// A row of a table the snapshot names must have an id of that table and match its validator. Other
/// tables keep the importer's policy of keeping a row aside as it came. `digested` says the export's
/// header carried a compatible digest. Without one (an older exporter), a field refused as undeclared
/// may be one a newer hosted app added, and the refusal says so.
pub(super) fn validate(
    table: &str,
    id: &str,
    doc: &Map<String, Value>,
    digested: bool,
    hosted_move: bool,
) -> Result<()> {
    let Some((number, descriptor)) = tables(hosted_move).get(table) else { return Ok(()) };
    ensure!(
        table_number_of(id).map(u64::from) == Some(*number),
        "{table} {id}: envelope.id: expected an ID for {table}"
    );
    let Some(descriptor) = descriptor else { return Ok(()) };
    let root = Path::Root("doc");
    let Err(e) = encoded_object(doc, &root).and_then(|()| object(descriptor, doc, &root)) else { return Ok(()) };
    let newer = !digested && e.root_cause().to_string().ends_with(UNDECLARED);
    let e = e.context(format!("{table} {id}"));
    if !newer {
        return Err(e);
    }
    Err(anyhow!("{e:#}. The export may be newer than this app: update the app, export again, and import again."))
}

/// Where a value is in a row, written out only when the value is refused.
pub(super) enum Path<'a> {
    Root(&'a str),
    Field(&'a Path<'a>, &'a str),
    Item(&'a Path<'a>, usize),
}

impl fmt::Display for Path<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Path::Root(name) => f.write_str(name),
            Path::Field(parent, field) => write!(f, "{parent}.{field}"),
            Path::Item(parent, i) => write!(f, "{parent}[{i}]"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Null,
    Boolean,
    Number,
    Bigint,
    String,
    Bytes,
    Array,
    Object,
    CommitTs,
}

/// TS: convex/src/values/base64.ts:25-40 getLens, :56-98 toByteArray. The SDK decoder accepts URL-safe
/// symbols and reads unrecognised symbols as zero. Retain that behaviour, including ignored suffixes
/// after padding; the decoded view is used only to inspect types, never to rewrite the raw payload.
fn sdk_base64(text: &str) -> Result<Vec<u8>> {
    let chars: Vec<u16> = text.encode_utf16().collect();
    ensure!(chars.len().is_multiple_of(4), "invalid encoded base64 length");
    let valid = chars.iter().position(|&c| c == u16::from(b'=')).unwrap_or(chars.len());
    let padding = if valid == chars.len() { 0 } else { 4 - valid % 4 };
    let len = ((valid + padding) * 3 / 4).checked_sub(padding).context("invalid encoded base64 padding")?;
    let mut out = vec![0; len];
    let digit = |at: usize| -> u32 {
        match chars.get(at).copied().unwrap_or(0) {
            65..=90 => u32::from(chars[at] - 65),
            97..=122 => u32::from(chars[at] - 97 + 26),
            48..=57 => u32::from(chars[at] - 48 + 52),
            43 | 45 => 62,
            47 | 95 => 63,
            _ => 0,
        }
    };
    let end = if padding > 0 { valid.saturating_sub(4) } else { valid };
    let (mut i, mut at) = (0, 0);
    let mut put = |byte: u32| {
        if let Some(slot) = out.get_mut(at) {
            *slot = byte as u8;
        }
        at += 1;
    };
    while i < end {
        let n = digit(i) << 18 | digit(i + 1) << 12 | digit(i + 2) << 6 | digit(i + 3);
        put(n >> 16);
        put(n >> 8);
        put(n);
        i += 4;
    }
    if padding == 2 {
        put(digit(i) << 2 | digit(i + 1) >> 4);
    } else if padding == 1 {
        let n = digit(i) << 10 | digit(i + 1) << 4 | digit(i + 2) >> 2;
        put(n >> 8);
        put(n);
    }
    Ok(out)
}

/// The tag of an encoded value: an object of one field named `$bytes`, `$integer`, `$float` or
/// `$commitTs` is that value, not an object. `$set`, `$map` and other `$` names are refused as field
/// names instead, which refuses them as the SDK does.
fn tag(object: &Map<String, Value>) -> Option<(&str, &Value)> {
    let (tag, payload) = object.iter().next().filter(|_| object.len() == 1)?;
    matches!(tag.as_str(), "$bytes" | "$integer" | "$float" | "$commitTs").then_some((tag.as_str(), payload))
}

// TS: convex/src/values/value.ts:253-299 (jsonToConvex's tags).
fn decodes(tag: &str, payload: &Value) -> Result<()> {
    if tag == "$commitTs" {
        ensure!(payload.is_null(), "encoded commit timestamp must contain null");
        return Ok(());
    }
    let bytes = sdk_base64(payload.as_str().context("encoded tag must contain a string")?)?;
    if tag == "$bytes" {
        return Ok(());
    }
    let bytes: [u8; 8] = bytes.try_into().map_err(|_| anyhow!("encoded tag must contain 8 bytes"))?;
    let f = f64::from_le_bytes(bytes);
    ensure!(
        tag == "$integer" || !f.is_finite() || (f == 0.0 && f.is_sign_negative()),
        "ordinary float must be a JSON number"
    );
    Ok(())
}

/// What a value `encoded` accepted decodes to.
fn kind(value: &Value) -> Kind {
    match value {
        Value::Null => Kind::Null,
        Value::Bool(_) => Kind::Boolean,
        Value::Number(_) => Kind::Number,
        Value::String(_) => Kind::String,
        Value::Array(_) => Kind::Array,
        Value::Object(object) => match tag(object).map(|(tag, _)| tag) {
            Some("$bytes") => Kind::Bytes,
            Some("$integer") => Kind::Bigint,
            Some("$float") => Kind::Number,
            Some(_) => Kind::CommitTs, // `$commitTs`, the one other tag
            None => Kind::Object,
        },
    }
}

/// Decode a value as jsonToConvex does before the engine's validator runs, even under `any`. String
/// values, including NUL, are unrestricted; only the SDK's field name rules apply.
/// TS: convex/src/values/value.ts:233-307 jsonToConvex.
pub(super) fn encoded(value: &Value, path: &Path) -> Result<()> {
    match value {
        Value::Object(object) => match tag(object) {
            Some((tag, payload)) => {
                decodes(tag, payload).with_context(|| format!("{path}: expected a valid encoded Convex value"))
            }
            None => encoded_object(object, path),
        },
        Value::Array(values) => {
            for (i, value) in values.iter().enumerate() {
                encoded(value, &Path::Item(path, i))?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

// TS: convex/src/values/value.ts:201-219 validateObjectField (MAX_IDENTIFIER_LEN 1024, no `$`, ASCII 32-126).
fn encoded_object(object: &Map<String, Value>, path: &Path) -> Result<()> {
    for (key, value) in object {
        ensure!(
            key.len() <= 1024 && !key.starts_with('$') && key.bytes().all(|b| (32..127).contains(&b)),
            "{path}: invalid encoded object field name"
        );
        encoded(value, &Path::Field(path, key))?;
    }
    Ok(())
}

// TS: hub/server/engine/validate.ts:25-111 validate. Values remain in encoded JSON throughout this walk.
pub(super) fn check(d: &Value, value: &Value, path: &Path) -> Result<()> {
    let k = kind(value);
    let typ = d["type"].as_str().context("descriptor has no type")?;
    let scalar = match typ {
        "null" => Some(Kind::Null),
        "boolean" => Some(Kind::Boolean),
        "number" => Some(Kind::Number),
        "bigint" => Some(Kind::Bigint),
        "string" => Some(Kind::String),
        "bytes" => Some(Kind::Bytes),
        _ => None,
    };
    if let Some(expected) = scalar {
        ensure!(k == expected, "{path}: expected {typ}");
        return Ok(());
    }
    match typ {
        "any" => {}
        "literal" => ensure!(value == &d["value"], "{path}: expected literal {}", d["value"]),
        "id" => {
            let table = d["tableName"].as_str().context("ID descriptor has no table")?;
            let number = value.as_str().and_then(table_number_of).map(u64::from);
            // Component validators use bare names; all registry names/numbers include components.
            let valid = snapshot()["numbers"].as_object().context("registry")?.iter().any(|(key, n)| {
                (key == table || key.rsplit('/').next() == Some(table)) && number.is_some() && number == n.as_u64()
            });
            ensure!(valid, "{path}: expected an ID for {table}");
        }
        "array" => {
            let Value::Array(values) = value else { bail!("{path}: expected array") };
            for (i, value) in values.iter().enumerate() {
                check(&d["value"], value, &Path::Item(path, i))?;
            }
        }
        "union" => {
            let branches = d["value"].as_array().context("union descriptor")?;
            ensure!(branches.iter().any(|branch| check(branch, value, path).is_ok()), "{path}: expected union");
        }
        "object" => match value {
            Value::Object(fields) if k == Kind::Object => object(d, fields, path)?,
            _ => bail!("{path}: expected object"),
        },
        "record" => {
            let Value::Object(entries) = value else { bail!("{path}: expected object") };
            ensure!(k == Kind::Object, "{path}: expected object");
            for (key, value) in entries {
                let here = Path::Field(path, key);
                check(&d["keys"], &Value::String(key.clone()), &here)?;
                check(&d["values"]["fieldType"], value, &here)?;
            }
        }
        _ => bail!("{path}: unsupported descriptor {typ}"),
    }
    Ok(())
}

/// An object validator's fields: each required one present, each present one declared.
fn object(d: &Value, object: &Map<String, Value>, path: &Path) -> Result<()> {
    let fields = d["value"].as_object().context("object descriptor")?;
    for (field, definition) in fields {
        let here = Path::Field(path, field);
        match object.get(field) {
            Some(value) => check(&definition["fieldType"], value, &here)?,
            None => ensure!(definition["optional"] == true, "{here}: expected required field"),
        }
    }
    if let Some(field) = object.keys().find(|field| !fields.contains_key(*field)) {
        bail!("{path}.{field}: {UNDECLARED}");
    }
    Ok(())
}

/// The keys the hosted app reads with `.unique()`, which throws on a second row, as krnl-api's
/// `access::unique` does: two rows of one key in a file would break those reads. Keys it reads with
/// `.first()` or `.take()` (a board op's hid, an issue's number, a relation edge) may repeat, as they
/// may in the hosted app.
fn fields(table: &str) -> Option<&'static [&'static str]> {
    Some(match table {
        // TS: lib/access.ts:87 memberOf, rooms.ts:184 (a removed member's row too). An agent has no userId.
        "members" => &["userId", "workspaceId"],
        "grants" => &["memberId", "projectId"], // TS: lib/access.ts:360,366 grantedPerms
        "workingRules" => &["workspaceId", "projectId"], // TS: workingRules.ts:39 rulesOf
        // TS: knowledge.ts:1159. A page made in the app has no sourceId and is never looked up by one.
        "docs" => &["workspaceId", "sourceId"],
        "docRevisions" => &["docId", "revision"], // TS: docs.ts:348, knowledge.ts:965
        "docMedia" => &["storageId"],             // TS: databases.ts:289
        "boardMedia" => &["boardId", "name"],     // TS: boards.ts:329, agentApi.ts:765,2738, importer.ts:216
        "githubInstallations" => &["installationId"], // TS: github.ts:204, :344, :954, :1249
        "releaseFeeds" => &["githubRepoId", "productId"], // TS: releaseFeeds.ts:81, :122, :504
        _ => return None,
    })
}

type Tuple = Vec<Option<String>>;
type Key = (String, Tuple);

// TS: hub/server/engine/sql.ts:174-185 compare: an index field equals a value as encoded JSONB.
// Canonicalise numeric decimal spellings without passing integer keys through f64 (which aliases
// unequal large integers). An absent field (SQL null) is not JSON null.
fn component(value: &Value) -> String {
    let Value::Number(number) = value else { return format!("json:{value}") };
    let text = number.to_string();
    let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((&text, "0"));
    let exponent: i32 = exponent.parse().expect("JSON number exponent");
    let negative = mantissa.starts_with('-');
    let mantissa = mantissa.trim_start_matches('-');
    let fraction = mantissa.split_once('.').map_or(0, |(_, f)| f.len() as i32);
    let digits = mantissa.replace('.', "");
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return "number:0".to_owned();
    }
    let significant = digits.trim_end_matches('0');
    let power = exponent - fraction + (digits.len() - significant.len()) as i32;
    format!("number:{}{significant}e{power}", if negative { "-" } else { "" })
}

fn tuple(table: &str, doc: &Map<String, Value>) -> Option<Tuple> {
    if (table == "members" && !doc.contains_key("userId")) || (table == "docs" && !doc.contains_key("sourceId")) {
        return None;
    }
    Some(fields(table)?.iter().map(|field| doc.get(*field).map(component)).collect())
}

#[derive(Default)]
pub(super) struct Identities {
    seen: BTreeMap<Key, String>,
    earlier_installations: bool,
}

impl Identities {
    pub(super) fn check(&mut self, w: &Write<'_>, table: &str, id: &str, doc: &Map<String, Value>) -> Result<()> {
        let Some(key) = tuple(table, doc) else { return Ok(()) };
        if table == "githubInstallations" && !self.earlier_installations {
            // An installation is connected to one workspace, whichever it is (github.ts:201-206), so the
            // ones already here count too: in their table, or kept aside by an import from before the core
            // had it, until github:moveIn moves them there. Only their installationId is read. Every other
            // identity is of this workspace's rows alone, and a docMedia row's file must be new here
            // (`ensure_points_inside`).
            self.earlier_installations = true;
            let mut query = w.conn().prepare(
                "select id, doc from githubInstallations
                 union all select id, doc from importedRows where tbl = 'githubInstallations'",
            )?;
            let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (old_id, raw) = row?;
                if let Some(key) =
                    serde_json::from_str::<Map<String, Value>>(&raw).ok().and_then(|old| tuple(table, &old))
                {
                    self.seen.entry((table.to_owned(), key)).or_insert(old_id);
                }
            }
        }
        let entry = (table.to_owned(), key);
        if let Some(previous) = self.seen.get(&entry) {
            ensure!(
                previous == id,
                "{table} {id}: repeats identity ({}) of row {previous}",
                fields(table).context("identity fields")?.join(", ")
            );
        } else {
            self.seen.insert(entry, id.to_owned());
        }
        Ok(())
    }
}
