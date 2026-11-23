//! Atomic publication of a prepared removal and its new epoch wraps.
use super::*;

const INTENT: &str = "removal-intent/2";

#[derive(Serialize, Deserialize)]
pub(crate) struct RemovalIntent {
    pub entries: Vec<SignedEntry>,
    pub rotations: Vec<RemovalRotation>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct RemovalRotation {
    pub scope: V2Scope,
    pub wraps: Vec<(DeviceId, crate::keys::SignedScopedWrap)>,
}

impl SyncDb {
    pub(crate) fn removal_control(&self, hash: Hash32) -> Result<SignedEntry> {
        let bytes: Vec<u8> =
            self.db
                .lock()
                .unwrap()
                .query_row("select body from entries where hash = ?1", [hash.0], |row| row.get(0))?;
        Ok(postcard::from_bytes(&bytes)?)
    }

    pub(crate) fn prepare_v2_removal(&self, intent: &RemovalIntent) -> Result<()> {
        let bytes = postcard::to_stdvec(intent)?;
        let db = self.db.lock().unwrap();
        self.publish_capture_change(true, || {
            db.execute("insert into kv (k, v) values (?1, ?2)", (INTENT, bytes))?;
            Ok(())
        })
    }

    pub(crate) fn has_pending_v2_removal(&self) -> Result<bool> {
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row("select exists (select 1 from kv where k = ?1)", [INTENT], |row| row.get(0))?)
    }

    pub(crate) fn pending_v2_removal(&self) -> Result<Option<RemovalIntent>> {
        self.kv_get(INTENT)?.map(|bytes| Ok(postcard::from_bytes(&bytes)?)).transpose()
    }

    pub(crate) fn publish_v2_removal(
        &self,
        intent: &RemovalIntent,
        keys: &[(String, String, V2BatchKey)],
    ) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::put_v2_controls(&tx, &intent.entries)?;
        for rotation in &intent.rotations {
            for (recipient, wrap) in &rotation.wraps {
                let route = V2HistoryRoute::Key(rotation.scope.clone(), *recipient);
                Self::put_v2_history(&tx, &route, wrap.hash(), &postcard::to_stdvec(wrap)?, None)?;
            }
        }
        for (slot, secret, key) in keys {
            tx.execute(
                "insert into kv (k, v) values (?1, ?2), (?3, ?4)",
                (slot, key.id().0, secret, key.secret_bytes()),
            )?;
        }
        ensure!(tx.execute("delete from kv where k = ?1", [INTENT])? == 1, "removal intent is missing");
        self.publish_capture_change(true, || Ok(tx.commit()?))
    }
}
