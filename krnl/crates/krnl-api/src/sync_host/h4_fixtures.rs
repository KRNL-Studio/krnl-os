//! H4 controls for a loopback test-identity core. Only the launch token can invoke them.

use anyhow::{ensure, Context, Result};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{routing::post, Json, Router};
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::{AppError, Table};
use krnl_identity::{Control, ControlRecord, ScopePolicy, ScopeRight, SignedEntry};
use krnl_sync::net::framing::{Direction, PageItem, Target, V2Host};
use krnl_sync::profile::now_ms;
use krnl_sync::scope::v2_address;
use krnl_sync::store::{V2Chunk, V2Cursor, V2HistoryRoute, V2_FRAME_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, Weak};

use super::open;
use crate::outbound::h4_outbound::{Counts, Reply};
use crate::App;

type Counter = (Weak<App>, Arc<Counts>);
static COUNTERS: Mutex<Option<Counter>> = Mutex::new(None);

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new().route("/api/test/h4-fixtures", post(handle)).merge(crate::outbound::h4_release_fixture::router())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Command {
    History { peer: EndpointId, route: V2HistoryRoute, after: V2Cursor },
    Deliver { peer: EndpointId, route: V2HistoryRoute, chunk: V2Chunk },
    Ack { peer: EndpointId, route: V2HistoryRoute, cursor: V2Cursor },
    Cursor { peer: EndpointId, route: V2HistoryRoute },
    Routes,
    PolicyState { scope: Scope },
    AddBoardsPolicy { project: String },
    DecryptedMarkers { markers: Vec<String> },
    SecretLocations { markers: Vec<String> },
    SweepFiles { now: u64 },
    FormulaClock { database: String, row: String, now: Option<u64> },
    ArmOutbound { replies: Vec<Reply> },
    OutboundCounts,
    ReleaseOutbound,
    SeedQueueCredential { peer: EndpointId, hash: String },
}

async fn handle(State(app): State<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    if !crate::authorized(&app, &headers) || headers.contains_key(crate::PERSON) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Ok(command) = serde_json::from_slice::<Command>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    match tokio::task::spawn_blocking(move || execute(&app, command)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(error)) => (StatusCode::CONFLICT, Json(json!({"error": error.to_string()}))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn execute(app: &Arc<App>, command: Command) -> Result<Value> {
    let command = match command {
        Command::SweepFiles { now } => {
            validate_time(now)?;
            return Ok(crate::functions::h4_clock::sweep(app, now)?);
        }
        Command::FormulaClock { database, row, now } => {
            if let Some(now) = now {
                validate_time(now)?;
            }
            return crate::functions::h4_clock::refresh(app, &database, &row, now);
        }
        Command::ArmOutbound { replies } => {
            let counts = app.outbound.h4_record_outbound(replies)?;
            *COUNTERS.lock().unwrap() = Some((Arc::downgrade(app), Arc::clone(&counts)));
            return Ok(json!(counts.snapshot()));
        }
        Command::OutboundCounts | Command::ReleaseOutbound => {
            let guard = COUNTERS.lock().unwrap();
            let (_, counts) = guard
                .as_ref()
                .filter(|(owner, _)| Weak::ptr_eq(owner, &Arc::downgrade(app)))
                .context("outbound fixture has not been armed on this core")?;
            if matches!(command, Command::ReleaseOutbound) {
                counts.release();
            }
            return Ok(json!(counts.snapshot()));
        }
        Command::SecretLocations { markers } => return secret_locations(app, &markers),
        command => command,
    };
    let host = open(app)?;
    let profile = host.enrollment();
    let store = profile.h4_history_store();
    match command {
        Command::History { peer, route, after } => {
            profile.authorize(profile.member(peer)?, Direction::Send, &route_target(&route))?;
            Ok(serde_json::to_value(store.v2_chunk(&route, after, V2_FRAME_BYTES - 128)?)?)
        }
        Command::Deliver { peer, route, chunk } => {
            let peer = profile.member(peer)?;
            let target = route_target(&route);
            profile.authorize(peer, Direction::Receive, &target)?;
            if profile.committed(peer, &target, chunk.hash)? {
                return Ok(json!({"duplicate": true, "committed": false}));
            }
            store.stage_v2_chunk(peer, &chunk)?;
            let complete = chunk.continuation().offset == 0;
            if complete {
                profile.commit(peer, &target, &PageItem::Chunk(chunk.clone()), store)?;
                store.clear_v2_staged(peer, chunk.hash)?;
            }
            Ok(json!({"duplicate": false, "committed": complete}))
        }
        Command::Ack { peer, route, cursor } => {
            let peer = profile.member(peer)?;
            profile.authorize(peer, Direction::Send, &route_target(&route))?;
            Ok(json!(store.ack_v2_cursor(peer, &route, cursor)?))
        }
        Command::Cursor { peer, route } => {
            Ok(serde_json::to_value(store.v2_peer_cursor(profile.member(peer)?, &route)?)?)
        }
        Command::Routes => Ok(json!({
            "device": host.profile().device.id(),
            "streams": profile.h4_fixture_streams()?,
        })),
        Command::PolicyState { scope } => profile.h4_fixture_policy(&scope),
        Command::AddBoardsPolicy { project } => add_boards_policy(&host, project),
        Command::DecryptedMarkers { markers } => profile.h4_decrypted_markers(&markers),
        Command::SeedQueueCredential { peer, hash } => {
            ensure!(hex::decode(&hash).is_ok_and(|bytes| bytes.len() == 32), "invalid fixture key digest");
            let device = profile.member(peer)?;
            profile.with_active_policy(|state| {
                let (pin, workspace) = super::super::authority(state)?;
                ensure!(pin.device == host.profile().device.id().0 .0, "seed the fixture only on its authority");
                let (_, user) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
                app.store.write(|w| {
                    let member = super::super::peer_member(w, workspace, user)?;
                    w.insert(
                        Table::ApiKeys,
                        crate::functions::fields(json!({
                            "workspaceId": workspace,
                            "createdBy": member["_id"],
                            "label": "H4 inert queue agent",
                            "tokenHash": hash,
                            "perms": crate::access::Perms::ALL_EDIT,
                        })),
                    )?;
                    Ok(())
                })?;
                Ok(Value::Null)
            })
        }
        _ => unreachable!("handled before opening a sync profile"),
    }
}

fn add_boards_policy(host: &super::SyncHost, project: String) -> Result<Value> {
    let profile = host.enrollment();
    let device = &host.profile().device;
    let (entries, scope) = profile.with_active_policy(|state| {
        let (pin, workspace) = super::super::authority(state)?;
        ensure!(pin.device == device.id().0 .0, "fixture must add a policy on its authority");
        let (owner, _) = state.shared_principal(&device.id()).context("fixture authority lacks a principal")?;
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, workspace.into())?,
            place: Place::Project(TypedRowId::new(Table::Projects, project)?),
            feature: Feature::Boards,
            epoch: 1,
        };
        let address = v2_address(&scope);
        ensure!(!state.controls.policies.contains_key(&address), "fixture project already has a board policy");
        let at = now_ms();
        let following = state.follow_all(device, at);
        let mut entries = following.merges;
        let policy = ScopePolicy { address, epoch: scope.epoch, grants: [(owner, ScopeRight::Edit)].into() };
        entries.push(SignedEntry::sign_control(
            state.workspace,
            following.parents,
            at,
            &ControlRecord {
                predecessor: state.controls.head.context("fixture has no authority control")?,
                change: Control::SetPolicy { policy, cuts: vec![] },
            },
            device,
        ));
        Ok((entries, scope))
    })?;
    profile.retain_controls(&entries)?;
    profile.publish_keys(&scope)?;
    Ok(serde_json::to_value(scope)?)
}

