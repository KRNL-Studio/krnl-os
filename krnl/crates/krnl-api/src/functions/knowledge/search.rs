//! Knowledge search (knowledge.ts:282-690): one ranked list across pages, chat, issues, boards and
//! database rows, each hit checked against what the member may view, and the full text of one hit.
//!
//! Every kind's candidates come from bounded pools (search indexes, then the newest rows for fields
//! no index holds), and each candidate is described, checked and matched before it counts. Only the
//! page of hits is read in full a second time. The cursor is an offset into the ranked list, bound
//! to its query and member.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::{
    markdown_text, matches_words, page_size, rich_text, rich_text_json, search_words, snippet, Folded,
};
use krnl_store::{Doc, Index, Order, PageWords, Read, SearchIndex};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::super::args::optional;
use super::super::board_ops::board_text;
use super::super::js::{js_number, truthy};
use super::super::paging::PageOpts;
use super::super::{now_ms, str_of};
use crate::access::{in_workspace, viewer_for, Access, Feature, Level, Place, UNRESOLVED};
use crate::functions::js::{js_space, js_trim};
use crate::rpc::Ctx;

/// TS: knowledge.ts:295 searchTypes, in the order a search reads them.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Doc,
    Message,
    Issue,
    Board,
    Row,
}

pub(crate) const KINDS: [Kind; 5] = [Kind::Doc, Kind::Message, Kind::Issue, Kind::Board, Kind::Row];

impl Kind {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Kind::Doc => "doc",
            Kind::Message => "message",
            Kind::Issue => "issue",
            Kind::Board => "board",
            Kind::Row => "row",
        }
    }

    pub(crate) fn parse(s: &str) -> Option<Kind> {
        KINDS.into_iter().find(|k| k.name() == s)
    }

    /// The table to read for a hit kind.
    fn table(self) -> Table {
        match self {
            Kind::Doc => Table::Docs,
            Kind::Message => Table::Messages,
            Kind::Issue => Table::Issues,
            Kind::Board => Table::Boards,
            Kind::Row => Table::DatabaseRows,
        }
    }
}

/// TS: knowledge.ts:317-324, the candidate pools.
const SEARCH_INDEX_TAKE: usize = 256;
const SEARCH_WIDE_TAKE: usize = 1024;
const RECENT_DOCS: usize = 200;
const RECENT_ISSUES: usize = 300;
const RECENT_BOARDS: usize = 100;
const MAX_BOARD_OPS: usize = 500;
const MAX_SEARCH_HITS: usize = 500;

/// TS: knowledge.ts:282 searchArgs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SearchArgs {
    pub workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub workspace: Option<bool>,
    pub q: String,
    pub pagination_opts: PageOpts,
    #[serde(default, rename = "type", deserialize_with = "optional")]
    pub kind: Option<Kind>,
}

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn opt<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str)
}

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// TS: knowledge.ts:146 decodeCursor. A cursor is bound to its endpoint, member and filters.
pub(crate) fn decode_cursor<T>(
    cursor: Option<&str>,
    scope: &str,
    valid: impl Fn(&Value) -> Option<T>,
) -> AppResult<Option<T>> {
    let Some(cursor) = cursor.filter(|c| !c.is_empty()) else { return Ok(None) };
    let invalid = || fail("bad_request", "Invalid knowledge cursor");
    if cursor.encode_utf16().count() > 32_000 {
        return Err(invalid());
    }
    let parsed: Value = serde_json::from_str(cursor).map_err(|_| invalid())?;
    let Value::Object(parsed) = parsed else { return Err(invalid()) };
    if parsed.get("version").and_then(Value::as_f64) != Some(1.0)
        || parsed.get("scope").and_then(Value::as_str) != Some(scope)
    {
        return Err(invalid());
    }
    parsed.get("position").and_then(valid).map(Some).ok_or_else(invalid)
}

/// TS: knowledge.ts:157 encodeCursor, `JSON.stringify({ version: 1, scope, position })`.
pub(crate) fn encode_cursor(scope: &str, position: &Value) -> String {
    format!("{{\"version\":1,\"scope\":{},\"position\":{}}}", Value::from(scope), position)
}

/// `Number.isSafeInteger(p) && p >= 0`.
pub(crate) fn safe_count(v: &Value) -> Option<usize> {
    let n = v.as_f64()?;
    (n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&n)).then_some(n as usize)
}

