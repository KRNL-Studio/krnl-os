//! Visits use the existing private provisioning channel. No control database admission.
use super::*;
use std::io::Write;

const USAGE: &str = "Usage: krnl-cloud ops-visit <workspace id> --reason \"why\"";
fn parse(args: &[String]) -> anyhow::Result<(Uuid, &str)> {
    let [id, flag, reason] = args else { anyhow::bail!(USAGE) };
    ensure!(
        flag == "--reason" && !reason.trim().is_empty() && reason.chars().count() <= 200,
        "Give a reason of 1 to 200 characters. {USAGE}"
    );
    Ok((Uuid::parse_str(id).context("Invalid workspace ID")?, reason))
}
pub(crate) async fn run(args: &[String], mut output: impl Write) -> anyhow::Result<()> {
    let (workspace, reason) = parse(args)?;
    let config = crate::Config::from_env().map_err(|_| anyhow::anyhow!("Invalid control plane configuration"))?;
    let worker = config.provisioning.context("Provisioning must be enabled")?;
    config.database.check_existing(false)?;
    let db = config.database.open()?;
    let domain = worker.binding.base_domain.clone();
    let machine = db
        .run(move |conn| {
            let sql = format!(
                "SELECT EXISTS(SELECT 1 FROM workspaces w JOIN resources r ON r.workspace_id=w.id
 WHERE w.id=?1 AND {} AND r.sleep_step IS NULL AND w.observed_state='ready')",
                sleep::OPEN
            );
            let id = workspace.to_string();
            ensure!(
                conn.query_row(&sql, params![id, crate::now()], |r| r.get::<_, bool>(0))?,
                "This workspace is closed or asleep. Ask its owner to open it first."
            );
            binding(conn, &id, &domain)
        })
        .await?;
    let keys = WorkspaceSecrets::load_escrowed(workspace, &*worker.keys)
        .await
        .map_err(|_| anyhow::anyhow!("Could not open the workspace keys."))?;
    let target = machine.target().map_err(|_| anyhow::anyhow!("This workspace is unavailable."))?;
    let core = PrivateCore::new().map_err(|_| anyhow::anyhow!("Could not start the core client."))?;
    let code = core.visit(&target, keys.admin_token(), workspace, reason).await?;
    // The fragment never reaches the gateway. Only the operator's terminal receives the link.
    writeln!(output, "https://{}/support#{}", machine.host, code)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_reason_is_required_and_preserved() {
        let id = Uuid::from_u128(1).to_string();
        for reason in [String::new(), " ".into(), "x".repeat(201)] {
            assert!(parse(&[id.clone(), "--reason".into(), reason]).is_err())
        }
        assert!(parse(std::slice::from_ref(&id)).is_err());
        assert!(parse(&[id.clone(), "--force".into(), "why".into()]).is_err());
        assert_eq!(parse(&[id, "--reason".into(), "  Check  ".into()]).unwrap().1, "  Check  ");
    }
}
