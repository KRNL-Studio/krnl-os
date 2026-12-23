//! Room codes: an owner or admin makes, lists and revokes them, and anyone signed in enters a
//! workspace or one of its projects with one. A port of hub/convex/rooms.ts, with
//! hub/shared/roomCode.ts and the rate limiter's token bucket it takes guesses from.

use std::collections::BTreeMap;
use std::sync::{Mutex, PoisonError};

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::js::{js_number, js_number_text, truthy};
use super::members::{bad, for_change, forbidden, workspace_args, PermsArg, Role, GUEST_NEEDS_PROJECT};
use super::sharing::maker_may_share;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access_changed, assert_open, clear_grants, closing_at, decider_for, in_workspace, is_admin, require_member,
    require_user, unique, viewer_for, Decision, Perms,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("rooms:createCode", Run::Mutation(create_code)),
    ("rooms:listCodes", Run::Query(list_codes)),
    ("rooms:revokeCode", Run::Mutation(revoke_code)),
    ("rooms:enter", Run::Mutation(enter)),
];

// No 0/O, 1/I/L: a code is read aloud and typed from a screenshot.
const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/// Codes listed for an owner or admin, newest first.
const LISTED: usize = 200;

pub(super) const DAY_MS: f64 = 86_400_000.0;

const BAD: &str = "That code does not open anything. Check it and try again.";

fn new_code() -> String {
    let mut bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

/// The stored form of a code: upper case, with everything that is not a letter or a digit dropped.
/// People paste a code from a chat, a screenshot or a document, so it can come with the dash, with
/// spaces, in lower case, or with a typographic dash or a hidden character. TS: hub/shared/roomCode.ts:12
pub(crate) fn normalise_room_code(raw: &str) -> String {
    raw.to_uppercase().chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).collect()
}

/// The code as people read it, XXXX-XXXX. TS: hub/shared/roomCode.ts:17
fn display_room_code(code: &str) -> String {
    let (a, b) = code.split_at(code.len().min(4));
    format!("{a}-{b}")
}

/* ------------------------------------------------------------------ guesses */

/// `enterCode`: 10 tries a minute per person, 10 at once. Codes are short enough to type, so
/// guessing them must be slow. TS: hub/convex/rooms.ts:12
const TRIES_RATE: f64 = 10.0;
const TRIES_PERIOD_MS: f64 = 60_000.0;
const TRIES_CAPACITY: f64 = 10.0;

// TS: the rate limiter keeps each bucket in its component's `rateLimits` table, which the store does
// not have; here each person's bucket is held in memory, as a value and when it was last taken from.
static TRIES: Mutex<BTreeMap<String, (f64, f64)>> = Mutex::new(BTreeMap::new());

/// Takes one try from a person's bucket, or says how many milliseconds until there is one. A try
/// refused takes nothing. TS: @convex-dev/rate-limiter `calculateRateLimit`, token bucket
fn take_try(user_id: &str, now: f64) -> Result<(), f64> {
    let mut tries = TRIES.lock().unwrap_or_else(PoisonError::into_inner);
    let (value, at) = tries.get(user_id).copied().unwrap_or((TRIES_CAPACITY, now));
    let rate = TRIES_RATE / TRIES_PERIOD_MS;
    let value = (value + (now - at) * rate).min(TRIES_CAPACITY) - 1.0;
    if value < 0.0 {
        return Err(-value / rate);
    }
    tries.insert(user_id.to_owned(), (value, now));
    Ok(())
}

/// Takes a try as `take_try` does, and gives it back if the write does not commit: in TS the bucket
/// is a row, so a mutation that throws rolls its count back too. A wrong code is an answer, which
/// commits, so guessing stays slow.
fn take_try_in(w: &Write, user_id: &str, now: f64) -> Result<(), f64> {
    take_try(user_id, now)?;
    let user_id = user_id.to_owned();
    // One try back, not the bucket as it was: the buckets are the process's, so another store's
    // write may have taken one meanwhile, and that one stays taken.
    w.on_rollback(move || {
        let mut tries = TRIES.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((value, _)) = tries.get_mut(&user_id) {
            *value = (*value + 1.0).min(TRIES_CAPACITY);
        }
    });
    Ok(())
}

