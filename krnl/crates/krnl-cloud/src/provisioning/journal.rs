use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use crate::billing::queue::{self, Job};
use crate::db::ControlDb;
use crate::providers::{Creation, CreationJournal, Error, Resource, Result};

#[derive(Clone)]
pub(crate) struct Lease {
    pub db: ControlDb,
    pub workspace: Uuid,
    pub generation: i64,
    pub job_id: i64,
    token: String,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Lease {
    pub(crate) fn new(db: ControlDb, job: &Job, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Option<Self> {
        let id = job.workspace.as_deref()?;
        let workspace = Uuid::parse_str(id).ok()?;
        if id != workspace.to_string() || (job.action != "export" && job.reference != id) {
            return None;
        }
        Some(Self {
            db,
            workspace,
            generation: job.generation?,
            job_id: job.id,
            token: job.token.clone(),
            clock: Arc::new(clock),
        })
    }

    pub(crate) fn held(&self, conn: &Connection, now: i64) -> anyhow::Result<bool> {
        queue::lease_held(conn, self.job_id, &self.token, now)
    }

    pub(crate) fn now(&self) -> i64 {
        (self.clock)()
    }

    pub(crate) async fn entitled(&self) -> Result<bool> {
        let lease = self.clone();
        self.journal(self.workspace, move |conn, id| {
            Ok(conn.query_row(
                "SELECT access_state = 'active' AND coalesce(billing_access_until > ?2, 0)
                 FROM workspaces WHERE id = ?1",
                params![id, lease.now()],
                |row| row.get(0),
            )?)
        })
        .await
    }

    /// Persist the intended digest before the machine create request.
    pub(crate) async fn pin_image_digest(&self, configured: &str) -> Result<String> {
        let configured = configured.to_owned();
        self.journal(self.workspace, move |conn, id| {
            Ok(conn.query_row(
                "UPDATE resources SET installed_image_digest = coalesce(installed_image_digest, ?2)
                 WHERE workspace_id = ?1 RETURNING installed_image_digest",
                params![id, configured],
                |row| row.get(0),
            )?)
        })
        .await
    }

    pub(crate) async fn record_workos_org(&self, org: String) -> Result<()> {
        let changed = self
            .journal(self.workspace, move |conn, id| {
                Ok(conn.execute(
                    "UPDATE workspaces SET workos_org_id = ?2
                 WHERE id = ?1 AND plan = 'team' AND access_state NOT IN ('deleting', 'deleted')
                   AND (workos_org_id IS NULL OR workos_org_id = ?2)
                   AND NOT EXISTS (SELECT 1 FROM workspaces WHERE workos_org_id = ?2 AND id <> ?1)",
                    params![id, org],
                )? == 1)
            })
            .await?;
        if !changed {
            return Err(Error::OperatorReview("WorkOS organisation conflicts with a recorded binding"));
        }
        Ok(())
    }

    pub(crate) async fn journal<T: Send + 'static>(
        &self,
        workspace: Uuid,
        f: impl FnOnce(&Connection, &str) -> anyhow::Result<T> + Send + 'static,
    ) -> Result<T> {
        let generation = self.generation;
        self.with_lease(workspace, move |conn, id| {
            let current: bool = conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                    WHERE w.id = ?1 AND w.generation = ?2 AND r.provision_generation = ?2)",
                params![id, generation],
                |row| row.get(0),
            )?;
            anyhow::ensure!(current);
            f(conn, id)
        })
        .await
    }

    async fn with_lease<T: Send + 'static>(
        &self,
        workspace: Uuid,
        f: impl FnOnce(&Connection, &str) -> anyhow::Result<T> + Send + 'static,
    ) -> Result<T> {
        if self.workspace != workspace {
            return Err(Error::Journal);
        }
        let lease = self.clone();
        self.db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                anyhow::ensure!(lease.held(&tx, lease.now())?);
                let result = f(&tx, &workspace.to_string())?;
                tx.commit()?;
                Ok(result)
            })
            .await
            .map_err(|_| Error::Journal)
    }
}

// Only these fixed column names may be interpolated in SQL.
fn column(resource: Resource) -> &'static str {
    match resource {
        Resource::App => "fly_app_id",
        Resource::Flycast => "flycast_ip",
        Resource::Volume => "fly_volume_id",
        Resource::Machine => "fly_machine_id",
        Resource::Bucket => "r2_bucket_id",
        Resource::BucketToken => "r2_token_id",
    }
}

fn read_id(conn: &Connection, workspace: &str, column: &str) -> krnl_store::rusqlite::Result<Option<String>> {
    conn.query_row(&format!("SELECT {column} FROM resources WHERE workspace_id = ?1"), [workspace], |row| row.get(0))
}

fn volume_history(conn: &Connection, id: &str) -> anyhow::Result<HashMap<String, String>> {
    let mut query = conn.prepare(
        "SELECT old_volume_id, new_volume_id, new_volume_name FROM workspace_restore_audit
         WHERE workspace_id=?1 ORDER BY id",
    )?;
    let mut rows = query.query([id])?;
    let workspace = Uuid::parse_str(id)?;
    let mut names = HashMap::new();
    while let Some(row) = rows.next()? {
        names.entry(row.get(0)?).or_insert_with(|| crate::providers::fly::volume_name(workspace));
        if let Some(new) = row.get(1)? {
            names.insert(new, row.get(2)?);
        }
    }
    Ok(names)
}

