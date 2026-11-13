//! Export metadata from hub/convex/lib/purge.ts:106 cascade. Deletion keeps its own unchanged map.
use super::purge;
use krnl_core::{AppResult, Table};
use krnl_store::Index;

pub(crate) enum Rule {
    Open { workspace: bool, personal: bool, never: &'static [&'static str] },
    Skip(&'static str),
}
pub(crate) struct Entry {
    pub table: &'static str,
    pub rule: Rule,
}
pub(crate) static MAP: &[Entry] = &[
    Entry { table: "apiKeys", rule: Rule::Open { workspace: true, personal: false, never: &["tokenHash", "hint"] } },
    Entry { table: "runRefusals", rule: Rule::Skip("a receipt that a run was refused for someone; the app shows it nowhere") },
    Entry { table: "mcpGrants", rule: Rule::Skip("a connection belongs to the person who approved it, and only they see it; its codes and tokens are secrets") },
    Entry { table: "mcpCodes", rule: Rule::Skip("secrets only: hashed one-time codes") },
    Entry { table: "mcpTokens", rule: Rule::Skip("secrets only: hashed access and refresh tokens") },
    Entry { table: "pairings", rule: Rule::Skip("a one-time device code that lapses in minutes: a hash and a label, no content") },
    Entry { table: "roomCodes", rule: Rule::Open { workspace: true, personal: false, never: &["code", "display"] } },
    Entry { table: "grants", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "members", rule: Rule::Open { workspace: true, personal: true, never: &[] } },
    Entry { table: "agentStatus", rule: Rule::Skip("what an agent is doing right now; rebuilt when it checks in") },
    Entry { table: "agentSessions", rule: Rule::Skip("the resume ids of agent conversations on a device; the app shows them nowhere") },
    Entry { table: "liveSessions", rule: Rule::Skip("which Claude Code and Codex sessions a device has open; only the device owner sees them") },
    Entry { table: "notifications", rule: Rule::Skip("each person's inbox: only its recipient sees it") },
    Entry { table: "projects", rule: Rule::Open { workspace: true, personal: false, never: &["whatChanged", "whatChangedLease", "whatChangedOpen", "whatsTrueLease"] } },
    Entry { table: "folders", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "channels", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "messages", rule: Rule::Open { workspace: true, personal: true, never: &[] } },
    Entry { table: "issues", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "issueDescriptions", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "issueActivity", rule: Rule::Open { workspace: true, personal: true, never: &[] } },
    Entry { table: "issueMedia", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "reviews", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "issueMoves", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "retiredKeys", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "issueViews", rule: Rule::Skip("a person's saved filters and sort for a list: settings, private to their owner, with no content") },
    Entry { table: "sites", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "siteConnections", rule: Rule::Skip("secrets only: hashed tokens of browsers that may pin on a site") },
    Entry { table: "pins", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "githubInstallations", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "githubRepos", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "workingRules", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "releaseFeeds", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "releaseFeedQueue", rule: Rule::Skip("changes on their way to what changed?, which GitHub and what changed? both keep") },
    Entry { table: "releaseSends", rule: Rule::Skip("tries on their way to what changed?, each gone within two minutes") },
    Entry { table: "githubLinks", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "githubStrays", rule: Rule::Skip("a pull request GitHub sent from a repository no project is connected to; GitHub has it") },
    Entry { table: "githubProposals", rule: Rule::Skip("suggestions from GitHub waiting for a person to accept or dismiss; GitHub has the pull requests") },
    Entry { table: "changelogEntries", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "whatsTrueLinks", rule: Rule::Open { workspace: true, personal: false, never: &["credential", "tokenId"] } },
    Entry { table: "whatsTrueEvents", rule: Rule::Skip("events what's true? sent, kept so each is acted on once; what's true? keeps the records") },
    Entry { table: "githubDeliveries", rule: Rule::Skip("webhook deliveries already handled; they name no workspace") },
    Entry { table: "docs", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "docEdits", rule: Rule::Skip("typing not yet folded into its page; the page already holds it") },
    Entry { table: "docRevisions", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "docLinks", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "docMedia", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "databases", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "databaseRows", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "databaseComments", rule: Rule::Open { workspace: true, personal: true, never: &[] } },
    Entry { table: "databaseRelationEdges", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "databaseViews", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "databaseForms", rule: Rule::Open { workspace: true, personal: false, never: &["token", "tokenHash"] } },
    Entry { table: "databaseTemplates", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "databaseConfirmations", rule: Rule::Skip("a bulk edit waiting to be confirmed; it lapses on its own") },
    Entry { table: "issueBulkJobs", rule: Rule::Skip("a bulk change in flight, forgotten a day after it ends; what it changed is on the issues") },
    Entry { table: "issueBulkPieces", rule: Rule::Skip("the issue ids of a bulk change in flight, forgotten with it") },
    Entry { table: "databaseImports", rule: Rule::Skip("an import in flight; the rows it added are in the database") },
    Entry { table: "databaseImportChunks", rule: Rule::Skip("the uploaded rows of an import in flight, kept until it ends") },
    Entry { table: "databaseChanges", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "boards", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "boardOps", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "boardComments", rule: Rule::Open { workspace: true, personal: true, never: &[] } },
    Entry { table: "boardMedia", rule: Rule::Open { workspace: true, personal: false, never: &[] } },
    Entry { table: "runs", rule: Rule::Open { workspace: true, personal: false, never: &["tokenHash", "releaseHash", "claimNonceHash", "heldOn", "audience", "resume"] } },
    Entry { table: "runIssues", rule: Rule::Skip("which issues a run was given at once; the run names them in its prompt") },
    Entry { table: "historySessions", rule: Rule::Open { workspace: false, personal: true, never: &[] } },
    Entry { table: "historyNodes", rule: Rule::Skip("a slim copy of the sessions for the map; rebuilt from them") },
    Entry { table: "historyMessages", rule: Rule::Open { workspace: false, personal: true, never: &[] } },
    Entry { table: "historyItems", rule: Rule::Open { workspace: false, personal: true, never: &[] } },
    Entry { table: "clientErrors", rule: Rule::Skip("errors the app reported about itself; they hold no workspace content") },
    Entry { table: "staleDigests", rule: Rule::Skip("the days the stale-issue digest ran: dates, counts and how far it had got") },
    Entry { table: "errorDigests", rule: Rule::Skip("the days the error digest ran: dates, counts and the ids of the workspaces told") },
    Entry { table: "deletions", rule: Rule::Skip("the log of what was deleted: ids and counts only") },
    Entry { table: "workspaces", rule: Rule::Open { workspace: true, personal: true, never: &[] } },
    Entry { table: "users", rule: Rule::Open { workspace: false, personal: true, never: &["tokenIdentifier", "previousTokenIdentifier"] } },
    Entry { table: "mcpClients", rule: Rule::Skip("apps registered to connect over MCP; a registration names no workspace and no person") },
    Entry { table: "signIns", rule: Rule::Skip("when a sign-in session started: a WorkOS session id and a time, gone after a day") },
    Entry { table: "ssoCodes", rule: Rule::Skip("secrets only: hashed one-time sign-in codes") },
    Entry { table: "ssoSessions", rule: Rule::Skip("which app a WorkOS session id was handed to, for checking and ending it") },
];
pub(crate) fn entry(table: &str) -> Option<&'static Entry> {
    MAP.iter().find(|e| e.table == table)
}
pub(crate) fn native(table: &str) -> Option<Table> {
    Table::ALL.into_iter().find(|t| t.name() == table)
}
pub(crate) fn exportable(table: &str) -> bool {
    entry(table).is_some_and(|e| matches!(e.rule, Rule::Open { .. }))
}
pub(crate) fn never(table: &str) -> &'static [&'static str] {
    match entry(table).map(|e| &e.rule) {
        Some(Rule::Open { never, .. }) => never,
        _ => &[],
    }
}
#[derive(Clone, Debug)]
pub(crate) struct Hop {
    pub table: &'static str,
    pub index: &'static str,
    pub eq: Vec<(&'static str, &'static str)>,
    pub extra: Option<&'static str>,
    pub membership: bool,
}

