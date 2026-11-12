//! lib/access.ts's rules, checked on rows put in the store directly, as today's tests set up agents,
//! keys and runs with `t.run`. Each test is one rule a member, an agent or a folder lives by.

use krnl_core::access::Walk;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::{Doc, Read, Store};
use serde_json::{json, Value};

use super::*;
use crate::functions::{fields, now_ms};
use crate::rpc::Ctx;
use crate::{App, Identity};

struct World {
    app: App,
}

/// A workspace with an owner (the app's person), a member, two projects, the owner's device key and
/// an agent on it, let into every room.
struct Studio {
    ws: String,
    rohit: String,
    sam: String,
    p: String,
    q: String,
    key: String,
    codex: String,
}

impl World {
    fn new(name: &str) -> World {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("krnl-access-{}-{name}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("krnl.db"), &[4u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|rohit".into(), name: "Rohit".into(), email: String::new() };
        World { app: App::new(store, me, None) }
    }

    fn put(&self, table: Table, v: Value) -> String {
        self.app
            .store
            .write(|w| {
                let token = v.get("tokenIdentifier").and_then(Value::as_str).map(str::to_owned);
                let id = w.insert(table, fields(v))?;
                if let (Table::Users, Some(token)) = (table, token) {
                    sign_in::bind(w, &token, &id, Via::Ensure)?;
                }
                Ok(id)
            })
            .unwrap()
    }

    fn patch(&self, table: Table, id: &str, v: Value) {
        self.app.store.write(|w| w.patch(table, id, fields(v)).map(|_| ())).unwrap();
    }

    fn row(&self, table: Table, id: &str) -> Doc {
        self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
    }

    /// One call: a fresh context, so nothing is remembered from another.
    fn ask<T>(&self, f: impl FnOnce(&Ctx, &Read) -> AppResult<T>) -> AppResult<T> {
        let ctx = Ctx::new(&self.app, &self.app.identity);
        self.app.store.read(|r| Ok(f(&ctx, r))).unwrap()
    }

    fn perms(&self, member: &str, project: Option<&str>) -> Perms {
        let m = self.row(Table::Members, member);
        self.ask(|ctx, r| perms_for(ctx, r, &m, project)).unwrap()
    }

    fn studio(&self) -> Studio {
        let user = self.put(Table::Users, json!({ "tokenIdentifier": "local|rohit", "name": "Rohit" }));
        let ws = self.put(Table::Workspaces, json!({ "name": "Studio", "color": "#000", "createdBy": user }));
        let rohit = self.put(
            Table::Members,
            json!({ "workspaceId": ws, "kind": "human", "userId": user, "name": "Rohit", "role": "owner" }),
        );
        let sam_user = self.put(Table::Users, json!({ "tokenIdentifier": "test|sam", "name": "Sam" }));
        let sam = self.put(
            Table::Members,
            json!({ "workspaceId": ws, "kind": "human", "userId": sam_user, "name": "Sam", "role": "member" }),
        );
        let p = self.project(&ws, "Launch");
        let q = self.project(&ws, "Quiet");
        let key = self.put(
            Table::ApiKeys,
            json!({ "workspaceId": ws, "label": "mac", "tokenHash": "h", "hint": "x", "perms": Perms::ALL_EDIT,
                    "createdBy": rohit, "revoked": false }),
        );
        let codex = self.agent(&ws, &rohit, "codex@mac", Some(&key), None);
        self.grant(&ws, &codex, None, Perms::ALL_EDIT);
        Studio { ws, rohit, sam, p, q, key, codex }
    }

    fn project(&self, ws: &str, name: &str) -> String {
        self.put(
            Table::Projects,
            json!({ "workspaceId": ws, "name": name, "key": name[..3].to_uppercase(), "color": "#111",
                    "status": "active", "nextIssueNumber": 1, "order": 1 }),
        )
    }

    fn agent(&self, ws: &str, by: &str, name: &str, key: Option<&str>, host: Option<&str>) -> String {
        let mut agent = json!({ "runtime": "local", "createdBy": by });
        if let Some(k) = key {
            agent["keyId"] = json!(k);
        }
        if let Some(h) = host {
            agent["hostId"] = json!(h);
        }
        self.put(
            Table::Members,
            json!({ "workspaceId": ws, "kind": "agent", "name": name, "role": "member", "agent": agent }),
        )
    }

    fn grant(&self, ws: &str, member: &str, project: Option<&str>, perms: Perms) {
        let mut g = json!({ "workspaceId": ws, "memberId": member, "perms": perms });
        if let Some(p) = project {
            g["projectId"] = json!(p);
        }
        self.put(Table::Grants, g);
    }

    /// A run someone other than the device's owner started, claimed and held on the device.
    fn foreign_run(&self, s: &Studio, starter: &str) -> String {
        self.put(
            Table::Runs,
            json!({ "workspaceId": s.ws, "agentId": s.codex, "requestedBy": starter, "starterId": starter,
                    "accountableStarterIds": [starter], "status": "running", "deviceKeyId": s.key,
                    "heldOn": s.key, "foreignHold": true, "releaseHash": "rel" }),
        )
    }
}

fn level(p: Perms) -> (Level, Level, Level, Level, Level) {
    (p.chat, p.issues, p.docs, p.boards, p.agents)
}

fn app_error(e: AppError) -> (String, String) {
    match e {
        AppError::App { code, message } => (code.to_owned(), message),
        other => panic!("not an app error: {other:?}"),
    }
}

const EDIT_ISSUES: Perms = Perms { issues: Level::Edit, ..Perms::NONE };
const VIEW_CHAT: Perms = Perms { chat: Level::View, ..Perms::NONE };

#[test]
fn a_member_reaches_their_workspace_grant_widened_by_the_projects() {
    let w = World::new("grants");
    let s = w.studio();
    assert_eq!(w.perms(&s.sam, Some(s.p.as_str())), Perms::NONE);
    w.grant(&s.ws, &s.sam, None, VIEW_CHAT);
    w.grant(&s.ws, &s.sam, Some(s.p.as_str()), EDIT_ISSUES);
    assert_eq!(w.perms(&s.sam, None), VIEW_CHAT);
    assert_eq!(w.perms(&s.sam, Some(s.p.as_str())), Perms { chat: Level::View, issues: Level::Edit, ..Perms::NONE });
    assert_eq!(w.perms(&s.sam, Some(s.q.as_str())), VIEW_CHAT);
    // Owners and admins edit everything, whatever their grants say.
    assert_eq!(w.perms(&s.rohit, Some(s.q.as_str())), Perms::ALL_EDIT);
}

