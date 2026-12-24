use std::io::Write;

use anyhow::{bail, ensure, Context, Result};
use uuid::Uuid;

use super::{backup, upgrade, write_json, ControlDb};
use crate::provisioning::restore::{self, Request};

const USAGE: &str = "Usage:
  krnl-cloud ops-restore-workspace <workspace id> [--backup <object> | --replace-running] [--dry-run]";

fn parse(args: &[String]) -> Result<Request> {
    let mut args = args.iter().map(String::as_str);
    let workspace = Uuid::parse_str(args.next().context(USAGE)?).context("Invalid workspace ID")?;
    let mut request = Request { workspace, backup: None, replace_running: false, dry_run: false };
    while let Some(arg) = args.next() {
        match arg {
            "--backup" if request.backup.is_none() && !request.replace_running => {
                let object = args.next().context(USAGE)?;
                // The receipt of an update can name the last changes after a whole copy.
                ensure!(
                    ["backups", "changes"]
                        .iter()
                        .any(|kind| object.starts_with(&format!("workspaces/{workspace}/{kind}/"))),
                    "Expected a backup object for this workspace"
                );
                request.backup = Some(object.into());
            }
            "--replace-running" if !request.replace_running && request.backup.is_none() => {
                request.replace_running = true
            }
            "--dry-run" if !request.dry_run => request.dry_run = true,
            _ => bail!(USAGE),
        }
    }
    Ok(request)
}

pub(super) async fn run(args: &[String], mut output: impl Write) -> Result<()> {
    if matches!(args, [s] if s == "--help" || s == "-h") {
        return Ok(writeln!(output, "{USAGE}")?);
    }
    let request = parse(args)?;
    let config = crate::Config::from_env().map_err(|_| anyhow::anyhow!("Invalid control plane configuration"))?;
    let worker = config.provisioning.context("Billing and provisioning must be enabled")?;
    let database = config.database;
    database.check_existing(false)?;
    let _lock = if request.dry_run { None } else { Some(upgrade::lock(&database, request.workspace)?) };
    let db = if request.dry_run {
        ControlDb::from_connection(backup::open_existing(&database)?, &database.key)
    } else {
        database.open()?
    };
    let result = restore::execute(&db, &worker, &request, crate::now).await?;
    write_json(output, &result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_named_copy_cannot_be_overridden_by_a_final_backup() {
        let id = Uuid::nil().to_string();
        let args = [id.clone(), "--backup".into(), format!("workspaces/{id}/backups/object"), "--dry-run".into()];
        assert!(parse(&args).unwrap().dry_run);
        for extra in ["--replace-running", "--dry-run", "--backup", "--force"] {
            let mut invalid = args.to_vec();
            invalid.push(extra.into());
            assert!(parse(&invalid).is_err());
        }
        assert!(parse(&args[..2]).is_err());
        let named = |kind: &str| parse(&[id.clone(), "--backup".into(), format!("workspaces/{id}/{kind}/object")]);
        assert!(named("changes").is_ok() && named("exports").is_err());
        assert!(parse(&[id, "--replace-running".into()]).unwrap().replace_running);
    }
}
