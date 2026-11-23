//! Workspace administration through the agent API: project settings, room codes, membership and
//! the workspace name. TS: hub/convex/agentApi.ts:113, :947-979, :2030-2055, :2357-2445.

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

use super::args::{fits, need_max, optional_ref, shown, Args, TEXT_MAX};
use super::names::{member_for, project_for, workspace_projects};
use super::shapes::iso;
use super::writes::plain;
use super::Verified;
use crate::access::{decider_for, granted_perms, is_admin, unique, Decision, Feature, Level, Perms};
use crate::functions::colors::pick_color;
use crate::functions::database_shared::ordered_keys;
use crate::functions::js::{js_slice, js_trim, truthy};
use crate::functions::knowledge::agent::knowledge_enum;
use crate::functions::members::{
    apply_access_for, apply_role_for, remove_member_for, set_access_for, set_role_for, Role,
};
use crate::functions::project_keys::{insert_project, NewProject, KEY_MAX};
use crate::functions::projects::{update_project_for, ProjectPatch};
use crate::functions::rooms::{create_code_for, list_codes_for, normalise_room_code, revoke_code_for, CreateCodeArgs};
use crate::functions::str_of;
use crate::functions::workspaces::{update_workspace, WORKSPACE_NAME_MAX};
use crate::rpc::Ctx;

const LEVELS: [&str; 4] = ["none", "view", "comment", "edit"];
const FEATURE_NAMES: [&str; 5] = ["chat", "issues", "docs", "boards", "agents"];
const ROLES: [&str; 4] = ["owner", "admin", "member", "guest"];
use crate::functions::working_rules::AGENTS_CANNOT_WRITE;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

// TS: hub/convex/agentApi.ts:113 (newText)
pub(super) fn new_text<'a>(a: &'a Args, k: &str, max: usize, kept: fn(&str) -> &str) -> AppResult<Option<&'a str>> {
    match a.get(k) {
        None => Ok(None),
        Some(Value::String(x)) => {
            fits(k, kept(x), max)?;
            Ok(Some(x))
        }
        Some(_) => Err(bad(format!("{k} must be text"))),
    }
}

// TS: hub/convex/agentApi.ts:951 (permsArg)
fn perms_arg(a: &Args, k: &str, base: Perms) -> AppResult<Perms> {
    let x = a
        .get(k)
        .and_then(Value::as_object)
        .ok_or_else(|| bad(format!("{k} must be an object like {{\"chat\": \"edit\", \"docs\": \"view\"}}")))?;
    let mut out = base;
    for f in ordered_keys(x, true) {
        let level = &x[f];
        if !FEATURE_NAMES.contains(&f) {
            return Err(bad(format!("{k} takes {}; not {f}", FEATURE_NAMES.join(", "))));
        }
        let level = match level.as_str() {
            Some("none") => Level::None,
            Some("view") => Level::View,
            Some("comment") => Level::Comment,
            Some("edit") => Level::Edit,
            _ => return Err(bad(format!("{k}.{f} must be one of {}; got {}", LEVELS.join(", "), shown(level)))),
        };
        match f {
            "chat" => out.chat = level,
            "issues" => out.issues = level,
            "docs" => out.docs = level,
            "boards" => out.boards = level,
            "agents" => out.agents = level,
            _ => unreachable!(),
        }
    }
    Ok(out)
}

// TS: hub/convex/agentApi.ts:963 (wholeArg)
fn whole_arg(a: &Args, k: &str, min: f64, max: f64) -> AppResult<Option<f64>> {
    let Some(x) = a.get(k) else { return Ok(None) };
    match x.as_f64() {
        Some(n) if n.is_finite() && n.fract() == 0.0 && (min..=max).contains(&n) => Ok(Some(n)),
        _ => Err(bad(format!("{k} must be a whole number from {min} to {max}; got {}", shown(x)))),
    }
}