/* ------------------------------------------------------------------ making, listing, revoking */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateCodeArgs {
    pub(super) workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub(super) project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub(super) role: Option<Role>,
    #[serde(default, deserialize_with = "optional")]
    pub(super) perms: Option<PermsArg>,
    #[serde(default, deserialize_with = "optional")]
    pub(super) max_uses: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub(super) expires_in_days: Option<f64>,
}

// TS: hub/convex/rooms.ts:42
pub fn create_code(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: CreateCodeArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &a.project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    let me = require_member(ctx, w, &a.workspace_id)?;
    create_code_for(ctx, w, &me, a)
}

/* Room codes, for the browser and for agents over the API (KOB-141). Making and revoking them is an
owner's or admin's decision: an agent makes it as its device's owner, never in a run (decider_for). */

// TS: hub/convex/rooms.ts:59
pub(crate) fn create_code_for(ctx: &Ctx, w: &Write, me: &Doc, a: CreateCodeArgs) -> AppResult<Value> {
    if ctx.app.provisioned_workspace.is_some() {
        return Err(forbidden("Use a KRNL Cloud invitation to join this workspace"));
    }
    let workspace_id = str_of(me, "workspaceId");
    if !is_admin(&decider_for(ctx, w, me, Decision::Decide)?) {
        return Err(forbidden("Only an owner or admin can make room codes"));
    }
    assert_open(w, workspace_id)?;
    if let Some(p) = &a.project_id {
        if w.get(Table::Projects, p)?.is_none_or(|p| str_of(&p, "workspaceId") != workspace_id) {
            return Err(AppError::app("not_found", "No such project"));
        }
    }
    let role = a.role.unwrap_or(if a.project_id.is_some() { Role::Guest } else { Role::Member });
    if role == Role::Owner {
        return Err(bad("A code cannot make someone an owner"));
    }
    if role == Role::Guest && a.project_id.is_none() {
        return Err(bad(GUEST_NEEDS_PROJECT));
    }
    // A guest starts at View, a member with everything, unless told otherwise.
    let usual = if role == Role::Guest { Perms::VIEW } else { Perms::ALL_EDIT };
    // A huge number of days makes TS store an infinite time, which the store cannot hold: the
    // nearest finite one keeps the same answer, long expired or never.
    let expires = a.expires_in_days.filter(|d| *d != 0.0 && !d.is_nan());
    let row = insert_code(
        w,
        me,
        NewCode {
            project_id: a.project_id.as_deref(),
            role: role.name(),
            perms: a.perms.map_or(usual, Perms::from),
            max_uses: a.max_uses,
            expires_at: expires.map(|days| js_number((now_ms() + days * DAY_MS).clamp(f64::MIN, f64::MAX))),
            email: None,
        },
    )?;
    Ok(json!({ "display": row["display"], "id": row["_id"] }))
}

pub(super) struct NewCode<'a> {
    pub project_id: Option<&'a str>,
    pub role: &'a str,
    pub perms: Perms,
    pub max_uses: Option<f64>,
    pub expires_at: Option<Value>,
    /// The one address it is for (sharing.rs), in lower case.
    pub email: Option<&'a str>,
}

/// Write a new code, once the caller has checked `me` may make it.
pub(super) fn insert_code(w: &Write, me: &Doc, new: NewCode) -> AppResult<Doc> {
    let by_code = Index::get(Table::RoomCodes, "by_code")?;
    let mut code = new_code();
    for _ in 0..5 {
        if for_change(w.walk(&by_code.eq("code", code.as_str()), Order::Asc, None)?, 1, |_| true).is_empty() {
            break;
        }
        code = new_code();
    }
    let display = display_room_code(&code);
    let mut row = fields(json!({
        "code": code,
        "display": display,
        "workspaceId": me["workspaceId"],
        "role": new.role,
        "perms": new.perms,
        "createdBy": me["_id"],
        "uses": 0,
        "revoked": false,
    }));
    if let Some(p) = new.project_id {
        row.insert("projectId".into(), json!(p));
    }
    if let Some(n) = new.max_uses {
        row.insert("maxUses".into(), js_number(n));
    }
    if let Some(at) = new.expires_at {
        row.insert("expiresAt".into(), at);
    }
    if let Some(email) = new.email {
        row.insert("email".into(), json!(email));
    }
    let id = w.insert(Table::RoomCodes, row.clone())?;
    row.insert("_id".into(), json!(id));
    Ok(row)
}

