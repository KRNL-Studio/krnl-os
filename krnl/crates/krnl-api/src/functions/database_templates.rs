//! Database row templates. TS: hub/convex/databaseTemplates.ts.

use std::collections::{HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::revisions::RevisionKind;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, nullable, optional};
use super::database_computed::properties;
use super::database_forms::{forms_of, live_field};
use super::database_shared::{automatic, field};
use super::database_values::validate_values;
use super::databases::{database_for, ensure_page_for, references};
use super::js::{js_len, js_number, js_slice, js_trim, to_iso_string, truthy};
use super::knowledge_restore::file_id;
use super::prosemirror::{commit_prepared_document, initialize_document, live_document, settle_edits};
use super::scan::take_visible;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{in_workspace, require_member, viewer_for, Level};
use crate::rpc::{Ctx, Reply};
use crate::storage::{copy_stored_file, Limits};

pub const FUNCTIONS: Functions = &[
    ("databaseTemplates:list", Run::Query(list)),
    ("databaseTemplates:save", Run::Mutation(save)),
    ("databaseTemplates:configure", Run::Mutation(configure)),
    ("databaseTemplates:duplicate", Run::Mutation(duplicate)),
    ("databaseTemplates:remove", Run::Mutation(remove)),
];

/// The matches of TOKEN, without consuming its leading space or trailing lookahead.
/// TS: databaseTemplates.ts:16 TOKEN
fn tokens(text: &str) -> Vec<(usize, usize, &str)> {
    let whitespace = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    text.match_indices('@')
        .filter_map(|(at, _)| {
            if at != 0 && !text[..at].chars().next_back().is_some_and(whitespace) {
                return None;
            }
            for token in ["today", "now", "me"] {
                let end = at + 1 + token.len();
                if text[at + 1..].starts_with(token)
                    && text
                        .get(end..)
                        .is_some_and(|rest| rest.chars().next().is_none_or(|c| whitespace(c) || ",;:!?)".contains(c)))
                {
                    return Some((at, end, token));
                }
            }
            None
        })
        .collect()
}

/// TS: databaseTemplates.ts:18 hasToken
pub(crate) fn has_token(text: &str) -> bool {
    !tokens(text).is_empty()
}

/// TS: databaseTemplates.ts:19 resolveTemplateValues
pub(crate) fn resolve_template_values(values: &Value, me: &Doc, now: f64) -> Value {
    let iso = to_iso_string(now).expect("valid current time");
    let today = &iso[..10];
    // TS: databaseTemplates.ts:21 replace
    fn replace(value: &Value, me: &Doc, today: &str, iso: &str) -> Value {
        match value {
            Value::String(s) if s == "@me" => me.get("name").cloned().unwrap_or(Value::Null),
            Value::String(s) if has_token(s) => {
                let mut out = String::new();
                let mut last = 0;
                for (at, end, token) in tokens(s) {
                    out.push_str(&s[last..at]);
                    out.push_str(match token {
                        "me" => str_of(me, "name"),
                        "today" => today,
                        _ => iso,
                    });
                    last = end;
                }
                out.push_str(&s[last..]);
                json!(out)
            }
            Value::Array(a) => Value::Array(
                a.iter()
                    .map(|v| {
                        if v == "@me" {
                            me.get("_id").cloned().unwrap_or(Value::Null)
                        } else {
                            replace(v, me, today, iso)
                        }
                    })
                    .collect(),
            ),
            Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), replace(v, me, today, iso))).collect()),
            _ => value.clone(),
        }
    }
    replace(values, me, today, &iso)
}

/// TS: databaseTemplates.ts:40 validPresets
pub(crate) fn valid_presets(properties: &[Value], values: &Value, expand: impl Fn(&Value) -> Value) -> Value {
    let mut out = Map::new();
    for (id, value) in values.as_object().into_iter().flatten() {
        let Some(p) = properties.iter().find(|p| field(p, "id") == id) else { continue };
        if automatic(field(p, "type")) {
            continue;
        }
        if ["relation", "files"].contains(&field(p, "type").as_str().unwrap_or_default())
            || validate_values(&json!([p]), &expand(&json!({ id: value }))).is_ok()
        {
            out.insert(id.clone(), value.clone());
        }
    }
    Value::Object(out)
}

