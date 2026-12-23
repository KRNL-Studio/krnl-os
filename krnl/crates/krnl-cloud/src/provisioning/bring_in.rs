//! Operator only. The worker owns machine creation and ingress throughout.
//! Never keep a control transaction open across provider calls.

use std::io::{IsTerminal, Read};
use std::path::Path;

use anyhow::{bail, ensure, Context, Result};
use krnl_api::hosted::provisioning::{parse_workspace_id, SEED, WORKSPACE_ROW};
use krnl_api::snapshot::bring_in::{from_backup, prepare as prepare_source, publish};
use krnl_api::storage_s3::{S3Client, S3Config};
use krnl_core::Table;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use krnl_store::sign_in::{self, Binding};
use krnl_store::{DbLock, Store};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{Worker, WorkspaceSecrets};
use crate::providers::fly::VOLUME_GB;
use crate::{Config, ControlDb};

mod recovery;

use recovery::permit;

/// What a new workspace's volume holds, less a tenth for the filesystem and the downloaded backup.
const VOLUME_ROOM: u64 = VOLUME_GB as u64 * (1 << 30) / 10 * 9;

const TOO_LARGE: Refused = Refused("checking its size. It would not fit its volume. Prune and vacuum the source first");

const USAGE: &str = "usage: krnl-cloud bring-in OPERATOR UUID COMMAND
  hold BUYER
  status
  inventory (backup|export) BUYER SLUG SOURCE_OWNER OBJECT_OR_FILE SHA256 [--keep]
  (backup|export) BUYER SLUG SOURCE_OWNER OBJECT_OR_FILE SHA256 (--confirm|--accept-human-access-loss) REVIEW_SHA256
  open BUYER SLUG SHA256
  freeze BUYER SLUG SHA256
  thaw BUYER SLUG SHA256 HOLD_ID
  retry-backup BUYER SLUG SHA256 HOLD_ID
  inspect (backup|export) BUYER SLUG SOURCE_OWNER OBJECT_OR_FILE SHA256 HOLD_ID
  repair (backup|export) BUYER SLUG SOURCE_OWNER OBJECT_OR_FILE SHA256 HOLD_ID STORAGE_ID FILE_SHA256
Add --inbox FILE SHA256 to every export command when the export has a private inbox archive.";

#[derive(Clone, Copy)]
struct Purchase<'a> {
    buyer: &'a str,
    slug: &'a str,
}

