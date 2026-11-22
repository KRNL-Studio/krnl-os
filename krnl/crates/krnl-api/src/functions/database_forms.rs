//! A database's public forms. TS: hub/convex/databaseForms.ts.
//!
//! A form is made and changed by a member with edit access, and published by a person, which gives it a
//! link's token. The public page that answers that link (hub/convex/databaseFormHttp.ts, `/api/forms/`) is
//! mounted on loopback and, when configured, on the member device's public ingress.
//! `public_form`, `trap`, `attempt` and `submit` are its internal helpers.
//!
//! A form's token leaves the core only in `databaseForms:list`, which answers each form's row as today's
//! does. Its hash is the link's lookup key: no caller is ever given it.

use krnl_core::access::check;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};

use super::agent_api::names::decide;
use super::args::{args, id_arg, optional};
use super::database_form_limits::{
    limit, room_today, FORM_DAILY, FORM_DAILY_DEFAULT, FORM_DAILY_MAX, FORM_IP, FORM_TOTAL, FORM_TRAPPED,
};
use super::database_move_in::same_workspace;
use super::database_relations::{preset_relations, random_uuid};
use super::database_shared::{field, parse_cell};
use super::database_templates::valid_presets;
use super::database_values::{validate_cell, validate_values};
use super::databases::{add_for, database_for, ensure_page_for, AddRows};
use super::js::{js_len, js_number, js_trim, number_in, truthy};
use super::keys::{caller_key, sha256};
use super::notify::{notify, Notice};
use super::{fields, str_of, Functions, Run};
use crate::access::{access, in_workspace, require_member, viewer_for, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("databaseForms:list", Run::Query(list)),
    ("databaseForms:save", Run::Mutation(save)),
    ("databaseForms:publish", Run::Mutation(publish)),
    ("databaseForms:remove", Run::Mutation(remove)),
    ("databaseForms:watch", Run::Mutation(watch)),
    ("databaseForms:watching", Run::Query(watching)),
];

/// TS: shared/databaseFormHtml.ts:27 FORM_TEXT_LIMIT
const FORM_TEXT_LIMIT: usize = 20_000;

/// The property types a form can ask about. TS: databaseForms.ts:17
const PUBLIC_TYPES: [&str; 11] =
    ["title", "text", "number", "select", "multi_select", "status", "date", "checkbox", "url", "email", "phone"];

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn no_form() -> AppError {
    fail("not_found", "No such form")
}

/// A question: TS databaseForms.ts:15 FormField.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FormField {
    pub property_id: String,
    pub label: String,
    pub help: String,
    pub required: bool,
}

/// TS: databaseForms.ts:30 signed
fn signed(ctx: &Ctx, r: &Read, database_id: &str, edit: bool) -> AppResult<(Doc, Value)> {
    let database = r.get(Table::Databases, database_id)?.ok_or_else(|| fail("not_found", "No such database"))?;
    let me = require_member(ctx, r, str_of(&database, "workspaceId"))?;
    let database = database_for(ctx, r, &me, database_id, if edit { Level::Edit } else { Level::View })?;
    Ok((me, Value::Object(database)))
}

/// A database's forms, the first 50 by its index, with no access check: the caller has made it.
pub(crate) fn forms_of(r: &Read, database_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DatabaseForms, "by_databaseId")?.eq("databaseId", database_id);
    Ok(decide(r.walk(&range, Order::Asc, None)?, 50))
}

/// TS: databaseForms.ts:36 listFormsFor
pub(crate) fn list_forms_for(ctx: &Ctx, r: &Read, me: &Doc, database_id: &str) -> AppResult<Vec<Doc>> {
    database_for(ctx, r, me, database_id, Level::View)?;
    forms_of(r, database_id)
}

fn publication_of(form: &Doc) -> &str {
    form.get("publicationId").and_then(Value::as_str).unwrap_or_else(|| str_of(form, "_id"))
}

