use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use hpke::Serializable;
use tokio::sync::Barrier;
use tokio::task::JoinHandle;

use super::*;

const WORKSPACE: Uuid = Uuid::from_u128(11);
const OTHER: Uuid = Uuid::from_u128(12);
const PRIVATE: [u8; 32] = [0x31; 32];
const WORKER: [u8; 32] = [0x42; 32];

fn env(endpoint: &str, worker: [u8; 32]) -> HashMap<&'static str, String> {
    let private = record::private_key(&PRIVATE).unwrap();
    HashMap::from([
        (KEY, hex::encode(worker)),
        (RECOVERY_KEY, hex::encode(record::derive_public_key(&private).to_bytes())),
        (ENDPOINT, endpoint.into()),
        (BUCKET, "test-escrow".into()),
        (ACCESS_ID, "SYNTHETIC_ID".into()),
        (ACCESS_SECRET, "synthetic-escrow-s3-key".into()),
    ])
}

#[derive(Default)]
struct Objects {
    records: HashMap<String, Vec<u8>>,
    get_error: Option<(StatusCode, &'static str)>,
    fail_before_put: bool,
    fail_after_put: bool,
    corrupt_on_put: bool,
    lock_on_conflict: bool,
    locked_key: Option<String>,
    puts: usize,
}

#[derive(Clone)]
struct Store {
    objects: Arc<Mutex<Objects>>,
    race: Option<Arc<Barrier>>,
}

impl Store {
    async fn get(State(store): State<Self>, Path(key): Path<String>) -> Response {
        let mut objects = store.objects.lock().unwrap();
        if let Some(error) = objects.get_error.take() {
            return error.into_response();
        }
        match objects.records.get(&key) {
            Some(record) => (StatusCode::OK, record.clone()).into_response(),
            None => (
                StatusCode::NOT_FOUND,
                r#"<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>Missing</Message></Error>"#,
            )
                .into_response(),
        }
    }

    async fn delete(State(store): State<Self>, Path(key): Path<String>) -> Response {
        let mut objects = store.objects.lock().unwrap();
        if objects.locked_key.as_deref() == Some(key.as_str()) {
            return (StatusCode::CONFLICT, "<Error><Code>ObjectLockedByBucketPolicy</Code></Error>").into_response();
        }
        objects.records.remove(&key);
        StatusCode::NO_CONTENT.into_response()
    }

    async fn put(State(store): State<Self>, Path(key): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
        assert_eq!(headers[header::IF_NONE_MATCH], "*");
        let auth = headers[header::AUTHORIZATION].to_str().unwrap();
        assert!(auth.contains("SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date"));
        assert!(auth.contains("/auto/s3/aws4_request"));
        if let Some(barrier) = &store.race {
            barrier.wait().await;
        }
        let mut objects = store.objects.lock().unwrap();
        objects.puts += 1;
        if std::mem::take(&mut objects.fail_before_put) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        let mut record = body.to_vec();
        if objects.corrupt_on_put {
            *record.last_mut().unwrap() ^= 1;
        }
        let lock_on_conflict = objects.lock_on_conflict;
        match objects.records.entry(key) {
            std::collections::hash_map::Entry::Occupied(_) if lock_on_conflict => {
                return (StatusCode::CONFLICT, "<Error><Code>ObjectLockedByBucketPolicy</Code></Error>\n")
                    .into_response();
            }
            std::collections::hash_map::Entry::Occupied(_) => return StatusCode::PRECONDITION_FAILED.into_response(),
            std::collections::hash_map::Entry::Vacant(entry) => entry.insert(record),
        };
        if objects.fail_after_put {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        } else {
            StatusCode::OK.into_response()
        }
    }
}

struct MockS3 {
    objects: Arc<Mutex<Objects>>,
    endpoint: String,
    task: JoinHandle<()>,
}

impl MockS3 {
    async fn start(race: bool) -> Self {
        let objects = Arc::new(Mutex::new(Objects::default()));
        let state = Store { objects: objects.clone(), race: race.then(|| Arc::new(Barrier::new(2))) };
        let app = Router::new()
            .route("/test-escrow/{*key}", get(Store::get).put(Store::put).delete(Store::delete))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { objects, endpoint, task }
    }

    fn escrow(&self, worker: [u8; 32]) -> BucketEscrow {
        let variables = env(&self.endpoint, worker);
        BucketEscrow::read(|name| variables.get(name).cloned()).unwrap().unwrap()
    }

