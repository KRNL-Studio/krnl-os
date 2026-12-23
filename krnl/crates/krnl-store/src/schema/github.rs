//! GitHub and releases (hub/convex/schema.ts:849-1043): installations of the GitHub App, a project's
//! repositories and what they link to its issues, its changelog, what a repository sends to a what
//! changed? product and the changes on their way there, the pull requests no connected repository
//! sent, what connecting a repository found, and the webhook deliveries already handled. Every index
//! today's schema declares on them.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "github/001-tables",
        sql: concat!(
            // TS: hub/convex/schema.ts:849-858
            "create table githubInstallations (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("githubInstallations", "installationId"),
            key!("githubInstallations", "workspaceId"),
            "create index githubInstallations_by_installationId on githubInstallations (ix_installationId_t, ix_installationId_v, created, id);\n",
            "create index githubInstallations_by_workspaceId on githubInstallations (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            // TS: :861-874
            "create table githubRepos (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("githubRepos", "repoId"),
            key!("githubRepos", "projectId"),
            key!("githubRepos", "installationId"),
            "create index githubRepos_by_repoId on githubRepos (ix_repoId_t, ix_repoId_v, created, id);\n",
            "create index githubRepos_by_projectId on githubRepos (ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index githubRepos_by_installationId on githubRepos (ix_installationId_t, ix_installationId_v, created, id);\n",
            // TS: :878-890
            "create table releaseFeeds (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("releaseFeeds", "repoId"),
            key!("releaseFeeds", "projectId"),
            key!("releaseFeeds", "productId"),
            key!("releaseFeeds", "githubRepoId"),
            "create index releaseFeeds_by_repoId on releaseFeeds (ix_repoId_t, ix_repoId_v, created, id);\n",
            "create index releaseFeeds_by_projectId_and_productId on releaseFeeds (ix_projectId_t, ix_projectId_v, ix_productId_t, ix_productId_v, created, id);\n",
            "create index releaseFeeds_by_githubRepoId_and_productId on releaseFeeds (ix_githubRepoId_t, ix_githubRepoId_v, ix_productId_t, ix_productId_v, created, id);\n",
            // TS: :894-914
            "create table releaseFeedQueue (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("releaseFeedQueue", "feedId"),
            key!("releaseFeedQueue", "state"),
            key!("releaseFeedQueue", "due"),
            "create index releaseFeedQueue_by_feedId_and_state on releaseFeedQueue (ix_feedId_t, ix_feedId_v, ix_state_t, ix_state_v, created, id);\n",
            "create index releaseFeedQueue_by_state_and_due on releaseFeedQueue (ix_state_t, ix_state_v, ix_due_t, ix_due_v, created, id);\n",
            // TS: :919-925
            "create table releaseSends (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("releaseSends", "projectId"),
            key!("releaseSends", "until"),
            "create index releaseSends_by_projectId_and_until on releaseSends (ix_projectId_t, ix_projectId_v, ix_until_t, ix_until_v, created, id);\n",
            "create index releaseSends_by_until on releaseSends (ix_until_t, ix_until_v, created, id);\n",
            // TS: :930-943
            "create table githubStrays (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("githubStrays", "projectId"),
            key!("githubStrays", "repoId"),
            "create index githubStrays_by_projectId_and_repoId on githubStrays (ix_projectId_t, ix_projectId_v, ix_repoId_t, ix_repoId_v, created, id);\n",
            // TS: :946-959
            "create table githubProposals (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("githubProposals", "projectId"),
            key!("githubProposals", "mergedAt"),
            key!("githubProposals", "issueId"),
            key!("githubProposals", "repoId"),
            key!("githubProposals", "number"),
            "create index githubProposals_by_projectId_and_mergedAt on githubProposals (ix_projectId_t, ix_projectId_v, ix_mergedAt_t, ix_mergedAt_v, created, id);\n",
            "create index githubProposals_by_issueId_and_repoId_and_number on githubProposals (ix_issueId_t, ix_issueId_v, ix_repoId_t, ix_repoId_v, ix_number_t, ix_number_v, created, id);\n",
            // TS: :962-988
            "create table githubLinks (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("githubLinks", "issueId"),
            key!("githubLinks", "repoId"),
            key!("githubLinks", "kind"),
            key!("githubLinks", "number"),
            key!("githubLinks", "sha"),
            key!("githubLinks", "projectId"),
            key!("githubLinks", "mergedAt"),
            "create index githubLinks_by_issueId on githubLinks (ix_issueId_t, ix_issueId_v, created, id);\n",
            "create index githubLinks_by_issueId_and_repoId on githubLinks (ix_issueId_t, ix_issueId_v, ix_repoId_t, ix_repoId_v, created, id);\n",
            "create index githubLinks_by_repoId_and_kind_and_number on githubLinks (ix_repoId_t, ix_repoId_v, ix_kind_t, ix_kind_v, ix_number_t, ix_number_v, created, id);\n",
            "create index githubLinks_by_repoId_and_sha on githubLinks (ix_repoId_t, ix_repoId_v, ix_sha_t, ix_sha_v, created, id);\n",
            "create index githubLinks_by_projectId_and_repoId_and_mergedAt on githubLinks (ix_projectId_t, ix_projectId_v, ix_repoId_t, ix_repoId_v, ix_mergedAt_t, ix_mergedAt_v, created, id);\n",
            // TS: :1021-1023
            "create table githubDeliveries (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("githubDeliveries", "deliveryId"),
            key!("githubDeliveries", "at"),
            "create index githubDeliveries_by_deliveryId on githubDeliveries (ix_deliveryId_t, ix_deliveryId_v, created, id);\n",
            "create index githubDeliveries_by_at on githubDeliveries (ix_at_t, ix_at_v, created, id);\n",
            // TS: :1026-1043
            "create table changelogEntries (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("changelogEntries", "projectId"),
            key!("changelogEntries", "publishedAt"),
            key!("changelogEntries", "repoId"),
            key!("changelogEntries", "releaseId"),
            "create index changelogEntries_by_projectId_and_publishedAt on changelogEntries (ix_projectId_t, ix_projectId_v, ix_publishedAt_t, ix_publishedAt_v, created, id);\n",
            "create index changelogEntries_by_projectId_and_repoId_and_publishedAt on changelogEntries (ix_projectId_t, ix_projectId_v, ix_repoId_t, ix_repoId_v, ix_publishedAt_t, ix_publishedAt_v, created, id);\n",
            "create index changelogEntries_by_releaseId on changelogEntries (ix_releaseId_t, ix_releaseId_v, created, id);\n",
        ),
    }, Migration {
        name: "github/002-sync-semantic-keys",
        sql: concat!(
            "create index githubInstallations_by_workspaceId_and_installationId on githubInstallations (ix_workspaceId_t, ix_workspaceId_v, ix_installationId_t, ix_installationId_v, created, id);\n",
            "create index githubRepos_by_projectId_and_repoId on githubRepos (ix_projectId_t, ix_projectId_v, ix_repoId_t, ix_repoId_v, created, id);\n",
            key!("githubDeliveries", "workspaceId"),
            "create index githubDeliveries_by_workspaceId_and_deliveryId on githubDeliveries (ix_workspaceId_t, ix_workspaceId_v, ix_deliveryId_t, ix_deliveryId_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::GithubInstallations, "by_installationId", &["installationId"]),
        Index::new(Table::GithubInstallations, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::GithubInstallations, "by_workspaceId_and_installationId", &["workspaceId", "installationId"]),
        Index::new(Table::GithubRepos, "by_projectId_and_repoId", &["projectId", "repoId"]),
        Index::new(Table::GithubDeliveries, "by_workspaceId_and_deliveryId", &["workspaceId", "deliveryId"]),
        Index::new(Table::GithubRepos, "by_repoId", &["repoId"]),
        Index::new(Table::GithubRepos, "by_projectId", &["projectId"]),
        Index::new(Table::GithubRepos, "by_installationId", &["installationId"]),
        Index::new(Table::ReleaseFeeds, "by_repoId", &["repoId"]),
        Index::new(Table::ReleaseFeeds, "by_projectId_and_productId", &["projectId", "productId"]),
        Index::new(Table::ReleaseFeeds, "by_githubRepoId_and_productId", &["githubRepoId", "productId"]),
        Index::new(Table::ReleaseFeedQueue, "by_feedId_and_state", &["feedId", "state"]),
        Index::new(Table::ReleaseFeedQueue, "by_state_and_due", &["state", "due"]),
        Index::new(Table::ReleaseSends, "by_projectId_and_until", &["projectId", "until"]),
        Index::new(Table::ReleaseSends, "by_until", &["until"]),
        Index::new(Table::GithubStrays, "by_projectId_and_repoId", &["projectId", "repoId"]),
        Index::new(Table::GithubProposals, "by_projectId_and_mergedAt", &["projectId", "mergedAt"]),
        Index::new(Table::GithubProposals, "by_issueId_and_repoId_and_number", &["issueId", "repoId", "number"]),
        Index::new(Table::GithubLinks, "by_issueId", &["issueId"]),
        Index::new(Table::GithubLinks, "by_issueId_and_repoId", &["issueId", "repoId"]),
        Index::new(Table::GithubLinks, "by_repoId_and_kind_and_number", &["repoId", "kind", "number"]),
        Index::new(Table::GithubLinks, "by_repoId_and_sha", &["repoId", "sha"]),
        Index::new(Table::GithubLinks, "by_projectId_and_repoId_and_mergedAt", &["projectId", "repoId", "mergedAt"]),
        Index::new(Table::GithubDeliveries, "by_deliveryId", &["deliveryId"]),
        Index::new(Table::GithubDeliveries, "by_at", &["at"]),
        Index::new(Table::ChangelogEntries, "by_projectId_and_publishedAt", &["projectId", "publishedAt"]),
        Index::new(
            Table::ChangelogEntries,
            "by_projectId_and_repoId_and_publishedAt",
            &["projectId", "repoId", "publishedAt"],
        ),
        Index::new(Table::ChangelogEntries, "by_releaseId", &["releaseId"]),
    ],
};