fn validate_time(now: u64) -> Result<()> {
    ensure!((1_000_000_000_000..=4_000_000_000_000).contains(&now), "clock must be epoch milliseconds");
    Ok(())
}

fn route_target(route: &V2HistoryRoute) -> Target {
    Target::History(route.clone())
}

fn secret_locations(app: &App, markers: &[String]) -> Result<Value> {
    ensure!(!markers.is_empty() && markers.len() <= 16, "provide between 1 and 16 fixture markers");
    ensure!(markers.iter().all(|marker| (8..=512).contains(&marker.len())), "invalid fixture marker length");
    app.store.read(|r| {
        let mut result = Vec::new();
        for marker in markers {
            let form: bool = r.conn().query_row(
                "select exists(select 1 from databaseFormPublications where token = ?1 or tokenHash = ?1)",
                [marker],
                |row| row.get(0),
            )?;
            let sign_in: bool = r.conn().query_row(
                "select exists(select 1 from deviceSignIns where doc ->> '$.tokenIdentifier' = ?1)",
                [marker],
                |row| row.get(0),
            )?;
            let product: bool = r.conn().query_row(
                "select exists(select 1 from productCredentials where tokenId = ?1 or credential = ?1)",
                [marker],
                |row| row.get(0),
            )?;
            result
                .push(json!({"privateFormPublication": form, "localSignIn": sign_in, "privateProductValue": product}));
        }
        let mut statement = r.conn().prepare(
            "select integration, count(*) from productCredentials group by integration order by integration",
        )?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, u64>(1)?)))?;
        let credentials = rows.collect::<krnl_store::rusqlite::Result<std::collections::BTreeMap<_, _>>>()?;
        let local_sign_ins: u64 = r.conn().query_row("select count(*) from deviceSignIns", [], |row| row.get(0))?;
        Ok(json!({"markers": result, "privateProductCredentials": credentials, "localSignIns": local_sign_ins}))
    })
}
