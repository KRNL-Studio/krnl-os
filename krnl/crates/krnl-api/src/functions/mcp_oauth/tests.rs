//! The connection checks from hub/convex/mcpOAuth.ts. Rows are put in the store as today's
//! consent and exchange functions write them (schema.ts:1132-1171).

use krnl_core::AppError;

use super::*;
use crate::functions::agent_api::tests::{sha256, Studio, World};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply};

// TS: mcpOAuth.test.ts:12
const RESOURCE: &str = "https://atlas.test/api/mcp";

struct Connection {
    w: World,
    s: Studio,
    user: String,
    grant: String,
    token: String,
    token_hash: String,
}

fn resource() -> AppResult<String> {
    Ok(RESOURCE.to_owned())
}

fn human_grant(name: &str) -> Connection {
    let w = World::new(name);
    let s = w.studio("KRNL");
    let owner = w.app.store.read(|r| r.get(Table::Members, &s.owner)).unwrap().unwrap();
    let user = str_of(&owner, "userId").to_owned();
    let grant = w.put(
        Table::McpGrants,
        json!({ "clientId": "test-client", "userId": user, "memberId": s.owner, "workspaceId": s.ws,
                "scope": "write", "resource": RESOURCE, "createdAt": now_ms() }),
    );
    let token_hash = sha256("atlas_oauth_access");
    let token = w.put(
        Table::McpTokens,
        json!({ "tokenHash": token_hash, "grantId": grant, "kind": "access", "expiresAt": now_ms() + 3_600_000.0,
                "family": sha256("atlas_oauth_family") }),
    );
    Connection { w, s, user, grant, token, token_hash }
}

fn agent_grant(name: &str) -> (Connection, String, String) {
    let c = human_grant(name);
    let (key_id, key_hash) = c.w.key(&c.s, "Scout");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "agentKeyId": key_id, "agentName": "Scout" }));
    (c, key_id, key_hash)
}

fn principal(w: &World, token_hash: &str) -> Option<Principal> {
    w.app.store.read(|r| Ok(principal_at(r, token_hash, &resource))).unwrap().unwrap()
}

fn agent_live(w: &World, token_hash: &str, key_hash: &str) -> bool {
    w.app.store.read(|r| Ok(agent_grant_live_at(r, token_hash, key_hash, &resource))).unwrap().unwrap()
}

fn assert_stops_before_resource(w: &World, token_hash: &str) {
    let key_hash = sha256("atlas_key");
    assert!(principal(w, token_hash).is_none());
    assert!(!agent_live(w, token_hash, &key_hash));
    w.app
        .store
        .read(|r| {
            assert!(matches!(principal_for(r, token_hash), Ok(None)));
            assert!(matches!(agent_grant_live(r, token_hash, &key_hash), Ok(false)));
            Ok(())
        })
        .unwrap();
}

// TS: mcpOAuth.ts:262 liveGrant stops when the token does not exist.
#[test]
fn no_token_row_stops_before_the_resource() {
    let w = World::new("oauth-no-token");
    assert_stops_before_resource(&w, &sha256("atlas_missing"));
}

