//! hub/convex/docsNode.ts: preparing rich documents, reading references and guarded write actions.

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::blocknote::{blocks_to_markdown, markdown_to_blocks};
use krnl_docs::document::{blocks_node, document_blocks, document_markdown, parse_document};
use krnl_store::{Doc, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::database_shared::js_string;
use super::databases::visible_view;
use super::js::{js_len, js_number, truthy};
use super::prosemirror::{self, DocumentCaller, RestoreKind};
use super::{Job, Jobs};
use crate::access::{access, Feature, Level, Place};
use crate::rpc::{ActionCtx, Ctx};

pub const JOBS: Jobs = &[("docsNode:seed", Job::Action(seed))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    #[serde(default, deserialize_with = "optional")]
    markdown: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    blocks: Option<Vec<Value>>,
}

/// What the refusals of a stored page, revision or archive page too large to lay out call its table.
pub(crate) const OVERSIZED_TABLE: &str = "a table with more than 1,000 columns, 1,000 rows or 10,000 cells";

/// Whether a page's content (`{ blocks }` or `{ markdown }`, as `prepare_document` takes it, or a revision)
/// holds a table the core will not lay out as a page (`krnl_docs::document::holds_oversized_table`).
/// Markdown, where such a table is a pipe table or an `atlas-block` fence, is read as blocks first.
pub(crate) fn holds_oversized_table(content: &Value) -> bool {
    if let Some(blocks) = content.get("blocks").filter(|b| b.is_array()) {
        return krnl_docs::document::holds_oversized_table(blocks);
    }
    content
        .get("markdown")
        .and_then(Value::as_str)
        .and_then(|markdown| markdown_to_blocks(markdown).ok())
        .is_some_and(|blocks| krnl_docs::document::holds_oversized_table(&json!(blocks)))
}

/// Whether `error` is `prepare_document`'s own refusal of `input` (`{ blocks }` or `{ markdown }`) and
/// `input` holds a table too large to lay out, so the refusal may name the page. An error from any other
/// step (access, a stale revision, a later write) keeps its own words.
pub(crate) fn refused_for_oversized_table(input: &Value, error: &AppError) -> bool {
    matches!(error, AppError::App { code: "bad_request", .. })
        && holds_oversized_table(input)
        && prepare_document(input.clone()).err().is_some_and(|own| own.to_string() == error.to_string())
}

/// Exclude one final line ending from the Markdown character limit.
pub(super) fn markdown_len(text: &str) -> usize {
    js_len(text.strip_suffix("\r\n").or_else(|| text.strip_suffix('\n')).unwrap_or(text))
}

// TS: hub/convex/docsNode.ts:14 prepareDocument
pub(crate) fn prepare_document(a: Value) -> AppResult<Value> {
    let a: Input = args(a)?;
    if a.blocks.is_none() == a.markdown.is_none() {
        return Err(AppError::app("bad_request", "Provide exactly one of markdown or blocks"));
    }
    if a.markdown.as_ref().is_some_and(|s| markdown_len(s) > 900_000) {
        return Err(AppError::app("bad_request", "Document is too large"));
    }
    let blocks = match a.blocks {
        Some(blocks) => blocks,
        None => markdown_to_blocks(a.markdown.as_deref().unwrap())?,
    };
    let doc = blocks_node(&json!(blocks))?;
    Ok(
        json!({ "content": doc.to_json_string(), "markdown": document_markdown(&doc)?, "blocks": document_blocks(&doc)? }),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadArgs {
    doc_id: String,
    #[serde(flatten)]
    caller: DocumentCaller,
}

// TS: hub/convex/databaseLinked.ts:130 describe
fn describe(ctx: &Ctx, w: &Write, doc_id: &str, caller: &DocumentCaller, blocks: Vec<Value>) -> AppResult<Value> {
    let allowed = prosemirror::document_access(ctx, w, doc_id, false, caller, None)?;
    // TS: hub/convex/databaseLinked.ts:135 map
    fn map(ctx: &Ctx, w: &Write, me: &Doc, items: Vec<Value>) -> AppResult<Vec<Value>> {
        let mut results = Vec::new();
        for mut block in items {
            if block.get("type").and_then(Value::as_str) != Some("databaseView") {
                if truthy(block.get("children")) {
                    let children = block
                        .get("children")
                        .and_then(Value::as_array)
                        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("block children are not an array")))?;
                    block["children"] = json!(map(ctx, w, me, children.clone())?);
                }
                results.push(block);
                continue;
            }
            let props = block.get("props").cloned().unwrap_or(Value::Null);
            let id = js_string(props.get("databaseId"));
            let database =
                if krnl_core::id::is_id_of(&id, Table::Databases) { w.get(Table::Databases, &id)? } else { None };
            let allowed = match database.as_ref() {
                Some(database) => {
                    !truthy(database.get("archived"))
                        && database.get("workspaceId") == me.get("workspaceId")
                        && access(ctx, w, me).can(&Place::of(database), Feature::Docs, Level::View)?
                }
                None => false,
            };
            let view_id = js_string(props.get("viewId"));
            let view = if allowed && krnl_core::id::is_id_of(&view_id, Table::DatabaseViews) {
                super::databases::referenced_view(w, &id, &view_id, me)?
            } else {
                None
            };
            let mut props = props.as_object().cloned().unwrap_or_default();
            props.remove("databaseName");
            if let Some(name) =
                if allowed { database.as_ref().and_then(|d| d.get("name")).cloned() } else { Some(json!("No access")) }
            {
                props.insert("databaseName".into(), name);
            }
            let view = view.filter(|view| {
                visible_view(view, me) && view.get("databaseId") == database.as_ref().and_then(|d| d.get("_id"))
            });
            props.remove("viewName");
            if let Some(name) = match view {
                Some(view) => view.get("name").cloned(),
                None => Some(json!("")),
            } {
                props.insert("viewName".into(), name);
            }
            let url = match database.as_ref().filter(|_| allowed) {
                Some(database) => {
                    let project = if truthy(database.get("projectId")) {
                        format!("/p/{}", js_string(database.get("projectId")))
                    } else {
                        String::new()
                    };
                    format!(
                        "/w/{}{project}/databases/{}",
                        js_string(database.get("workspaceId")),
                        js_string(database.get("_id"))
                    )
                }
                None => String::new(),
            };
            props.insert("url".into(), json!(url));
            block["props"] = Value::Object(props);
            results.push(block);
        }
        Ok(results)
    }
    let blocks = super::doc_mentions::with_current_names(ctx, w, &allowed.me, map(ctx, w, &allowed.me, blocks)?)?;
    Ok(json!({ "markdown": blocks_to_markdown(&blocks), "blocks": blocks }))
}

// TS: hub/convex/docsNode.ts:25 readDocument
pub(crate) fn read_document(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: ReadArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let mut result = ctx.mutation(|c, w| prosemirror::authorize_document(c, w, a.caller.arguments(&a.doc_id)))?;
    result.as_object_mut().unwrap().remove("content");
    let blocks = result["blocks"].as_array().unwrap().clone();
    let reference = ctx.mutation(|c, w| describe(c, w, &a.doc_id, &a.caller, blocks))?;
    for (name, value) in reference.as_object().unwrap() {
        result[name] = value.clone();
        result["doc"][name] = value.clone();
    }
    Ok(result)
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    Replace,
    Append,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteArgs {
    doc_id: String,
    #[serde(flatten)]
    caller: DocumentCaller,
    #[serde(default, deserialize_with = "optional")]
    markdown: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    blocks: Option<Vec<Value>>,
    #[serde(default, deserialize_with = "optional")]
    mode: Option<Mode>,
    #[serde(default, deserialize_with = "optional")]
    expected_revision: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    base_version: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    reason: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    kind: Option<RestoreKind>,
    #[serde(default, deserialize_with = "optional")]
    restored_from: Option<f64>,
}

// A test can write between the action's live read and commit, as a concurrent caller can.
#[cfg(test)]
type CommitHook = Box<dyn FnMut(usize)>;
#[cfg(test)]
type PrepareHook = Box<dyn FnOnce()>;
#[cfg(test)]
thread_local! {
    pub(crate) static BEFORE_COMMIT: std::cell::RefCell<Option<CommitHook>> = const { std::cell::RefCell::new(None) };
    pub(crate) static AFTER_PREPARE: std::cell::RefCell<Option<PrepareHook>> = const { std::cell::RefCell::new(None) };
}

// TS: hub/convex/docsNode.ts:44 writeDocument
pub(crate) fn write_document(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: WriteArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if a.mode != Some(Mode::Append) && a.expected_revision.is_none() && a.base_version.is_none() {
        return Err(AppError::app("bad_request", "Replacement requires expectedRevision or baseVersion"));
    }
    let mut auth = a.caller.arguments(&a.doc_id);
    auth["edit"] = json!(true);
    ctx.mutation(|c, w| prosemirror::authorize_document(c, w, auth.clone()))?;
    let mut input = json!({});
    if let Some(markdown) = a.markdown {
        input["markdown"] = json!(markdown);
    }
    if let Some(blocks) = a.blocks {
        input["blocks"] = json!(blocks);
    }
    let prepared = prepare_document(input)?;
    #[cfg(test)]
    if let Some(hook) = AFTER_PREPARE.with(|h| h.borrow_mut().take()) {
        hook();
    }
    let incoming = parse_document(prepared["content"].as_str().unwrap())?;
    let can_retry = a.mode == Some(Mode::Append) && a.expected_revision.is_none() && a.base_version.is_none();
    for attempt in 0.. {
        let live = ctx.mutation(|c, w| prosemirror::authorize_document(c, w, auth.clone()))?;
        let doc = parse_document(live["content"].as_str().unwrap())?;
        let (step, doc) = prosemirror::replace_step(&doc, &incoming, a.mode == Some(Mode::Append))?;
        let mut commit = a.caller.arguments(&a.doc_id);
        if let Some(expected) = a.expected_revision {
            commit["expectedRevision"] = js_number(expected);
        }
        commit["baseVersion"] = a.base_version.map(js_number).unwrap_or_else(|| live["baseVersion"].clone());
        commit["steps"] = json!([step]);
        commit["content"] = json!(doc.to_json_string());
        if let Some(reason) = &a.reason {
            commit["reason"] = json!(reason);
        }
        if let Some(kind) = &a.kind {
            commit["kind"] = json!(kind);
        }
        if let Some(source) = a.restored_from {
            commit["restoredFrom"] = js_number(source);
        }
        #[cfg(test)]
        if let Some(mut hook) = BEFORE_COMMIT.with(|h| h.borrow_mut().take()) {
            hook(attempt);
            BEFORE_COMMIT.with(|h| *h.borrow_mut() = Some(hook));
        }
        match ctx.mutation(|c, w| prosemirror::commit_document(c, w, commit)) {
            Err(AppError::App { code: "conflict", .. }) if can_retry && attempt < 2 => {}
            result => return result,
        }
    }
    unreachable!("an attempt returns after at most three commits")
}

// TS: hub/convex/docsNode.ts:90 seed
pub(crate) fn seed(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Args {
        doc_id: String,
        #[serde(default, deserialize_with = "optional")]
        markdown: Option<String>,
    }
    let a: Args = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let prepared = prepare_document(json!({ "markdown": a.markdown.as_deref().unwrap_or("") }))?;
    let nobody = prosemirror::nobody();
    let internal = Ctx::new(ctx.app, &nobody);
    ctx.write(|w| prosemirror::initialize(&internal, w, json!({ "docId": a.doc_id, "content": prepared["content"] })))?;
    Ok(Value::Null)
}
