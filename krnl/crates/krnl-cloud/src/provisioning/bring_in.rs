//! Operator only. The worker owns machine creation and ingress throughout.
//! Never keep a control transaction open across provider calls.

use std::io::{IsTerminal, Read};
use std::path::Path;

use anyhow::{bail, ensure, Context, Result};
use krnl_api::hosted::provisioning::{parse_workspace_id, SEED, WORKSPACE_ROW};
use krnl_api::snapshot::bring_in::{from_backup, publish};
use krnl_api::storage_s3::{S3Client, S3Config};
use krnl_core::Table;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use krnl_store::sign_in::{self, Binding};
use krnl_store::{DbLock, Store};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{Worker, WorkspaceSecrets};
use crate::{Config, ControlDb};

const USAGE: &str = "usage: krnl-cloud bring-in OPERATOR UUID hold BUYER_SUBJECT | status | backup SOURCE_SUBJECT OBJECT SHA256 [--accept-human-access-loss] | export OWNER_EMAIL FILE SHA256 [--accept-human-access-loss] | open SHA256";

pub async fn run_bring_in_command(args: &[String]) -> Result<()> {
    let [operator, workspace, command, rest @ ..] = args else { bail!(USAGE) };
    ensure!(
        !operator.is_empty()
            && operator.len() <= 64
            && operator != "worker"
            && operator.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        USAGE
    );
    let id = parse_workspace_id(workspace)?;
    let config = Config::from_env()?;
    config.database.check_existing(false)?;
    let db = config.database.open()?;
    let worker = config.provisioning.context("bring-in requires billing and escrow")?;
    // The control plane has one volume. Serialise operators even across a
    // long upload. The kernel drops the lock on exit, including a crash.
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(config.database.path.with_extension("bring-in.lock"))?;
    if command != "status" {
        lock.try_lock().context("another bring-in command is running")?;
    }
    let op = Operation { db: &db, operator, id, clock: crate::now };
    match (command.as_str(), rest) {
        ("hold", [buyer]) => op.hold(buyer)?,
        ("status", []) => (),
        ("open", [digest]) => op.release(digest)?,
        ("backup" | "export", [owner, input, digest, flags @ ..]) => {
            let accept = match flags {
                [] => false,
                [flag] if flag == "--accept-human-access-loss" => true,
                _ => bail!(USAGE),
            };
            ensure!(
                digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                USAGE
            );
            let source = if command == "backup" {
                ensure!(!std::io::stdin().is_terminal(), "pipe the source settings over standard input");
                let mut settings = Zeroizing::new(Vec::new());
                std::io::stdin().take(16385).read_to_end(&mut settings)?;
                ensure!(settings.len() <= 16384, "source settings are too large");
                Source::backup(owner, input, &settings).map_err(|_| anyhow::anyhow!("invalid source settings"))?
            } else {
                Source::Export { email: owner.to_owned(), file: input.into() }
            };
            op.stage(&worker, source, digest, accept).await?;
        }
        _ => bail!(USAGE),
    }
    op.status()
}

pub(super) fn audit(
    conn: &Connection,
    id: &str,
    operator: &str,
    event: &str,
    now: i64,
    digest: Option<&str>,
    humans: Option<usize>,
) -> Result<()> {
    conn.execute("INSERT INTO bring_in_audit(workspace_id, occurred_at, operator, event, generation, source_sha256, other_humans)
        SELECT w.id, ?2, ?3, ?4, w.generation, coalesce(?5, b.source_sha256), ?6
        FROM workspaces w JOIN bring_ins b ON b.workspace_id = w.id WHERE w.id = ?1",
        params![id, now, operator, event, digest, humans])?;
    Ok(())
}

struct Operation<'a> {
    db: &'a ControlDb,
    operator: &'a str,
    id: Uuid,
    clock: fn() -> i64,
}

