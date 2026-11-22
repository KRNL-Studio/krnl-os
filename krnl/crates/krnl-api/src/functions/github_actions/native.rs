//! Desktop user-token access for GitHub actions. The hosted and agent actions use their own
//! installation-token path. The writes here are for the single-device store.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{fail, import_open_issues, recent_merges, Available, ImportCommitCheck, NativeLinkProof};
use crate::access::unique;
use crate::functions::github::{
    import_batch, managed_repo, save_installation, save_proposals, save_repo, Imported, Installed, RepoToSave,
};
use crate::functions::github_device::{api, Device, TIMEOUT};
use crate::functions::github_management::managed;
use crate::functions::github_store::{installations, project_repos, verify_repository_installation};
use crate::functions::js::{js_number, truthy};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::ActionCtx;

const PAGE_SIZE: usize = 100;
const PAGE_LIMIT: usize = 100;

fn unavailable() -> AppError {
    fail("github_unavailable", "GitHub could not answer. Try again.")
}

fn inaccessible() -> AppError {
    fail("github_access", "Your GitHub account cannot access that installation or repository. Check your organisation and repository access.")
}

fn not_installed() -> AppError {
    fail("github_app_not_installed", "GitHub shows no installation for this account. Install the KRNL OS GitHub App or ask an organisation owner for access.")
}

fn claimed() -> AppError {
    fail("conflict", "That GitHub installation is already connected to another workspace.")
}

#[derive(Deserialize)]
struct Installation {
    id: u64,
    account: Account,
}

#[derive(Deserialize)]
struct Account {
    login: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Repository {
    id: u64,
    full_name: String,
    default_branch: String,
    private: bool,
}

impl Repository {
    fn safe_name(&self) -> AppResult<&str> {
        let valid = |part: &str| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        };
        if self.full_name.split_once('/').is_some_and(|(owner, repo)| valid(owner) && valid(repo)) {
            Ok(&self.full_name)
        } else {
            Err(unavailable())
        }
    }
}

struct GitHub<'a> {
    out: &'a crate::outbound::Outbound,
    token: &'a str,
}

impl GitHub<'_> {
    fn get(&self, path: &str) -> AppResult<Value> {
        api(self.out, path, self.token, TIMEOUT)
    }

    /// GitHub's installation endpoints report the count and accept numbered pages. If the bounded
    /// walk cannot prove a negative, refuse instead of treating the partial list as complete.
    fn walk<T: DeserializeOwned, R>(
        &self,
        path: &str,
        key: &str,
        mut visit: impl FnMut(T) -> AppResult<Option<R>>,
    ) -> AppResult<Option<R>> {
        let mut seen = 0;
        for page in 1..=PAGE_LIMIT {
            let answer = self.get(&format!("{path}?per_page={PAGE_SIZE}&page={page}"))?;
            let rows = answer[key].as_array().ok_or_else(unavailable)?;
            for row in rows {
                let item = serde_json::from_value(row.clone()).map_err(|_| unavailable())?;
                if let Some(found) = visit(item)? {
                    return Ok(Some(found));
                }
            }
            seen += rows.len();
            if let Some(count) = answer["total_count"].as_u64() {
                if seen as u64 >= count {
                    return Ok(None);
                }
                if rows.is_empty() {
                    return Err(unavailable());
                }
            } else if rows.len() < PAGE_SIZE {
                return Ok(None);
            }
        }
        Err(fail("github_list_limit", "GitHub's installation or repository list is too large to finish here."))
    }

    fn installations(&self) -> AppResult<Vec<Installation>> {
        let mut all = Vec::new();
        self.walk("/user/installations", "installations", |installation| {
            all.push(installation);
            Ok(None::<()>)
        })?;
        Ok(all)
    }

    fn prove(&self, installation_id: u64, repo_id: u64) -> AppResult<(Installation, Repository)> {
        let all = self.installations()?;
        let installation = all.into_iter().find(|i| i.id == installation_id).ok_or_else(inaccessible)?;
        let repo = self
            .walk(&repo_path(installation_id), "repositories", |repo: Repository| {
                Ok((repo.id == repo_id).then_some(repo))
            })?
            .ok_or_else(inaccessible)?;
        Ok((installation, repo))
    }
}

fn repo_path(installation_id: u64) -> String {
    format!("/user/installations/{installation_id}/repositories")
}

fn github_id(id: f64) -> AppResult<u64> {
    if id > 0.0 && id <= 9_007_199_254_740_991.0 && id.fract() == 0.0 {
        Ok(id as u64)
    } else {
        Err(fail("bad_request", "Invalid GitHub identifier."))
    }
}

#[derive(PartialEq, Eq)]
enum Claim {
    Available,
    Suspended,
    Foreign,
}

fn claim(r: &Read, workspace: &str, id: u64) -> AppResult<Claim> {
    let row = unique(r, Table::GithubInstallations, &[("installationId", js_number(id as f64))])?;
    Ok(match row {
        Some(row) if str_of(&row, "workspaceId") != workspace => Claim::Foreign,
        Some(row) if truthy(row.get("suspended")) => Claim::Suspended,
        _ => Claim::Available,
    })
}