#[test]
fn a_removed_member_a_deleted_account_and_a_project_going_for_good_reach_nothing() {
    let w = World::new("gone");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    w.patch(Table::Projects, &s.q, json!({ "deletingAt": 1 }));
    assert_eq!(w.perms(&s.sam, Some(s.q.as_str())), Perms::NONE);
    assert_eq!(w.perms(&s.sam, Some(s.p.as_str())), Perms::ALL_EDIT);
    let sam = w.row(Table::Members, &s.sam);
    let sam_user = sam["userId"].as_str().unwrap();
    let hears = |w: &World| w.ask(|_, r| viewer_of(r, &w.row(Table::Users, sam_user))).unwrap().memberships;
    assert!(hears(&w).contains_key(&s.ws));
    w.patch(Table::Users, sam_user, json!({ "deletion": { "at": 1, "requestedAt": 1, "job": "j" } }));
    assert_eq!(w.perms(&s.sam, Some(s.p.as_str())), Perms::NONE);
    assert!(hears(&w).is_empty(), "an account waiting to be deleted hears no workspace's changes");
    w.patch(Table::Members, &s.rohit, json!({ "removed": true }));
    assert_eq!(w.perms(&s.rohit, Some(s.p.as_str())), Perms::NONE);
    // And the caller is in no workspace: removed from it, or an account waiting to be deleted.
    assert!(w.ask(|ctx, r| member_of(ctx, r, &s.ws)).unwrap().is_none());
    let (code, message) = app_error(w.ask(|ctx, r| require_member(ctx, r, &s.ws)).unwrap_err());
    assert_eq!((code.as_str(), message.as_str()), ("forbidden", "You are not in this workspace"));
}

#[test]
fn a_workspace_waiting_to_be_deleted_is_read_only_and_says_until_when() {
    let w = World::new("closing");
    let s = w.studio();
    assert!(w.ask(|ctx, r| member_of(ctx, r, &s.ws)).unwrap().is_some());
    w.patch(
        Table::Workspaces,
        &s.ws,
        json!({ "deletion": { "at": 1762387200000.0_f64, "requestedAt": 1, "by": s.rohit, "job": "j" } }),
    );
    assert_eq!(w.perms(&s.rohit, Some(s.p.as_str())), Perms::VIEW);
    let rohit = w.row(Table::Members, &s.rohit);
    let refused =
        w.ask(|ctx, r| assert_can(ctx, r, &rohit, Some(s.p.as_str()), Feature::Issues, Level::Edit)).unwrap_err();
    assert_eq!(
        app_error(refused),
        (
            "read_only".into(),
            "This workspace is read-only: it will be deleted on 6 November 2025. An owner can cancel in Settings."
                .into()
        )
    );
}

#[test]
fn the_day_a_workspace_goes_is_written_as_todays_backend_writes_it() {
    // From node: new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    for (at, day) in [
        (0.0, "1 January 1970"),
        (951782400000.0, "29 February 2000"),
        (1762387200000.0, "6 November 2025"),
        (1793836799999.0, "4 November 2026"),
        (4102444800000.0, "1 January 2100"),
    ] {
        assert_eq!(deletion_day(at), day);
    }
}

#[test]
fn a_refusal_names_the_level_and_the_area() {
    let w = World::new("refuse");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, Some(s.p.as_str()), Perms { issues: Level::Comment, ..Perms::NONE });
    let sam = w.row(Table::Members, &s.sam);
    assert!(w.ask(|ctx, r| assert_can(ctx, r, &sam, Some(s.p.as_str()), Feature::Issues, Level::Comment)).is_ok());
    let refused =
        w.ask(|ctx, r| assert_can(ctx, r, &sam, Some(s.p.as_str()), Feature::Issues, Level::Edit)).unwrap_err();
    assert_eq!(app_error(refused), ("forbidden".into(), "You need edit access to issues here".into()));
}

#[test]
fn an_agent_reaches_no_more_than_its_device_owner_and_its_key_allow() {
    let w = World::new("agent");
    let s = w.studio();
    // Its own grants say edit, its owner is an owner: the key's perms are the cap.
    assert_eq!(w.perms(&s.codex, Some(s.p.as_str())), Perms::ALL_EDIT);
    w.patch(Table::ApiKeys, &s.key, json!({ "perms": EDIT_ISSUES }));
    assert_eq!(w.perms(&s.codex, Some(s.p.as_str())), EDIT_ISSUES);
    // On Sam's key it reaches only what Sam reaches.
    let sams = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": s.ws, "label": "sam", "tokenHash": "h2", "hint": "y", "perms": Perms::ALL_EDIT,
                "createdBy": s.sam, "revoked": false }),
    );
    let scout = w.agent(&s.ws, &s.sam, "scout@sam", Some(sams.as_str()), None);
    w.grant(&s.ws, &scout, None, Perms::ALL_EDIT);
    w.grant(&s.ws, &s.sam, Some(s.p.as_str()), VIEW_CHAT);
    assert_eq!(w.perms(&scout, Some(s.p.as_str())), VIEW_CHAT);
    assert_eq!(w.perms(&scout, Some(s.q.as_str())), Perms::NONE);
    // A revoked key reaches nothing, and an agent with no key has no device, so no owner.
    w.patch(Table::ApiKeys, &sams, json!({ "revoked": true }));
    assert_eq!(w.perms(&scout, Some(s.p.as_str())), Perms::NONE);
    let keyless = w.agent(&s.ws, &s.rohit, "loose", None, None);
    w.grant(&s.ws, &keyless, None, Perms::ALL_EDIT);
    assert_eq!(w.perms(&keyless, Some(s.p.as_str())), Perms::NONE);
}