/// TS: knowledge.ts:312 resourceUrl.
fn resource_url(workspace_id: &str, project_id: Option<&str>, kind: &str, id: &str) -> String {
    let project = project_id.map(|p| format!("p/{p}/")).unwrap_or_default();
    format!("/w/{workspace_id}/{project}{kind}/{id}")
}

/// TS: knowledge.ts:326 Described: a row the member may view, as searchable text.
pub(crate) struct Described {
    pub kind: Kind,
    pub id: String,
    pub title: String,
    /// Everything that is matched: title, tags and body.
    pub text: String,
    /// The content alone, which snippets quote.
    pub body: String,
    pub url: String,
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    pub doc_id: Option<String>,
    pub revision: Option<Value>,
    pub status: Option<Value>,
    pub doc_type: Option<Value>,
    pub updated_at: f64,
}

impl Described {
    /// Add what a page says to what is matched.
    fn say(&mut self, body: &str) {
        self.text.push('\n');
        self.text.push_str(body);
    }

    /// The fields a hit shows, without `text` and `body`, as `{ body, text, ...shown }` leaves them.
    pub(crate) fn shown(&self) -> Map<String, Value> {
        let mut out = Map::new();
        out.insert("type".into(), json!(self.kind.name()));
        out.insert("id".into(), json!(self.id));
        out.insert("title".into(), json!(self.title));
        out.insert("url".into(), json!(self.url));
        let optional = [
            ("projectId", self.project_id.as_ref().map(|v| json!(v))),
            ("folderId", self.folder_id.as_ref().map(|v| json!(v))),
            ("docId", self.doc_id.as_ref().map(|v| json!(v))),
            ("revision", self.revision.clone()),
            ("status", self.status.clone()),
            ("docType", self.doc_type.clone()),
        ];
        for (k, v) in optional {
            if let Some(v) = v {
                out.insert(k.into(), v);
            }
        }
        out.insert("updatedAt".into(), js_number(self.updated_at));
        out
    }
}

/// shared/knowledgeStatus.ts shownStatus: an approval past its review date is shown as overdue.
pub(crate) fn shown_status(doc: &Doc, now: f64) -> Value {
    let status = opt(doc, "status").unwrap_or("draft");
    let due = number(doc, "reviewDueAt");
    json!(if status == "approved" && due.is_some_and(|d| d <= now) { "review_overdue" } else { status })
}

/// `richText(blocks)` for a page's stored blocks.
fn blocks_text(blocks: &Value) -> AppResult<String> {
    let blocks: JsValue = serde_json::from_value(blocks.clone())?;
    rich_text(&blocks)
}

/// TS: knowledge.ts:459 docBody.
fn doc_body(doc: &Doc) -> AppResult<String> {
    match doc.get("blocks") {
        Some(b) if truthy(Some(b)) => blocks_text(b),
        _ => Ok(markdown_text(str_of(doc, "markdown"))),
    }
}

/// `doc_body` of a page that was read without its words.
fn body_of(r: &Read, id: &str) -> AppResult<String> {
    let Some(words) = r.page_words(id)? else { return Ok(String::new()) };
    Ok(blocks_of(&words)?.unwrap_or_else(|| markdown_text(&words.markdown)))
}

/// What a page's blocks say, read from their JSON as they are. None: it has none, and only its Markdown.
pub(super) fn blocks_of(words: &PageWords) -> AppResult<Option<String>> {
    match words.blocks.as_deref() {
        Some(blocks) if blocks.starts_with(['[', '{']) => rich_text_json(blocks).map(Some),
        // Not blocks at all.
        Some(odd) => {
            let odd: Value = serde_json::from_str(odd)?;
            truthy(Some(&odd)).then(|| blocks_text(&odd)).transpose()
        }
        None => Ok(None),
    }
}

