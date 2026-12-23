//! Export access checks and row shaping. TS: hub/convex/lib/exportRows.ts.
use super::{export_format as format, export_map::Hop, export_walk::take_children, js::truthy, str_of};
use crate::{
    access::{access, folder_path, visible_project_ids, Access, Feature, Level, Place, Projects, UNRESOLVED},
    rpc::Ctx,
};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Read};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, collections::HashMap};

pub(crate) struct Exporter<'a> {
    pub me: Doc,
    pub ac: Access<'a>,
    r: &'a Read<'a>,
    projects: Projects,
    cache: RefCell<HashMap<(Table, String), Option<Doc>>>,
}
impl<'a> Exporter<'a> {
    // TS: hub/convex/lib/exportRows.ts:22 exporter.
    pub fn new(ctx: &'a Ctx<'a>, r: &'a Read<'a>, me: Doc) -> AppResult<Self> {
        let projects = visible_project_ids(ctx, r, &me)?;
        Ok(Self { ac: access(ctx, r, &me), me, r, projects, cache: RefCell::default() })
    }
    fn get(&self, table: Table, id: &str) -> AppResult<Option<Doc>> {
        let key = (table, id.to_owned());
        if let Some(v) = self.cache.borrow().get(&key) {
            return Ok(v.clone());
        }
        let row = self.r.get(table, id)?;
        let row = match row {
            Some(row) => Some(row),
            None if matches!(
                table,
                Table::Docs | Table::Databases | Table::DatabaseRows | Table::DatabaseTemplates | Table::Messages
            ) =>
            {
                self.kept_parent(table, id)?
            }
            None => None,
        };
        self.cache.borrow_mut().insert(key, row.clone());
        Ok(row)
    }
    /// Only the export can read these legacy parents while they are kept. A live row always wins.
    fn kept_parent(&self, table: Table, id: &str) -> AppResult<Option<Doc>> {
        if !is_id_of(id, table) {
            return Ok(None);
        }
        let stored: Option<(f64, String)> = self
            .r
            .conn()
            .query_row(
                "select created, doc from importedRows where tbl = ?1 and id = ?2 and workspaceId = ?3
                   and not exists(select 1 from deleted_rows where deleted_rows.id = importedRows.id)",
                params![table.name(), id, str_of(&self.me, "workspaceId")],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(anyhow::Error::from)?;
        let Some((created, body)) = stored else { return Ok(None) };
        let Ok(mut row) = serde_json::from_str::<Doc>(&body) else { return Ok(None) };
        if !self.same_workspace(&row) {
            return Ok(None);
        }
        row.insert("_id".into(), json!(id));
        row.insert("_creationTime".into(), json!(created));
        Ok(Some(row))
    }
    // TS: hub/convex/lib/exportRows.ts messages.shape and messages.text.
    fn reply_root(&self, message: &Doc) -> AppResult<Option<Doc>> {
        let Some(id) = text(message, "parentId").filter(|id| !id.is_empty()) else { return Ok(None) };
        Ok(self.get(Table::Messages, id)?.filter(|root| {
            root.get("channelId") == message.get("channelId") && root.get("workspaceId") == message.get("workspaceId")
        }))
    }
    fn project_ok(&self, id: Option<&str>) -> bool {
        id.is_none_or(|id| self.projects.has(id))
    }
    fn name(&self, id: Option<&str>) -> AppResult<String> {
        Ok(match id.filter(|s| !s.is_empty()) {
            Some(id) => self
                .get(Table::Members, id)?
                .and_then(|d| d.get("name").and_then(Value::as_str).map(str::to_owned))
                .unwrap_or_else(|| "Someone".into()),
            None => "Someone".into(),
        })
    }
    fn scope_key(&self, id: Option<&str>) -> AppResult<String> {
        Ok(match id.filter(|s| !s.is_empty()) {
            Some(id) => self
                .get(Table::Projects, id)?
                .and_then(|d| d.get("key").and_then(Value::as_str).map(str::to_owned))
                .unwrap_or_else(|| "project".into()),
            None => "workspace".into(),
        })
    }
    fn same_workspace(&self, row: &Doc) -> bool {
        row.get("workspaceId").is_some() && row.get("workspaceId") == self.me.get("workspaceId")
    }
    fn channel_ok(&self, id: &str) -> AppResult<bool> {
        let Some(c) = self.get(Table::Channels, id)? else { return Ok(false) };
        Ok(self.same_workspace(&c)
            && self.project_ok(text(&c, "projectId"))
            && self.ac.can(&Place::of(&c), Feature::Chat, Level::View)?)
    }
    fn issue_ok(&self, id: &str) -> AppResult<bool> {
        let Some(i) = self.get(Table::Issues, id)? else { return Ok(false) };
        Ok(self.same_workspace(&i)
            && self.project_ok(text(&i, "projectId"))
            && self.ac.can(&Place::of(&i), Feature::Issues, Level::View)?)
    }
    fn doc_ok(&self, id: &str) -> AppResult<bool> {
        let Some(d) = self.get(Table::Docs, id)? else { return Ok(false) };
        if !self.same_workspace(&d) || !self.project_ok(text(&d, "projectId")) {
            return Ok(false);
        }
        match self.doc_place(&d) {
            Ok(place) => {
                if place.folder_id.as_deref() == Some(UNRESOLVED) && self.r.get(Table::Docs, id)?.is_none() {
                    return Ok(false);
                }
                self.ac.can(&place, Feature::Docs, Level::View)
            }
            Err(AppError::App { .. }) => Ok(false),
            Err(error) => Err(error),
        }
    }
    fn doc_place(&self, doc: &Doc) -> AppResult<Place> {
        let place = Access::resolve_doc_place_with(
            doc,
            |table, id| {
                Ok(self.get(table, id)?.filter(|parent| {
                    self.same_workspace(parent)
                        && (table != Table::Docs || parent.get("projectId") == doc.get("projectId"))
                }))
            },
            |id| crate::access::being_deleted(self.r, str_of(doc, "workspaceId"), id),
        );
        if matches!(place, Err(AppError::App { .. })) && self.r.get(Table::Docs, str_of(doc, "_id"))?.is_some() {
            return self.ac.list_place(doc, None);
        }
        place
    }
    fn database_ok(&self, id: &str) -> AppResult<bool> {
        let Some(d) = self.get(Table::Databases, id)? else { return Ok(false) };
        Ok(self.same_workspace(&d)
            && !truthy(d.get("archived"))
            && self.project_ok(text(&d, "projectId"))
            && self.ac.can(&Place::of(&d), Feature::Docs, Level::View)?)
    }
    fn row_ok(&self, id: &str) -> AppResult<bool> {
        let Some(d) = self.get(Table::DatabaseRows, id)? else { return Ok(false) };
        Ok(self.same_workspace(&d) && !truthy(d.get("archived")) && self.database_ok(str_of(&d, "databaseId"))?)
    }
    // TS: hub/convex/lib/exportRows.ts:95 readers, each `sees` in its original short-circuit order.
    pub fn sees(&self, table: &str, d: &Doc) -> AppResult<bool> {
        Ok(match table {
            "projects" => self.project_ok(text(d, "_id")),
            "folders" => self.ac.open(text(d, "_id"))?,
            "channels" => self.channel_ok(str_of(d, "_id"))?,
            "messages" => self.channel_ok(str_of(d, "channelId"))?,
            "issues" => self.issue_ok(str_of(d, "_id"))?,
            "issueMoves" => self.issue_ok(str_of(d, "issueId"))?,
            "sites" => !truthy(d.get("archived")) && self.ac.perms(text(d, "projectId"))?.issues >= Level::View,
            "githubRepos" | "changelogEntries" => self.ac.perms(text(d, "projectId"))?.issues >= Level::View,
            "docs" => self.doc_ok(str_of(d, "_id"))?,
            "docLinks" => self.doc_ok(str_of(d, "fromId"))? && self.doc_ok(str_of(d, "toId"))?,
            "docMedia" => self.doc_ok(str_of(d, "docId"))?,
            "databases" => self.database_ok(str_of(d, "_id"))?,
            "databaseRows" => !truthy(d.get("archived")),
            "databaseRelationEdges" => self.row_ok(str_of(d, "targetId"))?,
            "databaseViews" => str_of(d, "visibility") != "personal" || d.get("createdBy") == self.me.get("_id"),
            "databaseChanges" => self.row_ok(str_of(d, "rowId"))?,
            "boards" => {
                !truthy(d.get("archived"))
                    && self.project_ok(text(d, "projectId"))
                    && self.ac.can(&Place::of(d), Feature::Boards, Level::View)?
            }
            "runs" => self.ac.run_visible(d)?,
            _ => true,
        })
    }
    pub fn mine(&self, table: &str, d: &Doc) -> AppResult<bool> {
        Ok(match table {
            "messages" => {
                d.get("authorId") == self.me.get("_id")
                    && !truthy(d.get("deletedAt"))
                    && self.channel_ok(str_of(d, "channelId"))?
            }
            "issueActivity" => str_of(d, "kind") == "comment" && d.get("authorId") == self.me.get("_id"),
            "databaseComments" | "boardComments" => d.get("by") == self.me.get("_id"),
            _ => false,
        })
    }
    pub fn shape(&self, table: &str, d: &Doc) -> AppResult<Doc> {
        let mut out = d.clone();
        if table == "messages" && truthy(d.get("parentId")) && self.reply_root(d)?.is_none() {
            out.remove("parentId");
        }
        if table == "members" && truthy(d.get("removed")) {
            out.retain(|k, _| {
                ["_id", "_creationTime", "workspaceId", "kind", "name", "role", "removed"].contains(&k.as_str())
            });
        }
        if table == "changelogEntries" {
            let ids = d
                .get("issueIds")
                .and_then(Value::as_array)
                .ok_or_else(|| AppError::Internal(anyhow::anyhow!("changelogEntries.issueIds is not an array")))?;
            let mut visible = Vec::new();
            for id in ids {
                if self.issue_ok(id.as_str().unwrap_or_default())? {
                    visible.push(id.clone());
                }
            }
            out.insert("issueIds".into(), Value::Array(visible));
        }
        Ok(out)
    }
    fn message_dir(&self, d: &Doc) -> AppResult<String> {
        let c = self.get(Table::Channels, str_of(d, "channelId"))?;
        Ok(format!(
            "{}/{}",
            self.scope_key(c.as_ref().and_then(|c| text(c, "projectId")))?,
            c.as_ref()
                .map(|c| format::required_text(c, "name").map(format::slug))
                .transpose()?
                .unwrap_or_else(|| format!("channel-{}", format::short_id(str_of(d, "channelId"))))
        ))
    }

    // TS: hub/convex/lib/exportRows.ts stageMessage.
    pub fn stage_message(&self, message: &Doc, markdown: bool) -> AppResult<Value> {
        let thread_key = |id: &str| {
            let joined = format!("{}\n{}\n{id}", str_of(message, "workspaceId"), str_of(message, "channelId"));
            format!("{:x}", Sha256::digest(joined.as_bytes()))
        };
        let mut data = json!({ "key": thread_key(str_of(message, "_id")) });
        if let Some(parent) = text(message, "parentId").filter(|id| !id.is_empty()) {
            data["parent"] = json!(thread_key(parent));
        }
        if markdown {
            data["author"] = json!(self.name(text(message, "authorId"))?);
            data["channelDir"] = json!(self.message_dir(message)?);
        }
        Ok(data)
    }

    // TS: hub/convex/lib/exportRows.ts:107 messages.text, 122 issues.text, 164 docs.text.
    pub fn files(&self, table: &str, d: &Doc) -> AppResult<Vec<Value>> {
        Ok(match table {
            "messages" => {
                let dir = self.message_dir(d)?;
                let root = self.reply_root(d)?;
                let reply = root
                    .map(|root| {
                        Ok::<_, AppError>((
                            self.name(text(&root, "authorId"))?,
                            root.get("createdAt")
                                .or_else(|| root.get("_creationTime"))
                                .and_then(Value::as_f64)
                                .unwrap_or(f64::NAN),
                        ))
                    })
                    .transpose()?;
                vec![format::message_block(d, self.name(text(d, "authorId"))?, dir, reply)?]
            }
            "issues" => {
                let p = self.get(Table::Projects, str_of(d, "projectId"))?;
                let hop = Hop {
                    table: Table::IssueActivity.name(),
                    index: "by_issueId",
                    eq: vec![("issueId", "_id")],
                    extra: None,
                    membership: false,
                };
                let rows = take_children(self.r, &hop, d, 501)?;
                let mut comments = Vec::new();
                for a in rows.iter().take(500) {
                    let author = if truthy(a.get("authorId")) {
                        self.name(text(a, "authorId"))?
                    } else {
                        a.get("github")
                            .and_then(|g| g.get("login"))
                            .and_then(Value::as_str)
                            .unwrap_or("GitHub")
                            .to_owned()
                    };
                    comments.push((
                        author,
                        a.get("_creationTime").and_then(Value::as_f64).unwrap_or(f64::NAN),
                        str_of(a, "kind").to_owned(),
                        format::required_text(a, "body")?.to_owned(),
                    ));
                }
                let key = format!(
                    "{}-{}",
                    p.as_ref().and_then(|p| text(p, "key")).unwrap_or("ISSUE"),
                    super::database_shared::js_string(d.get("number"))
                );
                vec![format::issue_file(
                    d,
                    format::IssueMeta {
                        key,
                        project: p.and_then(|p| p.get("key").cloned()),
                        assignee: if truthy(d.get("assigneeId")) {
                            Some(json!(self.name(text(d, "assigneeId"))?))
                        } else {
                            None
                        },
                        creator: self.name(text(d, "creatorId"))?,
                        comments,
                        more: rows.len() > 500,
                    },
                )?]
            }
            "docs" => {
                let folders = self.ac.folders()?;
                let place = self.doc_place(d)?;
                vec![format::doc_file(
                    d,
                    if truthy(d.get("projectId")) { Some(self.scope_key(text(d, "projectId"))?) } else { None },
                    folder_path(&folders, place.folder_id.as_deref()),
                    self.name(text(d, "updatedBy"))?,
                )?]
            }
            _ => vec![],
        })
    }
}
fn text<'a>(d: &'a Doc, k: &str) -> Option<&'a str> {
    d.get(k).and_then(Value::as_str)
}
pub(crate) fn without(mut row: Doc, never: &[&str]) -> Doc {
    for field in never {
        row.remove(*field);
    }
    row
}
/// The files a chat message carries, as an export's attachments: `{storageId, name}` each.
pub(crate) fn message_files(d: &Doc) -> Vec<Value> {
    let files = d.get("files").and_then(Value::as_array).into_iter().flatten();
    files
        .filter_map(|f| {
            let storage_id = f.get("storageId")?.as_str()?;
            Some(serde_json::json!({ "storageId": storage_id, "name": f.get("name").cloned().unwrap_or(Value::Null) }))
        })
        .collect()
}

pub(crate) fn attachment(table: &str, d: &Doc) -> Option<Value> {
    ["issueMedia", "docMedia", "boardMedia"].contains(&table).then(|| {
        let mut out = Doc::new();
        for f in ["storageId", "name"] {
            if let Some(v) = d.get(f) {
                out.insert(f.into(), v.clone());
            }
        }
        Value::Object(out)
    })
}