fn check_claim(r: &Read, workspace: &str, id: u64) -> AppResult<()> {
    match claim(r, workspace, id)? {
        Claim::Available => Ok(()),
        Claim::Suspended => Err(inaccessible()),
        Claim::Foreign => Err(claimed()),
    }
}

pub(super) fn available(ctx: &ActionCtx, device: &Device, project: &str) -> AppResult<Vec<Available>> {
    device.with_token(ctx, project, |token, owner| {
        let github = GitHub { out: &ctx.app.outbound, token };
        let all = github.installations()?;
        let (linked, choices, known) = ctx.query(|ctx, r| {
            let (project_row, _) = managed(ctx, r, project, None)?;
            owner.check(ctx, r)?;
            let workspace = str_of(&project_row, "workspaceId");
            let known = !installations(r, workspace)?.is_empty();
            let linked: HashSet<u64> = project_repos(r, project)?
                .iter()
                .filter_map(|r| r["repoId"].as_f64().and_then(|id| github_id(id).ok()))
                .collect();
            let choices =
                all.into_iter().map(|i| Ok((claim(r, workspace, i.id)?, i))).collect::<AppResult<Vec<_>>>()?;
            Ok((linked, choices, known))
        })?;
        if choices.is_empty() {
            return Err(if known { inaccessible() } else { not_installed() });
        }
        let foreign_only = choices.iter().all(|(claim, _)| *claim == Claim::Foreign);
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for (claim, i) in choices {
            if claim != Claim::Available || !seen.insert(i.id) {
                continue;
            }
            let result = github.walk(&repo_path(i.id), "repositories", |repo: Repository| {
                repo.safe_name()?;
                out.push(Available {
                    installation_id: i.id as f64,
                    account: json!(i.account.login),
                    repo_id: repo.id as f64,
                    full_name: repo.full_name,
                    private: Some(json!(repo.private)),
                    linked: linked.contains(&repo.id),
                });
                Ok(None::<()>)
            });
            match result {
                Err(AppError::App { code: "github_access", .. }) => {}
                other => {
                    other?;
                }
            }
        }
        if out.is_empty() {
            return Err(if foreign_only { claimed() } else { inaccessible() });
        }
        out.sort_by(|a, b| krnl_core::collate::locale_compare(&a.full_name, &b.full_name));
        Ok(out)
    })
}

pub(super) fn link(
    ctx: &ActionCtx,
    device: &Device,
    project_id: &str,
    installation: f64,
    repo: f64,
) -> AppResult<String> {
    link_with_commit(ctx, device, project_id, installation, repo, false, |proof, validate| {
        ctx.mutation(|ctx, w| {
            validate(ctx, w)?;
            let (_, me) = managed(ctx, w, project_id, None)?;
            let installed = Installed { member_id: str_of(&me, "_id"), ..proof.installed };
            save_installation(w, &installed)?;
            let (id, fresh) = save_repo(ctx, w, &proof.repository, None)?;
            if fresh {
                w.patch(Table::GithubRepos, &id, fields(json!({ "automation": false })))?;
                save_proposals(w, &id, proof.proposals)?;
            }
            Ok(id)
        })
    })
}

pub(super) fn link_with_commit(
    ctx: &ActionCtx,
    device: &Device,
    project_id: &str,
    installation: f64,
    repo: f64,
    preflight: bool,
    commit: impl Fn(NativeLinkProof<'_>, &ImportCommitCheck<'_>) -> AppResult<String>,
) -> AppResult<String> {
    let installation_id = github_id(installation)?;
    let repo_id = github_id(repo)?;
    device.with_token(ctx, project_id, |token, owner| {
        let github = GitHub { out: &ctx.app.outbound, token };
        let (workspace, already_linked) = ctx.query(|ctx, r| {
            let (project, _) = managed(ctx, r, project_id, None)?;
            owner.check(ctx, r)?;
            let workspace = str_of(&project, "workspaceId");
            check_link_claim(r, workspace, installation_id, preflight)?;
            let already_linked = project_repos(r, project_id)?.iter().any(|r| r["repoId"].as_f64() == Some(repo));
            Ok((workspace.to_owned(), already_linked))
        })?;
        let (_, fetched) = github.prove(installation_id, repo_id)?;
        let full_name = fetched.safe_name()?;
        let pulls = if already_linked {
            Vec::new()
        } else {
            match recent_merges(full_name, now_ms(), |path| github.get(path)) {
                Ok(pulls) => pulls,
                Err(e @ AppError::App { code: "github_reconnect", .. }) => return Err(e),
                Err(_) => {
                    tracing::warn!("GitHub could not read recent merges while linking a repository");
                    Vec::new()
                }
            }
        };
        let (installation_row, latest) = github.prove(installation_id, repo_id)?;
        if latest.safe_name()? != full_name {
            return Err(inaccessible());
        }
        let mut verified = Vec::new();
        if preflight {
            let candidates = ctx.query(|_, r| duplicate_installations(r, &workspace))?;
            for (repo, installation) in candidates {
                if let Some(proof) =
                    verify_repository_installation(github.out, token, installation as f64, repo as f64)?
                {
                    verified.push(proof);
                }
            }
        }
        let proof = NativeLinkProof {
            installed: Installed {
                workspace_id: &workspace,
                member_id: "",
                installation_id: installation,
                account: &installation_row.account.login,
                account_type: &installation_row.account.kind,
            },
            repository: RepoToSave {
                project_id,
                installation_id: installation,
                repo_id: repo,
                full_name: &latest.full_name,
                default_branch: &latest.default_branch,
                private: latest.private,
            },
            proposals: &pulls,
            verified: &verified,
        };
        commit(proof, &|ctx, read| {
            let (project, _) = managed(ctx, read, project_id, None)?;
            owner.check(ctx, read)?;
            if str_of(&project, "workspaceId") != workspace {
                return Err(AppError::forbidden());
            }
            check_link_claim(read, &workspace, installation_id, preflight)
        })
    })
}