#[test]
fn a_named_agent_runs_on_its_hosts_key_and_a_malformed_one_has_no_device() {
    let w = World::new("named");
    let s = w.studio();
    let named = w.agent(&s.ws, &s.rohit, "reviewer", Some(s.key.as_str()), Some(s.codex.as_str()));
    let device = |agent: &str| {
        let m = w.row(Table::Members, agent);
        w.ask(|ctx, r| device_for(ctx, r, &m)).unwrap().map(|d| (id(&d.key).to_owned(), id(&d.owner).to_owned()))
    };
    assert_eq!(device(&named), Some((s.key.clone(), s.rohit.clone())));
    assert_eq!(device(&s.codex), Some((s.key.clone(), s.rohit.clone())));
    // A named agent claiming another key than its host's, or hosted by a named agent, has none.
    let other = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": s.ws, "label": "x", "tokenHash": "h3", "hint": "z", "perms": Perms::ALL_EDIT,
                "createdBy": s.rohit, "revoked": false }),
    );
    let wrong_key = w.agent(&s.ws, &s.rohit, "wrong", Some(other.as_str()), Some(s.codex.as_str()));
    assert_eq!(device(&wrong_key), None);
    let nested = w.agent(&s.ws, &s.rohit, "nested", Some(s.key.as_str()), Some(named.as_str()));
    assert_eq!(device(&nested), None);
    // A person has no device; nor does a key whose maker is an agent.
    assert_eq!(device(&s.rohit), None);
    w.patch(Table::ApiKeys, &other, json!({ "createdBy": s.codex }));
    let on_other = w.agent(&s.ws, &s.rohit, "other", Some(other.as_str()), None);
    assert_eq!(device(&on_other), None);
}

#[test]
fn a_run_someone_else_started_narrows_the_device_to_its_starter_until_let_go() {
    let w = World::new("held");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, Some(s.p.as_str()), EDIT_ISSUES);
    assert_eq!(w.perms(&s.codex, Some(s.q.as_str())), Perms::ALL_EDIT);
    let run = w.foreign_run(&s, &s.sam);
    assert_eq!(w.perms(&s.codex, Some(s.q.as_str())), Perms::NONE);
    assert_eq!(w.perms(&s.codex, Some(s.p.as_str())), EDIT_ISSUES);
    let codex = w.row(Table::Members, &s.codex);
    let starters = w.ask(|ctx, r| run_starters(ctx, r, &codex)).unwrap();
    assert_eq!(
        starters.iter().map(|m| m.as_ref().map(|m| id(m).to_owned())).collect::<Vec<_>>(),
        vec![Some(s.sam.clone())]
    );
    // Ending does not let go of a run with a release secret; letting go does.
    w.patch(Table::Runs, &run, json!({ "status": "done", "endedAt": 1 }));
    assert_eq!(w.perms(&s.codex, Some(s.q.as_str())), Perms::NONE);
    w.patch(Table::Runs, &run, json!({ "releasedAt": 2 }));
    assert_eq!(w.perms(&s.codex, Some(s.q.as_str())), Perms::ALL_EDIT);
}

#[test]
fn the_owners_own_runs_narrow_nothing_and_older_rows_count_by_who_asked() {
    let w = World::new("own");
    let s = w.studio();
    w.put(
        Table::Runs,
        json!({ "workspaceId": s.ws, "agentId": s.codex, "requestedBy": s.rohit, "starterId": s.rohit,
                "status": "running", "deviceKeyId": s.key, "heldOn": s.key }),
    );
    assert_eq!(w.perms(&s.codex, Some(s.q.as_str())), Perms::ALL_EDIT);
    let key = w.row(Table::ApiKeys, &s.key);
    assert_eq!(w.ask(|ctx, r| owner_runs(ctx, r, &key)).unwrap().map(|o| o.len()), Some(1));
    // A row from before starterId, asked for by Sam and still running, holds the device.
    w.put(
        Table::Runs,
        json!({ "workspaceId": s.ws, "agentId": s.codex, "requestedBy": s.sam, "status": "running", "deviceKeyId": s.key }),
    );
    assert_eq!(w.perms(&s.codex, Some(s.q.as_str())), Perms::NONE);
}

#[test]
fn more_held_runs_than_can_be_read_reach_nothing() {
    let w = World::new("full");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    for _ in 0..RUNS_READ - 1 {
        w.foreign_run(&s, &s.sam);
    }
    assert_eq!(w.perms(&s.codex, Some(s.p.as_str())), Perms::ALL_EDIT);
    w.foreign_run(&s, &s.sam);
    assert_eq!(w.ask(|ctx, r| held_runs(ctx, r, &s.key)).unwrap(), None);
    assert_eq!(w.perms(&s.codex, Some(s.p.as_str())), Perms::NONE);
}

#[test]
fn a_call_sealed_to_a_run_is_cut_to_its_starters_however_often_the_agent_is_read() {
    // TS: sealedRuns.test.ts "a run token stays sealed to its run for the whole request".
    let w = World::new("sealed");
    let s = w.studio();
    let run = w.foreign_run(&s, &s.sam);
    w.patch(Table::Runs, &run, json!({ "releasedAt": 1, "heldOn": null }));
    let (sealed, other_call) = {
        let ctx = Ctx::new(&w.app, &w.app.identity);
        let sealed = w
            .app
            .store
            .read(|r| {
                let run = r.get(Table::Runs, &run)?.unwrap();
                seal_to(&ctx, &r.get(Table::Members, &s.codex)?.unwrap(), &run);
                let again = r.get(Table::Members, &s.codex)?.unwrap();
                Ok((perms_for(&ctx, r, &again, Some(s.q.as_str())), run_starters(&ctx, r, &again)))
            })
            .unwrap();
        (sealed, w.perms(&s.codex, Some(s.q.as_str())))
    };
    assert_eq!(sealed.0.unwrap(), Perms::NONE);
    assert_eq!(
        sealed.1.unwrap().iter().map(|m| m.as_ref().map(|m| id(m).to_owned())).collect::<Vec<_>>(),
        vec![Some(s.sam)]
    );
    // Another call is not sealed.
    assert_eq!(other_call, Perms::ALL_EDIT);
}