fn local_token(r: &Read, form: &Doc) -> anyhow::Result<Option<String>> {
    Ok(r.conn()
        .query_row(
            "select token from databaseFormPublications where formId = ?1 and publicationId = ?2",
            params![str_of(form, "_id"), publication_of(form)],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DatabaseArgs {
    database_id: String,
}

/// TS: databaseForms.ts:43 list
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DatabaseArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &a.database_id, false)?;
    let hidden =
        super::database_relations::restricted_relations(ctx, r, &me, super::database_computed::properties(&database))?;
    // Today's answers each row whole. The token's hash is the link's lookup key, so it stays in the core.
    #[cfg(unix)]
    let profile = ctx.app.public_forms.lock().unwrap().as_ref().and_then(std::sync::Weak::upgrade);
    let rows: Vec<Doc> = list_forms_for(ctx, r, &me, &a.database_id)?
        .into_iter()
        .map(|mut f| {
            f.remove("token");
            f.remove("tokenHash");
            if let Some(token) = local_token(r, &f)? {
                f.insert("token".into(), json!(token));
            }
            f.remove("publicationId");
            super::database_relations::redact_relation_values(&mut f, "defaults", &hidden);
            #[cfg(unix)]
            if let Some(url) = profile
                .as_ref()
                .filter(|_| f.get("publishedBy").is_some())
                .and_then(|p| p.publication_url(str_of(&me, "workspaceId"), str_of(&f, "token")))
            {
                f.insert("publicationUrl".into(), json!(url));
            }
            Ok(f)
        })
        .collect::<AppResult<_>>()?;
    check(&viewer_for(&me), fields(database), &in_workspace)
        .map(|d| d.map(|_| json!(rows)))
        .ok_or_else(|| fail("not_found", "No such database"))
}

/// What a form is made or changed with. TS: databaseForms.ts:65 FormInput
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FormInput {
    #[serde(default, deserialize_with = "optional")]
    pub form_id: Option<String>,
    pub name: String,
    pub fields: Vec<FormField>,
    pub defaults: Value,
    pub thank_you: String,
    #[serde(default, deserialize_with = "optional")]
    pub redirect: Option<String>,
    #[serde(default, deserialize_with = "wire_number")]
    pub daily_limit: Option<f64>,
}

/// `v.optional(v.number())` as today's handler reads it: a number, or one JSON cannot hold (NaN,
/// Infinity) in Convex's `$float` form, decoded before the function runs (TS: hub/server/handler.ts:107
/// jsonToConvex), so the number's own check refuses it.
fn wire_number<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
    number_in(&Value::deserialize(d)?).map(Some).ok_or_else(|| serde::de::Error::custom("dailyLimit is not a number"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveCall {
    database_id: String,
    #[serde(flatten)]
    form: FormInput,
}

/// TS: databaseForms.ts:48 save
fn save(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SaveCall { database_id, form: a } = args(a)?;
    id_arg(&database_id, Table::Databases, "databaseId")?;
    if let Some(id) = &a.form_id {
        id_arg(id, Table::DatabaseForms, "formId")?;
    }
    let (me, database) = signed(ctx, w, &database_id, true)?;
    Ok(json!(save_form_for(ctx, w, &me, &database, a)?))
}

/// `Object.prototype.hasOwnProperty.call(value, key)` for a JSON value: an object's own keys, and an array's or
/// a string's indexes and `length`.
fn has_own(value: &Value, key: &str) -> bool {
    let index = || key.parse::<usize>().ok().filter(|i| i.to_string() == key);
    match value {
        Value::Object(o) => o.contains_key(key),
        Value::Array(a) => key == "length" || index().is_some_and(|i| i < a.len()),
        Value::String(s) => key == "length" || index().is_some_and(|i| i < js_len(s)),
        _ => false,
    }
}

/// `new URL(redirect).protocol` is http: or https:.
fn web_link(redirect: &str) -> bool {
    url::Url::parse(redirect).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

/// Makes or changes a form. It starts unpublished: publishing it is a person's to do. Needs edit access, which
/// the caller has checked. TS: databaseForms.ts:80 saveFormFor
pub(crate) fn save_form_for(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, a: FormInput) -> AppResult<String> {
    let mut ids = std::collections::HashSet::new();
    if js_trim(&a.name).is_empty()
        || js_len(&a.name) > 100
        || a.fields.len() > 100
        || !a.fields.iter().all(|f| ids.insert(f.property_id.as_str()))
        || js_len(&a.thank_you) > 2000
    {
        return Err(fail("bad_request", "Invalid form"));
    }
    let properties = database["properties"].as_array().map(Vec::as_slice).unwrap_or_default();
    for f in &a.fields {
        let p = properties.iter().find(|p| field(p, "id") == f.property_id.as_str());
        if !p.is_some_and(|p| PUBLIC_TYPES.contains(&field(p, "type").as_str().unwrap_or_default()))
            || js_trim(&f.label).is_empty()
            || js_len(&f.label) > 200
            || js_len(&f.help) > 1000
        {
            return Err(fail("bad_request", "Invalid form field"));
        }
    }
    // `a.defaults ?? {}`: null and a missing value own nothing.
    if a.fields.iter().any(|f| has_own(&a.defaults, &f.property_id)) {
        return Err(fail("bad_request", "Defaults belong to hidden properties"));
    }
    let hidden = super::database_relations::restricted_relations(ctx, w, me, properties)?;
    let mut defaults = a.defaults;
    if let Some(defaults) = defaults.as_object_mut() {
        defaults.retain(|id, _| !hidden.contains(id));
    }
    validate_values(&database["properties"], &defaults)?;
    if properties.iter().any(|p| {
        field(p, "type") == "files"
            && defaults
                .get(field(p, "id").as_str().unwrap_or_default())
                .and_then(Value::as_array)
                .is_some_and(|v| !v.is_empty())
    }) {
        return Err(fail("bad_request", "Forms cannot preset files"));
    }
    let redirect = a.redirect.filter(|r| !r.is_empty());
    if let Some(r) = &redirect {
        if !web_link(r) || js_len(r) > 2000 {
            return Err(fail("bad_request", "Use an http or https redirect"));
        }
    }
    if let Some(n) = a.daily_limit {
        if n.fract() != 0.0 || !(1.0..=FORM_DAILY_MAX).contains(&n) {
            // FORM_DAILY_MAX.toLocaleString('en-GB')
            return Err(fail("bad_request", "Allow between 1 and 10,000 responses a day"));
        }
    }
    let name = js_trim(&a.name).to_owned();
    let thank_you =
        if a.thank_you.is_empty() { "Thank you. Your response has been received.".to_owned() } else { a.thank_you };
    let fields_value = serde_json::to_value(&a.fields).map_err(anyhow::Error::from)?;
    let database_id = database["_id"].as_str().unwrap_or_default();
    let forms = list_forms_for(ctx, w, me, database_id)?;
    if let Some(form_id) = &a.form_id {
        let form = forms.iter().find(|f| str_of(f, "_id") == form_id).ok_or_else(no_form)?;
        // Restricted defaults are omitted by the editor. Keep them as they were saved.
        if let (Some(defaults), Some(previous)) =
            (defaults.as_object_mut(), form.get("defaults").and_then(Value::as_object))
        {
            defaults.extend(
                previous.iter().filter(|(id, _)| hidden.contains(*id)).map(|(id, value)| (id.clone(), value.clone())),
            );
        }
        // Leaving the limit out keeps the one the form has; null takes a field away.
        let daily_limit = a.daily_limit.map(js_number).or_else(|| form.get("dailyLimit").cloned());
        w.patch(
            Table::DatabaseForms,
            form_id,
            fields(json!({
                "name": name, "fields": fields_value, "defaults": defaults, "thankYou": thank_you,
                "redirect": redirect, "dailyLimit": daily_limit
            })),
        )?;
        if let Some(actor) = local_form_actor(w, form)? {
            w.patch(Table::Members, &actor, fields(json!({ "name": format!("Form: {name}") })))?;
        }
        return Ok(form_id.clone());
    }
    if forms.len() >= 50 {
        return Err(fail("bad_request", "Use at most 50 forms"));
    }
    let workspace = str_of(me, "workspaceId");
    let shared = crate::sync_host::is_hosted(ctx.app, w)?;
    let actor = new_form_actor(w, workspace, &name)?;
    let actor_id = if shared {
        // A portable definition links to an admitted principal. The agent that records public
        // submissions is device-local and never carries a signed workspace identity.
        let device = Ctx::new(ctx.app, &ctx.app.identity);
        str_of(&require_member(&device, w, workspace)?, "_id").to_owned()
    } else {
        actor.clone()
    };
    let mut form = fields(json!({
        "workspaceId": me["workspaceId"], "databaseId": database_id, "name": name, "fields": fields_value,
        "defaults": defaults, "thankYou": thank_you, "enabled": false, "actorId": actor_id
    }));
    if let Some(r) = redirect {
        form.insert("redirect".into(), json!(r));
    }
    if let Some(n) = a.daily_limit {
        form.insert("dailyLimit".into(), js_number(n));
    }
    let id = w.insert(Table::DatabaseForms, form)?;
    if shared {
        remember_form_actor(w, &id, &actor)?;
    }
    Ok(id)
}

fn new_form_actor(w: &Write, workspace: &str, name: &str) -> AppResult<String> {
    Ok(w.insert(
        Table::Members,
        fields(json!({
            "workspaceId":workspace, "name":format!("Form: {name}"), "kind":"agent", "role":"member"
        })),
    )?)
}

fn actor_key(form: &str) -> String {
    format!("database-form:actor:{form}")
}

fn remember_form_actor(w: &Write, form: &str, actor: &str) -> AppResult<()> {
    w.conn()
        .execute(
            "insert into meta (key, value) values (?1, ?2)
             on conflict(key) do update set value = excluded.value",
            (actor_key(form), actor),
        )
        .map_err(anyhow::Error::from)?;
    Ok(())
}

fn local_form_actor(r: &Read, form: &Doc) -> AppResult<Option<String>> {
    let id = r
        .conn()
        .query_row("select value from meta where key = ?1", [actor_key(str_of(form, "_id"))], |row| row.get(0))
        .optional()
        .map_err(anyhow::Error::from)?
        .unwrap_or_else(|| str_of(form, "actorId").to_owned());
    Ok(r.get(Table::Members, &id)?
        .filter(|actor| {
            actor.get("workspaceId") == form.get("workspaceId")
                && actor.get("kind").and_then(Value::as_str) == Some("agent")
                && !truthy(actor.get("removed"))
        })
        .map(|_| id))
}

fn ensure_form_actor(w: &Write, form: &Doc) -> AppResult<String> {
    if let Some(actor) = local_form_actor(w, form)? {
        return Ok(actor);
    }
    let actor = new_form_actor(w, str_of(form, "workspaceId"), str_of(form, "name"))?;
    remember_form_actor(w, str_of(form, "_id"), &actor)?;
    Ok(actor)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublishArgs {
    database_id: String,
    form_id: String,
    enabled: bool,
    #[serde(default, deserialize_with = "optional")]
    regenerate: Option<bool>,
}

/// TS: databaseForms.ts:144 publish
fn publish(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: PublishArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.form_id, Table::DatabaseForms, "formId")?;
    let (me, _) = signed(ctx, w, &a.database_id, true)?;
    if me.get("kind").and_then(Value::as_str) != Some("human") {
        return Err(fail("forbidden", "Only a person can publish a form"));
    }
    let forms = list_forms_for(ctx, w, &me, &a.database_id)?;
    let form = forms.iter().find(|f| str_of(f, "_id") == a.form_id).ok_or_else(no_form)?;
    let current: bool = w
        .conn()
        .query_row(
            "select exists(select 1 from databaseFormPublications where formId = ?1 and publicationId = ?2)",
            params![a.form_id, publication_of(form)],
            |row| row.get(0),
        )
        .map_err(anyhow::Error::from)?;
    let changed = a.regenerate == Some(true) || !current && (a.enabled || form.get("publishedBy").is_none());
    let mut patch = fields(json!({ "enabled": a.enabled, "publishedBy": me["_id"] }));
    if changed {
        let publication_id = random_uuid();
        let token = format!("{}{}", random_uuid().replace('-', ""), random_uuid().replace('-', ""));
        w.conn()
            .execute(
                "insert into databaseFormPublications values (?1, ?2, ?3, ?4)
                 on conflict(formId) do update set publicationId = excluded.publicationId,
                    token = excluded.token, tokenHash = excluded.tokenHash",
                params![a.form_id, publication_id, token, sha256(&token)],
            )
            .map_err(anyhow::Error::from)?;
        patch.insert("publicationId".into(), json!(publication_id));
    }
    w.patch(Table::DatabaseForms, &a.form_id, patch)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FormArgs {
    database_id: String,
    form_id: String,
}

/// TS: databaseForms.ts:170 remove
fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: FormArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    id_arg(&a.form_id, Table::DatabaseForms, "formId")?;
    let (me, database) = signed(ctx, w, &a.database_id, true)?;
    remove_form_for(ctx, w, &me, &database, &a.form_id)?;
    Ok(Value::Null)
}

/// TS: databaseForms.ts:179 removeFormFor
pub(crate) fn remove_form_for(ctx: &Ctx, w: &Write, me: &Doc, database: &Value, form_id: &str) -> AppResult<()> {
    let forms = list_forms_for(ctx, w, me, database["_id"].as_str().unwrap_or_default())?;
    let form = forms.iter().find(|f| str_of(f, "_id") == form_id).ok_or_else(no_form)?;
    w.delete(Table::DatabaseForms, form_id)?;
    // The form's own actor, which is never a person (TS: hub/tests/membership-gate.test.ts).
    if let Some(actor) = local_form_actor(w, form)? {
        w.patch(Table::Members, &actor, fields(json!({ "removed": true })))?;
    }
    w.conn().execute("delete from meta where key = ?1", [actor_key(form_id)]).map_err(anyhow::Error::from)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WatchArgs {
    database_id: String,
    watching: bool,
}

/// TS: databaseForms.ts:190 watch
fn watch(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: WatchArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, w, &a.database_id, false)?;
    let mut watchers: Vec<Value> =
        database["watchers"].as_array().into_iter().flatten().filter(|id| **id != me["_id"]).cloned().collect();
    if a.watching {
        watchers.push(me["_id"].clone());
    }
    if watchers.len() > 1000 {
        return Err(fail("bad_request", "Watcher limit reached"));
    }
    w.patch(Table::Databases, &a.database_id, fields(json!({ "watchers": watchers })))?;
    Ok(Value::Null)
}

/// A published form as the public page sees it now: the form with only its live questions and the defaults
/// the schema still takes, its database and who published it.
struct Active {
    form: Value,
    fields: Vec<Value>,
    defaults: Value,
    database: Doc,
    publisher: Doc,
}

pub(crate) fn valid_form_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9'))
}

#[derive(Clone, Copy)]
pub(crate) struct FormLink<'a> {
    pub token: &'a str,
    /// The tunnel can publish only its configured workspace. Loopback keeps its existing scope.
    pub workspace: Option<&'a str>,
}

/// TS: databaseForms.ts:202 active
fn active(ctx: &Ctx, r: &Read, link: FormLink<'_>) -> AppResult<Option<Active>> {
    if !valid_form_token(link.token) {
        return Ok(None);
    }
    let publication: Option<(String, String)> = r
        .conn()
        .query_row(
            "select formId, publicationId from databaseFormPublications where tokenHash = ?1 and (token = ?2 or token is null)
             group by tokenHash having count(*) = 1",
            params![sha256(link.token), link.token],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    let Some((form_id, publication_id)) = publication else { return Ok(None) };
    let Some(form) = r.get(Table::DatabaseForms, &form_id)?.filter(|row| publication_of(row) == publication_id) else {
        return Ok(None);
    };
    if link.workspace.is_some_and(|workspace| str_of(&form, "workspaceId") != workspace) {
        return Ok(None);
    }
    let Some(published_by) = form.get("publishedBy").and_then(Value::as_str).filter(|_| truthy(form.get("enabled")))
    else {
        return Ok(None);
    };
    let database = r.get(Table::Databases, str_of(&form, "databaseId"))?;
    let publisher = r.get(Table::Members, published_by)?;
    let (Some(database), Some(publisher)) = (database, publisher) else { return Ok(None) };
    if link.workspace.is_some_and(|workspace| str_of(&database, "workspaceId") != workspace)
        || truthy(database.get("archived"))
        || truthy(publisher.get("removed"))
        || !same_workspace(publisher.get("workspaceId"), database.get("workspaceId"))
        || !access(ctx, r, &publisher).can(&Place::of(&database), Feature::Docs, Level::Edit)?
    {
        return Ok(None);
    }
    // A question whose property was deleted or changed type is left out, and so is a default the schema no
    // longer accepts, so one schema change cannot take the whole form down.
    let properties = database.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let form = Value::Object(form);
    let fields =
        form["fields"].as_array().into_iter().flatten().filter(|f| live_field(properties, f)).cloned().collect();
    let defaults = valid_presets(properties, &form["defaults"], Value::clone);
    Ok(Some(Active { form, fields, defaults, database, publisher }))
}

/// Whether a question's property is still there, of a type a form can ask about. TS: databaseForms.ts:227
pub(crate) fn live_field(properties: &[Value], f: &Value) -> bool {
    properties.iter().any(|p| {
        field(p, "id") == field(f, "propertyId")
            && PUBLIC_TYPES.contains(&field(p, "type").as_str().unwrap_or_default())
    })
}

/// A live question's property, which `active` has checked is there.
fn property_of<'p>(database: &'p Doc, f: &Value) -> Option<&'p Value> {
    database
        .get("properties")
        .and_then(Value::as_array)
        .and_then(|ps| ps.iter().find(|p| field(p, "id") == field(f, "propertyId")))
}

/// The form a public link shows, or null for a link that shows none. TS: databaseForms.ts:229 publicForm
pub(crate) fn public_form(ctx: &Ctx, r: &Read, link: FormLink<'_>) -> AppResult<Value> {
    let Some(current) = active(ctx, r, link)? else { return Ok(Value::Null) };
    let questions: Vec<Value> = current
        .fields
        .iter()
        .filter_map(|f| {
            let p = property_of(&current.database, f)?;
            let mut q = f.as_object().cloned().unwrap_or_default();
            q.insert("type".into(), p["type"].clone());
            if let Some(options) = p.pointer("/settings/options").and_then(Value::as_array) {
                q.insert(
                    "options".into(),
                    json!(options.iter().map(|o| json!({ "id": o["id"], "name": o["name"] })).collect::<Vec<_>>()),
                );
            }
            for key in ["min", "max"] {
                if let Some(v) = p.get("settings").and_then(|s| s.get(key)) {
                    q.insert(key.into(), v.clone());
                }
            }
            Some(Value::Object(q))
        })
        .collect();
    let mut out = json!({ "name": current.form["name"], "thankYou": current.form["thankYou"], "fields": questions });
    if let Some(redirect) = current.form.get("redirect") {
        out["redirect"] = redirect.clone();
    }
    Ok(out)
}

/// A hit on the bot trap. It is counted for the form on its own and never touches the budgets people share.
/// TS: databaseForms.ts:254 trap
pub(crate) fn trap(ctx: &Ctx, w: &Write, link: FormLink<'_>, now: f64) -> AppResult<Value> {
    if let Some(current) = active(ctx, w, link)? {
        let _ = limit(w, &FORM_TRAPPED, current.form["_id"].as_str().unwrap_or_default(), 1.0, now)?;
    }
    Ok(Value::Null)
}

/// Whether a response may be sent now: `ok`, `limited` or `unavailable`. `client_ip` is the address the
/// transport reports. TS: databaseForms.ts:263 attempt
pub(crate) fn attempt(ctx: &Ctx, w: &Write, client_ip: Option<&str>, link: FormLink<'_>, now: f64) -> AppResult<Value> {
    let Some(current) = active(ctx, w, link)? else { return Ok(json!("unavailable")) };
    // Keyed by the address the transport reports. A forwarded header the caller typed would let one sender
    // rotate through as many buckets as it likes.
    let ip = limit(w, &FORM_IP, &caller_key(client_ip), 1.0, now)?.is_ok();
    let form = limit(w, &FORM_TOTAL, current.form["_id"].as_str().unwrap_or_default(), 1.0, now)?.is_ok();
    Ok(json!(if ip && form { "ok" } else { "limited" }))
}

/// What a respondent is told when an answer does not read as its type.
fn answer_error(kind: &str) -> &'static str {
    match kind {
        "number" => "Enter a number within the allowed range.",
        "phone" => "Enter a valid phone number.",
        "email" => "Enter a valid email address.",
        "url" => "Enter a full http or https link.",
        "date" => "Enter a valid date.",
        "select" | "status" => "Choose an available option.",
        "multi_select" => "Choose available options.",
        _ => "Please check this answer.",
    }
}

