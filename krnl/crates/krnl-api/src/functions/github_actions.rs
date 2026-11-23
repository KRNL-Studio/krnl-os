//! The GitHub functions that ask GitHub: the repositories the workspace's installations reach, connecting one with
//! what it merged before (KOB-128), copying its open issues, and the agent tools that do the same (KOB-140). Each asks
//! GitHub through the outbound client, so with the App not set up here each answers as today's does: "GitHub is not
//! set up here yet" (D1). TS: hub/convex/github.ts:220-326, 442-496, 700-773, 827-884

use std::collections::HashSet;

use krnl_core::collate::locale_compare;
use krnl_core::{AppError, AppResult, Table};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::agent_api::names::project_for;
use super::agent_caller::{agent_member, Caller};
use super::args::{args, id_arg};
use super::github::{import_batch, managed_repo, save_proposals, save_repo, Imported, MergedPull, RepoToSave};
use super::github_lib::{finished_keys, gh, hosted_config, installation_token, GhError, GitHubConfig, Init};
use super::github_management::managed;
use super::github_store::{connected_repo, installations, project_repos, repo_name};
use super::js::{date_parse, js_number, js_number_text, js_slice, js_trim, truthy};
use super::{now_ms, str_of, Functions, Run};
use crate::rpc::{ActionCtx, Ctx};

mod native;

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions = &[
    ("github:availableRepos", Run::Action(available_repos)),
    ("github:linkRepo", Run::Action(link_repo)),
    ("github:importIssues", Run::Action(import_issues)),
];

/// What every function that asks GitHub says when the App is not set up here. TS: github.ts:174, :256, :298, :730
pub(crate) const NOT_SET_UP: &str = "GitHub is not set up here yet";
/// TS: github.ts:444-446
const DAY: f64 = 24.0 * 60.0 * 60_000.0;
const BACKFILL_DAYS: f64 = 30.0;
const BACKFILL_PAGES: u32 = 3;
/// TS: github.ts:719 IMPORT_PAGES
const IMPORT_PAGES: u32 = 10;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn config(ctx: &ActionCtx) -> AppResult<GitHubConfig> {
    hosted_config(ctx.app).ok_or_else(|| fail("bad_request", NOT_SET_UP))
}

fn token_for_project(
    ctx: &ActionCtx,
    project: &str,
    config: &GitHubConfig,
    installation: f64,
    by: Option<&Caller>,
) -> AppResult<String> {
    use super::github_connection::{self, InstallationAttempt};

    enum Phase {
        Started,
        Interrupted,
        Finished,
    }
    let exchange = super::database_relations::random_uuid();
    let record = |phase| {
        ctx.mutation(|ctx, w| {
            let member = agent_member(ctx, w, by)?;
            let (row, me) = managed(ctx, w, project, member.as_ref())?;
            let owner = crate::access::decider_for(ctx, w, &me, crate::access::Decision::Decide)?;
            let id = str_of(&owner, "_id");
            let mut status = github_connection::read(w, project, id)?;
            if matches!(phase, Phase::Started) {
                status.installation =
                    Some(InstallationAttempt { id: exchange.clone(), started_at: now_ms(), interrupted: false });
            } else if let Some(mint) = status.installation.as_mut().filter(|mint| mint.id == exchange) {
                if matches!(phase, Phase::Interrupted) {
                    mint.interrupted = true;
                } else {
                    status.installation = None;
                }
            } else {
                return Ok(());
            }
            status.save(w, project, id)?;
            w.announce(Table::Projects, &row)?;
            Ok(())
        })
    };
    record(Phase::Started)?;
    let token = installation_token(&ctx.app.outbound, config, installation);
    record(if matches!(token, Err(GhError::Interrupted)) { Phase::Interrupted } else { Phase::Finished })?;
    Ok(token?)
}

/// A field of GitHub's answer as TypeScript reads it: absent from anything that is not an object.
fn field<'v>(v: &'v Value, k: &str) -> Option<&'v Value> {
    v.as_object().and_then(|o| o.get(k))
}

/// What a value of GitHub's answer must be for today's code to go on: a `TypeError` there, a validator's refusal in
/// the step it is passed to, and either way a server error to the caller.
fn shape(what: &str) -> AppError {
    AppError::Internal(anyhow::anyhow!("GitHub's answer has no {what}"))
}