/// Keep the opening sentence even if it starts with the title. Only a whole heading can go.
fn page_preview(doc: &Doc, title: &str, body: String) -> AppResult<String> {
    let matches = |heading: &str| js_trim(heading).to_lowercase() == js_trim(title).to_lowercase();
    if let Some(blocks) = doc.get("blocks").and_then(Value::as_array) {
        let Some((first, rest)) = blocks.split_first() else { return Ok(body) };
        if first["type"] == "heading" && matches(&blocks_text(&first["content"])?) {
            let mut remaining = vec![first["children"].clone()];
            remaining.extend_from_slice(rest);
            return blocks_text(&Value::Array(remaining));
        }
    } else if !truthy(doc.get("blocks")) {
        let markdown = str_of(doc, "markdown");
        let (line, rest) = markdown.split_once('\n').unwrap_or((markdown, ""));
        let start = line.trim_start_matches(' ');
        let heading = start.trim_start_matches('#');
        if line.len() - start.len() <= 3
            && (1..=6).contains(&(start.len() - heading.len()))
            && heading.starts_with([' ', '\t'])
            && matches(heading)
        {
            return Ok(markdown_text(rest));
        }
    }
    Ok(body)
}

/// `s.toLowerCase().startsWith(t.toLowerCase())` and the rest after `t.length` UTF-16 units.
/// TS: knowledge.ts:463 withoutTitle.
fn without_title(body: &str, title: &str) -> String {
    let trimmed = body.trim_start_matches(js_space);
    if trimmed.to_lowercase().starts_with(&title.to_lowercase()) {
        let units: Vec<u16> = trimmed.encode_utf16().collect();
        let cut = title.encode_utf16().count().min(units.len());
        String::from_utf16_lossy(&units[cut..])
    } else {
        body.to_owned()
    }
}

/// `String(value)` for a cell value that names a row.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => super::super::js::js_number_text(n.as_f64().unwrap_or(f64::NAN)),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        Value::Array(items) => {
            items.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".into(),
    }
}

/// What one search reads once however many hits share it: channels and databases.
#[derive(Default)]
pub(crate) struct Cache {
    channels: RefCell<HashMap<String, Option<Doc>>>,
    databases: RefCell<HashMap<String, Option<Doc>>>,
}

impl Cache {
    fn get(&self, r: &Read, table: Table, id: &str) -> AppResult<Option<Doc>> {
        let map = if table == Table::Channels { &self.channels } else { &self.databases };
        if let Some(got) = map.borrow().get(id) {
            return Ok(got.clone());
        }
        let got = r.get(table, id)?;
        map.borrow_mut().insert(id.to_owned(), got.clone());
        Ok(got)
    }
}

/// TS: knowledge.ts:348 describeRow: a database row, found by itself or by its page.
fn describe_row(r: &Read, ac: &Access, cache: &Cache, candidate: &Doc) -> AppResult<Option<Described>> {
    let ws = str_of(ac.me(), "workspaceId");
    let row = if candidate.contains_key("databaseId") {
        Some(candidate.clone())
    } else {
        match opt(candidate, "databaseRowId").filter(|s| !s.is_empty()) {
            Some(row_id) => r.get(Table::DatabaseRows, row_id)?,
            None => return Ok(None),
        }
    };
    let Some(row) = row else { return Ok(None) };
    if truthy(row.get("archived")) || str_of(&row, "workspaceId") != ws {
        return Ok(None);
    }
    let Some(database) = cache.get(r, Table::Databases, str_of(&row, "databaseId"))? else { return Ok(None) };
    if truthy(database.get("archived"))
        || str_of(&database, "workspaceId") != ws
        || !ac.can(&Place::of(&database), Feature::Docs, Level::View)?
    {
        return Ok(None);
    }
    let title_property = database
        .get("properties")
        .and_then(Value::as_array)
        .and_then(|ps| ps.iter().find(|p| p.get("type").and_then(Value::as_str) == Some("title")))
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("a database without a title property")))?;
    let title_id = title_property.get("id").and_then(Value::as_str).unwrap_or_default();
    let title = match row.get("values").and_then(|v| v.get(title_id)) {
        None | Some(Value::Null) => "Untitled".to_owned(),
        Some(v) => js_string(v),
    };
    let page = match opt(&row, "pageId").filter(|s| !s.is_empty()) {
        Some(pid) => r.page_head(pid)?.map(|(page, _)| page),
        None => None,
    };
    let row_id = str_of(&row, "_id");
    let doc = page.filter(|p| {
        !truthy(p.get("archived")) && str_of(p, "workspaceId") == ws && opt(p, "databaseRowId") == Some(row_id)
    });
    let body = match &doc {
        Some(d) => body_of(r, str_of(d, "_id"))?,
        None => String::new(),
    };
    // `${row.searchText}`: a row always has one; without it today's template reads "undefined".
    let search_text = opt(&row, "searchText").unwrap_or("undefined");
    let project_id = opt(&database, "projectId");
    let updated_at = number(&row, "editedAt")
        .unwrap_or(f64::NAN)
        .max(doc.as_ref().and_then(|d| number(d, "updatedAt")).unwrap_or(0.0));
    Ok(Some(Described {
        kind: Kind::Row,
        id: row_id.to_owned(),
        text: format!("{search_text}\n{body}"),
        body: [without_title(search_text, &title), body].join("\n"),
        url: resource_url(ws, project_id, &format!("databases/{}/rows", str_of(&database, "_id")), row_id),
        title,
        project_id: project_id.map(str::to_owned),
        folder_id: opt(&database, "folderId").map(str::to_owned),
        doc_id: doc.as_ref().map(|d| str_of(d, "_id").to_owned()),
        revision: doc.as_ref().and_then(|d| d.get("revision")).filter(|v| !v.is_null()).cloned(),
        status: None,
        doc_type: None,
        updated_at,
    }))
}