// TS: mcpOAuth.ts:262 liveGrant only takes access tokens.
#[test]
fn a_refresh_token_stops_before_the_resource() {
    let c = human_grant("oauth-refresh");
    c.w.patch(Table::McpTokens, &c.token, json!({ "kind": "refresh" }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:262 revokedAt !== undefined: even a time of 0 revokes the token.
#[test]
fn a_token_with_revoked_at_stops_before_the_resource() {
    let c = human_grant("oauth-token-revoked");
    c.w.patch(Table::McpTokens, &c.token, json!({ "revokedAt": 0 }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:262 liveGrant stops when the access token has expired.
#[test]
fn an_expired_access_token_stops_before_the_resource() {
    let c = human_grant("oauth-expired");
    c.w.patch(Table::McpTokens, &c.token, json!({ "expiresAt": now_ms() - 1_000.0 }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// Rule: the store does not enforce the numeric expiresAt schema, so present values of other kinds expire.
#[test]
fn an_expiry_that_is_not_a_number_counts_as_expired() {
    let c = human_grant("oauth-invalid-expiry");
    // A null patch removes the field, so these values exercise present values that are not numbers.
    for expires_at in [json!("soon"), json!(true), json!({ "at": 1 })] {
        c.w.patch(Table::McpTokens, &c.token, json!({ "expiresAt": expires_at }));
        assert!(principal(&c.w, &c.token_hash).is_none());
    }
}

// TS: mcpOAuth.ts:264 liveGrant stops when the grant does not exist.
#[test]
fn a_missing_grant_stops_before_the_resource() {
    let c = human_grant("oauth-no-grant");
    c.w.app.store.write(|w| w.delete(Table::McpGrants, &c.grant).map(|_| ())).unwrap();
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:264 revokedAt !== undefined: even a time of 0 revokes the grant.
#[test]
fn a_grant_with_revoked_at_stops_before_the_resource() {
    let c = human_grant("oauth-grant-revoked");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": 0 }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:264 the resource is checked only after finding an unrevoked grant.
#[test]
fn another_resource_is_not_live_and_the_public_checks_reach_the_unported_resource() {
    let c = human_grant("oauth-resource");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "resource": "https://other.test/api/mcp" }));
    assert!(principal(&c.w, &c.token_hash).is_none());
    let key_hash = sha256("atlas_key");
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
    c.w.app
        .store
        .read(|r| {
            assert!(matches!(principal_for(r, &c.token_hash), Err(AppError::Unported(what))
                if what.starts_with("mcpConfig.ts mcpResource")));
            assert!(matches!(agent_grant_live(r, &c.token_hash, &key_hash), Err(AppError::Unported(what))
                if what.starts_with("mcpConfig.ts mcpResource")));
            Ok(())
        })
        .unwrap();
}

// TS: mcpOAuth.ts:271 principalFor is the consenting human, with the grant's scope and resource.
#[test]
fn a_live_human_grant_gives_its_consenting_principal() {
    let c = human_grant("oauth-human");
    let p = principal(&c.w, &c.token_hash).unwrap();
    assert_eq!(p.grant_id, c.grant);
    assert_eq!(p.scope, "write");
    assert_eq!(p.workspace_id, c.s.ws);
    assert_eq!(p.member_id, c.s.owner);
    let owner = c.w.app.store.read(|r| r.get(Table::Members, &c.s.owner)).unwrap().unwrap();
    assert_eq!(p.member, owner);
    assert_eq!(p.resource, RESOURCE);
    assert!(!agent_live(&c.w, &c.token_hash, &sha256("atlas_key")));
}

// Rule: a missing expiresAt is not expired, as JavaScript's undefined <= Date.now() is false.
#[test]
fn an_access_token_without_expires_at_is_not_expired() {
    let c = human_grant("oauth-no-expiry");
    let hash = sha256("atlas_oauth_no_expiry");
    c.w.put(
        Table::McpTokens,
        json!({ "tokenHash": hash, "grantId": c.grant, "kind": "access", "family": sha256("atlas_oauth_family") }),
    );
    assert_eq!(principal(&c.w, &hash).unwrap().grant_id, c.grant);
}

// TS: mcpOAuth.ts:311 currentGrantMember refuses a removed consenting member.
#[test]
fn a_removed_member_ends_the_connection() {
    let c = human_grant("oauth-member-removed");
    c.w.patch(Table::Members, &c.s.owner, json!({ "removed": true }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:312 currentGrantMember requires a human consenting member.
#[test]
fn a_member_who_is_not_human_ends_the_connection() {
    let c = human_grant("oauth-member-kind");
    c.w.patch(Table::Members, &c.s.owner, json!({ "kind": "agent" }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:313 the grant's user must be the consenting member's user.
#[test]
fn another_users_grant_ends_the_connection() {
    let c = human_grant("oauth-user-mismatch");
    let other = c.w.put(Table::Users, json!({ "tokenIdentifier": "test|priya", "name": "Priya" }));
    c.w.patch(Table::McpGrants, &c.grant, json!({ "userId": other }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:314 the grant must still name the consenting member's workspace.
#[test]
fn a_grant_for_another_workspace_ends_the_connection() {
    let c = human_grant("oauth-grant-workspace");
    let other = c.w.studio("Other");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "workspaceId": other.ws }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:314 and :291. The key moves with the grant, so only the consenting member's
// workspace can refuse the agent's connection.
#[test]
fn an_agent_grant_for_another_workspace_ends_the_connection() {
    let (c, key_id, key_hash) = agent_grant("oauth-agent-grant-workspace");
    let other = c.w.studio("Other");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "workspaceId": other.ws }));
    c.w.patch(Table::ApiKeys, &key_id, json!({ "workspaceId": other.ws }));
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
}

// TS: mcpOAuth.ts:314 the consenting member must still belong to the grant's workspace.
#[test]
fn a_member_in_another_workspace_ends_the_connection() {
    let c = human_grant("oauth-member-workspace");
    let other = c.w.studio("Other");
    c.w.patch(Table::Members, &c.s.owner, json!({ "workspaceId": other.ws }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:316 an account waiting to be deleted connects nothing (KOB-17).
#[test]
fn a_users_deletion_ends_the_connection() {
    let c = human_grant("oauth-user-deletion");
    c.w.patch(Table::Users, &c.user, json!({ "deletion": { "at": now_ms() + 60_000.0 } }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:319 connections stop as soon as the workspace's deletion is asked for (KOB-17).
#[test]
fn a_workspaces_deletion_ends_the_connection() {
    let c = human_grant("oauth-workspace-deletion");
    c.w.patch(Table::Workspaces, &c.s.ws, json!({ "deletion": { "at": now_ms() + 60_000.0 } }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:317 currentGrantMember requires the workspace to still exist.
#[test]
fn a_missing_workspace_ends_the_connection() {
    let c = human_grant("oauth-no-workspace");
    c.w.app.store.write(|w| w.delete(Table::Workspaces, &c.s.ws).map(|_| ())).unwrap();
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: lib/access.ts:300 closingAt leaves the stored deletion time's JavaScript truthiness intact.
#[test]
fn a_workspace_closing_time_that_is_truthy_but_not_a_number_ends_the_connection() {
    let c = human_grant("oauth-workspace-truthy");
    c.w.patch(Table::Workspaces, &c.s.ws, json!({ "deletion": { "at": "1" } }));
    assert!(principal(&c.w, &c.token_hash).is_none());
}

// TS: mcpOAuth.ts:319 a closing time of 0 is not truthy.
#[test]
fn a_workspaces_deletion_time_of_zero_keeps_the_connection_live() {
    let c = human_grant("oauth-workspace-zero");
    c.w.patch(Table::Workspaces, &c.s.ws, json!({ "deletion": { "at": 0 } }));
    assert!(principal(&c.w, &c.token_hash).is_some());
}

// TS: mcpOAuth.test.ts:288 (AG-5), agentGrantLive: an agent connection never acts as its human.
#[test]
fn an_agent_grant_is_live_for_its_key_and_has_no_human_principal() {
    let (c, _, key_hash) = agent_grant("oauth-agent");
    assert!(principal(&c.w, &c.token_hash).is_none());
    assert!(agent_live(&c.w, &c.token_hash, &key_hash));
}

// TS: mcpOAuth.ts:291 the key's token hash must be the one the caller speaks with.
#[test]
fn an_agent_grant_is_not_live_for_another_key_hash() {
    let (c, _, _) = agent_grant("oauth-agent-wrong-hash");
    assert!(!agent_live(&c.w, &c.token_hash, &sha256("atlas_wrong")));
}

// TS: mcpOAuth.ts:291 a revoked key cannot speak for the connection.
#[test]
fn a_revoked_key_ends_the_agent_connection() {
    let (c, key_id, key_hash) = agent_grant("oauth-agent-revoked-key");
    c.w.patch(Table::ApiKeys, &key_id, json!({ "revoked": true }));
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
}

// TS: mcpOAuth.ts:291 the approved key must still belong to the grant's workspace.
#[test]
fn a_key_in_another_workspace_is_not_live_for_the_agent_connection() {
    let (c, key_id, key_hash) = agent_grant("oauth-agent-wrong-workspace");
    let other = c.w.studio("Other");
    c.w.patch(Table::ApiKeys, &key_id, json!({ "workspaceId": other.ws }));
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
}

// TS: mcpOAuth.ts:291 an agent connection requires its approved key to still exist.
#[test]
fn a_missing_key_ends_the_agent_connection() {
    let (c, _, key_hash) = agent_grant("oauth-agent-no-key");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "agentKeyId": krnl_core::new_id(Table::ApiKeys) }));
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
}

// TS: mcpOAuth.test.ts:288 (AG-5), agentGrantLive: revoking the grant stops a still-valid key.
#[test]
fn a_revoked_grant_ends_the_agent_connection_even_when_its_key_is_live() {
    let (c, _, key_hash) = agent_grant("oauth-agent-revoked-grant");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": now_ms() }));
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
}

// TS: mcpOAuth.test.ts:288 (AG-5), dispatch: check the connection before making the agent a member.
#[test]
fn dispatch_refuses_a_missing_token_and_stops_a_live_grant_at_the_unported_resource_before_checkin() {
    let (c, _, key_hash) = agent_grant("oauth-dispatch");
    let dispatch_with = |hash: &str| {
        dispatch(
            &c.w.app,
            &Dispatch {
                token_hash: &key_hash,
                agent: "Scout",
                action: "checkin",
                args: &json!({}),
                arg_keys: vec![],
                grant_token_hash: Some(hash),
                session: None,
            },
        )
    };
    assert_eq!(
        dispatch_with(&sha256("atlas_missing")),
        Reply::Refused {
            code: "forbidden".into(),
            message: "This connection was revoked or changed; reconnect the agent".into(),
            status: 403,
            retry_after: None,
        }
    );
    assert!(matches!(dispatch_with(&c.token_hash), Reply::Refused { code, status: 501, .. } if code == "unported"));
    assert!(c.w.first(Table::Members, &[("workspaceId", json!(c.s.ws)), ("name", json!("Scout"))]).is_none());

    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": now_ms() }));
    assert_eq!(
        dispatch_with(&c.token_hash),
        Reply::Refused {
            code: "forbidden".into(),
            message: "This connection was revoked or changed; reconnect the agent".into(),
            status: 403,
            retry_after: None,
        }
    );
    assert!(c.w.first(Table::Members, &[("workspaceId", json!(c.s.ws)), ("name", json!("Scout"))]).is_none());
}
