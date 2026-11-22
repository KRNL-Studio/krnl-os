use std::collections::BTreeMap;

use krnl_core::sync_types::{
    Change, Feature, Field, Operation, Place, Placement, RowMutation, RowOrigin, Scope, TransactionId, TypedRowId,
    WriteKind, FORMAT,
};
use krnl_core::{new_id, Hlc, Table};
use krnl_identity::log::testkit::{new_device, person, Log, Person};
use krnl_identity::log::Cut;
use krnl_identity::{
    AuthorityEpoch, Body, Bootstrap, Control, ControlRecord, CutStream, Entry, Hash32, ScopeCut, ScopePolicy,
    ScopeRight, SignedCard, SignedEntry, State,
};
use krnl_sync::cut_proof::{eligibility, Eligibility};
use krnl_sync::scope::{v2_address, v2_stream};
use krnl_sync::seal::{V2Batch, V2BatchHeader, V2BatchKey, V2Refusal};
use krnl_sync::store::{SyncDb, V2Head, V2HistoryRoute};
use serde_json::json;

struct Fixture {
    owner: Person,
    guest: Person,
    log: Log,
    scope: Scope,
    control: Hash32,
}

impl Fixture {
    fn new(guest_right: ScopeRight) -> Self {
        let owner = person("Owner");
        let guest = person("Guest");
        let log = Log::new(&owner);
        let scope = Scope {
            workspace: typed(Table::Workspaces),
            place: Place::Project(typed(Table::Projects)),
            feature: Feature::Docs,
            epoch: 1,
        };
        let mut fixture = Self { owner, guest, log, scope, control: Hash32([0; 32]) };
        fixture.control = fixture.log.ws.0;
        fixture.control(Control::Bootstrap(Bootstrap {
            workspace_row: fixture.scope.workspace.id().into(),
            origin: None,
            baseline: Hash32([6; 32]),
            authority: fixture.owner.device.id(),
            protocol_floor: FORMAT,
        }));
        let heads = fixture.log.state().heads;
        fixture.log.admit_after(heads, 2000, &fixture.owner, &fixture.guest, krnl_identity::Role::Guest);
        for user in [fixture.owner.keys.id(), fixture.guest.keys.id()] {
            fixture.control(Control::BindPrincipal { user, user_row: new_id(Table::Users) });
        }
        fixture.policy(guest_right, Vec::new());
        fixture
    }

    fn control(&mut self, change: Control) {
        let signed = SignedEntry::sign_control(
            self.log.ws,
            self.log.state().heads,
            5_000,
            &ControlRecord { predecessor: self.control, change },
            &self.owner.device,
        );
        self.control = signed.hash();
        self.log.entries.push(signed);
    }

    fn policy(&mut self, guest: ScopeRight, cuts: Vec<ScopeCut>) {
        let policy = ScopePolicy {
            address: v2_address(&self.scope),
            epoch: self.scope.epoch,
            grants: BTreeMap::from([(self.owner.keys.id(), ScopeRight::Edit), (self.guest.keys.id(), guest)]),
        };
        self.control(Control::SetPolicy { policy, cuts });
    }

    fn opened(&self) -> BTreeMap<Hash32, Entry> {
        self.log.entries.iter().map(|entry| (entry.hash(), entry.open().unwrap())).collect()
    }

    fn key(&self) -> V2BatchKey {
        V2BatchKey::new(self.scope.clone(), &[5; 32]).unwrap()
    }

    fn batch(&self, author: &Person, seq: u64, previous: Option<Hash32>, payload: &[RowMutation]) -> V2Batch {
        let key = self.key();
        V2Batch::seal(
            V2BatchHeader {
                format: FORMAT,
                workspace: self.log.ws,
                scope: self.scope.clone(),
                author: author.device.id(),
                sequence: seq,
                previous,
                key: key.id(),
                frontier: self.log.state().heads,
                salt: [0; 32],
            },
            payload,
            &key,
            &author.device,
        )
        .unwrap()
    }

