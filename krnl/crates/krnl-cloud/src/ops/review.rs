use std::io::Write;

use anyhow::{bail, ensure, Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{backup, environment, write_json, DatabaseConfig};

const USAGE: &str = "Usage:
  krnl-cloud ops-review list
  krnl-cloud ops-review retry <workspace id>";

pub(super) fn run(args: &[String], mut output: impl Write) -> Result<()> {
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    let value = match args.as_slice() {
        ["list"] => list(&backup::open_existing(&DatabaseConfig::read(environment)?)?)?,
        ["retry", id] => {
            let id = Uuid::parse_str(id).context("Invalid workspace ID")?;
            let db = DatabaseConfig::read(environment)?;
            db.check_existing(false)?;
            db.open()?.with_connection(|conn| retry(conn, id, crate::now()))?
        }
        ["--help" | "-h"] => return Ok(writeln!(output, "{USAGE}")?),
        _ => bail!(USAGE),
    };
    write_json(output, &value)
}

pub(crate) fn list(conn: &Connection) -> Result<Value> {
    let mut stmt = conn.prepare(
        "SELECT workspace_id, provision_step, provision_review, lifecycle_review FROM resources
         WHERE provision_review IS NOT NULL OR lifecycle_review IS NOT NULL ORDER BY workspace_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(json!({
            "workspace_id": row.get::<_, String>(0)?,
            "provision_step": row.get::<_, Option<String>>(1)?,
            "provision_review": row.get::<_, Option<String>>(2)?,
            "lifecycle_review": row.get::<_, Option<String>>(3)?,
        }))
    })?;
    Ok(Value::Array(rows.collect::<krnl_store::rusqlite::Result<_>>()?))
}

pub(crate) fn retry(conn: &mut Connection, workspace: Uuid, now: i64) -> Result<Value> {
    let id = workspace.to_string();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (env, generation, step, reason): (String, i64, String, String) = tx.query_row(
        "SELECT b.environment, w.generation, r.provision_step, r.provision_review
         FROM workspaces w JOIN resources r ON w.id = r.workspace_id CROSS JOIN billing_installation b
         WHERE w.id = ?1 AND b.singleton = 1 AND w.access_state = 'active' AND w.billing_access_until > ?2
           AND r.provision_generation = w.generation AND r.provision_step <> 'complete'
           AND r.provision_review IS NOT NULL AND r.upstream_addr IS NULL
           AND r.lifecycle_review IS NULL AND r.lifecycle_step IS NULL
           AND NOT EXISTS (SELECT 1 FROM deletion_journal WHERE workspace_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE workspace_id = ?1 AND action IN ('suspend','resume','purge','delete'))",
        params![id, now],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).optional()?.context("Workspace has no active provisioning review that can be retried")?;

    // A review normally removes the job. Never take a lease from a live worker.
    let job: i64 = tx
        .query_row(
            "INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
         VALUES (?1, 'provision', ?2, ?2, ?3, ?4)
         ON CONFLICT(environment, action, reference) DO UPDATE SET
            run_after = excluded.run_after, attempts = 0, lease_token = NULL, lease_until = NULL
         WHERE workspace_id = ?2 AND generation = ?3 AND (lease_until IS NULL OR lease_until <= ?4)
         RETURNING id",
            params![env, id, generation, now],
            |row| row.get(0),
        )
        .optional()?
        .context("The provisioning job is busy or belongs to another generation")?;
    tx.execute(
        "INSERT INTO provision_retry_audit (workspace_id, occurred_at, generation, job_id, step, reason)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, now, generation, job, step, reason],
    )?;
    ensure!(tx.execute("UPDATE resources SET provision_review = NULL WHERE workspace_id = ?1", [&id])? == 1);
    tx.commit()?;
    Ok(json!({"workspace_id": id, "job_id": job, "provision_step": step}))
}