#[test]
fn a_workspace_api_key_reaches_its_projects_at_its_level_until_it_expires() {
    let w = World::new("wskey");
    let s = w.studio();
    let wkey = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": s.ws, "label": "ci", "tokenHash": "h4", "hint": "w", "perms": key_levels("write"),
                "createdBy": s.rohit, "revoked": false,
                "scope": { "projects": [s.p], "level": "write", "expiresAt": now_ms() + 86_400_000.0 } }),
    );
    let bot = w.agent(&s.ws, &s.rohit, "ci", Some(&wkey), None);
    w.grant(&s.ws, &bot, None, Perms::ALL_EDIT);
    assert_eq!(
        level(w.perms(&bot, Some(s.p.as_str()))),
        (Level::Edit, Level::Edit, Level::Edit, Level::Edit, Level::View)
    );
    assert_eq!(w.perms(&bot, Some(s.q.as_str())), Perms::NONE);
    assert_eq!(w.perms(&bot, None), Perms::NONE);
    let m = w.row(Table::Members, &bot);
    assert_eq!(w.ask(|ctx, r| visible_project_ids(ctx, r, &m)).unwrap(), Projects::Only(vec![s.p.clone()]));
    let refused = w.ask(|ctx, r| decider_for(ctx, r, &m, Decision::Decide)).unwrap_err();
    assert_eq!(app_error(refused), ("forbidden".into(), WORKSPACE_KEY_DECIDES.into()));
    w.patch(
        Table::ApiKeys,
        &wkey,
        json!({ "scope": { "projects": [s.p], "level": "read", "expiresAt": now_ms() - 1.0 } }),
    );
    assert_eq!(w.perms(&bot, Some(s.p.as_str())), Perms::NONE);
    assert_eq!(w.ask(|ctx, r| visible_project_ids(ctx, r, &m)).unwrap(), Projects::Only(vec![]));
}

#[test]
fn a_person_decides_as_themself_and_an_agent_as_its_owner_only_outside_runs() {
    let w = World::new("decide");
    let s = w.studio();
    let decide = |member: &str, why: Decision| {
        let m = w.row(Table::Members, member);
        w.ask(|ctx, r| decider_for(ctx, r, &m, why)).map(|d| id(&d).to_owned()).map_err(app_error)
    };
    assert_eq!(decide(&s.sam, Decision::Decide), Ok(s.sam.clone()));
    assert_eq!(decide(&s.codex, Decision::Decide), Ok(s.rohit.clone()));
    let keyless = w.agent(&s.ws, &s.rohit, "loose", None, None);
    assert_eq!(decide(&keyless, Decision::Delete), Err(("forbidden".into(), IN_A_RUN.into())));
    w.foreign_run(&s, &s.sam);
    assert_eq!(
        decide(&s.codex, Decision::Decide),
        Err((
            "forbidden".into(),
            "A run someone else started is going on this device, so it cannot make an owner’s or admin’s decision until that run ends.".into()
        ))
    );
    let codex = w.row(Table::Members, &s.codex);
    let run = w.put(
        Table::Runs,
        json!({ "workspaceId": s.ws, "agentId": s.codex, "requestedBy": s.rohit, "status": "running" }),
    );
    let run = w.row(Table::Runs, &run);
    let sealed = w.ask(|ctx, r| {
        seal_to(ctx, &codex, &run);
        decider_for(ctx, r, &codex, Decision::Decide)
    });
    assert_eq!(sealed.map_err(app_error).unwrap_err(), ("forbidden".into(), DECIDE_IN_A_RUN.into()));
}

#[test]
fn a_member_sees_the_projects_they_were_let_into_and_an_agent_only_those_its_owner_sees() {
    let w = World::new("projects");
    let s = w.studio();
    let sees = |member: &str| {
        let m = w.row(Table::Members, member);
        w.ask(|ctx, r| visible_project_ids(ctx, r, &m)).unwrap()
    };
    assert_eq!(sees(&s.sam), Projects::Only(vec![]));
    // A workspace-wide grant of nothing at all lets into no project.
    w.grant(&s.ws, &s.sam, None, Perms::NONE);
    w.grant(&s.ws, &s.sam, Some(s.q.as_str()), VIEW_CHAT);
    assert_eq!(sees(&s.sam), Projects::Only(vec![s.q.clone()]));
    assert_eq!(sees(&s.rohit), Projects::All);
    let sams = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": s.ws, "label": "sam", "tokenHash": "h2", "hint": "y", "perms": Perms::ALL_EDIT,
                "createdBy": s.sam, "revoked": false }),
    );
    let scout = w.agent(&s.ws, &s.sam, "scout@sam", Some(sams.as_str()), None);
    w.grant(&s.ws, &scout, None, Perms::ALL_EDIT);
    assert_eq!(sees(&scout), Projects::Only(vec![s.q.clone()]));
}

fn folder(w: &World, s: &Studio, name: &str, parent: Option<&str>, restricted: Option<Vec<&str>>) -> String {
    let mut f = json!({ "workspaceId": s.ws, "projectId": s.p, "name": name, "order": 1 });
    if let Some(p) = parent {
        f["parentId"] = json!(p);
    }
    if let Some(who) = restricted {
        f["restrictedTo"] = json!(who);
    }
    w.put(Table::Folders, f)
}

