//! Ask every core that is awake when its backups last held everything, and how full its volume is. Nothing else
//! tells the control plane, and the alerts (ops/metrics.rs) need to know.
use krnl_api::hosted::provisioning::Vitals;

use super::sleep::OPEN;
use super::*;

impl Worker {
    /// It asks no core that sleeps, or whose machine is being changed, and does not count as somebody using it.
    pub(crate) async fn vitals(&self, db: &ControlDb, now: i64) -> anyhow::Result<Vec<(String, Vitals)>> {
        let awake: Vec<String> = db
            .run(move |conn| {
                let sql = format!(
                    "SELECT w.id FROM workspaces w JOIN resources r ON r.workspace_id = w.id
                     WHERE {OPEN} AND r.sleep_step IS NULL ORDER BY w.id"
                );
                let mut query = conn.prepare(&sql)?;
                let rows = query.query_map(params![krnl_store::rusqlite::types::Null, now], |row| row.get(0))?;
                Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
            })
            .await?;
        let mut answers = Vec::new();
        for id in awake {
            match self.ask_vitals(db, &id).await {
                Ok(Some(vitals)) => answers.push((id, vitals)),
                Ok(None) => {}
                Err(error) => tracing::warn!(workspace = %id, %error, "a core did not say how its backups are"),
            }
        }
        Ok(answers)
    }

    async fn ask_vitals(&self, db: &ControlDb, id: &str) -> Result<Option<Vitals>> {
        let workspace = Uuid::parse_str(id).map_err(|_| Error::Uncertain)?;
        let (key, domain) = (id.to_owned(), self.binding.base_domain.clone());
        let machine = db.run(move |conn| binding(conn, &key, &domain)).await.map_err(|_| Error::Uncertain)?;
        let keys = WorkspaceSecrets::load_escrowed(workspace, &*self.keys).await?;
        self.core.vitals(&machine.target()?, keys.admin_token()).await
    }
}