/// The fields `describe_page` reads.
const PAGE: &[&str] = &[
    "workspaceId",
    "projectId",
    "folderId",
    "parentId",
    "databaseRowId",
    "databaseTemplateId",
    "archived",
    "title",
    "tags",
    "docType",
    "status",
    "reviewDueAt",
    "revision",
    "updatedAt",
];

/// `describe` for a page of this workspace, without its words: `say` adds them to what is matched.
fn describe_page(ac: &Access, page: &Doc) -> AppResult<Option<Described>> {
    if truthy(page.get("databaseRowId")) || truthy(page.get("databaseTemplateId")) || truthy(page.get("archived")) {
        return Ok(None);
    }
    let place = ac.list_place(page, None)?;
    if !ac.can(&place, Feature::Docs, Level::View)? {
        return Ok(None);
    }
    let (id, title) = (str_of(page, "_id"), str_of(page, "title"));
    let tags = page.get("tags").and_then(Value::as_array).into_iter().flatten();
    let text: Vec<String> = std::iter::once(title.to_owned())
        .chain(tags.map(|t| t.as_str().map_or_else(|| js_string(t), str::to_owned)))
        .collect();
    let project_id = opt(page, "projectId");
    let creation = number(page, "_creationTime").unwrap_or_default();
    Ok(Some(Described {
        kind: Kind::Doc,
        id: id.to_owned(),
        title: title.to_owned(),
        text: text.join("\n"),
        body: String::new(),
        url: resource_url(str_of(ac.me(), "workspaceId"), project_id, "docs", id),
        project_id: project_id.map(str::to_owned),
        folder_id: place.folder_id.filter(|f| f != UNRESOLVED),
        doc_id: Some(id.to_owned()),
        revision: Some(page.get("revision").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0))),
        // An approval past its review date is not shown as approved, to people or agents.
        status: Some(shown_status(page, now_ms())),
        doc_type: Some(page.get("docType").filter(|v| !v.is_null()).cloned().unwrap_or(json!("note"))),
        updated_at: number(page, "updatedAt").unwrap_or(creation),
    }))
}