/// Whether a code still lets someone in: not revoked, not past its time and not used up.
pub(super) fn open(c: &Doc, now: f64) -> bool {
    let number = |f: &str| c.get(f).and_then(Value::as_f64);
    !(truthy(c.get("revoked"))
        || number("expiresAt").is_some_and(|at| at < now)
        || number("maxUses").is_some_and(|max| number("uses").unwrap_or(0.0) >= max))
}

// TS: hub/convex/rooms.ts:92
pub fn list_codes(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let me = require_member(ctx, r, &workspace_id)?;
    if !is_admin(&me) {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    }
    list_codes_for(r, &me)
}

/// The workspace's newest room codes, for an owner or admin. TS: hub/convex/rooms.ts:103
pub(crate) fn list_codes_for(r: &Read, me: &Doc) -> Reply {
    let viewer = viewer_for(me);
    let range = Index::get(Table::RoomCodes, "by_workspaceId")?.eq("workspaceId", str_of(me, "workspaceId"));
    let (rows, _) = r.walk(&range, Order::Desc, None)?.visible_page(&viewer, &in_workspace, LISTED);
    let mut out = Vec::new();
    for c in rows {
        let project = match c.get().get("projectId").and_then(Value::as_str) {
            Some(p) => r.get(Table::Projects, p)?,
            None => None,
        };
        let project_name = project.and_then(|p| p.get("name").cloned());
        out.push(c.map(|c| {
            let mut o = json!({
                "_id": c["_id"],
                "createdAt": c["_creationTime"],
                "display": c["display"],
                "perms": c["perms"],
                "revoked": c["revoked"],
                "role": c["role"],
                "uses": c["uses"],
            });
            for k in ["projectId", "maxUses", "expiresAt", "email"] {
                if let Some(v) = c.get(k) {
                    o[k] = v.clone();
                }
            }
            if let Some(n) = project_name {
                o["projectName"] = n;
            }
            o
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevokeCodeArgs {
    code_id: String,
}

// TS: hub/convex/rooms.ts:129
pub fn revoke_code(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RevokeCodeArgs { code_id } = args(a)?;
    id_arg(&code_id, Table::RoomCodes, "codeId")?;
    let c = w.get(Table::RoomCodes, &code_id)?.ok_or_else(|| AppError::app("not_found", "No such code"))?;
    let me = require_member(ctx, w, str_of(&c, "workspaceId"))?;
    revoke_code_for(ctx, w, &me, &c)?;
    Ok(Value::Null)
}

// TS: hub/convex/rooms.ts:140
pub(crate) fn revoke_code_for(ctx: &Ctx, w: &Write, me: &Doc, c: &Doc) -> AppResult<()> {
    if !is_admin(&decider_for(ctx, w, me, Decision::Decide)?) {
        return Err(forbidden("Only an owner or admin can revoke codes"));
    }
    w.patch(Table::RoomCodes, str_of(c, "_id"), fields(json!({ "revoked": true })))?;
    Ok(())
}

/* ------------------------------------------------------------------ entering */

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EnterArgs {
    code: String,
}

fn not_entered(error: impl Into<String>) -> Value {
    json!({ "error": error.into(), "ok": false })
}

/// Enter a room. Makes you a member (or widens what you already have) and says where to go. Every
/// wrong code looks the same, whatever the reason.
///
/// A wrong code is an answer, not an error: a mutation that fails rolls back everything it wrote,
/// the count of tries included, and guessing would then be free.
// TS: hub/convex/rooms.ts:160
pub fn enter(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    if ctx.app.provisioned_workspace.is_some() {
        return Err(forbidden("Use a KRNL Cloud invitation to join this workspace"));
    }
    let EnterArgs { code } = args(a)?;
    let user = require_user(ctx, w)?;
    let user_id = str_of(&user, "_id");
    if let Err(retry_after) = take_try_in(w, user_id, now_ms()) {
        let wait = js_number_text((retry_after / 1000.0).ceil());
        return Ok(not_entered(format!("Too many tries. Wait {wait}s and try again.")));
    }
    let by_code = Index::get(Table::RoomCodes, "by_code")?.eq("code", normalise_room_code(&code));
    let found = for_change(w.walk(&by_code, Order::Asc, None)?, 1, |_| true).pop();
    let now = now_ms();
    // An invitation to one address is not for an account with another. An account with no address on
    // file cannot be told apart, so the code itself, which works once, is what lets it in.
    let email = str_of(&user, "email").trim().to_lowercase();
    let Some(c) = found.filter(|c| {
        let to = str_of(c, "email");
        open(c, now) && (to.is_empty() || email.is_empty() || to == email)
    }) else {
        return Ok(not_entered(BAD));
    };
    let workspace_id = str_of(&c, "workspaceId");
    let Some(workspace) = w.get(Table::Workspaces, workspace_id)? else { return Ok(not_entered(BAD)) };
    // Nobody joins a workspace that is waiting to be deleted (KOB-17).
    if closing_at(w, workspace_id)?.is_some_and(|at| at != 0.0 && !at.is_nan()) {
        return Ok(not_entered("That workspace is being deleted."));
    }
    let project_id = c.get("projectId").and_then(Value::as_str);
    let project = match project_id {
        Some(p) => w.get(Table::Projects, p)?,
        None => None,
    };
    if project_id.is_some() && project.is_none() {
        return Ok(not_entered(BAD));
    }
    // A guest is let into projects, never the whole workspace, so an old code that says so opens
    // nothing. Nor does one whose maker may no longer let people in.
    if (project_id.is_none() && str_of(&c, "role") == "guest") || !maker_may_share(ctx, w, &c, project.as_ref())? {
        return Ok(not_entered(BAD));
    }

    let existing = unique(w, Table::Members, &[("userId", json!(user_id)), ("workspaceId", json!(workspace_id))])?;
    let gone = |m: &Doc| truthy(m.get("removed"));
    let member_id = match &existing {
        None => w.insert(
            Table::Members,
            fields(json!({ "workspaceId": workspace_id, "kind": "human", "userId": user_id, "name": user["name"], "role": c["role"] })),
        )?,
        Some(m) => {
            let id = str_of(m, "_id").to_owned();
            // Someone let back in comes back with what this code grants, not what they had: any grant
            // left from before their removal goes first, so only this code's access is in force.
            if gone(m) {
                clear_grants(w, &id)?;
                w.patch(Table::Members, &id, fields(json!({ "removed": false, "role": c["role"] })))?;
            } else if project_id.is_none() && str_of(m, "role") == "guest" {
                // A code for the whole workspace makes a guest a member, never a guest who sees it all.
                w.patch(Table::Members, &id, fields(json!({ "role": "member" })))?;
            }
            id
        }
    };
    // Owners and admins already reach everything; a member re-entering a code they already used gains
    // nothing. Neither should burn one of the code's uses.
    let elevated = existing.as_ref().is_some_and(|m| !gone(m) && matches!(str_of(m, "role"), "owner" | "admin"));
    let mut used = existing.as_ref().is_none_or(gone);
    if !elevated {
        let room = project_id.map_or(Value::Null, |p| json!(p));
        let grant = unique(w, Table::Grants, &[("memberId", json!(member_id)), ("projectId", room.clone())])?;
        if let Some(g) = grant {
            let had = Perms::of(&g["perms"])?;
            let wider = had.max(Perms::of(&c["perms"])?);
            if wider != had {
                w.patch(Table::Grants, str_of(&g, "_id"), fields(json!({ "perms": wider })))?;
                used = true;
            }
        } else {
            let mut g = fields(json!({ "workspaceId": workspace_id, "memberId": member_id, "perms": c["perms"] }));
            if !room.is_null() {
                g.insert("projectId".into(), room);
            }
            w.insert(Table::Grants, g)?;
            used = true;
        }
    }

    if used {
        if let Some(m) = &existing {
            access_changed(ctx, w, m)?;
        }
        let uses = c.get("uses").and_then(Value::as_f64).unwrap_or(0.0);
        w.patch(Table::RoomCodes, str_of(&c, "_id"), fields(json!({ "uses": js_number(uses + 1.0) })))?;
    }
    w.patch(Table::Users, user_id, fields(json!({ "lastWorkspaceId": workspace_id })))?;
    let name = match &project {
        Some(p) => format!("{} / {}", str_of(&workspace, "name"), str_of(p, "name")),
        None => str_of(&workspace, "name").to_owned(),
    };
    let mut out = json!({ "name": name, "ok": true, "workspaceId": workspace_id });
    if let Some(p) = project_id {
        out["projectId"] = json!(p);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::test_support::test_dir;

    #[test]
    fn codes_are_read_however_they_were_copied() {
        for raw in [
            "ABCD-EF23",
            "abcd-ef23",
            "ABCDEF23",
            "  ABCD-EF23  ",
            "ABCD EF23",
            "ABCD - EF23",
            "ABCD\u{2011}EF23",
            "ABCD\u{2013}EF23",
            "ABCD\u{200b}-EF23",
            "ABCD-EF23\n",
        ] {
            assert_eq!(normalise_room_code(raw), "ABCDEF23", "{raw:?}");
        }
        assert_eq!(display_room_code("ABCDEF23"), "ABCD-EF23");
        let code = new_code();
        assert_eq!(code.len(), 8);
        assert!(code.bytes().all(|b| ALPHABET.contains(&b)), "{code}");
    }

    /// The token bucket: ten tries at once, then one every six seconds, and a refused try takes nothing.
    #[test]
    fn guesses_come_from_a_bucket_of_ten_a_minute() {
        let who = krnl_core::new_id(Table::Users);
        for i in 0..10 {
            assert_eq!(take_try(&who, 1_000.0 + i as f64), Ok(()), "try {i}");
        }
        let wait = take_try(&who, 1_010.0).unwrap_err();
        assert!((wait - 5_990.0).abs() < 1e-6, "{wait}");
        assert!(take_try(&who, 1_010.0).is_err());
        assert_eq!(take_try(&who, 7_009.0), Ok(()));
        assert!(take_try(&who, 7_009.0).is_err());
    }

    /// A try taken by a write that does not commit (a row it walked could not be read, say) is
    /// given back, as TS's bucket row rolls back with the mutation. One that commits is kept.
    #[test]
    fn a_try_taken_by_a_write_that_fails_is_given_back() {
        let dir = test_dir("krnl-rooms-tries-");
        let store = krnl_store::Store::open_for_test(&dir.path().join("krnl.db"), &[3u8; 32]).unwrap();
        let who = krnl_core::new_id(Table::Users);
        for i in 0..20 {
            let failed: anyhow::Result<()> = store.write(|w| {
                assert_eq!(take_try_in(w, &who, 1_000.0), Ok(()), "try {i}");
                anyhow::bail!("the write failed")
            });
            assert!(failed.is_err());
        }
        for i in 0..9 {
            assert_eq!(store.write(|w| Ok(take_try_in(w, &who, 1_000.0))).unwrap(), Ok(()), "try {i}");
        }
        // After nine kept, one that fails gives back only its own.
        let failed: anyhow::Result<()> = store.write(|w| {
            assert_eq!(take_try_in(w, &who, 1_000.0), Ok(()));
            anyhow::bail!("the write failed")
        });
        assert!(failed.is_err());
        assert_eq!(store.write(|w| Ok(take_try_in(w, &who, 1_000.0))).unwrap(), Ok(()), "the tenth");
        assert!(store.write(|w| Ok(take_try_in(w, &who, 1_000.0))).unwrap().is_err());
        drop(store);
    }
}
