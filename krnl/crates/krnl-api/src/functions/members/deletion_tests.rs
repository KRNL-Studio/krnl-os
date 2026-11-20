//! Direct membership-ending effects only. No account deletion scheduling, purge or provider calls.

use super::*;
use crate::functions::world::World;

fn row(w: &World, table: Table, id: &str) -> Doc {
    w.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
}

fn grant(w: &World, user: &str, member: &str, workspace: &str, revoked: Option<Value>) -> String {
    let mut doc = fields(json!({ "userId": user, "memberId": member, "workspaceId": workspace }));
    if let Some(at) = revoked {
        doc.insert("revokedAt".into(), at);
    }
    w.put(Table::McpGrants, Value::Object(doc))
}

// TS: hub/convex/leave.test.ts:238-256, MCP persisted-revocation subset; members.ts:411-420.
// Uses the registered public mutation and its normal transaction, not a private-helper substitute.
#[test]
fn public_member_removal_revokes_matching_mcp_only() {
    let w = World::new("remove-mcp");
    let (_, member) = w.join("priya");
    let user = str_of(&row(&w, Table::Members, &member), "userId").to_owned();
    let owner_user = str_of(&row(&w, Table::Members, &w.me), "userId").to_owned();
    let other_ws = w.ok(&w.owner, "workspaces:create", json!({ "name": "Other" }));
    let other_member = w.put(
        Table::Members,
        json!({ "workspaceId": other_ws, "userId": user,
        "name": "Priya", "kind": "human", "role": "member" }),
    );
    let controls = [
        grant(&w, &user, &w.me, &w.ws, None),
        grant(&w, &user, &other_member, other_ws.as_str().unwrap(), None),
        grant(&w, &owner_user, &member, &w.ws, None),
        grant(&w, &user, &member, &w.ws, Some(json!(0))),
        grant(&w, &user, &member, &w.ws, Some(Value::Null)),
        grant(&w, &user, &member, &w.ws, Some(json!(123))),
    ];
    let before: Vec<_> = controls.iter().map(|id| row(&w, Table::McpGrants, id)).collect();
    let mut matching = Vec::new();
    w.app
        .store
        .write(|tx| {
            for _ in 0..203 {
                matching.push(tx.insert(
                    Table::McpGrants,
                    fields(json!({ "userId": user, "memberId": member, "workspaceId": w.ws })),
                )?);
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(w.ok(&w.owner, "members:remove", json!({ "memberId": member })), Value::Null);
    assert_eq!(row(&w, Table::Members, &member)["removed"], true);
    for (id, expected) in controls.iter().zip(&before) {
        assert_eq!(&row(&w, Table::McpGrants, id), expected, "control {id}");
    }
    assert!(!row(&w, Table::Members, &other_member).contains_key("removed"));
    let at = row(&w, Table::McpGrants, &matching[0]).get("revokedAt").cloned();
    assert!(at.as_ref().is_some_and(Value::is_number), "matching MCP grant remains active after public removal");
    for id in matching {
        assert_eq!(row(&w, Table::McpGrants, &id).get("revokedAt"), at.as_ref());
    }
}

// TS: hub/convex/members.ts:283-306: refusal checks run before ending any membership.
#[test]
fn public_member_refusals_leave_mcp_and_members_unchanged() {
    let w = World::new("remove-mcp-refusals");
    let (priya, member) = w.join("priya");
    let owner_user = str_of(&row(&w, Table::Members, &w.me), "userId").to_owned();
    let g = grant(&w, &owner_user, &w.me, &w.ws, None);
    let before = row(&w, Table::McpGrants, &g);
    assert_eq!(
        w.refused(&priya, "members:remove", json!({ "memberId": w.me })),
        "Only an owner or admin can remove people"
    );
    assert_eq!(
        w.refused(&w.owner, "members:remove", json!({ "memberId": w.me })),
        "A workspace needs at least one owner. Make someone else an owner first."
    );
    assert_eq!(
        w.refused(&w.owner, "members:leave", json!({ "workspaceId": w.ws })),
        "A workspace needs at least one owner. Make someone else an owner first."
    );
    assert_eq!(row(&w, Table::McpGrants, &g), before);
    assert!(!row(&w, Table::Members, &w.me).contains_key("removed"));
    assert!(!row(&w, Table::Members, &member).contains_key("removed"));
}

// TS: hub/convex/leave.test.ts:149-218,220-235, persisted MCP/site-connection subset only.
// Provider refresh/HTTP and dev mode frames are not implemented or exercised here.
#[test]
fn public_leave_and_reentry_keep_old_mcp_connections_revoked() {
    let w = World::new("leave-mcp-back");
    let (who, member) = w.join("priya");
    let user = str_of(&row(&w, Table::Members, &member), "userId").to_owned();
    let g = grant(&w, &user, &member, &w.ws, None);
    let site = w.put(Table::SiteConnections, json!({ "memberId": member }));
    assert_eq!(w.ok(&who, "members:leave", json!({ "workspaceId": w.ws })), Value::Null);
    let ended = row(&w, Table::McpGrants, &g);
    assert!(ended["revokedAt"].is_number());
    assert_eq!(row(&w, Table::SiteConnections, &site)["revokedAt"], ended["revokedAt"]);
    let code = w.ok(&w.owner, "rooms:createCode", json!({ "workspaceId": w.ws }));
    assert_eq!(w.ok(&who, "rooms:enter", json!({ "code": code["display"] }))["ok"], true);
    let back = row(&w, Table::Members, &member);
    assert_eq!(back["removed"], false);
    assert_eq!(back["userId"], user);
    // TS :229-232: a member again, with what the new code gives.
    assert_eq!(back["role"], "member");
    assert_eq!(row(&w, Table::McpGrants, &g), ended);
}

struct Ending {
    w: World,
    user: String,
    other: String,
    key: String,
    agent: String,
    pairing: String,
    code: String,
    mcp: String,
    site: String,
    asked: String,
    device_run: String,
    retained: Vec<(Table, String, Doc)>,
}

impl Ending {
    fn new(label: &str) -> Self {
        let w = World::new(label);
        let (_, other) = w.join("priya");
        let user = str_of(&row(&w, Table::Members, &w.me), "userId").to_owned();
        let key = w.put(Table::ApiKeys, json!({ "workspaceId": w.ws, "createdBy": w.me, "revoked": false }));
        let agent = w.put(
            Table::Members,
            json!({ "workspaceId": w.ws, "name": "runner", "kind": "agent",
            "role": "member", "agent": { "keyId": key, "createdBy": w.me, "runtime": "local" } }),
        );
        w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": agent, "perms": Perms::ALL_EDIT }));
        w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": w.me, "perms": Perms::ALL_EDIT }));
        let pairing = w.put(Table::Pairings, json!({ "workspaceId": w.ws, "createdBy": w.me }));
        let code = w.put(Table::RoomCodes, json!({ "workspaceId": w.ws, "createdBy": w.me, "revoked": false }));
        let mcp = grant(&w, &user, &w.me, &w.ws, None);
        let site = w.put(Table::SiteConnections, json!({ "memberId": w.me }));
        let asked = w.put(Table::Runs, json!({ "workspaceId": w.ws, "requestedBy": w.me, "status": "queued" }));
        let device_run = w.put(
            Table::Runs,
            json!({ "workspaceId": w.ws, "requestedBy": other,
            "starterId": other, "agentId": agent, "deviceKeyId": key, "status": "queued" }),
        );
        let message =
            w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "A message that stays" }));
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Launch" }));
        let issue = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Authored issue" }));
        let doc = w.put(
            Table::Docs,
            json!({ "workspaceId": w.ws, "createdBy": w.me, "updatedBy": w.me,
            "title": "Retained doc", "markdown": "Authored page", "updatedAt": 41, "archived": false }),
        );
        let used_pairing = w.put(Table::Pairings, json!({ "workspaceId": w.ws, "createdBy": w.me, "keyId": key }));
        let foreign_key = w.put(Table::ApiKeys, json!({ "workspaceId": w.ws, "createdBy": other, "revoked": false }));
        let foreign_mcp = grant(&w, &user, &other, &w.ws, None);
        let running = w.put(Table::Runs, json!({ "workspaceId": w.ws, "requestedBy": w.me, "status": "running" }));
        let other_queued = w.put(Table::Runs, json!({ "workspaceId": w.ws, "requestedBy": other, "status": "queued" }));
        let other_ws = w.ok(&w.owner, "workspaces:create", json!({ "name": "Other" }));
        let other_key = w.put(Table::ApiKeys, json!({ "workspaceId": other_ws, "createdBy": w.me, "revoked": false }));
        let foreign_run =
            w.put(Table::Runs, json!({ "workspaceId": other_ws, "requestedBy": w.me, "status": "queued" }));
        let prior = w.put(Table::SiteConnections, json!({ "memberId": w.me, "revokedAt": null }));
        let ids = [
            (Table::Users, user.clone()),
            (Table::Workspaces, w.ws.clone()),
            (Table::Workspaces, other_ws.as_str().unwrap().to_owned()),
            (Table::Members, other.clone()),
            (Table::Messages, message.as_str().unwrap().to_owned()),
            (Table::Issues, issue["id"].as_str().unwrap().to_owned()),
            (Table::Docs, doc),
            (Table::Pairings, used_pairing),
            (Table::ApiKeys, foreign_key),
            (Table::ApiKeys, other_key),
            (Table::McpGrants, foreign_mcp),
            (Table::Runs, running),
            (Table::Runs, other_queued),
            (Table::Runs, foreign_run),
            (Table::SiteConnections, prior),
        ];
        let retained = ids
            .into_iter()
            .map(|(table, id)| {
                let before = row(&w, table, &id);
                (table, id, before)
            })
            .collect();
        Self { w, user, other, key, agent, pairing, code, mcp, site, asked, device_run, retained }
    }

    fn end(&self) {
        let ctx = Ctx::new(&self.w.app, &self.w.owner);
        self.w
            .app
            .store
            .write(|tx| {
                let m = tx.get(Table::Members, &self.w.me)?.unwrap();
                Ok(end_for_deleted_account(&ctx, tx, &m)?)
            })
            .unwrap();
    }

    fn assert_ended(&self) {
        let me = row(&self.w, Table::Members, &self.w.me);
        assert_eq!(me["_id"], self.w.me);
        assert_eq!(me["name"], "Deleted user");
        assert_eq!(me["removed"], true);
        assert!(!me.contains_key("userId"));
        assert_eq!(row(&self.w, Table::ApiKeys, &self.key)["revoked"], true);
        assert_eq!(row(&self.w, Table::Members, &self.agent)["removed"], true);
        self.w
            .app
            .store
            .read(|r| {
                for member in [&self.w.me, &self.agent] {
                    assert_eq!(r.count(Table::Grants, &[("memberId", json!(member))])?, 0);
                }
                assert!(r.get(Table::Pairings, &self.pairing)?.is_none());
                Ok(())
            })
            .unwrap();
        assert_eq!(row(&self.w, Table::RoomCodes, &self.code)["revoked"], true);
        let at = row(&self.w, Table::McpGrants, &self.mcp)["revokedAt"].clone();
        assert!(at.is_number());
        assert_eq!(row(&self.w, Table::SiteConnections, &self.site)["revokedAt"], at);
        let asked = row(&self.w, Table::Runs, &self.asked);
        assert_eq!(asked["status"], "failed");
        assert_eq!(asked["tail"], ASKER_LEFT);
        assert_eq!(asked["endedAt"], at);
        let device = row(&self.w, Table::Runs, &self.device_run);
        assert_eq!(device["status"], "failed");
        assert_eq!(device["tail"], super::super::runs::DISCONNECTED);
        assert!(device["endedAt"].is_number());
        assert_eq!(
            self.w
                .app
                .store
                .read(|r| r.count(
                    Table::Notifications,
                    &[("recipientId", json!(self.other)), ("runId", json!(self.device_run))]
                ))
                .unwrap(),
            1
        );
        for (table, id, expected) in &self.retained {
            assert_eq!(&row(&self.w, *table, id), expected, "{} {id}", table.name());
        }
    }
}