// TS: hub/convex/lib/purge.ts:266-318. These six tables remain raw rows in importedRows. The five project
// parent fields are shared with krnl-core::parents; an installation belongs directly to a workspace.
type KeptHop = (&'static str, &'static str, &'static str, &'static str, Option<&'static str>);
const KEPT: &[KeptHop] = &[
    ("githubInstallations", "workspaces", "by_workspaceId", "workspaceId", None),
    ("githubRepos", "projects", "by_projectId", "projectId", None),
    ("releaseFeeds", "projects", "by_projectId_and_productId", "projectId", Some("productId")),
    ("releaseFeeds", "githubRepos", "by_githubRepoId_and_productId", "githubRepoId", Some("productId")),
    ("githubLinks", "issues", "by_issueId", "issueId", None),
    // Its project index has two free fields; hopFor deliberately refuses that route.
    ("changelogEntries", "projects", "by_projectId_and_publishedAt", "projectId", Some("publishedAt")),
    ("whatsTrueLinks", "projects", "by_projectId", "projectId", None),
];

// TS: hub/convex/lib/exportWalk.ts:54 hopFor, 73 hopsFrom. Breadth first, map and parent order.
pub(crate) fn hops_from(root: &str, target: &str) -> AppResult<Option<Vec<Hop>>> {
    let mut seen = std::collections::HashSet::from([root.to_owned()]);
    let mut level = vec![(root.to_owned(), Vec::new())];
    while !level.is_empty() {
        let mut next = Vec::new();
        for (parent, path) in level {
            for e in MAP.iter().filter(|e| exportable(e.table)) {
                if seen.contains(e.table) {
                    continue;
                }
                let mut candidates = Vec::new();
                if let Some(table) = native(e.table) {
                    if let Some(map) = purge::entry(table) {
                        for link in map.parents {
                            let purge::Link::Under { parent: p, index, eq, keep: None } = link else { continue };
                            if p.name() != parent {
                                continue;
                            }
                            let fields = Index::get(table, index)?.fields();
                            if fields.len() > eq.len() + 1 {
                                continue;
                            }
                            candidates.push(Hop {
                                table: e.table,
                                index,
                                eq: eq.to_vec(),
                                extra: fields.get(eq.len()).copied(),
                                membership: false,
                            });
                        }
                    }
                } else {
                    for &(table, p, index, field, extra) in KEPT {
                        if table == e.table && p == parent {
                            // Reuse the same kept parent contract the importer and purge use.
                            if p != "workspaces" && !krnl_core::parents::parents(table).contains(&(field, p)) {
                                continue;
                            }
                            candidates.push(Hop {
                                table: e.table,
                                index,
                                eq: vec![(field, "_id")],
                                extra,
                                membership: false,
                            });
                        }
                    }
                }
                if let Some(hop) = candidates.into_iter().next() {
                    seen.insert(e.table.to_owned());
                    let mut hops = path.clone();
                    hops.push(hop);
                    if e.table == target {
                        return Ok(Some(hops));
                    }
                    next.push((e.table.to_owned(), hops));
                }
            }
        }
        level = next;
    }
    Ok(None)
}
