mod common;

use common::{binding, obj, owner, token, user_of, Device};
use krnl_core::sync_types::{Change, Field, ImportOrigin, Operation, TypedRowId, WriteKind, FORMAT};
use krnl_core::{new_id, Table};
use krnl_identity::log::{replay, ImportPin};
use krnl_identity::{
    Asking, Bootstrap, Control, ControlRecord, Hash32, Pairing, Role, SignedEntry, UserKeys, WorkspaceId,
};
use krnl_store::sign_in::{bind, Binding, Via};
use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineRowV2};
use krnl_sync::invite::InviteLink;
use krnl_sync::profile::welcome_v2::{LocalWorkspace, Onboarding, WelcomeOnboarding, WelcomeV2};
use krnl_sync::profile::{now_ms, Profile};
use krnl_sync::store::SyncDb;
use serde_json::json;
use sha2::{Digest, Sha256};

fn with_onboarding<T>(device: &Device, run: impl FnOnce(WelcomeOnboarding<'_>) -> T) -> T {
    let db = SyncDb::open(&device.dir.join("sync.db"), &device.device.sync_database_key()).unwrap();
    run(WelcomeOnboarding::new(&device.store, &db, &device.device))
}

fn sha(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

struct Seed {
    manifest: BaselineManifestV2,
    page: BaselinePageV2,
    hash: Hash32,
}

impl Seed {
    fn new(authority: &Profile, user: &TypedRowId, origin: Option<ImportOrigin>) -> Self {
        let workspace = TypedRowId::new(
            Table::Workspaces,
            authority.store.write(|w| w.insert(Table::Workspaces, obj(json!({"name":"KRNL"})))).unwrap(),
        )
        .unwrap();
        let mut rows = vec![workspace.clone(), user.clone()];
        rows.sort();
        let rows = authority
            .store
            .read(|r| {
                rows.into_iter()
                    .map(|row| {
                        let kind = if row == workspace && origin.is_some() {
                            BaselineOriginV2::Imported
                        } else {
                            BaselineOriginV2::Legacy
                        };
                        Ok(r.baseline_row_v2(row, kind, |_| true)?.unwrap())
                    })
                    .collect()
            })
            .unwrap();
        let page = BaselinePageV2::new(0, rows);
        let manifest = BaselineManifestV2::new(workspace, origin, vec![page.digest(sha).unwrap()]);
        let hash = Hash32(manifest.digest(sha).unwrap());
        Self { manifest, page, hash }
    }

    fn install(&self, device: &Device) {
        with_onboarding(device, |onboarding| {
            onboarding.begin_baseline(&self.manifest, sha).unwrap();
            onboarding.install_baseline_page(&self.page, sha).unwrap();
        });
    }
}

fn append(authority: &Profile, workspace: WorkspaceId, log: &mut Vec<SignedEntry>, change: Control) {
    let state = replay(&workspace, log).unwrap();
    let at = now_ms();
    let following = state.follow_all(&authority.device, at);
    log.extend(following.merges);
    log.push(SignedEntry::sign_control(
        workspace,
        following.parents,
        at,
        &ControlRecord { predecessor: state.controls.head.unwrap_or(workspace.0), change },
        &authority.device,
    ));
}

fn bootstrap(
    authority: &Profile,
    log: &mut Vec<SignedEntry>,
    seed: &Seed,
    user: krnl_identity::UserId,
    row: &TypedRowId,
) {
    let workspace = authority.workspace().unwrap().unwrap();
    append(
        authority,
        workspace,
        log,
        Control::Bootstrap(Bootstrap {
            workspace_row: seed.manifest.workspace.id().to_owned(),
            origin: seed
                .manifest
                .import
                .as_ref()
                .map(|origin| ImportPin { archive_sha256: origin.archive_sha256, importer_plan: origin.importer_plan }),
            baseline: seed.hash,
            authority: authority.device.id(),
            protocol_floor: FORMAT,
        }),
    );
    append(authority, workspace, log, Control::BindPrincipal { user, user_row: row.id().to_owned() });
}

fn user_row(authority: &Profile) -> TypedRowId {
    TypedRowId::new(
        Table::Users,
        authority.store.write(|w| w.insert(Table::Users, obj(json!({"name":"Signed user"})))).unwrap(),
    )
    .unwrap()
}

struct JoinFixture {
    authority: Device,
    link: InviteLink,
    join: krnl_identity::Join,
    seed: Seed,
    log: Vec<SignedEntry>,
    welcome: WelcomeV2,
}

impl JoinFixture {
    fn new(new: &Device, import: Option<ImportOrigin>) -> Self {
        let authority = owner("v2-welcome-authority");
        let row = user_row(&authority);
        let seed = Seed::new(&authority, &row, import);
        let link = authority.invite(Role::Member, 60_000, None).unwrap();
        let (join, _) = new.join_request(&link, "new", "device").unwrap();
        let mut log = authority.admit(&join, &new.endpoint_id(), row.id()).unwrap().entries;
        bootstrap(&authority, &mut log, &seed, join.user.user, &row);
        let welcome = WelcomeV2::from_state(&replay(&link.workspace, &log).unwrap(), new.device.id()).unwrap();
        Self { authority, link, join, seed, log, welcome }
    }

    fn repin(&mut self, new: &Device, mut page: BaselinePageV2) {
        page.rows.sort_by(|a, b| a.row.cmp(&b.row));
        let manifest = BaselineManifestV2::new(
            self.seed.manifest.workspace.clone(),
            self.seed.manifest.import.clone(),
            vec![page.digest(sha).unwrap()],
        );
        self.seed = Seed { hash: Hash32(manifest.digest(sha).unwrap()), manifest, page };
        self.log.truncate(self.log.len() - 2);
        let row = self.welcome.user_row.clone();
        bootstrap(&self.authority, &mut self.log, &self.seed, self.join.user.user, &row);
        self.welcome =
            WelcomeV2::from_state(&replay(&self.link.workspace, &self.log).unwrap(), new.device.id()).unwrap();
    }

    fn accept(&self, new: &Device) -> anyhow::Result<Onboarding> {
        with_onboarding(new, |o| {
            o.accept_join_v2(&self.link, &self.join, &self.welcome, &self.log, LocalWorkspace::Empty)
        })
    }
}

#[test]
fn substituted_workspace_person_row_and_import_plan_are_refused_before_journaling() {
    let new = Device::new("v2-welcome-substitution");
    let fixture = JoinFixture::new(&new, Some(ImportOrigin { archive_sha256: [4; 32], importer_plan: 7 }));
    let original = &fixture.welcome;
    let mut changed = std::array::from_fn::<_, 5, _>(|_| original.clone());
    changed[0].workspace = WorkspaceId(Hash32([42; 32]));
    changed[1].user = user_of(&fixture.authority);
    changed[2].user_row = TypedRowId::new(Table::Users, new_id(Table::Users)).unwrap();
    changed[3].workspace_row = TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap();
    changed[4].origin = Some(ImportOrigin { archive_sha256: [4; 32], importer_plan: 8 });
    for bad in changed {
        assert!(with_onboarding(&new, |o| o.accept_join_v2(
            &fixture.link,
            &fixture.join,
            &bad,
            &fixture.log,
            LocalWorkspace::Empty
        ))
        .is_err());
        assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::NotStarted);
        assert_eq!(binding(&new), Binding::Unbound);
    }
    assert_eq!(fixture.accept(&new).unwrap(), Onboarding::CatchingUp);
}

fn baseline_column(field: &str, value: serde_json::Value) -> Operation {
    Operation {
        hlc: Operation::BASELINE_CLOCK,
        kind: WriteKind::Baseline,
        change: Change::Set { field: Field::Column(field.into()), value },
    }
}

#[test]
fn a_signed_welcome_cannot_install_a_restricted_row_or_nonportable_field() {
    for table in [Table::DatabaseForms, Table::Users] {
        let new = Device::new("v2-welcome-private-baseline");
        let mut f = JoinFixture::new(&new, None);
        let mut page = f.seed.page.clone();
        let private_row = if table == Table::Users {
            let user = page.rows.iter_mut().find(|row| row.row.table() == Table::Users).unwrap();
            user.operations.push(baseline_column("tokenIdentifier", json!("device-only")));
            user.row.clone()
        } else {
            let row = TypedRowId::new(table, new_id(table)).unwrap();
            page.rows.push(BaselineRowV2 {
                row: row.clone(),
                origin: BaselineOriginV2::Legacy,
                operations: vec![
                    baseline_column("_creationTime", json!(1.0)),
                    baseline_column("workspaceId", json!(f.welcome.workspace_row.id())),
                    baseline_column("tokenHash", json!("device-only")),
                ],
            });
            row
        };
        f.repin(&new, page);
        f.accept(&new).unwrap();
        with_onboarding(&new, |o| {
            o.begin_baseline(&f.seed.manifest, sha).unwrap();
            assert!(o.install_baseline_page(&f.seed.page, sha).is_err());
        });
        new.store
            .read(|r| {
                assert!(r.get(private_row.table(), private_row.id())?.is_none());
                assert!(r.get(Table::Workspaces, f.welcome.workspace_row.id())?.is_none());
                assert_eq!(r.baseline_progress_v2()?.unwrap().next_page, 0);
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn a_signed_baseline_with_a_wrong_typed_missing_or_deleted_parent_installs_no_rows() {
    for kind in ["foreign", "missing", "deleted"] {
        let new = Device::new("v2-welcome-typed-baseline");
        let mut f = JoinFixture::new(&new, None);
        let mut page = f.seed.page.clone();
        let parent = match kind {
            "foreign" => new_id(Table::Workspaces),
            "missing" => new_id(Table::Users),
            "deleted" => {
                let user = page.rows.iter_mut().find(|row| row.row.table() == Table::Users).unwrap();
                user.operations = vec![Operation {
                    change: Change::Delete,
                    hlc: Operation::BASELINE_CLOCK,
                    kind: WriteKind::Baseline,
                }];
                user.row.id().into()
            }
            _ => unreachable!(),
        };
        page.rows
            .iter_mut()
            .find(|row| row.row.table() == Table::Workspaces)
            .unwrap()
            .operations
            .push(baseline_column("createdBy", json!(parent)));
        f.repin(&new, page);
        f.accept(&new).unwrap();
        with_onboarding(&new, |o| {
            o.begin_baseline(&f.seed.manifest, sha).unwrap();
            assert!(o.install_baseline_page(&f.seed.page, sha).is_err());
        });
        assert!(new.store.read(|r| r.get(Table::Workspaces, f.welcome.workspace_row.id())).unwrap().is_none());
        assert!(new.store.read(|r| r.get(Table::Users, f.welcome.user_row.id())).unwrap().is_none());
    }
}

#[test]
fn a_verified_local_import_requires_both_the_digest_and_the_plan() {
    let new = Device::new("v2-welcome-import");
    let origin = ImportOrigin { archive_sha256: [4; 32], importer_plan: 7 };
    let fixture = JoinFixture::new(&new, Some(origin.clone()));
    let workspace = &fixture.welcome.workspace_row;
    let created = fixture.authority.store.read(|r| r.get(Table::Workspaces, workspace.id())).unwrap().unwrap()
        ["_creationTime"]
        .as_f64()
        .unwrap();
    new.store
        .write(|w| w.insert_moved(Table::Workspaces, workspace.id(), created, obj(json!({"name":"KRNL"}))))
        .unwrap();
    let different = ImportOrigin { importer_plan: 8, ..origin.clone() };
    let accept = |origin| {
        with_onboarding(&new, |o| {
            o.accept_join_v2(
                &fixture.link,
                &fixture.join,
                &fixture.welcome,
                &fixture.log,
                LocalWorkspace::VerifiedImport { row: workspace, origin },
            )
        })
    };
    assert!(accept(&different).is_err());
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::NotStarted);
    assert_eq!(accept(&origin).unwrap(), Onboarding::CatchingUp);
    let mut divergent = fixture.seed.page.clone();
    let user = divergent.rows.iter_mut().find(|row| row.row.table() == Table::Users).unwrap();
    user.operations.pop();
    with_onboarding(&new, |onboarding| {
        onboarding.begin_baseline(&fixture.seed.manifest, sha).unwrap();
        assert!(onboarding.install_baseline_page(&divergent, sha).is_err());
    });
    assert_eq!(new.store.read(|r| r.get(Table::Workspaces, workspace.id())).unwrap().unwrap()["name"], "KRNL");
    fixture.seed.install(&new);
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::Active);
    assert_eq!(binding(&new), Binding::Bound { user_id: fixture.welcome.user_row.id().into(), via: Via::Sync });
}

#[test]
fn a_manifest_with_a_different_import_origin_fails_before_installation() {
    let new = Device::new("v2-welcome-manifest-origin");
    let mut fixture = JoinFixture::new(&new, Some(ImportOrigin { archive_sha256: [4; 32], importer_plan: 7 }));
    // Resign the same digest with an internally inconsistent full origin.
    fixture.log.truncate(fixture.log.len() - 2);
    let mut inconsistent = fixture.seed.manifest.clone();
    inconsistent.import.as_mut().unwrap().importer_plan += 1;
    let row = fixture.welcome.user_row.clone();
    bootstrap(
        &fixture.authority,
        &mut fixture.log,
        &Seed { manifest: inconsistent, page: fixture.seed.page.clone(), hash: fixture.seed.hash },
        fixture.join.user.user,
        &row,
    );
    fixture.welcome =
        WelcomeV2::from_state(&replay(&fixture.link.workspace, &fixture.log).unwrap(), new.device.id()).unwrap();
    fixture.accept(&new).unwrap();
    with_onboarding(&new, |o| assert!(o.begin_baseline(&fixture.seed.manifest, sha).is_err()));
    assert!(new.store.read(|r| r.baseline_progress_v2()).unwrap().is_none());
}

#[test]
fn a_verified_enrollment_resumes_without_the_join_or_pairing_session() {
    let mut new = Device::new("v2-welcome-resume-journal");
    let fixture = JoinFixture::new(&new, None);
    for persisted in [1, fixture.log.len()] {
        let db = SyncDb::open(&new.dir.join("sync.db"), &new.device.sync_database_key()).unwrap();
        db.kv_set(
            "onboarding/2",
            &serde_json::to_vec(&json!({
                "pin": fixture.welcome,
                "log_complete": false,
                "enrollment": fixture.log,
            }))
            .unwrap(),
        )
        .unwrap();
        for signed in &fixture.log[..persisted] {
            db.add_entry(signed).unwrap();
        }
        drop(db);
        new.close();
        new.reopen();
        assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::CatchingUp);
    }
}

#[test]
fn duplicate_signed_bindings_cannot_substitute_the_app_row() {
    let new = Device::new("v2-welcome-duplicate");
    let mut f = JoinFixture::new(&new, None);
    let other_row = new_id(Table::Users);
    append(
        &f.authority,
        f.link.workspace,
        &mut f.log,
        Control::BindPrincipal { user: f.join.user.user, user_row: other_row.clone() },
    );
    let refusal = f.log.last().unwrap().hash();
    let replayed = replay(&f.link.workspace, &f.log).unwrap();
    assert!(replayed.refused.iter().any(|(hash, _)| *hash == refusal));
    f.welcome.user_row = TypedRowId::new(Table::Users, other_row).unwrap();
    assert!(f.accept(&new).is_err());
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::NotStarted);
}

#[test]
fn restart_before_and_after_row_arrival_and_activation_is_idempotent() {
    let mut new = Device::new("v2-welcome-restart");
    let fixture = JoinFixture::new(&new, None);
    let db = SyncDb::open(&new.dir.join("sync.db"), &new.device.sync_database_key()).unwrap();
    db.kv_set(
        "onboarding/2",
        &serde_json::to_vec(&json!({
            "pin": fixture.welcome, "log_complete": false
        }))
        .unwrap(),
    )
    .unwrap();
    db.add_entry(&fixture.log[0]).unwrap();
    drop(db);
    new.close();
    new.reopen();
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::AwaitingLog);
    assert_eq!(with_onboarding(&new, |o| o.pending_welcome()).unwrap(), Some(fixture.welcome.clone()));
    let local = new_id(Table::Users);
    new.store.write(|w| bind(w, &token(&new), &local, Via::Ensure)).unwrap();
    assert_eq!(fixture.accept(&new).unwrap(), Onboarding::CatchingUp);
    assert!(new.store.read(|r| r.sync_capture_device_v2()).unwrap().is_none());
    new.close();
    new.reopen();
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::CatchingUp);
    assert_eq!(binding(&new), Binding::Bound { user_id: local, via: Via::Ensure });
    fixture.seed.install(&new);
    new.close();
    new.reopen();
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::Active);
    assert_eq!(binding(&new), Binding::Bound { user_id: fixture.welcome.user_row.id().into(), via: Via::Sync });
    assert_eq!(new.store.read(|r| r.sync_capture_device_v2()).unwrap(), Some(new.device.id().0 .0));
    new.close();
    new.reopen();
    assert_eq!(fixture.accept(&new).unwrap(), Onboarding::Active);
    assert_eq!(with_onboarding(&new, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::Active);
}