/// TS: knowledge.ts:368 describe: a row the member may view, as searchable text, or None.
pub(crate) fn describe(r: &Read, ac: &Access, cache: &Cache, kind: Kind, row: &Doc) -> AppResult<Option<Described>> {
    let ws = str_of(ac.me(), "workspaceId");
    if str_of(row, "workspaceId") != ws {
        return Ok(None);
    }
    let creation = number(row, "_creationTime").unwrap_or_default();
    let id = str_of(row, "_id");
    match kind {
        Kind::Row => describe_row(r, ac, cache, row),
        Kind::Doc => {
            let Some(mut page) = describe_page(ac, row)? else { return Ok(None) };
            let body = doc_body(row)?;
            page.say(&body);
            page.body = page_preview(row, &page.title, body)?;
            Ok(Some(page))
        }
        Kind::Message => {
            let Some(channel) = cache.get(r, Table::Channels, str_of(row, "channelId"))? else { return Ok(None) };
            if str_of(&channel, "workspaceId") != ws || truthy(channel.get("archivedAt")) {
                return Ok(None);
            }
            if !ac.can(&Place::of(&channel), Feature::Chat, Level::View)? {
                return Ok(None);
            }
            let name = str_of(&channel, "name");
            let body = markdown_text(str_of(row, "body"));
            let project_id = opt(&channel, "projectId");
            let thread = opt(row, "parentId").unwrap_or(id);
            Ok(Some(Described {
                kind,
                id: id.to_owned(),
                title: format!("#{name}"),
                text: [name, &body].join("\n"),
                url: resource_url(ws, project_id, "chat", str_of(&channel, "_id")) + &format!("?m={thread}"),
                body,
                project_id: project_id.map(str::to_owned),
                folder_id: opt(&channel, "folderId").map(str::to_owned),
                doc_id: None,
                revision: None,
                status: None,
                doc_type: None,
                updated_at: creation,
            }))
        }
        Kind::Issue => {
            if !ac.can(&Place::of(row), Feature::Issues, Level::View)? {
                return Ok(None);
            }
            let title = str_of(row, "title");
            let description = markdown_text(opt(row, "description").unwrap_or_default());
            let labels: Vec<String> = row
                .get("labels")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|l| l.as_str().map_or_else(|| js_string(l), str::to_owned))
                .collect();
            let body: Vec<String> = std::iter::once(description).chain(labels).collect();
            let project_id = opt(row, "projectId");
            Ok(Some(Described {
                kind,
                id: id.to_owned(),
                title: title.to_owned(),
                text: format!("{title}\n{}", body.join("\n")),
                body: body.join("\n"),
                url: resource_url(ws, project_id, "issues", id),
                project_id: project_id.map(str::to_owned),
                folder_id: opt(row, "folderId").map(str::to_owned),
                doc_id: None,
                revision: None,
                status: None,
                doc_type: None,
                updated_at: number(row, "updatedAt").unwrap_or(creation),
            }))
        }
        Kind::Board => {
            if truthy(row.get("archived")) || !ac.can(&Place::of(row), Feature::Boards, Level::View)? {
                return Ok(None);
            }
            let snapshot_at = number(row, "snapshotAt").unwrap_or_default();
            let range = Index::get(Table::BoardOps, "by_boardId")?.eq("boardId", id).gt("_creationTime", snapshot_at);
            let pending = crate::access::take(r.walk(&range, Order::Asc, None)?, MAX_BOARD_OPS + 1, |_| true);
            if pending.len() > MAX_BOARD_OPS {
                return Ok(None);
            }
            let operations = pending.iter().map(|op| str_of(op, "op").to_owned()).collect::<Vec<_>>();
            // A board whose text cannot be read (a legacy snapshot nested past what search reads, or a
            // pending change that makes it so) is still found by its name. Refusing it refused the whole
            // search: every untyped search reads the 100 newest boards. TS boardText still throws.
            let contents = board_text(str_of(row, "board"), &operations).unwrap_or_default();
            let title = str_of(row, "name");
            let project_id = opt(row, "projectId");
            Ok(Some(Described {
                kind,
                id: id.to_owned(),
                title: title.to_owned(),
                text: format!("{title}\n{contents}"),
                body: without_title(&contents, title),
                url: resource_url(ws, project_id, "boards", id),
                project_id: project_id.map(str::to_owned),
                folder_id: opt(row, "folderId").map(str::to_owned),
                doc_id: None,
                revision: None,
                status: None,
                doc_type: None,
                updated_at: creation,
            }))
        }
    }
}

/// TS: knowledge.ts:470 score. `text` is the hit's own.
fn score(hit: &Described, text: &Folded, words: &[String], now: f64) -> f64 {
    let mut value = match hit.kind {
        Kind::Doc => 3.0,
        Kind::Row => 2.0,
        Kind::Issue | Kind::Board => 1.0,
        Kind::Message => 0.0,
    };
    if matches_words(&hit.title, words) {
        value += 4.0;
    } else if words.iter().any(|w| matches_words(&hit.title, std::slice::from_ref(w))) {
        value += 1.0;
    }
    match hit.status.as_ref().and_then(Value::as_str) {
        Some("approved") => value += 3.0,
        Some("in_review" | "review_overdue") => value += 1.0,
        Some("superseded") => value -= 3.0,
        _ => {}
    }
    value + text.relevance(words) + (2.0 - (now - hit.updated_at) / (90.0 * 86_400_000.0)).max(0.0)
}

