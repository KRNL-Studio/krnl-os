//! The control plane owns who may sign in, the seats and the guest places. The core owns what a guest
//! may do in each project (krnl-api functions/sharing.rs). A level is kept here only until the core has
//! it, so nothing here can undo one set there. No network call holds a SQLite transaction.
pub(crate) mod account;
mod sync;
#[cfg(test)]
mod tests;
use super::*;
use crate::gateway::Target;
use crate::policy::{
    SOLO_GUESTS, TEAM_GUESTS, TEAM_INVITES_PER_DAY, TEAM_INVITES_PER_MINUTE, TEAM_INVITE_COOLDOWN_SECS,
    TEAM_PENDING_INVITES, TRIAL_TEAM_SEATS,
};
use crate::provisioning::core::Checked;
use krnl_api::hosted::provisioning::ShareLevel;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
pub(crate) use sync::start;
#[cfg(test)]
pub(crate) use sync::{ask, due, reconcile, reconcile_with_clock};

const INVITATION_SECS: i64 = 7 * 86400;
pub(crate) const PATH: &str = "/api/cloud/people";

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
enum Change {
    Invite {
        email: String,
        role: String,
        member: Option<String>,
        #[serde(default)]
        projects: Vec<String>,
        /// A guest's level in these projects. View unless it says otherwise.
        level: Option<ShareLevel>,
        #[serde(skip)]
        core: Core,
    },
    Role {
        id: String,
        role: String,
        #[serde(default)]
        projects: Vec<String>,
        level: Option<ShareLevel>,
        #[serde(skip)]
        core: Core,
    },
    Remove {
        id: String,
    },
    Leave {},
    Delete {
        confirm: String,
        #[serde(skip)]
        session: Option<[u8; 32]>,
    },
    Cancel {},
}

/// What the workspace's core said about the projects before this change.
#[derive(Clone, Copy, Default)]
struct Core {
    /// It takes every level, and it owns the projects of a guest who is in.
    levels: bool,
    /// The member asking may share these projects.
    may_share: bool,
}

