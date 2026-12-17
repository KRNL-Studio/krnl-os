//! hub/convex/docs.ts: pages, their placement, revision history and human write actions.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::without_derived_link_props;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::args::{args, id_arg, nullable, optional};
use super::database_relations::random_uuid;
use super::database_shared::js_string;
use super::databases::{database_for, title_property, update_for, RowEdit};
use super::js::{js_len, js_number, js_number_text, js_slice, js_trim, truthy};
use super::prosemirror::{document_access, take_rows, unique_row, DocumentCaller};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, current_members, directory_of, folders_of, in_workspace, member_of, require_member,
    viewer_for, visible_folder, Feature, Level, Place, UNRESOLVED,
};
use crate::rpc::{ActionCtx, Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("docs:list", Run::Query(list)),
    ("docs:mentionable", Run::Query(mentionable)),
    ("docs:get", Run::Query(get)),
    ("docs:create", Run::Mutation(create)),
    ("docs:update", Run::Mutation(update)),
    ("docs:revisions", Run::Query(revisions)),
    ("docs:revision", Run::Query(revision)),
    ("docs:write", Run::Action(write)),
    ("docs:restore", Run::Action(restore)),
];

const ICON_MAX: usize = 32;
const MAX_ARCHIVED_SUBPAGES: usize = 1000;

// TS: hub/convex/docs.ts:33 excerpt
fn excerpt(md: &str) -> String {
    let mut text = String::new();
    let mut gap = false;
    for c in md.chars() {
        let c = if "#>*_`[]()!-".contains(c) { ' ' } else { c };
        // JavaScript's \s counts U+FEFF and leaves U+0085 alone.
        if krnl_docs::js::is_js_space(c) {
            gap = true;
        } else {
            if gap {
                text.push(' ');
            }
            text.push(c);
            gap = false;
        }
    }
    if gap {
        text.push(' ');
    }
    js_slice(js_trim(&text), 160).to_owned()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    archived: Option<bool>,
}

