//! Managed archive targets are resolved only against the archive's own inventory.

use std::borrow::Cow;
use std::collections::HashMap;

use serde_json::{Map, Value};
use thiserror::Error;

use crate::id::is_id_of;
use crate::Table;

/// An inert destination for an attachment whose bytes are unavailable.
pub const UNAVAILABLE_ATTACHMENT: &str = "#attachment-unavailable";

#[derive(Debug, PartialEq, Eq)]
pub enum ManagedUrl<'a> {
    Document { id: Cow<'a, str>, suffix: &'a str, atlas: bool },
    Attachment { id: Cow<'a, str> },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ReferenceError {
    #[error("Invalid managed reference URL")]
    InvalidUrl,
    #[error("Invalid {table} reference: {id}")]
    WrongTable { table: &'static str, id: String },
    #[error("Managed reference points outside the archive workspace: {0}")]
    Foreign(String),
    #[error("Required archive target is missing: {0}")]
    Missing(String),
    #[error("Managed attachment references in the same block disagree")]
    ConflictingAttachment,
}

fn decode(text: &str, query: bool) -> Result<Cow<'_, str>, ReferenceError> {
    if !(text.contains('%') || query && text.contains('+')) {
        return Ok(Cow::Borrowed(text));
    }
    let mut out = Vec::with_capacity(text.len());
    let mut input = text.bytes();
    let digit = |byte: Option<u8>| {
        byte.and_then(|b| (b as char).to_digit(16)).map(|n| n as u8).ok_or(ReferenceError::InvalidUrl)
    };
    while let Some(byte) = input.next() {
        out.push(match byte {
            b'%' => (digit(input.next())? << 4) | digit(input.next())?,
            b'+' if query => b' ',
            b => b,
        });
    }
    String::from_utf8(out).map(Cow::Owned).map_err(|_| ReferenceError::InvalidUrl)
}

fn url_id(text: &str, query: bool) -> Result<Cow<'_, str>, ReferenceError> {
    let id = decode(text, query)?;
    if id.is_empty() || id.contains(['/', '\\', '?', '#', '\0']) {
        return Err(ReferenceError::InvalidUrl);
    }
    Ok(id)
}

/// Parses the destinations emitted by knowledge export and the storage endpoint.
/// Decodes only the ID, leaving query and fragment text on document links intact for callers that remap them.
pub fn parse_url(value: &str) -> Result<Option<ManagedUrl<'_>>, ReferenceError> {
    let path_end = value.find(['?', '#']).unwrap_or(value.len());
    let (path, suffix) = value.split_at(path_end);
    if let Some(id) = path.strip_prefix("atlas://doc/") {
        return Ok(Some(ManagedUrl::Document { id: url_id(id, false)?, suffix, atlas: true }));
    }
    if let Some(id) = path.strip_prefix("atlas://file/") {
        return Ok(Some(ManagedUrl::Attachment { id: url_id(id, false)? }));
    }
    let local_path = if let Some(tail) = path.strip_prefix("//") {
        tail.find('/').map_or("", |i| &tail[i..])
    } else if let Some((scheme, tail)) = path.split_once("://") {
        if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
            return Ok(None);
        }
        tail.find('/').map_or("", |i| &tail[i..])
    } else {
        path
    };
    if local_path.starts_with("/api/storage/") || local_path.starts_with("api/storage/") {
        let query = suffix.strip_prefix('?').unwrap_or("").split('#').next().unwrap_or("");
        for (key, value) in query.split('&').filter_map(|pair| pair.split_once('=')) {
            if decode(key, true)? == "storageId" {
                return Ok(Some(ManagedUrl::Attachment { id: url_id(value, true)? }));
            }
        }
        return Err(ReferenceError::InvalidUrl);
    }
    let segments: Vec<_> = local_path.split('/').collect();
    let id = match segments.as_slice() {
        ["", "docs", id] | ["", "w", _, "docs", id] | ["", "w", _, "p", _, "docs", id] => *id,
        _ => return Ok(None),
    };
    Ok(Some(ManagedUrl::Document { id: url_id(id, false)?, suffix, atlas: false }))
}

pub struct ArchiveTarget<'a> {
    pub table: Table,
    pub workspace: &'a str,
    /// For storage rows, the archive supplied and verified the file's bytes.
    pub available: bool,
}