// TS: hub/convex/agentApi.ts:970 (roleArg)
fn role_arg(a: &Args, allowed: &[&str]) -> AppResult<Option<Role>> {
    let Some(x) = a.get("role") else { return Ok(None) };
    if !x.as_str().is_some_and(|s| allowed.contains(&s)) {
        return Err(bad(format!("role must be one of {}; got {}", allowed.join(", "), shown(x))));
    }
    Ok(Some(match x.as_str() {
        Some("owner") => Role::Owner,
        Some("admin") => Role::Admin,
        Some("member") => Role::Member,
        Some("guest") => Role::Guest,
        _ => unreachable!(),
    }))
}

// TS: hub/convex/agentApi.ts:977 (otherMember)
fn other_member(r: &Read, me: &Doc, a: &Args) -> AppResult<Doc> {
    Ok(member_for(r, me, Some(need_max(a, "member", 100)?))?.expect("a required member names one"))
}

// TS: hub/convex/agentApi.ts:2030 (project_update)
pub(super) fn project_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need_max(a, "project", 200)?))?.expect("a required project names one");
    if a.contains_key("rules") {
        return Err(AppError::app("forbidden", AGENTS_CANNOT_WRITE));
    }
    if ["name", "key", "color", "description", "status"].iter().all(|f| !a.contains_key(*f)) {
        return Err(bad("Give a name, key, color, description or status"));
    }
    let key = new_text(a, "key", 50, js_trim)?;
    if key.is_some_and(|k| {
        k.to_uppercase().chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).count() > KEY_MAX
    }) {
        return Err(bad(format!("key has more than {KEY_MAX} letters and digits; the limit is {KEY_MAX}")));
    }
    let patch = ProjectPatch {
        name: new_text(a, "name", 80, js_trim)?.map(str::to_owned),
        key: key.map(str::to_owned),
        color: new_text(a, "color", 20, js_trim)?.map(str::to_owned),
        description: new_text(a, "description", 2000, |x| x)?.map(str::to_owned),
        status: knowledge_enum(a, "status", &["active", "paused", "done", "archived"])?
            .map(|s| serde_json::from_value(json!(s)).expect("a checked project status")),
    };
    update_project_for(ctx, w, me, &project, patch)?;
    let now = w.get(Table::Projects, id(&project))?.expect("the changed project exists");
    let mut out = Args::new();
    out.insert("id".into(), now["_id"].clone());
    for k in ["name", "key", "color", "description", "status"] {
        if let Some(v) = now.get(k) {
            out.insert(k.into(), v.clone());
        }
    }
    Ok(plain(Value::Object(out)))
}

// TS: hub/convex/agentApi.ts:2052 (project_add), :443 (projectFor's create path)
pub(super) fn project_add(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let reference = need_max(a, "name", 80)?;
    let project = match project_for(ctx, w, me, Some(reference)) {
        Ok(p) => p.expect("a required project names one"),
        Err(e @ AppError::App { code: "not_found", .. }) => {
            // Keep the finder's refusal for a hidden project. Only a name nobody has creates one.
            let lower = js_trim(reference).to_lowercase();
            let known = workspace_projects(w, str_of(me, "workspaceId"), 500)?.iter().any(|p| {
                id(p) == reference
                    || str_of(p, "name").to_lowercase() == lower
                    || str_of(p, "key").to_lowercase() == lower
            });
            if known {
                return Err(e);
            }
            if str_of(me, "role") == "guest" {
                return Err(AppError::app("forbidden", "This agent cannot create projects"));
            }
            insert_project(
                w,
                str_of(me, "workspaceId"),
                js_slice(js_trim(reference), 80),
                pick_color(reference),
                NewProject::default(),
            )?
        }
        Err(e) => return Err(e),
    };
    Ok(plain(json!({ "id": project["_id"], "name": project["name"], "key": project["key"] })))
}

