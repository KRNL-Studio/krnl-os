//! Projected moving-in validators from hub/server/engine/registry.ts and validate.ts.
//! The development extractor records official descriptors; payloads stay encoded and unchanged.

use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use anyhow::{bail, ensure, Context, Result};
use krnl_core::{table_number_of, Table};
use krnl_store::Write;
use serde_json::{Map, Value};

fn snapshot() -> &'static Value {
    static SNAPSHOT: OnceLock<Value> = OnceLock::new();
    SNAPSHOT.get_or_init(|| serde_json::from_str(include_str!("row_schema.json")).expect("checked schema snapshot"))
}

/// Only the selected carried app/editor tables have descriptors. The two system tables have only
/// registry numbers. Other names retain the importer's opaque-kept compatibility policy.
pub(super) fn validate(table: &str, id: &str, doc: &Map<String, Value>) -> Result<()> {
    let Some(info) = snapshot()["tables"].get(table) else { return Ok(()) };
    ensure!(
        table_number_of(id).map(u64::from) == info["number"].as_u64(),
        "{table} {id}: envelope.id: expected an ID for {table}"
    );
    if info["documentType"].is_null() {
        return Ok(());
    }
    // Fixed omissions are importer policy, never exemptions supplied by header.removed.
    let mut descriptor = info["documentType"].clone();
    if let Some(fields) = descriptor["value"].as_object_mut() {
        fields.retain(|field, _| !super::never_carried(table, field));
    }
    check_value(&descriptor, &Value::Object(doc.clone()), "doc").with_context(|| format!("{table} {id}"))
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

/// TS: convex/src/values/base64.ts:56-106. The SDK decoder accepts URL-safe symbols and treats
/// unrecognised symbols as zero. Retain that behaviour, including ignored suffixes after padding;
/// the decoded view is used only to inspect types, never to rewrite the raw payload.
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

// TS: convex/src/values/value.ts:233-306 (jsonToConvex).
fn kind(value: &Value) -> Result<Kind> {
    Ok(match value {
        Value::Null => Kind::Null,
        Value::Bool(_) => Kind::Boolean,
        Value::Number(_) => Kind::Number,
        Value::String(_) => Kind::String,
        Value::Array(_) => Kind::Array,
        Value::Object(object) => {
            if object.len() == 1 {
                let (tag, value) = object.iter().next().context("encoded value")?;
                match tag.as_str() {
                    "$bytes" | "$integer" | "$float" => {
                        let bytes = sdk_base64(value.as_str().context("encoded tag must contain a string")?)?;
                        if tag == "$bytes" {
                            return Ok(Kind::Bytes);
                        }
                        let bytes: [u8; 8] =
                            bytes.try_into().map_err(|_| anyhow::anyhow!("encoded tag must contain 8 bytes"))?;
                        if tag == "$integer" {
                            return Ok(Kind::Bigint);
                        }
                        let f = f64::from_le_bytes(bytes);
                        ensure!(
                            !f.is_finite() || (f == 0.0 && f.is_sign_negative()),
                            "ordinary float must be a JSON number"
                        );
                        return Ok(Kind::Number);
                    }
                    "$commitTs" => {
                        ensure!(value.is_null(), "encoded commit timestamp must contain null");
                        return Ok(Kind::CommitTs);
                    }
                    _ => {}
                }
            }
            Kind::Object
        }
    })
}

/// Inspect encoded values even under `any`, as jsonToConvex does before the engine validator.
/// String values, including NUL, are unrestricted; only SDK object field-name rules apply.
pub(super) fn encoded(value: &Value, path: &str) -> Result<()> {
    let k = kind(value).with_context(|| format!("{path}: expected a valid encoded Convex value"))?;
    if k == Kind::Object {
        for (key, value) in value.as_object().context("object")? {
            ensure!(
                key.len() <= 1024 && !key.starts_with('$') && key.bytes().all(|b| (32..127).contains(&b)),
                "{path}: invalid encoded object field name"
            );
            encoded(value, &format!("{path}.{key}"))?;
        }
    } else if let Value::Array(values) = value {
        for (i, value) in values.iter().enumerate() {
            encoded(value, &format!("{path}[{i}]"))?;
        }
    }
    Ok(())
}

pub(super) fn check_value(descriptor: &Value, value: &Value, path: &str) -> Result<()> {
    encoded(value, path)?;
    check(descriptor, value, path)
}

// TS: hub/server/engine/validate.ts:37-107. Values remain in encoded JSON throughout this walk.
fn check(d: &Value, value: &Value, path: &str) -> Result<()> {
    let k = kind(value)?;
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
            ensure!(k == Kind::Array, "{path}: expected array");
            for (i, value) in value.as_array().context("array")?.iter().enumerate() {
                check(&d["value"], value, &format!("{path}[{i}]"))?;
            }
        }
        "union" => {
            let branches = d["value"].as_array().context("union descriptor")?;
            ensure!(branches.iter().any(|branch| check(branch, value, path).is_ok()), "{path}: expected union");
        }
        "object" => {
            ensure!(k == Kind::Object, "{path}: expected object");
            let object = value.as_object().context("object")?;
            let fields = d["value"].as_object().context("object descriptor")?;
            for (field, definition) in fields {
                let here = format!("{path}.{field}");
                if let Some(value) = object.get(field) {
                    check(&definition["fieldType"], value, &here)?;
                } else {
                    ensure!(definition["optional"] == true, "{here}: expected required field");
                }
            }
            for field in object.keys() {
                ensure!(fields.contains_key(field), "{path}.{field}: expected no undeclared field");
            }
        }
        "record" => {
            ensure!(k == Kind::Object, "{path}: expected object");
            for (key, value) in value.as_object().context("record")? {
                let here = format!("{path}.{key}");
                check(&d["keys"], &Value::String(key.clone()), &here)?;
                check(&d["values"]["fieldType"], value, &here)?;
            }
        }
        _ => bail!("{path}: unsupported descriptor {typ}"),
    }
    Ok(())
}

