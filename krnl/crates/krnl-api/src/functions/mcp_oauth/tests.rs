//! The connection checks from hub/convex/mcpOAuth.ts. The checks on one stored row put the rows in
//! the store as consent and exchange write them (schema.ts:1132-1173); the flows from
//! mcpOAuth.test.ts register, consent and exchange for real.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_core::AppError;
use sha2::{Digest, Sha256};

use super::*;
use crate::functions::agent_api::tests::{sha256, Studio, World};
use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply};
use crate::rpc::Identity;

// TS: mcpOAuth.test.ts:12
const RESOURCE: &str = "https://atlas.test/api/mcp";

mod shared_memory;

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
    w.app.store.read(|r| Ok(agent_grant_at(r, token_hash, key_hash, &resource))).unwrap().unwrap().is_some()
}

fn assert_stops_before_resource(w: &World, token_hash: &str) {
    let key_hash = sha256("atlas_key");
    assert!(principal(w, token_hash).is_none());
    assert!(!agent_live(w, token_hash, &key_hash));
    w.app
        .store
        .read(|r| {
            assert!(matches!(principal_for(&w.app, r, token_hash), Ok(None)));
            assert!(matches!(agent_grant_live(&w.app, r, token_hash, &key_hash), Ok(false)));
            Ok(())
        })
        .unwrap();
}

// TS: mcpOAuth.ts:263 liveGrant stops when the token does not exist.
#[test]
fn no_token_row_stops_before_the_resource() {
    let w = World::new("oauth-no-token");
    assert_stops_before_resource(&w, &sha256("atlas_missing"));
}

