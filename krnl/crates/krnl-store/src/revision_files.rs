//! A revision's file references for the workspace reverse index in schema/docs.rs.

use std::collections::BTreeSet;

use rusqlite::{functions::FunctionFlags, Connection};
use serde_json::Value;

/// Read each %XX escape of an ASCII character as that character, as filesAccess does.
pub fn unescape_reference_text(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if let (b'%', Some(&high), Some(&low)) = (bytes[at], bytes.get(at + 1), bytes.get(at + 2)) {
            if let (Some(high @ 0..=7), Some(low)) = (hex(high), hex(low)) {
                out.push((high * 16 + low) as u8);
                at += 3;
                continue;
            }
        }
        out.push(bytes[at]);
        at += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

// TS: hub/server/engine/sql.ts revision_file_refs. A file id accepted by shows may be a
// prefix of a longer string. Index the prefixes with a document id's possible lengths.
fn references(doc: &Value) -> Vec<String> {
    let mut text = doc["markdown"].as_str().unwrap_or_default().to_owned();
    if let Some(blocks) = doc.get("blocks").filter(|v| !v.is_null()) {
        text.push_str(&blocks.to_string());
    }
    let text = unescape_reference_text(&text);
    let mut ids = BTreeSet::new();
    for marker in ["atlas://file/", "storageId="] {
        for (at, _) in text.match_indices(marker) {
            let suffix = &text[at + marker.len()..];
            let length =
                suffix.bytes().take(37).take_while(|&c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')).count();
            for end in 31..=length {
                ids.insert(suffix[..end].to_owned());
            }
        }
    }
    ids.into_iter().collect()
}

pub(crate) fn register(conn: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_INNOCUOUS;
    conn.create_scalar_function("krnl_revision_file_ids", 1, flags, |ctx| {
        let raw = ctx.get::<String>(0)?;
        let doc = serde_json::from_str::<Value>(&raw).map_err(|e| rusqlite::Error::UserFunctionError(e.into()))?;
        Ok(Value::from(references(&doc)).to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reference_keys_include_escaped_ids_in_markdown_and_blocks() {
        let id = krnl_core::new_id(krnl_core::Table::Storage);
        let escaped_id = format!("%{:02x}{}", id.as_bytes()[0], &id[1..]);
        let input = json!({
            "markdown": format!("See ?storageId={escaped_id}&other=yes"),
            "blocks": [{ "props": { "url": format!("atlas://file/{id}") } }],
        });
        assert!(references(&input).contains(&id));
        assert!(references(&json!({ "markdown": &id })).is_empty());
    }
}