    fn edit(&self, author: &Person, table: Table) -> RowMutation {
        let clock = self.log.state().devices[&author.device.id()].card.clock;
        RowMutation {
            transaction: TransactionId([1; 16]),
            row: typed(table),
            origin: RowOrigin::LegacyBaseline { manifest: [6; 32] },
            placement: Placement { before: Some(self.scope.clone()), after: Some(self.scope.clone()) },
            operations: vec![Operation {
                kind: WriteKind::User,
                hlc: Hlc { millis: 24, counter: 0, device: clock },
                change: Change::Set { field: Field::Column("name".into()), value: json!("new value") },
            }],
        }
    }
}

fn typed(table: Table) -> TypedRowId {
    TypedRowId::new(table, new_id(table)).unwrap()
}

fn db() -> SyncDb {
    SyncDb::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap()
}

fn open(batch: &V2Batch, fixture: &Fixture, now: &State, db: &SyncDb) -> Result<usize, V2Refusal> {
    batch
        .authenticate(now, &fixture.opened())?
        .open(now, &fixture.opened(), db, |_, _| Some(fixture.key()))
        .map(|opened| opened.mutations.len())
}

#[test]
fn signed_view_frontier_cannot_be_promoted_retroactively() {
    let mut fixture = Fixture::new(ScopeRight::View);
    let edit = fixture.edit(&fixture.guest, Table::Databases);
    let old = fixture.batch(&fixture.guest, 1, None, std::slice::from_ref(&edit));
    fixture.policy(ScopeRight::Edit, vec![]);
    let now = fixture.log.state();
    let db = db();
    assert!(matches!(open(&old, &fixture, &now, &db), Err(V2Refusal::Rejected(_))));
    let new = fixture.batch(&fixture.guest, 1, None, &[edit]);
    assert_eq!(open(&new, &fixture, &now, &db).unwrap(), 1);
}

#[test]
fn downgrade_admits_the_exact_historical_cut_after_its_proof_and_refuses_stale_suffix() {
    let mut fixture = Fixture::new(ScopeRight::Edit);
    let payload = [fixture.edit(&fixture.guest, Table::Databases)];
    let first = fixture.batch(&fixture.guest, 1, None, &payload);
    let earlier = fixture.log.state();
    let verified = first.authenticate(&earlier, &fixture.opened()).unwrap();
    let link = verified.link();
    let stream = verified.stream();
    let stale = fixture.batch(&fixture.guest, 2, Some(link.hash), &payload);
    let cut = ScopeCut {
        stream: CutStream { address: v2_address(&fixture.scope), epoch: 1, device: fixture.guest.device.id() },
        sequence: 1,
        head: link.hash,
    };
    fixture.scope.epoch = 2;
    fixture.policy(ScopeRight::View, vec![cut]);
    let now = fixture.log.state();
    let db = db();
    assert!(matches!(
        first.authenticate(&now, &fixture.opened()).unwrap().open(&now, &fixture.opened(), &db, |_, _| None),
        Err(V2Refusal::WaitingProof(_))
    ));
    let mut old_scope = fixture.scope.clone();
    old_scope.epoch = 1;
    db.keep_v2_history(&V2HistoryRoute::Batch(stream.clone()), link.hash, &first.ciphertext, Some(link)).unwrap();
    let anchor = V2Head::from_cut(1, link.hash).unwrap();
    db.begin_v2_proof(&stream, anchor.proof_id(), anchor).unwrap();
    db.commit_v2_proof_page(&stream, anchor.proof_id(), anchor, &[link]).unwrap();
    let opened = first
        .authenticate(&now, &fixture.opened())
        .unwrap()
        .open(&now, &fixture.opened(), &db, |_, _| Some(V2BatchKey::new(old_scope, &[5; 32]).unwrap()))
        .unwrap();
    assert_eq!(opened.provenance.batch_hash, link.hash.0);
    assert!(matches!(
        stale
            .authenticate(&now, &fixture.opened())
            .unwrap()
            .open(&now, &fixture.opened(), &db, |_, _| { panic!("stale suffix must be refused before key lookup") }),
        Err(V2Refusal::Rejected(_))
    ));
}