// TS: mcpOAuth.ts:263 liveGrant only takes access tokens.
#[test]
fn a_refresh_token_stops_before_the_resource() {
    let c = human_grant("oauth-refresh");
    c.w.patch(Table::McpTokens, &c.token, json!({ "kind": "refresh" }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:263 revokedAt !== undefined: even a time of 0 revokes the token.
#[test]
fn a_token_with_revoked_at_stops_before_the_resource() {
    let c = human_grant("oauth-token-revoked");
    c.w.patch(Table::McpTokens, &c.token, json!({ "revokedAt": 0 }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:263 liveGrant stops when the access token has expired.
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

// TS: mcpOAuth.ts:265 liveGrant stops when the grant does not exist.
#[test]
fn a_missing_grant_stops_before_the_resource() {
    let c = human_grant("oauth-no-grant");
    c.w.app.store.write(|w| w.delete(Table::McpGrants, &c.grant).map(|_| ())).unwrap();
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:265 revokedAt !== undefined: even a time of 0 revokes the grant.
#[test]
fn a_grant_with_revoked_at_stops_before_the_resource() {
    let c = human_grant("oauth-grant-revoked");
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": 0 }));
    assert_stops_before_resource(&c.w, &c.token_hash);
}

// TS: mcpOAuth.ts:265 the resource is checked only after finding an unrevoked grant.
#[test]
fn another_resource_is_not_live_and_the_public_checks_read_the_configured_one() {
    let c = human_grant("oauth-resource");
    let key_hash = sha256("atlas_key");
    // The tests' configuration is mcpOAuth.test.ts's: ATLAS_PUBLIC_URL=https://atlas.test.
    assert!(c.w.app.store.read(|r| Ok(principal_for(&c.w.app, r, &c.token_hash)?)).unwrap().is_some());
    c.w.patch(Table::McpGrants, &c.grant, json!({ "resource": "https://other.test/api/mcp" }));
    assert!(principal(&c.w, &c.token_hash).is_none());
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
    c.w.app
        .store
        .read(|r| {
            assert!(matches!(principal_for(&c.w.app, r, &c.token_hash), Ok(None)));
            assert!(matches!(agent_grant_live(&c.w.app, r, &c.token_hash, &key_hash), Ok(false)));
            Ok(())
        })
        .unwrap();
}

// TS: mcpConfig.ts:5 configuredMcpOrigin throws when nothing is configured, so every check that
// reaches the resource fails rather than answering for another address.
#[test]
fn with_no_configured_origin_the_resource_check_fails() {
    let c = human_grant("oauth-unconfigured");
    let unconfigured = || mcp_config::mcp_resource(&|_: &str| None).map_err(|e| AppError::Internal(anyhow::anyhow!(e)));
    let key_hash = sha256("atlas_key");
    c.w.app
        .store
        .read(|r| {
            assert!(matches!(principal_at(r, &c.token_hash, &unconfigured), Err(AppError::Internal(e))
                if e.to_string() == "Configure ATLAS_PUBLIC_URL for remote MCP"));
            assert!(matches!(agent_grant_at(r, &c.token_hash, &key_hash, &unconfigured), Err(AppError::Internal(_))));
            // A token that is not live stops before the resource is read.
            assert!(matches!(principal_at(r, &sha256("atlas_missing"), &unconfigured), Ok(None)));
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

#[test]
fn a_cloud_guests_own_connections_work_until_their_membership_ends() {
    let human = human_grant("cloud-guest-human");
    let (agent, _, key) = agent_grant("cloud-guest-agent");
    assert!(principal(&human.w, &human.token_hash).is_some());
    assert!(agent_live(&agent.w, &agent.token_hash, &key));
    for c in [&human, &agent] {
        c.w.app
            .store
            .write(|tx| {
                tx.conn().execute(
                    "INSERT INTO meta VALUES ('cloud_workspace_id', ?1)",
                    [uuid::Uuid::from_u128(42).to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        c.w.patch(Table::Members, &c.s.owner, json!({"role":"guest"}));
    }
    assert!(principal(&human.w, &human.token_hash).is_some());
    assert!(agent_live(&agent.w, &agent.token_hash, &key));
    for c in [&human, &agent] {
        c.w.patch(Table::Members, &c.s.owner, json!({"removed":true}));
    }
    assert!(principal(&human.w, &human.token_hash).is_none());
    assert!(!agent_live(&agent.w, &agent.token_hash, &key));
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

// TS: mcpOAuth.test.ts:288 (AG-5), dispatch: the connection is checked before the agent becomes a member,
// and a revoked one stops the calls of a key that is still live.
#[test]
fn dispatch_refuses_a_missing_or_revoked_connection_and_lets_a_live_one_check_in() {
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
    assert!(c.w.first(Table::Members, &[("workspaceId", json!(c.s.ws)), ("name", json!("Scout"))]).is_none());
    assert!(matches!(dispatch_with(&c.token_hash), Reply::Result(_)));
    assert!(c.w.first(Table::Members, &[("workspaceId", json!(c.s.ws)), ("name", json!("Scout"))]).is_some());
    assert!(agent_live(&c.w, &c.token_hash, &key_hash));
    assert!(c.w.app.store.read(|r| Ok(agent_grant_live(&c.w.app, r, &c.token_hash, &key_hash)?)).unwrap());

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
    // The key is still live; only the connection that approved it is gone.
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
}

// Source dispatcher regression: both ConnectMcp.tsx:392 (AgentsPage:283 and /connections) and
// its management mutations must resolve without requiring any OAuth or runner endpoint.
#[test]
fn management_and_initial_agents_queries_are_registered() {
    use crate::functions::find;
    for path in [
        "mcpOAuth:list",
        "mcpOAuth:inspect",
        "members:list",
        "runs:list",
        "runLimits:devices",
        "runLimits:availability",
        "agents:archived",
        "liveSessions:mine",
    ] {
        assert!(matches!(find(path, "query"), Some(Run::Query(_))), "{path}");
    }
    for path in ["mcpOAuth:consent", "mcpOAuth:revoke", "mcpOAuth:revokeMany"] {
        assert!(matches!(find(path, "mutation"), Some(Run::Mutation(_))), "{path}");
    }
}

fn connections(c: &Connection, opts: Value) -> AppResult<Value> {
    c.w.ui_as(&c.w.app.identity, "mcpOAuth:list", json!({ "paginationOpts": opts }))
}

fn grant_row(c: &Connection, id: &str) -> Doc {
    c.w.app.store.read(|r| Ok(r.get(Table::McpGrants, id)?.unwrap())).unwrap()
}

// Ported management assertions from mcpOAuth.test.ts:166-187; projection details from
// mcpOAuth.ts:557-567. Grant ownership, rather than current workspace membership, grants access.
#[test]
fn list_projects_stored_names_agent_revocation_and_removed_defaults_without_secrets() {
    let (c, _, _) = agent_grant("oauth-list-names");
    c.w.put(
        Table::McpClients,
        json!({
            "clientId": "test-client", "name": "Rohan's client", "redirectUris": ["https://client.test/cb"],
            "createdAt": 12,
        }),
    );
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": 0, "createdAt": 123 }));
    let opts = json!({ "numItems": 20, "cursor": null });
    let out = connections(&c, opts.clone()).unwrap();
    assert_eq!(
        out,
        json!({ "page": [{
        "id": c.grant, "name": "Rohan's client", "workspaceId": c.s.ws, "workspaceName": "KRNL",
        "scope": "write", "agent": "Scout", "revoked": true, "createdAt": 123, "connected": false,
    }], "isDone": true, "continueCursor": "_end_cursor" })
    );
    c.w.patch(Table::Members, &c.s.owner, json!({ "removed": true }));
    assert_eq!(connections(&c, opts.clone()).unwrap(), out);
    c.w.app
        .store
        .write(|w| {
            let client = client_for(w, "test-client").unwrap().unwrap();
            w.delete(Table::McpClients, str_of(&client, "_id"))?;
            w.delete(Table::Workspaces, &c.s.ws)?;
            Ok(())
        })
        .unwrap();
    c.w.patch(Table::McpGrants, &c.grant, json!({ "agentName": "" }));
    let mut removed = out;
    removed["page"][0]["name"] = json!("MCP client");
    removed["page"][0]["workspaceName"] = json!("Removed workspace");
    removed["page"][0].as_object_mut().unwrap().remove("agent");
    assert_eq!(connections(&c, opts).unwrap(), removed);
}

// Ported mcpOAuth.test.ts:212-251, with narrower controls for descending creation order,
// a pinned inclusive end cursor, a foreign user's newer rows and continued pages after revocation.
#[test]
fn list_pages_all_own_grants_in_creation_order_and_honours_pinned_boundaries() {
    let c = human_grant("oauth-pages");
    c.w.put(
        Table::McpClients,
        json!({ "clientId": "test-client", "name": "Pages", "redirectUris": [], "createdAt": 1 }),
    );
    let other = c.w.put(Table::Users, json!({ "tokenIdentifier": "test|other", "name": "Other" }));
    let mut expected = vec![c.grant.clone()];
    c.w.app
        .store
        .write(|w| {
            for i in 0..105 {
                let doc = fields(json!({ "clientId": "test-client", "userId": c.user, "memberId": c.s.owner,
                "workspaceId": c.s.ws, "scope": "read", "resource": RESOURCE, "createdAt": 105-i }));
                expected.push(w.insert(Table::McpGrants, doc.clone())?);
                let mut foreign = doc;
                foreign.insert("userId".into(), json!(other));
                w.insert(Table::McpGrants, foreign)?;
            }
            Ok(())
        })
        .unwrap();
    expected.reverse();
    let mut cursor = Value::Null;
    let mut seen = Vec::new();
    let mut boundary = Value::Null;
    for page_number in 0..6 {
        let result = connections(&c, json!({ "numItems": 20, "cursor": cursor })).unwrap();
        if page_number == 0 {
            boundary = result["continueCursor"].clone();
        }
        for grant in result["page"].as_array().unwrap() {
            assert_eq!(grant["name"], "Pages");
            assert_eq!(grant["workspaceName"], "KRNL");
            seen.push(grant["id"].as_str().unwrap().to_owned());
        }
        cursor = result["continueCursor"].clone();
        assert_eq!(result["isDone"], page_number == 5);
    }
    assert_eq!(seen, expected);
    assert_eq!(cursor, "_end_cursor");
    assert!(connections(&c, json!({ "numItems": 20, "cursor": cursor })).unwrap()["page"]
        .as_array()
        .unwrap()
        .is_empty());
    // An end cursor pins the entire original page, even if the requested size changes.
    let pinned = connections(&c, json!({ "numItems": 1, "cursor": null, "endCursor": boundary })).unwrap();
    assert_eq!(pinned["page"].as_array().unwrap().len(), 20);
    assert_eq!(pinned["continueCursor"], boundary);
    assert_eq!(pinned["isDone"], false);
    c.w.ui("mcpOAuth:revoke", json!({ "grantId": expected[0] }));
    let again = connections(&c, json!({ "numItems": 20, "cursor": null, "endCursor": boundary })).unwrap();
    assert_eq!(again["page"][0]["revoked"], true);
    assert_eq!(again["page"].as_array().unwrap().len(), 20);
    let stranger =
        crate::Identity { token_identifier: "test|other".into(), name: "Other".into(), email: String::new() };
    let other_page =
        c.w.ui_as(&stranger, "mcpOAuth:list", json!({ "paginationOpts": { "numItems": 50, "cursor": null } })).unwrap();
    assert_eq!(other_page["page"].as_array().unwrap().len(), 50);
    assert!(other_page["page"].as_array().unwrap().iter().all(|g| !expected.iter().any(|id| g["id"] == *id)));
}

// TS: mcpOAuth.ts:521-527, :545, :547-548, :553: argument validation precedes requireUser; requireUser precedes
// integer/size checks, which precede decoding either cursor. The custom opts accepts no extra fields.
#[test]
fn management_validation_and_authentication_keep_the_source_order() {
    let c = human_grant("oauth-validation");
    for size in [json!(0), json!(-1), json!(1.5), json!(51)] {
        let err = connections(&c, json!({ "numItems": size, "cursor": "bad" })).unwrap_err();
        assert!(
            matches!(err, AppError::App { code: "bad_request", ref message } if message == "Invalid connection page size")
        );
    }
    for opts in [
        json!({ "numItems": 1 }),
        json!({ "numItems": "1", "cursor": null }),
        json!({ "numItems": 1, "cursor": null, "endCursor": null }),
        json!({ "numItems": 1, "cursor": null, "maximumRowsRead": 1 }),
        json!([1, null]),
    ] {
        assert!(matches!(connections(&c, opts), Err(AppError::BadArgs(_))));
    }
    for opts in
        [json!({ "numItems": 1, "cursor": "bad" }), json!({ "numItems": 1, "cursor": null, "endCursor": "bad" })]
    {
        assert!(matches!(connections(&c, opts), Err(AppError::BadArgs(ref e)) if e.contains("cannot read the cursor")));
    }
    let anonymous =
        crate::Identity { token_identifier: "test|absent".into(), name: String::new(), email: String::new() };
    let err =
        c.w.ui_as(&anonymous, "mcpOAuth:list", json!({ "paginationOpts": { "numItems": 0, "cursor": "bad" } }))
            .unwrap_err();
    assert!(matches!(err, AppError::App { code: "unauthenticated", .. }));
    let err = c.w.ui_as(&anonymous, "mcpOAuth:revoke", json!({ "grantId": c.s.ws })).unwrap_err();
    assert!(matches!(err, AppError::BadArgs(_)));
    let err =
        c.w.ui_as(&anonymous, "mcpOAuth:revokeMany", json!({ "grantIds": vec![c.grant.clone(); 101] })).unwrap_err();
    assert!(matches!(err, AppError::App { code: "unauthenticated", .. }));
    assert!(connections(&c, json!({ "numItems": 50, "cursor": "" })).is_ok());
    assert!(connections(&c, json!({ "numItems": 1.0, "cursor": null })).is_ok());
}

// TS: mcpOAuth.ts:56-61 clientFor's .unique(). A failed lookup must not become a fallback or empty list.
#[test]
fn duplicate_client_registrations_fail_the_query_instead_of_hiding_it() {
    let c = human_grant("oauth-duplicate-client");
    for name in ["First", "Second"] {
        c.w.put(
            Table::McpClients,
            json!({ "clientId": "test-client", "name": name, "redirectUris": [], "createdAt": 1 }),
        );
    }
    assert!(
        matches!(connections(&c, json!({ "numItems": 20, "cursor": null })), Err(AppError::Internal(ref e)) if e.to_string().contains("unique() query returned more than one result"))
    );
}

// Ported mcpOAuth.test.ts:166-187 and :288-320 (management/revocation portion only).
#[test]
fn revoke_is_owned_idempotent_and_stops_principals_without_changing_tokens_or_keys() {
    let (c, key_id, key_hash) = agent_grant("oauth-revoke-owned");
    let other =
        crate::Identity { token_identifier: "test|stranger".into(), name: "Other".into(), email: String::new() };
    c.w.ui_as(&other, "users:ensure", json!({})).unwrap();
    for id in [&c.grant, &krnl_core::new_id(Table::McpGrants)] {
        let err = c.w.ui_as(&other, "mcpOAuth:revoke", json!({ "grantId": id })).unwrap_err();
        assert!(matches!(err, AppError::App { code: "forbidden", ref message } if message == "Not your connection"));
    }
    assert!(agent_live(&c.w, &c.token_hash, &key_hash));
    let token = c.w.app.store.read(|r| r.get(Table::McpTokens, &c.token)).unwrap();
    let key = c.w.app.store.read(|r| r.get(Table::ApiKeys, &key_id)).unwrap();
    assert_eq!(c.w.ui("mcpOAuth:revoke", json!({ "grantId": c.grant })), Value::Null);
    let revoked = grant_row(&c, &c.grant);
    assert!(revoked.contains_key("revokedAt"));
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
    c.w.ui("mcpOAuth:revoke", json!({ "grantId": c.grant }));
    assert_eq!(grant_row(&c, &c.grant), revoked);
    assert_eq!(c.w.app.store.read(|r| r.get(Table::McpTokens, &c.token)).unwrap(), token);
    assert_eq!(c.w.app.store.read(|r| r.get(Table::ApiKeys, &key_id)).unwrap(), key);
    let human = human_grant("oauth-revoke-human");
    assert!(principal(&human.w, &human.token_hash).is_some());
    human.w.ui("mcpOAuth:revoke", json!({ "grantId": human.grant }));
    assert!(principal(&human.w, &human.token_hash).is_none());
}

// TS: mcpOAuth.ts:574-586 and lib/many.ts:4-32: duplicate input, ownership hiding,
// already-revoked time 0, stable retries, empty input and cap before any write.
#[test]
fn revoke_many_changes_each_owned_grant_once_and_preserves_skips_on_retry() {
    let c = human_grant("oauth-revoke-many");
    let foreign = c.w.put(Table::McpGrants, json!({ "userId": krnl_core::new_id(Table::Users) }));
    let prior = c.w.put(Table::McpGrants, json!({ "userId": c.user, "revokedAt": 0 }));
    let missing = krnl_core::new_id(Table::McpGrants);
    let request = json!({ "grantIds": [c.grant, foreign, prior, missing, c.grant] });
    assert_eq!(
        c.w.ui("mcpOAuth:revokeMany", request.clone()),
        json!({ "done": 1, "skipped": [
        { "id": foreign, "reason": "gone" }, { "id": prior, "reason": "already revoked" }, { "id": missing, "reason": "gone" },
    ] })
    );
    let first = grant_row(&c, &c.grant);
    assert_eq!(
        c.w.ui("mcpOAuth:revokeMany", request),
        json!({ "done": 0, "skipped": [
        { "id": c.grant, "reason": "already revoked" }, { "id": foreign, "reason": "gone" },
        { "id": prior, "reason": "already revoked" }, { "id": missing, "reason": "gone" },
    ] })
    );
    assert_eq!(grant_row(&c, &c.grant), first);
    assert_eq!(grant_row(&c, &prior)["revokedAt"], 0);
    assert!(!grant_row(&c, &foreign).contains_key("revokedAt"));
    assert_eq!(c.w.ui("mcpOAuth:revokeMany", json!({ "grantIds": [] })), json!({ "done": 0, "skipped": [] }));
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": null }));
    let err =
        c.w.ui_as(&c.w.app.identity, "mcpOAuth:revokeMany", json!({ "grantIds": vec![c.grant.clone(); 101] }))
            .unwrap_err();
    assert!(
        matches!(err, AppError::App { code: "bad_request", ref message } if message == "ids: change at most 100 connections at once, not 101")
    );
    assert!(!grant_row(&c, &c.grant).contains_key("revokedAt"));
    let err =
        c.w.ui_as(&c.w.app.identity, "mcpOAuth:revokeMany", json!({ "grantIds": [c.grant, c.s.ws] })).unwrap_err();
    assert!(matches!(err, AppError::BadArgs(_)));
    assert!(!grant_row(&c, &c.grant).contains_key("revokedAt"));
}

// TS: mcpOAuth.ts:574 mutation transaction: a storage failure is not a per-id refusal.
// Fail the second patch after the first succeeds, proving rollback of the entire batch and retry.
#[test]
fn revoke_many_rolls_back_a_storage_failure_and_can_retry_atomically() {
    let c = human_grant("oauth-revoke-atomic");
    let second = c.w.put(Table::McpGrants, json!({ "userId": c.user }));
    c.w.app.store.write(|w| {
        w.conn().execute_batch(&format!("create trigger refuse_second before update on mcpGrants when old.id = '{second}' begin select raise(abort, 'test storage failure'); end;"))?;
        Ok(())
    }).unwrap();
    let args = json!({ "grantIds": [c.grant, second] });
    let err = c.w.ui_as(&c.w.app.identity, "mcpOAuth:revokeMany", args.clone()).unwrap_err();
    assert!(matches!(err, AppError::Internal(_)));
    for id in [&c.grant, &second] {
        assert!(!grant_row(&c, id).contains_key("revokedAt"));
    }
    c.w.app
        .store
        .write(|w| {
            w.conn().execute_batch("drop trigger refuse_second")?;
            Ok(())
        })
        .unwrap();
    assert_eq!(c.w.ui("mcpOAuth:revokeMany", args.clone()), json!({ "done": 2, "skipped": [] }));
    assert_eq!(c.w.ui("mcpOAuth:revokeMany", args)["done"], 0);
}

fn existing(w: &World, workspace: &str, name: &str) -> Value {
    w.ui("mcpOAuth:existingAgent", json!({ "workspaceId": workspace, "name": name }))
}

// The invited key and member consent and checkin leave, seeded, for the lookup's own cases. The
// reconnection writes are connecting_an_agent_again_keeps_the_access_it_had_unless_a_new_choice_is_sent.
fn invited_lookup(label: &str) -> (World, Studio, String, String) {
    let w = World::new(label);
    let s = w.studio("KRNL");
    let (key, _) = w.key(&s, "Scout");
    w.patch(Table::ApiKeys, &key, json!({ "invited": true, "perms": crate::access::Perms::VIEW }));
    let member = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "agent", "name": "Scout", "role": "member",
            "agent": { "keyId": key, "runtime": "local", "createdBy": s.owner } }),
    );
    (w, s, member, key)
}

// TS: hub/convex/mcpOAuth.test.ts:502-553, existingAgent assertions at :522 and :532, on a seeded
// fixture (the whole test is connecting_an_agent_again_keeps_the_access_it_had_unless_a_new_choice_is_sent).
// TS: hub/convex/mcpOAuth.ts:142 additionally requires a revoked key to be absent from this lookup.
#[test]
fn existing_agent_reconnect_lookup_projects_the_current_invited_keys_permissions_only() {
    let w = World::new("oauth-existing-empty");
    let s = w.studio("Empty");
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    let (w, s, member, key) = invited_lookup("oauth-existing-view");
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
    w.patch(Table::ApiKeys, &key, json!({ "perms": crate::access::Perms::ALL_EDIT }));
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::ALL_EDIT }));
    w.patch(Table::ApiKeys, &key, json!({ "revoked": true }));
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    let (replacement, _) = w.key(&s, "Replacement");
    w.patch(Table::ApiKeys, &replacement, json!({ "invited": true, "perms": crate::access::Perms::VIEW }));
    w.patch(Table::Members, &member, json!({ "agent": { "keyId": replacement } }));
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
}

// TS: hub/convex/mcpOAuth.test.ts:550-552, the nonmember existingAgent refusal.
// TS: hub/convex/lib/access.ts:80-94 also refuses missing/removed memberships and deleting accounts.
#[test]
fn existing_agent_requires_current_membership_before_any_name_lookup() {
    let (w, s, _, _) = invited_lookup("oauth-existing-membership");
    let stranger =
        crate::Identity { token_identifier: "local|mallory".into(), name: "Mallory".into(), email: String::new() };
    for provisioned in [false, true] {
        if provisioned {
            w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
        }
        for name in ["Scout", "Missing", " \n "] {
            let err =
                w.ui_as(&stranger, "mcpOAuth:existingAgent", json!({ "workspaceId": s.ws, "name": name })).unwrap_err();
            assert!(
                matches!(err, AppError::App { code: "forbidden", ref message } if message == "You are not in this workspace")
            );
        }
    }
    w.patch(Table::Members, &s.owner, json!({ "removed": true }));
    let ask = || w.ui_as(&w.app.identity, "mcpOAuth:existingAgent", json!({ "workspaceId": s.ws, "name": "Scout" }));
    assert!(matches!(ask(), Err(AppError::App { code: "forbidden", .. })));
    w.patch(Table::Members, &s.owner, json!({ "removed": null }));
    let owner = w.app.store.read(|r| r.get(Table::Members, &s.owner)).unwrap().unwrap();
    w.patch(Table::Users, str_of(&owner, "userId"), json!({ "deletion": { "at": now_ms() + 1_000.0 } }));
    assert!(matches!(ask(), Err(AppError::App { code: "forbidden", .. })));
    w.app.store.write(|tx| tx.delete(Table::Members, &s.owner).map(|_| ())).unwrap();
    w.patch(Table::Users, str_of(&owner, "userId"), json!({ "deletion": null }));
    assert!(matches!(ask(), Err(AppError::App { code: "forbidden", .. })));
}

// TS: hub/convex/mcpOAuth.ts:133-134 and lib/access.ts:114. Use the caller's current role;
// neither workspace grants nor an agent's device owner replaces that role.
#[test]
fn existing_agent_uses_the_members_current_owner_or_admin_role() {
    let (w, s, _, key) = invited_lookup("oauth-existing-role");
    w.set_access(&s.owner, None, json!(crate::access::Perms::NONE));
    for role in ["owner", "admin", "member", "guest"] {
        w.patch(Table::Members, &s.owner, json!({ "role": role }));
        let expected = if matches!(role, "owner" | "admin") {
            json!({ "perms": crate::access::Perms::VIEW })
        } else {
            Value::Null
        };
        assert_eq!(existing(&w, &s.ws, "Scout"), expected);
    }
    // Even an agent membership whose device key belongs to an owner still has its own role here.
    let other_owner =
        w.put(Table::Members, json!({ "workspaceId": s.ws, "name": "Other owner", "kind": "human", "role": "owner" }));
    w.patch(Table::ApiKeys, &key, json!({ "createdBy": other_owner }));
    w.patch(Table::Members, &s.owner, json!({ "role": "member", "kind": "agent", "agent": { "keyId": key } }));
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    w.patch(Table::Members, &s.owner, json!({ "role": "admin" }));
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
}

// TS: hub/convex/mcpOAuth.ts:141-142. Optional stored fields are absent in old/imported rows.
#[test]
fn existing_agent_handles_removed_members_missing_keys_and_optional_key_flags() {
    let (w, s, member, key) = invited_lookup("oauth-existing-optional");
    w.patch(Table::Members, &member, json!({ "removed": true }));
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    w.patch(Table::Members, &member, json!({ "removed": null }));
    for agent in [json!(null), json!({}), json!({ "keyId": "" }), json!({ "keyId": krnl_core::new_id(Table::ApiKeys) })]
    {
        w.patch(Table::Members, &member, json!({ "agent": agent }));
        assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    }
    w.patch(Table::Members, &member, json!({ "agent": { "keyId": key } }));
    for invited in [json!(false), Value::Null] {
        w.patch(Table::ApiKeys, &key, json!({ "invited": invited }));
        assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    }
    w.patch(Table::ApiKeys, &key, json!({ "invited": true, "revoked": null }));
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
    w.app.store.write(|tx| tx.delete(Table::ApiKeys, &key).map(|_| ())).unwrap();
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    w.app.store.write(|tx| tx.delete(Table::Members, &member).map(|_| ())).unwrap();
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
}

// TS: hub/convex/mcpOAuth.ts:135-142. `.first()` does not skip a removed/unkeyed first match.
// It does not add kind, archive, key workspace or key-owner checks that the source never makes.
#[test]
fn existing_agent_uses_the_first_member_and_its_exact_key_reference() {
    let (w, s, member, key) = invited_lookup("oauth-existing-first");
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "name": "Scout", "kind": "agent", "role": "member", "agent": { "keyId": key } }),
    );
    w.patch(Table::Members, &member, json!({ "removed": true }));
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    w.patch(Table::Members, &member, json!({ "removed": null, "agent": null }));
    assert_eq!(existing(&w, &s.ws, "Scout"), Value::Null);
    w.patch(Table::Members, &member, json!({ "kind": "human", "archivedAt": 123, "agent": { "keyId": key } }));
    let other = w.studio("Elsewhere");
    w.patch(Table::ApiKeys, &key, json!({ "workspaceId": other.ws, "createdBy": other.owner, "label": "Different" }));
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
    assert_eq!(existing(&w, &other.ws, "Scout"), Value::Null);
}

// TS: hub/convex/mcpOAuth.ts:138: JS trim, then slice at 60 UTF-16 units, with no name validator.
#[test]
fn existing_agent_trims_javascript_whitespace_and_bounds_utf16_before_the_lookup() {
    let (w, s, member, _) = invited_lookup("oauth-existing-name");
    assert_eq!(existing(&w, &s.ws, "\u{feff}\u{a0} Scout\r\n"), json!({ "perms": crate::access::Perms::VIEW }));
    assert_eq!(existing(&w, &s.ws, "\u{85}Scout"), Value::Null);
    let name = format!("{}😀", "a".repeat(58));
    w.patch(Table::Members, &member, json!({ "name": name }));
    assert_eq!(existing(&w, &s.ws, &format!("  {name}suffix  ")), json!({ "perms": crate::access::Perms::VIEW }));
    for raw in ["", " \n ", "<missing>\n"] {
        assert_eq!(existing(&w, &s.ws, raw), Value::Null);
    }
}

// TS: hub/convex/mcpOAuth.ts:133 uses membership alone, without assertOpen or workspace lookup.
#[test]
fn existing_agent_scopes_the_member_lookup_without_adding_workspace_liveness_rules() {
    let (w, s, _, _) = invited_lookup("oauth-existing-workspace");
    let err = w
        .ui_as(
            &w.app.identity,
            "mcpOAuth:existingAgent",
            json!({ "workspaceId": krnl_core::new_id(Table::Workspaces), "name": "Scout" }),
        )
        .unwrap_err();
    assert!(
        matches!(err, AppError::App { code: "forbidden", ref message } if message == "You are not in this workspace")
    );
    w.patch(Table::Workspaces, &s.ws, json!({ "deletion": { "at": now_ms() + 1_000.0 } }));
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
    w.app.store.write(|tx| tx.delete(Table::Workspaces, &s.ws).map(|_| ())).unwrap();
    assert_eq!(existing(&w, &s.ws, "Scout"), json!({ "perms": crate::access::Perms::VIEW }));
}

// TS: hub/convex/mcpOAuth.ts:130. The exact argument validator runs before requireMember.
#[test]
fn existing_agent_validates_before_membership_and_is_only_a_public_query() {
    let w = World::new("oauth-existing-validator");
    let workspace = krnl_core::new_id(Table::Workspaces);
    for a in [
        json!({ "workspaceId": workspace }),
        json!({ "name": "Scout" }),
        json!({ "workspaceId": workspace, "name": null }),
        json!({ "workspaceId": workspace, "name": 1 }),
        json!({ "workspaceId": workspace, "name": "Scout", "extra": true }),
        json!({ "workspaceId": "bad", "name": "Scout" }),
        json!({ "workspaceId": krnl_core::new_id(Table::Members), "name": "Scout" }),
    ] {
        assert!(matches!(w.ui_as(&w.app.identity, "mcpOAuth:existingAgent", a), Err(AppError::BadArgs(_))));
    }
    assert!(matches!(crate::functions::find("mcpOAuth:existingAgent", "query"), Some(Run::Query(_))));
    for kind in ["mutation", "action"] {
        assert!(crate::functions::find("mcpOAuth:existingAgent", kind).is_none());
    }
}

/* ------------------------------------------------- registration and exchange (mcpOAuth.test.ts) */

// TS: mcpOAuth.test.ts:14-15
const REDIRECT: &str = "http://127.0.0.1:45678/callback";
const VERIFIER: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The S256 challenge for a verifier, as mcpOAuth.test.ts:27-31 computes it.
fn challenge_of(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// `{ ...base, ...overrides }`
fn with(base: Value, overrides: Value) -> Value {
    let mut out = base;
    for (k, v) in overrides.as_object().unwrap() {
        out[k] = v.clone();
    }
    out
}

/// mcpOAuth.test.ts:22 fixture: an owner's workspace, a registered client, the authorization request
/// and the code the owner's consent gave for it.
struct Flow {
    w: World,
    s: Studio,
    client_id: String,
    request: Value,
    code: String,
}

impl Flow {
    fn register(&self, ip: Option<&str>, args: Value, now: f64) -> Value {
        register_in(&self.w, ip, args, now)
    }

    fn exchange_from(&self, ip: Option<&str>, args: Value, now: f64) -> Value {
        self.w.app.store.write(|w| exchange_at(w, ip, &args, &|| now, &resource).map_err(anyhow::Error::from)).unwrap()
    }

    /// The code exchange with mcpOAuth.test.ts:47's arguments, `overrides` merged in.
    fn exchange(&self, overrides: Value) -> Value {
        let args = json!({ "grant_type": "authorization_code", "client_id": self.client_id, "code": self.code,
            "redirect_uri": REDIRECT, "resource": RESOURCE, "code_verifier": VERIFIER });
        self.exchange_from(None, with(args, overrides), now_ms())
    }

    /// mcpOAuth.test.ts:141 refresh
    fn refresh(&self, token: &Value, overrides: Value) -> Value {
        let args = json!({ "grant_type": "refresh_token", "client_id": self.client_id, "refresh_token": token,
            "resource": RESOURCE });
        self.exchange_from(None, with(args, overrides), now_ms())
    }

    /// mcpOAuth.test.ts:61 auth
    fn auth(&self, token: &Value) -> Option<Authenticated> {
        self.auth_for(token, RESOURCE)
    }

    fn auth_for(&self, token: &Value, resource_arg: &str) -> Option<Authenticated> {
        let hash = sha256(token.as_str().unwrap());
        self.w.app.store.read(|r| Ok(authenticate_at(r, &hash, resource_arg, &resource)?)).unwrap()
    }
}

fn register_in(w: &World, ip: Option<&str>, args: Value, now: f64) -> Value {
    w.app.store.write(|wr| register_at(wr, ip, &args, now).map_err(anyhow::Error::from)).unwrap()
}

fn flow(name: &str, scope: &str) -> Flow {
    flow_at(name, scope, now_ms())
}

fn flow_at(name: &str, scope: &str, now: f64) -> Flow {
    let w = World::new(name);
    let s = w.studio("Private knowledge");
    let registered =
        register_in(&w, None, json!({ "client_name": "Local test client", "redirect_uris": [REDIRECT] }), now);
    let client_id = registered["client_id"].as_str().unwrap().to_owned();
    let request = json!({ "clientId": client_id, "redirectUri": REDIRECT, "resource": RESOURCE,
        "challenge": challenge_of(VERIFIER), "responseType": "code", "challengeMethod": "S256", "requestedScope": scope });
    let authorized =
        consent_in(&w, &w.app.identity, with(request.clone(), json!({ "workspaceId": s.ws, "scope": scope })), now)
            .unwrap();
    let code = authorized["code"].as_str().unwrap().to_owned();
    Flow { w, s, client_id, request, code }
}

#[test]
fn connecting_the_same_app_again_keeps_what_its_person_let_it_do() {
    let f = flow("reconnect-settings", "write");
    let connect = |client: &str, change: Value| {
        let base = with(f.request.clone(), json!({ "workspaceId": f.s.ws, "scope": "write", "clientId": client }));
        let authorized = consent_in(&f.w, &f.w.app.identity, with(base, change), now_ms()).unwrap();
        let read = |r: &Read| {
            let code = code_for(r, authorized["code"].as_str().unwrap())?.unwrap();
            Ok(r.get(Table::McpGrants, str_of(&code, "grantId"))?.unwrap())
        };
        f.w.app.store.read(read).unwrap()
    };
    let first = f.w.first(Table::McpGrants, &[]).unwrap();
    assert!(!first.contains_key("permissions"), "a new connection has the default, and stores nothing");
    let set = json!({ "issues": "ask", "delete": "off" });
    f.w.patch(Table::McpGrants, str_of(&first, "_id"), json!({ "permissions": set, "revokedAt": now_ms() }));
    let kept = connect(&f.client_id, json!({}));
    assert_ne!(kept["_id"], first["_id"]);
    assert_eq!(kept["permissions"], set);

    // Another app, or the same app speaking as an agent, is another connection.
    let other = json!({ "client_name": "Local test client", "redirect_uris": [REDIRECT] });
    let other = register_in(&f.w, None, other, now_ms())["client_id"].as_str().unwrap().to_owned();
    assert!(!connect(&other, json!({})).contains_key("permissions"));
    let agent = json!({ "as": "agent", "agentName": "Scout" });
    assert!(!connect(&f.client_id, agent).contains_key("permissions"));
}

fn invalid(error: &str) -> Value {
    json!({ "error": error })
}

/// Every row of a table, as text.
fn rows_text(w: &World, table: Table) -> String {
    w.app
        .store
        .read(|r| Ok(crate::access::take(r.scan(table, &[], Order::Asc, None)?, 100, |_| true)))
        .map(|rows| serde_json::to_string(&rows).unwrap())
        .unwrap()
}

// TS: mcpOAuth.test.ts:101-123
#[test]
fn wrong_verifier_client_callback_or_audience_cannot_consume_an_authorization_code() {
    let f = flow("oauth-code-bound", "read");
    for change in [
        json!({ "code_verifier": "b".repeat(43) }),
        json!({ "client_id": "other-client" }),
        json!({ "redirect_uri": format!("{REDIRECT}?other=1") }),
        json!({ "resource": "https://other.test/api/mcp" }),
    ] {
        assert_eq!(f.exchange(change.clone()), invalid("invalid_grant"), "{change}");
    }
    let tokens = f.exchange(json!({}));
    assert_eq!(
        (&tokens["expires_in"], &tokens["scope"], &tokens["token_type"]),
        (&json!(900), &json!("read"), &json!("Bearer"))
    );
    let p = f.auth(&tokens["access_token"]).unwrap();
    assert_eq!(
        (p.scope.as_str(), p.workspace_id.as_str(), p.member_id.as_str()),
        ("read", f.s.ws.as_str(), f.s.owner.as_str())
    );
    assert!(p.agent.is_none());
    assert!(f.auth_for(&tokens["access_token"], "https://other.test/api/mcp").is_none());
    assert!(f.auth(&tokens["refresh_token"]).is_none());
    let rows = format!("{}{}", rows_text(&f.w, Table::McpCodes), rows_text(&f.w, Table::McpTokens));
    for secret in [f.code.as_str(), tokens["access_token"].as_str().unwrap(), tokens["refresh_token"].as_str().unwrap()]
    {
        assert!(!rows.contains(secret));
    }
}

// TS: mcpOAuth.test.ts:125-137
#[test]
fn an_authorization_code_expires_and_a_reused_code_revokes_its_authorization() {
    let f = flow("oauth-code-reuse", "read");
    let tokens = f.exchange(json!({}));
    assert!(f.auth(&tokens["access_token"]).is_some());
    assert_eq!(f.exchange(json!({ "scope": "write" })), invalid("invalid_grant"));
    assert!(f.auth(&tokens["access_token"]).is_none());
    let expired = flow("oauth-code-expired", "read");
    let code = expired.w.id_of(Table::McpCodes, &[("codeHash", json!(sha256(&expired.code)))]);
    expired.w.patch(Table::McpCodes, &code, json!({ "expiresAt": now_ms() - 1.0 }));
    assert_eq!(expired.exchange(json!({})), invalid("invalid_grant"));
}

// TS: hub/convex/mcpOAuth.ts:442,469,500,507 samples the clock at validation and at each insert.
#[test]
fn exchange_checks_expiry_during_validation_and_times_each_token_at_issuance() {
    let f = flow_at("oauth-exchange-clock", "read", FROZEN);
    let exchange = |args: &Value, start: f64| {
        let clock = std::cell::Cell::new(start);
        let now = || clock.replace(clock.get() + 1.0);
        f.w.app.store.write(|w| exchange_at(w, None, args, &now, &resource).map_err(anyhow::Error::from)).unwrap()
    };
    let code_key = [("codeHash", json!(sha256(&f.code)))];
    let code_id = f.w.id_of(Table::McpCodes, &code_key);
    let args = json!({ "grant_type": "authorization_code", "client_id": f.client_id, "code": f.code,
        "redirect_uri": REDIRECT, "resource": RESOURCE, "code_verifier": VERIFIER });

    // The two exchange limiters run before the expiry check, which lands exactly at the deadline.
    f.w.patch(Table::McpCodes, &code_id, json!({ "expiresAt": FROZEN + 2.0 }));
    assert_eq!(exchange(&args, FROZEN)["error"], "invalid_grant");

    f.w.patch(Table::McpCodes, &code_id, json!({ "expiresAt": FROZEN + MINUTE }));
    let issued = exchange(&args, FROZEN + 3.0);
    let used_at = f.w.first(Table::McpCodes, &code_key).unwrap()["usedAt"].as_f64().unwrap();
    let token = |t: &Value| f.w.first(Table::McpTokens, &[("tokenHash", json!(sha256(t.as_str().unwrap())))]).unwrap();
    let access = token(&issued["access_token"]);
    let refresh = token(&issued["refresh_token"]);
    assert_eq!(access["expiresAt"].as_f64(), Some(used_at + 1.0 + 15.0 * MINUTE));
    assert_eq!(refresh["expiresAt"].as_f64(), Some(used_at + 2.0 + 30.0 * 86_400_000.0));

    let start = FROZEN + MINUTE;
    f.w.patch(Table::McpTokens, str_of(&refresh, "_id"), json!({ "expiresAt": start + 2.0 }));
    let args = json!({ "grant_type": "refresh_token", "client_id": f.client_id, "resource": RESOURCE,
        "refresh_token": issued["refresh_token"] });
    assert_eq!(exchange(&args, start)["error"], "invalid_grant");
}

// TS: mcpOAuth.test.ts:139-164
#[test]
fn refresh_rotation_binds_client_and_audience_refuses_more_scope_and_a_replay_revokes_newer_tokens() {
    let f = flow("oauth-refresh", "read");
    let first = f.exchange(json!({}));
    let refresh = &first["refresh_token"];
    assert_eq!(f.refresh(refresh, json!({ "client_id": "other-client" })), invalid("invalid_grant"));
    assert_eq!(f.refresh(refresh, json!({ "resource": "https://other.test/api/mcp" })), invalid("invalid_grant"));
    assert_eq!(f.refresh(refresh, json!({ "scope": "write" })), invalid("invalid_scope"));
    let second = f.refresh(refresh, json!({}));
    assert_ne!(second["access_token"], first["access_token"]);
    assert_ne!(second["refresh_token"], first["refresh_token"]);
    assert!(f.auth(&second["access_token"]).is_some());
    assert_eq!(f.refresh(refresh, json!({ "scope": "write" })), invalid("invalid_grant"));
    assert!(f.auth(&second["access_token"]).is_none());
    assert_eq!(f.refresh(&second["refresh_token"], json!({})), invalid("invalid_grant"));
}

// TS: mcpOAuth.ts:470-474: a refresh keeps the family the code began.
#[test]
fn a_refresh_keeps_its_family_and_the_tokens_last_as_long_as_today() {
    let now = now_ms();
    let f = flow_at("oauth-family", "read", now);
    let first = f.exchange_from(
        None,
        json!({ "grant_type": "authorization_code", "client_id": f.client_id, "code": f.code,
        "redirect_uri": REDIRECT, "resource": RESOURCE, "code_verifier": VERIFIER }),
        now,
    );
    let second = f.exchange_from(
        None,
        json!({ "grant_type": "refresh_token", "client_id": f.client_id,
        "refresh_token": first["refresh_token"], "resource": RESOURCE }),
        now,
    );
    let token = |t: &Value| f.w.first(Table::McpTokens, &[("tokenHash", json!(sha256(t.as_str().unwrap())))]).unwrap();
    let family = token(&first["access_token"])["family"].clone();
    assert!(family.as_str().is_some_and(|f| f.starts_with("family_")));
    for t in [&first["refresh_token"], &second["access_token"], &second["refresh_token"]] {
        assert_eq!(token(t)["family"], family);
    }
    assert_eq!(token(&second["access_token"])["expiresAt"].as_f64(), Some(now + 15.0 * MINUTE));
    assert_eq!(token(&second["refresh_token"])["expiresAt"].as_f64(), Some(now + 30.0 * 86_400_000.0));
    assert_eq!(token(&first["refresh_token"])["usedAt"].as_f64(), Some(now));
}

// TS: mcpOAuth.ts:411-436, the refusals before a grant is found.
#[test]
fn an_exchange_names_what_it_refuses() {
    let f = flow("oauth-exchange-refusals", "read");
    let now = now_ms();
    assert_eq!(f.exchange_from(None, json!([]), now), invalid("invalid_request"));
    assert_eq!(f.exchange_from(None, json!({ "client_id": f.client_id }), now), invalid("unsupported_grant_type"));
    assert_eq!(
        f.exchange_from(None, json!({ "client_id": f.client_id, "grant_type": "password", "resource": RESOURCE }), now),
        invalid("unsupported_grant_type")
    );
    // An omitted resource or a trailing slash is this server's (RFC 8707).
    assert_eq!(
        f.exchange(json!({ "resource": format!("{RESOURCE}/"), "code": "atlas_code_short" })),
        invalid("invalid_grant")
    );
    assert_eq!(f.exchange(json!({ "code_verifier": "a".repeat(42) })), invalid("invalid_grant"));
    assert_eq!(f.exchange(json!({ "code_verifier": "a".repeat(129) })), invalid("invalid_grant"));
    assert_eq!(f.exchange(json!({ "client_id": 7 })), invalid("invalid_grant"));
    let tokens = f.exchange(json!({ "resource": null, "code_verifier": VERIFIER }));
    assert_eq!(tokens["scope"], "read", "{tokens}");
}

// TS: mcpOAuth.test.ts:189-210
#[test]
fn client_registration_refuses_insecure_redirects_and_unsupported_public_client_settings() {
    let w = World::new("oauth-register");
    let now = now_ms();
    for redirect in [
        "javascript:alert(1)",
        "http://remote.test/callback",
        "http://localhost.remote.test/cb",
        "https://client.test/cb#fragment",
    ] {
        assert_eq!(
            register_in(&w, None, json!({ "redirect_uris": [redirect] }), now),
            invalid("invalid_client_metadata"),
            "{redirect}"
        );
    }
    // A client that asks for a secret is registered as the public PKCE client Atlas issues.
    let secret = register_in(
        &w,
        None,
        json!({ "redirect_uris": [REDIRECT], "token_endpoint_auth_method": "client_secret_post" }),
        now,
    );
    assert!(secret["client_id"].as_str().unwrap().starts_with("atlas_client_"));
    assert_eq!(secret["token_endpoint_auth_method"], "none");
    assert_eq!(
        register_in(&w, None, json!({ "redirect_uris": [REDIRECT], "grant_types": ["implicit"] }), now),
        invalid("invalid_client_metadata")
    );
}

// TS: mcpOAuth.ts:367-409, each registration check and the reply.
#[test]
fn a_registration_is_checked_field_by_field_and_answers_what_was_kept() {
    let w = World::new("oauth-register-fields");
    let now = 1_900_000_000_123.0;
    let refused = |args: Value| register_in(&w, None, args, now) == invalid("invalid_client_metadata");
    assert!(refused(json!("not an object")));
    assert!(refused(json!({})));
    assert!(refused(json!({ "redirect_uris": [] })));
    assert!(refused(json!({ "redirect_uris": vec![REDIRECT; 11] })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT, REDIRECT] })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT, 7] })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT], "token_endpoint_auth_method": null })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT], "response_types": ["token"] })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT], "grant_types": "authorization_code" })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT], "client_name": "a\u{7}b" })));
    assert!(refused(json!({ "redirect_uris": [REDIRECT], "client_name": "é".repeat(201) })));
    let ok = register_in(
        &w,
        None,
        json!({ "redirect_uris": [REDIRECT, "https://client.test/cb"], "client_name": format!(" {} ", "n".repeat(150)),
                "grant_types": ["refresh_token", "authorization_code"], "response_types": ["code"] }),
        now,
    );
    let client_id = ok["client_id"].as_str().unwrap();
    assert!(is_secret(client_id, "atlas_client_"), "{client_id}");
    assert_eq!(
        ok,
        json!({ "client_id": client_id, "client_id_issued_at": 1_900_000_000, "client_name": "n".repeat(120),
                "redirect_uris": [REDIRECT, "https://client.test/cb"], "token_endpoint_auth_method": "none",
                "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"] })
    );
    let row = w.first(Table::McpClients, &[("clientId", json!(client_id))]).unwrap();
    assert_eq!((&row["name"], row["createdAt"].as_f64()), (&json!("n".repeat(120)), Some(now)));
    let unnamed = register_in(&w, None, json!({ "redirect_uris": [REDIRECT], "client_name": 5 }), now);
    assert_eq!(unnamed["client_name"], "MCP client");
}

