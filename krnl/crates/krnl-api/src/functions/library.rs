//! The library: pages, tables, canvases, app pages and files as kinds of one thing, in one list. A project's or a
//! whole workspace's, in the order the reader picks, a page at a time.
//!
//! The order comes from what each row's index already holds, so a workspace of thousands of pages is sorted without
//! reading one of them. Then rows are read from the reader's place on, each checked where it is filed, until the page
//! is full.

use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::hash::{BuildHasher, RandomState};
use std::sync::LazyLock;

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::knowledge::page_size;
use krnl_store::{Doc, Index, Order, PageAt, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, nullable, optional};
use super::js::{js_number, truthy};
use super::knowledge::search::{decode_cursor, encode_cursor, shown_status};
use super::knowledge::{DocType, Status};
use super::paging::PageOpts;
use super::{now_ms, str_of, Functions, Run};
use crate::access::{access, in_workspace, member_of, viewer_for, Access, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};

mod shape;
#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[("library:page", Run::Query(page))];

/// Rows read per call at most: a page costs bounded work even when the filters match little.
const ROWS_READ: usize = if cfg!(test) { 50 } else { 1000 };
/// Tables, canvases and app pages a workspace lists at most, each.
const OTHERS_MAX: usize = 2000;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Page,
    Table,
    Canvas,
    App,
    File,
}

impl Kind {
    const ALL: [Kind; 5] = [Kind::Page, Kind::Table, Kind::Canvas, Kind::App, Kind::File];

    fn name(self) -> &'static str {
        match self {
            Kind::Page => "page",
            Kind::Table => "table",
            Kind::Canvas => "canvas",
            Kind::App => "app",
            Kind::File => "file",
        }
    }

    fn table(self) -> Table {
        match self {
            Kind::Page => Table::Docs,
            Kind::Table => Table::Databases,
            Kind::Canvas => Table::Boards,
            Kind::App => Table::UiPages,
            Kind::File => Table::DocMedia,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Sort {
    /// What changed last comes first.
    #[default]
    Edited,
    /// What was made last comes first.
    Made,
    Name,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PageArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    pagination_opts: PageOpts,
    /// The kinds wanted. Left out: every kind, and of the files only those that are not pictures, which are part of
    /// the page they are in.
    #[serde(default, deserialize_with = "optional")]
    kinds: Option<Vec<Kind>>,
    #[serde(default, deserialize_with = "optional")]
    sort: Option<Sort>,
    /// A page's type and status. Asking for either leaves the other kinds out.
    #[serde(default, deserialize_with = "optional")]
    doc_type: Option<DocType>,
    #[serde(default, deserialize_with = "optional")]
    status: Option<Status>,
    #[serde(default, deserialize_with = "optional")]
    archived: Option<bool>,
    /// Left out (None), null for what is filed nowhere (Some(None)), or one folder.
    #[serde(default, deserialize_with = "nullable")]
    folder_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    folder_ids: Option<Vec<String>>,
    /// Whether each row says what a small picture of it would show (`shape.rs`).
    #[serde(default, deserialize_with = "optional")]
    pictures: Option<bool>,
}

/// One row's place in the order, read without the row.
struct Head {
    key: Key,
    kind: Kind,
    id: String,
}

/// What rows are put in order by: words for Name (none otherwise), then a time, newest first.
#[derive(Clone, Debug, PartialEq)]
struct Key {
    words: String,
    time: f64,
}

fn in_order(a: (&Key, &str), b: (&Key, &str)) -> Ordering {
    a.0.words
        .cmp(&b.0.words)
        .then(b.0.time.partial_cmp(&a.0.time).unwrap_or(Ordering::Equal))
        .then_with(|| b.1.cmp(a.1))
}

/// Where a call stopped. A name is private to those who may read the row, so a cursor only holds the place of a row this
/// reader was shown. When a call went on past that one and stopped among rows it did not show, the cursor also says which
/// of those it read last, by id, with a mark of its place that says nothing. If that row has moved or gone since, the next
/// call goes on from the last one shown and reads the others again: no row is missed or shown twice.
#[derive(Clone, Default)]
struct Stop {
    shown: Option<(Key, String)>,
    past: Option<(String, String)>,
}

impl Stop {
    fn of(v: &Value) -> Option<Stop> {
        let field = |v: &Value, key: &str| Some(v.get(key)?.as_str()?.to_owned());
        let shown = match v.get("shown")? {
            Value::Null => None,
            at => {
                let time = at.get("time")?.as_f64().filter(|t| t.is_finite())?;
                Some((Key { words: field(at, "words")?, time }, field(at, "id")?))
            }
        };
        let past = match v.get("past")? {
            Value::Null => None,
            at => Some((field(at, "id")?, field(at, "mark")?)),
        };
        Some(Stop { shown, past })
    }

    fn json(&self) -> Value {
        json!({
            "shown": self.shown.as_ref().map(|(k, id)| json!({ "words": k.words, "time": js_number(k.time), "id": id })),
            "past": self.past.as_ref().map(|(id, mark)| json!({ "id": id, "mark": mark })),
        })
    }

    /// How many of the rows are behind it.
    fn behind(&self, heads: &[Head]) -> usize {
        let past =
            self.past.as_ref().and_then(|(id, mark)| heads.iter().position(|h| h.id == *id && h.mark() == *mark));
        match (past, &self.shown) {
            (Some(at), _) => at + 1,
            (None, Some((key, id))) => {
                heads.partition_point(|h| in_order((&h.key, &h.id), (key, id)) != Ordering::Greater)
            }
            (None, None) => 0,
        }
    }
}

impl Head {
    /// Changes when the row's place does. Only this process can make one, so a name cannot be guessed from it.
    fn mark(&self) -> String {
        static MARKS: LazyLock<RandomState> = LazyLock::new(RandomState::new);
        format!("{:x}", MARKS.hash_one((&self.id, &self.key.words, self.key.time.to_bits())))
    }
}

fn number(d: &Doc, key: &str) -> f64 {
    d.get(key).and_then(Value::as_f64).unwrap_or_default()
}

fn text<'d>(d: &'d Doc, key: &str) -> Option<&'d str> {
    d.get(key).and_then(Value::as_str)
}

