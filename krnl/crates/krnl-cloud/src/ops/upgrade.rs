use std::io::Write;

use anyhow::{bail, ensure, Context, Result};
use krnl_store::rusqlite::Connection;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{backup, environment, write_json, DatabaseConfig};
use crate::providers::fly;
use crate::provisioning::upgrade::{self, Request};

const USAGE: &str = "Usage:
  krnl-cloud ops-upgrade --list
  krnl-cloud ops-upgrade <workspace id> [--to <image reference>] [--commit <full SHA>] [--dry-run] [--allow-downgrade]";

fn digest(reference: &str) -> Result<&str> {
    reference
        .strip_prefix("registry.fly.io/krnl-cloud-core@")
        .filter(|s| fly::valid_digest(s))
        .context("Expected registry.fly.io/krnl-cloud-core@sha256:<64 lower-case hex digits>")
}

fn parse(args: &[String], configured: &str) -> Result<Request> {
    let mut args = args.iter().map(String::as_str);
    let workspace = Uuid::parse_str(args.next().context(USAGE)?).context("Invalid workspace ID")?;
    let mut target = None;
    let mut commit = None;
    let mut dry_run = false;
    let mut allow_downgrade = false;
    while let Some(arg) = args.next() {
        match arg {
            "--to" if target.is_none() => target = Some(digest(args.next().context(USAGE)?)?),
            "--commit" if commit.is_none() => {
                let value = args.next().context(USAGE)?;
                ensure!(upgrade::valid_commit(value), "Expected the full core commit SHA");
                commit = Some(value.to_owned());
            }
            "--dry-run" if !dry_run => dry_run = true,
            "--allow-downgrade" if !allow_downgrade => allow_downgrade = true,
            _ => bail!(USAGE),
        }
    }
    Ok(Request { workspace, to: target.unwrap_or(configured).into(), commit, dry_run, allow_downgrade })
}

fn list(conn: &Connection, configured: &str) -> Result<Value> {
    let mut query = conn.prepare(
        "SELECT w.id, r.installed_image_digest, u.to_digest
         FROM workspaces w JOIN resources r ON r.workspace_id = w.id
         LEFT JOIN image_upgrade_audit u ON u.workspace_id = w.id AND u.finished_at IS NULL
         WHERE (w.observed_state = 'ready' AND r.provision_step = 'complete'
           AND w.access_state='active' AND w.billing_access_until > unixepoch()
           AND r.upstream_addr IS NOT NULL AND r.provision_generation=w.generation
           AND r.provision_review IS NULL AND r.lifecycle_review IS NULL AND r.lifecycle_step IS NULL)
           OR u.id IS NOT NULL
         ORDER BY w.id",
    )?;
    let rows = query.query_map([], |row| {
        let installed = row.get::<_, Option<String>>(1)?.filter(|s| fly::valid_digest(s));
        Ok(json!({"workspace_id": row.get::<_,String>(0)?, "installed_image_digest": installed,
            "differs": installed.as_deref()!=Some(configured), "pending_target": row.get::<_,Option<String>>(2)?}))
    })?;
    Ok(Value::Array(rows.collect::<krnl_store::rusqlite::Result<_>>()?))
}

pub(super) async fn run(args: &[String], mut output: impl Write) -> Result<()> {
    if matches!(args, [s] if s == "--help" || s == "-h") {
        return Ok(writeln!(output, "{USAGE}")?);
    }
    let reference = environment("KRNL_CLOUD_FLY_IMAGE_DIGEST").context("Missing KRNL_CLOUD_FLY_IMAGE_DIGEST")?;
    let configured = digest(&reference)?;
    if matches!(args, [s] if s == "--list") {
        return write_json(output, &list(&backup::open_existing(&DatabaseConfig::read(environment)?)?, configured)?);
    }
    let request = parse(args, configured)?;
    if request.dry_run {
        let conn = backup::open_existing(&DatabaseConfig::read(environment)?)?;
        return write_json(output, &upgrade::plan(&conn, &request, configured, crate::now())?);
    }
    let config = crate::Config::from_env().map_err(|_| anyhow::anyhow!("Invalid control plane configuration"))?;
    let worker = config.provisioning.context("Billing and provisioning must be enabled")?;
    config.database.check_existing(false)?;
    if request.allow_downgrade {
        eprintln!("Warning: an older core can refuse a migrated database. Changing the image cannot undo migrations.");
    }
    let _lock = lock(&config.database, request.workspace)?;
    let db = config.database.open()?;
    let result = upgrade::execute(&db, &worker, &request, configured, crate::now).await?;
    write_json(output, &result)
}

pub(super) fn lock(database: &DatabaseConfig, workspace: Uuid) -> Result<std::fs::File> {
    // The Machine and its volume have one control plane. A process lock
    // distinguishes a crashed operator from one still waiting for Fly.
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(database.path.with_extension(format!("{workspace}.upgrade.lock")))?;
    lock.try_lock().context("Another operator is upgrading or restoring this workspace")?;
    Ok(lock)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pinned_core_references_are_accepted() {
        let id = Uuid::nil().to_string();
        let hash = "b".repeat(64);
        let valid = format!("registry.fly.io/krnl-cloud-core@sha256:{hash}");
        let args = |s: &str| vec![id.clone(), "--to".into(), s.into(), "--dry-run".into()];
        assert_eq!(parse(&args(&valid), "default").unwrap().to, format!("sha256:{hash}"));
        for bad in [
            "registry.fly.io/krnl-cloud-core:latest",
            &valid[1..],
            &valid[..valid.len() - 1],
            &valid.replace("core", "other"),
            &valid.replace("fly.io", "example.org"),
            &format!("{valid}0"),
            &valid.replace(&hash, &"g".repeat(64)),
        ] {
            assert!(parse(&args(bad), "default").is_err());
        }
    }
}