/// mcpOAuth.test.ts:346 stray: a refresh for a client that does not exist.
fn stray() -> Value {
    json!({ "grant_type": "refresh_token", "client_id": "not-a-client",
            "refresh_token": format!("atlas_refresh_{}", "a".repeat(43)), "resource": RESOURCE })
}

// TS: mcpOAuth.test.ts:353-371
#[test]
fn a_flood_of_bad_exchanges_from_one_address_does_not_block_another_address() {
    let now = now_ms();
    let f = flow_at("oauth-exchange-flood", "read", now);
    let (attacker, honest) = (Some("198.51.100.9"), Some("203.0.113.20"));
    for _ in 0..120 {
        assert_eq!(f.exchange_from(attacker, stray(), now), invalid("invalid_grant"));
    }
    assert_eq!(f.exchange_from(attacker, stray(), now), invalid("temporarily_unavailable"));
    // The same bad request from another address is still judged on its merits, and the real code works.
    assert_eq!(f.exchange_from(honest, stray(), now), invalid("invalid_grant"));
    let tokens = f.exchange_from(
        honest,
        json!({ "grant_type": "authorization_code", "client_id": f.client_id, "code": f.code, "redirect_uri": REDIRECT,
                "resource": RESOURCE, "code_verifier": VERIFIER }),
        now,
    );
    assert_eq!(tokens["scope"], "read");
}

