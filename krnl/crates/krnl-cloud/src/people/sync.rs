//! Retry unfinished changes. Check each membership before extending its short lease.
use super::*;
use crate::providers::secrets::WorkspaceSecrets;
use krnl_api::hosted::provisioning::{AccountChange, PersonChange};

const LEASE: i64 = 90;
const CONFIRM_DEPARTURE: i64 = 15 * 60;
/// Stands for the organisation membership on Solo, which has no organisation. Only the core lets a guest in.
const IN_CORE: &str = "core";

struct Job {
    target: Target,
    /// None on Solo.
    organisation: Option<String>,
    change: PersonChange,
    membership: Option<String>,
    account: String,
    active: bool,
    missing_since: Option<i64>,
    pending: Option<i64>,
    deadline: Option<i64>,
}

fn job(c: &Connection, id: &str) -> Result<Option<Job>> {
    let row = c
        .query_row(
            "SELECT p.workspace,p.email,p.role,p.member,p.revision,p.membership,p.state,a.workos_subject,a.id,
                    p.missing_since,p.pending_core,p.deletion_at,p.projects,p.levels
          FROM cloud_people p JOIN accounts a ON a.id=p.account WHERE p.id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get(1)?,
                    r.get::<_, String>(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get::<_, Option<i64>>(10)?,
                    r.get(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, String>(13)?,
                ))
            },
        )
        .optional()?;
    let Some((
        ws,
        email,
        role,
        member,
        revision,
        membership,
        status,
        subject,
        account,
        missing_since,
        pending,
        deadline,
        projects,
        levels,
    )) = row
    else {
        return Ok(None);
    };
    let Some(target) = gateway::routed(c, &ws)? else { return Ok(None) };
    let organisation = target.workos_org.clone();
    let change = PersonChange {
        workspace: Uuid::parse_str(&ws)?,
        organisation: organisation.clone(),
        subject,
        email,
        role: (status != "removing").then_some(role),
        member,
        projects: serde_json::from_str(&projects)?,
        levels: serde_json::from_str(&levels)?,
        revision,
        account: match deadline {
            Some(0) => Some(AccountChange::Delete),
            Some(at) => Some(AccountChange::Lock { at }),
            None if pending.is_some() && status == "active" => Some(AccountChange::Cancel),
            _ => None,
        },
    };
    Ok(Some(Job {
        target,
        // A Solo guest whose workspace now has an organisation joins it like anyone else.
        membership: membership.filter(|m| organisation.is_none() || m != IN_CORE),
        organisation,
        change,
        account,
        active: status == "active",
        missing_since,
        pending,
        deadline,
    }))
}

pub(crate) async fn reconcile(state: &Dashboard, id: String) -> Result<()> {
    reconcile_with_clock(state, id, now).await
}