#[test]
fn a_folder_lets_in_only_who_every_restriction_above_it_names_and_admins() {
    let w = World::new("folders");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    let open = folder(&w, &s, "Marketing", None, None);
    let shut = folder(&w, &s, "Board", None, Some(vec![]));
    let sams = folder(&w, &s, "Sam's", Some(open.as_str()), Some(vec![s.sam.as_str()]));
    let deeper = folder(&w, &s, "Deeper", Some(sams.as_str()), None);
    let narrowed = folder(&w, &s, "Narrowed", Some(sams.as_str()), Some(vec![&s.rohit]));
    let gone_parent = w.put(
        Table::Folders,
        json!({ "workspaceId": s.ws, "projectId": s.p, "name": "Orphan", "order": 1, "parentId": "gone" }),
    );
    let folders = w.ask(|ctx, r| folders_of(ctx, r, &s.ws)).unwrap();
    let sam = w.row(Table::Members, &s.sam);
    let rohit = w.row(Table::Members, &s.rohit);
    for (f, sam_in) in
        [(&open, true), (&shut, false), (&sams, true), (&deeper, true), (&narrowed, false), (&gone_parent, false)]
    {
        assert_eq!(lets_in(&folders, Some(f.as_str()), &sam), sam_in, "{}", folders.get(f).unwrap()["name"]);
        assert!(lets_in(&folders, Some(f.as_str()), &rohit));
    }
    assert_eq!(folder_path(&folders, Some(deeper.as_str())).as_deref(), Some("Marketing / Sam's / Deeper"));
    assert!(widens(&folders, Some(sams.as_str()), Some(open.as_str())));
    assert!(!widens(&folders, Some(open.as_str()), Some(sams.as_str())));
    // The checks a member's access makes of each thing, where it is filed.
    let ac_sam = |place: Place| w.ask(|ctx, r| access(ctx, r, &sam).can(&place, Feature::Issues, Level::View)).unwrap();
    let at = |f: &str| Place { project_id: Some(s.p.clone()), folder_id: Some(f.to_owned()) };
    assert!(ac_sam(at(&deeper)));
    assert!(!ac_sam(at(&narrowed)));
    assert!(!ac_sam(at("missing")));
    assert!(w.ask(|ctx, r| access(ctx, r, &sam).hides_any()).unwrap());
    assert!(!w.ask(|ctx, r| access(ctx, r, &rohit).hides_any()).unwrap());
    let hidden = w.ask(|ctx, r| assert_can_at(ctx, r, &sam, &at(&narrowed), Feature::Issues, Level::Edit, "issue"));
    assert_eq!(app_error(hidden.unwrap_err()), ("not_found".into(), "No such issue".into()));
}

#[test]
fn a_folder_past_the_depth_limit_lets_in_only_owners_and_admins() {
    let w = World::new("deep");
    let s = w.studio();
    let mut parent: Option<String> = None;
    for i in 0..MAX_DEPTH + 1 {
        parent = Some(folder(&w, &s, &format!("f{i}"), parent.as_deref(), None));
    }
    let folders = w.ask(|ctx, r| folders_of(ctx, r, &s.ws)).unwrap();
    assert_eq!(audience_of(&folders, parent.as_deref()), Audience::Only(Default::default()));
    let sam = w.row(Table::Members, &s.sam);
    assert!(!lets_in(&folders, parent.as_deref(), &sam));
    let rohit = w.row(Table::Members, &s.rohit);
    assert!(lets_in(&folders, parent.as_deref(), &rohit));
    assert!(w.ask(|ctx, r| access(ctx, r, &rohit).open(parent.as_deref())).unwrap());
}

#[test]
fn a_folder_that_shuts_out_an_agents_owner_shuts_out_the_agent() {
    let w = World::new("owner-folder");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    let key = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": s.ws, "label": "sam's", "tokenHash": "h2", "hint": "y", "perms": Perms::ALL_EDIT,
                "createdBy": s.sam, "revoked": false }),
    );
    let bot = w.agent(&s.ws, &s.sam, "bot@sam", Some(&key), None);
    w.grant(&s.ws, &bot, None, Perms::ALL_EDIT);
    let only_bot = folder(&w, &s, "Bot's", None, Some(vec![bot.as_str()]));
    let shared = folder(&w, &s, "Shared", None, Some(vec![s.sam.as_str(), bot.as_str()]));
    let bot = w.row(Table::Members, &bot);
    let can = |f: &str| {
        let at = Place { project_id: Some(s.p.clone()), folder_id: Some(f.to_owned()) };
        w.ask(|ctx, r| access(ctx, r, &bot).can(&at, Feature::Issues, Level::View)).unwrap()
    };
    assert!(!can(&only_bot));
    assert!(can(&shared));
    let folders = w.ask(|ctx, r| folders_of(ctx, r, &s.ws)).unwrap();
    assert!(!w.ask(|ctx, r| lets(ctx, r, &folders, Some(&only_bot), &bot)).unwrap());
    assert!(w.ask(|ctx, r| lets(ctx, r, &folders, Some(&shared), &bot)).unwrap());
}

#[test]
fn folders_are_kept_in_the_order_they_were_read() {
    let w = World::new("folder-order");
    let s = w.studio();
    for (name, order) in [("third", 3), ("first", 1), ("second", 2)] {
        w.put(Table::Folders, json!({ "workspaceId": s.ws, "projectId": s.p, "name": name, "order": order }));
    }
    let folders = w.ask(|ctx, r| folders_of(ctx, r, &s.ws)).unwrap();
    let names: Vec<&str> = folders.iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["first", "second", "third"]);
}

#[test]
fn an_agents_folders_are_its_owners_and_its_runs_starters_too() {
    let w = World::new("agent-folders");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    let rohits = folder(&w, &s, "Rohit's", None, Some(vec![s.rohit.as_str(), s.codex.as_str()]));
    let codex = w.row(Table::Members, &s.codex);
    let at = Place { project_id: Some(s.p.clone()), folder_id: Some(rohits) };
    assert!(w.ask(|ctx, r| access(ctx, r, &codex).can(&at, Feature::Issues, Level::Edit)).unwrap());
    // While Sam's run is held on the device, Sam's folders are its folders.
    w.foreign_run(&s, &s.sam);
    assert!(!w.ask(|ctx, r| access(ctx, r, &codex).can(&at, Feature::Issues, Level::View)).unwrap());
}

