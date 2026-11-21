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
    #[error("Managed blocks exceed the archive validation limit")]
    BlockLimit,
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
    let mut normalized = path.replace('\\', "/");
    normalized.retain(|c| !matches!(c, '\r' | '\n' | '\t'));
    let local_path = if let Some(tail) = normalized.strip_prefix("//") {
        tail.trim_start_matches('/').find('/').map_or("", |i| &tail.trim_start_matches('/')[i..])
    } else if let Some((scheme, tail)) = normalized.split_once("://") {
        if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
            return Ok(None);
        }
        let tail = tail.trim_start_matches('/');
        tail.find('/').map_or("", |i| &tail[i..])
    } else {
        normalized.as_str()
    };
    let mut segments = Vec::new();
    for raw in local_path.trim_start_matches('/').split('/') {
        // Route names and route parameters are decoded once. A malformed unrelated
        // segment is left literal so that ordinary external links keep working.
        let part = decode(raw, false).unwrap_or(Cow::Borrowed(raw));
        match part.as_ref() {
            "." => {}
            ".." => {
                segments.pop();
            }
            _ => segments.push((raw, part)),
        }
    }
    let keyword =
        |index: usize, word: &str| segments.get(index).is_some_and(|(_, part)| part.eq_ignore_ascii_case(word));
    if keyword(0, "api") && keyword(1, "storage") && segments.len() >= 3 {
        let query = suffix.strip_prefix('?').unwrap_or("").split('#').next().unwrap_or("");
        for (key, value) in query.split('&').filter_map(|pair| pair.split_once('=')) {
            if decode(key, true)? == "storageId" {
                return Ok(Some(ManagedUrl::Attachment { id: url_id(value, true)? }));
            }
        }
        return Err(ReferenceError::InvalidUrl);
    }
    let docs = if keyword(0, "docs") {
        0
    } else if keyword(0, "w") && keyword(2, "docs") {
        2
    } else if keyword(0, "w") && keyword(2, "p") && keyword(4, "docs") {
        4
    } else {
        return Ok(None);
    };
    match segments.get(docs + 1) {
        Some((id, _)) if !id.is_empty() && segments[docs + 2..].iter().all(|(part, _)| part.is_empty()) => {
            Ok(Some(ManagedUrl::Document { id: Cow::Owned(url_id(id, false)?.into_owned()), suffix, atlas: false }))
        }
        _ => Ok(None),
    }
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

    pub fn rewrite_destination(&self, value: &str) -> Result<Option<String>, ReferenceError> {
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

    fn check_budget(value: &Value, depth: usize, nodes: &mut usize, bytes: &mut usize) -> Result<(), ReferenceError> {
        const MAX_DEPTH: usize = 64;
        const MAX_NODES: usize = 100_000;
        const MAX_BYTES: usize = 8 * 1024 * 1024;
        *nodes += 1;
        if depth > MAX_DEPTH || *nodes > MAX_NODES {
            return Err(ReferenceError::BlockLimit);
        }
        match value {
            Value::Array(items) => {
                for value in items {
                    Self::check_budget(value, depth + 1, nodes, bytes)?;
                }
            }
            Value::Object(fields) => {
                for (key, value) in fields {
                    *bytes = bytes.saturating_add(key.len());
                    Self::check_budget(value, depth + 1, nodes, bytes)?;
                }
            }
            Value::String(value) => *bytes = bytes.saturating_add(value.len()),
            _ => {}
        }
        if *bytes > MAX_BYTES {
            return Err(ReferenceError::BlockLimit);
        }
        Ok(())
    }

    /// Checks embedded links and media in BlockNote blocks and editor nodes. Text stays literal.
    /// Returns a rewritten value only when every required target is valid.
    pub fn rewrite_blocks(&self, blocks: &Value) -> Result<Value, ReferenceError> {
        self.rewrite_blocks_where(blocks, |_| true)
    }

    /// Checks only URL destinations that belong to this archive's route namespace.
    /// Typed storage references still require inventory validation.
    pub fn rewrite_blocks_where(
        &self,
        blocks: &Value,
        managed: impl Fn(&str) -> bool,
    ) -> Result<Value, ReferenceError> {
        Self::check_budget(blocks, 0, &mut 0, &mut 0)?;
        let mut result = blocks.clone();
        let mut pending = vec![&mut result];
        while let Some(node) = pending.pop() {
            match node {
                Value::Array(items) => pending.extend(items.iter_mut()),
                Value::Object(node) => {
                    self.rewrite_node(node, &managed)?;
                    pending.extend(node.iter_mut().filter_map(|(key, value)| {
                        matches!(key.as_str(), "content" | "children" | "rows" | "cells" | "marks" | "slice" | "mark")
                            .then_some(value)
                    }));
                }
                _ => {}
            }
        }
        Ok(result)
    }

    fn rewrite_node(
        &self,
        node: &mut Map<String, Value>,
        managed: &impl Fn(&str) -> bool,
    ) -> Result<(), ReferenceError> {
        if node.get("stepType").and_then(Value::as_str) == Some("attr") {
            match node.get("attr").and_then(Value::as_str) {
                Some("url" | "href") => self.rewrite_url(node, "value", managed)?,
                Some("storageId") => {
                    if let Some(id) = node.get("value").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        if !self.available(id, Table::Storage)? {
                            node.insert("value".into(), Value::Null);
                        }
                    }
                }
                _ => {}
            }
        }
        match node.get("type").and_then(Value::as_str) {
            Some("link") => {
                self.rewrite_url(node, "href", managed)?;
                if let Some(Value::Object(attrs)) = node.get_mut("attrs") {
                    self.rewrite_url(attrs, "href", managed)?;
                }
            }
            Some("image" | "file" | "audio" | "video") => {
                for key in ["props", "attrs"] {
                    if let Some(Value::Object(props)) = node.get_mut(key) {
                        self.rewrite_media(props, managed)?;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn rewrite_url(
        &self,
        props: &mut Map<String, Value>,
        field: &str,
        managed: &impl Fn(&str) -> bool,
    ) -> Result<(), ReferenceError> {
        if let Some(value) = props.get(field).and_then(Value::as_str).filter(|value| managed(value)) {
            if let Some(replacement) = self.rewrite_destination(value)? {
                props.insert(field.into(), Value::String(replacement));
            }
        }
        Ok(())
    }

    fn rewrite_media(
        &self,
        props: &mut Map<String, Value>,
        managed: &impl Fn(&str) -> bool,
    ) -> Result<(), ReferenceError> {
        if let Some(id) = props.get("storageId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            let available = self.available(id, Table::Storage)?;
            if let Some(url) = props.get("url").and_then(Value::as_str).filter(|s| managed(s)) {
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
        self.rewrite_url(props, "url", managed)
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

    #[test]
    fn normalizes_the_routes_resolved_by_the_app() {
        for url in [
            "/w/workspace/DoCs/document",
            "d%6fcs/document",
            "https://example.test/w/workspace/p/project/before/../docs/document?raw=1#section",
        ] {
            assert!(matches!(parse_url(url).unwrap(), Some(ManagedUrl::Document { id, .. }) if id == "document"));
        }
        assert_eq!(
            parse_url("/api/%2e/storage/blob?%73torageId=attachment").unwrap(),
            Some(ManagedUrl::Attachment { id: "attachment".into() })
        );
        assert_eq!(parse_url("/w/workspace/docs/").unwrap(), None);
    }

    #[test]
    fn rejects_excessive_depth_width_and_text_before_cloning() {
        let targets = HashMap::new();
        let inventory = Inventory { workspace: "workspace", targets: &targets };
        let mut nested = Value::Null;
        for _ in 0..65 {
            nested = Value::Array(vec![nested]);
        }
        for value in [nested, Value::Array(vec![Value::Null; 100_001]), Value::String("a".repeat(8 * 1024 * 1024 + 1))]
        {
            assert!(inventory.rewrite_blocks(&value).is_err());
        }
    }
}
