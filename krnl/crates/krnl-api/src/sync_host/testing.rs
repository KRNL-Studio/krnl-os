//! Fixture enrollment for isolated test-identity cores.

#[cfg(test)]
use std::future::Future;
#[cfg(feature = "test-identities")]
use std::path::PathBuf;
#[cfg(test)]
use std::pin::Pin;

use anyhow::{ensure, Context, Result};
use axum::extract::State as HttpState;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{routing::post, Json, Router};
use iroh::EndpointAddr;
#[cfg(test)]
use iroh::EndpointId;
use krnl_core::sync_types::{Scope, TypedRowId, FORMAT};
use krnl_core::Table;
use krnl_identity::{replay, Bootstrap, Control, ControlRecord, Hash32, Join, Role, ScopePolicy, ScopeRight};
use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2};
use krnl_sync::invite::InviteLink;
#[cfg(test)]
use krnl_sync::net::framing::{AdmissionChannel, AdmissionKind, V2Admission};
use krnl_sync::profile::now_ms;
use krnl_sync::profile::welcome_v2::{common_baseline_row, LocalWorkspace, Onboarding, WelcomeV2};
use krnl_sync::scope::v2_address;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{Arc, Net, SyncHost};
use crate::{functions::fields, App};

#[cfg(feature = "test-identities")]
#[path = "h4_fixtures.rs"]
mod h4_fixtures;

pub(crate) fn router() -> Router<Arc<App>> {
    let router = Router::new().route("/api/test/sync", post(handle));
    #[cfg(feature = "test-identities")]
    let router = router.merge(h4_fixtures::router());
    router
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum TestSync {
    Invite { workspace: String },
    Join { invite: String },
    Enroll { workspace: String, project: String, join: Join },
    Install { invite: String, join: Join, enrollment: Box<Enrollment> },
    Start,
    Stop,
    Seal,
    Pull { peer: EndpointAddr },
    FetchAttachment { peer: EndpointAddr, storage: String },
}

async fn handle(HttpState(app): HttpState<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    if !crate::authorized(&app, &headers) || headers.contains_key(crate::PERSON) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let command = match serde_json::from_slice::<TestSync>(&body) {
        Ok(command) => command,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    // The launch token is private to this process. Only the fixture's own API can set up its sync
    // root or return its test welcome. Never fall back to the side-by-side impersonation header.
    let result = run(app, command).await;
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => {
            tracing::warn!("test sync control failed: {error:#}");
            (StatusCode::CONFLICT, Json(json!({"error": error.to_string()}))).into_response()
        }
    }
}

async fn run(app: Arc<App>, command: TestSync) -> Result<Value> {
    let host = {
        let app = app.clone();
        tokio::task::spawn_blocking(move || open(&app)).await??
    };
    match command {
        TestSync::Start => Ok(serde_json::to_value(host.start_local_admission(Net::loopback()).await?)?),
        TestSync::Stop => {
            host.stop().await?;
            Ok(Value::Null)
        }
        TestSync::Pull { peer } => {
            let progress = host.pull_next(peer).await?;
            Ok(json!({"committed": progress.committed, "more": progress.more}))
        }
        TestSync::FetchAttachment { peer, storage } => {
            let storage = TypedRowId::new(Table::Storage, storage)?;
            Ok(json!({"complete": host.pull_attachment(peer, storage).await?}))
        }
        command => {
            tokio::task::spawn_blocking(move || -> Result<Value> {
                match command {
                    TestSync::Invite { workspace } => {
                        let invite = invite(&host, &workspace)?;
                        Ok(json!(invite.encode().as_str()))
                    }
                    TestSync::Join { invite } => {
                        let invite = InviteLink::parse(&invite)?;
                        Ok(serde_json::to_value(join(&host, &invite)?)?)
                    }
                    TestSync::Enroll { workspace, project, join } => {
                        Ok(serde_json::to_value(enroll(&host, &workspace, &project, &join)?)?)
                    }
                    TestSync::Install { invite, join, enrollment } => {
                        install(&host, &InviteLink::parse(&invite)?, &join, &enrollment)?;
                        Ok(Value::Null)
                    }
                    TestSync::Seal => {
                        const LIMIT: usize = 512;
                        let mut sealed = 0;
                        for _ in 0..LIMIT {
                            let Some(count) = host.seal_next()? else {
                                return Ok(json!({"sealed": sealed, "idle": true}));
                            };
                            sealed += count;
                        }
                        Ok(json!({"sealed": sealed, "idle": false}))
                    }
                    _ => unreachable!("async test command already handled"),
                }
            })
            .await?
        }
    }
}

fn open(app: &Arc<App>) -> Result<Arc<SyncHost>> {
    let mut running = app.test_sync.lock().unwrap();
    if let Some(host) = running.as_ref() {
        return Ok(host.clone());
    }
    let host = SyncHost::prepare(app)?;
    *running = Some(host.clone());
    Ok(host)
}

#[cfg(feature = "test-identities")]
pub(crate) fn profile_root(store: &krnl_store::Store) -> Result<(PathBuf, krnl_identity::DeviceRoot)> {
    use krnl_identity::DeviceRoot;
    let root = store.write(|w| {
        use krnl_store::rusqlite::OptionalExtension;
        let key = "test:sync-root";
        let previous = w
            .conn()
            .query_row("select value from meta where key = ?1", [key], |row| row.get::<_, String>(0))
            .optional()?;
        if let Some(previous) = previous {
            let mut bytes = [0; 32];
            hex::decode_to_slice(previous, &mut bytes)?;
            return Ok(DeviceRoot::from_bytes(bytes));
        }
        let root = DeviceRoot::generate();
        w.conn()
            .execute("insert into meta (key, value) values (?1, ?2)", (key, hex::encode(root.to_bytes().as_ref())))?;
        Ok(root)
    })?;
    let dir = store.path().parent().context("profile database has no parent")?.join("test-sync");
    Ok((dir, root))
}

#[cfg(test)]
pub(super) struct NoAdmission;
#[cfg(test)]
impl V2Admission for NoAdmission {
    fn serve<'a>(
        &'a self,
        _: AdmissionKind,
        _: EndpointId,
        _: &'a mut AdmissionChannel,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async { anyhow::bail!("test enrollment uses the isolated local fixture control") })
    }
}