pub(crate) async fn reconcile_with_clock(state: &Dashboard, id: String, clock: impl FnOnce() -> i64) -> Result<()> {
    let lock = state
        .refresh_lock(keyed_hash(&state.flow_key, id.as_bytes()))
        .map_err(|_| anyhow::anyhow!("membership lock unavailable"))?;
    let _guard = lock.lock().await;
    let worker = state.provisioning.as_ref().context("no workspace worker")?;
    let key = id.clone();
    let at = clock();
    let Job { target, organisation: org, mut change, membership, account, active, missing_since, pending, deadline } =
        state
            .db
            .run(move |c| {
                account::expire(c, &key, at)?;
                job(c, &key)
            })
            .await?
            .context("workspace unavailable")?;
    if let Some(seq) = pending {
        state.gateway.disconnect_unattributed(&target.id);
        state.gateway.disconnect_person(&target.id, &account);
        change.revision = seq;
        let change_member = change.member.clone();
        let keys = WorkspaceSecrets::load_escrowed(change.workspace, &*worker.keys).await?;
        let _using = worker.engage(&state.db, &target.id).await?;
        let member = provisioning::core::change_person(target.upstream, keys.admin_token(), change).await?;
        ensure!(!active || member == change_member, "missing core member");
        let key = id.clone();
        state
            .db
            .run(move |c| {
                ensure!(
                    c.execute(
                        "UPDATE cloud_people SET pending_core=NULL WHERE id=? AND pending_core=?",
                        params![key, seq]
                    )? == 1,
                    "superseded"
                );
                Ok(())
            })
            .await?;
        if active {
            return Ok(());
        }
        return finish_removal(state, id, seq, membership, deadline).await;
    }
    let org = org.as_deref();
    let subject = &change.subject;
    let mut revision = change.revision;
    let mut membership = membership;
    if change.role.is_some() {
        if let Some(mid) = membership.as_ref() {
            let here = match org {
                Some(org) => worker.workos.present(org, subject, mid).await?,
                None => true,
            };
            if !here {
                // A missing membership cuts access immediately. Require a second
                // observation and the right environment before deleting any data.
                let departed = match missing_since {
                    Some(since) if at - since < CONFIRM_DEPARTURE => return Ok(()),
                    Some(_) => {
                        let org = org.context("only an organisation loses a member")?;
                        worker.workos.confirm_organisation(change.workspace, org).await?;
                        true
                    }
                    None => false,
                };
                let ws = target.id.clone();
                let key = id.clone();
                let person = account.clone();
                revision = state
                    .db
                    .run(move |c| {
                        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
                        let (event, sql) = if departed {
                            (
                                "team.departed",
                                "UPDATE cloud_people SET revision=?1,state='removing',membership=NULL,
                                  pending_core=CASE WHEN deletion_at IS NOT NULL THEN ?1 END
                           WHERE id=?2 AND revision=?3 AND pending_core IS NULL AND missing_since IS NOT NULL AND missing_since<=?4",
                            )
                        } else {
                            (
                                "team.unconfirmed",
                                "UPDATE cloud_people SET revision=?1,confirmed_until=0,missing_since=?4
                           WHERE id=?2 AND revision=?3 AND pending_core IS NULL AND missing_since IS NULL",
                            )
                        };
                        db::audit(&tx, &person, Some(&ws), event, at)?;
                        let next = tx.last_insert_rowid();
                        let cutoff = if departed { at - CONFIRM_DEPARTURE } else { at };
                        ensure!(tx.execute(sql, params![next, key, revision, cutoff])? == 1, "superseded");
                        tx.commit()?;
                        Ok(next)
                    })
                    .await?;
                state.gateway.disconnect_person(&target.id, &account);
                if !departed {
                    return Ok(());
                }
                change.role = None;
                change.revision = revision;
                membership = None;
            }
        } else {
            let mid = match org {
                Some(org) => worker.workos.join(org, subject, &id).await?,
                None => IN_CORE.into(),
            };
            let key = id.clone();
            // Keep the remote id even if removal raced the provider call.
            let stored = mid.clone();
            let current = state
                .db
                .run(move |c| {
                    c.execute("UPDATE cloud_people SET membership=? WHERE id=?", params![stored, key])?;
                    Ok(c.query_row("SELECT revision FROM cloud_people WHERE id=?", [key], |r| r.get::<_, i64>(0))?)
                })
                .await?;
            ensure!(current == revision, "superseded");
            membership = Some(mid);
        }
    }
    let removing = change.role.is_none();
    let mut member = change.member.clone();
    if !active || removing {
        let keys = WorkspaceSecrets::load_escrowed(change.workspace, &*worker.keys).await?;
        let _using = worker.engage(&state.db, &target.id).await?;
        member = provisioning::core::change_person(target.upstream, keys.admin_token(), change).await?;
    }
    if removing {
        return finish_removal(state, id, revision, membership, deadline).await;
    }
    ensure!(member.is_some(), "missing core member");
    state
        .db
        .run(move |c| {
            ensure!(
                c.execute(
                    "UPDATE cloud_people SET state='active',projects='[]',levels='{}',member=?,confirmed_until=?,missing_since=NULL
                WHERE id=? AND revision=? AND membership IS NOT NULL",
                    params![member, at + LEASE, id, revision]
                )? == 1,
                "superseded"
            );
            Ok(())
        })
        .await?;
    Ok(())
}

async fn finish_removal(
    state: &Dashboard,
    id: String,
    revision: i64,
    membership: Option<String>,
    deadline: Option<i64>,
) -> Result<()> {
    if let Some(mid) = membership.filter(|m| m != IN_CORE) {
        state.provisioning.as_ref().context("no workspace worker")?.workos.leave(&mid).await?;
    }
    state
        .db
        .run(move |c| {
            let sql = if deadline.is_some_and(|at| at > 0) {
                "UPDATE cloud_people SET membership=NULL,pending_core=NULL WHERE id=? AND revision=?"
            } else {
                "DELETE FROM cloud_people WHERE id=? AND revision=?"
            };
            Ok(c.execute(sql, params![id, revision])?)
        })
        .await?;
    Ok(())
}

/// Ask the workspace's core about sharing, or with no projects only who its guests are. Sharing may have
/// stopped there: a guest it no longer lists has left, so their admission ends here too and their place is
/// free. Rows are read before the core answers, and one that changed since is left for the next time.
pub(crate) async fn ask(
    state: &Dashboard,
    workspace: &str,
    by: Option<&str>,
    member: Option<&str>,
    projects: &[String],
) -> Result<Checked> {
    let worker = state.provisioning.as_ref().context("no workspace worker")?;
    let _using = worker.engage(&state.db, workspace).await?;
    ask_awake(state, workspace, by, member, projects).await
}