// TS: hub/convex/agentApi.ts:2357 (invites)
pub(super) fn invites(ctx: &Ctx, r: &Read, me: &Doc, _: &Args) -> AppResult<Visible<Value>> {
    if !is_admin(&decider_for(ctx, r, me, Decision::Decide)?) {
        return Err(AppError::app("forbidden", "Only an owner or admin can see room codes"));
    }
    let listed = list_codes_for(r, me)?.into_inner();
    let mut out = Vec::new();
    for c in listed.as_array().expect("codes are a list") {
        let mut row = json!({ "id": c["_id"], "code": c["display"], "role": c["role"], "perms": c["perms"],
            "uses": c["uses"], "revoked": c["revoked"], "created": iso(c["createdAt"].as_f64().unwrap_or(0.0))? });
        if truthy(c.get("projectName")) {
            row["project"] = c["projectName"].clone();
        }
        if truthy(c.get("maxUses")) {
            row["maxUses"] = c["maxUses"].clone();
        }
        if truthy(c.get("expiresAt")) {
            row["expires"] = json!(iso(c["expiresAt"].as_f64().unwrap_or(0.0))?);
        }
        out.push(row);
    }
    Ok(plain(json!(out)))
}

// TS: hub/convex/agentApi.ts:2375 (invite_create)
pub(super) fn invite_create(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, optional_ref(a, "project", TEXT_MAX)?)?;
    let role = role_arg(a, &["admin", "member", "guest"])?;
    let perms = if a.contains_key("perms") { Some(perms_arg(a, "perms", Perms::ALL_EDIT)?) } else { None };
    let args = CreateCodeArgs {
        workspace_id: str_of(me, "workspaceId").to_owned(),
        project_id: project.as_ref().map(|p| id(p).to_owned()),
        role,
        perms: perms.map(|p| serde_json::from_value(json!(p)).expect("all permission fields")),
        max_uses: whole_arg(a, "max_uses", 1.0, 10_000.0)?,
        expires_in_days: whole_arg(a, "expires_in_days", 1.0, 365.0)?,
    };
    let made = create_code_for(ctx, w, me, args)?;
    let code = w.get(Table::RoomCodes, made["id"].as_str().expect("code id"))?.expect("the new code exists");
    let mut out = json!({ "id": made["id"], "code": made["display"], "role": code["role"], "perms": code["perms"] });
    if let Some(project) = project {
        out["project"] = project["name"].clone();
    }
    Ok(plain(out))
}

// TS: hub/convex/agentApi.ts:2390 (invite_revoke)
pub(super) fn invite_revoke(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let reference = need_max(a, "code", 100)?;
    let by_id = if is_id_of(reference, Table::RoomCodes) { w.get(Table::RoomCodes, reference)? } else { None };
    let code = match by_id {
        Some(c) => Some(c),
        None => w.first(Table::RoomCodes, &[("code", json!(normalise_room_code(reference)))])?,
    };
    let code = code
        .filter(|c| c.get("workspaceId") == me.get("workspaceId"))
        .ok_or_else(|| AppError::app("not_found", "No such room code. The invites tool lists them."))?;
    revoke_code_for(ctx, w, me, &code)?;
    Ok(plain(json!({ "ok": true, "code": code["display"] })))
}

// TS: hub/convex/agentApi.ts:2400 (member_role)
pub(super) fn member_role(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (_, reply) = role_change(ctx, w, me, a, false)?;
    Ok(plain(reply))
}

pub(crate) enum SignedMemberChange {
    Role { target: Doc, role: krnl_identity::Role },
    Access { target: Doc, project: Option<String>, before: Perms, after: Perms },
}

pub(crate) fn trial_member_policy(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    action: &str,
    args: &Value,
) -> AppResult<(SignedMemberChange, Value)> {
    let args = super::args_of(args);
    match action {
        "member_role" => role_change(ctx, w, me, &args, true),
        "member_access" => access_change(ctx, w, me, &args, true),
        _ => unreachable!("registered member policy action"),
    }
}

fn role_change(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, signed_trial: bool) -> AppResult<(SignedMemberChange, Value)> {
    let target = other_member(w, me, a)?;
    let role = role_arg(a, &ROLES)?.ok_or_else(|| bad(format!("role is required: one of {}", ROLES.join(", "))))?;
    if signed_trial {
        apply_role_for(ctx, w, me, &target, role)?;
    } else {
        set_role_for(ctx, w, me, &target, role)?;
    }
    let reply = json!({ "member": target["name"], "role": role.name() });
    Ok((SignedMemberChange::Role { target, role: role.signed() }, reply))
}