// TS: hub/convex/docs.ts:42 list
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: ListArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(id) = &a.project_id {
        id_arg(id, Table::Projects, "projectId")?;
    }
    let Some(me) = member_of(ctx, r, &a.workspace_id)? else { return Ok(Visible::empty()) };
    let ac = access(ctx, r, &me);
    let perms = ac.perms(a.project_id.as_deref())?;
    if perms.docs < Level::View {
        return Ok(Visible::empty());
    }
    let range = Index::get(Table::Docs, "by_workspaceId_and_projectId")?
        .eq("workspaceId", a.workspace_id)
        .eq("projectId", a.project_id.map(Value::from).unwrap_or(Value::Null));
    let archived = a.archived.unwrap_or(false);
    let by_id = RefCell::new(HashMap::new());
    let placed = RefCell::new(HashMap::new());
    let failed = RefCell::new(None);
    let walk = r
        .walk(&range, Order::Desc, None)?
        .filter(|d| {
            !d.contains_key("databaseRowId")
                && !d.contains_key("databaseTemplateId")
                && d.get("archived") == Some(&json!(archived))
        })
        .take_while(|_| failed.borrow().is_none());
    let keep = |v: &Viewer, d: &Doc| {
        if !in_workspace(v, d) {
            return false;
        }
        let allowed = (|| {
            by_id.borrow_mut().insert(str_of(d, "_id").to_owned(), d.clone());
            let place = ac.list_place(d, Some(&by_id.borrow()))?;
            placed.borrow_mut().insert(str_of(d, "_id").to_owned(), place.folder_id.clone());
            ac.open(place.folder_id.as_deref())
        })();
        allowed.unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            false
        })
    };
    let (rows, _) = super::scan::take_visible(walk, &viewer_for(&me), 1000, &keep, None);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let placed = placed.into_inner();
    let mut names = HashMap::new();
    let mut out = Vec::new();
    for d in rows {
        let by = str_of(d.get(), "updatedBy");
        if !names.contains_key(by) {
            names.insert(by.to_owned(), r.get(Table::Members, by)?);
        }
        let m = names.get(by).and_then(Option::as_ref);
        let updated_by = json!({
            "name": m.and_then(|m| m.get("name")).filter(|v| !v.is_null()).cloned().unwrap_or(json!("Someone")),
            "kind": m.and_then(|m| m.get("kind")).filter(|v| !v.is_null()).cloned().unwrap_or(json!("human")),
        });
        out.push(d.map(|d| {
            let mut row = fields(json!({
                "_id": d["_id"], "_creationTime": d["_creationTime"], "title": d["title"],
                "updatedAt": d["updatedAt"], "updatedBy": updated_by, "createdBy": d["createdBy"],
                "excerpt": excerpt(str_of(&d, "markdown")),
            }));
            for name in ["projectId", "parentId", "icon"] {
                if let Some(v) = d.get(name) {
                    row.insert(name.into(), v.clone());
                }
            }
            if let Some(Some(folder)) = placed.get(str_of(&d, "_id")) {
                if folder != UNRESOLVED {
                    row.insert("folderId".into(), json!(folder));
                }
            }
            Value::Object(row)
        }));
    }
    // Rust's sort_by is stable, as JavaScript's Array.sort is.
    out.sort_by(|a, b| {
        b.get()["updatedAt"]
            .as_f64()
            .unwrap_or(f64::NAN)
            .partial_cmp(&a.get()["updatedAt"].as_f64().unwrap_or(f64::NAN))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(Visible::from_rows(out).flatten().map(|docs| json!({ "docs": docs, "canEdit": perms.docs >= Level::Edit })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocIdArgs {
    doc_id: String,
}

// TS: hub/convex/docs.ts:96 mentionable
fn mentionable(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DocIdArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let empty = || Visible::empty().map(|_: Value| json!([]));
    let Some(doc) = r.get(Table::Docs, &a.doc_id)? else { return Ok(empty()) };
    let Some(me) = member_of(ctx, r, str_of(&doc, "workspaceId"))? else { return Ok(empty()) };
    let ac = access(ctx, r, &me);
    let place = ac.list_place(&doc, None)?;
    if ac.at(&place)?.docs < Level::Edit {
        return Ok(empty());
    }
    let sees = directory_of(ctx, r, &me)?;
    let folders = folders_of(ctx, r, str_of(&doc, "workspaceId"))?;
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        let failed = RefCell::new(None);
        let keep = |v: &Viewer, m: &Doc| {
            if !in_workspace(v, m) {
                return false;
            }
            let allowed = (|| {
                Ok(sees.as_ref().map(|s| s.sees(ctx, r, m)).transpose()?.unwrap_or(true)
                    && super::doc_mentions::reads_on_own(ctx, r, &folders, m, &place)?)
            })();
            allowed.unwrap_or_else(|e| {
                *failed.borrow_mut() = Some(e);
                false
            })
        };
        let walk =
            current_members(r, str_of(&doc, "workspaceId"), kind, false)?.take_while(|_| failed.borrow().is_none());
        let (rows, _) = super::scan::take_visible(walk, &viewer_for(&me), 500, &keep, None);
        if let Some(e) = failed.into_inner() {
            return Err(e);
        }
        for m in rows {
            let user =
                if truthy(m.get().get("userId")) { r.get(Table::Users, str_of(m.get(), "userId"))? } else { None };
            out.push(m.map(|m| {
                let mut row = json!({ "id": m["_id"], "name": m["name"], "kind": kind });
                if let Some(avatar) = user.as_ref().and_then(|u| u.get("avatarUrl")) {
                    row["avatarUrl"] = avatar.clone();
                }
                row
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

// TS: hub/convex/docs.ts:128 get
fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DocIdArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let Some(mut doc) = r.get(Table::Docs, &a.doc_id)? else { return Ok(Visible::empty()) };
    let Some(me) = member_of(ctx, r, str_of(&doc, "workspaceId"))? else { return Ok(Visible::empty()) };
    let ac = access(ctx, r, &me);
    let p = ac.at(&ac.doc_place(&doc, None)?)?;
    if p.docs < Level::View {
        return Ok(Visible::empty());
    }
    super::knowledge::project_doc_successor(r, &ac, &me, &mut doc)?;
    let Some(doc) = check(&viewer_for(&me), doc, &in_workspace) else { return Ok(Visible::empty()) };
    Ok(doc.map(|mut doc| {
        if let Some(blocks) = doc.get("blocks").and_then(Value::as_array) {
            let blocks = without_derived_link_props(blocks);
            doc.insert("blocks".into(), json!(blocks));
        }
        json!({ "doc": doc, "canEdit": p.docs >= Level::Edit, "canComment": p.docs >= Level::Comment })
    }))
}

#[derive(Default)]
pub(crate) struct CreateDocArgs {
    pub project_id: Option<String>,
    pub parent_id: Option<String>,
    pub folder_id: Option<String>,
    pub title: Option<String>,
    pub markdown: Option<String>,
    pub icon: Option<String>,
}

// TS: hub/convex/docs.ts:144 createDoc
pub(crate) fn create_doc(ctx: &Ctx, w: &Write, me: &Doc, a: CreateDocArgs, seed: bool) -> AppResult<String> {
    if let Some(project_id) = &a.project_id {
        let project = w.get(Table::Projects, project_id)?;
        if !project.is_some_and(|p| p.get("workspaceId") == me.get("workspaceId")) {
            return Err(AppError::app("not_found", "No such project"));
        }
    }
    let ac = access(ctx, w, me);
    let mut folder_id = if a.parent_id.is_some() { None } else { a.folder_id };
    let mut parent_root = None;
    if let Some(folder) = &folder_id {
        let Some(project) = &a.project_id else {
            return Err(AppError::app("bad_request", "Only things in a project go in its folders"));
        };
        visible_folder(&ac, folder, Some(project))?;
    }
    if let Some(parent_id) = &a.parent_id {
        let parent = w
            .get(Table::Docs, parent_id)?
            .filter(|p| {
                !truthy(p.get("archived"))
                    && p.get("workspaceId") == me.get("workspaceId")
                    && p.get("projectId").and_then(Value::as_str) == a.project_id.as_deref()
            })
            .ok_or_else(|| AppError::app("bad_request", "That parent page is elsewhere or archived"))?;
        if truthy(parent.get("databaseRowId")) || truthy(parent.get("databaseTemplateId")) {
            return Err(AppError::app("bad_request", "A database page cannot have child pages"));
        }
        let mut seen = HashSet::new();
        let mut ancestor = parent.clone();
        for depth in 1.. {
            let id = str_of(&ancestor, "_id");
            if depth >= 32 || seen.contains(id) {
                return Err(AppError::app("bad_request", "Document nesting limit or ancestor cycle"));
            }
            if truthy(ancestor.get("archived"))
                || ancestor.get("workspaceId") != me.get("workspaceId")
                || ancestor.get("projectId").and_then(Value::as_str) != a.project_id.as_deref()
            {
                return Err(AppError::app("bad_request", "Invalid document ancestor"));
            }
            seen.insert(id.to_owned());
            if !truthy(ancestor.get("parentId")) {
                break;
            }
            ancestor = w
                .get(Table::Docs, str_of(&ancestor, "parentId"))?
                .ok_or_else(|| AppError::app("bad_request", "Missing document ancestor"))?;
        }
        let place = ac.doc_place(&parent, None)?;
        (folder_id, parent_root) = (place.folder_id, place.row_id);
    }
    assert_can_at(
        ctx,
        w,
        me,
        &Place { project_id: a.project_id.clone(), folder_id: folder_id.clone(), row_id: parent_root },
        Feature::Docs,
        Level::Edit,
        "page",
    )?;
    let title = js_slice(js_trim(a.title.as_deref().unwrap_or("")), 200);
    let mut row = fields(json!({
        "workspaceId": me["workspaceId"], "title": if title.is_empty() { "Untitled" } else { title },
        "markdown": a.markdown.as_deref().unwrap_or(""), "createdBy": me["_id"], "updatedBy": me["_id"],
        "updatedAt": js_number(now_ms()), "archived": false,
    }));
    if let Some(project) = a.project_id {
        row.insert("projectId".into(), json!(project));
    }
    if let Some(parent) = a.parent_id {
        row.insert("parentId".into(), json!(parent));
    } else if let Some(folder) = folder_id {
        row.insert("folderId".into(), json!(folder));
    }
    if let Some(icon) = a.icon {
        row.insert("icon".into(), json!(icon));
    }
    let id = w.insert(Table::Docs, row)?;
    if seed {
        let mut seed_args = json!({ "docId": id });
        if let Some(markdown) = a.markdown {
            seed_args["markdown"] = json!(markdown);
        }
        crate::scheduler::run_after(w, 0.0, "docsNode:seed", seed_args)?;
    }
    Ok(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    parent_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    title: Option<String>,
}

// TS: hub/convex/docs.ts:207 create
fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: CreateArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(id) = &a.project_id {
        id_arg(id, Table::Projects, "projectId")?;
    }
    if let Some(id) = &a.parent_id {
        id_arg(id, Table::Docs, "parentId")?;
    }
    if let Some(id) = &a.folder_id {
        id_arg(id, Table::Folders, "folderId")?;
    }
    let me = require_member(ctx, w, &a.workspace_id)?;
    Ok(json!(create_doc(
        ctx,
        w,
        &me,
        CreateDocArgs {
            project_id: a.project_id,
            parent_id: a.parent_id,
            folder_id: a.folder_id,
            title: a.title,
            ..Default::default()
        },
        true
    )?))
}

// TS: hub/convex/docs.ts:230 archiveSubpages
fn archive_subpages(w: &Write, root: &Doc, archived: bool) -> AppResult<()> {
    let root_id = str_of(root, "_id");
    let mut queue = VecDeque::from([root_id.to_owned()]);
    let seen = RefCell::new(HashSet::from([root_id.to_owned()]));
    let mut changed = Vec::new();
    while let Some(parent) = queue.pop_front() {
        let range = Index::get(Table::Docs, "by_parentId")?.eq("parentId", parent);
        let keep = |_: &Viewer, child: &Doc| {
            let id = str_of(child, "_id");
            if seen.borrow().contains(id) || child.get("workspaceId") != root.get("workspaceId") {
                return false;
            }
            seen.borrow_mut().insert(id.to_owned());
            let along = child.get("archivedWith").and_then(Value::as_str) == Some(root_id)
                || (truthy(root.get("archivedWith")) && child.get("archivedWith") == root.get("archivedWith"));
            if archived {
                !truthy(child.get("archived"))
            } else {
                along
            }
        };
        let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
        let (children, _) = super::scan::take_visible(
            w.walk(&range, Order::Asc, None)?,
            &anyone,
            MAX_ARCHIVED_SUBPAGES + 1,
            &keep,
            None,
        );
        for child in children {
            let id = str_of(child.get(), "_id").to_owned();
            changed.push(id.clone());
            if changed.len() > MAX_ARCHIVED_SUBPAGES {
                return Err(AppError::app(
                    "bad_request",
                    format!("A page with more than {MAX_ARCHIVED_SUBPAGES} subpages cannot be archived at once"),
                ));
            }
            queue.push_back(id);
        }
    }
    for id in changed {
        w.patch(
            Table::Docs,
            &id,
            fields(
                json!({ "archived": archived, "archivedWith": if archived { json!(root_id) } else { Value::Null } }),
            ),
        )?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Font {
    Default,
    Sans,
    Serif,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DocChange {
    #[serde(default, deserialize_with = "optional")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    pub archived: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    pub font: Option<Font>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    doc_id: String,
    #[serde(flatten)]
    change: DocChange,
}

// TS: hub/convex/docs.ts:256 update
fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: UpdateArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let doc = w.get(Table::Docs, &a.doc_id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?;
    update_doc(ctx, w, &require_member(ctx, w, str_of(&doc, "workspaceId"))?, &doc, a.change)?;
    Ok(Value::Null)
}

// TS: hub/convex/docs.ts patchDocTitle.
pub(super) fn patch_doc_title(w: &Write, id: &str, mut patch: Doc) -> AppResult<()> {
    if let Some(title) = patch.get("title") {
        if let Some(doc) = w.get(Table::Docs, id)? {
            if doc.get("title") != Some(title) {
                let version = doc.get("metadataVersion").and_then(Value::as_f64).unwrap_or(0.0);
                patch.insert("metadataVersion".into(), js_number(version + 1.0));
            }
        }
    }
    w.patch(Table::Docs, id, patch)?;
    Ok(())
}

// TS: hub/convex/docs.ts:275 updateDoc
pub(crate) fn update_doc(ctx: &Ctx, w: &Write, me: &Doc, doc: &Doc, mut change: DocChange) -> AppResult<()> {
    let doc_id = str_of(doc, "_id");
    assert_can_at(ctx, w, me, &access(ctx, w, me).doc_place(doc, None)?, Feature::Docs, Level::Edit, "doc")?;
    if truthy(doc.get("databaseTemplateId")) && (change.title.is_some() || change.archived.is_some()) {
        return Err(AppError::app("bad_request", "Use template settings"));
    }
    // A database row's page renames and archives its row, which writes both to the page.
    if truthy(doc.get("databaseRowId")) && (change.title.is_some() || change.archived.is_some()) {
        let row = w
            .get(Table::DatabaseRows, str_of(doc, "databaseRowId"))?
            .ok_or_else(|| AppError::app("not_found", "No such row"))?;
        let database = Value::Object(database_for(ctx, w, me, str_of(&row, "databaseId"), Level::Edit)?);
        let property = title_property(&database);
        if property.is_null() {
            return Err(AppError::Internal(anyhow::anyhow!("a database without a title property")));
        }
        let mut values = json!({});
        if let Some(title) = &change.title {
            let title = js_slice(js_trim(title), 2000);
            values[js_string(property.get("id"))] = json!(if title.is_empty() { "Untitled" } else { title });
        }
        let edit = RowEdit { archived: change.archived, ..RowEdit::default() };
        update_for(ctx, w, me, &database, str_of(&row, "_id"), &values, &random_uuid(), edit)?;
        change.title = None;
        change.archived = None;
    }
    let mut patch = fields(json!({ "updatedAt": js_number(now_ms()), "updatedBy": me["_id"] }));
    if let Some(title) = &change.title {
        let title = js_slice(js_trim(title), 200);
        let title = if title.is_empty() { "Untitled" } else { title };
        patch.insert("title".into(), json!(title));
        if Some(title) != doc.get("title").and_then(Value::as_str) {
            patch.extend(fields(json!({ "sourceRevision": null, "sourceBaseVersion": null })));
        }
    }
    if let Some(Some(icon)) = &change.icon {
        if js_len(icon) > ICON_MAX {
            return Err(AppError::app("bad_request", format!("An icon is at most {ICON_MAX} characters")));
        }
    }
    if let Some(icon) = change.icon {
        patch.insert("icon".into(), json!(icon));
    }
    if let Some(archived) = change.archived {
        patch.insert("archived".into(), json!(archived));
        if doc.get("archived") != Some(&json!(archived)) {
            archive_subpages(w, doc, archived)?;
            if !archived {
                patch.insert("archivedWith".into(), Value::Null);
                let parent =
                    if truthy(doc.get("parentId")) { w.get(Table::Docs, str_of(doc, "parentId"))? } else { None };
                if truthy(doc.get("parentId")) && parent.as_ref().is_none_or(|p| truthy(p.get("archived"))) {
                    let place = parent.as_ref().map(|p| access(ctx, w, me).doc_place(p, None)).transpose()?;
                    patch.insert("parentId".into(), Value::Null);
                    patch.insert(
                        "folderId".into(),
                        json!(place.and_then(|p| p.folder_id).filter(|id| id != UNRESOLVED)),
                    );
                }
            }
        }
    }
    if let Some(font) = change.font {
        patch.insert(
            "font".into(),
            match font {
                Font::Default => Value::Null,
                Font::Sans => json!("sans"),
                Font::Serif => json!("serif"),
            },
        );
    }
    let changed_title = patch.get("title").is_some_and(|title| Some(title) != doc.get("title"));
    let changed_icon = patch.get("icon").is_some_and(|icon| icon.as_str() != doc.get("icon").and_then(Value::as_str));
    if changed_title || changed_icon {
        let version = doc.get("metadataVersion").and_then(Value::as_f64).unwrap_or(0.0);
        patch.insert("metadataVersion".into(), js_number(version + 1.0));
    }
    w.patch(Table::Docs, doc_id, patch)?;
    Ok(())
}

// TS: hub/convex/lib/revisions.ts:23 revisionContent
fn revision_content(mut row: Doc) -> AppResult<Doc> {
    let markdown =
        krnl_docs::revisions::revision_content(row.get("markdown").and_then(Value::as_str), row.get("blocks"))?;
    row.insert("markdown".into(), json!(markdown));
    Ok(row)
}

// TS: hub/convex/docs.ts:325 revisions
fn revisions(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DocIdArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let allowed = document_access(ctx, r, &a.doc_id, false, &DocumentCaller::default(), None)?;
    let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", a.doc_id);
    let viewer = viewer_for(&allowed.me);
    let mut out = Vec::new();
    for row in take_rows(r.walk(&range, Order::Desc, None)?, 100) {
        if let Some(row) = check(&viewer, row, &in_workspace) {
            let content = revision_content(row.get().clone())?;
            out.push(row.map(|_| Value::Object(content)));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevisionArgs {
    doc_id: String,
    revision: f64,
}

// TS: hub/convex/docs.ts:339 revision
fn revision(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: RevisionArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let allowed = document_access(ctx, r, &a.doc_id, false, &DocumentCaller::default(), None)?;
    let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?
        .eq("docId", a.doc_id)
        .eq("revision", js_number(a.revision));
    let Some(row) = unique_row(r, &range)? else { return Ok(Visible::empty()) };
    let Some(row) = check(&viewer_for(&allowed.me), row, &in_workspace) else { return Ok(Visible::empty()) };
    let content = revision_content(row.get().clone())?;
    Ok(row.map(|_| Value::Object(content)))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteArgs {
    doc_id: String,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    markdown: Option<String>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    blocks: Option<Vec<Value>>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    mode: Option<super::docs_node::Mode>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    expected_revision: Option<f64>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    base_version: Option<f64>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

// TS: hub/convex/docs.ts:358 write
fn write(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let mut a: WriteArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    a.reason = Some(a.reason.unwrap_or_else(|| "human write".into()));
    super::docs_node::write_document(ctx, serde_json::to_value(a)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreArgs {
    doc_id: String,
    revision: f64,
    #[serde(default, deserialize_with = "optional")]
    expected_revision: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    base_version: Option<f64>,
}

/// A revision with a table too large to lay out as a page (DECISIONS.md, 16 Dec 2026) cannot be restored
/// as it is, and it cannot be edited to make the table smaller either. Nothing is written.
pub(crate) fn revision_refusal(title: impl FnOnce() -> String, input: &Value, error: AppError) -> AppError {
    if !super::docs_node::refused_for_oversized_table(input, &error) {
        return error;
    }
    AppError::app(
        "bad_request",
        format!(
            "This revision of \"{}\" has {}, so it cannot be restored as it is. Copy what you need from it into \
             the page instead",
            title(),
            super::docs_node::OVERSIZED_TABLE
        ),
    )
}

// TS: hub/convex/docs.ts:373 restore
fn restore(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: RestoreArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let snapshot = ctx.query(|c, r| {
        revision(c, r, json!({ "docId": a.doc_id, "revision": js_number(a.revision) })).map(Visible::into_inner)
    })?;
    if snapshot.is_null() {
        return Err(AppError::app("not_found", "No such revision"));
    }
    let mut change = json!({ "docId": a.doc_id, "reason": format!("restore revision {}", js_number_text(a.revision)), "kind": "restore", "restoredFrom": js_number(a.revision) });
    let input = if truthy(snapshot.get("blocks")) {
        json!({ "blocks": snapshot["blocks"] })
    } else {
        json!({ "markdown": snapshot["markdown"] })
    };
    change.as_object_mut().unwrap().extend(input.as_object().unwrap().clone());
    if let Some(expected) = a.expected_revision {
        change["expectedRevision"] = js_number(expected);
    }
    if let Some(base) = a.base_version {
        change["baseVersion"] = js_number(base);
    }
    super::docs_node::write_document(ctx, change).map_err(|error| {
        let title = || {
            let title = ctx.query(|_, r| Ok(r.get(Table::Docs, &a.doc_id)?.map(|d| str_of(&d, "title").to_owned())));
            title.ok().flatten().unwrap_or_default()
        };
        revision_refusal(title, &input, error)
    })
}

#[cfg(test)]
mod tests;