#[test]
fn an_explicit_conflict_and_a_retained_removal_win_over_welcome_replay() {
    let new = Device::new("v2-welcome-conflict");
    let fixture = JoinFixture::new(&new, None);
    fixture.accept(&new).unwrap();
    fixture.seed.install(&new);
    let chosen = new_id(Table::Users);
    new.store.write(|w| bind(w, &token(&new), &chosen, Via::Import)).unwrap();
    assert!(fixture.accept(&new).is_err());
    assert_eq!(binding(&new), Binding::Bound { user_id: chosen, via: Via::Import });
    assert!(new.store.read(|r| r.sync_capture_device_v2()).unwrap().is_none());

    let mut replay_log = fixture.log.clone();
    let state = replay(&fixture.link.workspace, &replay_log).unwrap();
    replay_log.push(SignedEntry::sign(
        Some(fixture.link.workspace),
        state.heads,
        now_ms(),
        &krnl_identity::Body::RemoveDevice { device: new.device.id(), cuts: Default::default() },
        &fixture.authority.device,
    ));
    let removal = replay_log.last().unwrap();
    assert!(replay(&fixture.link.workspace, &replay_log).unwrap().live_device(&new.device.id()).is_none());
    let db = SyncDb::open(&new.dir.join("sync.db"), &new.device.sync_database_key()).unwrap();
    db.add_entry(removal).unwrap();
    assert!(fixture.accept(&new).unwrap_err().to_string().contains("no live signed principal binding"));
    assert!(with_onboarding(&new, |o| o.resume_onboarding_v2()).is_err());
}