#[test]
fn losing_edit_requires_cuts_for_old_epochs_and_regrant_keeps_them_fenced() {
    let mut f = Fixture::new(ScopeRight::Edit);
    let payload = [f.edit(&f.guest, Table::Databases)];
    let stale = f.batch(&f.guest, 1, None, &payload);
    let verified = stale.authenticate(&f.log.state(), &f.opened()).unwrap();
    let (old, link) = (verified.stream(), verified.link());
    f.scope.epoch = 2;
    f.policy(ScopeRight::Edit, vec![]);
    let before_loss = f.control;
    f.scope.epoch = 3;
    let cut = |epoch| ScopeCut {
        stream: CutStream { address: v2_address(&old.scope), epoch, device: old.author },
        sequence: 0,
        head: Hash32([0; 32]),
    };
    f.policy(ScopeRight::View, vec![cut(2)]);
    assert_eq!(f.log.state().controls.head, Some(before_loss));
    f.control = before_loss;
    f.policy(ScopeRight::View, vec![cut(1), cut(2)]);
    f.policy(ScopeRight::Edit, vec![]);
    let db = db();
    for _ in 0..2 {
        let now = f.log.state();
        assert_eq!(now.controls.head, Some(f.control));
        assert_eq!(eligibility(&db, &now, &old, link).unwrap(), Eligibility::OutsideCut);
        let next = f.batch(&f.guest, 1, None, &[f.edit(&f.guest, Table::Databases)]);
        assert_eq!(open(&next, &f, &now, &db).unwrap(), 1);
        f.log.entries.reverse();
    }
}

#[test]
fn a_later_self_leave_cannot_expand_an_earlier_device_cut() {
    let mut f = Fixture::new(ScopeRight::Edit);
    let spare = new_device();
    let card = SignedCard::new(&spare, f.guest.keys.id(), "Spare");
    f.log.add(&f.guest, Body::EnrolDevice { device: card });
    let stale = f.batch(&f.guest, 1, None, &[f.edit(&f.guest, Table::Databases)]);
    let verified = stale.authenticate(&f.log.state(), &f.opened()).unwrap();
    let (stream, link) = (verified.stream(), verified.link());
    let cut = |seq, head| Cut { device: stream.author, stream: v2_stream(&stream.scope), seq, head };
    f.log.add(&f.owner, Body::RemoveDevice { device: stream.author, cuts: vec![cut(0, Hash32([0; 32]))] });
    f.log.write_with(
        &spare,
        f.log.state().heads,
        8_000,
        Body::Remove { user: f.guest.keys.id(), cuts: vec![cut(1, link.hash)] },
    );
    let db = db();
    db.keep_v2_history(&V2HistoryRoute::Batch(stream.clone()), link.hash, &stale.ciphertext, Some(link)).unwrap();
    let branch = V2Head::from_cut(1, link.hash).unwrap();
    let id = branch.proof_id();
    db.begin_v2_proof(&stream, id, branch).unwrap();
    db.commit_v2_proof_page(&stream, id, branch, &[link]).unwrap();
    for _ in 0..2 {
        let now = f.log.state();
        assert!(now.member(&f.guest.keys.id()).is_none());
        assert_eq!(eligibility(&db, &now, &stream, link).unwrap(), Eligibility::OutsideCut);
        f.log.entries.reverse();
    }
}

#[test]
fn missing_frontier_resumes_and_unknown_required_format_blocks() {
    let mut fixture = Fixture::new(ScopeRight::Edit);
    let payload = [fixture.edit(&fixture.owner, Table::Databases)];
    let batch = fixture.batch(&fixture.owner, 1, None, &payload);
    let now = fixture.log.state();
    let mut partial = fixture.opened();
    partial.remove(&fixture.control);
    assert!(matches!(batch.authenticate(&now, &partial), Err(V2Refusal::WaitingFrontier)));
    assert!(batch.authenticate(&now, &fixture.opened()).is_ok());

    let mut boot = fixture.log.entries[1].open().unwrap().control.unwrap();
    let Control::Bootstrap(ref mut pin) = boot.change else { unreachable!() };
    pin.protocol_floor = FORMAT + 1;
    fixture.log.entries.truncate(1);
    fixture.log.entries.push(SignedEntry::sign_control(
        fixture.log.ws,
        vec![fixture.log.ws.0],
        1,
        &boot,
        &fixture.owner.device,
    ));
    assert!(matches!(batch.authenticate(&fixture.log.state(), &fixture.opened()), Err(V2Refusal::UpgradeRequired)));
}