fn check_link_claim(r: &Read, workspace: &str, installation: u64, preflight: bool) -> AppResult<()> {
    if !preflight {
        return check_claim(r, workspace, installation);
    }
    // The authority preflight can collapse legacy duplicates only when every row
    // already belongs to this workspace. A foreign or suspended claim still refuses.
    let rows = r.scan(
        Table::GithubInstallations,
        &[("installationId", js_number(installation as f64))],
        krnl_store::Order::Asc,
        None,
    )?;
    for row in crate::access::take(rows, usize::MAX, |_| true) {
        if str_of(&row, "workspaceId") != workspace {
            return Err(claimed());
        }
        if truthy(row.get("suspended")) {
            return Err(inaccessible());
        }
    }
    Ok(())
}

fn duplicate_installations(read: &Read, workspace: &str) -> AppResult<BTreeSet<(u64, u64)>> {
    let rows = read.scan(Table::GithubRepos, &[("workspaceId", json!(workspace))], krnl_store::Order::Asc, None)?;
    let mut groups = BTreeMap::<(String, u64), BTreeSet<u64>>::new();
    for row in crate::access::take(rows, usize::MAX, |_| true) {
        let repo = github_id(row.get("repoId").and_then(Value::as_f64).ok_or_else(inaccessible)?)?;
        let installation = github_id(row.get("installationId").and_then(Value::as_f64).ok_or_else(inaccessible)?)?;
        groups.entry((str_of(&row, "projectId").to_owned(), repo)).or_default().insert(installation);
    }
    Ok(groups
        .into_iter()
        .filter(|(_, installs)| installs.len() > 1)
        .flat_map(|((_, repo), installs)| installs.into_iter().map(move |installation| (repo, installation)))
        .collect())
}

/// The local repository row and remote IDs are checked again after each page fetch.
fn binding(r: &Doc) -> (&str, &str, Option<f64>, Option<f64>, &str) {
    (
        str_of(r, "workspaceId"),
        str_of(r, "projectId"),
        r["installationId"].as_f64(),
        r["repoId"].as_f64(),
        str_of(r, "fullName"),
    )
}

pub(super) fn import(ctx: &ActionCtx, device: &Device, id: &str) -> AppResult<Value> {
    import_with_commit(ctx, device, id, |_, issues, validate| {
        ctx.mutation(|ctx, w| {
            validate(ctx, w)?;
            import_batch(ctx, w, id, issues, None)
        })
    })
}

pub(super) fn import_with_commit(
    ctx: &ActionCtx,
    device: &Device,
    id: &str,
    commit: impl Fn(&Doc, &[Imported], &ImportCommitCheck<'_>) -> AppResult<(usize, usize)>,
) -> AppResult<Value> {
    let repo = ctx.query(|ctx, r| managed_repo(ctx, r, id, None).map(|(repo, _)| repo))?;
    let (workspace, project, installation, external_id, _) = binding(&repo);
    let installation = github_id(installation.ok_or_else(inaccessible)?)?;
    let external_id = github_id(external_id.ok_or_else(inaccessible)?)?;
    device.with_token(ctx, project, |token, owner| {
        let github = GitHub { out: &ctx.app.outbound, token };
        ctx.query(|ctx, r| {
            owner.check(ctx, r)?;
            let (current, _) = managed_repo(ctx, r, id, None)?;
            if binding(&repo) != binding(&current) {
                return Err(inaccessible());
            }
            check_claim(r, workspace, installation)
        })?;
        let (_, fetched) = github.prove(installation, external_id)?;
        // Use the current name from the proved installation, even on older imported databases.
        let full_name = fetched.safe_name()?;
        import_open_issues(
            full_name,
            |path| github.get(path),
            |issues| {
                let (_, latest) = github.prove(installation, external_id)?;
                if latest.safe_name()? != full_name {
                    return Err(inaccessible());
                }
                commit(&repo, issues, &|ctx, read| {
                    owner.check(ctx, read)?;
                    let (current, _) = managed_repo(ctx, read, id, None)?;
                    if binding(&repo) != binding(&current) {
                        return Err(inaccessible());
                    }
                    check_claim(read, workspace, installation)
                })
            },
        )
    })
}