/// TS: databaseTemplates.ts:60 prunePresets
pub(crate) fn prune_presets(w: &Write, me: &Doc, database_id: &str, properties: &Value) -> AppResult<()> {
    for template in templates(w, database_id)? {
        let before = template.get("values").unwrap_or(&Value::Null);
        let values = valid_presets(properties.as_array().map(Vec::as_slice).unwrap_or_default(), before, |v| {
            resolve_template_values(v, me, now_ms())
        });
        if values != *before {
            w.patch(Table::DatabaseTemplates, str_of(&template, "_id"), fields(json!({ "values": values })))?;
        }
    }
    let list = properties.as_array().map(Vec::as_slice).unwrap_or_default();
    for form in forms_of(w, database_id)?.into_iter().map(Value::Object) {
        let defaults = valid_presets(list, &form["defaults"], Value::clone);
        let all = form["fields"].as_array().map(Vec::as_slice).unwrap_or_default();
        let fields_kept: Vec<&Value> = all.iter().filter(|f| live_field(list, f)).collect();
        if defaults != form["defaults"] || fields_kept.len() != all.len() {
            w.patch(
                Table::DatabaseForms,
                form["_id"].as_str().unwrap_or_default(),
                fields(json!({ "defaults": defaults, "fields": fields_kept })),
            )?;
        }
    }
    Ok(())
}

/// The bounded by_databaseId reads shared by prunePresets and listTemplatesFor.
/// TS: databaseTemplates.ts:61-64,84-87
fn templates(r: &Read, database_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DatabaseTemplates, "by_databaseId")?.eq("databaseId", database_id);
    let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(r.walk(&range, Order::Asc, None)?
        .visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 100)
        .into_iter()
        .map(Visible::into_inner)
        .collect())
}

/// TS: databaseTemplates.ts:82 listTemplatesFor
pub(crate) fn list_templates_for(ctx: &Ctx, r: &Read, me: &Doc, database_id: &str) -> AppResult<Vec<Doc>> {
    database_for(ctx, r, me, database_id, Level::View)?;
    let mut rows = templates(r, database_id)?;
    rows.sort_by(|a, b| a["order"].as_f64().unwrap_or(0.0).total_cmp(&b["order"].as_f64().unwrap_or(0.0)));
    Ok(rows)
}

/// TS: databaseTemplates.ts:90 templateFor
pub(crate) fn template_for(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    database: &Value,
    name: Option<&str>,
) -> AppResult<Option<Doc>> {
    if name == Some("") {
        return Ok(None);
    }
    if let Some(name) = name {
        return list_templates_for(ctx, r, me, database["_id"].as_str().unwrap_or_default())?
            .into_iter()
            .find(|t| t["name"] == name)
            .map(Some)
            .ok_or_else(|| AppError::app("not_found", "No such template"));
    }
    let template = match database.get("defaultTemplateId").and_then(Value::as_str) {
        Some(id) => r.get(Table::DatabaseTemplates, id)?,
        None => None,
    };
    Ok(template.filter(|t| t.get("databaseId") == database.get("_id")))
}

/// TS: databaseTemplates.ts:101 copyBody
fn copy_body(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    source: &str,
    target: &str,
) -> AppResult<(String, HashMap<String, String>)> {
    let document = live_document(w, source)?.doc;
    let mut copied = HashMap::new();
    let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", source);
    let (files, truncated) = take_visible(
        w.walk(&range, Order::Asc, None)?,
        &viewer_for(me),
        500,
        &|_: &Viewer, f: &Doc| !truthy(f.get("removedAt")),
        None,
    );
    if truncated {
        return Err(AppError::app("bad_request", "Too many template attachments"));
    }
    for file in files {
        let file = file.into_inner();
        let old = str_of(&file, "storageId");
        let storage_id =
            copy_stored_file(w, ctx.app, old, str_of(me, "workspaceId"), str_of(me, "_id"), Limits::default())
                .map_err(crate::rpc::app_error)?;
        let mut media = fields(json!({
            "docId": target, "workspaceId": me["workspaceId"], "storageId": storage_id, "createdBy": me["_id"]
        }));
        for key in ["name", "size", "contentType"] {
            if let Some(v) = file.get(key) {
                media.insert(key.into(), v.clone());
            }
        }
        w.insert(Table::DocMedia, media)?;
        copied.insert(old.to_owned(), storage_id);
    }
    let mut content = document.to_json();
    remap_file_links(&mut content, &copied);
    let mut content = content.to_string();
    // TS: databaseTemplates.ts:131-132
    for (old, copy) in &copied {
        for prefix in ["atlas://file/", "storageId="] {
            content = content.replace(&format!("{prefix}{old}"), &format!("{prefix}{copy}"));
        }
    }
    Ok((content, copied))
}

