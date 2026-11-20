//! The connection checks from hub/convex/mcpOAuth.ts. Rows are put in the store as today's
//! consent and exchange functions write them (schema.ts:1132-1173).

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
    assert!(c.w.app.store.read(|r| Ok(principal_for(r, &c.token_hash)?)).unwrap().is_some());
    c.w.patch(Table::McpGrants, &c.grant, json!({ "resource": "https://other.test/api/mcp" }));
    assert!(principal(&c.w, &c.token_hash).is_none());
    assert!(!agent_live(&c.w, &c.token_hash, &key_hash));
    c.w.app
        .store
        .read(|r| {
            assert!(matches!(principal_for(r, &c.token_hash), Ok(None)));
            assert!(matches!(agent_grant_live(r, &c.token_hash, &key_hash), Ok(false)));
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
            assert!(matches!(
                agent_grant_live_at(r, &c.token_hash, &key_hash, &unconfigured),
                Err(AppError::Internal(_))
            ));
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
    assert!(c.w.app.store.read(|r| Ok(agent_grant_live(r, &c.token_hash, &key_hash)?)).unwrap());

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
        "members:list",
        "runs:list",
        "runLimits:devices",
        "runLimits:availability",
        "agents:archived",
        "liveSessions:mine",
    ] {
        assert!(matches!(find(path, "query"), Some(Run::Query(_))), "{path}");
    }
    for path in ["mcpOAuth:revoke", "mcpOAuth:revokeMany"] {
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
            "clientId": "test-client", "name": "Rohit's client", "redirectUris": ["https://client.test/cb"],
            "createdAt": 12,
        }),
    );
    c.w.patch(Table::McpGrants, &c.grant, json!({ "revokedAt": 0, "createdAt": 123 }));
    let opts = json!({ "numItems": 20, "cursor": null });
    let out = connections(&c, opts.clone()).unwrap();
    assert_eq!(
        out,
        json!({ "page": [{
        "id": c.grant, "name": "Rohit's client", "workspaceId": c.s.ws, "workspaceName": "KRNL",
        "scope": "write", "agent": "Scout", "revoked": true, "createdAt": 123,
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

// Consent/exchange are unported. Seed only the invited key/member those functions and checkin
// would leave; these fixtures prove the lookup, not consent, token issuance or reconnection writes.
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

// TS: hub/convex/mcpOAuth.test.ts:502-553, existingAgent assertions at :522 and :532 only.
// The source's consent/exchange/checkin and reconnect writes are excluded (see fixture above).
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
    let res = serve_mcp(w.app.clone(), mcp_get("/.well-known/oauth-protected-resource/api/mcp"), &|_: &str| None).await;
    assert_eq!(res.status(), 503);
    assert_eq!(res.headers()["cache-control"], "no-store");
    assert_eq!(body_of(res).await, json!({ "error": "Remote MCP is not configured" }));
    // A refused configuration is not configured either.
    let http = |n: &str| (n == "ATLAS_PUBLIC_URL").then(|| "http://remote.test".to_owned());
    assert_eq!(serve_mcp(w.app.clone(), mcp_get("/api/mcp"), &http).await.status(), 503);

    let dev = |n: &str| (n == "ATLAS_MCP_DEV_ORIGIN").then(|| "http://127.0.0.1:5173".to_owned());
    let res = serve_mcp(w.app.clone(), mcp_get("/.well-known/oauth-protected-resource/api/mcp"), &dev).await;
    assert_eq!(res.status(), 200);
    let metadata = body_of(res).await;
    assert_eq!(metadata["resource"], "http://127.0.0.1:5173/api/mcp");
    assert_eq!(metadata["authorization_servers"], json!(["http://127.0.0.1:5173"]));
    let res = serve_mcp(w.app.clone(), mcp_get("/.well-known/oauth-authorization-server"), &dev).await;
    assert_eq!(body_of(res).await["issuer"], "http://127.0.0.1:5173");
}