struct Listing<'a> {
    r: &'a Read<'a>,
    me: &'a Doc,
    ac: Access<'a>,
    a: &'a PageArgs,
    workspace: &'a str,
    /// When each table last changed and by whom. The order needs it, and then the row.
    changes: RefCell<HashMap<String, Option<(f64, String)>>>,
    /// Who the rows say changed them: a few people, over and over.
    people: RefCell<HashMap<String, Value>>,
}

impl Listing<'_> {
    fn sort(&self) -> Sort {
        self.a.sort.unwrap_or_default()
    }

    fn key(&self, name: &str, made: f64, edited: f64) -> Key {
        match self.sort() {
            Sort::Edited => Key { words: String::new(), time: edited },
            Sort::Made => Key { words: String::new(), time: made },
            Sort::Name => Key { words: name.trim().to_lowercase(), time: edited },
        }
    }

    /// Every page's place in the order, from an index alone. The pages behind database rows are left out.
    fn page_heads(&self) -> AppResult<Vec<Head>> {
        let status = self.a.status.map(|status| json!(status));
        let status = status.as_ref().and_then(Value::as_str);
        let pages = self.r.pages_in(self.workspace, self.a.project_id.as_deref(), status)?;
        let head = |p: PageAt| Head { key: self.key(&p.title, p.made, p.edited), kind: Kind::Page, id: p.id };
        Ok(pages.into_iter().map(head).collect())
    }

    /// The other kinds are few, and their rows can be large (a canvas holds every card), so only the fields an order
    /// needs are read of each.
    fn other_heads(&self, kind: Kind) -> AppResult<Vec<Head>> {
        const FIELDS: &[&str] = &[
            "_id",
            "_creationTime",
            "workspaceId",
            "projectId",
            "folderId",
            "name",
            "title",
            "updatedAt",
            "archived",
            "embeddedInDocId",
            "contentType",
            "removedAt",
        ];
        let index = match kind {
            Kind::Table | Kind::Canvas => "by_workspaceId_and_projectId",
            _ => "by_workspaceId",
        };
        let mut range = Index::get(kind.table(), index)?.eq("workspaceId", self.workspace);
        if let (Kind::Table | Kind::Canvas, Some(p)) = (kind, &self.a.project_id) {
            range = range.eq("projectId", p.as_str());
        }
        let archived = self.a.archived == Some(true);
        let every_file = self.a.kinds.is_some();
        let rows = self
            .r
            .walk_projected(&range, Order::Desc, FIELDS)?
            .filter(|d| {
                if kind == Kind::File {
                    let picture = text(d, "contentType").is_some_and(|t| t.starts_with("image/"));
                    return !archived && !truthy(d.get("removedAt")) && (every_file || !picture);
                }
                truthy(d.get("archived")) == archived
                    // An app page inside a page is read there.
                    && !truthy(d.get("embeddedInDocId"))
            })
            .visible_take(&viewer_for(self.me), &in_workspace, OTHERS_MAX);
        rows.into_iter()
            .map(|row| {
                let d = row.get();
                let made = number(d, "_creationTime");
                let edited = if kind == Kind::Table {
                    self.last_change(str_of(d, "_id"))?.map_or(made, |(at, _)| at.max(made))
                } else {
                    d.get("updatedAt").and_then(Value::as_f64).unwrap_or(made)
                };
                let name = text(d, "name").or_else(|| text(d, "title")).unwrap_or_default();
                Ok(Head { key: self.key(name, made, edited), kind, id: str_of(d, "_id").to_owned() })
            })
            .collect()
    }

    /// When a table last changed and who changed it: its newest change of a value.
    fn last_change(&self, database: &str) -> AppResult<Option<(f64, String)>> {
        if let Some(known) = self.changes.borrow().get(database) {
            return Ok(known.clone());
        }
        let range = Index::get(Table::DatabaseChanges, "by_databaseId")?.eq("databaseId", database);
        let newest = self
            .r
            .walk_projected_batch(&range, Order::Desc, &["workspaceId", "at", "by"], None, 1)?
            .visible_take(&viewer_for(self.me), &in_workspace, 1);
        let change = newest.first().map(|c| (number(c.get(), "at"), str_of(c.get(), "by").to_owned()));
        self.changes.borrow_mut().insert(database.to_owned(), change.clone());
        Ok(change)
    }

    fn person(&self, id: &str) -> AppResult<Value> {
        if let Some(known) = self.people.borrow().get(id) {
            return Ok(known.clone());
        }
        let who = self.r.get(Table::Members, id)?;
        let person = json!({
            "id": id,
            "name": who.as_ref().and_then(|m| text(m, "name")).unwrap_or("Someone"),
            "kind": who.as_ref().and_then(|m| text(m, "kind")).unwrap_or("human"),
        });
        self.people.borrow_mut().insert(id.to_owned(), person.clone());
        Ok(person)
    }

    fn heads(&self) -> AppResult<Vec<Head>> {
        let wanted: &[Kind] = match &self.a.kinds {
            // Only a page has a type or a status.
            _ if self.a.doc_type.is_some() || self.a.status.is_some() => &[Kind::Page],
            Some(kinds) => kinds,
            None => &Kind::ALL,
        };
        let mut out = Vec::new();
        for kind in Kind::ALL.into_iter().filter(|k| wanted.contains(k)) {
            out.extend(if kind == Kind::Page { self.page_heads()? } else { self.other_heads(kind)? });
        }
        out.sort_unstable_by(|a, b| in_order((&a.key, &a.id), (&b.key, &b.id)));
        Ok(out)
    }

    /// Nothing was asked for but the list itself. Decisions have a list of their own (`decisions:list`), so they are left out
    /// of this one until a filter, a folder or the archive asks for them.
    fn everything(&self) -> bool {
        let a = self.a;
        a.kinds.is_none()
            && a.doc_type.is_none()
            && a.status.is_none()
            && a.archived != Some(true)
            && a.folder_ids.is_none()
            && !matches!(a.folder_id, Some(Some(_)))
    }

    fn filed(&self, place: &Place) -> bool {
        if self.a.project_id.is_some() && place.project_id != self.a.project_id {
            return false;
        }
        let at = place.folder_id.as_deref();
        self.a.folder_id.as_ref().is_none_or(|want| at == want.as_deref())
            && self.a.folder_ids.as_ref().is_none_or(|ids| at.is_some_and(|f| ids.iter().any(|id| id == f)))
    }

    /// One row as the list shows it, or nothing when it is filtered out, gone or not this member's to see.
    fn row(&self, head: &Head) -> AppResult<Option<Visible<Value>>> {
        // A page's words stay where they are: the list has no use for them.
        let (doc, lines) = match head.kind {
            Kind::Page => self.r.page_head(&head.id)?.unzip(),
            kind => (self.r.get(kind.table(), &head.id)?, None),
        };
        let Some(doc) = doc else { return Ok(None) };
        let archived = self.a.archived == Some(true);
        let mut out = json!({ "kind": head.kind.name(), "id": head.id, "madeAt": doc["_creationTime"] });
        let mut by = text(&doc, "updatedBy").unwrap_or_else(|| str_of(&doc, "createdBy")).to_owned();
        let mut edited = doc.get("updatedAt").cloned().unwrap_or_else(|| doc["_creationTime"].clone());
        let (place, feature) = match head.kind {
            Kind::Page => {
                let kind = text(&doc, "docType").unwrap_or("note");
                let status = text(&doc, "status").unwrap_or("draft");
                if truthy(doc.get("archived")) != archived
                    || truthy(doc.get("databaseTemplateId"))
                    || self.a.doc_type.is_some_and(|want| json!(want) != kind)
                    || self.a.status.is_some_and(|want| json!(want) != status)
                    || (kind == "decision" && self.everything())
                {
                    return Ok(None);
                }
                out["docType"] = json!(kind);
                out["status"] = shown_status(&doc, now_ms());
                out["revision"] = doc.get("revision").cloned().unwrap_or(json!(0));
                (self.ac.list_place(&doc, None)?, Feature::Docs)
            }
            Kind::Table => {
                out["count"] = doc.get("rowCount").cloned().unwrap_or(json!(0));
                if let Some((at, who)) = self.last_change(&head.id)? {
                    if at > number(&doc, "_creationTime") {
                        (edited, by) = (js_number(at), who);
                    }
                }
                (Place::of(&doc), Feature::Docs)
            }
            Kind::Canvas => (Place::of(&doc), Feature::Boards),
            Kind::App => {
                out["version"] = doc["version"].clone();
                match super::ui_pages::page_place(&self.ac, self.r, self.me, &doc)? {
                    Some(place) => (place, Feature::Docs),
                    None => return Ok(None),
                }
            }
            Kind::File => {
                // A file is wherever its page is, and goes with it.
                let Some((page, _)) = self.r.page_head(str_of(&doc, "docId"))? else { return Ok(None) };
                if truthy(page.get("archived")) || truthy(page.get("databaseTemplateId")) {
                    return Ok(None);
                }
                out["fileId"] = doc["storageId"].clone();
                out["contentType"] = doc["contentType"].clone();
                out["size"] = doc["size"].clone();
                out["page"] = json!({ "id": page["_id"], "title": page["title"] });
                (self.ac.list_place(&page, None)?, Feature::Docs)
            }
        };
        if !self.filed(&place) || !self.ac.can(&place, feature, Level::View)? {
            return Ok(None);
        }
        // A person who can see the row can see what it is under: a page is filed where its top page is.
        if let (Kind::Page, Some(parent)) = (head.kind, text(&doc, "parentId")) {
            if let Some((parent, _)) = self.r.page_head(parent)? {
                out["page"] = json!({ "id": parent["_id"], "title": parent["title"] });
            }
        }
        out["title"] = doc.get("title").or_else(|| doc.get("name")).cloned().unwrap_or(json!(""));
        out["editedAt"] = edited;
        for (field, value) in [
            ("projectId", place.project_id.map(Value::from)),
            ("folderId", place.folder_id.map(Value::from)),
            ("icon", doc.get("icon").cloned()),
            ("pinned", doc.get("pinned").filter(|p| truthy(Some(p))).cloned()),
        ] {
            if let Some(value) = value {
                out[field] = value;
            }
        }
        out["by"] = self.person(&by)?;
        if self.a.pictures == Some(true) {
            self.picture(head.kind, &doc, lines, &mut out)?;
        }
        Ok(check(&viewer_for(self.me), doc, &in_workspace).map(|row| row.map(|_| out)))
    }

    fn picture(&self, kind: Kind, doc: &Doc, lines: Option<Value>, out: &mut Value) -> AppResult<()> {
        out["shape"] = match kind {
            Kind::Page => lines.unwrap_or_default(),
            Kind::Table => shape::table(self.r, self.me, doc)?,
            Kind::Canvas => {
                let (cards, shape) = shape::canvas(doc);
                out["count"] = json!(cards);
                shape
            }
            // An app is known by its cover: its colour, its drawing, and what its headline asks.
            Kind::App => {
                let spec = doc.get("spec").and_then(Value::as_object);
                for field in ["cover", "locale"] {
                    if let Some(value) = spec.and_then(|spec| spec.get(field)) {
                        out[field] = value.clone();
                    }
                }
                return Ok(());
            }
            Kind::File => return Ok(()),
        };
        Ok(())
    }
}