// TS: mcpOAuth.test.ts:373-389
#[test]
fn a_flood_of_registrations_from_one_address_does_not_block_another_address() {
    let now = now_ms();
    let f = flow_at("oauth-register-flood", "read", now);
    let body = json!({ "client_name": "Flood", "redirect_uris": [REDIRECT] });
    for _ in 0..20 {
        assert!(f.register(Some("198.51.100.9"), body.clone(), now).get("client_id").is_some());
    }
    assert_eq!(f.register(Some("198.51.100.9"), body.clone(), now), invalid("temporarily_unavailable"));
    assert!(f.register(Some("203.0.113.20"), body.clone(), now).get("client_id").is_some());
    // The allowance comes back slowly: sixty an hour, so one a minute.
    let later = now + 61_000.0;
    assert!(f.register(Some("198.51.100.9"), body.clone(), later).get("client_id").is_some());
    assert_eq!(f.register(Some("198.51.100.9"), body, later), invalid("temporarily_unavailable"));
}

// TS: mcpOAuth.test.ts:391-403
#[test]
fn the_global_ceiling_applies_across_addresses_and_counts_every_caller() {
    let now = now_ms();
    // The fixture's registration (no address) is one of the 300 in the global bucket.
    let f = flow_at("oauth-register-ceiling", "read", now);
    let body = json!({ "client_name": "Spread", "redirect_uris": [REDIRECT] });
    for i in 0..299 {
        let ip = format!("10.0.{}.{}", i / 250, i % 250);
        assert!(f.register(Some(&ip), body.clone(), now).get("client_id").is_some(), "{ip}");
    }
    assert_eq!(f.register(Some("10.9.9.9"), body, now), invalid("temporarily_unavailable"));
}

// TS: mcpOAuth.test.ts:405-423
#[test]
fn a_validated_exchange_is_also_limited_per_grant_so_changing_address_does_not_dodge_it() {
    let now = now_ms();
    let f = flow_at("oauth-grant-limit", "read", now);
    // The code exchange is charged to the grant too.
    let mut refresh = f.exchange_from(
        None,
        json!({ "grant_type": "authorization_code", "client_id": f.client_id, "code": f.code, "redirect_uri": REDIRECT,
                "resource": RESOURCE, "code_verifier": VERIFIER }),
        now,
    )["refresh_token"]
        .clone();
    let next = |ip: String, refresh: &Value| {
        f.exchange_from(
            Some(&ip),
            json!({ "grant_type": "refresh_token", "client_id": f.client_id, "refresh_token": refresh, "resource": RESOURCE }),
            now,
        )
    };
    for used in 2..=120 {
        let tokens = next(format!("192.0.2.{}", used % 250), &refresh);
        assert!(tokens.get("refresh_token").is_some(), "{used}: {tokens}");
        refresh = tokens["refresh_token"].clone();
    }
    assert_eq!(next("192.0.2.200".into(), &refresh), invalid("temporarily_unavailable"));
}

// TS: mcpOAuth.ts:325-347, an agent connection: its key's hash and its name.
#[test]
fn a_connection_approved_as_an_agent_authenticates_as_its_key() {
    let (c, key_id, key_hash) = agent_grant("oauth-auth-agent");
    let auth = |w: &World| w.app.store.read(|r| Ok(authenticate_at(r, &c.token_hash, RESOURCE, &resource)?)).unwrap();
    let a = auth(&c.w).unwrap();
    let agent = a.agent.unwrap();
    assert_eq!((agent.name.as_str(), agent.token_hash.as_str()), ("Scout", key_hash.as_str()));
    assert_eq!(
        (a.grant_id.as_str(), a.member_id.as_str(), a.token_hash.as_str()),
        (c.grant.as_str(), c.s.owner.as_str(), c.token_hash.as_str())
    );
    // `agentName ?? key.label`
    // A null patch removes the field.
    c.w.patch(Table::McpGrants, &c.grant, json!({ "agentName": null }));
    assert_eq!(auth(&c.w).unwrap().agent.unwrap().name, "Scout");
    c.w.patch(Table::ApiKeys, &key_id, json!({ "label": "Renamed" }));
    assert_eq!(auth(&c.w).unwrap().agent.unwrap().name, "Renamed");
    // The key must be live and in the grant's workspace; a person's principal is never the fallback.
    let other = c.w.studio("Other");
    c.w.patch(Table::ApiKeys, &key_id, json!({ "workspaceId": other.ws }));
    assert!(auth(&c.w).is_none());
    c.w.patch(Table::ApiKeys, &key_id, json!({ "workspaceId": c.s.ws, "revoked": true }));
    assert!(auth(&c.w).is_none());
    // Another resource than the configured one names nothing.
    c.w.patch(Table::ApiKeys, &key_id, json!({ "revoked": false }));
    assert!(c
        .w
        .app
        .store
        .read(|r| Ok(authenticate_at(r, &c.token_hash, "https://other.test/api/mcp", &resource)?))
        .unwrap()
        .is_none());
    assert!(c.w.app.store.read(|r| Ok(authenticate(r, &c.token_hash, RESOURCE)?)).unwrap().is_some());
}

/// A request to the MCP paths, as a client on another address sends it.
fn mcp_get(path: &str) -> axum::extract::Request {
    axum::http::Request::builder().uri(path).header("host", "evil.example").body(axum::body::Body::empty()).unwrap()
}

async fn body_of(res: axum::response::Response) -> Value {
    serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap()).unwrap()
}

// TS: handler.ts:307-309, and D7: the MCP origin comes from configuration, never from the Host header.
#[tokio::test]
async fn the_mcp_paths_answer_at_the_configured_origin_and_refuse_without_one() {
    use crate::functions::agent_dispatch::serve_mcp;
    let w = World::new("oauth-origin");
    w.app.mcp.set(|_| None);
    let res = serve_mcp(w.app.clone(), mcp_get("/.well-known/oauth-protected-resource/api/mcp")).await;
    assert_eq!(res.status(), 503);
    assert_eq!(res.headers()["cache-control"], "no-store");
    assert_eq!(body_of(res).await, json!({ "error": "Remote MCP is not configured" }));
    // A refused configuration is not configured either.
    w.app.mcp.set(|n| (n == "ATLAS_PUBLIC_URL").then(|| "http://remote.test".to_owned()));
    assert_eq!(serve_mcp(w.app.clone(), mcp_get("/api/mcp")).await.status(), 503);

    w.app.mcp.set(|n| (n == "ATLAS_MCP_DEV_ORIGIN").then(|| "http://127.0.0.1:5173".to_owned()));
    let res = serve_mcp(w.app.clone(), mcp_get("/.well-known/oauth-protected-resource/api/mcp")).await;
    assert_eq!(res.status(), 200);
    let metadata = body_of(res).await;
    assert_eq!(metadata["resource"], "http://127.0.0.1:5173/api/mcp");
    assert_eq!(metadata["authorization_servers"], json!(["http://127.0.0.1:5173"]));
    let res = serve_mcp(w.app.clone(), mcp_get("/.well-known/oauth-authorization-server")).await;
    assert_eq!(body_of(res).await["issuer"], "http://127.0.0.1:5173");
}

fn mcp_post(path: &str, content_type: &str, body: String, headers: &[(&str, &str)]) -> axum::extract::Request {
    let mut req = axum::http::Request::builder()
        .method("POST")
        .uri(path)
        .header("host", "evil.example")
        .header("content-type", content_type);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    req.body(axum::body::Body::from(body)).unwrap()
}

/// A JSON-RPC call to /api/mcp with a bearer token, as mcpIntegration.test.ts:27 `mcp` sends it.
fn mcp_rpc(bearer: &str, method: &str, params: Value) -> axum::extract::Request {
    let mut params = params;
    params["_meta"] = json!({ "io.modelcontextprotocol/protocolVersion": krnl_mcp::MCP_VERSION,
                              "io.modelcontextprotocol/clientCapabilities": {} });
    let name = params.get("name").and_then(Value::as_str).map(str::to_owned);
    let bearer = format!("Bearer {bearer}");
    let mut headers = vec![
        ("authorization", bearer.as_str()),
        ("accept", "application/json, text/event-stream"),
        ("mcp-protocol-version", krnl_mcp::MCP_VERSION),
        ("mcp-method", method),
    ];
    if let Some(name) = &name {
        headers.push(("mcp-name", name.as_str()));
    }
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }).to_string();
    mcp_post("/api/mcp", "application/json", body, &headers)
}

// TS: mcp.ts:209-243 through handler.ts:310-329, with consent as the app calls it (mcpIntegration.test.ts:125-175):
// a registration answers 201 and an exchange 200, a refused
// one 400, and the access token then speaks for the person until the grant is revoked.
#[tokio::test]
async fn a_client_registers_and_exchanges_over_http_and_its_token_speaks_for_the_person() {
    use crate::functions::agent_dispatch::serve_mcp;
    let w = World::new("oauth-http");
    let s = w.studio("KRNL");
    let register = json!({ "client_name": "HTTP client", "redirect_uris": [REDIRECT] }).to_string();
    let res = serve_mcp(w.app.clone(), mcp_post("/api/mcp/register", "application/json", register, &[])).await;
    assert_eq!(res.status(), 201);
    let client = body_of(res).await;
    let client_id = client["client_id"].as_str().unwrap().to_owned();
    assert_eq!(client["client_name"], "HTTP client");
    // The connect screen's consent, as the app calls it.
    let consent = || {
        let request = json!({ "clientId": client_id, "redirectUri": REDIRECT, "resource": RESOURCE,
            "challenge": challenge_of(VERIFIER), "responseType": "code", "challengeMethod": "S256",
            "requestedScope": "read", "workspaceId": s.ws, "scope": "read" });
        w.ui("mcpOAuth:consent", request)["code"].as_str().unwrap().to_owned()
    };
    let code = consent();
    let form = format!(
        "grant_type=authorization_code&client_id={client_id}&code={code}&redirect_uri={REDIRECT}&resource={RESOURCE}&code_verifier={VERIFIER}"
    );
    let token = |form: String| {
        serve_mcp(w.app.clone(), mcp_post("/api/mcp/token", "application/x-www-form-urlencoded", form, &[]))
    };
    let res = token(form.clone()).await;
    assert_eq!(res.status(), 200);
    let tokens = body_of(res).await;
    assert_eq!((&tokens["scope"], &tokens["expires_in"]), (&json!("read"), &json!(900)));
    let res = token(form).await;
    assert_eq!(res.status(), 400);
    assert_eq!(body_of(res).await, invalid("invalid_grant"));
    // The reused code revoked its grant: a new one is needed.
    let code = consent();
    let form = format!(
        "grant_type=authorization_code&client_id={client_id}&code={code}&redirect_uri={REDIRECT}&code_verifier={VERIFIER}"
    );
    let tokens = body_of(token(form).await).await;
    let refresh = format!(
        "grant_type=refresh_token&client_id={client_id}&refresh_token={}&resource={RESOURCE}/",
        tokens["refresh_token"].as_str().unwrap()
    );
    let res = token(refresh).await;
    assert_eq!(res.status(), 200);
    let tokens = body_of(res).await;
    let access = tokens["access_token"].as_str().unwrap().to_owned();

    let res = serve_mcp(w.app.clone(), mcp_rpc(&access, "tools/list", json!({}))).await;
    assert_eq!(res.status(), 200);
    let listed = body_of(res).await;
    let names: Vec<&str> =
        listed["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    for name in ["search", "fetch", "knowledge_search", "doc_read"] {
        assert!(names.contains(&name), "{name}: {names:?}");
    }
    for name in ["doc_write", "post", "checkin", "db_import_sheet"] {
        assert!(!names.contains(&name), "{name}");
    }
    let grant = w.first(Table::McpTokens, &[("tokenHash", json!(sha256(&access)))]).unwrap()["grantId"].clone();
    w.patch(Table::McpGrants, grant.as_str().unwrap(), json!({ "revokedAt": now_ms() }));
    let res = serve_mcp(w.app.clone(), mcp_rpc(&access, "tools/list", json!({}))).await;
    assert_eq!(res.status(), 401);
}