impl Operation<'_> {
    fn change<T>(&self, f: impl FnOnce(&Connection, &str, i64) -> Result<T>) -> Result<T> {
        self.db.with_connection(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let result = f(&tx, &self.id.to_string(), (self.clock)())?;
            tx.commit()?;
            Ok(result)
        })
    }

    fn hold(&self, buyer: &str) -> Result<()> {
        self.change(|conn, id, now| {
            let existing: Option<String> = conn
                .query_row("SELECT buyer FROM bring_ins WHERE workspace_id = ?1", [id], |row| row.get(0))
                .optional()?;
            if let Some(held) = existing {
                ensure!(buyer == held, "buyer differs from the hold");
                return Ok(());
            }
            let changed = conn.execute(
                "INSERT INTO bring_ins(workspace_id, buyer)
                SELECT w.id, a.workos_subject FROM workspaces w JOIN accounts a ON a.id = w.owner_id
                JOIN slug_reservations s ON s.workspace_id = w.id
                WHERE w.id = ?1 AND a.workos_subject = ?2 AND w.access_state = 'pending_checkout'
                  AND w.slug IS NULL AND s.expires_at > ?3
                  AND NOT EXISTS (SELECT 1 FROM resources WHERE workspace_id = w.id)",
                params![id, buyer, now],
            )?;
            ensure!(changed == 1, "need a fresh, unprovisioned reservation for this buyer before checkout");
            audit(conn, id, self.operator, "held", now, None, None)
        })
    }

    fn status(&self) -> Result<()> {
        let status = self.db.with_connection(|conn| {
            Ok(conn.query_row(
                "SELECT json_object('workspace', w.id, 'slug', coalesce(w.slug, s.slug), 'access', w.access_state,
             'step', r.provision_step, 'review', r.provision_review, 'generation', w.generation,
             'pinned', b.pinned_sha256, 'source', b.source_sha256, 'rows', b.rows, 'files', b.files, 'released', b.released,
             'verifiedBackup', r.last_verified_backup, 'routed', r.upstream_addr IS NOT NULL)
             FROM bring_ins b JOIN workspaces w ON b.workspace_id = w.id
             LEFT JOIN resources r ON r.workspace_id = w.id LEFT JOIN slug_reservations s ON s.workspace_id = w.id
             WHERE w.id = ?1",
                [self.id.to_string()],
                |row| row.get::<_, String>(0),
            )?)
        })?;
        println!("{status}");
        Ok(())
    }

    fn release(&self, digest: &str) -> Result<()> {
        self.change(|conn, id, now| {
            let released: bool = conn
                .query_row(
                    "SELECT released FROM bring_ins WHERE workspace_id = ?1 AND source_sha256 = ?2",
                    [id, digest],
                    |r| r.get(0),
                )
                .context("no matching staged source")?;
            if released {
                return Ok(());
            }
            check_target(conn, id, now, "open")?;
            conn.execute("UPDATE bring_ins SET released = 1 WHERE workspace_id = ?1", [id])?;
            audit(conn, id, self.operator, "released", now, None, None)
        })
    }

    async fn stage(&self, worker: &Worker, source: Source, digest: &str, accept: bool) -> Result<()> {
        let target = self.change(|conn, id, now| {
            let (pinned, staged): (Option<String>, bool) = conn
                .query_row(
                    "SELECT pinned_sha256, seed IS NOT NULL FROM bring_ins WHERE workspace_id = ?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .context("no hold for this workspace")?;
            ensure!(pinned.as_deref().is_none_or(|sha| sha == digest), "this workspace already has a different source");
            if staged {
                return Ok(None);
            }
            let target = check_target(conn, id, now, "machine")?;
            audit(conn, id, self.operator, source.event(), now, Some(digest), None)?;
            Ok(Some(target))
        })?;
        let Some(target) = target else { return Ok(()) };
        // Error chains can include source rows or provider replies. Only report the step.
        let operation = async {
            let keys = WorkspaceSecrets::load_escrowed(self.id, &*worker.keys).await?;
            let bucket = worker.storage(self.id).await?;
            ensure!(bucket.config.bucket == target.bucket, "the escrow bucket differs from the allocation");
            let allocation = target.clone();
            let (id, db, clock) = (self.id, self.db.clone(), self.clock);
            let sha = digest.to_owned();
            tokio::task::spawn_blocking(move || {
                let dir = tempfile::Builder::new()
                    .prefix("krnl-bring-in-")
                    .tempdir()
                    .context(Refused("creating scratch space"))?;
                let (store, token) = source
                    .load(&dir.path().join("stage.db"), &sha, &keys, &bucket)
                    .context(Refused("checking the source key, digest, inventory and files"))?;
                let seed = Uuid::new_v4();
                let humans = bind(&store, &token, &allocation.buyer, id, seed, accept)
                    .context(Refused("checking the owner and affected members"))?;
                // Pin before the first upload, even if the process dies before the final commit.
                db.with_connection(|conn| {
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let workspace = id.to_string();
                    ensure!(allocation == check_target(&tx, &workspace, clock(), "machine")?);
                    ensure!(
                        tx.execute(
                            "UPDATE bring_ins SET pinned_sha256 = ?2 WHERE workspace_id = ?1
                        AND (pinned_sha256 IS NULL OR pinned_sha256 = ?2)",
                            params![workspace, sha]
                        )? == 1
                    );
                    tx.commit()?;
                    Ok(())
                })
                .context(Refused("pinning the source to this purchase"))?;
                let receipt = publish(store, keys.db_key(), &bucket, &dir.path().join("verify.db"), id)
                    .context(Refused("copying files or verifying the destination backup"))?;
                anyhow::Ok((seed, receipt, humans))
            })
            .await?
        }
        .await;
        let reason = self.change(|conn, id, now| {
            let (seed, receipt, humans) = match operation {
                Ok(result) => result,
                Err(error) => {
                    audit(conn, id, self.operator, "refused", now, Some(digest), None)?;
                    return Ok(Some(
                        error.downcast_ref::<Refused>().map_or("loading the escrowed keys or bucket", |e| e.0),
                    ));
                }
            };
            ensure!(target == check_target(conn, id, now, "machine")?, "the target changed while staging");
            ensure!(
                conn.execute(
                    "UPDATE bring_ins SET source_sha256 = ?2, seed = ?3, object = ?4, rows = ?5, files = ?6
                WHERE workspace_id = ?1 AND seed IS NULL",
                    params![id, digest, seed.to_string(), receipt.object, receipt.rows, receipt.files]
                )? == 1
            );
            audit(conn, id, self.operator, "staged", now, Some(digest), Some(humans))?;
            Ok(None)
        })?;
        if let Some(reason) = reason {
            bail!("bring-in refused while {reason}");
        }
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Target {
    generation: i64,
    buyer: String,
    bucket: String,
}

fn check_target(conn: &Connection, id: &str, now: i64, step: &str) -> Result<Target> {
    conn.query_row(
        "SELECT w.generation, b.buyer, r.r2_bucket_name FROM bring_ins b
        JOIN workspaces w ON b.workspace_id = w.id JOIN accounts a ON a.id = w.owner_id
        JOIN resources r ON r.workspace_id = w.id WHERE w.id = ?1 AND w.access_state = 'active'
        AND w.billing_access_until > ?2 AND b.buyer = a.workos_subject
        AND r.provision_generation = w.generation AND r.provision_step = ?3 AND r.provision_review IS NULL
        AND r.upstream_addr IS NULL AND r.lifecycle_step IS NULL
        AND ((?3 = 'machine' AND r.fly_machine_id IS NULL AND r.installed_image_digest IS NULL
              AND r.last_verified_backup IS NULL AND b.seed IS NULL)
          OR (?3 = 'open' AND r.last_verified_backup IS NOT NULL AND r.last_verified_backup_at IS NOT NULL
              AND b.seed IS NOT NULL))",
        params![id, now, step],
        |r| Ok(Target { generation: r.get(0)?, buyer: r.get(1)?, bucket: r.get(2)? }),
    )
    .with_context(|| format!("need an entitled, unrouted workspace at the {step} checkpoint"))
}

enum Source {
    Backup { owner: String, object: String, storage: Box<S3Client>, key: Zeroizing<[u8; 32]> },
    Export { email: String, file: std::path::PathBuf },
}

impl Source {
    fn event(&self) -> &'static str {
        match self {
            Self::Backup { .. } => "backup_started",
            Self::Export { .. } => "export_started",
        }
    }

    fn backup(owner: &str, object: &str, settings: &[u8]) -> Result<Self> {
        let env: std::collections::HashMap<&str, &str> = serde_json::from_slice(settings)?;
        let get = |name: &str| env.get(name).map(|value| value.to_string());
        let key = crate::config_key(get, "KRNL_DB_KEY_HEX")?;
        let config = S3Config::from_env(get)?.context("missing source bucket")?;
        ensure!(
            config.endpoint.scheme() == "https"
                && config.endpoint.username().is_empty()
                && config.endpoint.password().is_none()
                && config.endpoint.path() == "/"
                && config.endpoint.fragment().is_none()
        );
        Ok(Self::Backup { owner: owner.into(), object: object.into(), storage: Box::new(S3Client::new(config)), key })
    }

    fn load(self, db: &Path, digest: &str, keys: &WorkspaceSecrets, target: &S3Client) -> Result<(Store, String)> {
        match self {
            Self::Backup { owner, object, storage, key } => {
                ensure!(storage.config.bucket != target.config.bucket, "the source must have a separate bucket");
                let store = from_backup(db, &storage, &object, digest, &key, keys.db_key())?;
                Ok((store, format!("workos|{owner}")))
            }
            Self::Export { email, file } => {
                let store = Store::open_for_serving(DbLock::take(db)?, db, keys.db_key(), true)?;
                let report = krnl_import::import_hosted_move(&store, &file, &email)?;
                ensure!(
                    hex::encode(report.archive_sha256) == digest
                        && report.missing_files == 0
                        && report.tables.values().all(|n| n.in_file == n.in_store + n.kept),
                    "incomplete export"
                );
                let token = format!("local|{}", store.device());
                Ok((store, token))
            }
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct Refused(&'static str);

fn bind(store: &Store, token: &str, buyer: &str, id: Uuid, seed: Uuid, accept: bool) -> Result<usize> {
    store.write(|w| {
        let conn = w.conn();
        let Binding::Bound { user_id, .. } = sign_in::bound_user(w, token)? else { bail!("source owner is unbound") };
        let buyer = format!("workos|{buyer}");
        let workspace: String = conn.query_row(
            "SELECT id FROM workspaces WHERE doc ->> '$.createdBy' = ?1 AND doc ->> '$.deletion' IS NULL
             AND (SELECT count(*) FROM workspaces) = 1
             AND NOT EXISTS (SELECT 1 FROM meta WHERE key GLOB 'cloud_workspace_*')
             AND NOT EXISTS (SELECT 1 FROM users WHERE doc ->> '$.deletion' IS NOT NULL OR
                    (id <> ?1 AND doc ->> '$.tokenIdentifier' = ?2))
             AND NOT EXISTS (SELECT 1 FROM deviceSignIns WHERE doc ->> '$.tokenIdentifier' = ?2 AND doc ->> '$.userId' <> ?1)",
            params![user_id, buyer], |r| r.get(0))?;
        ensure!(w.get(Table::Users, &user_id)?.is_some());
        let mut people = Vec::new();
        let mut owners = 0;
        {
            let mut members = conn.prepare("SELECT id, doc ->> '$.userId', doc ->> '$.name', doc ->> '$.role'
                FROM members WHERE doc ->> '$.kind' = 'human' AND coalesce(doc ->> '$.removed', 0) = 0
                AND doc ->> '$.workspaceId' = ?1 ORDER BY id")?;
            let mut rows = members.query([&workspace])?;
            while let Some(row) = rows.next()? {
                let role: String = row.get(3)?;
                if role == "owner" {
                    ensure!(row.get::<_,String>(1)? == user_id, "unrecognised owner");
                    owners += 1;
                } else {
                    people.push((row.get::<_,String>(0)?, row.get::<_,String>(2)?, role));
                }
            }
        }
        ensure!(owners == 1, "need one active owner");
        if !people.is_empty() {
            eprintln!("These people will lose Cloud sign-in. Their agent and API keys may still work.");
            for (member, name, role) in &people {
                eprintln!("{name:?} ({role:?}, {member:?})");
            }
            if !accept {
                eprintln!("Review their keys and repeat with --accept-human-access-loss to continue.");
                bail!("access loss requires acknowledgement");
            }
        }
        krnl_api::snapshot::bring_in::rebind_access(w, &buyer, &user_id)?;
        conn.execute("INSERT INTO meta(key,value) VALUES ('cloud_workspace_id',?1),(?2,?3),(?4,?5)",
            params![id.to_string(),WORKSPACE_ROW,workspace,SEED,seed.to_string()])?;
        Ok(people.len())
    })
}

#[cfg(test)]
mod tests;