#[async_trait]
impl CreationJournal for Lease {
    async fn volume_history(&self, workspace: Uuid) -> Result<HashMap<String, String>> {
        self.journal(workspace, volume_history).await
    }

    async fn read(&self, workspace: Uuid, resource: Resource) -> Result<Option<Creation>> {
        let column = column(resource);
        self.journal(workspace, move |conn, id| {
            if let Some(record) = read_id(conn, id, column)? {
                return Ok(Some(Creation::Recorded(record)));
            }
            let attempt: Option<Option<u16>> = conn
                .query_row(
                    "SELECT rejection FROM resource_create_attempts WHERE workspace_id = ?1 AND kind = ?2",
                    params![id, column],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(attempt.map(|rejection| rejection.map_or(Creation::Pending, Creation::Rejected)))
        })
        .await
    }

    async fn claim(&self, workspace: Uuid, resource: Resource) -> Result<bool> {
        let column = column(resource);
        self.journal(workspace, move |conn, id| {
            if read_id(conn, id, column)?.is_some() {
                return Ok(false);
            }
            Ok(conn.execute(
                "INSERT INTO resource_create_attempts (workspace_id, kind) VALUES (?1, ?2)
                 ON CONFLICT (workspace_id, kind) DO UPDATE SET rejection = NULL WHERE rejection <> 409",
                params![id, column],
            )? == 1)
        })
        .await
    }

    async fn reject(&self, workspace: Uuid, resource: Resource, status: u16) -> Result<()> {
        let column = column(resource);
        self.journal(workspace, move |conn, id| {
            anyhow::ensure!(
                conn.execute(
                    "UPDATE resource_create_attempts SET rejection = ?3
                     WHERE workspace_id = ?1 AND kind = ?2 AND rejection IS NULL",
                    params![id, column, status],
                )? == 1
            );
            Ok(())
        })
        .await
    }

    async fn clear_pending(&self, workspace: Uuid, resource: Resource) -> Result<()> {
        let column = column(resource);
        let now = self.now();
        let job_id = self.job_id;
        self.journal(workspace, move |conn, id| {
            // The deletion generation fences new creates. An older worker can still record a
            // receipt under its original lease, so wait for that lease to expire.
            anyhow::ensure!(
                conn.execute(
                    "DELETE FROM resource_create_attempts
                 WHERE workspace_id = ?1 AND kind = ?2 AND rejection IS NULL
                   AND EXISTS (SELECT 1 FROM deletion_journal WHERE workspace_id = ?1)
                   AND EXISTS (SELECT 1 FROM jobs WHERE id = ?4 AND action IN ('delete', 'purge'))
                   AND NOT EXISTS (SELECT 1 FROM jobs WHERE workspace_id = ?1
                                   AND action = 'provision' AND lease_until > ?3)",
                    params![id, column, now, job_id],
                )? == 1
            );
            Ok(())
        })
        .await
    }

    async fn record(&self, workspace: Uuid, resource: Resource, record: &str) -> Result<()> {
        let column = column(resource);
        let record = record.to_owned();
        // Billing can revoke ingress while a create is in flight. Keep the receipt
        // under the original lease so R2 can escrow the one-time credential.
        self.with_lease(workspace, move |conn, id| {
            anyhow::ensure!(!record.is_empty());
            if let Some(original) = read_id(conn, id, column)? {
                anyhow::ensure!(original == record);
                return Ok(());
            }
            anyhow::ensure!(
                conn.execute(
                    "DELETE FROM resource_create_attempts WHERE workspace_id = ?1 AND kind = ?2 AND rejection IS NULL",
                    params![id, column],
                )? == 1
            );
            conn.execute(&format!("UPDATE resources SET {column} = ?2 WHERE workspace_id = ?1"), params![id, record])?;
            Ok(())
        })
        .await
    }
}

/// An upgrade holds the workspace through its unfinished audit row. It may
/// only use recorded resources, never claim or adopt one.
pub(super) struct UpgradeJournal(pub ControlDb, pub Uuid);

#[async_trait]
impl CreationJournal for UpgradeJournal {
    async fn volume_history(&self, workspace: Uuid) -> Result<HashMap<String, String>> {
        if workspace != self.1 {
            return Err(Error::Journal);
        }
        self.0.run(move |conn| volume_history(conn, &workspace.to_string())).await.map_err(|_| Error::Journal)
    }

    async fn read(&self, workspace: Uuid, resource: Resource) -> Result<Option<Creation>> {
        if workspace != self.1 {
            return Err(Error::Journal);
        }
        self.0
            .run(move |conn| Ok(read_id(conn, &workspace.to_string(), column(resource))?.map(Creation::Recorded)))
            .await
            .map_err(|_| Error::Journal)
    }

    async fn claim(&self, _: Uuid, _: Resource) -> Result<bool> {
        Err(Error::Journal)
    }

    async fn reject(&self, _: Uuid, _: Resource, _: u16) -> Result<()> {
        Err(Error::Journal)
    }

    async fn record(&self, _: Uuid, _: Resource, _: &str) -> Result<()> {
        Err(Error::Journal)
    }
}