/* ------------------------------------------------------------------ consent (mcpOAuth.test.ts) */

/// 2030-01-01T00:00:00Z, the frozen clock of mcpOAuth.test.ts:70-73.
const FROZEN: f64 = 1_893_456_000_000.0;
const HOUR: f64 = 60.0 * MINUTE;

/// Someone signed in, as signIn(t, name) makes them.
fn signed_in(w: &World, name: &str) -> Identity {
    let who = Identity {
        token_identifier: format!("local|{}", name.to_lowercase()),
        name: name.into(),
        email: String::new(),
    };
    w.ui_as(&who, "users:ensure", json!({})).unwrap();
    who
}

fn nobody() -> Identity {
    Identity { token_identifier: String::new(), name: String::new(), email: String::new() }
}

fn inspect_in(w: &World, who: &Identity, args: Value, now: f64) -> AppResult<Value> {
    let ctx = Ctx::new(&w.app, who);
    w.app
        .store
        .read(|r| inspect_at(&ctx, r, args, &|| now, &resource).map(Visible::into_inner).map_err(anyhow::Error::from))
        .map_err(crate::rpc::app_error)
}

// TS: mcpOAuth.ts clientFor. An inspect that finds no client depends on the clients table, as TS's does
// (`global:mcpClients`), and registering a client is announced there: a connect screen showing nothing
// runs again when its client appears. The core noted no read (side-by-side mcpOAuth:inspect #3).
#[test]
fn an_inspect_that_finds_no_client_still_hears_one_registered() {
    let w = World::new("inspect-no-client");
    let who = signed_in(&w, "Ada");
    let ctx = Ctx::new(&w.app, &who);
    let request = json!({ "clientId": "atlas_client_none", "redirectUri": REDIRECT, "resource": RESOURCE,
        "challenge": challenge_of(VERIFIER), "responseType": "code", "challengeMethod": "S256" });
    let (answer, reads) = w
        .app
        .store
        .read_tracked(|r| {
            inspect_at(&ctx, r, request.clone(), &now_ms, &resource)
                .map(Visible::into_inner)
                .map_err(anyhow::Error::from)
        })
        .unwrap();
    assert_eq!(answer, Value::Null);
    assert!(reads.0.get("global").is_some_and(|t| t.contains("mcpClients")), "{:?}", reads.0);
    let (_, writes) = w
        .app
        .store
        .write_tracked(|wr| {
            register_at(wr, None, &json!({ "client_name": "Later", "redirect_uris": [REDIRECT] }), now_ms())
                .map_err(anyhow::Error::from)
        })
        .unwrap();
    assert!(writes.0.get("global").is_some_and(|t| t.contains("mcpClients")), "{:?}", writes.0);
}

fn consent_in(w: &World, who: &Identity, args: Value, now: f64) -> AppResult<Value> {
    let ctx = Ctx::new(&w.app, who);
    w.app
        .store
        .write(|wr| consent_at(&ctx, wr, args, &|| now, &resource).map_err(anyhow::Error::from))
        .map_err(crate::rpc::app_error)
}

impl Flow {
    /// `invoke(f.owner, oauth.inspect, { ...f.request, ...change })`
    fn inspect(&self, change: Value) -> AppResult<Value> {
        inspect_in(&self.w, &self.w.app.identity, with(self.request.clone(), change), now_ms())
    }

    /// `invoke(f.owner, oauth.consent, { ...f.request, workspaceId, scope: 'read', ...change })`
    fn consent(&self, change: Value) -> AppResult<Value> {
        let args = with(self.request.clone(), json!({ "workspaceId": self.s.ws, "scope": "read" }));
        consent_in(&self.w, &self.w.app.identity, with(args, change), now_ms())
    }

    /// Approving the client as the agent Scout, with the access chosen (mcpOAuth.test.ts:325).
    fn approve(&self, perms: Option<Perms>) -> String {
        let mut change = json!({ "scope": "write", "as": "agent", "agentName": "Scout" });
        if let Some(p) = perms {
            change["agentPerms"] = json!(p);
        }
        self.consent(change).unwrap()["code"].as_str().unwrap().to_owned()
    }

    /// Exchanging an approval's code, and who its access token is (mcpOAuth.test.ts:327-332).
    fn connect(&self, code: &str) -> (Value, Authenticated) {
        let tokens = self.exchange(json!({ "code": code }));
        let who = self.auth(&tokens["access_token"]).unwrap();
        (tokens, who)
    }

    /// `internal.agentDispatch.dispatch` as the agent, through the connection when given.
    fn dispatch(&self, key_hash: &str, args: Value, grant_token_hash: Option<&str>) -> Reply {
        dispatch(
            &self.w.app,
            &Dispatch {
                token_hash: key_hash,
                agent: "Scout",
                action: "checkin",
                arg_keys: krnl_mcp::keys_as_run(args.as_object().unwrap().keys()),
                args: &args,
                grant_token_hash,
                session: None,
            },
        )
    }

    /// The agent Scout's key and workspace-wide grant (mcpOAuth.test.ts:507-519).
    fn access(&self) -> (Value, Value, String) {
        let member =
            self.w.first(Table::Members, &[("workspaceId", json!(self.s.ws)), ("name", json!("Scout"))]).unwrap();
        let key_id = member["agent"]["keyId"].as_str().unwrap().to_owned();
        let key = self.w.app.store.read(|r| r.get(Table::ApiKeys, &key_id)).unwrap().unwrap();
        let grant = self.w.first(Table::Grants, &[("memberId", member["_id"].clone()), ("projectId", Value::Null)]);
        (key["perms"].clone(), grant.map_or(Value::Null, |g| g["perms"].clone()), key_id)
    }
}