pub(super) fn invite(host: &SyncHost, workspace: &str) -> Result<InviteLink> {
    let profile = host.profile();
    profile.create_workspace("Harness", "Core A", "A", None, Some(workspace))?;
    profile.invite(Role::Member, 120_000, None)
}

pub(super) fn join(host: &SyncHost, invite: &InviteLink) -> Result<Join> {
    Ok(host.profile().join_request(invite, "Core B", "B")?.0)
}

#[derive(Serialize, Deserialize)]
pub(super) struct Enrollment {
    pin: WelcomeV2,
    entries: Vec<krnl_identity::SignedEntry>,
    manifest: BaselineManifestV2,
    page: BaselinePageV2,
    // H1's synthetic fixtures preserve app member IDs out of band. Only the signed,
    // common descriptor page goes through the protocol's baseline installer.
    members: Vec<(String, String)>,
}

fn sha(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(super) fn enroll(host: &SyncHost, workspace: &str, project: &str, join: &Join) -> Result<Enrollment> {
    let app = host.app.upgrade().context("test App closed")?;
    let profile = host.profile();
    profile.check_join(join, &join.device.card.endpoint)?;
    let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
    let project = TypedRowId::new(Table::Projects, project.to_owned())?;
    let ctx = crate::rpc::Ctx::new(&app, &app.identity);
    let (a_user, b_user, members) = profile.store.write(|w| {
        let a_user = ctx.user(w)?.context("test owner has not signed in")?;
        let a_member = crate::access::require_member(&ctx, w, workspace.id())?;
        ensure!(crate::access::is_admin(&a_member), "test owner must be an administrator");
        let project = w.get(Table::Projects, project.id())?.context("test project is missing")?;
        ensure!(
            crate::functions::str_of(&project, "workspaceId") == workspace.id(),
            "test project has another workspace"
        );
        let b_user = w.insert(Table::Users, fields(json!({"name":"Core B"})))?;
        let member = w.insert(
            Table::Members,
            fields(json!({
                "workspaceId": workspace.id(), "userId": b_user, "name":"Core B", "kind":"human", "role":"member"
            })),
        )?;
        let a_user = crate::functions::str_of(&a_user, "_id").to_owned();
        let members =
            vec![(crate::functions::str_of(&a_member, "_id").to_owned(), a_user.clone()), (member, b_user.clone())];
        Ok((a_user, b_user, members))
    })?;
    let state = profile.state()?;
    let a = state.live_device(&profile.device.id()).context("test owner's device is missing")?.0.card.user;
    let b = join.user.user;
    let mut entries = profile.admit(join, &join.device.card.endpoint, &b_user)?.entries;
    let (head, page) = profile.store.read(|r| {
        let mut typed = vec![
            workspace.clone(),
            TypedRowId::new(Table::Users, a_user.clone())?,
            TypedRowId::new(Table::Users, b_user.clone())?,
        ];
        typed.sort();
        let rows = typed
            .into_iter()
            .map(|row| common_baseline_row(r, row, BaselineOriginV2::Legacy)?.context("missing test common row"))
            .collect::<Result<Vec<_>>>()?;
        Ok((r.baseline_legacy_head_v2()?, BaselinePageV2::new(0, rows)))
    })?;
    let manifest = BaselineManifestV2::new(workspace.clone(), None, vec![page.digest(sha)?]);
    let mut controls = vec![
        Control::Bootstrap(Bootstrap {
            workspace_row: workspace.id().into(),
            origin: None,
            baseline: Hash32(manifest.digest(sha)?),
            authority: profile.device.id(),
            protocol_floor: FORMAT,
        }),
        Control::BindPrincipal { user: a, user_row: a_user },
        Control::BindPrincipal { user: b, user_row: b_user },
    ];
    use krnl_core::sync_types::{Feature, Place};
    let mut scopes = [
        (Place::Workspace, Feature::Workspace),
        (Place::Workspace, Feature::Chat),
        (Place::Project(project.clone()), Feature::Workspace),
        (Place::Project(project.clone()), Feature::Issues),
        (Place::Project(project.clone()), Feature::Chat),
        (Place::Project(project.clone()), Feature::Docs),
    ]
    .map(|(place, feature)| Scope { workspace: workspace.clone(), place, feature, epoch: 1 })
    .to_vec();
    let restricted = profile.store.read(|read| {
        let mut folders = Vec::new();
        for row in read.baseline_workspace_rows_v2(&workspace)?.into_iter().filter(|row| row.table() == Table::Folders)
        {
            if read
                .get(Table::Folders, row.id())?
                .is_some_and(|folder| folder.get("restrictedTo").is_some_and(|audience| !audience.is_null()))
            {
                folders.push(row);
            }
        }
        Ok(folders)
    })?;
    if !restricted.is_empty() {
        scopes.push(Scope {
            workspace: workspace.clone(),
            place: Place::Project(project),
            feature: Feature::Boards,
            epoch: 1,
        });
    }
    for folder in restricted {
        scopes.extend(
            [Feature::Workspace, Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards].into_iter().map(
                |feature| Scope {
                    workspace: workspace.clone(),
                    place: Place::RestrictedFolder(folder.clone()),
                    feature,
                    epoch: 1,
                },
            ),
        );
    }
    controls.extend(scopes.iter().map(|scope| Control::SetPolicy {
        policy: ScopePolicy {
            address: v2_address(scope),
            epoch: scope.epoch,
            grants: if matches!(scope.feature, Feature::Chat | Feature::Boards)
                || matches!(scope.place, Place::RestrictedFolder(_))
            {
                [(a, ScopeRight::Edit)].into()
            } else {
                [(a, ScopeRight::Edit), (b, ScopeRight::Edit)].into()
            },
        },
        cuts: vec![],
    }));
    for change in controls {
        let state = replay(&state.workspace, &entries)?;
        let at = now_ms();
        let following = state.follow_all(&profile.device, at);
        entries.extend(following.merges);
        entries.push(krnl_identity::SignedEntry::sign_control(
            state.workspace,
            following.parents,
            at,
            &ControlRecord { predecessor: state.controls.head.unwrap_or(state.workspace.0), change },
            &profile.device,
        ));
    }
    let sync = host.enrollment();
    sync.enable_source(state.workspace, &entries, &manifest, std::slice::from_ref(&page), head)?;
    for scope in &scopes {
        sync.publish_keys(scope)?;
    }
    while sync.seal_outbox()?.is_some() {}
    let entries = profile.entries()?;
    let state = replay(&state.workspace, &entries)?;
    let pin = WelcomeV2::from_state(&state, join.device.card.device)?;
    Ok(Enrollment { pin, entries, manifest, page, members })
}

pub(super) fn install(host: &SyncHost, invite: &InviteLink, join: &Join, enrollment: &Enrollment) -> Result<()> {
    let sync = host.enrollment();
    ensure!(
        sync.accept_onboarding(|o| {
            o.accept_join_v2(invite, join, &enrollment.pin, &enrollment.entries, LocalWorkspace::Empty)
        })? == Onboarding::CatchingUp,
        "test welcome already installed or missing controls"
    );
    sync.accept_onboarding(|o| {
        o.begin_baseline(&enrollment.manifest, sha)?;
        o.install_baseline_page(&enrollment.page, sha)?;
        o.resume_onboarding_v2()
    })?;
    let state = replay(&enrollment.pin.workspace, &enrollment.entries)?;
    host.profile.store.write(|w| {
        w.project_locally(|w| {
            for (member, user) in &enrollment.members {
                let principal = super::signed_user(&state, user)?;
                let role = super::role_name(state.member(&principal).context("missing fixture member")?.role);
                let row = w.get(Table::Users, user)?.context("fixture user is absent")?;
                w.insert_moved(
                    Table::Members,
                    member,
                    now_ms() as f64,
                    fields(json!({
                        "workspaceId": enrollment.pin.workspace_row.id(),
                        "userId": user, "name": row["name"], "kind": "human", "role": role,
                    })),
                )?;
            }
            Ok(())
        })
    })?;
    ensure!(sync.recover()? == Onboarding::Active, "test replica could not activate");
    Ok(())
}