/// One pool: rows a search index ranks for the query, or the newest rows of an index, at most `take`.
enum Pool {
    Search(Table, &'static str, &'static str),
    Recent(Table, &'static str),
    /// Pages a search index ranks, or the newest, with these fields alone. Their words are most of what there is to
    /// read, and many turn out to be in another project, behind a table row, archived, or in an earlier pool as well.
    SearchPages(&'static str, &'static str, &'static [&'static str]),
    RecentPages(&'static [&'static str]),
}

/// All that is asked of a page found for a table row. Most are behind none, and `describe_row` reads one that is.
const ROW_PAGE: &[&str] = &["workspaceId", "databaseRowId"];

/// TS: knowledge.ts:485 searchCandidates' pools for one kind, with each pool's usual size.
fn pools(kind: Kind) -> Vec<(Pool, usize)> {
    use Pool::{Recent, RecentPages, Search, SearchPages};
    match kind {
        Kind::Row => vec![
            (Search(Table::DatabaseRows, "search_text", "searchText"), SEARCH_INDEX_TAKE),
            (SearchPages("search_markdown", "markdown", ROW_PAGE), SEARCH_INDEX_TAKE),
        ],
        Kind::Doc => vec![
            (SearchPages("search_title", "title", PAGE), SEARCH_INDEX_TAKE),
            (SearchPages("search_markdown", "markdown", PAGE), SEARCH_INDEX_TAKE),
            // Only pages longer than the engine indexes have a tail, so this pool is small.
            (SearchPages("search_tail", "searchTail", PAGE), SEARCH_INDEX_TAKE),
            (RecentPages(PAGE), RECENT_DOCS),
        ],
        Kind::Message => vec![(Search(Table::Messages, "search_body", "body"), SEARCH_INDEX_TAKE)],
        Kind::Issue => vec![
            (Search(Table::Issues, "search_title", "title"), SEARCH_INDEX_TAKE),
            (Recent(Table::Issues, "by_workspaceId"), RECENT_ISSUES),
        ],
        Kind::Board => vec![(Recent(Table::Boards, "by_workspaceId"), RECENT_BOARDS)],
    }
}

/// The rows of one pool, best or newest first, each read as it is asked for. Every row is in the member's
/// workspace, which the pool is filtered on: they are candidates, each described and checked before it counts.
fn pool_rows<'r>(
    r: &'r Read,
    viewer: &'r Viewer,
    pool: &Pool,
    ws: &str,
    q: &str,
) -> AppResult<(Table, Box<dyn Iterator<Item = Doc> + 'r>)> {
    Ok(match *pool {
        Pool::Search(table, name, field) => {
            let query = SearchIndex::get(table, name)?.search(field, q).eq("workspaceId", ws);
            (table, Box::new(r.search(&query)?.visible_rows(viewer, &in_workspace).map(Visible::into_inner)))
        }
        Pool::SearchPages(name, field, fields) => {
            let query = SearchIndex::get(Table::Docs, name)?.search(field, q).eq("workspaceId", ws);
            let pages = r.search_projected(&query, fields)?;
            (Table::Docs, Box::new(pages.visible_rows(viewer, &in_workspace).map(Visible::into_inner)))
        }
        Pool::RecentPages(fields) => {
            let pages = r.newest_pages(ws, SEARCH_WIDE_TAKE, fields)?;
            (Table::Docs, Box::new(pages.visible_rows(viewer, &in_workspace).map(Visible::into_inner)))
        }
        Pool::Recent(table, name) => {
            let range = Index::get(table, name)?.eq("workspaceId", ws);
            let walk = r.walk(&range, Order::Desc, None)?;
            (table, Box::new(walk.visible_rows(viewer, &in_workspace).map(Visible::into_inner)))
        }
    })
}

/// A candidate that matched and can be shown: only what ranking and paging need.
struct Ranked {
    kind: Kind,
    table: Table,
    row_id: String,
    score: f64,
    updated_at: f64,
}