fn refusal(result: AppResult<Value>) -> (String, String) {
    match result {
        Err(AppError::App { code, message }) => (code.to_string(), message),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

// TS: mcpOAuth.test.ts:75-99
#[test]
fn authorization_binds_canonical_resource_pkce_s256_registered_callback_and_requested_write_scope() {
    let f = flow("oauth-authorize", "read");
    let shown = f.inspect(json!({})).unwrap();
    assert_eq!(
        (&shown["name"], &shown["resource"], &shown["canWrite"], &shown["everywhere"]),
        (&json!("Local test client"), &json!(RESOURCE), &json!(false), &json!(true))
    );
    // The TS test calls the handler past its validator, so an `origin` beside the resource is ignored
    // there; the registered function refuses the unknown field before it, as the validator does.
    assert!(f.inspect(json!({ "resource": "https://other.test/api/mcp", "origin": "https://other.test" })).is_err());
    for change in [
        json!({ "resource": "https://other.test/api/mcp" }),
        json!({ "redirectUri": "http://127.0.0.1:45679/callback" }),
        json!({ "challengeMethod": "plain" }),
        json!({ "challenge": "too-short" }),
    ] {
        assert_eq!(f.inspect(change.clone()).unwrap(), Value::Null, "{change}");
        assert_eq!(
            refusal(f.consent(change.clone())),
            ("bad_request".into(), "Invalid OAuth request".into()),
            "{change}"
        );
    }
    assert_eq!(refusal(f.consent(json!({ "scope": "write" }))), ("bad_request".into(), "Invalid OAuth request".into()));
    let args = with(f.request.clone(), json!({ "workspaceId": f.s.ws, "scope": "read" }));
    let (code, message) = refusal(consent_in(&f.w, &nobody(), args, now_ms()));
    assert!(message.contains("Sign in"), "{code}: {message}");
}

#[test]
fn a_workspace_that_krnl_cloud_runs_connects_an_app_to_itself_only() {
    let mut f = flow("oauth-cloud-one", "write");
    let all = json!({ "everywhere": true });
    f.consent(all.clone()).unwrap();
    let id = uuid::Uuid::from_u128(42);
    std::sync::Arc::get_mut(&mut f.w.app).unwrap().set_provisioned_workspace(Some(id));
    assert_eq!(f.inspect(json!({})).unwrap()["everywhere"], false);
    assert_eq!(refusal(f.consent(all)), ("bad_request".into(), "This connection is for one workspace".into()));
    f.consent(json!({})).unwrap();
}

// TS: mcpOAuth.test.ts:166-187
#[test]
fn every_request_resolves_the_current_human_and_revoke_is_restricted_to_its_consenting_user() {
    let f = flow("oauth-current-human", "write");
    let tokens = f.exchange(json!({}));
    let p = f.auth(&tokens["access_token"]).unwrap();
    let other = signed_in(&f.w, "OAuthOther");
    let (_, message) = refusal(f.w.ui_as(&other, "mcpOAuth:revoke", json!({ "grantId": p.grant_id })));
    assert!(message.contains("Not your connection"), "{message}");
    f.w.patch(Table::Members, &p.member_id, json!({ "removed": true }));
    assert!(f.auth(&tokens["access_token"]).is_none());
    f.w.patch(Table::Members, &p.member_id, json!({ "removed": false }));
    assert!(f.auth(&tokens["access_token"]).is_some());
    f.w.ui("mcpOAuth:revoke", json!({ "grantId": p.grant_id }));
    assert!(f.auth(&tokens["access_token"]).is_none());
    let opts = json!({ "paginationOpts": { "numItems": 20, "cursor": null } });
    let rows = f.w.ui("mcpOAuth:list", opts.clone());
    let page = rows["page"].as_array().unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(
        (&page[0]["id"], &page[0]["revoked"], &page[0]["workspaceId"]),
        (&json!(p.grant_id), &json!(true), &json!(f.s.ws))
    );
    assert_eq!(f.w.ui_as(&other, "mcpOAuth:list", opts).unwrap()["page"], json!([]));
}

// First run says an AI is here only when it is (hub/src/start): agreeing to it is not enough.
#[test]
fn a_connection_counts_once_the_client_has_its_tokens_and_until_it_is_revoked() {
    let f = flow("oauth-connected", "write");
    let connected = || {
        let rows = f.w.ui("mcpOAuth:list", json!({ "paginationOpts": { "numItems": 20, "cursor": null } }));
        rows["page"].as_array().unwrap().iter().map(|c| c["connected"].clone()).collect::<Vec<_>>()
    };
    assert_eq!(connected(), [json!(false)]);
    let tokens = f.exchange(json!({}));
    assert_eq!(connected(), [json!(true)]);
    let p = f.auth(&tokens["access_token"]).unwrap();
    f.w.ui("mcpOAuth:revoke", json!({ "grantId": p.grant_id }));
    assert_eq!(connected(), [json!(false)]);
}

// TS: mcpOAuth.test.ts:253-286
#[test]
fn connector_defaults_are_accepted_extra_scopes_an_omitted_resource_and_a_trailing_slash() {
    let f = flow("oauth-connector-defaults", "read");
    let chatgpt_like = json!({ "resource": "", "requestedScope": "read write offline_access" });
    let shown = f.inspect(chatgpt_like.clone()).unwrap();
    assert_eq!((&shown["resource"], &shown["canWrite"]), (&json!(RESOURCE), &json!(true)));
    let granted = f.consent(with(chatgpt_like, json!({ "scope": "write" }))).unwrap();
    let tokens = f.exchange_from(
        None,
        json!({ "grant_type": "authorization_code", "client_id": f.client_id, "code": granted["code"],
            "redirect_uri": REDIRECT, "code_verifier": VERIFIER, "scope": "read write offline_access" }),
        now_ms(),
    );
    assert_eq!(tokens["scope"], "write");
    assert!(tokens["refresh_token"].is_string());
    let refreshed = f.refresh(&tokens["refresh_token"], json!({ "resource": format!("{RESOURCE}/") }));
    assert_eq!(refreshed["scope"], "write");
    assert_eq!(f.inspect(json!({ "resource": "https://other.test/api/mcp" })).unwrap(), Value::Null);
    assert_eq!(f.inspect(json!({ "requestedScope": "openid profile" })).unwrap()["canWrite"], false);
}

// TS: mcpOAuth.test.ts:288-320
#[test]
fn an_agent_connection_that_is_revoked_stops_its_calls_including_ones_already_on_their_way() {
    let f = flow("oauth-agent-revoked", "write");
    let approved = f.consent(json!({ "scope": "write", "as": "agent", "agentName": "Scout" })).unwrap();
    let (tokens, p) = f.connect(approved["code"].as_str().unwrap());
    let agent = p.agent.unwrap();
    // What the HTTP layer hands the agent dispatcher: the agent key, plus the connection it came through.
    let grant_token_hash = sha256(tokens["access_token"].as_str().unwrap());
    let live = || {
        f.w.app
            .store
            .read(|r| Ok(agent_grant_at(r, &grant_token_hash, &agent.token_hash, &resource)?.is_some()))
            .unwrap()
    };
    assert!(matches!(
        f.dispatch(&agent.token_hash, json!({ "doing": "before" }), Some(&grant_token_hash)),
        Reply::Result(_)
    ));
    assert!(live());
    f.w.ui("mcpOAuth:revoke", json!({ "grantId": p.grant_id }));
    // The key still exists and is not revoked, but the connection that approved it is gone.
    assert!(!live());
    assert!(matches!(
        f.dispatch(&agent.token_hash, json!({ "doing": "after" }), Some(&grant_token_hash)),
        Reply::Refused { code, .. } if code == "forbidden"
    ));
}

// TS: mcpOAuth.test.ts:322-351
#[test]
fn approving_an_agent_again_with_more_access_replaces_its_connection_grant() {
    let f = flow("oauth-agent-more-access", "write");
    let (_, first) = f.connect(&f.approve(Some(Perms::VIEW)));
    assert!(matches!(f.dispatch(&first.agent.unwrap().token_hash, json!({}), None), Reply::Result(_)));
    assert_eq!(f.access().1, json!(Perms::VIEW));
    f.connect(&f.approve(Some(Perms::ALL_EDIT)));
    assert_eq!(f.access().1, json!(Perms::ALL_EDIT));
}

// TS: mcpOAuth.test.ts:448-466
#[test]
fn the_connect_screen_is_told_the_host_the_person_returns_to_and_whether_krnl_os_knows_it() {
    let f = flow("oauth-connect-screen", "read");
    let shown = f.inspect(json!({})).unwrap();
    assert_eq!((&shown["name"], &shown["host"]), (&json!("Local test client"), &json!("127.0.0.1")));
    assert!(shown["verifiedAs"].as_str().unwrap().contains("this device"));
    let register = |name: &str, redirect: &str| {
        let r = f.register(None, json!({ "client_name": name, "redirect_uris": [redirect] }), now_ms());
        r["client_id"].as_str().unwrap().to_owned()
    };
    let real = register("Claude", "https://claude.ai/api/mcp/auth_callback");
    let shown =
        f.inspect(json!({ "clientId": real, "redirectUri": "https://claude.ai/api/mcp/auth_callback" })).unwrap();
    assert_eq!(
        (&shown["name"], &shown["host"], &shown["verifiedAs"]),
        (&json!("Claude"), &json!("claude.ai"), &json!("Claude"))
    );
    // A look-alike calls itself "Claude" and returns to its own address.
    let fake = register("Claude", "https://evil.example/cb");
    let shown = f.inspect(json!({ "clientId": fake, "redirectUri": "https://evil.example/cb" })).unwrap();
    assert_eq!(
        (&shown["name"], &shown["host"], &shown["verifiedAs"]),
        (&json!("Claude"), &json!("evil.example"), &Value::Null)
    );
}

/// Cursor registers its three addresses in one request (its staff, forum.cursor.com/t/171867), so one refused
/// address would refuse them all.
#[test]
fn cursor_signs_in_with_its_own_address_and_no_other_app_gets_one() {
    let f = flow("oauth-cursor", "write");
    let app = "cursor://anysphere.cursor-mcp/oauth/callback";
    let page = "https://www.cursor.com/agents/mcp/oauth/callback";
    let register = |uris: Value| f.register(None, json!({ "client_name": "Cursor", "redirect_uris": uris }), now_ms());
    let cursor = register(json!([app, page, "http://localhost:8787/callback"]))["client_id"].clone();
    assert!(cursor.is_string());
    let shown = f.inspect(json!({ "clientId": cursor, "redirectUri": app })).unwrap();
    assert_eq!((&shown["redirectUri"], &shown["verifiedAs"]), (&json!(app), &json!("Cursor")));
    // PKCE with S256 stays required, and so does the address as it was registered.
    let refused =
        |change: Value| f.inspect(with(json!({ "clientId": cursor, "redirectUri": app }), change)).unwrap().is_null();
    assert!(refused(json!({ "challengeMethod": "plain" })));
    assert!(refused(json!({ "challenge": "" })));
    assert!(refused(json!({ "redirectUri": format!("{app}?to=x") })));
    assert!(refused(json!({ "clientId": f.client_id })), "another client did not register it");

    let mut asked = with(f.request.clone(), json!({ "clientId": cursor, "redirectUri": app }));
    asked = with(asked, json!({ "workspaceId": f.s.ws, "scope": "write" }));
    let code = consent_in(&f.w, &f.w.app.identity, asked, now_ms()).unwrap()["code"].clone();
    let trade = |verifier: &str| {
        f.exchange(json!({ "client_id": cursor, "code": code, "redirect_uri": app, "code_verifier": verifier }))
    };
    assert_eq!(trade(&"b".repeat(43)), invalid("invalid_grant"));
    assert!(trade(VERIFIER)["access_token"].is_string());

    for near in
        ["cursor://anysphere.cursor-mcp/oauth/other", "Cursor://anysphere.cursor-mcp/oauth/callback", "vscode://x/cb"]
    {
        assert_eq!(register(json!([page, near])), invalid("invalid_client_metadata"), "{near}");
    }
}

// TS: hub/convex/mcpOAuth.ts:71-73,101-104,219-252.
#[test]
fn inspect_and_consent_check_the_clock_at_validation_and_issuance() {
    let f = flow_at("oauth-consent-clock", "read", FROZEN);
    let stranger = f.register(None, json!({ "client_name": "Stranger", "redirect_uris": [REDIRECT] }), FROZEN);
    let request = with(f.request.clone(), json!({ "clientId": stranger["client_id"] }));
    let consent_args = |request: Value| with(request, json!({ "workspaceId": f.s.ws, "scope": "read" }));
    let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
    let deadline = FROZEN + CLIENT_TTL;
    let clock = std::cell::Cell::new(deadline - 1.0);
    let validate_resource = || {
        clock.set(deadline);
        resource()
    };
    let shown =
        f.w.app
            .store
            .read(|r| {
                inspect_at(&ctx, r, request.clone(), &|| clock.get(), &validate_resource).map_err(anyhow::Error::from)
            })
            .unwrap();
    assert_eq!(shown.into_inner(), Value::Null);

    let consent = |args, now: &dyn Fn() -> f64, audience: &dyn Fn() -> AppResult<String>| {
        f.w.app
            .store
            .write(|w| consent_at(&ctx, w, args, now, audience).map_err(anyhow::Error::from))
            .map_err(crate::rpc::app_error)
    };
    clock.set(deadline - 1.0);
    assert_eq!(
        refusal(consent(consent_args(request), &|| clock.get(), &validate_resource)),
        ("bad_request".into(), "Invalid OAuth request".into())
    );

    clock.set(FROZEN);
    let now = || clock.replace(clock.get() + 1.0);
    let issued = consent(consent_args(f.request.clone()), &now, &resource).unwrap();
    let hash = sha256(issued["code"].as_str().unwrap());
    let code = f.w.first(Table::McpCodes, &[("codeHash", json!(hash))]).unwrap();
    let grant = f.w.app.store.read(|r| r.get(Table::McpGrants, code["grantId"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(grant["createdAt"].as_f64(), Some(FROZEN + 1.0));
    assert_eq!(code["expiresAt"].as_f64(), Some(FROZEN + 2.0 + 2.0 * MINUTE));
}

// TS: mcpOAuth.test.ts:468-500
#[test]
fn a_registration_nobody_approves_lapses_after_a_day_and_one_that_was_approved_stays() {
    let f = flow_at("oauth-lapse", "read", FROZEN); // approved straight away
    let stranger = f.register(None, json!({ "client_name": "Stranger", "redirect_uris": [REDIRECT] }), FROZEN);
    let stranger = stranger["client_id"].as_str().unwrap().to_owned();
    let stranger_request = with(f.request.clone(), json!({ "clientId": stranger }));
    let ask = |request: &Value, now: f64| inspect_in(&f.w, &f.w.app.identity, request.clone(), now).unwrap();
    let consent = |request: &Value, now: f64| {
        let args = with(request.clone(), json!({ "workspaceId": f.s.ws, "scope": "read" }));
        consent_in(&f.w, &f.w.app.identity, args, now)
    };

    // Each registration booked its own removal for a day later.
    let jobs =
        f.w.app
            .store
            .read(|r| Ok(crate::access::take(r.scan(Table::ScheduledFunctions, &[], Order::Asc, None)?, 100, |_| true)))
            .unwrap();
    let pending: Vec<&Doc> =
        jobs.iter().filter(|j| j["name"] == "mcpOAuth:expireClient" && j["state"]["kind"] == "pending").collect();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[1]["args"], json!([{ "clientId": stranger }]));
    let due = pending[1]["scheduledTime"].as_f64().unwrap() - now_ms();
    assert!(due > CLIENT_TTL - 60_000.0 && due <= CLIENT_TTL, "{due}");

    // 2030-01-01T23:59:00Z, then 2030-01-02T00:00:01Z
    assert_ne!(ask(&stranger_request, FROZEN + 23.0 * HOUR + 59.0 * MINUTE), Value::Null);
    let lapsed = FROZEN + 24.0 * HOUR + 1_000.0;
    assert_eq!(ask(&stranger_request, lapsed), Value::Null);
    let (_, message) = refusal(consent(&stranger_request, lapsed));
    assert!(message.contains("Invalid OAuth request"), "{message}");

    // The clean-up removes the stranger's row and leaves the approved client's.
    for client_id in [&stranger, &f.client_id] {
        f.w.app
            .store
            .write(|w| expire_client(&f.w.app, w, json!({ "clientId": client_id })).map_err(anyhow::Error::from))
            .unwrap();
    }
    let left =
        f.w.app
            .store
            .read(|r| Ok(crate::access::take(r.scan(Table::McpClients, &[], Order::Asc, None)?, 10, |_| true)))
            .unwrap();
    assert_eq!(left.iter().map(|c| c["clientId"].clone()).collect::<Vec<_>>(), [json!(f.client_id)]);
    assert_eq!(ask(&stranger_request, lapsed), Value::Null);
    // A client already gone is nothing to remove.
    f.w.app
        .store
        .write(|w| expire_client(&f.w.app, w, json!({ "clientId": stranger })).map_err(anyhow::Error::from))
        .unwrap();

    // The approved one still works for the next connection, a month on (2030-02-01T00:00:00Z).
    let month_on = FROZEN + 31.0 * 24.0 * HOUR;
    assert_ne!(ask(&f.request, month_on), Value::Null);
    assert!(consent(&f.request, month_on).unwrap()["code"].is_string());
}

// TS: mcpOAuth.test.ts:502-553
#[test]
fn connecting_an_agent_again_keeps_the_access_it_had_unless_a_new_choice_is_sent() {
    let f = flow("oauth-agent-reconnect", "write");
    let view = json!(Perms::VIEW);
    let all_edit = json!(Perms::ALL_EDIT);
    let exists = || existing(&f.w, &f.s.ws, "Scout");

    assert_eq!(exists(), Value::Null);
    // The agent joins the workspace when it first checks in.
    let (_, agent) = f.connect(&f.approve(Some(Perms::VIEW)));
    assert!(matches!(f.dispatch(&agent.agent.unwrap().token_hash, json!({}), None), Reply::Result(_)));
    let first = f.access();
    assert_eq!((&first.0, &first.1), (&view, &view));
    assert_eq!(exists(), json!({ "perms": view }));

    // Nothing chosen: what it had, not full access.
    f.approve(None);
    assert_eq!(f.access(), first);
    // The person chooses more, or less, and gets exactly that.
    f.approve(Some(Perms::ALL_EDIT));
    assert_eq!(f.access(), (all_edit.clone(), all_edit, first.2.clone()));
    f.approve(Some(Perms::VIEW));
    let now = f.access();
    assert_eq!((&now.0, &now.1), (&view, &view));

    // After the key is revoked, connecting again with nothing chosen still does not start at full access.
    f.w.patch(Table::ApiKeys, &first.2, json!({ "revoked": true }));
    f.approve(None);
    let again = f.access();
    assert_ne!(again.2, first.2);
    assert_eq!((&again.0, &again.1), (&view, &view));

    // Only people in the workspace can ask what an agent has.
    let stranger = signed_in(&f.w, "Mallory");
    assert!(f.w.ui_as(&stranger, "mcpOAuth:existingAgent", json!({ "workspaceId": f.s.ws, "name": "Scout" })).is_err());
}

// The refusals consent gives before it writes anything, in its order (mcpOAuth.ts:216-235, 161-170).
#[test]
fn consent_refuses_in_its_order_and_writes_nothing_when_it_does() {
    let f = flow("oauth-consent-refusals", "write");
    let counts = || {
        [Table::McpGrants, Table::McpCodes, Table::ApiKeys, Table::Members, Table::Grants]
            .map(|t| f.w.app.store.read(|r| r.count(t, &[])).unwrap())
    };
    let before = counts();
    let refused = |change: Value| refusal(f.consent(change));
    let agent = |name: &str| json!({ "scope": "write", "as": "agent", "agentName": name });
    assert_eq!(
        refused(json!({ "scope": "read", "as": "agent" })),
        ("bad_request".into(), "An agent connection needs edit access".into())
    );
    assert_eq!(refused(agent("  ")), ("bad_request".into(), "Name the agent".into()));
    assert_eq!(refused(agent("a<b")), ("bad_request".into(), "Name the agent".into()));
    assert_eq!(refused(agent("Rohan")), ("conflict".into(), "\"Rohan\" is a person here; pick another name".into()));
    f.w.put(
        Table::Members,
        json!({ "workspaceId": f.s.ws, "kind": "agent", "name": "Gone", "role": "member", "removed": true }),
    );
    let (_, device_key) = f.w.key(&f.s, "Laptop");
    let device_key = f.w.id_of(Table::ApiKeys, &[("tokenHash", json!(device_key))]);
    f.w.put(
        Table::Members,
        json!({ "workspaceId": f.s.ws, "kind": "agent", "name": "Laptop", "role": "member",
            "agent": { "keyId": device_key, "runtime": "local", "createdBy": f.s.owner } }),
    );
    let before = [before[0], before[1], before[2] + 1, before[3] + 2, before[4]];
    assert_eq!(
        refused(agent("Gone")),
        ("forbidden".into(), "Gone was removed from this workspace; pick another name".into())
    );
    assert_eq!(
        refused(agent("Laptop")),
        ("conflict".into(), "Laptop is an agent on one of your devices; pick another name".into())
    );
    // Only an owner or admin connects an agent, and only a current human member of a live workspace consents.
    let guest = signed_in(&f.w, "Guest");
    let user = f.w.id_of(Table::Users, &[("tokenIdentifier", json!("local|guest"))]);
    let member = f.w.put(
        Table::Members,
        json!({ "workspaceId": f.s.ws, "kind": "human", "userId": user, "name": "Guest", "role": "member" }),
    );
    let as_guest = |change: Value| {
        let args = with(f.request.clone(), json!({ "workspaceId": f.s.ws, "scope": "read" }));
        refusal(consent_in(&f.w, &guest, with(args, change), now_ms()))
    };
    assert_eq!(as_guest(agent("Scout")), ("forbidden".into(), "Only an owner or admin can connect an agent".into()));
    f.w.patch(Table::Members, &member, json!({ "kind": "agent" }));
    assert_eq!(as_guest(json!({})), ("forbidden".into(), "A current human membership is required".into()));
    assert_eq!(counts(), [before[0], before[1], before[2], before[3] + 1, before[4]]);
}

/* ------------------------------------------------------------------ a person's tools (agentApi.ts:3144-3182) */

/// The loopback origin a desktop serves MCP at (`App::set_mcp_origin`).
const LOOPBACK: &str = "http://127.0.0.1:5173";

/// The person's consent for `scope` and the tokens its code is exchanged for at the app's origin, as the
/// connect screen and the client make them (mcpIntegration.test.ts:154-175).
async fn connected_at(w: &World, s: &Studio, client_id: &str, scope: &str) -> Value {
    let resource = w.app.mcp.resource().unwrap();
    let request = json!({ "clientId": client_id, "redirectUri": REDIRECT, "resource": resource,
        "challenge": challenge_of(VERIFIER), "responseType": "code", "challengeMethod": "S256",
        "requestedScope": "write", "workspaceId": s.ws, "scope": scope });
    let code = w.ui("mcpOAuth:consent", request)["code"].as_str().unwrap().to_owned();
    let form = format!(
        "grant_type=authorization_code&client_id={client_id}&code={code}&redirect_uri={REDIRECT}&resource={resource}&code_verifier={VERIFIER}"
    );
    let res = crate::functions::agent_dispatch::serve_mcp(
        w.app.clone(),
        mcp_post("/api/mcp/token", "application/x-www-form-urlencoded", form, &[]),
    )
    .await;
    assert_eq!(res.status(), 200);
    body_of(res).await
}

/// What a tool answered: its JSON, or the text of one that answers in words, as `brief` does.
fn tool_answer(body: &Value) -> Value {
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    serde_json::from_str(text).unwrap_or_else(|_| json!(text))
}

/// A tool call as mcpIntegration.test.ts:51-61 reads it: the tool's JSON, `{ "denied": true }` for a
/// refused call, or the JSON-RPC error.
async fn person_tool(w: &World, tokens: &Value, name: &str, args: Value) -> Value {
    let access = tokens["access_token"].as_str().unwrap();
    let req = mcp_rpc(access, "tools/call", json!({ "name": name, "arguments": args }));
    let res = crate::functions::agent_dispatch::serve_mcp(w.app.clone(), req).await;
    assert!([200, 403].contains(&res.status().as_u16()), "{name}: {}", res.status());
    let body = body_of(res).await;
    if body.get("error").is_some() {
        return json!({ "error": body["error"] });
    }
    if body["result"]["isError"] == true {
        return json!({ "denied": true });
    }
    tool_answer(&body)
}

// TS: hub/server/mcpIntegration.test.ts:206-213 and hub/convex/knowledge.test.ts:360-367,433-441.
#[tokio::test]
async fn mcp_knowledge_tools_cite_the_configured_origin() {
    use crate::functions::agent_dispatch::serve_mcp;
    let w = World::new("oauth-citation-origin");
    let s = w.studio("Atlas");
    let project = w.project(&s, "Launch");
    let doc = w.ui("docs:create", json!({ "workspaceId": s.ws, "projectId": project, "title": "Cobalt manual" }));
    let doc = doc.as_str().unwrap();
    let (_, hash) = w.key(&s, "Citer");
    w.ok(&hash, "Citer", "checkin", json!({}));
    let agent = json!({ "access_token": w.raw_key("Citer") });
    let register = json!({ "client_name": "Citation client", "redirect_uris": [REDIRECT] }).to_string();

    for origin in ["https://atlas.test", LOOPBACK] {
        if origin == LOOPBACK {
            w.app.set_mcp_origin(origin);
        }
        let res =
            serve_mcp(w.app.clone(), mcp_post("/api/mcp/register", "application/json", register.clone(), &[])).await;
        assert_eq!(res.status(), 201);
        let client = body_of(res).await;
        let person = connected_at(&w, &s, client["client_id"].as_str().unwrap(), "read").await;
        let id = format!("doc:{doc}");
        let url = format!("{origin}/w/{}/p/{project}/docs/{doc}", s.ws);
        // mcp_rpc sets a Host that differs from the configured origin.
        for tokens in [&person, &agent] {
            for tool in ["search", "knowledge_search"] {
                let found = person_tool(&w, tokens, tool, json!({ "query": "cobalt" })).await;
                assert_eq!(found["results"][0]["url"], url, "{tool}: {found}");
            }
            for tool in ["fetch", "knowledge_fetch"] {
                let found = person_tool(&w, tokens, tool, json!({ "id": id })).await;
                assert_eq!(found["url"], url, "{tool}: {found}");
            }
        }
    }
}

// The lane's end state: on an app given its loopback address as the desktop gives it, a client registers,
// the person consents, the client exchanges the code and refreshes, and its tools read and write as the
// person within the grant. TS: mcpIntegration.test.ts:62-304, the steps whose tools the core has (no
// db_import_sheet, which goes through Sheets). The page steps are the test after this one.
#[tokio::test]
async fn at_a_loopback_origin_a_client_signs_in_and_its_tools_act_as_the_person_within_the_grant() {
    use crate::functions::agent_dispatch::serve_mcp;
    let w = World::new("oauth-loopback");
    w.app.set_mcp_origin(LOOPBACK);
    let s = w.studio("Allowed workspace");
    let other = w.studio("Other workspace");
    w.project(&s, "Shared project");
    let register = json!({ "client_name": "Synthetic cloud client", "redirect_uris": [REDIRECT],
        "token_endpoint_auth_method": "none" });
    let res =
        serve_mcp(w.app.clone(), mcp_post("/api/mcp/register", "application/json", register.to_string(), &[])).await;
    assert_eq!(res.status(), 201);
    let client_id = body_of(res).await["client_id"].as_str().unwrap().to_owned();
    let read = connected_at(&w, &s, &client_id, "read").await;
    let write = connected_at(&w, &s, &client_id, "write").await;
    let grant = w.first(Table::McpGrants, &[("scope", json!("read"))]).unwrap();
    assert_eq!(grant["resource"], format!("{LOOPBACK}/api/mcp"));

    let listed = body_of(
        serve_mcp(w.app.clone(), mcp_rpc(read["access_token"].as_str().unwrap(), "tools/list", json!({}))).await,
    )
    .await;
    let names: Vec<&str> =
        listed["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    for name in ["search", "fetch", "knowledge_search", "projects", "db_list"] {
        assert!(names.contains(&name), "{name}");
    }
    for name in ["db_create", "post", "summon", "checkin"] {
        assert!(!names.contains(&name), "{name}");
    }

    let projects = person_tool(&w, &read, "projects", json!({})).await;
    assert!(projects.to_string().contains("Shared project"), "{projects}");
    assert_eq!(
        person_tool(&w, &read, "search", json!({ "query": "nothing is called this" })).await,
        json!({ "results": [] })
    );
    assert!(person_tool(&w, &read, "db_create", json!({ "project": "Shared project", "name": "Denied" }))
        .await
        .get("error")
        .is_some());
    assert_eq!(
        person_tool(&w, &read, "docs_page", json!({ "workspaceId": other.ws })).await,
        json!({ "denied": true })
    );
    let made =
        person_tool(&w, &write, "db_create", json!({ "project": "Shared project", "name": "Created remotely" })).await;
    let database = made["id"].as_str().unwrap().to_owned();
    let listed = person_tool(&w, &read, "db_list", json!({})).await;
    assert!(listed.to_string().contains(&database), "{listed}");
    assert!(
        person_tool(
            &w,
            &write,
            "db_property_add",
            json!({ "database": database, "property": { "name": "Amount", "type": "number" } })
        )
        .await["name"]
            == "Amount"
    );
    assert_eq!(
        person_tool(
            &w,
            &write,
            "db_rows_add",
            json!({ "database": database, "rows": [{ "Name": "New lead", "Amount": 20 }] })
        )
        .await["added"],
        1
    );

    // A refreshed token keeps speaking for the person.
    let refresh = format!(
        "grant_type=refresh_token&client_id={client_id}&refresh_token={}&resource={LOOPBACK}/api/mcp",
        read["refresh_token"].as_str().unwrap()
    );
    let res =
        serve_mcp(w.app.clone(), mcp_post("/api/mcp/token", "application/x-www-form-urlencoded", refresh, &[])).await;
    assert_eq!(res.status(), 200);
    let refreshed = body_of(res).await;
    assert!(person_tool(&w, &refreshed, "projects", json!({})).await.to_string().contains("Shared project"));

    // Another origin's resource names nothing: the same token at another configured address is refused.
    w.app.mcp.set(mcp_config::process_env);
    let res =
        serve_mcp(w.app.clone(), mcp_rpc(refreshed["access_token"].as_str().unwrap(), "tools/list", json!({}))).await;
    assert_eq!(res.status(), 401);
    w.app.set_mcp_origin(LOOPBACK);

    // Revoking the write connection ends it; the person's agents are untouched, and none was made.
    let grant = w.first(Table::McpGrants, &[("scope", json!("write"))]).unwrap();
    w.ui("mcpOAuth:revoke", json!({ "grantId": grant["_id"] }));
    let res = serve_mcp(w.app.clone(), mcp_rpc(write["access_token"].as_str().unwrap(), "tools/list", json!({}))).await;
    assert_eq!(res.status(), 401);
    assert!(w.first(Table::Members, &[("workspaceId", json!(s.ws)), ("kind", json!("agent"))]).is_none());
}

/// `who`'s consent for `scope` at the address `port` serves, and the tokens its code is exchanged for there
/// over the socket. TS: mcpIntegration.test.ts:154-175
async fn connected_over(w: &World, port: u16, who: &Identity, ws: &str, client_id: &str, scope: &str) -> Value {
    let resource = w.app.mcp.resource().unwrap();
    let request = json!({ "clientId": client_id, "redirectUri": REDIRECT, "resource": resource,
        "challenge": challenge_of(VERIFIER), "responseType": "code", "challengeMethod": "S256",
        "requestedScope": "write", "workspaceId": ws, "scope": scope });
    let code = w.ui_as(who, "mcpOAuth:consent", request).unwrap()["code"].as_str().unwrap().to_owned();
    let form = format!(
        "grant_type=authorization_code&client_id={client_id}&code={code}&redirect_uri={REDIRECT}&resource={resource}&code_verifier={VERIFIER}"
    );
    let form_type = [("content-type", "application/x-www-form-urlencoded")];
    let (status, tokens) = crate::pair::tests::send(port, "POST", "/api/mcp/token", &form_type, &form).await;
    assert_eq!(status, 200, "{tokens}");
    tokens
}

/// `person_tool` over the socket, as a 2025-06-18 client that takes only JSON sends it.
async fn person_tool_over(port: u16, tokens: &Value, name: &str, args: Value) -> Value {
    let bearer = format!("Bearer {}", tokens["access_token"].as_str().unwrap());
    let headers = [
        ("authorization", bearer.as_str()),
        ("accept", "application/json"),
        ("content-type", "application/json"),
        ("mcp-protocol-version", "2025-06-18"),
    ];
    let body =
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
    let (status, body) = crate::pair::tests::send(port, "POST", "/api/mcp", &headers, &body.to_string()).await;
    assert!([200, 403].contains(&status), "{name}: {status} {body}");
    if body.get("error").is_some() {
        return json!({ "error": body["error"] });
    }
    if body["result"]["isError"] == true {
        return json!({ "denied": true });
    }
    tool_answer(&body)
}

// TS: mcpIntegration.test.ts:62-120 (the guest, its project grant and the pages) and the page steps at
// :217-247 and :277-286, over a socket to a core served as the desktop serves it: a read connection reads a
// page and cannot write it, under either name; a write connection edits with the current guards and is
// refused a stale one; neither opens a page hidden from the person or in another workspace; and once the
// person's access drops to view, they still read but no longer write.
#[tokio::test]
async fn at_the_desktops_address_a_persons_connection_reads_and_writes_pages_within_its_grant() {
    let w = World::new("oauth-pages");
    let s = w.studio("Allowed workspace");
    let other = w.studio("Other workspace");
    let project = w.project(&s, "Shared project");
    let guest = Identity { token_identifier: "local|mcpguest".into(), name: "McpGuest".into(), email: String::new() };
    let user = w.put(Table::Users, json!({ "tokenIdentifier": guest.token_identifier, "name": "McpGuest" }));
    let guest_id = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "human", "userId": user, "name": "McpGuest", "role": "guest" }),
    );
    let perms =
        |docs: &str| json!({ "chat": "none", "issues": "view", "docs": docs, "boards": "view", "agents": "none" });
    let permission = w.put(
        Table::Grants,
        json!({ "workspaceId": s.ws, "memberId": guest_id, "projectId": project, "perms": perms("edit") }),
    );
    let restricted = w.put(
        Table::Folders,
        json!({ "workspaceId": s.ws, "projectId": project, "name": "Private", "order": 1, "restrictedTo": [s.owner] }),
    );
    let visible = w.ui("docs:create", json!({ "workspaceId": s.ws, "projectId": project, "title": "Visible page" }));
    let hidden = w.ui(
        "docs:create",
        json!({ "workspaceId": s.ws, "projectId": project, "folderId": restricted, "title": "Hidden page" }),
    );
    let elsewhere = w.ui("docs:create", json!({ "workspaceId": other.ws, "title": "Other page" }));
    // finishAllScheduledFunctions: a new page's first content is written in the background.
    for action in crate::scheduler::run_due(&w.app, now_ms() + 1.0).unwrap().actions {
        action.join().unwrap();
    }
    for (doc, markdown) in [(&visible, "Initial content"), (&hidden, "Private content"), (&elsewhere, "Other content")]
    {
        w.ui("docs:write", json!({ "docId": doc, "markdown": markdown, "mode": "append" }));
    }
    let listener = crate::bind(0).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (_, task) = crate::pair::tests::desktop_core(w.app.clone(), listener);
    let register = json!({ "client_name": "Synthetic cloud client", "redirect_uris": [REDIRECT],
        "token_endpoint_auth_method": "none" });
    let json_type = [("content-type", "application/json")];
    let (status, client) =
        crate::pair::tests::send(port, "POST", "/api/mcp/register", &json_type, &register.to_string()).await;
    assert_eq!(status, 201, "{client}");
    let client_id = client["client_id"].as_str().unwrap();
    let read = connected_over(&w, port, &guest, &s.ws, client_id, "read").await;
    let write = connected_over(&w, port, &guest, &s.ws, client_id, "write").await;
    let denied = json!({ "denied": true });

    let append = |markdown: &str, id: &Value| json!({ "id": id, "markdown": markdown, "mode": "append" });
    assert!(person_tool_over(port, &read, "doc_write", append("denied", &visible)).await.get("error").is_some());
    let live = person_tool_over(port, &read, "doc_read", json!({ "id": visible })).await;
    // The old name still reaches the same tool, with the same limits: a read grant cannot write through it.
    assert_eq!(person_tool_over(port, &read, "atlas_doc_read", json!({ "id": visible })).await, live);
    assert!(person_tool_over(port, &read, "atlas_doc_write", append("denied", &visible)).await.get("error").is_some());
    assert!(live["markdown"].as_str().unwrap().contains("Initial content"), "{live}");
    assert_eq!(person_tool_over(port, &read, "doc_read", json!({ "id": hidden })).await, denied);
    assert_eq!(person_tool_over(port, &write, "doc_write", append("denied", &hidden)).await, denied);
    assert_eq!(person_tool_over(port, &read, "doc_read", json!({ "id": elsewhere })).await, denied);
    let guarded = |markdown: &str| {
        json!({ "id": visible, "markdown": markdown, "expectedRevision": live["revision"],
                "baseVersion": live["baseVersion"] })
    };
    let edited = person_tool_over(port, &write, "doc_write", guarded("Approved remote edit")).await;
    assert!(edited["revision"].as_f64().unwrap() > live["revision"].as_f64().unwrap(), "{edited}");
    assert_eq!(person_tool_over(port, &write, "doc_write", guarded("Stale overwrite")).await, denied);

    w.patch(Table::Grants, &permission, json!({ "perms": perms("view") }));
    assert_eq!(person_tool_over(port, &write, "doc_write", append("After permission removal", &visible)).await, denied);
    let after = person_tool_over(port, &read, "doc_read", json!({ "id": visible })).await;
    assert!(after["markdown"].as_str().unwrap().contains("Approved remote edit"), "{after}");
    task.abort();
}

// TS: agentApi.ts:3156-3166 remoteMember, in its order.
#[test]
fn a_persons_call_is_checked_against_its_connection_in_the_source_order() {
    let f = flow("oauth-remote-member", "write");
    let tokens = f.exchange(json!({}));
    let hash = sha256(tokens["access_token"].as_str().unwrap());
    let read_flow = flow_at("oauth-remote-member-read", "read", now_ms());
    let read_tokens = read_flow.exchange(json!({}));
    let read_hash = sha256(read_tokens["access_token"].as_str().unwrap());
    // The credential handler.ts gives a person's call.
    fn ctx_of(w: &World) -> Ctx<'_> {
        Ctx::new(&w.app, &w.app.identity).with_credential(crate::storage::StorageCredential {
            token_hash: String::new(),
            agent: String::new(),
            mcp: true,
            grant: None,
        })
    }
    let read = |w: &World, hash: &str, action: &str, args: Value| {
        let ctx = ctx_of(w);
        w.app
            .store
            .read(|r| {
                crate::functions::agent_api::remote_read(&ctx, r, hash, action, &args, RESOURCE)
                    .map(|v| v.into_inner())
                    .map_err(anyhow::Error::from)
            })
            .map_err(crate::rpc::app_error)
    };
    let call = |w: &World, hash: &str, action: &str, args: Value| {
        let ctx = ctx_of(w);
        w.app
            .store
            .write(|wr| {
                crate::functions::agent_api::remote_call(&ctx, wr, hash, action, &args, RESOURCE)
                    .map(|v| v.into_inner())
                    .map_err(anyhow::Error::from)
            })
            .map_err(crate::rpc::app_error)
    };
    let refused = |result: AppResult<Value>| refusal(result);
    let forbidden = |message: &str| ("forbidden".to_owned(), message.to_owned());
    assert_eq!(
        refused(read(&f.w, &sha256("atlas_mcp_none"), "projects", json!({}))),
        ("unauthorized".into(), "OAuth access token is invalid or expired".into())
    );
    assert_eq!(
        refused(read(&f.w, &hash, "projects", json!(["not", "an", "object"]))),
        ("bad_request".into(), "Tool arguments must be an object".into())
    );
    assert_eq!(
        refused(read(&f.w, &hash, "projects", json!({ "workspaceId": null }))),
        forbidden("This OAuth token belongs to another workspace")
    );
    assert_eq!(
        refused(read(&f.w, &hash, "db_query", json!({ "prepare": true }))),
        forbidden("Remote MCP cannot prepare a query. Save a view with this filter in the app.")
    );
    assert_eq!(
        refused(read(&f.w, &hash, "db_row_page", json!({ "markdown": "" }))),
        forbidden("Page writes require the write path")
    );
    for action in ["history_search", "status", "messages", "checkin", "doc_read"] {
        assert_eq!(
            refused(read(&f.w, &hash, action, json!({}))),
            forbidden("This operation is unavailable through remote MCP"),
            "{action}"
        );
    }
    for action in ["post", "review_add", "projects", "checkin"] {
        assert_eq!(
            refused(call(&f.w, &hash, action, json!({}))),
            forbidden("This operation is unavailable through remote MCP"),
            "{action}"
        );
    }
    assert_eq!(
        refused(call(&read_flow.w, &read_hash, "db_create", json!({}))),
        forbidden("OAuth write scope is required")
    );
    assert_eq!(
        refused(call(&f.w, &hash, "doc_metadata", json!({ "status": "approved" }))),
        forbidden("A person must approve knowledge in KRNL OS")
    );
    // Null arguments are none; the person's own workspace passes.
    let projects = read(&f.w, &hash, "projects", Value::Null).unwrap();
    assert_eq!(read(&f.w, &hash, "projects", json!({ "workspaceId": f.s.ws })).unwrap(), projects);
}