/// Explicit unique selections and writer/idempotence invariants, not ordinary schema indexes.
fn fields(table: &str) -> Option<&'static [&'static str]> {
    Some(match table {
        "members" => &["userId", "workspaceId"], // lib/access.ts:79-88, including removed rows
        "grants" => &["memberId", "projectId"],  // lib/access.ts:348-359
        "workingRules" => &["workspaceId", "projectId"], // workingRules.ts:34-39
        "docs" => &["workspaceId", "sourceId"],  // knowledge.ts:1156-1159
        "docRevisions" => &["docId", "revision"], // docs.ts:345-348
        "docMedia" => &["storageId"],            // databases.ts:283-290
        "boardMedia" => &["boardId", "name"],    // boards.ts:329-331
        "githubInstallations" => &["installationId"], // github.ts:201-215
        "releaseFeeds" => &["githubRepoId", "productId"], // releaseFeeds.ts:119-126
        "boardOps" => &["boardId", "hid"],       // boards.ts:248-253, compare carried hid exactly
        "githubRepos" => &["projectId", "repoId"], // github.ts:347-369
        "whatsTrueLinks" => &["projectId"],      // schema.ts:994-995, whatsTrue.ts:170-174
        "databaseRelationEdges" => &["sourceId", "propertyId", "targetId"], // lib/databaseRelations.ts:183-189
        "changelogEntries" => &["projectId", "releaseId"], // github.ts:1152-1174
        "issues" | "issueMoves" => &["projectId", "number"], // lib/issueKeys.ts:4-16, issueBulk.ts:504-523
        _ => return None,
    })
}

type Tuple = Vec<Option<String>>;
type Key = (String, Tuple);

// TS: hub/server/engine/sql.ts:171-182 compares encoded JSONB. Canonicalise numeric decimal
// spellings without passing integer keys through f64 (which aliases unequal large integers).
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
    loaded: HashSet<String>,
}

impl Identities {
    pub(super) fn check(&mut self, w: &Write<'_>, table: &str, id: &str, doc: &Map<String, Value>) -> Result<()> {
        let Some(key) = tuple(table, doc) else { return Ok(()) };
        if matches!(table, "docMedia" | "githubInstallations") && self.loaded.insert(table.to_owned()) {
            // These two keys really are unscoped. Only inspect their identity fields in old rows;
            // never validate, backfill, promote or change rows an earlier import kept aside.
            let mut sqls = vec!["select id,doc from importedRows where tbl=?1".to_owned()];
            if let Some(native) = Table::ALL.into_iter().find(|t| t.name() == table) {
                sqls.push(format!("select id,doc from {} where ?1 is not null", native.name()));
            }
            for sql in sqls {
                let mut query = w.conn().prepare(&sql)?;
                let rows = query.query_map([table], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
                for row in rows {
                    let (old_id, raw) = row?;
                    if let Ok(old) = serde_json::from_str::<Map<String, Value>>(&raw) {
                        if let Some(key) = tuple(table, &old) {
                            self.seen.entry((table.to_owned(), key)).or_insert(old_id);
                        }
                    }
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