#[test]
fn a_child_page_is_filed_where_its_top_page_is() {
    let w = World::new("docs");
    let s = w.studio();
    let f = folder(&w, &s, "Specs", None, None);
    let top = w.put(Table::Docs, json!({ "workspaceId": s.ws, "projectId": s.p, "folderId": f, "title": "Top" }));
    let child = w.put(Table::Docs, json!({ "workspaceId": s.ws, "projectId": s.p, "parentId": top, "title": "Child" }));
    let orphan =
        w.put(Table::Docs, json!({ "workspaceId": s.ws, "projectId": s.p, "parentId": "gone", "title": "Lost" }));
    let rohit = w.row(Table::Members, &s.rohit);
    let place = |d: &str| {
        let doc = w.row(Table::Docs, d);
        w.ask(|ctx, r| access(ctx, r, &rohit).doc_place(&doc, None)).unwrap()
    };
    assert_eq!(place(&child), Place { project_id: Some(s.p.clone()), folder_id: Some(f) });
    assert_eq!(place(&orphan), Place { project_id: Some(s.p.clone()), folder_id: Some(UNRESOLVED.into()) });
    // Owners and admins are never shut out of a folder, but a place no folder has is not open to anyone else.
    let sam = w.row(Table::Members, &s.sam);
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    assert!(!w.ask(|ctx, r| access(ctx, r, &sam).open(Some(UNRESOLVED))).unwrap());
}

#[test]
fn an_inbox_item_is_seen_only_while_everything_it_names_is() {
    let w = World::new("notice");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    let shut = folder(&w, &s, "Board", None, Some(vec![]));
    let open_issue = w.put(Table::Issues, json!({ "workspaceId": s.ws, "projectId": s.p, "title": "a", "number": 1 }));
    let hidden_issue = w.put(
        Table::Issues,
        json!({ "workspaceId": s.ws, "projectId": s.p, "folderId": shut, "title": "b", "number": 2 }),
    );
    let channel = w.put(Table::Channels, json!({ "workspaceId": s.ws, "projectId": s.p, "name": "launch" }));
    let message =
        w.put(Table::Messages, json!({ "workspaceId": s.ws, "channelId": channel, "body": "hi", "authorId": s.rohit }));
    let sam = w.row(Table::Members, &s.sam);
    let sees = |n: Value| w.ask(|ctx, r| access(ctx, r, &sam).sees_notice(&fields(n))).unwrap();
    assert!(sees(json!({ "issueId": open_issue })));
    assert!(!sees(json!({ "issueId": open_issue, "issueIds": [hidden_issue] })));
    assert!(sees(json!({ "messageId": message })));
    w.patch(Table::Messages, &message, json!({ "deletedAt": 1 }));
    assert!(!sees(json!({ "messageId": message })));
    w.patch(Table::Channels, &channel, json!({ "archivedAt": 1 }));
    assert!(!sees(json!({ "channelId": channel })));
    let board = w.put(Table::Boards, json!({"workspaceId":s.ws,"projectId":s.p,"archived":false}));
    assert!(sees(json!({"boardId":board})));
    w.patch(Table::Boards, &board, json!({"archived":true}));
    assert!(!sees(json!({"boardId":board})));
    w.patch(Table::Boards, &board, json!({"archived":false,"folderId":shut}));
    assert!(!sees(json!({"boardId":board})));
    assert!(!sees(json!({"boardId":krnl_core::new_id(Table::Boards)})));
}

#[test]
fn what_a_call_read_about_access_it_keeps_for_the_rest_of_the_call() {
    // As today's perRequest: a mutation that changes a folder still checks the folders it began with.
    let w = World::new("memo");
    let s = w.studio();
    let f = folder(&w, &s, "Open", None, None);
    let (before, after) = w
        .app
        .store
        .write(|wr| {
            let ctx = Ctx::new(&w.app, &w.app.identity);
            let before = folders_of(&ctx, wr, &s.ws)?.get(&f).is_some_and(|f| f.get("restrictedTo").is_some());
            wr.patch(Table::Folders, &f, fields(json!({ "restrictedTo": [] })))?;
            let after = folders_of(&ctx, wr, &s.ws)?.get(&f).is_some_and(|f| f.get("restrictedTo").is_some());
            Ok((before, after))
        })
        .unwrap();
    assert_eq!((before, after), (false, false));
    // The next call reads it afresh.
    assert!(w.ask(|ctx, r| folders_of(ctx, r, &s.ws)).unwrap().get(&f).unwrap().get("restrictedTo").is_some());
}

#[test]
fn clearing_a_members_grants_takes_every_one() {
    let w = World::new("clear");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, VIEW_CHAT);
    for _ in 0..250 {
        w.grant(&s.ws, &s.sam, Some(s.p.as_str()), EDIT_ISSUES);
    }
    w.app.store.write(|wr| clear_grants(wr, &s.sam).map_err(|e| anyhow::anyhow!("{e}"))).unwrap();
    let left = w.app.store.read(|r| r.count(Table::Grants, &[("memberId", json!(s.sam))])).unwrap();
    assert_eq!(left, 0);
    assert_eq!(w.perms(&s.sam, Some(s.p.as_str())), Perms::NONE);
}

#[test]
fn a_second_row_where_today_reads_one_fails_the_call() {
    // `.unique()`: two workspace grants, or two memberships, are an error rather than a choice.
    let w = World::new("unique");
    let s = w.studio();
    w.grant(&s.ws, &s.sam, None, VIEW_CHAT);
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    let sam = w.row(Table::Members, &s.sam);
    assert!(matches!(w.ask(|ctx, r| perms_for(ctx, r, &sam, None)), Err(AppError::Internal(_))));
    let user = w.row(Table::Members, &s.rohit)["userId"].clone();
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "human", "userId": user, "name": "Rohit", "role": "member" }),
    );
    assert!(matches!(w.ask(|ctx, r| member_of(ctx, r, &s.ws)), Err(AppError::Internal(_))));
}

#[test]
fn an_agent_read_again_with_removed_written_out_is_a_new_read() {
    // TS keys the memo on `${agent.removed}`: a row without the field and one with `removed: false`
    // are two keys, so the second is read afresh.
    let w = World::new("memo-key");
    let s = w.studio();
    let (before, after) = w
        .app
        .store
        .write(|wr| {
            let ctx = Ctx::new(&w.app, &w.app.identity);
            let codex = wr.get(Table::Members, &s.codex)?.unwrap();
            let before = device_for(&ctx, wr, &codex)?.is_some();
            wr.patch(Table::ApiKeys, &s.key, fields(json!({ "revoked": true })))?;
            wr.patch(Table::Members, &s.codex, fields(json!({ "removed": false })))?;
            let codex = wr.get(Table::Members, &s.codex)?.unwrap();
            let after = device_for(&ctx, wr, &codex)?.is_some();
            Ok((before, after))
        })
        .unwrap();
    assert_eq!((before, after), (true, false));
}