// TS: prosemirror.ts:47-60, a person's live connection: pages of its own workspace, edits only with write.
#[test]
fn a_persons_connection_opens_its_workspaces_pages_and_edits_them_only_with_write() {
    use crate::functions::prosemirror::{document_access, DocumentCaller};
    let c = human_grant("oauth-document-access");
    let page = c.w.ui("docs:create", json!({ "workspaceId": c.s.ws, "title": "Visible page" }));
    let other = c.w.studio("Other");
    let foreign = c.w.ui("docs:create", json!({ "workspaceId": other.ws, "title": "Other page" }));
    let ask = |id: &Value, edit: bool| {
        let caller = DocumentCaller { mcp_token_hash: Some(c.token_hash.clone()), ..Default::default() };
        let nobody = nobody();
        let ctx = Ctx::new(&c.w.app, &nobody);
        c.w.app
            .store
            .read(|r| {
                Ok(document_access(&ctx, r, id.as_str().unwrap(), edit, &caller, None).map(|a| a.me["_id"].clone()))
            })
            .unwrap()
    };
    let denied = ("forbidden".to_owned(), "OAuth grant does not allow this document operation".to_owned());
    assert_eq!(ask(&page, true).unwrap(), json!(c.s.owner));
    assert_eq!(refusal(ask(&foreign, false)), denied);
    c.w.patch(Table::McpGrants, &c.grant, json!({ "scope": "read" }));
    assert_eq!(ask(&page, false).unwrap(), json!(c.s.owner));
    assert_eq!(refusal(ask(&page, true)), denied);
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": now_ms() }));
    assert_eq!(refusal(ask(&page, false)), denied);
}