// TS: hub/convex/agentApi.ts:2409 (member_access)
pub(super) fn member_access(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (_, reply) = access_change(ctx, w, me, a, false)?;
    Ok(plain(reply))
}

fn access_change(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    signed_trial: bool,
) -> AppResult<(SignedMemberChange, Value)> {
    let target = other_member(w, me, a)?;
    let project = project_for(ctx, w, me, optional_ref(a, "project", TEXT_MAX)?)?;
    let Some(asked) = a.get("perms") else {
        return Err(bad("perms is required: an object like {\"chat\": \"edit\"}, or null to remove the grant"));
    };
    let project_id = project.as_ref().map(id);
    let grant_of = || -> AppResult<Option<Perms>> {
        unique(w, Table::Grants, &[("memberId", target["_id"].clone()), ("projectId", json!(project_id))])?
            .map(|g| Perms::of(&g["perms"]))
            .transpose()
    };
    let before = if signed_trial || !asked.is_null() { grant_of()?.unwrap_or(Perms::NONE) } else { Perms::NONE };
    let perms = if asked.is_null() { None } else { Some(perms_arg(a, "perms", before)?) };
    if signed_trial {
        apply_access_for(ctx, w, me, &target, project_id, perms)?;
    } else {
        set_access_for(ctx, w, me, &target, project_id, perms)?;
    }
    let effective = granted_perms(w, &target, project_id)?;
    let grant = grant_of()?;
    let wider: Vec<&str> = if let (Some(_), Some(grant)) = (&project, grant) {
        Feature::ALL.into_iter().filter(|f| effective.get(*f) != grant.get(*f)).map(Feature::name).collect()
    } else {
        Vec::new()
    };
    let mut out = json!({ "member": target["name"], "grant": grant, "perms": effective });
    if let Some(project) = &project {
        out["project"] = project["name"].clone();
    }
    if !wider.is_empty() {
        out["note"] = json!(format!("Their workspace-wide access is wider for {}, so that counts here too. Change it with member_access and no project.", wider.join(", ")));
    }
    let change = SignedMemberChange::Access {
        target,
        project: project_id.map(str::to_owned),
        before,
        after: grant.unwrap_or(Perms::NONE),
    };
    Ok((change, out))
}

// TS: hub/convex/agentApi.ts:2432 (member_remove)
pub(super) fn member_remove(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let target = confirmed_removal_target(w, me, a)?;
    remove_member_for(ctx, w, me, &target)?;
    Ok(plain(json!({ "ok": true, "removed": target["name"] })))
}

fn confirmed_removal_target(r: &Read, me: &Doc, a: &Args) -> AppResult<Doc> {
    let target = other_member(r, me, a)?;
    if js_trim(need_max(a, "confirm", 100)?) != str_of(&target, "name") {
        return Err(bad(format!("Type {} as confirm to remove them", str_of(&target, "name"))));
    }
    Ok(target)
}

pub(crate) fn authorize_removal_target(ctx: &Ctx, r: &Read, me: &Doc, args: &Value) -> AppResult<Doc> {
    let target = confirmed_removal_target(r, me, &super::args_of(args))?;
    crate::functions::members::validate_remove_member_for(ctx, r, me, &target)?;
    Ok(target)
}

// TS: hub/convex/agentApi.ts:2440 (workspace_update)
pub(super) fn workspace_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let name = new_text(a, "name", WORKSPACE_NAME_MAX, js_trim)?.ok_or_else(|| bad("Give a new name"))?;
    update_workspace(ctx, w, me, Some(name), None)?;
    let workspace = w.get(Table::Workspaces, str_of(me, "workspaceId"))?.expect("the changed workspace exists");
    Ok(plain(json!({ "name": workspace["name"] })))
}