pub struct Inventory<'a> {
    pub workspace: &'a str,
    pub targets: &'a HashMap<String, ArchiveTarget<'a>>,
}

impl Inventory<'_> {
    /// A parent that the archive must supply.
    pub fn require(&self, id: &str, table: Table) -> Result<(), ReferenceError> {
        if self.available(id, table)? {
            Ok(())
        } else {
            Err(ReferenceError::Missing(id.to_owned()))
        }
    }

    fn available(&self, id: &str, table: Table) -> Result<bool, ReferenceError> {
        let wrong_table = || ReferenceError::WrongTable { table: table.name(), id: id.to_owned() };
        if !is_id_of(id, table) {
            return Err(wrong_table());
        }
        let Some(target) = self.targets.get(id) else { return Ok(false) };
        if target.table != table {
            return Err(wrong_table());
        }
        if target.workspace != self.workspace {
            return Err(ReferenceError::Foreign(id.to_owned()));
        }
        Ok(target.available)
    }

    fn url(&self, value: &str) -> Result<Option<String>, ReferenceError> {
        match parse_url(value)? {
            Some(ManagedUrl::Document { id, .. }) => {
                self.require(&id, Table::Docs)?;
                Ok(None)
            }
            Some(ManagedUrl::Attachment { id }) => Ok(Some(if self.available(&id, Table::Storage)? {
                format!("atlas://file/{id}")
            } else {
                UNAVAILABLE_ATTACHMENT.to_owned()
            })),
            None => Ok(None),
        }
    }

    /// Checks embedded links and media in BlockNote blocks and editor nodes. Text stays literal.
    /// Returns a rewritten value only when every required target is valid.
    pub fn rewrite_blocks(&self, blocks: &Value) -> Result<Value, ReferenceError> {
        let mut result = blocks.clone();
        let mut pending = vec![&mut result];
        while let Some(node) = pending.pop() {
            match node {
                Value::Array(items) => pending.extend(items.iter_mut()),
                Value::Object(node) => {
                    self.rewrite_node(node)?;
                    pending.extend(node.iter_mut().filter_map(|(key, value)| {
                        matches!(key.as_str(), "content" | "children" | "rows" | "cells" | "marks").then_some(value)
                    }));
                }
                _ => {}
            }
        }
        Ok(result)
    }

    fn rewrite_node(&self, node: &mut Map<String, Value>) -> Result<(), ReferenceError> {
        match node.get("type").and_then(Value::as_str) {
            Some("link") => {
                self.rewrite_url(node, "href")?;
                if let Some(Value::Object(attrs)) = node.get_mut("attrs") {
                    self.rewrite_url(attrs, "href")?;
                }
            }
            Some("image" | "file" | "audio" | "video") => {
                for key in ["props", "attrs"] {
                    if let Some(Value::Object(props)) = node.get_mut(key) {
                        self.rewrite_media(props)?;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn rewrite_url(&self, props: &mut Map<String, Value>, field: &str) -> Result<(), ReferenceError> {
        if let Some(value) = props.get(field).and_then(Value::as_str) {
            if let Some(replacement) = self.url(value)? {
                props.insert(field.into(), Value::String(replacement));
            }
        }
        Ok(())
    }

    fn rewrite_media(&self, props: &mut Map<String, Value>) -> Result<(), ReferenceError> {
        if let Some(id) = props.get("storageId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            let available = self.available(id, Table::Storage)?;
            if let Some(url) = props.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                if let Some(ManagedUrl::Attachment { id: from_url }) = parse_url(url)? {
                    if id != from_url {
                        return Err(ReferenceError::ConflictingAttachment);
                    }
                }
            }
            if !available {
                props.remove("storageId");
                props.insert("url".into(), Value::String(UNAVAILABLE_ATTACHMENT.into()));
                return Ok(());
            }
        }
        self.rewrite_url(props, "url")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_url_ids_are_decoded_once() {
        assert_eq!(parse_url("atlas://file/a%252fb").unwrap(), Some(ManagedUrl::Attachment { id: "a%2fb".into() }));
        for invalid in ["atlas://file/%", "atlas://file/a%2fb", "/api/storage/file?storageId=%ff"] {
            assert_eq!(parse_url(invalid), Err(ReferenceError::InvalidUrl));
        }
    }
}