// TS: hub/convex/accountDeletion.test.ts:104-129,154-155, shared anonymisation subset only.
// TS: hub/convex/leave.test.ts:149-218, native persisted membership-ending effects.
// No schedule, due job, account/history/workspace purge, HTTP refresh or provider assertion.
#[test]
fn deleted_account_ends_membership_before_anonymising_and_keeps_authored_content() {
    let x = Ending::new("deleted-member-order");
    let w = &x.w;
    // Real SQL triggers check the phase boundaries before each later write is accepted.
    w.app
        .store
        .write(|tx| {
            tx.conn().execute_batch(&format!(
                "
            create trigger check_pairing_order before delete on pairings when old.id = '{pairing}' begin
              select case when (select doc ->> '$.revoked' from apiKeys where id = '{key}') != 1
                then raise(abort, 'pairing before key revocation') end;
            end;
            create trigger check_code_order before update on roomCodes when old.id = '{code}' begin
              select case when exists(select 1 from pairings where id = '{pairing}')
                then raise(abort, 'code before pairing removal') end;
            end;
            create trigger check_mcp_order before update on mcpGrants when old.id = '{mcp}' begin
              select case when (select doc ->> '$.removed' from members where id = '{me}') != 1
                or (select doc ->> '$.removed' from members where id = '{agent}') != 1
                or exists(select 1 from grants where doc ->> '$.memberId' in ('{me}', '{agent}'))
                or (select doc ->> '$.revoked' from roomCodes where id = '{code}') != 1
                or (select doc ->> '$.status' from runs where id = '{device_run}') != 'failed'
                or (select doc ->> '$.name' from members where id = '{me}') != 'Rohit'
                or (select doc ->> '$.userId' from members where id = '{me}') != '{user}'
                or (select doc ->> '$.revokedAt' from siteConnections where id = '{site}') is not null
                or (select doc ->> '$.status' from runs where id = '{asked}') != 'queued'
                then raise(abort, 'MCP phase out of order') end;
            end;
            create trigger check_site_order before update on siteConnections when old.id = '{site}' begin
              select case when (select doc ->> '$.revokedAt' from mcpGrants where id = '{mcp}')
                is not (new.doc ->> '$.revokedAt') then raise(abort, 'site before MCP') end;
            end;
            create trigger check_asked_order before update on runs when old.id = '{asked}' begin
              select case when (select doc ->> '$.revokedAt' from siteConnections where id = '{site}')
                is not (new.doc ->> '$.endedAt') then raise(abort, 'run before site') end;
            end;
            create trigger check_anonymisation_order before update on members
              when old.id = '{me}' and new.doc ->> '$.name' = 'Deleted user' begin
              select case when (select doc ->> '$.status' from runs where id = '{asked}') != 'failed'
                then raise(abort, 'anonymisation before ending membership') end;
            end;",
                pairing = x.pairing,
                key = x.key,
                code = x.code,
                mcp = x.mcp,
                me = w.me,
                agent = x.agent,
                device_run = x.device_run,
                user = x.user,
                site = x.site,
                asked = x.asked
            ))?;
            Ok(())
        })
        .unwrap();
    // The target is the sole owner with another human present. The private helper has no public
    // leave/remove owner check, as account settlement already made its own plan.
    x.end();
    x.assert_ended();
}