// TS: databaseTemplates.ts:124-129 (JSON.stringify replacer)
fn remap_file_links(value: &mut Value, copied: &HashMap<String, String>) {
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                if matches!(key.as_str(), "url" | "href") {
                    if let Some(copy) = value.as_str().and_then(file_id).and_then(|id| copied.get(&id)) {
                        *value = json!(format!("atlas://file/{copy}"));
                        continue;
                    }
                }
                remap_file_links(value, copied);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|value| remap_file_links(value, copied)),
        _ => {}
    }
}

/// TS: databaseTemplates.ts:135 copyFileValues
pub(crate) fn copy_file_values(properties: &[Value], values: &Value, copied: &HashMap<String, String>) -> Value {
    let mut out = values.clone();
    for p in properties {
        let id = field(p, "id").as_str().unwrap_or_default();
        if field(p, "type") == "files" {
            if let Some(a) = out.get_mut(id).and_then(Value::as_array_mut) {
                for v in a {
                    if let Some(new) = v.as_str().and_then(|id| copied.get(id)) {
                        *v = json!(new);
                    }
                }
            }
        }
    }
    out
}

/// TS: databaseTemplates.ts:142 copyTemplatePage
pub(crate) fn copy_template_page(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database_id: &str,
    row_id: &str,
    source: &str,
) -> AppResult<HashMap<String, String>> {
    let page_id = ensure_page_for(ctx, w, me, database_id, row_id)?;
    settle_edits(ctx, w, &page_id)?;
    let current = live_document(w, &page_id)?;
    let doc = w.get(Table::Docs, &page_id)?.expect("row page");
    let (content, copied) = copy_body(ctx, w, me, source, &page_id)?;
    let mut prepared = fields(json!({
        "docId": page_id, "content": content, "baseVersion": current.version, "reason": "database template"
    }));
    if let Some(revision) = doc.get("revision") {
        prepared.insert("expectedRevision".into(), revision.clone());
    }
    commit_prepared_document(ctx, w, me, Value::Object(prepared))?;
    Ok(copied)
}