/// Saves a response as a row of the form's database, made by the form's actor, and tells the database's
/// watchers. Answers `{ invalid: true }`, `{ errors }`, `{ full: true }` or null when saved.
/// TS: databaseForms.ts:276 submit
pub(crate) fn submit(ctx: &Ctx, w: &Write, link: FormLink<'_>, answers: &Value, now: f64) -> AppResult<Value> {
    // A form disabled or unpublished since the page loaded must not report a saved response.
    let Some(Active { form, fields: questions, defaults, database, publisher }) = active(ctx, w, link)? else {
        return Err(fail("not_found", "This form is no longer available"));
    };
    let Some(answers) = answers.as_object().filter(|a| a.len() <= 100) else { return Ok(json!({ "invalid": true })) };
    let mut values = Map::new();
    let mut errors = Map::new();
    // Only the form's own questions are read. An answer to one that was removed since the page loaded, or to
    // a property the form never showed, is left out; it cannot reach a hidden property.
    for f in &questions {
        let Some(p) = property_of(&database, f) else { continue };
        let id = field(p, "id").as_str().unwrap_or_default().to_owned();
        let raw = answers.get(field(f, "propertyId").as_str().unwrap_or_default()).unwrap_or(&Value::Null);
        let empty = match raw {
            Value::Null => true,
            Value::String(s) => js_trim(s).is_empty(),
            Value::Array(a) => a.is_empty(),
            _ => false,
        };
        if empty && f.get("required") == Some(&Value::Bool(true)) {
            errors.insert(id.clone(), json!("Please answer this question."));
        }
        if empty {
            continue;
        }
        let kind = field(p, "type").as_str().unwrap_or_default();
        let longest = if kind == "text" { FORM_TEXT_LIMIT } else { 2000 };
        if raw.as_str().is_some_and(|s| js_len(s) > longest) {
            let shown = if kind == "text" { "20,000" } else { "2,000" };
            errors.insert(id, json!(format!("Use at most {shown} characters.")));
            continue;
        }
        let parsed = match raw {
            Value::String(s) => parse_cell(s, p, &json!({})).map_err(|_| ()),
            other => Ok(other.clone()),
        };
        match parsed.and_then(|v| validate_cell(p, &v).map_err(|_| ())) {
            Ok(v) => {
                values.insert(id, v);
            }
            Err(()) => {
                errors.insert(id, json!(answer_error(kind)));
            }
        }
    }
    if !errors.is_empty() {
        return Ok(json!({ "errors": errors }));
    }
    let properties = database.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let defaults = preset_relations(ctx, w, &publisher, properties, &fields(defaults))?;
    let mut row = values;
    row.extend(defaults);
    let row = Value::Object(row);
    validate_values(database.get("properties").unwrap_or(&Value::Null), &row)?;
    let form_id = form["_id"].as_str().unwrap_or_default();
    // The day's allowance is used up only by a response that is saved: anything that fails below rolls this
    // back with the rest.
    let daily = form["dailyLimit"].as_f64().unwrap_or(FORM_DAILY_DEFAULT);
    if !room_today(w, form_id, daily, now)? {
        return Ok(json!({ "full": true }));
    }
    let _ = limit(w, &FORM_DAILY, form_id, 1.0, now)?;
    let actor_id = ensure_form_actor(w, form.as_object().ok_or_else(no_form)?)?;
    let database_id = str_of(&database, "_id");
    let result = add_for(
        ctx,
        w,
        &publisher,
        database_id,
        &json!([row]),
        AddRows { key_property: None, batch_id: None, template: None, actor_id: Some(actor_id.clone()) },
    )?;
    let row_id = result["ids"][0].as_str().unwrap_or_default();
    let page_id = ensure_page_for(ctx, w, &publisher, database_id, row_id)?;
    w.patch(Table::Docs, &page_id, fields(json!({ "createdBy": actor_id, "updatedBy": actor_id })))?;
    let viewer = viewer_for(&publisher);
    for id in database.get("watchers").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        let Some(watcher) = w.get(Table::Members, id)? else { continue };
        if !truthy(watcher.get("removed"))
            && same_workspace(watcher.get("workspaceId"), database.get("workspaceId"))
            && access(ctx, w, &watcher).can(&Place::of(&database), Feature::Docs, Level::View)?
        {
            notify(
                w,
                &viewer,
                id,
                Notice {
                    workspace_id: str_of(&database, "workspaceId").to_owned(),
                    kind: "form_response",
                    actor_id: Some(actor_id.clone()),
                    title: format!("New response to {}", form["name"].as_str().unwrap_or_default()),
                    doc_id: Some(page_id.clone()),
                    ..Notice::default()
                },
            )?;
        }
    }
    Ok(Value::Null)
}