async fn personal_connection(w: &World, s: &Studio, name: &str, scope: &str) -> Value {
    let register = json!({"client_name":name,"redirect_uris":[REDIRECT]}).to_string();
    let response = crate::functions::agent_dispatch::serve_mcp(
        w.app.clone(),
        mcp_post("/api/mcp/register", "application/json", register, &[]),
    )
    .await;
    let client = body_of(response).await;
    connected_at(w, s, client["client_id"].as_str().unwrap(), scope).await
}

#[tokio::test]
async fn handoffs_are_personal_attributed_exclusive_and_bounded() {
    let w = World::new("handoff");
    w.app.set_mcp_origin(LOOPBACK);
    let s = w.studio("Design");
    let read = personal_connection(&w, &s, "Reader", "read").await;
    let first = personal_connection(&w, &s, "Editor", "write").await;
    let second = personal_connection(&w, &s, "Reviewer", "write").await;
    let note = json!({"doing":"Check the cover","state":"Proof ready","next":"Approve the proof","agent":"Impostor"});
    for action in ["handoff_write", "handoff_take", "handoff_close", "facts_add"] {
        assert!(person_tool(&w, &read, action, note.clone()).await.get("error").is_some(), "{action}");
    }
    for (key, value) in
        [("writtenBy", json!("Impostor")), ("state", json!("x".repeat(801))), ("links", json!(vec!["id"; 9]))]
    {
        let mut bad = note.clone();
        bad[key] = value;
        assert_eq!(person_tool(&w, &first, "handoff_write", bad).await, json!({"denied":true}));
    }
    let made = person_tool(&w, &first, "handoff_write", note.clone()).await;
    assert_eq!(made["writtenBy"], "Editor via Rohan");
    assert!(made.get("writerGrant").is_none());
    assert_eq!(person_tool(&w, &read, "handoff_list", json!({})).await[0], made);
    let told = person_tool(&w, &read, "brief", json!({})).await;
    assert!(told.as_str().unwrap().contains(made["id"].as_str().unwrap()), "{told}");
    let id = json!({"id":made["id"]});
    let other = w.studio("Other");
    let outside = personal_connection(&w, &other, "Editor", "write").await;
    assert_eq!(person_tool(&w, &outside, "handoff_list", json!({})).await, json!([]));
    assert_eq!(person_tool(&w, &outside, "handoff_take", id.clone()).await, json!({"denied":true}));
    assert_eq!(
        person_tool(&w, &second, "handoff_take", json!({"id":made["id"],"takenBy":"Fake"})).await,
        json!({"denied":true})
    );
    let (a, b) = tokio::join!(
        person_tool(&w, &first, "handoff_take", id.clone()),
        person_tool(&w, &second, "handoff_take", id.clone())
    );
    let (winner, loser, claimed, denied, name) =
        if a["denied"] == true { (&second, &first, b, a, "Reviewer") } else { (&first, &second, a, b, "Editor") };
    assert_eq!(denied, json!({"denied":true}));
    assert_eq!(claimed["takenBy"], format!("{name} via Rohan"));
    assert_eq!(claimed["next"], note["next"]);
    let close = json!({"id":made["id"],"outcome":"Approved"});
    assert_eq!(person_tool(&w, loser, "handoff_close", close.clone()).await, json!({"denied":true}));
    assert_eq!(person_tool(&w, winner, "handoff_close", close).await["closed"], true);
    assert!(!person_tool(&w, &read, "brief", json!({})).await.as_str().unwrap().contains("Check the cover"));
    assert_eq!(w.first(Table::Handoffs, &[]).unwrap()["outcome"], "Approved");
    for i in 0..20 {
        let mut n = note.clone();
        n["to"] = json!(if i == 0 { "Reviewer" } else { "person" });
        let made = person_tool(&w, &first, "handoff_write", n).await;
        assert!(made["id"].is_string());
        if i == 0 {
            let id = json!({"id":made["id"]});
            assert_eq!(person_tool(&w, &first, "handoff_take", id.clone()).await, json!({"denied":true}));
            assert_eq!(person_tool(&w, &second, "handoff_take", id).await["takenBy"], "Reviewer via Rohan");
        }
    }
    assert_eq!(person_tool(&w, &first, "handoff_write", note).await, json!({"denied":true}));
    let notes = w.ui("inbox:handoffs", json!({"workspaceId":s.ws}));
    assert_eq!(notes.as_array().unwrap().len(), 20);
    for n in notes.as_array().unwrap() {
        w.ui("inbox:closeHandoff", json!({"workspaceId":s.ws,"id":n["id"],"outcome":"Finished"}));
    }
    assert_eq!(w.app.store.read(|r| r.count(Table::Handoffs, &[])).unwrap(), 20);
    assert_eq!(person_tool(&w, &read, "handoff_list", json!({})).await, json!([]));
}

#[tokio::test]
async fn brief_rechecks_projects_and_links_after_a_person_becomes_a_guest() {
    let w = World::new("brief-guest");
    w.app.set_mcp_origin(LOOPBACK);
    let s = w.studio("Design");
    let client = personal_connection(&w, &s, "Editor", "write").await;
    let shared = w.project(&s, "Launch");
    let hidden = w.project(&s, "Private");
    let mut private_id = Value::Null;
    for (project, name) in [(&shared, "Launch"), (&hidden, "Private")] {
        let issue = w.issue(
            &s,
            json!({
                "projectId": project, "title": format!("{name} cover"), "assigneeId": s.owner,
                "status": "in_progress", "description": "Omit this body"
            }),
        );
        let doc = w.ui("docs:create", json!({"workspaceId":s.ws,"projectId":project,"title":format!("{name} plan")}));
        w.ui(
            "workingRules:save",
            json!({"workspaceId":s.ws,"projectId":project,"text":format!("{name} rules"),"expectedRevision":0}),
        );
        w.put(
            Table::Notifications,
            json!({"workspaceId":s.ws,"recipientId":s.owner,"kind":"mention","issueId":issue["id"],"title":name}),
        );
        let written = person_tool(
            &w,
            &client,
            "handoff_write",
            json!({
                "project": project, "doing": format!("{name} proof"),
                "state": "Ready", "next": "Check", "links": [doc,issue["id"]]
            }),
        )
        .await;
        assert!(written["id"].is_string(), "{written}");
        private_id = written["id"].clone();
    }
    let brief = |args: Value| async { person_tool(&w, &client, "brief", args).await.as_str().unwrap().to_owned() };
    let focused = brief(json!({"project":"Launch"})).await;
    for told in ["\"Launch cover\"", "the page \"Launch plan\"", "> Launch rules", "- Launch proof (LAU)"] {
        assert!(focused.contains(told), "{told}: {focused}");
    }
    assert!(!focused.contains("Private"), "{focused}");
    w.patch(Table::Members, &s.owner, json!({"role":"guest"}));
    w.set_access(&s.owner, None, Value::Null);
    w.set_access(
        &s.owner,
        Some(&shared),
        json!({"docs":"view","issues":"view","boards":"none","chat":"none","agents":"none"}),
    );
    let guest = brief(json!({})).await;
    for told in [
        "a guest in the workspace",
        "\"Launch cover\"",
        "the page \"Launch plan\"",
        "> Launch rules",
        "- Launch proof (LAU)",
        "Unread mentions. inbox has them.",
    ] {
        assert!(guest.contains(told), "{told}: {guest}");
    }
    assert!(!guest.contains("Private") && !guest.contains("Omit this body"), "{guest}");
    assert_eq!(person_tool(&w, &client, "handoff_list", json!({})).await.as_array().unwrap().len(), 1);
    assert_eq!(person_tool(&w, &client, "handoff_take", json!({"id":private_id})).await, json!({"denied":true}));
    assert_eq!(person_tool(&w, &client, "brief", json!({"project":hidden})).await, json!({"denied":true}));
    w.set_access(
        &s.owner,
        Some(&shared),
        json!({"docs":"none","issues":"view","boards":"none","chat":"none","agents":"none"}),
    );
    assert_eq!(person_tool(&w, &client, "handoff_list", json!({})).await, json!([]));
}

#[tokio::test]
async fn brief_follows_device_ownership_and_handoffs_recheck_threads() {
    let w = World::new("brief-device");
    w.app.set_mcp_origin(LOOPBACK);
    let s = w.studio("Design");
    let client = personal_connection(&w, &s, "Editor", "write").await;
    let (key, hash) = w.key(&s, "Desk");
    w.ok(&hash, "Desk", "checkin", json!({}));
    let agent = w.member(&s, "Desk");
    let page = w.ui("docs:create", json!({"workspaceId":s.ws,"title":"Device notes"}));
    w.patch(Table::Docs, page.as_str().unwrap(), json!({"updatedBy":agent}));
    let channel = w.channel(&s, None);
    let message = w.send(&s, &channel, "Draft", &[]);
    let note = person_tool(
        &w,
        &client,
        "handoff_write",
        json!({
            "doing":"Review", "state":"Ready", "next":"Read the thread", "links":[message],
        }),
    )
    .await;
    assert_eq!(note["links"][0], message);
    let edited = format!("Desk edited the page \"Device notes\". /docs/{}", page.as_str().unwrap());
    let brief = person_tool(&w, &client, "brief", json!({})).await;
    let brief = brief.as_str().unwrap();
    assert!(brief.contains(&edited), "{brief}");
    assert!(brief.contains(note["id"].as_str().unwrap()), "{brief}");
    w.patch(Table::ApiKeys, &key, json!({"revoked":true}));
    w.patch(Table::Channels, &channel, json!({"archivedAt":1}));
    let brief = person_tool(&w, &client, "brief", json!({})).await;
    let brief = brief.as_str().unwrap();
    assert!(!brief.contains("Recent changes") && !brief.contains("Open hand-offs"), "{brief}");
}

#[tokio::test]
async fn hidden_handoffs_make_room_for_new_work_without_growing_the_queue() {
    let w = World::new("handoff-room");
    w.app.set_mcp_origin(LOOPBACK);
    let s = w.studio("Design");
    let client = personal_connection(&w, &s, "Editor", "write").await;
    let shared = w.project(&s, "Launch");
    let hidden = w.project(&s, "Private");
    let doc = w.ui("docs:create", json!({"workspaceId":s.ws,"projectId":hidden,"title":"Private plan"}));
    let note = json!({"doing":"Check the proof","state":"Ready","next":"Confirm the date","project":shared});
    let first = person_tool(&w, &client, "handoff_write", note.clone()).await;
    assert!(first["id"].is_string());
    for i in 1..20 {
        let mut n = note.clone();
        n["project"] = json!(hidden);
        if i % 2 == 0 {
            n.as_object_mut().unwrap().remove("project");
            n["links"] = json!([doc]);
        }
        assert!(person_tool(&w, &client, "handoff_write", n).await["id"].is_string());
    }
    w.patch(Table::Members, &s.owner, json!({"role":"guest"}));
    w.set_access(&s.owner, None, Value::Null);
    w.set_access(
        &s.owner,
        Some(&shared),
        json!({"docs":"view","issues":"view","boards":"none","chat":"none","agents":"none"}),
    );
    let inbox = || w.ui("inbox:handoffs", json!({"workspaceId":s.ws}));
    assert_eq!(inbox().as_array().unwrap().len(), 1);
    for i in 2..=20 {
        assert!(person_tool(&w, &client, "handoff_write", note.clone()).await["id"].is_string());
        assert_eq!(w.app.store.read(|r| r.count(Table::Handoffs, &[])).unwrap(), 20);
        assert_eq!(inbox().as_array().unwrap().len(), i);
    }
    assert_eq!(person_tool(&w, &client, "handoff_write", note).await, json!({"denied":true}));
    assert!(inbox().as_array().unwrap().iter().any(|n| n["id"] == first["id"]));
}