#[test]
fn tampered_ciphertext_and_wrong_scope_key_are_refused() {
    let fixture = Fixture::new(ScopeRight::Edit);
    let edit = fixture.edit(&fixture.owner, Table::Databases);
    let batch = fixture.batch(&fixture.owner, 1, None, &[edit]);
    let now = fixture.log.state();
    let log = fixture.opened();
    let mut altered = batch.clone();
    altered.ciphertext[0] ^= 1;
    assert!(matches!(altered.authenticate(&now, &log), Err(V2Refusal::Rejected(_))));
    let unauthorised_epoch = V2BatchKey::new(Scope { epoch: 2, ..fixture.scope.clone() }, &[5; 32]).unwrap();
    assert_ne!(unauthorised_epoch.id(), fixture.key().id());
    assert!(matches!(
        batch.authenticate(&now, &log).unwrap().open(&now, &log, &db(), |_, _| Some(unauthorised_epoch)),
        Err(V2Refusal::Rejected(_))
    ));
}

#[test]
fn values_presence_matches_the_store_vocabulary() {
    let fixture = Fixture::new(ScopeRight::Edit);
    for (table, value, allowed) in [
        (Table::DatabaseRows, Some(json!(false)), true),
        (Table::DatabaseRows, Some(json!(true)), true),
        (Table::DatabaseRows, Some(json!({})), false),
        (Table::DatabaseRows, None, false),
        (Table::Docs, Some(json!(true)), false),
    ] {
        let mut mutation = fixture.edit(&fixture.guest, table);
        mutation.operations[0].change = match value {
            Some(value) => Change::Set { field: Field::ValuesPresent, value },
            None => Change::Clear { field: Field::ValuesPresent },
        };
        let batch = fixture.batch(&fixture.guest, 1, None, &[mutation]);
        let opened = open(&batch, &fixture, &fixture.log.state(), &db());
        assert_eq!(opened.is_ok(), allowed);
    }
}

#[test]
fn legacy_whole_values_and_local_credentials_never_open_as_v2() {
    let fixture = Fixture::new(ScopeRight::Edit);
    let now = fixture.log.state();
    for (table, column) in [(Table::DatabaseRows, "values"), (Table::DatabaseForms, "tokenHash")] {
        let mut edit = fixture.edit(&fixture.owner, table);
        edit.operations[0].change = Change::Set { field: Field::Column(column.into()), value: json!({"a": 2}) };
        let batch = fixture.batch(&fixture.owner, 1, None, &[edit]);
        assert!(matches!(open(&batch, &fixture, &now, &db()), Err(V2Refusal::Rejected(_))));
    }
    let mut edit = fixture.edit(&fixture.owner, Table::DatabaseRows);
    edit.operations[0].change = Change::Set { field: Field::Cell("x".into()), value: json!(null) };
    let batch = fixture.batch(&fixture.owner, 1, None, &[edit]);
    assert_eq!(open(&batch, &fixture, &now, &db()).unwrap(), 1);
}

#[test]
fn previous_authority_cannot_stamp_a_new_baseline_after_handoff() {
    let mut fixture = Fixture::new(ScopeRight::Edit);
    let mut edit = fixture.edit(&fixture.owner, Table::Databases);
    edit.operations[0].kind = WriteKind::Baseline;
    edit.operations[0].hlc = Operation::BASELINE_CLOCK;
    let previous = fixture.batch(&fixture.owner, 1, None, std::slice::from_ref(&edit));
    let stale = fixture.batch(&fixture.owner, 2, Some(previous.hash()), std::slice::from_ref(&edit));
    fixture.control(Control::PinBaselineBatch(previous.hash()));
    fixture.control(Control::AdvanceAuthority(AuthorityEpoch { device: fixture.guest.device.id(), epoch: 2 }));
    let forged = fixture.batch(&fixture.owner, 2, Some(previous.hash()), &[edit]);
    let now = fixture.log.state();
    let db = db();
    assert_eq!(open(&previous, &fixture, &now, &db).unwrap(), 1);
    assert!(matches!(open(&forged, &fixture, &now, &db), Err(V2Refusal::Rejected(_))));
    assert!(matches!(open(&stale, &fixture, &now, &db), Err(V2Refusal::Rejected(_))));
}