#[test]
fn pairing_and_words_recovery_use_the_same_signed_row() {
    let authority = owner("v2-welcome-pair-owner");
    let phone = Device::new("v2-welcome-phone");
    let user = user_of(&authority);
    let mut pairing = Pairing::new(user, authority.device.id(), now_ms(), 60_000);
    let offer = pairing.offer().clone();
    let (mut asking, request) = Asking::new(offer, phone.pairing_card(user, "phone").unwrap());
    let challenge = pairing.receive(&request, now_ms()).unwrap();
    let (answer, _) = asking.answer(challenge.challenge()).unwrap();
    let mut pending = challenge.reveal(&answer).unwrap();
    let (approval, v1) = authority.approve_pairing(&mut pending).unwrap();
    let workspace = authority.workspace().unwrap().unwrap();
    let row = user_row(&authority);
    let seed = Seed::new(&authority, &row, None);
    let mut log = v1.entries;
    bootstrap(&authority, &mut log, &seed, user, &row);
    let welcome = WelcomeV2::from_state(&replay(&workspace, &log).unwrap(), phone.device.id()).unwrap();
    assert_eq!(
        with_onboarding(&phone, |o| o.accept_pair_v2(&asking, &approval, &welcome, &log, LocalWorkspace::Empty))
            .unwrap(),
        Onboarding::CatchingUp
    );
    seed.install(&phone);
    assert_eq!(with_onboarding(&phone, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::Active);

    let recovered = Device::new("v2-welcome-recovered");
    let words = authority.pending_words().unwrap().unwrap();
    let keys = UserKeys::from_words(&words);
    assert_eq!(keys.id(), user);
    let state = replay(&workspace, &log).unwrap();
    let card = recovered.pairing_card(user, "recovered").unwrap();
    log.extend(krnl_identity::pairing::recover(&state, &keys, card, now_ms()).unwrap());
    let welcome = WelcomeV2::from_state(&replay(&workspace, &log).unwrap(), recovered.device.id()).unwrap();
    assert_eq!(
        with_onboarding(&recovered, |o| o.accept_recovery_v2(workspace, user, &welcome, &log, LocalWorkspace::Empty))
            .unwrap(),
        Onboarding::CatchingUp
    );
    seed.install(&recovered);
    assert_eq!(with_onboarding(&recovered, |o| o.resume_onboarding_v2()).unwrap(), Onboarding::Active);
    assert_eq!(binding(&recovered), binding(&phone));
}