enum Effect {
    Reauth(String),
    /// An open invitation changed. The message already sent still works.
    Changed,
    Sent {
        id: String,
        email: String,
        secret: Zeroizing<String>,
    },
    Apply {
        id: String,
        account: String,
    },
    Done,
    Refused(&'static str),
}

#[derive(Clone)]
pub(crate) struct Actor {
    pub account: String,
    pub revision: i64,
}

pub(crate) fn revision(conn: &Connection, workspace: &str, account: &str, at: i64) -> Result<Option<i64>> {
    let sql = "SELECT CASE WHEN owner_id=?2 THEN 0 ELSE
         (SELECT revision FROM cloud_people WHERE workspace=?1 AND account=?2
          AND state='active' AND (deletion_at IS NULL OR deletion_at>?3) AND confirmed_until>?3
          AND (w.plan='team' OR role='guest')) END
         FROM workspaces w WHERE id=?1";
    Ok(conn.query_row(sql, params![workspace, account, at], |r| r.get(0)).optional()?.flatten())
}

/// What the caller is here now: `owner`, or their role.
fn role(conn: &Connection, target: &Target, actor: &Actor, at: i64) -> Result<Option<String>> {
    if gateway::routed(conn, &target.id)?.as_ref() != Some(target)
        || revision(conn, &target.id, &actor.account, at)? != Some(actor.revision)
    {
        return Ok(None);
    }
    if actor.revision == 0 {
        return Ok(Some("owner".into()));
    }
    let sql = "SELECT role FROM cloud_people WHERE workspace=? AND account=?
             AND deletion_at IS NULL AND state='active' AND confirmed_until>?";
    Ok(conn.query_row(sql, params![target.id, actor.account, at], |r| r.get(0)).optional()?)
}

/// True for the owner, false for an admin, nothing for anyone else.
fn manager(conn: &Connection, target: &Target, actor: &Actor, at: i64) -> Result<Option<bool>> {
    Ok(match role(conn, target, actor, at)?.as_deref() {
        Some("owner") => Some(true),
        Some("admin") => Some(false),
        _ => None,
    })
}

fn occupied(conn: &Connection, workspace: &str, at: i64) -> Result<(i64, i64)> {
    Ok(conn.query_row(
        "SELECT CASE billing_state WHEN 'open_trial' THEN min(seats, ?3) ELSE seats END, 1+(SELECT count(*) FROM cloud_people
        WHERE workspace=?1 AND role!='guest' AND state!='removing'
          AND (deletion_at IS NULL OR deletion_at>?2) AND (state!='pending' OR expires>?2))
        FROM workspaces WHERE id=?1",
        params![workspace, at, TRIAL_TEAM_SEATS],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

/// The guest places there are and how many are taken. A guest counts once however many projects they are
/// in, and an open invitation holds a place.
fn guests(conn: &Connection, target: &Target, at: i64) -> Result<(i64, i64)> {
    let used = conn.query_row(
        "SELECT count(*) FROM cloud_people WHERE workspace=?1 AND role='guest' AND state!='removing'
          AND (deletion_at IS NULL OR deletion_at>?2) AND (state!='pending' OR expires>?2)",
        params![target.id, at],
        |r| r.get(0),
    )?;
    Ok((if target.solo() { SOLO_GUESTS } else { TEAM_GUESTS }, used))
}

fn guest_places(conn: &Connection, target: &Target, at: i64) -> Result<Value> {
    let (limit, used) = guests(conn, target, at)?;
    Ok(json!({"limit":limit,"used":used,"left":(limit-used).max(0)}))
}

/// The levels a project can be shared at here.
fn levels(target: &Target, said: Option<&Checked>) -> Vec<String> {
    match said {
        Some(Checked::New(sharing)) => sharing.levels.clone(),
        _ if target.solo() => vec![],
        _ => vec!["view".into()],
    }
}

fn roster(conn: &Connection, target: &Target, actor: &Actor, at: i64) -> Result<Option<Value>> {
    let Some(owner) = manager(conn, target, actor, at)? else { return Ok(None) };
    let (seats, used) = occupied(conn, &target.id, at)?;
    let mut stmt = conn.prepare(
        "SELECT id,email,role,state,member,expires,account=?2,confirmed_until,projects,levels FROM cloud_people
       WHERE workspace=?1 AND (state!='pending' OR expires>?3) ORDER BY email",
    )?;
    let rows = stmt
        .query_map(params![target.id, actor.account, at], |r| {
            let mut state: String = r.get(3)?;
            if state == "active" && r.get::<_, i64>(7)? <= at {
                state = "checking".into();
            }
            Ok(json!({
                "id": r.get::<_,String>(0)?,
                "email": r.get::<_,String>(1)?,
                "role": r.get::<_,String>(2)?,
                "state": state,
                "member": r.get::<_,Option<String>>(4)?,
                "projects": serde_json::from_str::<Vec<String>>(&r.get::<_,String>(8)?).unwrap_or_default(),
                "levels": serde_json::from_str::<Value>(&r.get::<_,String>(9)?).unwrap_or_default(),
                "expires": r.get::<_,i64>(5)?,
                "me": r.get::<_,Option<bool>>(6)?.unwrap_or(false)
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let address: Option<String> = conn.query_row(
        "SELECT verified_email FROM accounts WHERE id=(SELECT owner_id FROM workspaces WHERE id=?)",
        [&target.id],
        |r| r.get(0),
    )?;
    let guests = guest_places(conn, target, at)?;
    Ok(Some(json!({"people":rows,"owner":owner,"ownerEmail":address,"used":used,"seats":seats,"guests":guests})))
}

/// Cloud's half of the Share window for one project: the guest places and the open invitations. An address
/// is shown to an owner or admin, and to whoever typed it.
fn share_window(
    conn: &Connection,
    target: &Target,
    actor: &Actor,
    manages: bool,
    project: &str,
    at: i64,
) -> Result<Value> {
    let mut stmt = conn.prepare(
        "SELECT id,email,expires,coalesce(levels->>('$.\"'||?2||'\"'),'view'),coalesce(invited_by=?3,0)
         FROM cloud_people WHERE workspace=?1 AND role='guest' AND state='pending' AND expires>?4
           AND EXISTS(SELECT 1 FROM json_each(projects) WHERE value=?2) ORDER BY email",
    )?;
    let open = stmt
        .query_map(params![target.id, project, actor.account, at], |r| {
            let mine: bool = r.get(4)?;
            let mut row = json!({"id":r.get::<_,String>(0)?,"expires":r.get::<_,i64>(2)?,"level":r.get::<_,String>(3)?,
                "canCancel":manages||mine});
            if manages || mine {
                row["email"] = json!(r.get::<_, String>(1)?);
            }
            Ok(row)
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(json!({"guests":guest_places(conn, target, at)?,"invitations":open}))
}

const COOLDOWN: &str = "Wait 15 minutes between invitations to the same address.";
const DAILY: &str = "This workspace has reached its invitation limit for the last 24 hours.";
const PENDING: &str = "Revoke a pending invitation or wait for someone to join before inviting more people.";
const FULL: &str = "All paid seats are in use or reserved. Invite a guest or contact support@krnl.studio to add seats.";
const TRIAL_FULL: &str = "All 3 trial seats are in use or reserved. Invite a guest, or choose a plan in the KRNL Cloud dashboard to use every seat you asked for.";
const COMP_FULL: &str = "All seats are in use or reserved. Seats are fixed for this free workspace. Contact support@krnl.studio for changes.";

const TEAM_GUESTS_FULL: &str = "All 50 guest places are taken. An open invitation holds one. Remove a guest or revoke an invitation, or make a guest a member.";
const SOLO_GUESTS_FULL: &str = "All 5 guest places are taken. An open invitation holds one. Remove a guest or revoke an invitation. A Team workspace has 50: contact support@krnl.studio.";

fn full(conn: &Connection, workspace: &str) -> Result<Effect> {
    let (state, seats): (String, u32) =
        conn.query_row("SELECT billing_state, seats FROM workspaces WHERE id = ?1", [workspace], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
    Ok(Effect::Refused(match state.as_str() {
        "comp" => COMP_FULL,
        "open_trial" if seats > TRIAL_TEAM_SEATS => TRIAL_FULL,
        _ => FULL,
    }))
}

const DENIED: &str = "You cannot change this person's access.";
const CHOOSE: &str = "Choose at least one current project for this guest.";
const INVALID: &str = "Choose a member or a guest.";
const SOLO: &str = "Solo has one member. Invite a guest to a project instead.";
const SOLO_OLD: &str = "This workspace needs an update before it can have guests. Contact support@krnl.studio.";
const VIEW_ONLY: &str =
    "This workspace can share at View until it is updated. Contact support@krnl.studio to update it.";
const IN_THE_CORE: &str = "Change this guest’s projects in the workspace. Reload the page and try again.";
const ANOTHERS: &str = "Someone else has invited this person. Ask an owner or admin to add this project.";

/// What the core is told with a project it adds. View needs no word, so a core from before levels is sent none.
fn level_of(projects: &[String], level: Option<ShareLevel>) -> BTreeMap<String, ShareLevel> {
    let level = level.filter(|l| *l != ShareLevel::View);
    projects.iter().filter_map(|p| Some((p.clone(), level?))).collect()
}

/// An address with an open guest invitation gets these projects added to it, or their level changed. It
/// takes no second place, and the message already sent still works.
fn widen(
    tx: &Connection,
    ws: &str,
    email: &str,
    sender: Option<&str>,
    projects: &[String],
    level: Option<ShareLevel>,
) -> Result<Option<Effect>> {
    let open: Option<(String, String, String, Option<String>)> = tx
        .query_row(
            "SELECT id,projects,levels,invited_by FROM cloud_people
             WHERE workspace=? AND email=? AND role='guest' AND state='pending' AND member IS NULL",
            params![ws, email],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((id, held, given, by)) = open else { return Ok(None) };
    if sender.is_some() && by.as_deref() != sender {
        return Ok(Some(Effect::Refused(ANOTHERS)));
    }
    let mut all: BTreeSet<String> = serde_json::from_str(&held)?;
    let mut levels: BTreeMap<String, ShareLevel> = serde_json::from_str(&given)?;
    all.extend(projects.iter().cloned());
    levels.retain(|p, _| !projects.contains(p));
    levels.extend(level_of(projects, level));
    tx.execute(
        "UPDATE cloud_people SET projects=?,levels=?,invited_by=? WHERE id=?",
        params![serde_json::to_string(&all)?, serde_json::to_string(&levels)?, sender, id],
    )?;
    Ok(Some(Effect::Changed))
}

fn change(conn: &mut Connection, target: &Target, actor: &Actor, change: Change, at: i64) -> Result<Effect> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if matches!(change, Change::Leave {} | Change::Delete { .. } | Change::Cancel {}) {
        return account::request(tx, target, actor, change, at);
    }
    let mine = role(&tx, target, actor, at)?;
    let owner = mine.as_deref() == Some("owner");
    // A member may invite guests while the workspace lets them share, and take back what they sent.
    let sender = (mine.as_deref() == Some("member")).then_some(actor.account.as_str());
    let allowed = match &change {
        Change::Invite { role, member: None, core, .. } if role == "guest" => core.may_share && sender.is_some(),
        Change::Remove { .. } => sender.is_some(),
        _ => false,
    };
    if !(owner || mine.as_deref() == Some("admin") || allowed) {
        return Ok(Effect::Refused(DENIED));
    }
    if let Change::Invite { role, projects, level, core, .. } | Change::Role { role, projects, level, core, .. } =
        &change
    {
        if target.solo() && role != "guest" {
            return Ok(Effect::Refused(SOLO));
        }
        if (role == "guest") == projects.is_empty() {
            return Ok(Effect::Refused(CHOOSE));
        }
        if !core.levels && role == "guest" {
            if target.solo() {
                return Ok(Effect::Refused(SOLO_OLD));
            }
            if level.is_some_and(|l| l != ShareLevel::View) {
                return Ok(Effect::Refused(VIEW_ONLY));
            }
        }
    }
    let ws = &target.id;
    tx.execute("DELETE FROM cloud_people WHERE workspace=? AND state='pending' AND expires<=?", params![ws, at])?;
    let (seats, used) = occupied(&tx, ws, at)?;
    let (places, taken) = guests(&tx, target, at)?;
    let guests_full = || Effect::Refused(if target.solo() { SOLO_GUESTS_FULL } else { TEAM_GUESTS_FULL });
    let action = match change {
        Change::Leave {} | Change::Delete { .. } | Change::Cancel {} => unreachable!(),
        Change::Invite { email, role, member, projects, level, .. } => {
            if member.is_some() && !owner {
                return Ok(Effect::Refused(DENIED));
            }
            if !(matches!(role.as_str(), "member" | "guest") || member.is_some() && owner && role == "admin") {
                return Ok(Effect::Refused(INVALID));
            }
            let Some(email) =
                invites::normalise_email(email.trim()).filter(|email| !email.contains([',', ';', '<', '>']))
            else {
                return Ok(Effect::Refused("Enter one email address."));
            };
            if role != "guest" && used >= seats {
                return full(&tx, ws);
            }
            if role == "guest" {
                if member.is_none() {
                    if let Some(effect) = widen(&tx, ws, &email, sender, &projects, level)? {
                        if matches!(effect, Effect::Changed) {
                            db::audit(&tx, &actor.account, Some(ws), "team.invitation_changed", at)?;
                            tx.commit()?;
                        }
                        return Ok(effect);
                    }
                }
                if taken >= places {
                    return Ok(guests_full());
                }
            }
            // Reserve the send and the seat under the same write lock. Revoking a
            // link or losing the provider response must not reset a mail limit.
            let address = Sha256::digest(email.as_bytes());
            tx.execute("DELETE FROM cloud_invitation_sends WHERE sent_at<=?", [at - 86400])?;
            let (minute, day, recent, pending): (i64, i64, bool, i64) = tx.query_row(
                "SELECT count(*) FILTER (WHERE sent_at>?2), count(*),
                 count(*) FILTER (WHERE address_hash=?3 AND sent_at>?4)>0,
                 (SELECT count(*) FROM cloud_people WHERE workspace=?1 AND state='pending')
                 FROM cloud_invitation_sends WHERE workspace=?1",
                params![ws, at - 60, &address[..], at - TEAM_INVITE_COOLDOWN_SECS],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
            if recent {
                return Ok(Effect::Refused(COOLDOWN));
            }
            if minute >= TEAM_INVITES_PER_MINUTE {
                return Ok(Effect::Refused("Please wait a minute before inviting more people."));
            }
            if day >= TEAM_INVITES_PER_DAY {
                return Ok(Effect::Refused(DAILY));
            }
            if pending >= TEAM_PENDING_INVITES {
                return Ok(Effect::Refused(PENDING));
            }
            let secret = Zeroizing::new(random_token());
            let id = Uuid::new_v4().to_string();
            let sql = "INSERT INTO cloud_people(id,workspace,email,role,member,digest,expires,state,revision,projects,
                levels,invited_by)
                SELECT ?1,?2,?3,?4,?5,?6,?7,'pending',0,?8,?9,?10 WHERE NOT EXISTS
                (SELECT 1 FROM accounts JOIN workspaces ON accounts.id=owner_id
                 WHERE workspaces.id=?2 AND verified_email=?3)
                ON CONFLICT DO NOTHING";
            let inserted = tx.execute(
                sql,
                params![
                    id,
                    ws,
                    email,
                    role,
                    member,
                    invites::digest(&secret),
                    at + INVITATION_SECS,
                    serde_json::to_string(&projects)?,
                    serde_json::to_string(&level_of(&projects, level))?,
                    sender
                ],
            )?;
            if inserted == 0 {
                return Ok(Effect::Refused("This person already has access or a pending invitation."));
            }
            tx.execute("INSERT INTO cloud_invitation_sends VALUES(?,?,?)", params![ws, &address[..], at])?;
            db::audit(&tx, &actor.account, Some(ws), "team.invited", at)?;
            Effect::Sent { id, email, secret }
        }
        Change::Role { id, role, projects, level, core } => {
            if !(matches!(role.as_str(), "member" | "guest") || owner && role == "admin") {
                return Ok(Effect::Refused(INVALID));
            }
            let old: Option<(String, String)> = tx
                .query_row(
                    "SELECT role,account FROM cloud_people WHERE workspace=? AND id=? AND state='active' AND deletion_at IS NULL AND pending_core IS NULL AND account!=?",
                    params![ws, id, actor.account],
                    |r| Ok((r.get(0)?,r.get(1)?)),
                )
                .optional()?;
            let Some((old, account)) = old else { return Ok(Effect::Refused(DENIED)) };
            if old == role && role != "guest" {
                return Ok(Effect::Done);
            }
            if old == "guest" && role != "guest" && used >= seats {
                return full(&tx, ws);
            }
            if old == "guest" && role == "guest" && core.levels {
                return Ok(Effect::Refused(IN_THE_CORE));
            }
            if old != "guest" && role == "guest" && taken >= places {
                return Ok(guests_full());
            }
            db::audit(&tx, &actor.account, Some(ws), "team.role", at)?;
            tx.execute(
                "UPDATE cloud_people SET state='applying', role=?,revision=?,projects=?,levels=? WHERE id=?",
                params![
                    role,
                    tx.last_insert_rowid(),
                    serde_json::to_string(&projects)?,
                    serde_json::to_string(&level_of(&projects, level))?,
                    id
                ],
            )?;
            Effect::Apply { id, account }
        }
        Change::Remove { id } => {
            if tx.execute(
                "DELETE FROM cloud_people WHERE workspace=?1 AND id=?2 AND state='pending'
                 AND (?3 IS NULL OR invited_by=?3)",
                params![ws, id, sender],
            )? == 1
            {
                db::audit(&tx, &actor.account, Some(ws), "team.revoked", at)?;
                Effect::Done
            } else if sender.is_some() {
                return Ok(Effect::Refused(DENIED));
            } else {
                db::audit(&tx, &actor.account, Some(ws), "team.removed", at)?;
                let sql = "UPDATE cloud_people SET state='removing',revision=?1, pending_core=CASE WHEN pending_core IS NOT NULL THEN ?1 END
                         WHERE workspace=? AND id=? AND account!=? AND state!='removing' RETURNING account";
                let Some(account) = tx
                    .query_row(sql, params![tx.last_insert_rowid(), ws, id, actor.account], |r| r.get(0))
                    .optional()?
                else {
                    return Ok(Effect::Refused(DENIED));
                };
                Effect::Apply { id, account }
            }
        }
    };
    tx.commit()?;
    Ok(action)
}

/// The caller's role, before the core is asked for them. A guest gets no further.
async fn standing(state: &Dashboard, target: &Target, actor: &Actor) -> HttpResult<String> {
    let (t, a) = (target.clone(), actor.clone());
    let mine = db_result(state.db.run(move |c| role(c, &t, &a, now())).await)?;
    mine.filter(|r| r != "guest").ok_or(StatusCode::FORBIDDEN)
}

/// Everyone, for the owner and admins. The core is asked first, so that a place freed there is free here.
/// The list still shows when the core does not answer.
async fn list(state: &Dashboard, target: Target, actor: Actor) -> HttpResult<Response> {
    if standing(state, &target, &actor).await? == "member" {
        return Err(StatusCode::FORBIDDEN);
    }
    let said = sync::ask(state, &target.id, None, None, &[]).await.ok();
    let levels = levels(&target, said.as_ref());
    let mut list =
        db_result(state.db.run(move |c| roster(c, &target, &actor, now())).await)?.ok_or(StatusCode::FORBIDDEN)?;
    list["levels"] = json!(levels);
    Ok(Json(list).into_response())
}

async fn window(state: &Dashboard, target: Target, actor: Actor, project: String) -> HttpResult<Response> {
    let mine = standing(state, &target, &actor).await?;
    let said = sync::ask(state, &target.id, Some(&actor.account), None, std::slice::from_ref(&project))
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    match &said {
        Checked::Refused => return Err(StatusCode::NOT_FOUND),
        Checked::New(sharing) if sharing.may_share => (),
        _ if mine == "member" => return Err(StatusCode::FORBIDDEN),
        _ => (),
    }
    let levels = levels(&target, Some(&said));
    let mut window =
        db_result(state.db.run(move |c| share_window(c, &target, &actor, mine != "member", &project, now())).await)?;
    window["levels"] = json!(levels);
    Ok(Json(window).into_response())
}

pub(crate) async fn handle(
    state: &Arc<Dashboard>,
    target: Target,
    actor: Actor,
    session: [u8; 32],
    req: Request,
) -> HttpResult<Response> {
    if req.method() == Method::GET {
        let query = req.uri().query().unwrap_or_default().to_owned();
        let project = url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == "project")
            .map(|(_, v)| v.into_owned())
            .filter(|p| p.len() <= 64 && p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')));
        return if query.is_empty() {
            list(state, target, actor).await
        } else {
            window(state, target, actor, project.ok_or(StatusCode::BAD_REQUEST)?).await
        };
    }
    if req.method() != Method::POST
        || !request_origin_allowed(req.headers(), |origin| {
            origin == format!("https://{}", state.gateway.host(&target.slug))
        })
        || gateway::one(req.headers(), "x-krnl-people") != Some("1")
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let body = axum::body::to_bytes(req.into_body(), 32768).await.map_err(|_| StatusCode::BAD_REQUEST)?;
    let mut action: Change = serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    if let Change::Delete { session: binding, .. } = &mut action {
        *binding = Some(session);
    }
    let member_named = match &action {
        Change::Invite { member, .. } => member.clone(),
        _ => None,
    };
    if let Change::Invite { role, projects, core, .. } | Change::Role { role, projects, core, .. } = &mut action {
        if role == "guest" {
            // Check authority before calling the private core. The transaction checks
            // again after the network round trip, including route and actor revision.
            let mine = standing(state, &target, &actor).await?;
            let member = match &member_named {
                Some(_) if mine != "owner" => return Err(StatusCode::FORBIDDEN),
                member => member.as_deref(),
            };
            let said = sync::ask(state, &target.id, Some(&actor.account), member, projects)
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            *core = match said {
                Checked::Refused => {
                    return Ok((StatusCode::FORBIDDEN, Json(json!({"error":CHOOSE}))).into_response());
                }
                Checked::Old => Core::default(),
                Checked::New(sharing) => Core { levels: true, may_share: sharing.may_share },
            };
        }
    }
    let ws = target.id.clone();
    let slug = target.slug.clone();
    let leaving = matches!(action, Change::Leave {});
    let locking = matches!(action, Change::Delete { .. });
    let effect = db_result(state.db.run(move |c| change(c, &target, &actor, action, now())).await)?;
    match effect {
        Effect::Reauth(check) => {
            let url = format!("{}/confirm-account?check={check}", state.origin);
            return Ok((StatusCode::FORBIDDEN, Json(json!({"reauth":url}))).into_response());
        }
        Effect::Sent { id, email, secret } => {
            let text = Zeroizing::new(format!(
                "You have been invited to {slug} on KRNL Cloud. \
                 Sign in with this email address within seven days.\n\n{}/invite#team-{}",
                state.origin,
                secret.as_str()
            ));
            let sent = match &state.sender {
                Some(sender) => email::send_invitation(sender, &id, &email, &text).await.is_ok(),
                None => false,
            };
            if !sent {
                db_result(
                    state
                        .db
                        .run(move |c| Ok(c.execute("DELETE FROM cloud_people WHERE id=? AND state='pending'", [id])?))
                        .await,
                )?;
                return Ok((
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({"error":"Could not send this invitation. Try again in 15 minutes."})),
                )
                    .into_response());
            }
        }
        Effect::Apply { id, account } => {
            state.gateway.disconnect_person(&ws, &account);
            if leaving || locking {
                // A membership check may still hold the worker lock.
                state.gateway.disconnect_unattributed(&ws);
            }
            let pending = sync::reconcile(state, id).await.is_err();
            if leaving {
                return Ok(Json(json!({"dashboard":state.origin})).into_response());
            }
            if pending {
                return Ok(StatusCode::ACCEPTED.into_response());
            }
        }
        Effect::Done => (),
        Effect::Changed => return Ok(Json(json!({"mailed":false})).into_response()),
        Effect::Refused(message) => return Ok((StatusCode::FORBIDDEN, Json(json!({"error":message}))).into_response()),
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn claim(
    conn: &mut Connection,
    digest: [u8; 32],
    subject: &str,
    email: &str,
    at: i64,
) -> Result<Option<(String, String)>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let account = db::ensure_account(&tx, subject, Some(email), at)?;
    let pending: Option<(String, String)> = tx
        .query_row(
            "SELECT p.id,p.workspace FROM cloud_people p JOIN workspaces w ON w.id=p.workspace
        WHERE p.digest=? AND p.email=? AND p.expires>? AND p.state='pending' AND (w.plan='team' OR p.role='guest')
          AND w.owner_id!=?",
            params![digest, email, at, account],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((id, workspace)) = pending else { return Ok(None) };
    if gateway::routed(&tx, &workspace)?.is_none() {
        return Ok(None);
    }
    db::audit(&tx, &account, Some(&workspace), "team.accepted", at)?;
    if tx.execute(
        "UPDATE OR IGNORE cloud_people SET account=?,digest=NULL,state='applying',revision=? WHERE id=?",
        params![account, tx.last_insert_rowid(), id],
    )? != 1
    {
        return Ok(None);
    }
    tx.commit()?;
    Ok(Some((id, workspace)))
}

pub(crate) async fn accept(
    state: &Dashboard,
    digest: [u8; 32],
    subject: &str,
    email: Option<&str>,
) -> HttpResult<String> {
    let email = email.and_then(invites::normalise_email).ok_or(StatusCode::FORBIDDEN)?;
    still_shared(state, digest, email.clone()).await?;
    let subject = subject.to_owned();
    let (id, workspace) = db_result(state.db.run(move |c| claim(c, digest, &subject, &email, now())).await)?
        .ok_or(StatusCode::FORBIDDEN)?;
    sync::reconcile(state, id).await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(workspace)
}

/// What a member sent works only while they may share it. A project they may no longer share is taken out
/// of the invitation, and an invitation with none left is over.
async fn still_shared(state: &Dashboard, digest: [u8; 32], email: String) -> HttpResult<()> {
    let sent: Option<(String, String, String, String)> = db_result(
        state
            .db
            .run(move |c| {
                let sql = "SELECT id,workspace,invited_by,projects FROM cloud_people
                    WHERE digest=? AND email=? AND state='pending' AND invited_by IS NOT NULL";
                let row = |r: &krnl_store::rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?));
                Ok(c.query_row(sql, params![digest, email], row).optional()?)
            })
            .await,
    )?;
    let Some((id, workspace, by, before)) = sent else { return Ok(()) };
    let mut kept = Vec::new();
    for project in serde_json::from_str::<Vec<String>>(&before).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)? {
        let said = sync::ask(state, &workspace, Some(&by), None, std::slice::from_ref(&project)).await;
        if matches!(said.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?, Checked::New(s) if s.may_share) {
            kept.push(project);
        }
    }
    let ended = kept.is_empty();
    db_result(
        state
            .db
            .run(move |c| {
                // Only while it is the invitation that was checked. A newer change is checked by the next try.
                let sql = if ended {
                    "DELETE FROM cloud_people WHERE id=?1 AND state='pending' AND projects=?2 AND ?3='[]'"
                } else {
                    "UPDATE cloud_people SET projects=?3 WHERE id=?1 AND state='pending' AND projects=?2"
                };
                ensure!(c.execute(sql, params![id, before, serde_json::to_string(&kept)?])? == 1, "superseded");
                Ok(())
            })
            .await,
    )?;
    if ended {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}
