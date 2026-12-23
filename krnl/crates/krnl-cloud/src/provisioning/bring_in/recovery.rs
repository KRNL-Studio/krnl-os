//! A freeze pauses the existing provision job. It cannot start or resume a core.
use super::*;
use krnl_api::snapshot::bring_in::DamagedAttachment;
use std::net::{Ipv6Addr, SocketAddrV6};

const CLOSED: &str = "opening may have succeeded. Use ordinary suspension and restore";

/// Checked inside the transaction that acts on the purchase. The first
/// opening intent is the point after which a lost reply can mean writes.
pub(super) fn permit(conn: &Connection, id: &str, command: &str, hold: Option<i64>) -> Result<()> {
    let state: String = conn.query_row(
        "SELECT CASE
           WHEN b.opening_addr IS NOT NULL OR b.adopted OR r.provision_step='complete' THEN 'opening'
           WHEN r.provision_review IS NOT NULL OR r.lifecycle_review IS NOT NULL OR r.lifecycle_step IS NOT NULL
             OR w.access_state NOT IN ('pending_checkout','active') THEN 'blocked'
           WHEN b.operator_held AND r.provision_step='verify_backup' THEN 'retry'
           WHEN b.operator_held AND r.provision_step='open' THEN 'frozen'
           WHEN b.released THEN 'released'
           WHEN b.seed IS NOT NULL AND r.provision_step='open' THEN 'ready'
           WHEN b.seed IS NOT NULL THEN 'staged'
           WHEN r.provision_step='machine' AND b.workspace_id IS NOT NULL THEN 'empty'
           ELSE 'reservation' END
         FROM workspaces w LEFT JOIN bring_ins b ON b.workspace_id=w.id LEFT JOIN resources r ON r.workspace_id=w.id
         WHERE w.id=?1",
        [id],
        |row| row.get(0),
    )?;
    let allowed = match state.as_str() {
        "reservation" => command == "hold",
        "empty" => matches!(command, "inventory" | "stage"),
        "staged" => command == "stage",
        "ready" => command == "open",
        "released" => matches!(command, "open" | "freeze"),
        "frozen" | "retry" => {
            let (current, who): (i64, String) = conn.query_row(
                "SELECT id,operator FROM bring_in_audit WHERE workspace_id=?1 AND event='freeze' ORDER BY id DESC LIMIT 1",
                [id], |r| Ok((r.get(0)?,r.get(1)?)))?;
            ensure!(command != "freeze", "already frozen by {who} under hold {current}");
            ensure!(hold == Some(current), "expected the current hold ID");
            matches!(command, "inspect" | "repair") || (state == "frozen" && matches!(command, "retry-backup" | "thaw"))
        }
        "opening" => bail!(CLOSED),
        _ => false,
    };
    ensure!(allowed, "cannot run {command} at this checkpoint");
    Ok(())
}

impl Operation<'_> {
    pub(super) fn control(&self, command: &str, expected: Purchase<'_>, digest: &str, hold: Option<i64>) -> Result<()> {
        self.change(|tx, id, now| {
            permit(tx, id, command, hold)?;
            let target = check_target(tx, id, now, "open")?;
            let released = check_purchase(tx, id, expected, digest)?;
            match command {
                "open" if released => return Ok(()),
                "open" => {
                    tx.execute("UPDATE bring_ins SET released=1 WHERE workspace_id=?1", [id])?;
                    wake(tx, id, now)?;
                    return audit(tx, id, self.operator, "released", now, None, None);
                }
                "freeze" => {
                    crate::lifecycle::revoke_ingress(tx, id, target.generation)?;
                    tx.execute("UPDATE bring_ins SET operator_held=1 WHERE workspace_id=?1", [id])?;
                }
                "thaw" => {
                    tx.execute("UPDATE bring_ins SET operator_held=0 WHERE workspace_id=?1", [id])?;
                }
                "retry-backup" => {
                    tx.execute("UPDATE resources SET provision_step='verify_backup' WHERE workspace_id=?1", [id])?;
                }
                _ => bail!(USAGE),
            }
            if command != "freeze" {
                wake(tx, id, now)?;
            }
            audit(tx, id, self.operator, command, now, None, None)
        })
    }

    pub(super) async fn check_files(
        &self,
        worker: &Worker,
        expected: Purchase<'_>,
        source: Source,
        digest: &str,
        hold: i64,
        repair: Option<(String, String)>,
    ) -> Result<Vec<DamagedAttachment>> {
        let command = if repair.is_some() { "repair" } else { "inspect" };
        let check = |conn: &Connection, workspace: &str, now| {
            permit(conn, workspace, command, Some(hold))?;
            check_purchase(conn, workspace, expected, digest)?;
            let (step, review, ip, seed): (String, String, String, String) = conn.query_row(
                "SELECT r.provision_step,b.review_sha256,r.flycast_ip,b.seed FROM resources r JOIN bring_ins b
                 ON r.workspace_id=b.workspace_id WHERE r.workspace_id=?1",
                [workspace],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            Ok::<_, anyhow::Error>((check_target(conn, workspace, now, &step)?, review, ip, seed))
        };
        let (attempt, binding) = self.change(|conn, workspace, now| {
            let binding = check(conn, workspace, now)?;
            audit(conn, workspace, self.operator, command, now, None, None)?;
            let attempt = conn.last_insert_rowid();
            if let Some((storage, hash)) = &repair {
                conn.execute(
                    "UPDATE bring_in_audit SET storage_id=?2,expected_sha256=?3 WHERE id=?1",
                    params![attempt, storage, hash],
                )?;
            }
            Ok((attempt, binding))
        })?;
        let result = async {
            let id = self.id;
            let (allocation, review, ip, seed) = binding.clone();
            let ip = ip.parse::<Ipv6Addr>()?;
            ensure!(ip.segments()[0] == 0xfdaa);
            let address = SocketAddrV6::new(ip, 80, 0, 0);
            let keys = WorkspaceSecrets::load_escrowed(id, &*worker.keys).await?;
            let bucket = worker.storage(id).await?;
            ensure!(bucket.config.bucket == allocation.bucket);
            let sha = digest.to_owned();
            let (copy, bucket, keys, files) = tokio::task::spawn_blocking(move || {
                let copy = source.prepare(&sha, &keys, &bucket, &allocation, id)?;
                ensure!(copy.review == review);
                let files = copy.prepared.damaged(&bucket)?;
                Ok::<_, anyhow::Error>((copy, bucket, keys, files))
            })
            .await??;
            let Some((storage, hash)) = repair else { return Ok(files) };
            let file =
                files.into_iter().find(|f| f.storage_id == storage && f.sha256 == hash).context("no matching file")?;
            worker.core.confirm_attachment(address, keys.admin_token(), (seed.parse()?, &file)).await?;
            self.change(|conn, id, now| {
                ensure!(check(conn, id, now)? == binding);
                Ok(())
            })?;
            tokio::task::spawn_blocking(move || {
                let _dir = copy.dir;
                copy.prepared.repair(&bucket, &file)
            })
            .await??;
            Ok::<_, anyhow::Error>(Vec::new())
        }
        .await;
        self.change(|conn, _, _| {
            conn.execute(
                "UPDATE bring_in_audit SET result=?2 WHERE id=?1",
                params![attempt, if result.is_ok() { "verified" } else { "failed" }],
            )?;
            Ok(())
        })?;
        result.map_err(|_| anyhow::anyhow!("check the approved source, fenced catalogue and destination file"))
    }
}
