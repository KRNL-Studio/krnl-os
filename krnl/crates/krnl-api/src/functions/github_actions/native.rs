//! Desktop access for GitHub actions, as the person signed in on this device: an App user token or
//! a personal access token, both from `Device::with_credential`. The hosted and agent actions use
//! their own installation-token path. The writes here are for the single-device store.

use std::collections::HashSet;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{fail, import_open_issues, other_credential, recent_merges, Available};
use crate::access::unique;
use crate::functions::github::{
    import_batch, managed_repo, save_installation, save_proposals, save_repo, Installed, RepoToSave,
};
use crate::functions::github_device::{api, Device, Kind, TIMEOUT};
use crate::functions::github_management::managed;
use crate::functions::github_store::{installations, project_repos};
use crate::functions::js::{js_number, truthy};
use crate::functions::{now_ms, str_of};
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

fn no_repositories() -> AppError {
    fail(
        "github_no_repositories",
        "This token can see no repositories. On GitHub, give it access to the repositories this project uses.",
    )
}

fn claimed() -> AppError {
    fail("conflict", "That GitHub installation is already connected to another workspace.")
}

/// Where a connected repository is reached from, as `installationId` stores it. An App installation
/// keeps GitHub's positive id. A personal access token reaches repositories through their owner's
/// account, stored as the negated account id, so it can never be taken for an installation and the
/// "one account belongs to one workspace" claim still holds (docs/github.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Source {
    Installation(u64),
    Owner(u64),
}

impl Source {
    fn from_stored(id: f64) -> AppResult<Self> {
        if id < 0.0 {
            Ok(Self::Owner(github_id(-id)?))
        } else {
            Ok(Self::Installation(github_id(id)?))
        }
    }

    fn stored(self) -> f64 {
        match self {
            Self::Installation(id) => id as f64,
            Self::Owner(id) => -(id as f64),
        }
    }

    /// An installation is reached with an App user token, an owner with a personal access token.
    fn reachable_with(self, kind: Kind) -> AppResult<()> {
        match (self, kind) {
            (Self::Installation(_), Kind::App) | (Self::Owner(_), Kind::Token) => Ok(()),
            _ => Err(other_credential()),
        }
    }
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

/// A repository as `/user/repos` lists it for a personal access token, with its owner.
#[derive(Deserialize)]
struct OwnedRepository {
    #[serde(flatten)]
    repo: Repository,
    owner: RepoOwner,
}

#[derive(Deserialize)]
struct RepoOwner {
    id: u64,
    login: String,
    #[serde(rename = "type")]
    kind: String,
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

/// A repository GitHub has just said this credential reaches, and the account it is reached through.
struct Proved {
    account: String,
    account_type: String,
    repo: Repository,
}

struct GitHub<'a> {
    out: &'a crate::outbound::Outbound,
    token: &'a str,
}

impl GitHub<'_> {
    fn get(&self, path: &str) -> AppResult<Value> {
        api(self.out, path, self.token, TIMEOUT)
    }