    fn record(&self, kind: Kind) -> Vec<u8> {
        self.objects.lock().unwrap().records[&kind.object(WORKSPACE)].clone()
    }
}

impl Drop for MockS3 {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn proposal(byte: u8) -> WorkspaceSecrets {
    WorkspaceSecrets::from_escrow(Zeroizing::new([byte; 32]), Zeroizing::new(hex::encode([byte + 1; 32])))
}

fn credentials(byte: char) -> Credentials {
    Credentials::from_escrow("1".repeat(32), Zeroizing::new(byte.to_string().repeat(64)))
}

fn same_keys(a: &WorkspaceSecrets, b: &WorkspaceSecrets) -> bool {
    a.db_key() == b.db_key() && a.admin_token() == b.admin_token()
}

#[tokio::test]
async fn first_pair_survives_replay_and_worker_restart() {
    let s3 = MockS3::start(false).await;
    let escrow = s3.escrow(WORKER);
    assert!(KeyEscrow::load(&escrow, WORKSPACE).await.unwrap().is_none());
    let original = escrow.load_or_store(WORKSPACE, proposal(1)).await.unwrap();
    assert!(same_keys(&original, &proposal(1)));
    let record = s3.record(Kind::Keys);
    assert!(!record.windows(32).any(|part| part == original.db_key()));
    assert!(!record.windows(64).any(|part| part == original.admin_token().as_bytes()));

    let restarted = s3.escrow(WORKER);
    let replay = restarted.load_or_store(WORKSPACE, proposal(3)).await.unwrap();
    assert!(same_keys(&replay, &original));
    assert_eq!(s3.record(Kind::Keys), record);
    assert_eq!(s3.objects.lock().unwrap().puts, 1);
}

#[tokio::test]
async fn two_workers_racing_on_the_same_key_read_the_same_winner() {
    for locked in [false, true] {
        let s3 = MockS3::start(true).await;
        s3.objects.lock().unwrap().lock_on_conflict = locked;
        let first = s3.escrow(WORKER);
        let second = s3.escrow(WORKER);
        let (first, second) =
            tokio::join!(first.load_or_store(WORKSPACE, proposal(1)), second.load_or_store(WORKSPACE, proposal(3)),);
        let first = first.unwrap();
        assert!(same_keys(&first, &second.unwrap()));
        assert!(same_keys(&first, &proposal(1)) || same_keys(&first, &proposal(3)));
        let objects = s3.objects.lock().unwrap();
        assert_eq!(objects.puts, 2);
        assert_eq!(objects.records.len(), 1);
    }
}

#[tokio::test]
async fn corrupted_write_fails_readback() {
    let s3 = MockS3::start(false).await;
    s3.objects.lock().unwrap().corrupt_on_put = true;
    assert!(matches!(s3.escrow(WORKER).load_or_store(WORKSPACE, proposal(1)).await, Err(Error::Escrow)));
}

#[tokio::test]
async fn recovery_tampering_workspace_swaps_and_wrong_keys_fail_closed() {
    let s3 = MockS3::start(false).await;
    let escrow = s3.escrow(WORKER);
    escrow.load_or_store(WORKSPACE, proposal(1)).await.unwrap();
    let mut record = s3.record(Kind::Keys);
    s3.objects.lock().unwrap().records.insert(Kind::Keys.object(OTHER), record.clone());
    s3.objects.lock().unwrap().records.insert(Kind::R2.object(WORKSPACE), record.clone());
    assert!(matches!(KeyEscrow::load(&escrow, OTHER).await, Err(Error::Escrow)));
    assert!(matches!(CredentialEscrow::load(&escrow, WORKSPACE).await, Err(Error::Escrow)));
    assert!(matches!(KeyEscrow::load(&s3.escrow([7; 32]), WORKSPACE).await, Err(Error::Escrow)));

    // Flip a recovery ciphertext byte. The worker must refuse the still intact worker copy.
    record[72] ^= 1;
    s3.objects.lock().unwrap().records.insert(Kind::Keys.object(WORKSPACE), record);
    assert!(matches!(KeyEscrow::load(&escrow, WORKSPACE).await, Err(Error::Escrow)));
    assert!(matches!(escrow.load_or_store(WORKSPACE, proposal(3)).await, Err(Error::Escrow)));
    assert_eq!(s3.objects.lock().unwrap().puts, 1);
}

#[tokio::test]
async fn only_identical_credentials_can_replay() {
    let s3 = MockS3::start(false).await;
    let escrow = s3.escrow(WORKER);
    assert!(CredentialEscrow::load(&escrow, WORKSPACE).await.unwrap().is_none());
    escrow.store(WORKSPACE, &credentials('a')).await.unwrap();
    escrow.store(WORKSPACE, &credentials('a')).await.unwrap();
    assert!(matches!(escrow.store(WORKSPACE, &credentials('b')).await, Err(Error::Escrow)));
    let saved = CredentialEscrow::load(&escrow, WORKSPACE).await.unwrap().unwrap();
    assert_eq!(saved.secret_access_key(), credentials('a').secret_access_key());
    assert_eq!(s3.objects.lock().unwrap().puts, 1);
}

#[tokio::test]
async fn r2_store_retries_a_failed_lookup_and_an_uncertain_write() {
    let s3 = MockS3::start(false).await;
    {
        let mut objects = s3.objects.lock().unwrap();
        objects.get_error = Some((StatusCode::SERVICE_UNAVAILABLE, "synthetic error body"));
        objects.fail_before_put = true;
        objects.fail_after_put = true;
    }
    let escrow = s3.escrow(WORKER);
    let keys = credentials('a');
    escrow.store(WORKSPACE, &keys).await.unwrap();
    let saved = CredentialEscrow::load(&escrow, WORKSPACE).await.unwrap().unwrap();
    assert_eq!(saved.access_key_id(), keys.access_key_id());
    assert_eq!(saved.secret_access_key(), keys.secret_access_key());
    let objects = s3.objects.lock().unwrap();
    assert_eq!(objects.puts, 2);
    assert_eq!(objects.records.len(), 1);
}

#[tokio::test]
async fn transient_and_ambiguous_responses_are_never_missing() {
    let s3 = MockS3::start(false).await;
    let escrow = s3.escrow(WORKER);
    for status in [StatusCode::SERVICE_UNAVAILABLE, StatusCode::TOO_MANY_REQUESTS, StatusCode::REQUEST_TIMEOUT] {
        s3.objects.lock().unwrap().get_error = Some((status, "synthetic error body"));
        assert!(matches!(WorkspaceSecrets::escrow(WORKSPACE, &escrow).await, Err(Error::Uncertain)));
    }
    for body in [
        "<Error><Code>NoSuchBucket</Code></Error>",
        "<html>Missing</html>",
        "<Error><Code>NoSuchKey</Code></Error><Error><Code>NoSuchBucket</Code></Error>",
    ] {
        s3.objects.lock().unwrap().get_error = Some((StatusCode::NOT_FOUND, body));
        assert!(matches!(KeyEscrow::load(&escrow, WORKSPACE).await, Err(Error::Http(404))));
    }
    assert_eq!(s3.objects.lock().unwrap().puts, 0);
}

#[tokio::test]
async fn retry_after_an_uncertain_write_returns_the_committed_pair() {
    let s3 = MockS3::start(false).await;
    s3.objects.lock().unwrap().fail_after_put = true;
    let escrow = s3.escrow(WORKER);
    assert!(matches!(escrow.load_or_store(WORKSPACE, proposal(1)).await, Err(Error::Uncertain)));
    let replay = escrow.load_or_store(WORKSPACE, proposal(3)).await.unwrap();
    assert!(same_keys(&replay, &proposal(1)));
    assert_eq!(s3.objects.lock().unwrap().puts, 1);
}

#[tokio::test]
async fn both_recovery_copies_open_with_only_the_offline_private_key() {
    let s3 = MockS3::start(false).await;
    let escrow = s3.escrow(WORKER);
    escrow.load_or_store(WORKSPACE, proposal(1)).await.unwrap();
    escrow.store(WORKSPACE, &credentials('a')).await.unwrap();
    let keys = s3.record(Kind::Keys);
    let storage = s3.record(Kind::R2);
    drop(escrow);
    drop(s3);

    let private = record::private_key(&PRIVATE).unwrap();
    let recovered = record::open_recovery(&private, Kind::Keys, WORKSPACE, &keys).unwrap();
    assert!(same_keys(&decode_workspace(&recovered).unwrap(), &proposal(1)));
    let recovered = record::open_recovery(&private, Kind::R2, WORKSPACE, &storage).unwrap();
    let recovered = decode_credentials(&recovered).unwrap();
    assert_eq!(recovered.access_key_id(), credentials('a').access_key_id());
    assert_eq!(recovered.secret_access_key(), credentials('a').secret_access_key());
    assert!(record::open_recovery(&private, Kind::Keys, OTHER, &keys).is_err());
    assert!(record::open_recovery(&private, Kind::R2, WORKSPACE, &keys).is_err());
    assert!(record::open_recovery(&record::private_key(&[0x55; 32]).unwrap(), Kind::Keys, WORKSPACE, &keys).is_err());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let args = |file: &str| dir.path().join(file).to_str().unwrap().to_owned();
        let private_file = args("synthetic-private");
        let record_file = args("record");
        let output = args("recovered.json");
        std::fs::write(&private_file, hex::encode(PRIVATE)).unwrap();
        std::fs::write(&record_file, &keys).unwrap();
        let cli = [WORKSPACE.to_string(), "keys".into(), record_file, private_file, output.clone()];
        let mut stdout = Vec::new();
        run_escrow_command("escrow-recover", &cli, &mut stdout).unwrap();
        assert!(stdout.is_empty());
        let recovered: serde_json::Value = serde_json::from_slice(&std::fs::read(&output).unwrap()).unwrap();
        assert_eq!(recovered["db_key_hex"], hex::encode([1; 32]));
        assert_eq!(recovered["admin_token"], proposal(1).admin_token());
        assert_eq!(std::fs::metadata(output).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(run_escrow_command("escrow-recover", &cli, &mut stdout).is_err());
    }
}

#[test]
fn configuration_is_all_or_nothing_and_validates_keys() {
    assert!(BucketEscrow::read(|_| None).unwrap().is_none());
    assert!(matches!(BucketEscrow::read(|name| (name == REGION).then(|| "auto".into())), Err(Error::Config(KEY))));
    let variables = env("https://escrow.example", WORKER);
    let get = |name: &str| variables.get(name).cloned();
    assert!(BucketEscrow::read(get).unwrap().is_some());
    for missing in REQUIRED {
        assert!(matches!(
            BucketEscrow::read(|name| if name == missing { None } else { get(name) }),
            Err(Error::Config(key)) if key == missing
        ));
    }
    let mut small_order = [0; 32];
    small_order[0] = 1;
    for (invalid, value) in [
        (KEY, "short".to_owned()),
        (KEY, hex::encode([0; 32])),
        (RECOVERY_KEY, hex::encode(small_order)),
        (RECOVERY_KEY, "short".to_owned()),
        (ENDPOINT, "http://escrow.example".to_owned()),
        (BUCKET, "krnl-ws-dedicated".to_owned()),
        (ACCESS_SECRET, "".to_owned()),
    ] {
        assert!(matches!(
            BucketEscrow::read(|name| if name == invalid { Some(value.clone()) } else { get(name) }),
            Err(Error::Config(key)) if key == invalid
        ));
    }
}

#[test]
fn configuration_rejects_equal_decoded_keys() {
    let mut variables = env("https://escrow.example", WORKER);
    variables.insert(KEY, variables[RECOVERY_KEY].to_ascii_uppercase());
    assert!(matches!(BucketEscrow::read(|name| variables.get(name).cloned()), Err(Error::Config(KEY))));
}

#[test]
fn configuration_rejects_unusable_recovery_points() {
    use curve25519_dalek::constants::{ED25519_BASEPOINT_POINT, EIGHT_TORSION};

    let mut low_order = [0; 32];
    low_order[0] = 1;
    let mut twist = [0; 32];
    twist[0] = 2;
    let mixed_order = (ED25519_BASEPOINT_POINT + EIGHT_TORSION[1]).to_montgomery().to_bytes();
    let mut high_bit = ED25519_BASEPOINT_POINT.to_montgomery().to_bytes();
    high_bit[31] |= 0x80;
    // The field modulus plus the basepoint coordinate (9).
    let mut above_modulus = [0xff; 32];
    above_modulus[0] = 0xf6;
    above_modulus[31] = 0x7f;

    let mut variables = env("https://escrow.example", WORKER);
    for bad in [low_order, twist, mixed_order, high_bit, above_modulus] {
        variables.insert(RECOVERY_KEY, hex::encode(bad));
        assert!(matches!(BucketEscrow::read(|name| variables.get(name).cloned()), Err(Error::Config(RECOVERY_KEY))));
    }
}

#[tokio::test]
async fn deletion_keeps_only_locked_records_and_is_replayable() {
    let s3 = MockS3::start(false).await;
    let escrow = s3.escrow(WORKER);
    escrow.load_or_store(WORKSPACE, proposal(11)).await.unwrap();
    escrow.store(WORKSPACE, &credentials('a')).await.unwrap();
    s3.objects.lock().unwrap().locked_key = Some(Kind::Keys.object(WORKSPACE));
    for _ in 0..2 {
        assert!(escrow.remove(WORKSPACE).await.unwrap());
        assert!(KeyEscrow::load(&escrow, WORKSPACE).await.unwrap().is_some());
        assert!(CredentialEscrow::load(&escrow, WORKSPACE).await.unwrap().is_none());
    }
    s3.objects.lock().unwrap().locked_key = None;
    assert!(!escrow.remove(WORKSPACE).await.unwrap());
    assert!(!escrow.remove(WORKSPACE).await.unwrap());
    assert!(s3.objects.lock().unwrap().records.is_empty());
}