#[test]
fn a_database_page_is_placed_by_its_database_and_a_list_does_not_guess_one_it_cannot_place() {
    let w = World::new("db-page");
    let s = w.studio();
    let rohit = w.row(Table::Members, &s.rohit);
    let place = |page: &str| {
        let doc = w.row(Table::Docs, page);
        let direct = w.ask(|ctx, r| access(ctx, r, &rohit).doc_place(&doc, None));
        let listed = w.ask(|ctx, r| access(ctx, r, &rohit).list_place(&doc, None)).unwrap();
        (direct, listed)
    };
    let refused = |e: AppResult<Place>, want: &str| {
        assert!(matches!(e, Err(AppError::App { message, .. }) if message == want));
    };
    // No template is on this device (no databaseTemplates table yet): refused, and a list hides it.
    let template = w.put(
        Table::Docs,
        json!({ "workspaceId": s.ws, "projectId": s.p, "databaseTemplateId": "t", "title": "Template" }),
    );
    let (direct, listed) = place(&template);
    refused(direct, "No such template page");
    assert_eq!(listed.folder_id.as_deref(), Some(UNRESOLVED));
    // A row's page is filed where its database is: here, in a folder.
    let folder = krnl_core::new_id(Table::Folders);
    let database = w.put(
        Table::Databases,
        json!({ "workspaceId": s.ws, "projectId": s.p, "folderId": folder, "archived": false, "properties": [] }),
    );
    let row = w.put(Table::DatabaseRows, json!({ "workspaceId": s.ws, "databaseId": database, "archived": false }));
    let page =
        w.put(Table::Docs, json!({ "workspaceId": s.ws, "projectId": s.p, "databaseRowId": row, "title": "Row" }));
    w.patch(Table::DatabaseRows, &row, json!({ "pageId": page }));
    let child =
        w.put(Table::Docs, json!({ "workspaceId": s.ws, "projectId": s.p, "parentId": page, "title": "Child" }));
    let (direct, _) = place(&child);
    let direct = direct.unwrap();
    assert_eq!(
        (direct.project_id.as_deref(), direct.folder_id.as_deref()),
        (Some(s.p.as_str()), Some(folder.as_str()))
    );
    // A page in another project than its database (a move half done) is not placed in either.
    let other = w.put(Table::Projects, json!({ "workspaceId": s.ws, "name": "Other", "key": "OTH" }));
    w.patch(Table::Docs, &page, json!({ "projectId": other }));
    w.patch(Table::Docs, &child, json!({ "projectId": other }));
    let (direct, listed) = place(&child);
    refused(direct, "No such row page");
    assert_eq!(listed.folder_id.as_deref(), Some(UNRESOLVED));
    // An archived row, or a row whose page is another, is no place either.
    w.patch(Table::Docs, &page, json!({ "projectId": s.p }));
    w.patch(Table::Docs, &child, json!({ "projectId": s.p }));
    w.patch(Table::DatabaseRows, &row, json!({ "archived": true }));
    refused(place(&child).0, "No such row page");
    w.patch(Table::DatabaseRows, &row, json!({ "archived": false, "pageId": template }));
    refused(place(&child).0, "No such row page");
}

#[test]
fn a_deletion_time_of_zero_is_no_deletion() {
    // `if (at)`, and `new Date(at)` drops a fraction of a millisecond towards zero.
    assert_eq!(deletion_day(-0.1), "1 January 1970");
    let w = World::new("zero");
    let s = w.studio();
    w.patch(Table::Workspaces, &s.ws, json!({ "deletion": { "at": 0 } }));
    assert_eq!(w.perms(&s.rohit, None), Perms::ALL_EDIT);
    assert!(w.ask(|_, r| assert_open(r, &s.ws)).is_ok());
}

/// The ids a walk gives up, in its order, with nothing more asked of them.
fn ids_of(walk: Walk<impl Iterator<Item = Doc>>) -> Vec<String> {
    take(walk, 100, |_| true).iter().map(|m| id(m).to_owned()).collect()
}

#[test]
fn current_members_leave_out_the_removed_and_archived_unless_asked() {
    let w = World::new("current");
    let s = w.studio();
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "human", "name": "Gone", "role": "member", "removed": true }),
    );
    let later = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "human", "name": "Later", "role": "member", "removed": false }),
    );
    let shelved = w.agent(&s.ws, &s.rohit, "shelved@mac", Some(&s.key), None);
    w.patch(Table::Members, &shelved, json!({ "archivedAt": 1 }));
    let elsewhere = w.put(Table::Workspaces, json!({ "name": "Elsewhere", "color": "#000", "createdBy": "u" }));
    w.put(Table::Members, json!({ "workspaceId": elsewhere, "kind": "human", "name": "Out", "role": "owner" }));
    let people = w.ask(|_, r| Ok(ids_of(current_members(r, &s.ws, "human", false)?))).unwrap();
    assert_eq!(people, vec![s.rohit.clone(), s.sam.clone(), later]);
    let agents = w.ask(|_, r| Ok(ids_of(current_members(r, &s.ws, "agent", false)?))).unwrap();
    assert_eq!(agents, vec![s.codex.clone()]);
    let with_archived = w.ask(|_, r| Ok(ids_of(current_members(r, &s.ws, "agent", true)?))).unwrap();
    assert_eq!(with_archived, vec![s.codex.clone(), shelved]);
}

#[test]
fn key_agents_are_the_keys_own_and_hosted_agents_in_one_workspace() {
    let w = World::new("key-agents");
    let s = w.studio();
    let hosted = w.agent(&s.ws, &s.rohit, "scout", Some(&s.key), Some(&s.codex));
    let removed = w.agent(&s.ws, &s.rohit, "old@mac", Some(&s.key), None);
    w.patch(Table::Members, &removed, json!({ "removed": true }));
    let other_key = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": s.ws, "label": "pc", "tokenHash": "h2", "hint": "y", "perms": Perms::ALL_EDIT,
                "createdBy": s.rohit, "revoked": false }),
    );
    w.agent(&s.ws, &s.rohit, "codex@pc", Some(&other_key), None);
    let elsewhere = w.put(Table::Workspaces, json!({ "name": "Elsewhere", "color": "#000", "createdBy": "u" }));
    w.agent(&elsewhere, &s.rohit, "codex@mac", Some(&s.key), None);
    let on_key = w.ask(|_, r| Ok(ids_of(key_agents(r, &s.key, &s.ws)?))).unwrap();
    assert_eq!(on_key, vec![s.codex.clone(), hosted]);
}