/// The member's search, as knowledge.ts:598 searchFor answers it.
pub(crate) fn search_for(ctx: &Ctx, r: &Read, me: &Doc, a: &SearchArgs) -> AppResult<Visible<Value>> {
    let limit = page_size(a.pagination_opts.num_items)? as usize;
    let ws = str_of(me, "workspaceId");
    if a.workspace_id != ws {
        return Err(fail("not_found", "No such workspace"));
    }
    if a.project_id.is_none() && a.workspace != Some(true) {
        return Err(fail("bad_request", "Search a project, or pass workspace: true to search the whole workspace"));
    }
    if a.project_id.is_some() && a.workspace == Some(true) {
        return Err(fail("bad_request", "Search one project or the whole workspace, not both"));
    }
    let words = search_words(&a.q)?;
    if a.pagination_opts.end_cursor.as_deref().is_some_and(|c| !c.is_empty()) {
        return Err(fail("bad_request", "Knowledge search uses offset cursors; continue with cursor and numItems"));
    }
    let scope = json!(["search", ws, str_of(me, "_id"), a.q, a.project_id, a.kind.map(Kind::name)]).to_string();
    let offset = decode_cursor(a.pagination_opts.cursor.as_deref(), &scope, safe_count)?.unwrap_or(0);
    let viewer = viewer_for(me);
    if words.is_empty() {
        return Ok(shown_value(&viewer, me, json!({ "page": [], "isDone": true, "continueCursor": "" })));
    }
    let ac = crate::access::access(ctx, r, me);
    let cache = Cache::default();
    let now = now_ms();
    let mut hits: Vec<Ranked> = Vec::new();
    // Restricted matches can fill a pool, hiding readable older ones. When a kind's pools are full
    // and the page is still short, that kind is read again with the widest pools.
    let need = offset + limit;
    let mut unread = false;
    let mut truncated = false;
    let kinds: Vec<Kind> = match a.kind {
        Some(k) => vec![k],
        None => KINDS.to_vec(),
    };
    for kind in kinds {
        // A candidate is described once, however many pools return it; a hit is kept once.
        let mut examined: HashSet<String> = HashSet::new();
        let mut kept: HashSet<String> = HashSet::new();
        let mut wide = false;
        let mut reading = Vec::new();
        for (pool, base) in pools(kind) {
            let (table, rows) = pool_rows(r, &viewer, &pool, ws, &a.q)?;
            reading.push((table, rows, base));
        }
        loop {
            let mut full = false;
            for (table, rows, base) in &mut reading {
                // The wide pass goes on from where the first one stopped.
                let size = if wide { SEARCH_WIDE_TAKE - *base } else { *base };
                let mut read = 0;
                let mut ranked = |hit: Described, row_id: String| -> Option<Ranked> {
                    let text = Folded::new(&hit.text);
                    // A row can arrive through its own pool and through its page's pool: one hit.
                    (text.matches(&words) && kept.insert(hit.id.clone())).then(|| Ranked {
                        kind,
                        table: *table,
                        row_id,
                        score: score(&hit, &text, &words, now),
                        updated_at: hit.updated_at,
                    })
                };
                let mut pages: Vec<(usize, Described, String)> = Vec::new();
                for row in rows.by_ref().take(size) {
                    read += 1;
                    // A table's row and its page are one candidate.
                    let page_of = if kind == Kind::Row { opt(&row, "databaseRowId") } else { None };
                    let row_id = str_of(&row, "_id").to_owned();
                    if !examined.insert(page_of.unwrap_or(&row_id).to_owned()) {
                        continue;
                    }
                    if let Some(p) = &a.project_id {
                        if opt(&row, "projectId") != Some(p.as_str()) && kind != Kind::Message && kind != Kind::Row {
                            continue;
                        }
                    }
                    let hit = match kind {
                        Kind::Doc => describe_page(&ac, &row)?,
                        _ => describe(r, &ac, &cache, kind, &row)?,
                    };
                    let Some(hit) = hit else { continue };
                    if a.project_id.as_ref().is_some_and(|p| hit.project_id.as_ref() != Some(p)) {
                        continue;
                    }
                    match kind {
                        Kind::Doc => pages.push((read, hit, row_id)),
                        _ => hits.extend(ranked(hit, row_id)),
                    }
                }
                // The words of a page are read last, once it is one the member could be shown, and in the order the
                // pages lie in the store: what has to be read to reach one page is often the way to the next as well.
                pages.sort_unstable_by(|(.., x), (.., y)| x.cmp(y));
                let mut matched: Vec<(usize, Ranked)> = Vec::new();
                for (place, mut page, id) in pages {
                    page.say(&body_of(r, &id)?);
                    matched.extend(ranked(page, id).map(|hit| (place, hit)));
                }
                matched.sort_unstable_by_key(|(place, _)| *place);
                hits.extend(matched.into_iter().map(|(_, hit)| hit));
                full |= read >= size;
            }
            if full && wide {
                truncated = true;
            }
            if full && !wide && hits.len() >= need {
                unread = true;
            }
            if !full || wide || hits.len() >= need {
                break;
            }
            wide = true;
        }
    }
    // `y.score - x.score || y.updatedAt - x.updatedAt`, a stable sort.
    hits.sort_by(|x, y| {
        let by = |a: f64, b: f64| b.partial_cmp(&a).unwrap_or(std::cmp::Ordering::Equal);
        by(x.score, y.score).then_with(|| by(x.updated_at, y.updated_at))
    });
    if hits.len() > MAX_SEARCH_HITS {
        truncated = true;
    }
    hits.truncate(MAX_SEARCH_HITS);
    // Only the page is read in full: each of its hits is loaded and described again, in ranking order.
    let mut page: Vec<Visible<Value>> = Vec::new();
    for h in hits.iter().skip(offset).take(limit) {
        let Some(row) = r.get(h.table, &h.row_id)? else { continue };
        let Some(hit) = describe(r, &ac, &cache, h.kind, &row)? else { continue };
        let Some(row) = check(&viewer, row, &in_workspace) else { continue };
        let matches = |text: &str| words.iter().any(|w| matches_words(text, std::slice::from_ref(w)));
        let quoted = match hit.kind {
            Kind::Row | Kind::Board if !matches(&hit.body) => hit.text.as_str(),
            Kind::Doc if !matches(&hit.body) => row
                .get()
                .get("tags")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .find(|tag| matches(tag))
                .unwrap_or(&hit.body),
            _ => &hit.body,
        };
        let mut out = hit.shown();
        out.insert("snippet".into(), json!(snippet(quoted, &words)));
        let mut citation = Map::new();
        citation.insert("id".into(), json!(hit.id));
        citation.insert("url".into(), json!(hit.url));
        citation.insert("title".into(), json!(hit.title));
        if let Some(rev) = &hit.revision {
            citation.insert("revision".into(), rev.clone());
        }
        out.insert("citation".into(), Value::Object(citation));
        page.push(row.map(|_| Value::Object(out)));
    }
    let is_done = offset + limit >= hits.len() && (!unread || hits.len() >= MAX_SEARCH_HITS);
    let cursor = if is_done { String::new() } else { encode_cursor(&scope, &json!(offset + limit)) };
    Ok(Visible::from_rows(page)
        .flatten()
        .map(|page| json!({ "page": page, "isDone": is_done, "truncated": truncated, "continueCursor": cursor })))
}