/// TS: databaseForms.ts:363 watching
fn watching(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DatabaseArgs = args(a)?;
    id_arg(&a.database_id, Table::Databases, "databaseId")?;
    let (me, database) = signed(ctx, r, &a.database_id, false)?;
    let on = database["watchers"].as_array().is_some_and(|ws| ws.contains(&me["_id"]));
    check(&viewer_for(&me), fields(database), &in_workspace)
        .map(|d| d.map(|_| json!(on)))
        .ok_or_else(|| fail("not_found", "No such database"))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[test]
fn local_publication_survives_restart_but_shared_operations_do_not_serve_it() {
    use crate::functions::world::World;
    use crate::App;
    use krnl_store::Store;
    use std::sync::Arc;

    let mut home = World::new("form-publication");
    let database = home.ok(
        &home.owner,
        "databases:create",
        json!({
            "workspaceId":home.ws,"name":"Survey","properties":[{"id":"title","name":"Title","type":"title"}]
        }),
    );
    let form = home.ok(
        &home.owner,
        "databaseForms:save",
        json!({
            "databaseId":database,"name":"Survey","fields":[
                {"propertyId":"title","label":"Title","help":"","required":true}
            ],"defaults":{},"thankYou":"Thank you"
        }),
    );
    let publish = |home: &World, enabled, regenerate| {
        home.ok(
            &home.owner,
            "databaseForms:publish",
            json!({
                "databaseId":database,"formId":form,"enabled":enabled,"regenerate":regenerate
            }),
        );
    };
    let form_token = |home: &World| {
        home.ok(&home.owner, "databaseForms:list", json!({"databaseId":database}))[0]["token"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let home_owner = home.owner.clone();
    let available = |app: &App, token: &str| {
        let ctx = Ctx::new(app, &home_owner);
        app.store.read(|r| Ok(!public_form(&ctx, r, FormLink { token, workspace: None })?.is_null())).unwrap()
    };
    publish(&home, true, false);
    let original = form_token(&home);
    let (ops, _) = home.app.store.ops_since(0, 10_000).unwrap();
    assert!(ops
        .iter()
        .filter(|op| op.table == Table::DatabaseForms.number())
        .all(|op| { !matches!(op.field.as_str(), "token" | "tokenHash") }));
    let peer = World::new("form-publication-peer");
    peer.app.store.write(|w| w.apply(&ops)).unwrap();
    let peer_form = peer.app.store.read(|r| r.get(Table::DatabaseForms, form.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(peer_form["enabled"], true);
    assert!(!available(&peer.app, &original));

    let path = home.app.store.path().to_owned();
    let World { app, owner, ws, general, me } = home;
    drop(app);
    home = World {
        app: Arc::new(App::new(Store::open(&path, &[6; 32]).unwrap(), owner.clone(), None)),
        owner,
        ws,
        general,
        me,
    };
    assert_eq!(form_token(&home), original);
    assert!(available(&home.app, &original));
    publish(&home, true, true);
    let replacement = form_token(&home);
    assert_ne!(original, replacement);
    assert!(!available(&home.app, &original));
    assert!(available(&home.app, &replacement));
    publish(&home, false, false);
    assert_eq!(form_token(&home), replacement);
    assert!(!available(&home.app, &replacement));
    home.patch(Table::DatabaseForms, form.as_str().unwrap(), json!({"enabled":true,"publicationId":"peer"}));
    assert!(!available(&home.app, &replacement));
}