#[test]
fn a_v2_batch_admits_at_most_one_mutation_per_typed_row() {
    let f = Fixture::new(ScopeRight::Edit);
    let allowed = f.edit(&f.guest, Table::DatabaseRows);
    let mut repeated = allowed.clone();
    repeated.operations[0].change =
        Change::Set { field: Field::Cell("computed".into()), value: json!("inadmissible cached value") };
    let db = db();
    let now = f.log.state();
    let valid = f.batch(&f.guest, 1, None, std::slice::from_ref(&allowed));
    assert_eq!(open(&valid, &f, &now, &db).unwrap(), 1);
    let batch = f.batch(&f.guest, 1, None, &[allowed, repeated]);
    assert!(matches!(open(&batch, &f, &now, &db), Err(V2Refusal::Rejected(reason)) if reason.contains("repeats")));
}

#[test]
fn a_scope_edit_grant_does_not_authorize_triage_before_a_role_promotion() {
    let mut f = Fixture::new(ScopeRight::Edit);
    f.scope.place = Place::Workspace;
    f.scope.feature = Feature::Workspace;
    f.policy(ScopeRight::Edit, vec![]);
    f.log.add(&f.owner, Body::SetRole { user: f.guest.keys.id(), role: krnl_identity::Role::Member });
    let mut mutation = f.edit(&f.guest, Table::Workspaces);
    mutation.row = f.scope.workspace.clone();
    mutation.operations[0].change = Change::Set { field: Field::Column("agentTriage".into()), value: json!(true) };
    let ordinary = f.batch(&f.guest, 1, None, std::slice::from_ref(&mutation));
    f.log.add(&f.owner, Body::SetRole { user: f.guest.keys.id(), role: krnl_identity::Role::Admin });
    let elevated = f.batch(&f.guest, 1, None, &[mutation]);
    let now = f.log.state();
    let db = db();
    assert!(matches!(open(&ordinary, &f, &now, &db), Err(V2Refusal::Rejected(reason)) if reason.contains("Triage")));
    assert_eq!(open(&elevated, &f, &now, &db).unwrap(), 1);
}

#[test]
fn invalid_clocks_cannot_reach_the_store() {
    let fixture = Fixture::new(ScopeRight::Edit);
    let now = fixture.log.state();
    let db = db();
    let edit = fixture.edit(&fixture.owner, Table::Databases);
    let original = edit.operations[0].hlc;
    for clock in [
        Hlc { millis: u64::MAX, ..original },
        Hlc { counter: 1_000_000, ..original },
        Hlc { device: original.device ^ 1, ..original },
    ] {
        let mut bad = edit.clone();
        bad.operations[0].hlc = clock;
        let batch = fixture.batch(&fixture.owner, 1, None, &[bad]);
        assert!(matches!(open(&batch, &fixture, &now, &db), Err(V2Refusal::Rejected(_))));
    }
}

#[test]
fn only_the_authority_can_publish_another_bound_users_initial_row() {
    let mut fixture = Fixture::new(ScopeRight::Edit);
    fixture.scope.place = Place::Workspace;
    fixture.scope.feature = Feature::Workspace;
    fixture.policy(ScopeRight::Edit, vec![]);
    let now = fixture.log.state();
    let (_, user_row) = now.shared_principal(&fixture.guest.device.id()).unwrap();
    let row = TypedRowId::new(Table::Users, user_row.into()).unwrap();
    let create = |author: &Person, row: TypedRowId| {
        let mut mutation = fixture.edit(author, Table::Users);
        mutation.row = row;
        mutation.origin = RowOrigin::Created { device: author.device.id().0 .0, transaction: mutation.transaction };
        mutation.placement.before = None;
        mutation.operations.push(Operation {
            change: Change::Set { field: Field::Column("_creationTime".into()), value: json!(1) },
            ..mutation.operations[0].clone()
        });
        fixture.batch(author, 1, None, &[mutation])
    };
    let valid = create(&fixture.owner, row);
    let (_, owner_row) = now.shared_principal(&fixture.owner.device.id()).unwrap();
    let forged = create(&fixture.guest, TypedRowId::new(Table::Users, owner_row.into()).unwrap());
    let db = db();
    assert_eq!(open(&valid, &fixture, &now, &db).unwrap(), 1);
    assert!(matches!(open(&forged, &fixture, &now, &db), Err(V2Refusal::Rejected(_))));
}