#[derive(Clone)]
struct Approval {
    review: String,
    accept_loss: bool,
}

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
    let _lock = if command == "status" {
        None
    } else {
        let lock = operator_lock(&config.database.path, id)?;
        clear_scratch(&std::env::temp_dir(), id, matches!(command.as_str(), "backup" | "export"))?;
        Some(lock)
    };
    let keep = Some(kept_copy(&std::env::temp_dir(), id));
    let op = Operation { db: &db, operator, id, clock: crate::now, keep, room: VOLUME_ROOM };
    match (command.as_str(), rest) {
        ("hold", [buyer]) => op.hold(buyer)?,
        ("status", []) => (),
        ("open" | "freeze", [buyer, slug, sha]) => op.control(command, Purchase { buyer, slug }, sha, None)?,
        ("thaw" | "retry-backup", [buyer, slug, sha, hold]) => {
            op.control(command, Purchase { buyer, slug }, sha, Some(hold.parse()?))?
        }
        _ => {
            let (kind, args) = match command.as_str() {
                "inventory" | "inspect" | "repair" => rest.split_first().context(USAGE)?,
                "backup" | "export" => (command, rest),
                _ => bail!(USAGE),
            };
            let (args, inbox) = take_inbox(args)?;
            ensure!(inbox.is_none() || kind == "export", USAGE);
            let [buyer, slug, owner, input, digest, flags @ ..] = args.as_slice() else { bail!(USAGE) };
            let purchase = Purchase { buyer, slug };
            ensure!(is_digest(digest), USAGE);
            let source = match kind.as_str() {
                "backup" => {
                    ensure!(!std::io::stdin().is_terminal(), "pipe the source settings over standard input");
                    let mut settings = Zeroizing::new(Vec::new());
                    std::io::stdin().take(16385).read_to_end(&mut settings)?;
                    ensure!(settings.len() <= 16384, "source settings are too large");
                    Source::backup(owner, input, &settings).map_err(|_| anyhow::anyhow!("invalid source settings"))?
                }
                "export" => Source::Export { email: owner.to_owned(), file: input.into(), inbox },
                _ => bail!(USAGE),
            };
            match (command.as_str(), flags) {
                ("inventory", flags) => {
                    let op = match flags {
                        [] => Operation { keep: None, ..op },
                        [flag] if flag == "--keep" => op,
                        _ => bail!(USAGE),
                    };
                    return op.stage(&worker, purchase, source, digest, None).await.map(drop);
                }
                ("inspect", [hold]) => {
                    let files = op.check_files(&worker, purchase, source, digest, hold.parse()?, None).await?;
                    println!("{}", serde_json::json!({"damaged":files}));
                }
                ("repair", [hold, storage, hash]) => {
                    let file = Some((storage.clone(), hash.clone()));
                    op.check_files(&worker, purchase, source, digest, hold.parse()?, file).await?;
                }
                ("backup" | "export", [flag, review]) => {
                    let accept_loss = flag == "--accept-human-access-loss";
                    ensure!(accept_loss || flag == "--confirm", USAGE);
                    let approval = Approval { review: review.clone(), accept_loss };
                    op.stage(&worker, purchase, source, digest, Some(approval)).await?;
                }
                _ => bail!(USAGE),
            }
        }
    }
    println!("{}", op.status()?);
    Ok(())
}

fn is_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// The private inbox archive that goes with an export, and its digest.
struct Inbox {
    file: std::path::PathBuf,
    sha256: String,
}

fn take_inbox(args: &[String]) -> Result<(Vec<String>, Option<Inbox>)> {
    let mut args = args.to_vec();
    let Some(at) = args.iter().position(|arg| arg == "--inbox") else { return Ok((args, None)) };
    ensure!(args.len() > at + 2, USAGE);
    let [_, file, sha256] = args.drain(at..at + 3).collect::<Vec<_>>().try_into().expect("three arguments");
    ensure!(is_digest(&sha256), USAGE);
    Ok((args, Some(Inbox { file: file.into(), sha256 })))
}

fn operator_lock(path: &Path, id: Uuid) -> Result<std::fs::File> {
    let mut options = std::fs::File::options();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file =
        options.create(true).truncate(false).write(true).open(path.with_extension(format!("{id}.bring-in.lock")))?;
    file.try_lock().context("workspace busy. No command ran and no freeze took effect")?;
    Ok(file)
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

/// Let the paused worker go on at once. It looks at a hold once a minute, and the source can take no
/// writes while it waits. A step that is backing off after a failure keeps its delay.
fn wake(conn: &Connection, id: &str, now: i64) -> Result<()> {
    conn.execute(
        "UPDATE jobs SET run_after = ?2 WHERE workspace_id = ?1 AND action = 'provision'
         AND lease_until IS NULL AND attempts = 0 AND run_after > ?2",
        params![id, now],
    )?;
    Ok(())
}

struct Operation<'a> {
    db: &'a ControlDb,
    operator: &'a str,
    id: Uuid,
    clock: fn() -> i64,
    /// Where an inventory leaves its checked copy, and where the approved run looks for it.
    keep: Option<std::path::PathBuf>,
    /// What the new volume can hold.
    room: u64,
}