// TS: hub/convex/members.ts:367-450, transaction boundary (extra native failure evidence).
#[test]
fn deleted_account_sql_failure_exposes_staged_effects_then_rolls_back_and_retries() {
    let x = Ending::new("deleted-member-rollback");
    let w = &x.w;
    let second = grant(w, &x.user, &w.me, &w.ws, None);
    let tables = [
        Table::Members,
        Table::Grants,
        Table::ApiKeys,
        Table::Pairings,
        Table::RoomCodes,
        Table::McpGrants,
        Table::SiteConnections,
        Table::Runs,
        Table::Notifications,
    ];
    let snapshot = || {
        w.app
            .store
            .read(|r| {
                tables
                    .iter()
                    .map(|t| r.scan(*t, &[], Order::Asc, None).map(|rows| crate::access::take(rows, 1000, |_| true)))
                    .collect::<anyhow::Result<Vec<_>>>()
            })
            .unwrap()
    };
    let before = snapshot();
    w.app
        .store
        .write(|tx| {
            tx.conn().execute_batch(&format!(
                "create trigger refuse_second_mcp before update on mcpGrants
            when old.id = '{second}' begin select raise(abort, 'scoped MCP failure'); end;"
            ))?;
            Ok(())
        })
        .unwrap();
    let ctx = Ctx::new(&w.app, &w.owner);
    let mut observed = false;
    let failed = w.app.store.write(|tx| -> anyhow::Result<()> {
        let me = tx.get(Table::Members, &w.me)?.unwrap();
        let err = end_for_deleted_account(&ctx, tx, &me).unwrap_err();
        assert!(err.to_string().contains("scoped MCP failure"));
        let staged = tx.get(Table::Members, &w.me)?.unwrap();
        assert_eq!(staged["removed"], true);
        assert_eq!(staged["name"], "Rohit");
        assert_eq!(staged["userId"], x.user);
        assert!(tx.get(Table::McpGrants, &x.mcp)?.unwrap()["revokedAt"].is_number());
        assert!(!tx.get(Table::McpGrants, &second)?.unwrap().contains_key("revokedAt"));
        assert!(tx.get(Table::Pairings, &x.pairing)?.is_none());
        assert_eq!(tx.count(Table::Grants, &[("memberId", json!(w.me))])?, 0);
        assert_eq!(tx.get(Table::Runs, &x.asked)?.unwrap()["status"], "queued");
        assert!(!tx.get(Table::SiteConnections, &x.site)?.unwrap().contains_key("revokedAt"));
        observed = true;
        Err(err.into())
    });
    assert!(failed.is_err() && observed);
    assert_eq!(snapshot(), before, "all fixture domain rows rolled back");
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger refuse_second_mcp")?)).unwrap();
    x.end();
    x.assert_ended();
    assert_eq!(row(w, Table::McpGrants, &second)["revokedAt"], row(w, Table::McpGrants, &x.mcp)["revokedAt"]);
}

// TS: hub/convex/members.ts:370,411,447-450. A non-human returns after grants; no user skips MCP.
#[test]
fn deleted_account_agent_and_unbound_human_keep_unrelated_connections() {
    let w = World::new("deleted-member-kinds");
    let user = str_of(&row(&w, Table::Members, &w.me), "userId").to_owned();
    for kind in ["agent", "human"] {
        let member =
            w.put(Table::Members, json!({ "workspaceId": w.ws, "name": "Unbound", "kind": kind, "role": "member" }));
        if kind == "agent" {
            w.patch(Table::Members, &member, json!({ "userId": user }));
        }
        let g = grant(&w, &user, &member, &w.ws, None);
        let original = row(&w, Table::McpGrants, &g);
        let ctx = Ctx::new(&w.app, &w.owner);
        w.app
            .store
            .write(|tx| Ok(end_for_deleted_account(&ctx, tx, &tx.get(Table::Members, &member)?.unwrap())?))
            .unwrap();
        let m = row(&w, Table::Members, &member);
        assert_eq!(m["name"], "Deleted user");
        assert_eq!(m["removed"], true);
        assert!(!m.contains_key("userId"));
        assert_eq!(row(&w, Table::McpGrants, &g), original);
    }
}