/// The installations a manager may use for this project, and the repositories it has. TS: github.ts:220-236
/// (managedInstallations)
struct Managed {
    installations: Vec<(f64, Value)>,
    linked: Vec<f64>,
}

fn managed_installations(ctx: &ActionCtx, project_id: &str, by: Option<&Caller>) -> AppResult<Managed> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, by)?;
        let (project, _) = managed(ctx, r, project_id, me.as_ref())?;
        let installations = installations(r, str_of(&project, "workspaceId"))?
            .iter()
            .filter(|i| !truthy(i.get("suspended")))
            .map(|i| {
                let id = i.get("installationId").and_then(Value::as_f64).unwrap_or(f64::NAN);
                (id, i.get("account").cloned().unwrap_or(Value::Null))
            })
            .collect();
        let linked =
            project_repos(r, project_id)?.iter().filter_map(|x| x.get("repoId").and_then(Value::as_f64)).collect();
        Ok(Managed { installations, linked })
    })
}

/// A repository an installation reaches. TS: github.ts:238-245 (available)
struct Available {
    installation_id: f64,
    account: Value,
    repo_id: f64,
    full_name: String,
    /// As GitHub sent it: availableRepos' validator refuses anything but true or false, and the agent's list leaves out
    /// what is not there.
    private: Option<Value>,
    linked: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// The repositories the workspace's installations can see, to pick from. TS: github.ts:247-252 (availableRepos)
fn available_repos(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let choices = match &ctx.app.github_device {
        Some(device) => native::available(ctx, device, &project_id)?,
        None => available_for(ctx, &project_id, None)?,
    };
    let mut out = Vec::new();
    for r in choices {
        let private = r.private.filter(Value::is_boolean).ok_or_else(|| shape("visibility"))?;
        out.push(json!({ "installationId": js_number(r.installation_id), "account": r.account,
                         "repoId": js_number(r.repo_id), "fullName": r.full_name, "private": private,
                         "linked": r.linked }));
    }
    Ok(Value::Array(out))
}

// TS: github.ts:254-287 (availableFor)
fn available_for(ctx: &ActionCtx, project_id: &str, by: Option<&Caller>) -> AppResult<Vec<Available>> {
    let c = config(ctx)?;
    let m = managed_installations(ctx, project_id, by)?;
    let linked: HashSet<u64> = m.linked.iter().map(|x| x.to_bits()).collect();
    let out_of = &ctx.app.outbound;
    let mut out = Vec::new();
    for (installation_id, account) in &m.installations {
        let token = token_for_project(ctx, project_id, &c, *installation_id, by)?;
        for page in 1..=5 {
            let r =
                gh(out_of, &format!("/installation/repositories?per_page=100&page={page}"), &token, Init::default())?;
            let repos = field(&r, "repositories").and_then(Value::as_array).ok_or_else(|| shape("repositories"))?;
            for repo in repos {
                let repo_id = field(repo, "id").and_then(Value::as_f64).ok_or_else(|| shape("repository id"))?;
                let full_name =
                    field(repo, "full_name").and_then(Value::as_str).ok_or_else(|| shape("repository name"))?;
                out.push(Available {
                    installation_id: *installation_id,
                    account: account.clone(),
                    repo_id,
                    full_name: full_name.to_owned(),
                    private: field(repo, "private").cloned(),
                    linked: linked.contains(&repo_id.to_bits()),
                });
            }
            if repos.len() < 100 {
                break;
            }
        }
    }
    out.sort_by(|a, b| locale_compare(&a.full_name, &b.full_name));
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LinkArgs {
    pub(crate) project_id: String,
    pub(crate) installation_id: f64,
    pub(crate) repo_id: f64,
}

/// Connects a repository to a project, after asking GitHub that the installation can see it. TS: github.ts:289-294
/// (linkRepo)
fn link_repo(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let LinkArgs { project_id, installation_id, repo_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let id = match &ctx.app.github_device {
        Some(device) => native::link(ctx, device, &project_id, installation_id, repo_id)?,
        None => link_repo_for(ctx, &project_id, installation_id, repo_id, None)?,
    };
    Ok(json!(id))
}

pub(crate) struct NativeLinkProof<'a> {
    pub(crate) installed: super::github::Installed<'a>,
    pub(crate) repository: RepoToSave<'a>,
    pub(crate) proposals: &'a [MergedPull],
    pub(crate) verified: &'a [super::github_store::VerifiedRepository],
}

pub(crate) fn link_with_authority(
    ctx: &ActionCtx,
    args: &LinkArgs,
    commit: impl Fn(NativeLinkProof<'_>, &ImportCommitCheck<'_>) -> AppResult<String>,
) -> AppResult<Value> {
    id_arg(&args.project_id, Table::Projects, "projectId")?;
    let device =
        ctx.app.github_device.as_ref().ok_or_else(|| {
            fail("github_reconnect", "Connect GitHub on the workspace authority device before linking")
        })?;
    Ok(json!(native::link_with_commit(
        ctx,
        device,
        &args.project_id,
        args.installation_id,
        args.repo_id,
        true,
        commit,
    )?))
}

// TS: github.ts:296-326 (linkRepoFor)
fn link_repo_for(
    ctx: &ActionCtx,
    project_id: &str,
    installation_id: f64,
    repo_id: f64,
    by: Option<&Caller>,
) -> AppResult<String> {
    let c = config(ctx)?;
    let m = managed_installations(ctx, project_id, by)?;
    if !m.installations.iter().any(|(i, _)| *i == installation_id) {
        return Err(fail("forbidden", "That GitHub account is not connected to this workspace"));
    }
    let out = &ctx.app.outbound;
    let token = token_for_project(ctx, project_id, &c, installation_id, by)?;
    let repo = gh(out, &format!("/repositories/{}", js_number_text(repo_id)), &token, Init::default())?;
    // saveRepo's validator: each is what it must be, or the step is refused.
    let found = RepoToSave {
        project_id,
        installation_id,
        repo_id: field(&repo, "id").and_then(Value::as_f64).ok_or_else(|| shape("repository id"))?,
        full_name: field(&repo, "full_name").and_then(Value::as_str).ok_or_else(|| shape("repository name"))?,
        default_branch: field(&repo, "default_branch")
            .and_then(Value::as_str)
            .ok_or_else(|| shape("default branch"))?,
        private: field(&repo, "private").and_then(Value::as_bool).ok_or_else(|| shape("visibility"))?,
    };
    let (id, fresh) = ctx.mutation(|ctx, w| {
        let me = agent_member(ctx, w, by)?;
        save_repo(ctx, w, &found, me.as_ref())
    })?;
    // Once, when it is first connected: what merged before, for a person to accept or dismiss (KOB-128). The
    // repository is connected either way, so GitHub failing here only means no suggestions.
    if fresh {
        let made = recent_merges(found.full_name, now_ms(), |path| Ok(gh(out, path, &token, Init::default())?))
            .and_then(|pulls| ctx.mutation(|_, w| save_proposals(w, &id, &pulls)));
        if let Err(e) = made {
            tracing::error!("[github] could not read the pull requests merged in repository {id}: {e}");
        }
    }
    Ok(id)
}

/// The pull requests merged in a repository in the last 30 days that say they finish an issue, newest first.
// TS: github.ts:470-496 (recentMerges)
fn recent_merges(full_name: &str, now: f64, get: impl Fn(&str) -> AppResult<Value>) -> AppResult<Vec<MergedPull>> {
    let since = now - BACKFILL_DAYS * DAY;
    let mut out = Vec::new();
    for page in 1..=BACKFILL_PAGES {
        let path =
            format!("/repos/{full_name}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page={page}");
        let answer = get(&path)?;
        let pulls = answer.as_array().ok_or_else(|| shape("list of pull requests"))?;
        for p in pulls {
            let merged_at = match field(p, "merged_at") {
                Some(v) if truthy(Some(v)) => v.as_str().map_or(f64::NAN, date_parse),
                _ => f64::NAN,
            };
            // `!(mergedAt >= since)`: not merged, or merged before it.
            if merged_at.is_nan() || merged_at < since {
                continue;
            }
            let text = |k: &str| field(p, k).and_then(Value::as_str);
            // `p.head.ref`: a pull request always has a head.
            let head = field(p, "head").filter(|h| h.is_object()).ok_or_else(|| shape("head"))?;
            let keys = finished_keys(
                field(head, "ref").and_then(Value::as_str),
                text("title"),
                Some(text("body").unwrap_or("")),
            );
            if keys.is_empty() {
                continue;
            }
            let title = text("title").ok_or_else(|| shape("title"))?;
            let author = match field(p, "user").and_then(|u| field(u, "login")) {
                None | Some(Value::Null) => None,
                Some(Value::String(l)) => Some(l.clone()),
                Some(_) => return Err(shape("author")),
            };
            out.push(MergedPull {
                number: field(p, "number").and_then(Value::as_f64).ok_or_else(|| shape("number"))?,
                url: text("html_url").ok_or_else(|| shape("address"))?.to_owned(),
                title: js_slice(title, 300).to_owned(),
                author,
                merged_at,
                keys: keys.into_iter().take(20).collect(),
            });
        }
        let last =
            pulls.last().and_then(|p| field(p, "updated_at")).and_then(Value::as_str).map_or(f64::NAN, date_parse);
        if pulls.len() < 100 || last < since {
            break;
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RepoArgs {
    id: String,
}

/// Copies a repository's open GitHub issues into the project, once. Ones already copied are skipped.
// TS: github.ts:721-726 (importIssues)
fn import_issues(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let RepoArgs { id } = args(a)?;
    id_arg(&id, Table::GithubRepos, "id")?;
    match &ctx.app.github_device {
        Some(device) => native::import(ctx, device, &id),
        None => import_issues_for(ctx, &id, None),
    }
}

pub(crate) type ImportCommitCheck<'a> = dyn Fn(&Ctx, &krnl_store::Read) -> AppResult<()> + 'a;

pub(crate) fn import_with_authority(
    ctx: &ActionCtx,
    id: &str,
    commit: impl Fn(&krnl_store::Doc, &[Imported], &ImportCommitCheck<'_>) -> AppResult<(usize, usize)>,
) -> AppResult<Value> {
    id_arg(id, Table::GithubRepos, "id")?;
    let device =
        ctx.app.github_device.as_ref().ok_or_else(|| {
            fail("github_reconnect", "Connect GitHub on the workspace authority device before importing")
        })?;
    native::import_with_commit(ctx, device, id, commit)
}

// TS: github.ts:728-773 (importIssuesFor), with importTarget (:700-707)
fn import_issues_for(ctx: &ActionCtx, id: &str, by: Option<&Caller>) -> AppResult<Value> {
    let c = config(ctx)?;
    let (installation_id, full_name, project) = ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, by)?;
        let (repo, _) = managed_repo(ctx, r, id, me.as_ref())?;
        Ok((
            repo.get("installationId").and_then(Value::as_f64).unwrap_or(f64::NAN),
            str_of(&repo, "fullName").to_owned(),
            str_of(&repo, "projectId").to_owned(),
        ))
    })?;
    let out = &ctx.app.outbound;
    let token = token_for_project(ctx, &project, &c, installation_id, by)?;
    import_open_issues(
        &full_name,
        |path| Ok(gh(out, path, &token, Init::default())?),
        |issues| {
            ctx.mutation(|ctx, w| {
                let me = agent_member(ctx, w, by)?;
                import_batch(ctx, w, id, issues, me.as_ref())
            })
        },
    )
}

/// Both transports use the same issue page parser, limits and deduplication.
fn import_open_issues(
    full_name: &str,
    get: impl Fn(&str) -> AppResult<Value>,
    commit: impl Fn(&[Imported]) -> AppResult<(usize, usize)>,
) -> AppResult<Value> {
    let (mut created, mut skipped, mut more) = (0, 0, false);
    for page in 1..=IMPORT_PAGES {
        let path = format!("/repos/{full_name}/issues?state=open&sort=created&direction=asc&per_page=100&page={page}");
        let answer = get(&path)?;
        let rows = answer.as_array().ok_or_else(|| shape("list of issues"))?;
        // The issues API lists pull requests too; those are linked, not imported.
        let mut issues = Vec::new();
        for i in rows.iter().filter(|i| !truthy(field(i, "pull_request"))) {
            let text = |k: &str| field(i, k).and_then(Value::as_str);
            let labels = field(i, "labels").and_then(Value::as_array).ok_or_else(|| shape("labels"))?;
            let author = match field(i, "user").and_then(|u| field(u, "login")) {
                None | Some(Value::Null) => None,
                Some(Value::String(l)) => Some(l.clone()),
                Some(_) => return Err(shape("author")),
            };
            let created_at = text("created_at").map_or(f64::NAN, date_parse);
            issues.push(Imported {
                number: field(i, "number").and_then(Value::as_f64).ok_or_else(|| shape("number"))?,
                title: text("title").ok_or_else(|| shape("title"))?.to_owned(),
                body: match field(i, "body") {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(b)) => b.clone(),
                    Some(_) => return Err(shape("body")),
                },
                url: text("html_url").ok_or_else(|| shape("address"))?.to_owned(),
                author,
                labels: labels
                    .iter()
                    .map(|l| match l {
                        Value::String(l) => Ok(l.clone()),
                        _ => match field(l, "name") {
                            None | Some(Value::Null) => Ok(String::new()),
                            Some(Value::String(n)) => Ok(n.clone()),
                            Some(_) => Err(shape("label")),
                        },
                    })
                    .filter(|l| !matches!(l, Ok(l) if l.is_empty()))
                    .collect::<AppResult<_>>()?,
                // `Date.parse(i.created_at) || Date.now()`: no time, or the start of 1970, is now.
                created_at: if created_at.is_nan() || created_at == 0.0 { now_ms() } else { created_at },
            });
        }
        if !issues.is_empty() {
            let (c, s) = commit(&issues)?;
            created += c;
            skipped += s;
        }
        if rows.len() < 100 {
            break;
        }
        if page == IMPORT_PAGES {
            more = true;
        }
    }
    Ok(json!({ "created": created, "skipped": skipped, "more": more }))
}

/// The project an agent's GitHub call names, and, given `repo`, the repository connected to it by that full name.
// TS: github.ts:829-841 (agentTarget)
fn agent_target(
    ctx: &ActionCtx,
    by: &Caller,
    project: &str,
    repo: Option<&str>,
) -> AppResult<(String, Option<String>)> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, Some(by))?.expect("a caller names its agent or is refused");
        let project = project_for(ctx, r, &me, Some(project))?.expect("a project named is found or refused");
        let project_id = str_of(&project, "_id").to_owned();
        managed(ctx, r, &project_id, Some(&me))?;
        let Some(repo) = repo else { return Ok((project_id, None)) };
        let repo = connected_repo(r, &project_id, repo)?;
        Ok((project_id, Some(str_of(&repo, "_id").to_owned())))
    })
}

