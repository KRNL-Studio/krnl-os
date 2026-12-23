//! Pending standalone sign-outs stay in the profile's keychain, separate from
//! active homes. A page cannot name these records because their keys contain ':'.

use super::*;
use cloud_device::client::{Client, Refused};

// Keep each credential in its own entry. Some keychains limit the size of one password.
const INDEX: &str = "sign-outs:index";
const RETRY: Duration = Duration::from_secs(60);
/// A grant ends 90 days after it was made (krnl-api's `remote_auth::desktop`), so an older
/// sign-out has nothing left to end. Without this a home that is gone for good would be
/// asked every minute for as long as the app runs.
pub(super) const EXPIRES_SECS: i64 = 90 * 24 * 60 * 60;

/// Each pending sign-out's id and when it was queued, in unix seconds.
type Index = Vec<(uuid::Uuid, i64)>;

pub(super) struct SignOuts {
    keychain: Arc<dyn Keychain>,
    lock: Arc<Mutex<()>>,
    wake: Notify,
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

fn index(keychain: &dyn Keychain) -> Result<Index, String> {
    match keychain.load(INDEX)? {
        None => Ok(Vec::new()),
        Some(raw) => serde_json::from_str(&raw).map_err(|_| "The saved sign-out list is damaged.".into()),
    }
}

fn save_index(keychain: &dyn Keychain, ids: &[(uuid::Uuid, i64)]) -> Result<(), String> {
    if ids.is_empty() {
        keychain.remove(INDEX)
    } else {
        keychain.save(INDEX, &serde_json::to_string(ids).map_err(|e| e.to_string())?)
    }
}

impl SignOuts {
    pub(super) fn new(keychain: Arc<dyn Keychain>) -> Self {
        Self { keychain, lock: Arc::default(), wake: Notify::new() }
    }

    // Serialise keychain changes across windows, but never hold the lock across a request.
    async fn access<T: Send + 'static>(
        &self,
        work: impl FnOnce(&dyn Keychain) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (lock, keychain) = (self.lock.clone(), self.keychain.clone());
        tauri::async_runtime::spawn_blocking(move || {
            let _held = lock.lock().unwrap();
            work(keychain.as_ref())
        })
        .await
        .map_err(|_| "The keychain did not answer.".to_owned())?
    }

    pub(super) async fn queue(&self, origin: &Url, grant: &str, key: &DeviceKey) -> Result<(), String> {
        self.queue_at(origin, grant, key, now()).await
    }

    pub(super) async fn queue_at(&self, origin: &Url, grant: &str, key: &DeviceKey, at: i64) -> Result<(), String> {
        let record = Record {
            endpoint: origin_of(origin),
            token: grant.to_owned(),
            key: Some(B64.encode(key.pkcs8())),
            cloud: None,
        };
        let text = serde_json::to_string(&record).map_err(|e| e.to_string())?;
        self.access(move |k| {
            let mut ids = index(k)?;
            let id = uuid::Uuid::new_v4();
            ids.push((id, at));
            // Index first. A crash can leave an empty slot, never an unlisted key.
            save_index(k, &ids)?;
            k.save(&format!("sign-outs:{id}"), &text)
        })
        .await?;
        self.wake.notify_one();
        Ok(())
    }

    async fn attempt(&self, id: uuid::Uuid) -> Result<(), String> {
        let raw = self.access(move |k| k.load(&format!("sign-outs:{id}"))).await?;
        if let Some(raw) = raw {
            let (origin, Cred::Workos(grant, key)) = RemoteHomes::decode(&raw)? else {
                return Err("The saved sign-out is damaged.".into());
            };
            let client = Client::new(origin.as_str()).map_err(|_| "The saved address is damaged.")?;
            // A lost reply may mean the first request already ended this grant.
            if let Err(error) = client.sign_out(&grant, &key).await {
                if !error.is::<Refused>() {
                    return Err("Sign-out is still pending.".into());
                }
            }
        }
        self.done(id).await
    }

    async fn done(&self, id: uuid::Uuid) -> Result<(), String> {
        self.access(move |k| {
            let mut ids = index(k)?;
            k.remove(&format!("sign-outs:{id}"))?;
            ids.retain(|(other, _)| *other != id);
            save_index(k, &ids)
        })
        .await
    }

    pub(super) async fn retry(&self) -> bool {
        self.retry_at(now()).await
    }

    /// Whether any sign-out is still pending after this pass.
    pub(super) async fn retry_at(&self, now: i64) -> bool {
        let Ok(ids) = self.access(|k| index(k)).await else { return true };
        let mut pending = false;
        for (id, queued) in ids {
            let settled =
                if now.saturating_sub(queued) >= EXPIRES_SECS { self.done(id).await } else { self.attempt(id).await };
            pending |= settled.is_err();
        }
        pending
    }

    pub(super) async fn run(self: Arc<Self>) {
        loop {
            let pending = self.retry().await;
            tokio::select! {
                () = self.wake.notified() => {}
                () = tokio::time::sleep(RETRY), if pending => {}
            }
        }
    }
}