    /// GitHub's installation endpoints report the count and accept numbered pages; `/user/repos`
    /// answers a bare list (`key` None). If the bounded walk cannot prove a negative, refuse instead
    /// of treating the partial list as complete.
    fn walk<T: DeserializeOwned, R>(
        &self,
        path: &str,
        key: Option<&str>,
        mut visit: impl FnMut(T) -> AppResult<Option<R>>,
    ) -> AppResult<Option<R>> {
        let mut seen = 0;
        for page in 1..=PAGE_LIMIT {
            let answer = self.get(&format!("{path}?per_page={PAGE_SIZE}&page={page}"))?;
            let rows = key.map_or(&answer, |key| &answer[key]).as_array().ok_or_else(unavailable)?;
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
        self.walk("/user/installations", Some("installations"), |installation| {
            all.push(installation);
            Ok(None::<()>)
        })?;
        Ok(all)
    }

    /// The repositories a personal access token was given (and any it reaches as a collaborator).
    fn token_repos<R>(&self, visit: impl FnMut(OwnedRepository) -> AppResult<Option<R>>) -> AppResult<Option<R>> {
        self.walk("/user/repos", None, visit)
    }

    fn prove(&self, source: Source, repo_id: u64) -> AppResult<Proved> {
        match source {
            Source::Installation(installation_id) => {
                let all = self.installations()?;
                let installation = all.into_iter().find(|i| i.id == installation_id).ok_or_else(inaccessible)?;
                let repo = self
                    .walk(&repo_path(installation_id), Some("repositories"), |repo: Repository| {
                        Ok((repo.id == repo_id).then_some(repo))
                    })?
                    .ok_or_else(inaccessible)?;
                Ok(Proved { account: installation.account.login, account_type: installation.account.kind, repo })
            }
            Source::Owner(owner_id) => self
                .token_repos(|found| {
                    let wanted = found.repo.id == repo_id && found.owner.id == owner_id;
                    Ok(wanted.then_some(Proved {
                        account: found.owner.login,
                        account_type: found.owner.kind,
                        repo: found.repo,
                    }))
                })?
                .ok_or_else(inaccessible),
        }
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

fn claim(r: &Read, workspace: &str, source: Source) -> AppResult<Claim> {
    let row = unique(r, Table::GithubInstallations, &[("installationId", js_number(source.stored()))])?;
    Ok(match row {
        Some(row) if str_of(&row, "workspaceId") != workspace => Claim::Foreign,
        Some(row) if truthy(row.get("suspended")) => Claim::Suspended,
        _ => Claim::Available,
    })
}

fn check_claim(r: &Read, workspace: &str, source: Source) -> AppResult<()> {
    match claim(r, workspace, source)? {
        Claim::Available => Ok(()),
        Claim::Suspended => Err(inaccessible()),
        Claim::Foreign => Err(claimed()),
    }
}

/// The repositories a project has, what GitHub found with each one's claim in the workspace, and
/// whether the workspace has any installation at all.
type Choices<T> = (HashSet<u64>, Vec<(Claim, T)>, bool);

/// What this project may still pick from, checked inside one read.
fn choices<T>(
    ctx: &ActionCtx,
    project: &str,
    owner: &crate::functions::github_device::Owner,
    found: Vec<T>,
    source: impl Fn(&T) -> Source,
) -> AppResult<Choices<T>> {
    ctx.query(|ctx, r| {
        let (project_row, _) = managed(ctx, r, project, None)?;
        owner.check(ctx, r)?;
        let workspace = str_of(&project_row, "workspaceId");
        // Rows a personal access token connected (negative ids) are not App installations.
        let known =
            installations(r, workspace)?.iter().any(|i| i["installationId"].as_f64().is_some_and(|id| id > 0.0));
        let linked: HashSet<u64> = project_repos(r, project)?
            .iter()
            .filter_map(|r| r["repoId"].as_f64().and_then(|id| github_id(id).ok()))
            .collect();
        let choices = found.into_iter().map(|i| Ok((claim(r, workspace, source(&i))?, i))).collect::<AppResult<_>>()?;
        Ok((linked, choices, known))
    })
}

pub(super) fn available(ctx: &ActionCtx, device: &Device, project: &str) -> AppResult<Vec<Available>> {
    device.with_credential(ctx, project, |credential, owner| {
        let github = GitHub { out: &ctx.app.outbound, token: credential.token };
        let mut out = Vec::new();
        if credential.kind == Kind::Token {
            let mut found = Vec::new();
            github.token_repos(|repo: OwnedRepository| {
                found.push(repo);
                Ok(None::<()>)
            })?;
            if found.is_empty() {
                return Err(no_repositories());
            }
            let (linked, choices, _) = choices(ctx, project, owner, found, |r| Source::Owner(r.owner.id))?;
            let foreign_only = choices.iter().all(|(claim, _)| *claim == Claim::Foreign);
            for (claim, found) in choices {
                if claim != Claim::Available || found.repo.safe_name().is_err() {
                    continue;
                }
                out.push(Available {
                    installation_id: Source::Owner(found.owner.id).stored(),
                    account: json!(found.owner.login),
                    repo_id: found.repo.id as f64,
                    linked: linked.contains(&found.repo.id),
                    private: Some(json!(found.repo.private)),
                    full_name: found.repo.full_name,
                });
            }
            if out.is_empty() {
                return Err(if foreign_only { claimed() } else { no_repositories() });
            }
        } else {
            let all = github.installations()?;
            let (linked, choices, known) = choices(ctx, project, owner, all, |i| Source::Installation(i.id))?;
            if choices.is_empty() {
                return Err(if known { inaccessible() } else { not_installed() });
            }
            let foreign_only = choices.iter().all(|(claim, _)| *claim == Claim::Foreign);
            let mut seen = HashSet::new();
            for (claim, i) in choices {
                if claim != Claim::Available || !seen.insert(i.id) {
                    continue;
                }
                let result = github.walk(&repo_path(i.id), Some("repositories"), |repo: Repository| {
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
    let source = Source::from_stored(installation)?;
    let repo_id = github_id(repo)?;
    device
        .with_credential(ctx, project_id, |credential, owner| {
            source.reachable_with(credential.kind)?;
            let github = GitHub { out: &ctx.app.outbound, token: credential.token };
            let (workspace, already_linked) = ctx.query(|ctx, r| {
                let (project, _) = managed(ctx, r, project_id, None)?;
                owner.check(ctx, r)?;
                let workspace = str_of(&project, "workspaceId");
                check_claim(r, workspace, source)?;
                let already_linked = project_repos(r, project_id)?.iter().any(|r| r["repoId"].as_f64() == Some(repo));
                Ok((workspace.to_owned(), already_linked))
            })?;
            let fetched = github.prove(source, repo_id)?.repo;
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
            let latest = github.prove(source, repo_id)?;
            if latest.repo.safe_name()? != full_name {
                return Err(inaccessible());
            }
            // Recheck local authority and the installation claim inside the transaction that writes.
            ctx.mutation(|ctx, w| {
                let (project, me) = managed(ctx, w, project_id, None)?;
                owner.check(ctx, w)?;
                if str_of(&project, "workspaceId") != workspace {
                    return Err(AppError::forbidden());
                }
                check_claim(w, &workspace, source)?;
                save_installation(
                    w,
                    &Installed {
                        workspace_id: &workspace,
                        member_id: str_of(&me, "_id"),
                        installation_id: source.stored(),
                        account: &latest.account,
                        account_type: &latest.account_type,
                    },
                )?;
                let (id, fresh) = save_repo(
                    ctx,
                    w,
                    &RepoToSave {
                        project_id,
                        installation_id: source.stored(),
                        repo_id: repo,
                        full_name: &latest.repo.full_name,
                        default_branch: &latest.repo.default_branch,
                        private: latest.repo.private,
                    },
                    None,
                )?;
                if fresh {
                    save_proposals(w, &id, &pulls)?;
                }
                Ok(id)
            })
        })
        .inspect(|_| device.poll.kick())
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
    let repo = ctx.query(|ctx, r| managed_repo(ctx, r, id, None).map(|(repo, _)| repo))?;
    let (workspace, project, installation, external_id, _) = binding(&repo);
    let source = Source::from_stored(installation.ok_or_else(inaccessible)?)?;
    let external_id = github_id(external_id.ok_or_else(inaccessible)?)?;
    device.with_credential(ctx, project, |credential, owner| {
        source.reachable_with(credential.kind)?;
        let github = GitHub { out: &ctx.app.outbound, token: credential.token };
        ctx.query(|ctx, r| {
            owner.check(ctx, r)?;
            let (current, _) = managed_repo(ctx, r, id, None)?;
            if binding(&repo) != binding(&current) {
                return Err(inaccessible());
            }
            check_claim(r, workspace, source)
        })?;
        let fetched = github.prove(source, external_id)?.repo;
        // Use the current name from the proved source, even on older imported databases.
        let full_name = fetched.safe_name()?;
        import_open_issues(
            full_name,
            |path| github.get(path),
            |issues| {
                let latest = github.prove(source, external_id)?.repo;
                if latest.safe_name()? != full_name {
                    return Err(inaccessible());
                }
                ctx.mutation(|ctx, w| {
                    owner.check(ctx, w)?;
                    let (current, _) = managed_repo(ctx, w, id, None)?;
                    if binding(&repo) != binding(&current) {
                        return Err(inaccessible());
                    }
                    check_claim(w, workspace, source)?;
                    import_batch(ctx, w, id, issues, None)
                })
            },
        )
    })
}

#[cfg(test)]
mod source_tests {
    use super::*;

    #[test]
    fn an_owner_reached_by_token_is_stored_apart_from_every_installation() {
        assert_eq!(Source::from_stored(77.0).unwrap(), Source::Installation(77));
        assert_eq!(Source::from_stored(-583231.0).unwrap(), Source::Owner(583231));
        assert_eq!(Source::Owner(77).stored(), -77.0);
        assert!(Source::from_stored(0.0).is_err());
        assert!(Source::from_stored(-0.5).is_err());
        assert!(Source::Owner(1).reachable_with(Kind::Token).is_ok());
        assert!(Source::Installation(1).reachable_with(Kind::App).is_ok());
        assert!(Source::Owner(1).reachable_with(Kind::App).is_err());
        assert!(Source::Installation(1).reachable_with(Kind::Token).is_err());
    }
}