#[test]
fn a_page_whose_check_fails_stops_there_and_fails() {
    use krnl_core::access::{Membership, Role, Viewer};
    let viewer = Viewer {
        user_id: "u".into(),
        memberships: HashMap::from([("w".to_owned(), Membership { member_id: "m".into(), role: Role::Member })]),
    };
    let asked = std::cell::Cell::new(0);
    let rows = (1..=1000).map(|n| fields(json!({ "_id": format!("r{n}"), "workspaceId": "w" })));
    let failed = ask_page(
        Walk::new(rows),
        &viewer,
        |d| {
            asked.set(asked.get() + 1);
            if d["_id"] == "r2" {
                Err(AppError::app("conflict", "two grants"))
            } else {
                Ok(true)
            }
        },
        500,
    );
    assert!(failed.is_err());
    assert_eq!(asked.get(), 2, "no row after the failed check is asked about");
}

// TS: hub/convex/lib/access.ts:348,376 queries absent projectId, not JSON null.
#[test]
fn explicit_null_import_shape_is_not_a_workspace_grant() {
    let w = World::new("null-grant");
    let s = w.studio();
    let grant = krnl_core::new_id(Table::Grants);
    // Same materialised shape as krnl-import's import_preserves_explicit_null_grant_shape_literal_escape_text_and_binary_nuls.
    let shape = json!({"workspaceId":s.ws,"memberId":s.sam,"projectId":null,
        "perms":{"chat":"edit","issues":"edit","docs":"edit","boards":"edit","agents":"edit"}});
    let changes: Vec<krnl_store::Op> = shape
        .as_object()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, (field, value))| krnl_store::Op {
            hlc: krnl_core::Hlc { millis: 1, counter: i as u32, device: 91 }.encode(),
            table: Table::Grants.number(),
            id: grant.clone(),
            field: field.clone(),
            value: Some(value.clone()),
        })
        .collect();
    w.app.store.write(|db| db.apply(&changes)).unwrap();
    assert_eq!(w.row(Table::Grants, &grant).get("projectId"), Some(&Value::Null));
    let member = w.row(Table::Members, &s.sam);
    assert_eq!(w.perms(&s.sam, None), Perms::NONE);
    assert_eq!(w.perms(&s.sam, Some(&s.p)), Perms::NONE);
    assert_eq!(w.perms(&s.sam, Some(&s.q)), Perms::NONE);
    assert_eq!(w.ask(|ctx, r| visible_project_ids(ctx, r, &member)).unwrap(), Projects::Only(vec![]));
    // True absent-project grant control, with the malformed grant still present.
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    assert_eq!(w.perms(&s.sam, None), Perms::ALL_EDIT);
    assert_eq!(w.perms(&s.sam, Some(&s.p)), Perms::ALL_EDIT);
    assert_eq!(w.ask(|ctx, r| visible_project_ids(ctx, r, &member)).unwrap(), Projects::All);
}

// Old core-only grant references must not become valid as a side effect of an unrelated edit.
#[test]
fn legacy_nul_member_reference_stays_inert_after_unrelated_grant_edits() {
    let w = World::new("legacy-grant-reference");
    let s = w.studio();
    let grant = krnl_core::new_id(Table::Grants);
    let malformed = format!("{}\u{0}", s.sam);
    let body = json!({"workspaceId":s.ws,"memberId":malformed,"perms":Perms::ALL_EDIT});
    w.app
        .store
        .write(|tx| {
            tx.conn()
                .execute("insert into grants (id, created, doc) values (?1, 1, ?2)", [&grant, &body.to_string()])?;
            for (i, (field, value)) in body.as_object().unwrap().iter().enumerate() {
                tx.conn().execute(
                    "insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, ?4, ?5)",
                    krnl_store::rusqlite::params![
                        krnl_core::Hlc { millis: 1, counter: i as u32, device: 95 }.encode(),
                        Table::Grants.number(),
                        grant,
                        field,
                        value.to_string()
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let history = w.app.store.ops_since(0, 10000).unwrap();
    let member = w.row(Table::Members, &s.sam);
    for edited in [false, true] {
        if edited {
            w.patch(Table::Grants, &grant, json!({"note":"edited\u{0}"}));
        }
        assert_eq!(w.perms(&s.sam, None), Perms::NONE);
        assert_eq!(w.perms(&s.sam, Some(&s.p)), Perms::NONE);
        assert_eq!(w.ask(|ctx, r| visible_project_ids(ctx, r, &member)).unwrap(), Projects::Only(vec![]));
        assert_eq!(w.row(Table::Grants, &grant).get("memberId"), Some(&json!(malformed)));
    }
    let after = w.app.store.ops_since(0, 10000).unwrap();
    assert_eq!(&after.0[..history.0.len()], history.0.as_slice());
    assert_eq!(after.0[history.0.len()..].iter().map(|op| op.field.as_str()).collect::<Vec<_>>(), ["note"]);
    assert_eq!(w.row(Table::Grants, &grant).get("note"), Some(&json!("edited")));
    let raw: String = w
        .app
        .store
        .read(|r| Ok(r.conn().query_row("select doc from grants where id = ?1", [&grant], |r| r.get(0))?))
        .unwrap();
    assert!(raw.contains("\\u0000"));
    // Same permissions with a real reference are effective, while the malformed grant stays inert.
    w.grant(&s.ws, &s.sam, None, Perms::ALL_EDIT);
    assert_eq!(w.perms(&s.sam, Some(&s.p)), Perms::ALL_EDIT);
    assert_eq!(w.ask(|ctx, r| visible_project_ids(ctx, r, &member)).unwrap(), Projects::All);
}
