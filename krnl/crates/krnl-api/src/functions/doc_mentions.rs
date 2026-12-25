//! hub/convex/lib/docMentions.ts: who a page names with @ (KOB-60), telling them, and naming them
//! as they are called now.

use std::collections::HashMap;

use krnl_core::AppResult;
use krnl_core::{id::is_id_of, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

use super::js::{js_trim, truthy};
use super::notify::{acting_runs, notify, ActingRuns, Notice};
use super::str_of;
use crate::access::{access, device_for, directory_of, folders_of, sees_own, viewer_for, Feature, Folders, Place};
use crate::rpc::Ctx;

/// The most people one change can tell, first named first.
// TS: hub/convex/lib/docMentions.ts:11 MENTIONS_TOLD
pub(crate) const MENTIONS_TOLD: usize = 50;

/// A JavaScript `Map` keyed by string: its keys in insertion order, each found by hashing, so a page
/// naming thousands of people costs one lookup per mention.
#[derive(Debug)]
struct Ordered<V> {
    entries: Vec<(String, V)>,
    at: HashMap<String, usize>,
}

impl<V> Default for Ordered<V> {
    fn default() -> Self {
        Self { entries: Vec::new(), at: HashMap::new() }
    }
}

impl<V: PartialEq> PartialEq for Ordered<V> {
    fn eq(&self, other: &Self) -> bool {
        self.entries == other.entries
    }
}

impl<V> Ordered<V> {
    fn get(&self, key: &str) -> Option<&V> {
        self.at.get(key).map(|&i| &self.entries[i].1)
    }

    /// The value at `key`, first set to `V::default()` at the end of the order when it is new.
    fn entry(&mut self, key: &str) -> &mut V
    where
        V: Default,
    {
        let at = match self.at.get(key) {
            Some(&at) => at,
            None => {
                self.entries.push((key.into(), V::default()));
                self.at.insert(key.into(), self.entries.len() - 1);
                self.entries.len() - 1
            }
        };
        &mut self.entries[at].1
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

impl<V> IntoIterator for Ordered<V> {
    type Item = (String, V);
    type IntoIter = std::vec::IntoIter<(String, V)>;
    fn into_iter(self) -> Self::IntoIter {
        self.entries.into_iter()
    }
}

#[cfg(test)]
impl<V> From<Vec<(String, V)>> for Ordered<V> {
    fn from(entries: Vec<(String, V)>) -> Self {
        let at = entries.iter().enumerate().map(|(i, (k, _))| (k.clone(), i)).collect();
        Self { entries, at }
    }
}

#[derive(Debug, Default, PartialEq)]
struct Named {
    count: usize,
    blocks: Ordered<usize>,
}

/// An array's items. Anything else has none.
fn items_of(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// Who the blocks name, how often, and how often in each block.
// TS: hub/convex/lib/docMentions.ts:25 mentionsIn
fn mentions_in(blocks: &[Value]) -> Ordered<Named> {
    /// An array's items, or an object by itself.
    fn list(value: &Value) -> &[Value] {
        match value {
            Value::Array(items) => items,
            Value::Object(_) => std::slice::from_ref(value),
            _ => &[],
        }
    }

    // TS: hub/convex/lib/docMentions.ts:27 inline
    fn inline(items: &[Value], block_id: &str, out: &mut Ordered<Named>) {
        for item in items {
            // JavaScript's objects include arrays, even when they have no named properties here.
            if !item.is_object() && !item.is_array() {
                continue;
            }
            if item.get("type").and_then(Value::as_str) == Some("mention") {
                if let Some(member_id) = item.get("props").and_then(|p| p.get("memberId")).and_then(Value::as_str) {
                    let named = out.entry(member_id);
                    named.count += 1;
                    *named.blocks.entry(block_id) += 1;
                }
            }
            for key in ["content", "rows", "cells"] {
                if let Some(inner) = item.get(key) {
                    inline(list(inner), block_id, out);
                }
            }
        }
    }

    // TS: hub/convex/lib/docMentions.ts:45 visit
    fn visit(blocks: &[Value], out: &mut Ordered<Named>) {
        for block in blocks {
            if !block.is_object() && !block.is_array() {
                continue;
            }
            let id = block.get("id").and_then(Value::as_str).unwrap_or("");
            if let Some(content) = block.get("content") {
                inline(list(content), id, out);
            }
            visit(items_of(block.get("children")), out);
        }
    }

    // Both maps keep insertion order, including when an existing key's count changes.
    let mut out = Ordered::default();
    visit(blocks, &mut out);
    out
}

/// Whether both name the same people, as often and in the same blocks. Then `notify_mentions` has
/// nobody to tell of the change between them.
pub(crate) fn names_the_same(before: Option<&Value>, after: &[Value]) -> bool {
    mentions_in(items_of(before)) == mentions_in(after)
}

/// A block's words, with mentions as @Name and spaces between table cells.
// TS: hub/convex/lib/docMentions.ts:60 blockText
fn block_text(blocks: &[Value], block_id: &str) -> String {
    // TS: hub/convex/lib/docMentions.ts:61 text
    fn text(value: Option<&Value>) -> String {
        match value {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(items)) => items.iter().map(|v| text(Some(v))).collect(),
            Some(Value::Object(c)) => {
                if c.get("type").and_then(Value::as_str) == Some("mention") {
                    let name = c.get("props").and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or("");
                    return format!("@{name}");
                }
                if let Some(s) = c.get("text").and_then(Value::as_str) {
                    return s.into();
                }
                for key in ["rows", "cells"] {
                    if let Some(items) = c.get(key).and_then(Value::as_array) {
                        return items.iter().map(|v| text(Some(v))).collect::<Vec<_>>().join(" ");
                    }
                }
                text(c.get("content"))
            }
            _ => String::new(),
        }
    }

    // TS: hub/convex/lib/docMentions.ts:72 find
    fn find(blocks: &[Value], block_id: &str) -> Option<String> {
        for block in blocks {
            if block.get("id").and_then(Value::as_str) == Some(block_id) {
                return Some(text(block.get("content")));
            }
            if let Some(inner) = find(items_of(block.get("children")), block_id) {
                return Some(inner);
            }
        }
        None
    }

    js_trim(&find(blocks, block_id).unwrap_or_default()).into()
}

/// The refusal for a block that is text holding a character outside the Basic Multilingual Plane, which
/// today's backend spreads into lone surrogates (DECISIONS.md, 16 Dec 2026).
pub(crate) const TEXT_BLOCK_OUTSIDE_BMP: &str =
    "A block that is text cannot hold characters outside the Basic Multilingual Plane";

/// Tell someone only when their total count grew, linking to the first block whose count grew.
// TS: hub/convex/lib/docMentions.ts:103 notifyMentions
pub(crate) fn notify_mentions(
    ctx: &Ctx,
    w: &Write,
    doc: &Doc,
    before: Option<&Value>,
    after: &[Value],
    by: &str,
) -> AppResult<()> {
    let was = mentions_in(items_of(before));
    let mut place = None;
    let mut told = 0;
    // Someone hidden from a guest is told nothing, as in chat (chat.rs, mentions_in).
    let writer = w.get(Table::Members, by)?;
    let directory = match &writer {
        Some(writer) => directory_of(ctx, w, writer)?,
        None => None,
    };
    let actor_runs = match &writer {
        Some(writer) => acting_runs(ctx, w, writer)?,
        None => ActingRuns::default(),
    };
    for (member_id, now) in mentions_in(after) {
        let then = was.get(&member_id);
        if now.count <= then.map_or(0, |n| n.count) {
            continue;
        }
        let member = if is_id_of(&member_id, Table::Members) { w.get(Table::Members, &member_id)? } else { None };
        let Some(member) = member else { continue };
        if member.get("workspaceId") != doc.get("workspaceId") || str_of(&member, "_id") == by {
            continue;
        }
        if let Some(directory) = &directory {
            if !directory.sees(ctx, w, &member)? {
                continue;
            }
        }
        if place.is_none() {
            place = Some(access(ctx, w, &member).list_place(doc, None)?);
        }
        let folders = folders_of(ctx, w, str_of(doc, "workspaceId"))?;
        if !reads_on_own(ctx, w, &folders, &member, place.as_ref().expect("placed above"))? {
            continue;
        }
        // This counts a readable archived agent too, even if notify then skips it.
        told += 1;
        if told > MENTIONS_TOLD {
            break;
        }
        let block_id = now
            .blocks
            .entries
            .iter()
            .find(|(block, n)| *n > then.and_then(|t| t.blocks.get(block)).map_or(0, |count| *count))
            .map(|(id, _)| id)
            .filter(|id| !id.is_empty());
        let preview = block_id.map(|id| block_text(after, id)).filter(|s| !s.is_empty());
        let title = doc.get("title").filter(|v| truthy(Some(v))).and_then(Value::as_str).unwrap_or("Untitled");
        notify(
            w,
            &viewer_for(&member),
            &member_id,
            Notice {
                workspace_id: str_of(doc, "workspaceId").into(),
                kind: "mention",
                actor_id: Some(by.into()),
                actor_runs: actor_runs.clone(),
                title: title.into(),
                preview,
                doc_id: Some(str_of(doc, "_id").into()),
                block_id: block_id.cloned(),
                ..Notice::default()
            },
        )?;
    }
    Ok(())
}

/// Runs do not count. An agent's device owner must also reach the page on their own.
// TS: hub/convex/lib/docMentions.ts:86 readsOnOwn
pub(crate) fn reads_on_own(ctx: &Ctx, r: &Read, folders: &Folders, m: &Doc, place: &Place) -> AppResult<bool> {
    if !sees_own(r, folders, m, place, Some(Feature::Docs))? {
        return Ok(false);
    }
    if str_of(m, "kind") != "agent" {
        return Ok(true);
    }
    match device_for(ctx, r, m)? {
        Some(device) => sees_own(r, folders, &device.owner, place, Some(Feature::Docs)),
        None => Ok(false),
    }
}

/// Rename only current members the reader may see, keeping every other mention's stored name.
// TS: hub/convex/lib/docMentions.ts:139 withCurrentNames
pub(crate) fn with_current_names(ctx: &Ctx, r: &Read, me: &Doc, blocks: Vec<Value>) -> AppResult<Vec<Value>> {
    let sees = directory_of(ctx, r, me)?;
    let mut names: Vec<(String, Option<String>)> = Vec::new();
    // TS: hub/convex/lib/docMentions.ts:142 nameOf
    let mut name_of = |member_id: &str| -> AppResult<Option<String>> {
        if let Some((_, name)) = names.iter().find(|(id, _)| id == member_id) {
            return Ok(name.clone());
        }
        let m = if is_id_of(member_id, Table::Members) { r.get(Table::Members, member_id)? } else { None };
        let mut name = None;
        if let Some(m) = m {
            let current = m.get("workspaceId") == me.get("workspaceId")
                && !truthy(m.get("removed"))
                && !m.contains_key("archivedAt");
            if current
                && match &sees {
                    Some(sees) => sees.sees(ctx, r, &m)?,
                    None => true,
                }
            {
                name = m.get("name").and_then(Value::as_str).map(str::to_owned);
            }
        }
        names.push((member_id.into(), name.clone()));
        Ok(name)
    };

    // TS: hub/convex/lib/docMentions.ts:152 inline
    fn inline(value: Value, name_of: &mut dyn FnMut(&str) -> AppResult<Option<String>>) -> AppResult<Value> {
        match value {
            Value::Array(items) => items.into_iter().map(|item| inline(item, name_of)).collect(),
            Value::Object(mut node) => {
                if node.get("type").and_then(Value::as_str) == Some("mention") {
                    if let Some(member_id) = node.get("props").and_then(|p| p.get("memberId")).and_then(Value::as_str) {
                        if let Some(name) = name_of(member_id)?.filter(|s| !s.is_empty()) {
                            node.get_mut("props")
                                .and_then(Value::as_object_mut)
                                .expect("memberId property")
                                .insert("name".into(), json!(name));
                        }
                        // A mention is returned here, without walking any content it might carry.
                        return Ok(Value::Object(node));
                    }
                }
                for key in ["content", "rows", "cells"] {
                    if let Some(inner) = node.remove(key) {
                        node.insert(key.into(), inline(inner, name_of)?);
                    }
                }
                Ok(Value::Object(node))
            }
            other => Ok(other),
        }
    }

    // TS: hub/convex/lib/docMentions.ts:168 block
    fn block(value: Value, name_of: &mut dyn FnMut(&str) -> AppResult<Option<String>>) -> AppResult<Value> {
        let mut copy = match value {
            Value::Object(node) => node,
            Value::Array(items) => items.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
            Value::String(s) => {
                let mut out = Doc::new();
                for (i, unit) in s.encode_utf16().enumerate() {
                    // Spreading a primitive string splits surrogate pairs. serde_json strings
                    // cannot hold the resulting lone surrogates, so the core refuses such a block
                    // where today's backend answers with broken text. Valid document blocks are
                    // objects (DECISIONS.md, 16 Dec 2026).
                    let Some(c) = char::from_u32(unit as u32) else {
                        return Err(krnl_core::AppError::app("bad_request", TEXT_BLOCK_OUTSIDE_BMP));
                    };
                    out.insert(i.to_string(), json!(c.to_string()));
                }
                out
            }
            Value::Null => {
                return Err(krnl_core::AppError::Internal(anyhow::anyhow!(
                    "Cannot read properties of null (reading 'content')"
                )))
            }
            _ => Doc::new(),
        };
        if let Some(content) = copy.remove("content") {
            copy.insert("content".into(), inline(content, name_of)?);
        }
        if let Some(Value::Array(children)) = copy.get_mut("children") {
            let children = std::mem::take(children)
                .into_iter()
                .map(|child| block(child, name_of))
                .collect::<AppResult<Vec<_>>>()?;
            copy.insert("children".into(), Value::Array(children));
        }
        Ok(Value::Object(copy))
    }

    blocks.into_iter().map(|b| block(b, &mut name_of)).collect()
}

#[cfg(test)]
mod tests;
