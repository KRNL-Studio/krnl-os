//! Who I am (hub/convex/users.ts): the account the sign-in names, its Terms and its name.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, no_args, optional};
use super::js::{js_slice, js_trim};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{require_user, take, viewer_of};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("users:me", Run::Query(users_me)),
    ("users:ensure", Run::Mutation(users_ensure)),
    ("users:acceptTerms", Run::Mutation(accept_terms)),
    ("users:rename", Run::Mutation(rename)),
];

/// The Terms' version (hub/shared/legal.ts `TERMS_VERSION`).
const TERMS_VERSION: f64 = 1.0;

/// One's own row.
fn own(v: &Viewer, d: &Doc) -> bool {
    str_of(d, "_id") == v.user_id
}

pub fn users_me(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty()) };
    let viewer = viewer_of(r, &user)?;
    Ok(check(&viewer, user, &own).map(|u| u.map(Value::Object)).unwrap_or_else(Visible::empty))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnsureArgs {
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    email: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    avatar_url: Option<String>,
}

/// The part of an email before the `@`, if it is not empty.
pub(crate) fn local_part(email: &str) -> Option<String> {
    email.split('@').next().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Called once the app has a session: creates or refreshes the user row. Identity always comes from
/// the sign-in; the app's hint is only a display name.
pub fn users_ensure(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let hint: EnsureArgs = args(a)?;
    let id = ctx.identity;
    // A local identity has no given and family name, and no picture.
    // Nor is an address a name: a sign-in that brings none is called by its email (remote_auth.rs).
    let name = Some(id.name.clone())
        .filter(|n| !n.is_empty() && *n != id.email)
        .or_else(|| hint.name.as_deref().map(|n| js_slice(js_trim(n), 60).to_owned()).filter(|n| !n.is_empty()))
        .or_else(|| local_part(&id.email))
        .or_else(|| hint.email.as_deref().and_then(local_part))
        .unwrap_or_else(|| "Someone".into());
    // On a hosted core the sign-in says who someone is, so an email the app offers is not kept: a person
    // signed in without one has none on file. This device's own core and its test people take the app's.
    let offered = hint.email.filter(|_| !ctx.app.remote_auth.is_remote());
    let email = Some(id.email.clone()).filter(|e| !e.is_empty()).or(offered);
    let avatar = hint.avatar_url.filter(|u| u.starts_with("https://"));
    if let Some(existing) = ctx.user(w)? {
        if ctx.app.provisioned_workspace.is_some() && existing.contains_key("deletion") {
            return Ok(existing["_id"].clone());
        }
        sign_in::bind(w, &id.token_identifier, str_of(&existing, "_id"), Via::Ensure)?;
        let mut patch = Doc::new();
        // TS: users.ts:46, `if (email && ...)`: an empty hint keeps the email on file.
        if let Some(e) = email.as_deref().filter(|e| !e.is_empty()) {
            if existing.get("email").and_then(Value::as_str) != Some(e) {
                patch.insert("email".into(), json!(e));
            }
        }
        if let Some(a) = &avatar {
            if existing.get("avatarUrl").and_then(Value::as_str) != Some(a) {
                patch.insert("avatarUrl".into(), json!(a));
            }
        }
        let on_file = existing.get("email").and_then(Value::as_str);
        let unnamed = |n: &str| n == "Someone" || (!n.is_empty() && [email.as_deref(), on_file].contains(&Some(n)));
        let mut called = str_of(&existing, "name");
        if unnamed(called) && name != "Someone" {
            patch.insert("name".into(), json!(name));
            called = &name;
        }
        // Cloud creates a membership before the first sign-in, and the app shows that row's name. Repair the
        // placeholder there whenever the account has a name, even one it was given earlier.
        if ctx.app.provisioned_workspace.is_some() && !unnamed(called) {
            let rows = w.scan(Table::Members, &[("userId", existing["_id"].clone())], Order::Asc, None)?;
            for member in take(rows, usize::MAX, |m| m["kind"] == "human" && unnamed(str_of(m, "name"))) {
                w.patch(Table::Members, str_of(&member, "_id"), fields(json!({"name": called})))?;
            }
        }
        if !patch.is_empty() {
            w.patch(Table::Users, str_of(&existing, "_id"), patch)?;
        }
        return Ok(existing["_id"].clone());
    }
    // TS: users.ts:51 moves an account last signed in through the hosted app's former sign-in, but
    // only for an email the signed token vouches for (`emailVerified`). A local identity carries no
    // such token, so that never applies here.
    let mut doc = fields(json!({ "tokenIdentifier": id.token_identifier, "name": name }));
    if let Some(e) = email {
        doc.insert("email".into(), json!(e));
    }
    if let Some(a) = avatar {
        doc.insert("avatarUrl".into(), json!(a));
    }
    let user = w.insert(Table::Users, doc)?;
    sign_in::bind(w, &id.token_identifier, &user, Via::Ensure)?;
    Ok(json!(user))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TermsArgs {
    version: f64,
}

/// Accepting the Terms (KOB-16): the version is kept on the account, with the time. Only the current
/// version is accepted, so an old window cannot record an older one.
fn accept_terms(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let TermsArgs { version } = args(a)?;
    let user = require_user(ctx, w)?;
    if version != TERMS_VERSION {
        return Err(AppError::app(
            "bad_request",
            "These Terms have changed. Reload the page to read the current ones.",
        ));
    }
    let accepted = user.get("terms").and_then(|t| t.get("version")).and_then(Value::as_f64);
    if accepted != Some(version) {
        w.patch(Table::Users, str_of(&user, "_id"), fields(json!({ "terms": { "version": 1, "at": now_ms() } })))?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameArgs {
    name: String,
}

fn rename(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RenameArgs { name } = args(a)?;
    // The account's name is shown in every workspace it is in: a sign-in limited to one workspace
    // (remote_auth.rs `workspace_scope`) may not change what the others see.
    if crate::access::workspace_scope(ctx).is_some() {
        return Err(AppError::app(
            "forbidden",
            "This sign-in is limited to one workspace: rename the account from a sign-in of your own",
        ));
    }
    let user = require_user(ctx, w)?;
    let clean = js_slice(js_trim(&name), 60);
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "Name cannot be empty"));
    }
    let user_id = str_of(&user, "_id");
    w.patch(Table::Users, user_id, fields(json!({ "name": clean })))?;
    // The name people see in every workspace stays in step.
    // TS takes 200 from by_userId_and_workspaceId. The store has no such index, so this reads the
    // person's memberships and orders them as that index does: by workspace, then by creation.
    let mut rows = take(w.scan(Table::Members, &[("userId", json!(user_id))], Order::Asc, None)?, usize::MAX, |_| true);
    rows.sort_by(|a, b| str_of(a, "workspaceId").cmp(str_of(b, "workspaceId")));
    rows.truncate(200);
    for m in rows {
        w.patch(Table::Members, str_of(&m, "_id"), fields(json!({ "name": clean })))?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{App, Identity};
    use krnl_core::{new_id, Hlc};
    use krnl_store::sign_in::Binding;
    use krnl_store::test_support::{test_dir, TempDir};
    use krnl_store::{Op, Store};

    fn app(name: &str) -> (TempDir, App) {
        let dir = test_dir(&format!("krnl-ensure-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[11u8; 32]).unwrap();
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Me".into(),
            email: "me@krnl.test".into(),
        };
        (dir, App::new(store, identity, None))
    }

    #[test]
    fn ensure_keeps_the_users_token_and_binds_the_new_person() {
        let (_app_dir, app) = app("new");
        let ctx = Ctx::new(&app, &app.identity);
        let me = app.store.write(|w| Ok(users_ensure(&ctx, w, json!({}))?)).unwrap();
        app.store
            .read(|r| {
                let user = r.get(Table::Users, me.as_str().unwrap())?.unwrap();
                assert_eq!(user["tokenIdentifier"], app.identity.token_identifier);
                assert_eq!(user["name"], "Me");
                assert_eq!(user["email"], "me@krnl.test");
                assert_eq!(
                    sign_in::bound_user(r, &app.identity.token_identifier)?,
                    Binding::Bound { user_id: me.as_str().unwrap().into(), via: Via::Ensure }
                );
                Ok(())
            })
            .unwrap();
        let again = app.store.write_tracked(|w| Ok(users_ensure(&ctx, w, json!({}))?)).unwrap();
        assert_eq!(again.0, me);
        assert!(again.1.is_empty());
    }

    #[test]
    fn a_synced_token_before_first_ensure_never_chooses_the_person() {
        let (_app_dir, app) = app("synced-first");
        let ctx = Ctx::new(&app, &app.identity);
        let stranger = new_id(Table::Users);
        let changes = [
            ("_creationTime", json!(1)),
            ("name", json!("Stranger")),
            ("tokenIdentifier", json!(app.identity.token_identifier)),
        ];
        let ops: Vec<_> = changes
            .into_iter()
            .enumerate()
            .map(|(n, (field, value))| Op {
                hlc: Hlc { millis: 1, counter: n as u32, device: 42 }.encode(),
                table: Table::Users.number(),
                id: stranger.clone(),
                field: field.into(),
                value: Some(value),
            })
            .collect();
        app.store.write(|w| w.apply(&ops)).unwrap();
        assert_eq!(
            app.store.read(|r| sign_in::bound_user(r, &app.identity.token_identifier)).unwrap(),
            Binding::Unbound
        );
        assert!(app.store.read(|r| Ok(ctx.user(r)?)).unwrap().is_none());
        let before = app.store.read(|r| r.get(Table::Users, &stranger)).unwrap();
        let me = app.store.write(|w| Ok(users_ensure(&ctx, w, json!({}))?)).unwrap();
        assert_ne!(me, stranger);
        app.store
            .read(|r| {
                assert_eq!(r.count(Table::Users, &[])?, 2);
                assert_eq!(r.get(Table::Users, &stranger)?, before);
                assert_eq!(ctx.user(r)?.unwrap()["_id"], me);
                assert_eq!(
                    sign_in::bound_user(r, &app.identity.token_identifier)?,
                    Binding::Bound { user_id: me.as_str().unwrap().into(), via: Via::Ensure }
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn an_upgrade_binds_both_legacy_people_before_either_calls_ensure() {
        let (_app_dir, app) = app("legacy-people");
        let path = app.store.path().to_owned();
        let owner = app.identity.clone();
        let bea = Identity { token_identifier: "test|bea".into(), name: "Bea".into(), email: String::new() };
        let (a, b) = app
            .store
            .write(|w| {
                w.conn().execute_batch(
                    "drop table deviceSignIns; delete from migrations where name like 'deviceSignIns/%';",
                )?;
                let a = w.insert(
                    Table::Users,
                    fields(json!({ "tokenIdentifier": owner.token_identifier,
                "name": owner.name, "email": owner.email })),
                )?;
                let b = w.insert(
                    Table::Users,
                    fields(json!({ "tokenIdentifier": bea.token_identifier, "name": bea.name })),
                )?;
                Ok((a, b))
            })
            .unwrap();
        let logged = app.store.ops_since(0, 100).unwrap();
        drop(app);
        let app = App::new(Store::open(&path, &[11u8; 32]).unwrap(), owner.clone(), None);
        app.store
            .read(|r| {
                for (who, user) in [(&owner, &a), (&bea, &b)] {
                    assert_eq!(
                        sign_in::bound_user(r, &who.token_identifier)?,
                        Binding::Bound { user_id: user.clone(), via: Via::Ensure }
                    );
                    assert_eq!(Ctx::new(&app, who).user(r)?.unwrap()["_id"], *user);
                }
                Ok(())
            })
            .unwrap();
        for (who, user) in [(&owner, &a), (&bea, &b)] {
            let ctx = Ctx::new(&app, who);
            assert_eq!(app.store.write(|w| Ok(users_ensure(&ctx, w, json!({}))?)).unwrap(), *user);
        }
        assert_eq!(app.store.read(|r| r.count(Table::Users, &[])).unwrap(), 2);
        assert_eq!(app.store.ops_since(0, 100).unwrap(), logged);
    }

    #[test]
    fn cloud_sign_in_repairs_the_user_and_chat_name_but_keeps_a_chosen_name() {
        let (_dir, mut app) = app("cloud-profile");
        app.set_provisioned_workspace(Some(uuid::Uuid::new_v4()));
        let mut id = Identity { token_identifier: "workos|owner".into(), name: String::new(), email: String::new() };
        app.store
            .write(|w| {
                let user = users_ensure(&Ctx::new(&app, &id), w, json!({}))?;
                let uid = user.as_str().unwrap();
                let member = w.insert(
                    Table::Members,
                    fields(json!({
                        "workspaceId": new_id(Table::Workspaces), "kind": "human",
                        "userId": user, "name": "Someone", "role": "owner"
                    })),
                )?;
                id.name = "Ada Lovelace".into();
                id.email = "ada@example.test".into();
                let ctx = Ctx::new(&app, &id);
                assert_eq!(users_ensure(&ctx, w, json!({}))?, user);
                assert_eq!(w.get(Table::Users, uid)?.unwrap()["name"], "Ada Lovelace");
                assert_eq!(w.get(Table::Members, &member)?.unwrap()["name"], "Ada Lovelace");
                assert!(w.get(Table::Users, uid)?.unwrap()["email"] == id.email);
                rename(&ctx, w, json!({"name":"Countess"}))?;
                id.email = "new@example.test".into();
                users_ensure(&Ctx::new(&app, &id), w, json!({}))?;
                assert_eq!(w.get(Table::Users, uid)?.unwrap()["name"], "Countess");
                assert_eq!(w.get(Table::Members, &member)?.unwrap()["name"], "Countess");
                assert!(w.get(Table::Users, uid)?.unwrap()["email"] == id.email);
                // The account has its name, and only the row the app shows was left behind.
                w.patch(Table::Members, &member, fields(json!({"name":"Someone"})))?;
                users_ensure(&Ctx::new(&app, &id), w, json!({}))?;
                assert_eq!(w.get(Table::Members, &member)?.unwrap()["name"], "Countess");
                // An older core put the address where a sign-in brought no name.
                for at in [uid, &member] {
                    let table = if at == uid { Table::Users } else { Table::Members };
                    w.patch(table, at, fields(json!({ "name": id.email })))?;
                }
                users_ensure(&Ctx::new(&app, &id), w, json!({}))?;
                assert_eq!(w.get(Table::Users, uid)?.unwrap()["name"], "Ada Lovelace");
                assert_eq!(w.get(Table::Members, &member)?.unwrap()["name"], "Ada Lovelace");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_sign_in_with_only_an_address_is_not_called_by_it() {
        let (_dir, app) = app("address-only");
        let bea = "bea@example.test".to_owned();
        let id = Identity { token_identifier: "workos|bea".into(), name: bea.clone(), email: bea };
        app.store
            .write(|w| {
                let user = users_ensure(&Ctx::new(&app, &id), w, json!({}))?;
                assert_eq!(w.get(Table::Users, user.as_str().unwrap())?.unwrap()["name"], "bea");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_hint_email_names_someone_with_no_other_name() {
        assert_eq!(local_part("bea@example.com").as_deref(), Some("bea"));
        assert_eq!(local_part("@example.com"), None);
    }
}