async fn ask_awake(
    state: &Dashboard,
    workspace: &str,
    by: Option<&str>,
    member: Option<&str>,
    projects: &[String],
) -> Result<Checked> {
    let worker = state.provisioning.as_ref().context("no workspace worker")?;
    let (ws, by) = (workspace.to_owned(), by.map(String::from));
    let (target, by, listed) = state
        .db
        .run(move |c| {
            let target = gateway::routed(c, &ws)?.context("workspace unavailable")?;
            let subject = |id| c.query_row("SELECT workos_subject FROM accounts WHERE id=?", [id], |r| r.get(0));
            let by: Option<String> = by.map(subject).transpose()?;
            let mut stmt = c.prepare(
                "SELECT id,account,revision,member FROM cloud_people WHERE workspace=? AND role='guest'
                 AND state='active' AND deletion_at IS NULL AND pending_core IS NULL",
            )?;
            let listed = stmt
                .query_map([&ws], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            Ok((target, by, listed))
        })
        .await?;
    let keys = WorkspaceSecrets::load_escrowed(Uuid::parse_str(&target.id)?, &*worker.keys).await?;
    let said = provisioning::core::check_sharing(
        target.upstream,
        keys.admin_token(),
        &target.id,
        by.as_deref(),
        member,
        projects,
    )
    .await?;
    let Checked::New(sharing) = &said else { return Ok(said) };
    for (id, account, revision, member) in listed {
        if member.is_none_or(|m| sharing.guests.contains(&m)) {
            continue;
        }
        let (ws, key, person) = (target.id.clone(), id.clone(), account.clone());
        let left = state
            .db
            .run(move |c| {
                let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
                db::audit(&tx, &person, Some(&ws), "team.stopped", now())?;
                let left = tx.execute(
                    "UPDATE cloud_people SET state='removing',revision=? WHERE id=? AND revision=?
                     AND state='active' AND deletion_at IS NULL AND pending_core IS NULL",
                    params![tx.last_insert_rowid(), key, revision],
                )? == 1;
                if left {
                    tx.commit()?;
                }
                Ok(left)
            })
            .await?;
        if left {
            state.gateway.disconnect_person(&target.id, &account);
            // The worker tries again if this does not finish.
            let _ = reconcile(state, id).await;
        }
    }
    Ok(said)
}

pub(super) fn expire(c: &Connection, gateway: &gateway::Gateway, at: i64) -> Result<()> {
    let mut stmt = c.prepare(
        "UPDATE cloud_people SET confirmed_until=0
        WHERE state='active' AND confirmed_until BETWEEN 1 AND ? RETURNING workspace,account",
    )?;
    for row in stmt.query_map([at], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (ws, account) = row?;
        gateway.disconnect_person(&ws, &account);
    }
    Ok(())
}

/// Whose access to check, and the workspace whose core to ask about its guest first. A sleeping core cannot have
/// changed who its guests are, so it is asked again once it is awake.
pub(crate) fn due(c: &Connection, at: i64) -> Result<Vec<(String, Option<String>)>> {
    let mut stmt = c.prepare(
        "SELECT p.id,CASE WHEN p.role='guest' AND p.state='active' AND NOT EXISTS (
            SELECT 1 FROM resources WHERE workspace_id=p.workspace AND sleep_step IS NOT NULL) THEN p.workspace END
           FROM cloud_people p JOIN workspaces w ON p.workspace=w.id
           WHERE w.access_state='active' AND p.account IS NOT NULL
           AND (p.pending_core IS NOT NULL OR p.deletion_at<=?1 OR
               (p.state='active' AND p.confirmed_until<=?1+60) OR
               (p.state!='active' AND (p.deletion_at IS NULL OR p.membership IS NOT NULL)))
           ORDER BY p.confirmed_until",
    )?;
    let rows = stmt.query_map([at], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<std::result::Result<_, _>>()?)
}

pub(crate) fn start(state: &Arc<Dashboard>) {
    if state.provisioning.is_none() {
        return;
    }
    let weak = Arc::downgrade(state);
    // Disconnect even if a provider call hangs or the next batch is still running.
    let watch = weak.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        loop {
            tick.tick().await;
            let Some(state) = watch.upgrade() else { break };
            let gateway = state.gateway.clone();
            if state.db.run(move |c| expire(c, &gateway, now())).await.is_err() {
                tracing::warn!("could not expire Team sessions")
            }
        }
    });
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        loop {
            tick.tick().await;
            let Some(state) = weak.upgrade() else { break };
            let due = state.db.run(|c| due(c, now())).await;
            let Ok(ids) = due else {
                tracing::warn!("could not read Team changes");
                continue;
            };
            let mut tasks = tokio::task::JoinSet::new();
            let hosts: BTreeSet<String> = ids.iter().filter_map(|(_, ws)| ws.clone()).collect();
            for ws in hosts {
                if tasks.len() >= 8 {
                    tasks.join_next().await;
                }
                let state = state.clone();
                tasks.spawn(async move {
                    // Nobody asked for this, so it does not count as use.
                    if ask_awake(&state, &ws, None, None, &[]).await.is_err() {
                        tracing::warn!("Guest check deferred")
                    }
                });
            }
            for (id, _) in ids {
                if tasks.len() >= 8 {
                    tasks.join_next().await;
                }
                let state = state.clone();
                tasks.spawn(async move {
                    if reconcile(&state, id).await.is_err() {
                        tracing::warn!("Team access check deferred")
                    }
                });
            }
            while tasks.join_next().await.is_some() {}
        }
    });
}