/// A reply that shows no row: what the member asked for, with nothing of anyone else's in it.
fn shown_value(viewer: &Viewer, me: &Doc, v: Value) -> Visible<Value> {
    check(viewer, me.clone(), &in_workspace).map(|me| me.map(|_| v)).unwrap_or_else(Visible::empty)
}

/// TS: knowledge.ts:673 fetchFor: the full text of one search result, by `type:id` (a page's id
/// alone means the page).
pub(crate) fn fetch_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str) -> AppResult<Visible<Value>> {
    let (kind, raw) = match id.split_once(':') {
        // `split(':', 2)`: the part after a second colon is dropped.
        Some((k, rest)) => (k, rest.split(':').next().unwrap_or_default()),
        None => ("doc", id),
    };
    let kind = Kind::parse(kind);
    let table = kind.map(Kind::table);
    let row = match table {
        Some(t) if is_id_of(raw, t) => r.get(t, raw)?,
        _ => None,
    };
    let ac = crate::access::access(ctx, r, me);
    let hit = match (kind, &row) {
        (Some(kind), Some(row)) => describe(r, &ac, &Cache::default(), kind, row)?,
        _ => None,
    };
    let (Some(hit), Some(row)) = (hit, row) else {
        return Err(fail("not_found", "No such result, or it is not visible to you"));
    };
    let viewer = viewer_for(me);
    let Some(row) = check(&viewer, row, &in_workspace) else {
        return Err(fail("not_found", "No such result, or it is not visible to you"));
    };
    let mut out = hit.shown();
    // A page reads best as its Markdown, which keeps tables, lists and links intact.
    let text = if hit.kind == Kind::Doc {
        format!("# {}\n\n{}", hit.title, str_of(row.get(), "markdown"))
    } else {
        hit.text.clone()
    };
    out.insert("text".into(), json!(text));
    Ok(row.map(|_| Value::Object(out)))
}