fn page(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: PageArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(id) = &a.project_id {
        id_arg(id, Table::Projects, "projectId")?;
    }
    let limit = page_size(a.pagination_opts.num_items)? as usize;
    if a.folder_ids.as_ref().is_some_and(|f| f.len() > 2000) {
        return Err(AppError::app("bad_request", "Too many folder filters"));
    }
    let nothing = || Visible::empty().map(|_: ()| json!({ "page": [], "isDone": true, "continueCursor": "" }));
    let Some(me) = member_of(ctx, r, &a.workspace_id)? else { return Ok(nothing()) };
    // A cursor is a place in one order. The filters do not move anything, so a cursor outlives them.
    let scope = json!(["library", a.workspace_id, a.sort.unwrap_or_default() as u8]).to_string();
    let from = decode_cursor(a.pagination_opts.cursor.as_deref(), &scope, Stop::of)?.unwrap_or_default();
    let to = decode_cursor(a.pagination_opts.end_cursor.as_deref(), &scope, Stop::of)?;
    let (changes, people) = Default::default();
    let list = Listing { r, me: &me, ac: access(ctx, r, &me), a: &a, workspace: &a.workspace_id, changes, people };
    let heads = list.heads()?;
    let start = from.behind(&heads);
    let end = to.map(|to| to.behind(&heads));
    let mut out: Vec<Visible<Value>> = Vec::new();
    let mut stop = from;
    let mut done = true;
    for (at, head) in heads.iter().enumerate().skip(start) {
        // A page the reader has gone past keeps its end, however many rows have come into it since.
        let full = match end {
            Some(end) => at >= end,
            None => out.len() == limit || at - start == ROWS_READ,
        };
        if full {
            done = false;
            break;
        }
        match list.row(head)? {
            Some(row) => {
                stop = Stop { shown: Some((head.key.clone(), head.id.clone())), past: None };
                out.push(row);
            }
            None => stop.past = Some((head.id.clone(), head.mark())),
        }
    }
    let cursor = match (done, &a.pagination_opts.end_cursor) {
        (true, _) => String::new(),
        (false, Some(end)) => end.clone(),
        (false, None) => encode_cursor(&scope, &stop.json()),
    };
    Ok(Visible::from_rows(out).flatten().map(|page| json!({ "page": page, "isDone": done, "continueCursor": cursor })))
}