/// TS: databaseTemplates.ts:164 signed
fn signed(ctx: &Ctx, r: &Read, database_id: &str, edit: bool) -> AppResult<(Doc, Value)> {
    let database =
        r.get(Table::Databases, database_id)?.ok_or_else(|| AppError::app("not_found", "No such database"))?;
    let me = require_member(ctx, r, str_of(&database, "workspaceId"))?;
    let database = database_for(ctx, r, &me, database_id, if edit { Level::Edit } else { Level::View })?;
    Ok((me, Value::Object(database)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DatabaseArgs {
    database_id: String,
}

/// TS: databaseTemplates.ts:170 list
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DatabaseArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &a.database_id, false)?;
    let hidden =
        super::database_relations::restricted_relations(ctx, r, &me, super::database_computed::properties(&database))?;
    let mut rows = list_templates_for(ctx, r, &me, &a.database_id)?;
    for row in &mut rows {
        super::database_relations::redact_relation_values(row, "values", &hidden);
    }
    check(&viewer_for(&me), fields(database), &in_workspace)
        .map(|d| d.map(|_| json!(rows)))
        .ok_or_else(|| AppError::app("not_found", "No such database"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveArgs {
    #[serde(default, deserialize_with = "optional")]
    pub template_id: Option<String>,
    pub name: String,
    pub values: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveCall {
    database_id: String,
    #[serde(flatten)]
    template: SaveArgs,
}

/// TS: databaseTemplates.ts:175 save
fn save(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SaveCall { database_id, template: a } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    if let Some(id) = &a.template_id {
        id_arg(id, Table::DatabaseTemplates, "templateId")?;
    }
    let (me, database) = signed(ctx, w, &database_id, true)?;
    Ok(json!(save_template_for(ctx, w, &me, &database, a)?))
}

/// TS: databaseTemplates.ts:190 saveTemplateFor
pub(crate) fn save_template_for(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, a: SaveArgs) -> AppResult<String> {
    let database_id = database["_id"].as_str().unwrap_or_default();
    database_for(ctx, w, me, database_id, Level::Edit)?;
    let rows = list_templates_for(ctx, w, me, database_id)?;
    let name = js_trim(&a.name);
    if name.is_empty()
        || js_len(name) > 100
        || rows.iter().any(|r| Some(str_of(r, "_id")) != a.template_id.as_deref() && r["name"] == name)
    {
        return Err(AppError::app("bad_request", "Use a unique template name"));
    }
    if let Some(taken) =
        rows.iter().find(|r| str_of(r, "_id") == name && Some(str_of(r, "_id")) != a.template_id.as_deref())
    {
        return Err(AppError::app(
            "bad_request",
            format!("{name} is the ID of the template {}. Give this template another name.", str_of(taken, "name")),
        ));
    }
    let values = validate_values(field(database, "properties"), &resolve_template_values(&a.values, me, now_ms()))?;
    let existing = a
        .template_id
        .as_ref()
        .map(|id| {
            rows.iter().find(|r| str_of(r, "_id") == id).ok_or_else(|| AppError::app("not_found", "No such template"))
        })
        .transpose()?;
    references(
        w,
        me,
        properties(database),
        values.as_object().expect("validated values"),
        existing.and_then(|t| t.get("pageId")).and_then(Value::as_str),
    )?;
    if let Some(template) = existing {
        let id = str_of(template, "_id");
        w.patch(Table::DatabaseTemplates, id, fields(json!({ "name": name, "values": a.values })))?;
        if let Some(page) = template.get("pageId").and_then(Value::as_str) {
            w.patch(Table::Docs, page, fields(json!({ "title": name })))?;
        }
        return Ok(id.into());
    }
    if rows.len() >= 100 {
        return Err(AppError::app("bad_request", "Use at most 100 templates"));
    }
    let id = w.insert(
        Table::DatabaseTemplates,
        fields(json!({
            "workspaceId": me["workspaceId"], "databaseId": database_id, "name": name, "values": a.values,
            "order": rows.len()
        })),
    )?;
    let mut page = fields(json!({
        "workspaceId": me["workspaceId"], "databaseTemplateId": id, "title": name, "markdown": "",
        "createdBy": me["_id"], "updatedBy": me["_id"], "updatedAt": js_number(now_ms()), "archived": false
    }));
    for key in ["projectId", "folderId"] {
        if let Some(v) = database.get(key) {
            page.insert(key.into(), v.clone());
        }
    }
    let page_id = w.insert(Table::Docs, page)?;
    w.patch(Table::DatabaseTemplates, &id, fields(json!({ "pageId": page_id })))?;
    initialize_document(
        ctx,
        w,
        &page_id,
        str_of(me, "_id"),
        &krnl_docs::document::blocks_node(&json!([]))?.to_json_string(),
        "created",
        RevisionKind::Created,
    )?;
    Ok(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConfigureArgs {
    #[serde(default, deserialize_with = "optional")]
    pub order: Option<Vec<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub default_id: Option<Option<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigureCall {
    database_id: String,
    #[serde(flatten)]
    template: ConfigureArgs,
}

/// TS: databaseTemplates.ts:239 configure
fn configure(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ConfigureCall { database_id, template: a } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    if let Some(order) = &a.order {
        for id in order {
            id_arg(id, Table::DatabaseTemplates, "order")?;
        }
    }
    if let Some(Some(id)) = &a.default_id {
        id_arg(id, Table::DatabaseTemplates, "defaultId")?;
    }
    let (me, database) = signed(ctx, w, &database_id, true)?;
    configure_templates_for(ctx, w, &me, &database, a)?;
    Ok(Value::Null)
}

/// TS: databaseTemplates.ts:253 configureTemplatesFor
pub(crate) fn configure_templates_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    a: ConfigureArgs,
) -> AppResult<()> {
    database_for(ctx, w, me, database["_id"].as_str().unwrap_or_default(), Level::Edit)?;
    let rows = list_templates_for(ctx, w, me, database["_id"].as_str().unwrap_or_default())?;
    if let Some(default_id) = a.default_id {
        if let Some(id) = &default_id {
            if !rows.iter().any(|r| str_of(r, "_id") == id) {
                return Err(AppError::app("not_found", "No such template"));
            }
        }
        w.patch(
            Table::Databases,
            database["_id"].as_str().unwrap_or_default(),
            fields(json!({ "defaultTemplateId": default_id })),
        )?;
    }
    if let Some(order) = a.order {
        if order.len() != rows.len()
            || order.iter().collect::<HashSet<_>>().len() != rows.len()
            || order.iter().any(|id| !rows.iter().any(|r| str_of(r, "_id") == id))
        {
            return Err(AppError::app("bad_request", "Order every template once"));
        }
        for (order, id) in order.iter().enumerate() {
            w.patch(Table::DatabaseTemplates, id, fields(json!({ "order": order })))?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateArgs {
    database_id: String,
    template_id: String,
}

/// TS: databaseTemplates.ts:275 duplicate
fn duplicate(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: TemplateArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.template_id, Table::DatabaseTemplates, "templateId")?;
    let (me, database) = signed(ctx, w, &a.database_id, true)?;
    Ok(json!(duplicate_template_for(ctx, w, &me, &database, &a.template_id)?))
}

/// TS: databaseTemplates.ts:284 duplicateTemplateFor
pub(crate) fn duplicate_template_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    template_id: &str,
) -> AppResult<String> {
    let database_id = database["_id"].as_str().unwrap_or_default();
    database_for(ctx, w, me, database_id, Level::Edit)?;
    let rows = list_templates_for(ctx, w, me, database_id)?;
    let source = rows
        .iter()
        .find(|r| str_of(r, "_id") == template_id)
        .ok_or_else(|| AppError::app("not_found", "No such template"))?;
    if rows.len() >= 100 {
        return Err(AppError::app("bad_request", "Use at most 100 templates"));
    }
    let prefix = js_slice(str_of(source, "name"), 85);
    let mut name = format!("{prefix} copy");
    let mut i = 2;
    while rows.iter().any(|r| r["name"] == name) {
        name = format!("{prefix} copy {i}");
        i += 1;
    }
    let id = w.insert(
        Table::DatabaseTemplates,
        fields(json!({
            "workspaceId": me["workspaceId"], "databaseId": database_id, "name": name, "values": source["values"],
            "order": rows.len()
        })),
    )?;
    if let Some(source_page) = source.get("pageId").and_then(Value::as_str) {
        let doc = w.get(Table::Docs, source_page)?.expect("template page");
        let mut page = fields(json!({
            "workspaceId": me["workspaceId"], "databaseTemplateId": id, "title": name, "markdown": "",
            "createdBy": me["_id"], "updatedBy": me["_id"], "updatedAt": js_number(now_ms()), "archived": false
        }));
        for key in ["projectId", "folderId"] {
            if let Some(v) = doc.get(key) {
                page.insert(key.into(), v.clone());
            }
        }
        let page_id = w.insert(Table::Docs, page)?;
        w.patch(Table::DatabaseTemplates, &id, fields(json!({ "pageId": page_id })))?;
        let (content, copied) = copy_body(ctx, w, me, source_page, &page_id)?;
        initialize_document(ctx, w, &page_id, str_of(me, "_id"), &content, "created", RevisionKind::Created)?;
        w.patch(
            Table::DatabaseTemplates,
            &id,
            fields(json!({ "values": copy_file_values(properties(database), &source["values"], &copied) })),
        )?;
    }
    Ok(id)
}

/// TS: databaseTemplates.ts:326 remove
fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: TemplateArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.template_id, Table::DatabaseTemplates, "templateId")?;
    let (me, database) = signed(ctx, w, &a.database_id, true)?;
    remove_template_for(ctx, w, &me, &database, &a.template_id)?;
    Ok(Value::Null)
}

/// TS: databaseTemplates.ts:336 removeTemplateFor
pub(crate) fn remove_template_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    database: &Value,
    template_id: &str,
) -> AppResult<()> {
    let database_id = database["_id"].as_str().unwrap_or_default();
    database_for(ctx, w, me, database_id, Level::Edit)?;
    let template = list_templates_for(ctx, w, me, database_id)?
        .into_iter()
        .find(|r| str_of(r, "_id") == template_id)
        .ok_or_else(|| AppError::app("not_found", "No such template"))?;
    if database.get("defaultTemplateId") == template.get("_id") {
        w.patch(Table::Databases, database_id, fields(json!({ "defaultTemplateId": null })))?;
    }
    if let Some(page) = template.get("pageId").and_then(Value::as_str) {
        w.patch(Table::Docs, page, fields(json!({ "archived": true })))?;
    }
    w.delete(Table::DatabaseTemplates, template_id)?;
    Ok(())
}

#[cfg(test)]
mod tests;