impl Operation<'_> {
    fn change<T>(&self, f: impl FnOnce(&krnl_store::rusqlite::Transaction<'_>, &str, i64) -> Result<T>) -> Result<T> {
        self.db.with_connection(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let result = f(&tx, &self.id.to_string(), (self.clock)())?;
            tx.commit()?;
            Ok(result)
        })
    }

    fn hold(&self, buyer: &str) -> Result<()> {
        self.change(|conn, id, now| {
            permit(conn, id, "hold", None)?;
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

    /// Works before the hold too, so the operator can check who made the reservation.
    fn status(&self) -> Result<String> {
        self.db.with_connection(|conn| {
            Ok(conn.query_row(
                "SELECT json_object('workspace', w.id, 'buyer', coalesce(b.buyer, a.workos_subject),
             'buyerEmail', a.verified_email, 'bringIn', b.workspace_id IS NOT NULL, 'slug', coalesce(w.slug, s.slug), 'access', w.access_state,
             'step', r.provision_step, 'review', r.provision_review, 'generation', w.generation,
             'pinned', b.pinned_sha256, 'source', b.source_sha256, 'rows', b.rows, 'files', b.files, 'released', b.released,
             'sourceWorkspace', b.source_workspace, 'reviewSha256', b.review_sha256, 'lifecycle', r.lifecycle_step,
             'held', b.operator_held,
             'holdId', CASE WHEN b.operator_held THEN (SELECT max(id) FROM bring_in_audit WHERE workspace_id=w.id AND event='freeze') END,
             'heldBy', CASE WHEN b.operator_held THEN (SELECT operator FROM bring_in_audit WHERE workspace_id=w.id AND event='freeze' ORDER BY id DESC LIMIT 1) END, 'adopted', b.adopted, 'retentionDeadline', w.retention_deadline,
             'openingAttempted', b.opening_addr IS NOT NULL, 'lifecycleReview', r.lifecycle_review, 'verifiedBackup', r.last_verified_backup,
             'routed', r.upstream_addr IS NOT NULL AND w.access_state = 'active' AND w.billing_access_until > ?2)
             FROM workspaces w JOIN accounts a ON a.id = w.owner_id LEFT JOIN bring_ins b ON b.workspace_id = w.id
             LEFT JOIN resources r ON r.workspace_id = w.id LEFT JOIN slug_reservations s ON s.workspace_id = w.id
             WHERE w.id = ?1",
                params![self.id.to_string(), (self.clock)()],
                |row| row.get::<_, String>(0),
            )?)
        })
    }

    async fn stage(
        &self,
        worker: &Worker,
        expected: Purchase<'_>,
        source: Source,
        digest: &str,
        approval: Option<Approval>,
    ) -> Result<Option<String>> {
        let inventory = approval.is_none();
        let target = self.change(|conn, id, now| {
            permit(conn, id, if inventory { "inventory" } else { "stage" }, None)?;
            let (pinned, staged, reviewed): (Option<String>, bool, Option<String>) = conn
                .query_row(
                    "SELECT b.pinned_sha256, b.seed IS NOT NULL, b.review_sha256 FROM bring_ins b
                    JOIN workspaces w ON w.id = b.workspace_id JOIN accounts a ON a.id = w.owner_id
                    WHERE w.id = ?1 AND b.buyer = ?2 AND a.workos_subject = ?2 AND w.slug = ?3
                    AND (b.target_slug IS NULL OR b.target_slug = ?3)",
                    [id, expected.buyer, expected.slug],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .context("no hold for this workspace, buyer and slug")?;
            ensure!(pinned.as_deref().is_none_or(|sha| sha == digest), "this workspace already has a different source");
            if staged {
                let approved = approval.as_ref().context("this source is already staged")?;
                ensure!(reviewed.as_ref() == Some(&approved.review), "review differs from staged source");
                return Ok(None);
            }
            let target = check_target(conn, id, now, "machine")?;
            if !inventory {
                audit(conn, id, self.operator, source.event(), now, Some(digest), None)?;
            }
            Ok(Some(target))
        })?;
        let Some(target) = target else { return Ok(None) };
        // Error chains can include source rows or provider replies. Only report the step.
        let operation = async {
            let keys = WorkspaceSecrets::load_escrowed(self.id, &*worker.keys).await?;
            let bucket = worker.storage(self.id).await?;
            ensure!(bucket.config.bucket == target.bucket, "the escrow bucket differs from the allocation");
            let allocation = target.clone();
            let (id, db, clock, room) = (self.id, self.db.clone(), self.clock, self.room);
            let keep = self.keep.clone();
            let sha = digest.to_owned();
            tokio::task::spawn_blocking(move || {
                let kept = keep.as_ref().zip(approval.as_ref()).and_then(|(kept, approval)| {
                    let found = SourceCopy::take_kept(kept, &source, &sha, &keys, &allocation, id, &approval.review);
                    eprintln!("{}", if matches!(found, Ok(Some(_))) { "Using the kept copy." } else { "Reading the source." });
                    found.unwrap_or_default()
                });
                let copy = match kept {
                    Some(copy) => copy,
                    None => source.prepare(&sha, &keys, &bucket, &allocation, id)?,
                };
                ensure!(copy.prepared.restore_need()? <= room, TOO_LARGE);
                let review = copy.review.clone();
                let printed = serde_json::json!({"inventory": copy.report, "reviewSha256": review});
                let Some(approval) = approval else {
                    if let Some(kept) = keep {
                        copy.keep(&kept).context(Refused("keeping the checked copy"))?;
                    }
                    println!("{printed}");
                    return Ok((review, None));
                };
                println!("{printed}");
                let SourceCopy { prepared, seed, humans, workspace: source_workspace, dir, .. } = copy;
                ensure!(approval.review == review, Refused("matching the reviewed inventory"));
                ensure!(humans == 0 || approval.accept_loss, Refused("confirming --accept-human-access-loss"));

                // Pin before the first upload, even if the process dies before the final commit.
                db.with_connection(|conn| {
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let workspace = id.to_string();
                    ensure!(allocation == check_target(&tx, &workspace, clock(), "machine")?);
                    ensure!(
                        tx.execute(
                            "UPDATE bring_ins SET pinned_sha256 = ?2, source_workspace = ?3, review_sha256 = ?4, target_slug = ?5
                        WHERE workspace_id = ?1 AND (pinned_sha256 IS NULL OR (pinned_sha256 = ?2 AND review_sha256 = ?4))",
                            params![workspace, sha, source_workspace, review, allocation.slug]
                        )? == 1
                    );
                    tx.commit()?;
                    Ok(())
                })
                .context(Refused("pinning the source to this purchase"))?;
                let receipt = publish(prepared, keys.db_key(), &bucket, &dir.path().join("verify.db"), id)
                    .context(Refused("copying files or verifying the destination backup"))?;
                anyhow::Ok((review, Some((seed, receipt, humans))))
            })
            .await?
        }
        .await;
        let (seed, receipt, humans) = match operation {
            Ok((review, None)) => return Ok(Some(review)),
            Ok((_, Some(upload))) => upload,
            Err(error) => {
                let reason = error.downcast_ref::<Refused>().map_or("loading the escrowed keys or bucket", |e| e.0);
                if inventory {
                    bail!("inventory refused while {reason}");
                }
                self.change(|conn, id, now| audit(conn, id, self.operator, "refused", now, Some(digest), None))?;
                bail!("bring-in refused while {reason}");
            }
        };
        self.change(|conn, id, now| {
            ensure!(target == check_target(conn, id, now, "machine")?, "the target changed while staging");
            ensure!(
                conn.execute(
                    "UPDATE bring_ins SET source_sha256 = ?2, seed = ?3, object = ?4, rows = ?5, files = ?6
                WHERE workspace_id = ?1 AND seed IS NULL",
                    params![id, digest, seed.to_string(), receipt.object, receipt.rows, receipt.files]
                )? == 1
            );
            audit(conn, id, self.operator, "staged", now, Some(digest), Some(humans))?;
            wake(conn, id, now)
        })?;
        Ok(None)
    }
}

fn scratch_prefix(id: Uuid) -> String {
    format!("krnl-bring-in-{id}-")
}

/// A command that was killed leaves its copy of the database behind. Remove what earlier commands for this
/// workspace left. The caller holds the operator lock, so none of them is still running.
/// Only the approved run may use a copy that an inventory kept, so any other command removes that too.
fn clear_scratch(temp: &Path, id: Uuid, spare_kept: bool) -> std::io::Result<()> {
    let (prefix, kept) = (scratch_prefix(id), kept_copy(temp, id));
    for entry in std::fs::read_dir(temp)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && entry.file_name().to_string_lossy().starts_with(&prefix)
            && !(spare_kept && entry.path() == kept)
        {
            std::fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

/// Where `inventory --keep` leaves its copy. The database in it is encrypted with the new workspace's key.
fn kept_copy(temp: &Path, id: Uuid) -> std::path::PathBuf {
    temp.join(format!("{}kept", scratch_prefix(id)))
}

fn scratch(id: Uuid) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    builder.prefix(&scratch_prefix(id)).tempdir()
}

fn create_private(path: &Path) -> std::io::Result<()> {
    let mut options = std::fs::File::options();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.create_new(true).write(true).open(path)?;
    Ok(())
}

#[derive(Clone, PartialEq, Eq)]
struct Target {
    generation: i64,
    buyer: String,
    slug: String,
    bucket: String,
}

fn check_purchase(conn: &Connection, id: &str, expected: Purchase<'_>, digest: &str) -> Result<bool> {
    conn.query_row(
        "SELECT b.released FROM bring_ins b JOIN workspaces w ON w.id=b.workspace_id
        JOIN accounts a ON a.id=w.owner_id WHERE w.id=?1 AND b.source_sha256=?2
        AND b.buyer=?3 AND a.workos_subject=?3 AND w.slug=?4 AND b.target_slug=?4",
        params![id, digest, expected.buyer, expected.slug],
        |r| r.get(0),
    )
    .context("no matching staged source")
}

fn check_target(conn: &Connection, id: &str, now: i64, step: &str) -> Result<Target> {
    conn.query_row(
        "SELECT w.generation, b.buyer, r.r2_bucket_name, w.slug FROM bring_ins b
        JOIN workspaces w ON b.workspace_id = w.id JOIN accounts a ON a.id = w.owner_id
        JOIN resources r ON r.workspace_id = w.id WHERE w.id = ?1 AND w.access_state = 'active'
        AND w.billing_access_until > ?2 AND b.buyer = a.workos_subject
        AND r.provision_generation = w.generation AND r.provision_step = ?3 AND r.provision_review IS NULL
        AND r.upstream_addr IS NULL AND r.lifecycle_step IS NULL AND r.lifecycle_review IS NULL
        AND NOT EXISTS (SELECT 1 FROM cloud_people WHERE workspace = w.id)
        AND ((?3 = 'machine' AND r.fly_machine_id IS NULL AND r.installed_image_digest IS NULL
              AND r.last_verified_backup IS NULL AND b.seed IS NULL)
          OR (?3 IN ('open','verify_backup') AND r.last_verified_backup IS NOT NULL AND r.last_verified_backup_at IS NOT NULL
              AND b.seed IS NOT NULL))",
        params![id, now, step],
        |r| Ok(Target { generation: r.get(0)?, buyer: r.get(1)?, bucket: r.get(2)?, slug: r.get(3)? }),
    )
    .with_context(|| format!("need an entitled, unrouted workspace at the {step} checkpoint"))
}

enum Source {
    Backup { owner: String, object: String, storage: Box<S3Client>, key: Zeroizing<[u8; 32]> },
    Export { email: String, file: std::path::PathBuf, inbox: Option<Inbox> },
}

struct SourceCopy {
    prepared: krnl_api::snapshot::bring_in::Prepared,
    review: String,
    report: serde_json::Value,
    seed: Uuid,
    humans: usize,
    workspace: String,
    dir: tempfile::TempDir,
}

/// What a kept copy cannot say about itself. The report is bound to the review by its digest.
#[derive(serde::Serialize, serde::Deserialize)]
struct Kept {
    report: serde_json::Value,
    seed: Uuid,
}

fn review_digest(report: &serde_json::Value) -> Result<String> {
    Ok(hex::encode(Sha256::digest(serde_json::to_vec(report)?)))
}

impl SourceCopy {
    fn keep(self, kept: &Path) -> Result<()> {
        let Self { prepared, report, seed, dir, .. } = self;
        drop(prepared);
        create_private(&dir.path().join("kept.json"))?;
        std::fs::write(dir.path().join("kept.json"), serde_json::to_vec(&Kept { report, seed })?)?;
        // Naming the whole directory last means a stopped command never leaves half a copy to use.
        std::fs::rename(dir.path(), kept)?;
        Ok(())
    }

    /// The copy the reviewed inventory kept, checked again. None sends the caller back to the source.
    /// The copy is used up here: copying files out changes it, so a later run must not find it.
    fn take_kept(
        kept: &Path,
        source: &Source,
        sha: &str,
        keys: &WorkspaceSecrets,
        allocation: &Target,
        id: Uuid,
        review: &str,
    ) -> Result<Option<Self>> {
        if !kept.try_exists()? {
            return Ok(None);
        }
        let dir = scratch(id)?;
        let mine = dir.path().join("kept");
        std::fs::rename(kept, &mine)?;
        let Kept { report, seed } = serde_json::from_slice(&std::fs::read(mine.join("kept.json"))?)?;
        let is = |name: &str, value: &str| report[name].as_str() == Some(value);
        if review_digest(&report)? != review
            || !is("sourceSha256", sha)
            || !is("sourceOwner", source.owner())
            || !is("workspace", &id.to_string())
            || !is("buyer", &allocation.buyer)
            || !is("slug", &allocation.slug)
        {
            return Ok(None);
        }
        let db = mine.join("stage.db");
        let store = Store::open_for_serving(DbLock::take(&db)?, &db, keys.db_key(), true)?;
        let bound: Option<String> = store.read(|r| {
            Ok(r.conn().query_row("SELECT value FROM meta WHERE key = ?1", [SEED], |row| row.get(0)).optional()?)
        })?;
        let prepared = prepare_source(store)?;
        let same = bound == Some(seed.to_string())
            && report["tables"] == serde_json::json!(prepared.rows())
            && report["files"] == serde_json::json!(prepared.files())
            && is("fileInventorySha256", &prepared.file_inventory_sha256());
        let humans = report["loseSignIn"].as_array().context("no sign-in list")?.len();
        let workspace = report["sourceWorkspace"].as_str().context("no source workspace")?.to_owned();
        Ok(same.then(|| Self { prepared, review: review.into(), report, seed, humans, workspace, dir }))
    }
}

impl Source {
    fn owner(&self) -> &str {
        match self {
            Source::Backup { owner, .. } => owner,
            Source::Export { email, .. } => email,
        }
    }

    fn prepare(
        self,
        sha: &str,
        keys: &WorkspaceSecrets,
        bucket: &S3Client,
        allocation: &Target,
        id: Uuid,
    ) -> Result<SourceCopy> {
        let dir = scratch(id).context(Refused("creating scratch space"))?;
        let owner = self.owner().to_owned();
        let (store, token, notes) = self
            .load(&dir.path().join("stage.db"), sha, keys, bucket)
            .context(Refused("checking the source key, digest, inventory and files"))?;
        let seed = Uuid::new_v4();
        let origin = bind(&store, &token, &allocation.buyer, id, seed)
            .context(Refused("checking the owner and affected members"))?;
        let prepared = prepare_source(store).context(Refused("preparing the file and row inventory"))?;
        let mut report = serde_json::json!({
            "workspace": id, "buyer": allocation.buyer, "slug": allocation.slug,
            "sourceOwner": owner, "sourceWorkspace": origin.workspace, "sourceName": origin.name,
            "sourceSha256": sha, "loseSignIn": origin.people, "tables": prepared.rows(),
            "rows": prepared.rows().values().sum::<u64>(), "files": prepared.files(),
            "fileInventorySha256": prepared.file_inventory_sha256(),
        });
        report.as_object_mut().expect("an object").extend(notes);
        let review = review_digest(&report)?;
        Ok(SourceCopy { prepared, review, report, seed, humans: origin.people.len(), workspace: origin.workspace, dir })
    }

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

    /// The private copy, its owner's sign-in, and what else the operator must see before approving it.
    fn load(
        self,
        db: &Path,
        digest: &str,
        keys: &WorkspaceSecrets,
        target: &S3Client,
    ) -> Result<(Store, String, serde_json::Map<String, serde_json::Value>)> {
        let mut notes = serde_json::Map::new();
        match self {
            Self::Backup { owner, object, storage, key } => {
                ensure!(storage.config.bucket != target.config.bucket, "the source must have a separate bucket");
                let store = from_backup(db, &storage, &object, digest, &key, keys.db_key())?;
                Ok((store, format!("workos|{owner}"), notes))
            }
            Self::Export { email, file, inbox } => {
                create_private(db)?;
                let store = Store::open_for_serving(DbLock::take(db)?, db, keys.db_key(), true)?;
                let report = krnl_import::import_hosted_move(&store, &file, &email)?;
                ensure!(
                    hex::encode(report.archive_sha256) == digest
                        && report.missing_files == 0
                        && report.tables.values().all(|n| n.in_file == n.in_store + n.kept),
                    "incomplete export"
                );
                if report.dead_links > 0 {
                    notes.insert("deadLinks".into(), report.dead_links.into());
                }
                if let Some(Inbox { file, sha256 }) = inbox {
                    // Hash the same bytes that are read.
                    let archive = std::fs::read(file)?;
                    ensure!(hex::encode(Sha256::digest(&archive)) == sha256, "the inbox digest differs");
                    let mut found = serde_json::to_value(krnl_api::inbox_history::import_into_copy(&store, &archive)?)?;
                    found["sha256"] = sha256.into();
                    notes.insert("inbox".into(), found);
                }
                let token = format!("local|{}", store.device());
                Ok((store, token, notes))
            }
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
struct Refused(&'static str);

struct Origin {
    workspace: String,
    name: String,
    people: Vec<(String, String, String)>,
}

fn bind(store: &Store, token: &str, buyer: &str, id: Uuid, seed: Uuid) -> Result<Origin> {
    store.write(|w| {
        let conn = w.conn();
        let Binding::Bound { user_id, .. } = sign_in::bound_user(w, token)? else { bail!("source owner is unbound") };
        let buyer = format!("workos|{buyer}");
        let (workspace, name): (String, String) = conn.query_row(
            "SELECT id, doc ->> '$.name' FROM workspaces WHERE doc ->> '$.createdBy' = ?1 AND doc ->> '$.deletion' IS NULL
             AND (SELECT count(*) FROM workspaces) = 1
             AND NOT EXISTS (SELECT 1 FROM meta WHERE key GLOB 'cloud_workspace_*')
             AND NOT EXISTS (SELECT 1 FROM users WHERE doc ->> '$.deletion' IS NOT NULL OR
                    (id <> ?1 AND doc ->> '$.tokenIdentifier' = ?2))
             AND NOT EXISTS (SELECT 1 FROM deviceSignIns WHERE doc ->> '$.tokenIdentifier' = ?2 AND doc ->> '$.userId' <> ?1)",
            params![user_id, buyer], |r| Ok((r.get(0)?, r.get(1)?)))?;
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
            eprintln!("Review their keys before using --accept-human-access-loss with the review digest.");
        }
        krnl_api::snapshot::bring_in::rebind_access(w, &buyer, &user_id)?;
        conn.execute("INSERT INTO meta(key,value) VALUES ('cloud_workspace_id',?1),(?2,?3),(?4,?5)",
            params![id.to_string(),WORKSPACE_ROW,workspace,SEED,seed.to_string()])?;
        Ok(Origin { workspace, name, people })
    })
}

#[cfg(test)]
pub(crate) mod tests;