/// The GitHub tools that ask GitHub: list what the installations reach, connect one, and import its issues.
// TS: github.ts:858-884 (agentCall)
pub(crate) fn agent_call(ctx: &ActionCtx, by: &Caller, action: &str, args: &Value) -> AppResult<Value> {
    let empty = Map::new();
    let a = args.as_object().unwrap_or(&empty);
    let project = match a.get("project").and_then(Value::as_str) {
        Some(p) if !js_trim(p).is_empty() => p,
        _ => return Err(fail("bad_request", "Name the project: its name, key or id")),
    };
    let named = Value::Object(a.clone());
    match action {
        "github_repos" => {
            let (project_id, _) = agent_target(ctx, by, project, None)?;
            let out = available_for(ctx, &project_id, Some(by))?;
            Ok(Value::Array(
                out.into_iter()
                    .map(|r| {
                        let mut o = json!({ "repo": r.full_name, "account": r.account, "connected": r.linked });
                        if let Some(private) = r.private {
                            o["private"] = private;
                        }
                        o
                    })
                    .collect(),
            ))
        }
        "github_link" => {
            let name = repo_name(&named)?;
            let (project_id, _) = agent_target(ctx, by, project, None)?;
            let want = name.to_lowercase();
            let repo =
                available_for(ctx, &project_id, Some(by))?.into_iter().find(|r| r.full_name.to_lowercase() == want);
            let Some(repo) = repo else {
                return Err(fail("not_found", format!("KRNL OS cannot reach {name}. Install the GitHub App on its account, or add the repository to the installation, on GitHub. github_repos lists what it reaches.")));
            };
            link_repo_for(ctx, &project_id, repo.installation_id, repo.repo_id, Some(by))?;
            Ok(json!({ "repo": repo.full_name, "connected": true }))
        }
        "github_import_issues" => {
            let name = repo_name(&named)?;
            let (_, repo_id) = agent_target(ctx, by, project, Some(&name))?;
            import_issues_for(ctx, &repo_id.expect("a repository named is found or refused"), Some(by))
        }
        _ => Err(fail("bad_request", "Unknown GitHub tool")),
    }
}
