//! hub/convex/lib/purge.ts: deleting for good. Nothing here is reachable from a client: `purge` runs
//! inside the jobs in deletions.rs and inside the calls that delete something for good
//! (`channels:remove`, `messages:remove`).
//!
//! Two parts. `CASCADE` says, for every table the core stores, how its rows hang off a parent. The
//! walk (`purge`) follows it from one root (a doc, a project, a workspace, an account...) and removes
//! everything beneath, children before parents, the root last. The tests fail when a table is missing
//! from the map, and when a link fixes fields its index does not start with.
//!
//! Only the core's tables are here. Today's map also has database imports: each comes into the
//! map with its table. Until then the rows of those tables that krnl-import kept aside go with the row
//! they hang under (`drop_kept_under`), and the census the confirm dialog reads (`census`, for
//! deleteForever.ts's `whatGoes`) counts them under their tables' names.
//!
//! The core finds a link's rows by the fields it fixes (`Read::scan`), not through the named index;
//! the index name says which of today's indexes the link walks. The rows come in creation order
//! rather than the index's, which changes only which rows a batch takes first, never which go.

use std::collections::HashSet;

use krnl_core::id::is_id_of;
use krnl_core::parents::{is_id_of_table, number_of, PARENTS};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::types::Value as SqlValue;
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{kept_field, Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::chat::is_deleted;
use super::delete_forever::stalled;
use super::files_access::{claimed_file_workspace, claims_of, retain_page_file, retained_page_claim};
use super::js::js_number;
use super::prosemirror::take_rows;
use super::{fields, now_ms, str_of};
use crate::access::active_deletion;
use crate::{scheduler, storage};

/// What a purge can start from. TS: lib/purge.ts:25 ROOTS.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RootKind {
    Board,
    Doc,
    Database,
    Row,
    Channel,
    Message,
    Issue,
    Project,
    Workspace,
    User,
}

impl RootKind {
    #[cfg(test)]
    pub(crate) const ALL: [RootKind; 10] = [
        RootKind::Board,
        RootKind::Doc,
        RootKind::Database,
        RootKind::Row,
        RootKind::Channel,
        RootKind::Message,
        RootKind::Issue,
        RootKind::Project,
        RootKind::Workspace,
        RootKind::User,
    ];

    /// The table a root of this kind is a row of.
    pub(crate) fn table(self) -> Table {
        match self {
            RootKind::Board => Table::Boards,
            RootKind::Doc => Table::Docs,
            RootKind::Database => Table::Databases,
            RootKind::Row => Table::DatabaseRows,
            RootKind::Channel => Table::Channels,
            RootKind::Message => Table::Messages,
            RootKind::Issue => Table::Issues,
            RootKind::Project => Table::Projects,
            RootKind::Workspace => Table::Workspaces,
            RootKind::User => Table::Users,
        }
    }
}

/// A root: its kind and its row's id. TS: lib/purge.ts:38 PurgeRoot
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Root {
    pub kind: RootKind,
    pub id: String,
}

/// The most rows (and files) one call removes. A call that stops short schedules the next.
pub(crate) const PURGE_BATCH: i64 = 500;
/// The most children read at once from a table that has none of its own.
const READ_BATCH: i64 = 100;

/// How a table's rows are found from a parent. TS: lib/purge.ts:52 Link
/// - `Under`: `eq` names the fields to fix, each with the parent field that supplies the value (`_id`
///   is the parent's own id). A link with `keep` is followed for reachability only: those rows stay
///   when the parent goes, and the reason is the text.
/// - `Held`: the other direction. The parent holds the child's id in that field (a database row holds
///   its page).
#[cfg_attr(not(test), allow(dead_code, reason = "the index a link names is checked by the tests"))]
pub(crate) enum Link {
    Under {
        parent: Table,
        index: &'static str,
        eq: &'static [(&'static str, &'static str)],
        keep: Option<&'static str>,
    },
    Held {
        parent: Table,
        held: &'static str,
    },
}

impl Link {
    pub(crate) fn parent(&self) -> Table {
        match self {
            Link::Under { parent, .. } | Link::Held { parent, .. } => *parent,
        }
    }

    fn keeps(&self) -> bool {
        matches!(self, Link::Under { keep: Some(_), .. })
    }
}

/// One table of the map. TS: lib/purge.ts:77 Entry. What an export does with a table (`export`) is
/// krnl-import's and the export's, and is not repeated here.
#[cfg_attr(not(test), allow(dead_code, reason = "roots, references and reasons are checked by the tests"))]
pub(crate) struct Entry {
    pub table: Table,
    /// The kind of purge that can start at this table.
    pub root: Option<RootKind>,
    /// The ways its rows are found from a parent. Every one is walked, in this order.
    pub parents: &'static [Link],
    /// Fields that hold a stored file. The file goes with the row, unless another row still claims it.
    pub files: &'static [&'static str],
    /// Fields that point at something deletable and are not a link, each with what happens to the pointer.
    pub references: &'static [(&'static str, &'static str)],
    /// Why no root reaches this table: it belongs to no workspace and no person.
    pub unowned: Option<&'static str>,
}

const ENTRY: Entry =
    Entry { table: Table::Workspaces, root: None, parents: &[], files: &[], references: &[], unowned: None };

/// Rows whose `field` holds the parent's id. TS: lib/purge.ts:93 under
macro_rules! under {
    ($parent:ident, $index:literal, $field:literal) => {
        Link::Under { parent: Table::$parent, index: $index, eq: &[($field, "_id")], keep: None }
    };
}
/// TS: lib/purge.ts:94 inWorkspace
macro_rules! in_workspace {
    ($index:literal) => {
        under!(Workspaces, $index, "workspaceId")
    };
}
/// Rows found through an index that starts with the workspace and then the project. TS: lib/purge.ts:96
macro_rules! in_project {
    ($index:literal) => {
        Link::Under {
            parent: Table::Projects,
            index: $index,
            eq: &[("workspaceId", "workspaceId"), ("projectId", "_id")],
            keep: None,
        }
    };
}
/// Everything filed in a folder stays in its project, so a project's folders reach it too. TS: lib/purge.ts:102
const IN_FOLDER: Link = under!(Folders, "by_folderId", "folderId");

/// Every table of today's map, the ones the core lacks too, in today's order: the order a census meets the
/// tables under one parent, the ones krnl-import kept rows of among them. TS: lib/purge.ts:108 cascade, its keys
pub(crate) static ORDER: &[&str] = &[
    "apiKeys",
    "runRefusals",
    "mcpGrants",
    "mcpCodes",
    "mcpTokens",
    "pairings",
    "roomCodes",
    "grants",
    "members",
    "agentStatus",
    "agentSessions",
    "liveSessions",
    "notifications",
    "projects",
    "folders",
    "channels",
    "messages",
    "issues",
    "issueDescriptions",
    "issueActivity",
    "issueMedia",
    "reviews",
    "issueMoves",
    "retiredKeys",
    "issueViews",
    "sites",
    "siteConnections",
    "pins",
    "githubInstallations",
    "githubRepos",
    "workingRules",
    "releaseFeeds",
    "releaseFeedQueue",
    "releaseSends",
    "githubLinks",
    "githubStrays",
    "githubProposals",
    "changelogEntries",
    "whatsTrueLinks",
    "whatsTrueEvents",
    "githubDeliveries",
    "docs",
    "docEdits",
    "docRevisions",
    "docLinks",
    "docMedia",
    "databases",
    "databaseRows",
    "databaseComments",
    "databaseRelationEdges",
    "databaseViews",
    "databaseForms",
    "databaseTemplates",
    "databaseConfirmations",
    "issueBulkJobs",
    "issueBulkPieces",
    "databaseImports",
    "databaseImportChunks",
    "databaseChanges",
    "boards",
    "boardOps",
    "boardComments",
    "boardMedia",
    "runs",
    "runIssues",
    "historySessions",
    "historyNodes",
    "historyMessages",
    "historyItems",
    "clientErrors",
    "staleDigests",
    "errorDigests",
    "deletions",
    "workspaces",
    "users",
    "mcpClients",
    "signIns",
    "ssoCodes",
    "ssoSessions",
];

/// Where a table comes in ORDER; one that is not there (the core's own) comes last.
fn position(table: &str) -> usize {
    ORDER.iter().position(|t| *t == table).unwrap_or(ORDER.len())
}

/// Every table, in the order a walk visits them under one parent: today's order, the tables the core lacks left
/// out, and the core's own (deviceSignIns, uiPages, uiWidgets) beside its nearest sibling. Ways in come first, so a purge cuts
/// access before it removes what that access led to. TS: lib/purge.ts:108 cascade
pub(crate) static CASCADE: &[Entry] = &[
    // Ways in: keys, connections, codes and grants.
    Entry {
        table: Table::ApiKeys,
        parents: &[in_workspace!("by_workspaceId")],
        references: &[(
            "scope",
            "a workspace API key's projects (KOB-144); one that is gone gives its agent nothing there (access.ts, ownPerms checks the project is live) and Settings leaves it out",
        )],
        ..ENTRY
    },
    Entry {
        table: Table::RunRefusals,
        parents: &[under!(ApiKeys, "by_deviceKeyId_and_starterId", "deviceKeyId")],
        ..ENTRY
    },
    Entry {
        table: Table::McpGrants,
        parents: &[under!(Users, "by_userId", "userId"), in_workspace!("by_workspaceId")],
        ..ENTRY
    },
    Entry { table: Table::McpCodes, parents: &[under!(McpGrants, "by_grantId", "grantId")], ..ENTRY },
    Entry { table: Table::McpTokens, parents: &[under!(McpGrants, "by_grantId", "grantId")], ..ENTRY },
    Entry { table: Table::Pairings, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    Entry {
        table: Table::RoomCodes,
        parents: &[in_workspace!("by_workspaceId"), in_project!("by_workspaceId_and_projectId")],
        ..ENTRY
    },
    Entry {
        table: Table::Grants,
        parents: &[in_workspace!("by_workspaceId_and_projectId"), in_project!("by_workspaceId_and_projectId")],
        ..ENTRY
    },
    // People and their devices.
    Entry {
        table: Table::Members,
        parents: &[
            in_workspace!("by_workspaceId_and_kind"),
            Link::Under {
                parent: Table::Users,
                index: "by_userId_and_workspaceId",
                eq: &[("userId", "_id")],
                keep: Some(
                    "what a person wrote stays in a shared workspace; deleting an account anonymises the member instead",
                ),
            },
        ],
        ..ENTRY
    },
    Entry { table: Table::AgentStatus, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    Entry { table: Table::SupportAccess, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    // The core's own: a cloud agent's doorbell, which goes with its workspace.
    Entry { table: Table::AgentWakes, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    // Private notes go with the account even when the workspace keeps an anonymised member.
    Entry {
        table: Table::Handoffs,
        parents: &[
            under!(Users, "by_userId", "userId"),
            under!(Members, "by_memberId", "memberId"),
            under!(Projects, "by_projectId", "projectId"),
        ],
        ..ENTRY
    },
    // A person's About me page and its history belong to the account alone.
    Entry { table: Table::AboutPages, parents: &[under!(Users, "by_userId", "userId")], ..ENTRY },
    Entry { table: Table::AboutChanges, parents: &[under!(Users, "by_userId", "userId")], ..ENTRY },
    Entry {
        table: Table::AgentSessions,
        parents: &[under!(Members, "by_agentId_and_conversation_and_audience", "agentId")],
        ..ENTRY
    },
    Entry {
        table: Table::LiveSessions,
        parents: &[under!(Members, "by_agentId_and_cliSessionId", "agentId")],
        references: &[(
            "issueId",
            "the issue it last claimed, shown only while that claim is still its own; one that is gone shows nothing (liveSessions.ts, claimedBy)",
        )],
        ..ENTRY
    },
    // The inbox. An item goes with whatever it points at, as well as with the person it was for.
    Entry {
        table: Table::Notifications,
        parents: &[
            under!(Members, "by_recipientId_and_doneAt", "recipientId"),
            under!(Messages, "by_messageId", "messageId"),
            under!(Issues, "by_issueId", "issueId"),
            under!(Docs, "by_docId", "docId"),
            under!(Boards, "by_boardId", "boardId"),
            under!(Runs, "by_runId", "runId"),
            under!(Channels, "by_channelId", "channelId"),
            under!(BoardComments, "by_boardCommentId", "boardCommentId"),
        ],
        references: &[(
            "issueIds",
            "the issues a grouped notice names (KOB-52); one that is gone hides it from the inbox (access.ts, seesNotice), and it goes with its recipient",
        )],
        ..ENTRY
    },
    // Projects, and the folders that group what is in them.
    Entry {
        table: Table::Projects,
        root: Some(RootKind::Project),
        parents: &[in_workspace!("by_workspaceId_and_order")],
        references: &[
            ("moving", "where its docs, databases and boards are moving (moveKnowledge.ts); neither project can be deleted until they are there"),
            ("movingIn", "the project moving its docs, databases and boards into this one; neither can be deleted until they are here"),
        ],
        ..ENTRY
    },
    Entry {
        table: Table::Folders,
        parents: &[
            in_workspace!("by_workspaceId_and_projectId_and_order"),
            in_project!("by_workspaceId_and_projectId_and_order"),
        ],
        ..ENTRY
    },
    // Chat.
    Entry {
        table: Table::Channels,
        root: Some(RootKind::Channel),
        parents: &[
            in_workspace!("by_workspaceId_and_projectId"),
            in_project!("by_workspaceId_and_projectId"),
            IN_FOLDER,
        ],
        ..ENTRY
    },
    // No link from a thread root to its replies: purging one message must not take other people's
    // replies with it. A root that still has replies is refused (see `refusal_for`). A channel or a
    // workspace takes every message, replies included, through its own link.
    Entry {
        table: Table::Messages,
        root: Some(RootKind::Message),
        parents: &[in_workspace!("by_workspaceId"), under!(Channels, "by_channelId", "channelId")],
        references: &[
            ("issueId", "a chat line about an issue stays in its channel when the issue goes"),
            ("parentId", "a root with replies is refused, so no reply is left pointing at a root that went"),
        ],
        ..ENTRY
    },
    // The core's own: the files a message carries. They go with the message, and their bytes with them.
    Entry {
        table: Table::MessageMedia,
        files: &["storageId"],
        parents: &[under!(Messages, "by_messageId", "messageId")],
        ..ENTRY
    },
    // The core's own: the dedupe keys `post` has seen. Each goes with its workspace; one whose message went
    // first still answers `deduped`, with no id, so a connector's retry never posts twice.
    Entry {
        table: Table::AlertKeys,
        parents: &[in_workspace!("by_workspaceId")],
        references: &[("messageId", "the message the key made; one that is gone answers a retry with no id")],
        ..ENTRY
    },
    // Issues, and what is filed against them.
    Entry {
        table: Table::Issues,
        root: Some(RootKind::Issue),
        parents: &[
            in_workspace!("by_workspaceId"),
            under!(Projects, "by_projectId_and_status_and_rank", "projectId"),
            IN_FOLDER,
        ],
        references: &[
            ("workQueue", "it lists the issues it waits on; one that is gone is simply not waited for"),
            ("parentId", "an issue deleted for good leaves its family first (deleteForever.ts), and a project takes parent and sub-issues together"),
            ("duplicateOf", "the issue it was closed as a duplicate of; one that is gone is simply not linked"),
        ],
        ..ENTRY
    },
    Entry {
        table: Table::IssueDescriptions,
        parents: &[under!(Issues, "by_issueId_and_revision", "issueId")],
        ..ENTRY
    },
    Entry {
        table: Table::IssueActivity,
        parents: &[under!(Issues, "by_issueId", "issueId")],
        references: &[("relatedIssueId", "the activity stays with its own issue; only administrators see it once the related issue is gone")],
        ..ENTRY
    },
    // TS: lib/purge.ts:250. An issue's screenshots, from dev mode pins.
    Entry {
        table: Table::IssueMedia,
        files: &["storageId"],
        parents: &[under!(Issues, "by_issueId", "issueId")],
        ..ENTRY
    },
    // Exports as workspaceRows(), as in lib/purge.ts:249.
    Entry { table: Table::Reviews, parents: &[under!(Issues, "by_issueId_and_round", "issueId")], ..ENTRY },
    // An old key of an issue that moved goes with the issue alone. The project the key was in may go first, and the
    // key still holds a pull request that only refers to it (github.ts).
    Entry {
        table: Table::IssueMoves,
        parents: &[under!(Issues, "by_issueId", "issueId")],
        ..ENTRY
    },
    Entry { table: Table::RetiredKeys, parents: &[under!(Projects, "by_projectId_and_key", "projectId")], ..ENTRY },
    // A person's saved filters go with their project; they point at no issue.
    Entry {
        table: Table::IssueViews,
        parents: &[under!(Projects, "by_projectId_and_memberId", "projectId")],
        ..ENTRY
    },
    // TS: lib/purge.ts:261-269. Sites and pins export as workspace rows; connections are secrets only.
    Entry { table: Table::Sites, parents: &[under!(Projects, "by_projectId", "projectId")], ..ENTRY },
    Entry {
        table: Table::SiteConnections,
        parents: &[under!(Sites, "by_siteId_and_memberId", "siteId")],
        ..ENTRY
    },
    Entry {
        table: Table::Pins,
        parents: &[under!(Issues, "by_issueId", "issueId"), under!(Sites, "by_siteId_and_route", "siteId")],
        ..ENTRY
    },
    // GitHub. The installation belongs to the workspace; a repository and its links to a project.
    // TS: lib/purge.ts:271-273
    Entry { table: Table::GithubInstallations, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    Entry { table: Table::GithubRepos, parents: &[under!(Projects, "by_projectId", "projectId")], ..ENTRY },
    // Exports as workspaceRows(), as in lib/purge.ts:272.
    Entry {
        table: Table::WorkingRules,
        parents: &[
            under!(Workspaces, "by_workspaceId_and_projectId", "workspaceId"),
            under!(Projects, "by_projectId", "projectId"),
        ],
        ..ENTRY
    },
    // What a repository sends to a linked what changed? product, and what is on its way there. TS: lib/purge.ts:281-293
    Entry {
        table: Table::ReleaseFeeds,
        parents: &[
            under!(Projects, "by_projectId_and_productId", "projectId"),
            under!(GithubRepos, "by_githubRepoId_and_productId", "githubRepoId"),
        ],
        ..ENTRY
    },
    Entry { table: Table::ReleaseFeedQueue, parents: &[under!(ReleaseFeeds, "by_feedId_and_state", "feedId")], ..ENTRY },
    Entry { table: Table::ReleaseSends, parents: &[under!(Projects, "by_projectId_and_until", "projectId")], ..ENTRY },
    // TS: lib/purge.ts:294-316
    Entry {
        table: Table::GithubLinks,
        parents: &[
            under!(Issues, "by_issueId", "issueId"),
            under!(Projects, "by_projectId_and_repoId_and_mergedAt", "projectId"),
        ],
        ..ENTRY
    },
    Entry { table: Table::GithubStrays, parents: &[under!(Projects, "by_projectId_and_repoId", "projectId")], ..ENTRY },
    Entry {
        table: Table::GithubProposals,
        parents: &[
            under!(Issues, "by_issueId_and_repoId_and_number", "issueId"),
            under!(Projects, "by_projectId_and_mergedAt", "projectId"),
        ],
        ..ENTRY
    },
    Entry {
        table: Table::ChangelogEntries,
        parents: &[under!(Projects, "by_projectId_and_publishedAt", "projectId")],
        references: &[(
            "issueIds",
            "the issues a release finished; one that is gone is left out of the list when it is read",
        )],
        ..ENTRY
    },
    // The what's true? product a project's docs are kept true in. Its sealed token never leaves the server.
    // TS: lib/purge.ts:317-325
    Entry { table: Table::WhatsTrueLinks, parents: &[under!(Projects, "by_projectId", "projectId")], ..ENTRY },
    Entry {
        table: Table::WhatsTrueEvents,
        parents: &[under!(Projects, "by_projectId_and_eventId", "projectId")],
        references: &[("issueId", "the issue an event opened; a close finds it gone and moves nothing")],
        ..ENTRY
    },
    // TS: lib/purge.ts:327-331
    Entry {
        table: Table::GithubDeliveries,
        unowned: Some("webhook deliveries already handled, kept a week; they name no workspace"),
        ..ENTRY
    },
    // Docs. A page is also found from the database row that holds it (and, once they are here, from a
    // database template).
    Entry {
        table: Table::Docs,
        root: Some(RootKind::Doc),
        parents: &[
            in_workspace!("by_workspaceId"),
            in_project!("by_workspaceId_and_projectId"),
            under!(Docs, "by_parentId", "parentId"),
            IN_FOLDER,
            Link::Held { parent: Table::DatabaseRows, held: "pageId" },
            Link::Held { parent: Table::DatabaseTemplates, held: "pageId" },
        ],
        references: &[
            ("databaseTemplateId", "the template holds its page by pageId, and the page goes with it"),
            ("databaseRowId", "the row holds its page by pageId, and the page goes with it"),
            ("archivedWith", "it names the page it was archived with; a page that is gone is not restored with"),
            ("supersededBy", "it names the page that replaced this one; the pointer is left as it was"),
        ],
        ..ENTRY
    },
    Entry { table: Table::DocEdits, parents: &[under!(Docs, "by_docId", "docId")], ..ENTRY },
    Entry { table: Table::DocRevisions, parents: &[under!(Docs, "by_docId_and_revision", "docId")], ..ENTRY },
    Entry {
        table: Table::DocLinks,
        parents: &[under!(Docs, "by_fromId", "fromId"), under!(Docs, "by_toId", "toId")],
        ..ENTRY
    },
    Entry {
        table: Table::DocMedia,
        files: &["storageId"],
        parents: &[in_workspace!("by_workspaceId"), under!(Docs, "by_docId", "docId")],
        references: &[("retainedPlace", "the original access stays restricted if its place goes")],
        ..ENTRY
    },
    // Databases.
    Entry {
        table: Table::Databases,
        root: Some(RootKind::Database),
        parents: &[in_workspace!("by_workspaceId"), in_project!("by_workspaceId_and_projectId"), IN_FOLDER],
        ..ENTRY
    },
    Entry {
        table: Table::DatabaseRows,
        root: Some(RootKind::Row),
        parents: &[under!(Databases, "by_databaseId", "databaseId")],
        references: &[
            ("parentId", "a sub-item is deleted with its row by deleteForever.ts (deleteRow), deepest first, each a purge of its own"),
            ("ancestors", "the rows above a sub-item, which deleteRow deletes from the bottom up"),
        ],
        ..ENTRY
    },
    Entry { table: Table::DatabaseComments, parents: &[under!(DatabaseRows, "by_rowId", "rowId")], ..ENTRY },
    Entry {
        table: Table::DatabaseRelationEdges,
        parents: &[
            under!(DatabaseRows, "by_sourceId_and_propertyId", "sourceId"),
            under!(DatabaseRows, "by_targetId", "targetId"),
        ],
        ..ENTRY
    },
    Entry { table: Table::DatabaseViews, parents: &[under!(Databases, "by_databaseId", "databaseId")], ..ENTRY },
    // TS: hub/convex/lib/purge.ts:390
    Entry { table: Table::DatabaseForms, parents: &[under!(Databases, "by_databaseId", "databaseId")], ..ENTRY },
    // TS: hub/convex/lib/purge.ts:394
    Entry { table: Table::DatabaseTemplates, parents: &[under!(Databases, "by_databaseId", "databaseId")], ..ENTRY },
    Entry {
        table: Table::DatabaseConfirmations,
        parents: &[under!(Databases, "by_databaseId", "databaseId")],
        references: &[("targets", "rows a preview named; one gone since makes the confirm ask for a fresh preview")],
        ..ENTRY
    },
    // The core's own: Knowledge App Pages and the sandboxed widgets they show (Intelligent UI). Filed like a
    // database, so they go with its place; an embedded page goes with the doc it sits in, too.
    Entry {
        table: Table::UiPages,
        parents: &[
            in_workspace!("by_workspaceId"),
            in_project!("by_workspaceId_and_projectId"),
            IN_FOLDER,
            under!(Docs, "by_embeddedInDocId", "embeddedInDocId"),
        ],
        references: &[
            ("spec", "the databases and widgets its blocks read; one that is gone shows a Repair binding card"),
            ("template", "the databases and widgets a template install made; reinstalling makes them again"),
        ],
        ..ENTRY
    },
    Entry {
        table: Table::UiWidgets,
        parents: &[in_workspace!("by_workspaceId"), in_project!("by_workspaceId_and_projectId"), IN_FOLDER],
        references: &[("manifest", "the databases its actions may write; one that is gone refuses the action")],
        ..ENTRY
    },
    // TS: hub/convex/lib/purge.ts:400-408
    // Export leaves these out: the issues keep the changes after the job is forgotten.
    Entry { table: Table::IssueBulkJobs, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    Entry {
        table: Table::IssueBulkPieces,
        parents: &[under!(IssueBulkJobs, "by_jobId_and_index", "jobId")],
        references: &[("issueIds", "an issue gone since is skipped, as it is in any bulk change")],
        ..ENTRY
    },
    // TS: hub/convex/lib/purge.ts:409-416. Transient, export-leftOut rows.
    Entry { table: Table::DatabaseImports, parents: &[under!(Databases, "by_databaseId", "databaseId")], ..ENTRY },
    Entry {
        table: Table::DatabaseImportChunks,
        parents: &[under!(DatabaseImports, "by_importId_and_offset", "importId")],
        ..ENTRY
    },
    // A row deleted for good takes its history with it; an undo of a change that touched it skips it.
    Entry {
        table: Table::DatabaseChanges,
        parents: &[
            under!(Databases, "by_databaseId_and_batchId", "databaseId"),
            under!(DatabaseRows, "by_rowId", "rowId"),
        ],
        references: &[(
            "undoDatabaseId",
            "it can name another database, for a change made here to a row there; that row keeps its own history, as the rest of that database does",
        )],
        ..ENTRY
    },
    // TS: lib/purge.ts:428-439. Boards, ops and media export as workspaceRows, comments as sharedRows;
    // media carries its file.
    Entry { table: Table::Boards, root: Some(RootKind::Board), parents: &[in_workspace!("by_workspaceId"), in_project!("by_workspaceId_and_projectId"), IN_FOLDER], ..ENTRY },
    Entry { table: Table::BoardOps, parents: &[under!(Boards, "by_boardId", "boardId")], ..ENTRY },
    Entry { table: Table::BoardComments, parents: &[under!(Boards, "by_boardId", "boardId")], ..ENTRY },
    Entry { table: Table::BoardMedia, files: &["storageId"], parents: &[under!(Boards, "by_boardId_and_name", "boardId")], ..ENTRY },
    Entry {
        table: Table::RunRequests,
        parents: &[
            under!(Workspaces, "by_workspaceId", "workspaceId"),
            under!(ApiKeys, "by_deviceKeyId", "deviceKeyId"),
            under!(Members, "by_ownerId", "ownerId"),
            under!(Members, "by_askerId", "askerId"),
            under!(Members, "by_agentId", "agentId"),
            under!(Channels, "by_channelId", "channelId"),
            under!(Messages, "by_threadId", "threadId"),
            under!(Messages, "by_messageId", "messageId"),
            under!(Issues, "by_issueId", "issueId"),
            under!(Projects, "by_projectId", "projectId"),
        ],
        ..ENTRY
    },
    // Runs: found from the workspace, the project, and each thing a run was started from.
    Entry {
        table: Table::Runs,
        parents: &[
            in_workspace!("by_workspaceId_and_status"),
            under!(Projects, "by_projectId", "projectId"),
            under!(Issues, "by_issueId", "issueId"),
            under!(Channels, "by_channelId", "channelId"),
            under!(Messages, "by_threadId", "threadId"),
        ],
        references: &[("threadQuotaId", "the inherited quota stays with the run, which belongs to the conversation where it reports")],
        ..ENTRY
    },
    Entry {
        table: Table::RunIssues,
        parents: &[
            under!(Runs, "by_runId", "runId"),
            under!(Issues, "by_issueId_and_agentId_and_runOrder", "issueId"),
        ],
        ..ENTRY
    },
    // A person's own History: nothing in it belongs to a workspace.
    Entry {
        table: Table::HistorySessions,
        parents: &[under!(Users, "by_userId_and_endedAt", "userId")],
        ..ENTRY
    },
    Entry {
        table: Table::HistoryNodes,
        parents: &[
            under!(Users, "by_userId_and_endedAt", "userId"),
            under!(HistorySessions, "by_sessionId", "sessionId"),
        ],
        ..ENTRY
    },
    Entry {
        table: Table::HistoryMessages,
        parents: &[under!(HistorySessions, "by_sessionId_and_seq", "sessionId")],
        ..ENTRY
    },
    Entry { table: Table::HistoryItems, parents: &[under!(HistorySessions, "by_sessionId", "sessionId")], ..ENTRY },
    // Errors the app reported (KOB-39). One that names a workspace goes with it; the rest name no one.
    Entry { table: Table::ClientErrors, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    // TS: lib/purge.ts:472
    Entry {
        table: Table::StaleDigests,
        unowned: Some("the days the stale-issue digest ran, for every workspace at once; a row names no person"),
        ..ENTRY
    },
    Entry {
        table: Table::ErrorDigests,
        unowned: Some("the days the error digest ran, for every workspace at once; a row names no person"),
        references: &[(
            "told",
            "the workspaces told that day; one that is gone was told already, and the day goes after 90 days",
        )],
        ..ENTRY
    },
    // The log of what was deleted: a workspace's own rows go with it.
    Entry {
        table: Table::Deletions,
        parents: &[in_workspace!("by_workspaceId")],
        references: &[
            ("by", "who asked is kept as an id, even once that person or workspace is gone"),
            ("rowPlace", "the verified page scope is used during a row purge and cleared when it finishes"),
        ],
        ..ENTRY
    },
    // The roots at the top: a workspace, and a person.
    Entry {
        table: Table::Workspaces,
        root: Some(RootKind::Workspace),
        references: &[
            ("createdBy", "it names the person who made the workspace, for the cap on making them; once their account is deleted it names nobody"),
            ("deletion", "it names the owner who asked for the deletion; the workspace goes before that person could"),
        ],
        ..ENTRY
    },
    Entry {
        table: Table::Users,
        root: Some(RootKind::User),
        references: &[("lastWorkspaceId", "a hint about which workspace to open first; sign-in falls back to another")],
        ..ENTRY
    },
    Entry { table: Table::WorkspaceAppearance, parents: &[in_workspace!("by_workspaceId")], ..ENTRY },
    Entry {
        table: Table::WorkspaceThemes,
        parents: &[in_workspace!("by_workspaceId_and_themeId")],
        references: &[("offeredBy", "who offered a theme; it stays on offer once they have left, and an admin can take it back")],
        ..ENTRY
    },
    Entry {
        table: Table::ThemePictures,
        parents: &[in_workspace!("by_workspaceId"), under!(Users, "by_userId", "userId")],
        files: &["storageId"],
        ..ENTRY
    },
    Entry { table: Table::AppearancePreferences, parents: &[under!(Users, "by_userId", "userId")], ..ENTRY },
    Entry { table: Table::SavedThemes, parents: &[under!(Users, "by_userId_and_themeId", "userId")], ..ENTRY },
    // The core's own: who this device signs in as. Today's sign-ins name no one; a binding here names
    // the person it signs in, so it goes with them.
    Entry { table: Table::DeviceSignIns, parents: &[under!(Users, "by_userId", "userId")], ..ENTRY },
    Entry {
        table: Table::McpClients,
        unowned: Some("apps registered to connect over MCP; a registration names no workspace and no person"),
        ..ENTRY
    },
];

/// Tables the walk does not read as rows of their own, and what becomes of each. TS: lib/purge.ts:533
/// engineTables, with the editor component's text as the core keeps it.
#[cfg(test)]
pub(crate) const ENGINE_TABLES: &[(Table, &str)] = &[
    (
        Table::Storage,
        "stored files: removed with storage::delete, with their bytes, when the last row claiming one goes",
    ),
    (Table::ScheduledFunctions, "scheduled calls: run, then swept by the scheduler's purge"),
    (
        Table::DocUpdates,
        "the editor text of a page (doc_content.rs), as the prosemirror-sync component keeps it: removed with the page",
    ),
];

/* ------------------------------------------------------------------ the map as a graph */

/// The map's entry for a table.
pub(crate) fn entry(table: Table) -> Option<&'static Entry> {
    CASCADE.iter().find(|e| e.table == table)
}

/// What is found under a table: the links followed when a parent goes, in map order. TS: lib/purge.ts:555
pub(crate) fn edges_of(table: Table) -> Vec<(Table, &'static Link)> {
    CASCADE
        .iter()
        .flat_map(|e| e.parents.iter().map(move |l| (e.table, l)))
        .filter(|(_, l)| l.parent() == table && !l.keeps())
        .collect()
}

/// A table nothing hangs off: no link of the map, and nothing krnl-import keeps aside.
fn is_leaf(table: Table) -> bool {
    edges_of(table).is_empty() && kept_under(table.name()).is_empty()
}

/// Every table a purge from `table` reaches, itself included. TS: lib/purge.ts:560
pub(crate) fn reachable_from(table: Table) -> Vec<Table> {
    let mut seen = vec![table];
    let mut i = 0;
    while i < seen.len() {
        for (child, _) in edges_of(seen[i]) {
            if !seen.contains(&child) {
                seen.push(child);
            }
        }
        i += 1;
    }
    seen
}

/* ------------------------------------------------------------------ the walk */

/// What a purge removed. TS: lib/purge.ts:568 Counts
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Counts {
    kept_retained: i64,
    pub rows: i64,
    pub files: i64,
    pub bytes: f64,
}

impl Counts {
    fn room(&self, batch: i64) -> i64 {
        batch - self.rows - self.files - self.kept_retained
    }

    pub(crate) fn to_json(self) -> Value {
        json!({ "rows": self.rows, "files": self.files, "bytes": js_number(self.bytes) })
    }
}

/// A row whose children are being removed. `edge` is the next link under it to walk.
struct Frame {
    table: Table,
    id: String,
    row: Option<Doc>,
    edge: usize,
}

fn cost(table: Table) -> i64 {
    1 + entry(table).map_or(0, |e| e.files.len() as i64)
}

/// The rows a link finds under a frame, at most `take`. Purge is internal: no member is asking, so
/// access refuses nothing, and it reads every row. TS: lib/purge.ts:589 children
fn children(r: &Read, child: Table, index: &str, eq: &[(&str, &str)], frame: &Frame, take: i64) -> AppResult<Vec<Doc>> {
    let mut fixed: Vec<(&str, Value)> = Vec::new();
    for (field, from) in eq {
        let value = if *from == "_id" {
            Value::from(frame.id.as_str())
        } else {
            match frame.row.as_ref().and_then(|row| row.get(*from)) {
                Some(v) if !v.is_null() => v.clone(),
                // The parent row is already gone (a purge started again after its root went): this link needs it.
                _ => return Ok(Vec::new()),
            }
        };
        fixed.push((*field, value));
    }
    let take = take.max(0) as usize;
    if let Ok(index) = Index::get(child, index) {
        let range = fixed.into_iter().fold(index.all(), |range, (field, value)| range.eq(field, value));
        return Ok(take_rows(r.walk(&range, Order::Asc, None)?, take));
    }
    // Some equality-only links have no native index. Their hosted index ends at the fixed keys.
    Ok(take_rows(r.scan(child, &fixed, Order::Asc, None)?, take))
}

fn id_of(row: &Doc) -> String {
    str_of(row, "_id").to_owned()
}

/// A file goes when the last row that claims it does: a live media row, or one krnl-import kept aside, in any
/// workspace. TS: lib/purge.ts:610 dropFile
fn drop_file(w: &Write, storage_id: &str, counts: &mut Counts) -> AppResult<()> {
    if claims_of(w, storage_id)?.count > 0 || kept_claim(w, storage_id)? {
        return Ok(());
    }
    let Some(file) = w.get(Table::Storage, storage_id)? else { return Ok(()) };
    storage::delete(w, storage_id)?;
    counts.files += 1;
    counts.bytes += file.get("size").and_then(Value::as_f64).unwrap_or(0.0);
    Ok(())
}

/// The text a page is being edited into, kept apart from the page row as the editor component keeps
/// it (`deleteDocument`), and the editor's copy of it krnl-import kept aside (its snapshots and steps, until
/// docContent:moveIn moves them in). Like today's, none of it is counted in what the purge removed, nor
/// against the call's room, nor in the census: today the component removes its own rows with the page, apart
/// from the walk (TS: lib/purge.ts:624, and :534 engineTables).
fn remove_editor_text(w: &Write, page: &Doc) -> AppResult<()> {
    let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", str_of(page, "_id"));
    for update in take_rows(w.walk(&range, Order::Asc, None)?, usize::MAX) {
        w.delete(Table::DocUpdates, str_of(&update, "_id"))?;
    }
    let [snapshots, deltas] = EDITOR_TABLES;
    w.conn()
        .execute(&kept_editor_text_sql(), params![snapshots, deltas, str_of(page, "workspaceId"), str_of(page, "_id")])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

/// The editor component's tables, as krnl-import keeps their rows aside: each names its page as `id`.
const EDITOR_TABLES: [&str; 2] = ["prosemirrorSync/snapshots", "prosemirrorSync/deltas"];

/// The statement that removes the editor's copy of page `?4` of workspace `?3` that krnl-import kept (`?1`, `?2`).
fn kept_editor_text_sql() -> String {
    format!("delete from importedRows where tbl in (?1, ?2) and workspaceId = ?3 and {} = ?4", kept_field("id"))
}

/// An issue's work queue job that was still open when the workspace was exported: krnl-import keeps it aside by
/// the issue's id under `issues.workQueue` (its `QUEUE_JOBS`) until `workQueue:moveIn` puts it back on the issue
/// (work_queue_move_in.rs). It is a field of the issue, so it goes with the issue and is not counted apart from
/// it, in the purge or in the census.
fn remove_saved_queue(w: &Write, issue_id: &str) -> AppResult<()> {
    w.conn()
        .execute("delete from importedRows where id = ?1 and tbl = 'issues.workQueue'", [issue_id])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

/// TS: lib/purge.ts:620 removeRow
fn remove_row(w: &Write, table: Table, row: &Doc, counts: &mut Counts) -> AppResult<()> {
    // TS: hub/convex/lib/purge.ts:623 removeRow. Keep ambiguous claims blocked across batches.
    for field in entry(table).map_or(&[][..], |e| e.files) {
        if let Some(id) = row.get(*field).and_then(Value::as_str).filter(|id| !id.is_empty()) {
            if claims_of(w, id)?.count > 1 {
                storage::block_ambiguous_file(w, id)?;
            }
        }
    }
    w.delete(table, str_of(row, "_id"))?;
    counts.rows += 1;
    if table == Table::Docs {
        remove_editor_text(w, row)?;
    }
    if table == Table::Issues {
        remove_saved_queue(w, str_of(row, "_id"))?;
    }
    for field in entry(table).map_or(&[][..], |e| e.files) {
        if let Some(id) = row.get(*field).and_then(Value::as_str).filter(|id| !id.is_empty()) {
            drop_file(w, id, counts)?;
        }
    }
    Ok(())
}

/* ------------------------------------------------------------------ what krnl-import kept aside */

// Rows krnl-import kept aside in `importedRows` (tables the core has no port of yet, media claims and their
// files until KOB-181, a database's rows until databases:moveIn, GitHub's and releases' until github:moveIn)
// would be rows of the workspace today, so they go with the row they hang under, found by krnl-core's
// `parents`. Each lookup reads one range of a kept field's index (krnl-store's `import/002-kept-fields`), and
// the queries here write the field as `kept_field` does, or SQLite would not use it.
//
// `importedRows` is this device's alone (krnl-store's schema/import.rs): another device that imported the
// same workspace keeps its own, which a purge here never reaches. Decided: tracked with the sync blockers,
// since sync is not on.

/// Whether a link of `parents` from a kept row of `child` to `parent` is walked down. For a table the core has,
/// only a link this map walks for its live rows: not one the map holds as a reference (a reply's root, a
/// sub-issue's parent, a sub-item's row, a board reply's thread), nor a parent's hold on it (a row's page goes
/// with the row, never the row with its page), nor a form's actor or publisher (members, whose purge must not
/// take the forms). A table the core lacks has no such links in `parents`.
fn followed(child: &str, field: &str, parent: &str) -> bool {
    // deleteRow walks live sub-items itself. The kept walk owns sub-items that are still aside.
    if child == "databaseRows" && field == "parentId" && parent == "databaseRows" {
        return true;
    }
    let Some(table) = Table::ALL.into_iter().find(|t| t.name() == child) else { return true };
    entry(table).is_some_and(|e| {
        e.parents.iter().any(|l| match l {
            Link::Under { parent: p, eq, keep: None, .. } => {
                p.name() == parent && eq.iter().any(|&(f, from)| f == field && from == "_id")
            }
            _ => false,
        })
    })
}

/// The kept tables found under a row of `parent` (by today's name), each with the field that names the parent, in
/// today's order. Not the editor's copy of a page: it goes with the page, as the component's rows do
/// (`remove_editor_text`).
/// Not a kept database: databases:moveIn drops one whose project has gone, with what it holds (its forms among
/// it), and moves the rest in, and its copy here may already be in another project (database_move_in.rs). A
/// database's kept rows do go with it once it is here. Decided: the dialog does not count a kept database.
fn kept_under(parent: &str) -> Vec<(&'static str, &'static str)> {
    let mut out: Vec<(&'static str, &'static str)> = PARENTS
        .iter()
        .flat_map(|&(table, links)| links.iter().filter(move |l| l.1 == parent).map(move |&(field, _)| (table, field)))
        .filter(|&(table, field)| {
            table != Table::Databases.name() && !EDITOR_TABLES.contains(&table) && followed(table, field, parent)
        })
        .collect();
    out.sort_by_key(|&(table, _)| position(table));
    out
}

/// The query for the kept rows of `?1` in workspace `?2` whose `field` is `?3`, after rowid `?5` in rowid order
/// (the index's own order past its fields), at most `?4`, each with the file it claims and the page it holds.
/// The cursor starts at i64::MIN so zero and negative rowids are read too.
fn kept_rows_sql(field: &str) -> String {
    let same_database = if field == "parentId" {
        format!(
            " and (tbl <> 'databaseRows' or ({} = ?2 and {} = coalesce(
                (select doc ->> '$.databaseId' from databaseRows where id = ?3 and doc ->> '$.workspaceId' = ?2),
                (select {} from importedRows where id = ?3 and tbl = 'databaseRows' and workspaceId = ?2))))",
            kept_field("workspaceId"),
            kept_field("databaseId"),
            kept_field("databaseId")
        )
    } else {
        String::new()
    };
    format!(
        "select rowid, id, {}, {} from importedRows where tbl = ?1 and workspaceId = ?2 and {} = ?3 and rowid > ?5{same_database}
         order by rowid limit ?4",
        kept_text("storageId"),
        kept_text(HELD),
        kept_field(field)
    )
}

/// The field in which a row holds its page: the one `held` link of the map (a database row's or a template's
/// page, the tests check).
const HELD: &str = "pageId";

/// A claim or hold names something only by a JSON text. `json_extract` also returns arrays and objects as text.
fn kept_text(field: &str) -> String {
    format!(
        "case when json_valid(doc) then case when json_type(doc, '$.{field}') = 'text'
         then json_extract(doc, '$.{field}') end end"
    )
}

/// The query for whether a kept media row (`?1` to `?3`), of any workspace, still claims file `?4`.
fn kept_claim_sql() -> String {
    format!(
        "select exists(select 1 from importedRows where tbl in (?1, ?2, ?3) and {} = ?4 and {} = ?4)",
        kept_field("storageId"),
        kept_text("storageId")
    )
}

/// Whether a media row krnl-import kept aside, in any workspace, claims the file. TS: lib/media.ts:12 claimsOf,
/// for the claims that wait in `importedRows`.
fn kept_claim(r: &Read, file: &str) -> AppResult<bool> {
    let [a, b, c] = super::files_access::MEDIA_TABLES;
    Ok(r.conn().query_row(&kept_claim_sql(), params![a, b, c, file], |row| row.get(0)).map_err(anyhow::Error::from)?)
}

/// The workspace of an independently kept claim that survives this workspace's purge.
fn surviving_file_workspace(r: &Read, file: &str, leaving: &str) -> AppResult<Option<String>> {
    if r.get(Table::Storage, file)?.is_some_and(|row| storage::ambiguous_claims(&row)) {
        return Ok(None);
    }
    if let Some(workspace) = claimed_file_workspace(r, file)? {
        if workspace != leaving && r.get(Table::Workspaces, &workspace)?.is_some() {
            return Ok(Some(workspace));
        }
    }
    let [a, b, c] = super::files_access::MEDIA_TABLES;
    let sql = format!(
        "select id, tbl, workspaceId, doc from importedRows where tbl in (?1, ?2, ?3) and {} = ?4 and {} = ?4
         and workspaceId <> ?5 and exists(select 1 from workspaces where id = importedRows.workspaceId)
         order by workspaceId",
        kept_field("storageId"),
        kept_text("storageId")
    );
    let mut stmt = r.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let rows = stmt
        .query_map(params![a, b, c, file, leaving], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))
        })
        .map_err(anyhow::Error::from)?;
    for row in rows {
        let (id, table, workspace, body) = row.map_err(anyhow::Error::from)?;
        let table = match table.as_str() {
            "docMedia" => Table::DocMedia,
            "boardMedia" => Table::BoardMedia,
            _ => Table::IssueMedia,
        };
        let Ok(claim) = serde_json::from_str::<Doc>(&body) else { continue };
        if verified_kept_claim(r, table, &id, &workspace, &claim)? {
            return Ok(Some(workspace));
        }
    }
    Ok(None)
}

/// A live row or tombstone takes precedence over an old imported claim.
fn verified_kept_claim(r: &Read, table: Table, id: &str, workspace: &str, claim: &Doc) -> AppResult<bool> {
    if !is_id_of_table(id, table.name())
        || r.get(table, id)?.is_some()
        || r.conn()
            .query_row("select exists(select 1 from deleted_rows where id = ?1)", [id], |row| row.get::<_, bool>(0))
            .map_err(anyhow::Error::from)?
        || (table.in_workspace() && claim.get("workspaceId").and_then(Value::as_str) != Some(workspace))
    {
        return Ok(false);
    }
    let (parent, key) = match table {
        Table::DocMedia => (Table::Docs, "docId"),
        Table::IssueMedia => (Table::Issues, "issueId"),
        _ => (Table::Boards, "boardId"),
    };
    Ok(r.get(parent, str_of(claim, key))?.is_some_and(|row| str_of(&row, "workspaceId") == workspace))
}

/// A kept row: its table, its id, the file it claims, the page it holds, the next kept table under it to look
/// in, and the rowid in that table read up to, past rows that stay.
struct Kept {
    rowid: i64,
    table: &'static str,
    id: String,
    file: Option<String>,
    page: Option<String>,
    edge: usize,
    after: i64,
}

impl Kept {
    fn cost(&self) -> i64 {
        1 + i64::from(self.file.is_some())
    }

    /// Whether it is a row of its table, as its id says, and so hangs where its parent field says. One that
    /// is not (a kept row whose id is another table's) is no parent of anything, and stays, as
    /// database_move_in.rs's `move_one` leaves it. A table with no number (krnl-core's `number_of`) is a leaf,
    /// nothing kept hangs under it, so its rows are taken by their parent field alone: the editor's copy of a
    /// page, whose own ids are the editor component's. A file's `_storage` row and an issue's saved work queue
    /// have no parent field, and go with what claims them. A kept copy of a live row also stays and is no
    /// parent: its fields may name an old home or hold.
    fn of_its_table(&self, r: &Read) -> AppResult<bool> {
        let ok = number_of(self.table).is_none() || is_id_of_table(&self.id, self.table);
        if !ok {
            tracing::warn!(id = self.id, table = self.table, "Kept row has an id of another table: it stays");
            return Ok(false);
        }
        // A live copy may have moved elsewhere: the kept copy no longer owns what it names.
        if let Some(table) = Table::ALL.into_iter().find(|t| t.name() == self.table) {
            if r.get(table, &self.id)?.is_some() {
                tracing::warn!(id = self.id, table = self.table, "Kept row has a live copy: it stays");
                return Ok(false);
            }
        }
        Ok(true)
    }
}

fn kept_rows(
    r: &Read,
    (table, field): (&'static str, &str),
    workspace: &str,
    parent: &str,
    after: i64,
    take: i64,
) -> AppResult<Vec<Kept>> {
    let mut stmt = r.conn().prepare_cached(&kept_rows_sql(field)).map_err(anyhow::Error::from)?;
    let found = stmt
        .query_map(params![table, workspace, parent, take.max(0), after], |row| {
            // A claim or a hold is a text: anything else in the field (a number, say) names nothing.
            let text = |i: usize| -> krnl_store::rusqlite::Result<Option<String>> {
                Ok(match row.get(i)? {
                    SqlValue::Text(f) if !f.is_empty() => Some(f),
                    _ => None,
                })
            };
            Ok(Kept {
                rowid: row.get(0)?,
                table,
                id: row.get(1)?,
                file: if super::files_access::MEDIA_TABLES.contains(&table) { text(2)? } else { None },
                page: text(3)?,
                edge: 0,
                after: i64::MIN,
            })
        })
        .map_err(anyhow::Error::from)?;
    Ok(found.collect::<Result<_, _>>().map_err(anyhow::Error::from)?)
}

/// The workspace a row's kept rows are kept under. None for a person, and for a row already gone: its kept
/// rows went before it did.
fn workspace_of(frame: &Frame) -> Option<&str> {
    frame.row.as_ref().map(|row| str_of(row, "workspaceId")).filter(|ws| !ws.is_empty())
}

/// A kept file goes with its last claim, kept or live, in any workspace, as `drop_file` drops a live one: its
/// kept `_storage` row and its bytes in `importedFiles`.
fn drop_kept_file(w: &Write, file: &str, counts: &mut Counts) -> AppResult<()> {
    if kept_claim(w, file)? || claims_of(w, file)?.count > 0 {
        return Ok(());
    }
    w.conn()
        .execute("delete from importedRows where tbl = '_storage' and id = ?1", [file])
        .map_err(anyhow::Error::from)?;
    let size: Option<f64> = w
        .conn()
        .query_row("select size from importedFiles where id = ?1", [file], |row| row.get(0))
        .optional()
        .map_err(anyhow::Error::from)?;
    if let Some(size) = size {
        w.conn().execute("delete from importedFiles where id = ?1", [file]).map_err(anyhow::Error::from)?;
        counts.files += 1;
        counts.bytes += size;
    }
    Ok(())
}

/// The live page a kept row holds, which goes with it as a live row's held page does (the map's `held` links,
/// TS: lib/purge.ts:672): only a page of the row's workspace that names the row back as its own, by
/// database_move_in.rs's `holds_its_page` rule (a template's page by `databaseTemplateId`). A page that does
/// not stays.
fn held_page(r: &Read, kept: &Kept, workspace: &str) -> AppResult<Option<Doc>> {
    let back = if kept.table == Table::DatabaseRows.name() {
        "databaseRowId"
    } else if kept.table == Table::DatabaseTemplates.name() {
        "databaseTemplateId"
    } else {
        return Ok(None);
    };
    let Some(page) = kept.page.as_deref().map(|id| r.get(Table::Docs, id)).transpose()?.flatten() else {
        return Ok(None);
    };
    let own =
        page.get(back).and_then(Value::as_str) == Some(kept.id.as_str()) && str_of(&page, "workspaceId") == workspace;
    Ok(own.then_some(page))
}

/// What the sweep under a row came to.
enum Swept {
    /// Nothing kept is left under it.
    Done,
    /// The call's room ran out.
    Full,
    /// A kept row holds this live page, which the walk takes first, as it takes a live row's.
    Page(Doc),
}

fn drop_kept_row(w: &Write, row: &Kept, counts: &mut Counts) -> AppResult<()> {
    w.conn().execute("delete from importedRows where id = ?1", [&row.id]).map_err(anyhow::Error::from)?;
    counts.rows += 1;
    match &row.file {
        Some(file) => drop_kept_file(w, file, counts),
        None => Ok(()),
    }
}

/// Preserve the sole kept page claim while its imported bytes wait for move-in.
fn retain_kept_page_file(
    w: &Write,
    row: &Kept,
    workspace: &str,
    live: &HashSet<(Table, String)>,
    row_place: Option<&Doc>,
    origin: Option<&url::Url>,
) -> AppResult<bool> {
    let Some(file) = row.file.as_deref().filter(|_| row.table == "docMedia") else { return Ok(false) };
    let (body, has_bytes): (String, bool) = w
        .conn()
        .query_row(
            "select doc, exists(select 1 from importedFiles where id = ?2) from importedRows where id = ?1",
            params![row.id, file],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(anyhow::Error::from)?;
    if !has_bytes && w.get(Table::Storage, file)?.is_none() {
        return Ok(false);
    }
    let Ok(claim) = serde_json::from_str::<Doc>(&body) else { return Ok(false) };
    if !verified_kept_claim(w, Table::DocMedia, &row.id, workspace, &claim)? || claims_of(w, file)?.count != 0 {
        return Ok(false);
    }
    let [a, b, c] = super::files_access::MEDIA_TABLES;
    let other_sql = format!(
        "select exists(select 1 from importedRows where tbl in (?1, ?2, ?3) and {} = ?4 and id <> ?5)",
        kept_field("storageId"),
    );
    if w.conn()
        .query_row(&other_sql, params![a, b, c, file, row.id], |r| r.get::<_, bool>(0))
        .map_err(anyhow::Error::from)?
    {
        return Ok(false);
    }
    let scope = row_place.filter(|scope| scope.get("docId") == claim.get("docId"));
    let purging = |table, id: &str| live.contains(&(table, id.to_owned()));
    let Some(patch) = retained_page_claim(w, &claim, purging, scope, origin)? else { return Ok(false) };
    let mut claim = claim;
    claim.extend(patch);
    w.conn()
        .execute("update importedRows set doc = ?2 where id = ?1", params![row.id, json!(claim).to_string()])
        .map_err(anyhow::Error::from)?;
    Ok(true)
}

/// The kept rows under a row that is about to go, and the kept rows under those in turn (a kept release
/// feed under a kept repository), each with its file. Depth first and within the call's room, as `pass`
/// walks the live rows. A kept row that holds a live page (one not on `pass`'s stack, `live`) waits for it:
/// the page is handed back for `pass` to walk, and the row goes once it has.
fn drop_kept_under(
    w: &Write,
    frame: &Frame,
    live: &HashSet<(Table, String)>,
    counts: &mut Counts,
    batch: i64,
    row_place: Option<&Doc>,
    origin: Option<&url::Url>,
) -> AppResult<Swept> {
    let Some(workspace) = workspace_of(frame) else { return Ok(Swept::Done) };
    let page_of = |kept: &Kept| -> AppResult<Option<Doc>> {
        Ok(held_page(w, kept, workspace)?.filter(|page| !live.contains(&(Table::Docs, id_of(page)))))
    };
    let top = Kept {
        rowid: 0,
        table: frame.table.name(),
        id: frame.id.clone(),
        file: None,
        page: None,
        edge: 0,
        after: i64::MIN,
    };
    let mut open: HashSet<(&str, String)> = HashSet::from([(top.table, top.id.clone())]);
    let mut stack = vec![top];
    while let Some(kept) = stack.last() {
        let Some(&(child, field)) = kept_under(kept.table).get(kept.edge) else {
            let kept = stack.pop().expect("a kept row");
            open.remove(&(kept.table, kept.id.clone()));
            // The row at the bottom is the live one, which `pass` removes.
            if !stack.is_empty() {
                if counts.room(batch) < kept.cost() {
                    return Ok(Swept::Full);
                }
                if let Some(page) = page_of(&kept)? {
                    return Ok(Swept::Page(page));
                }
                drop_kept_row(w, &kept, counts)?;
            }
            continue;
        };
        if counts.room(batch) < 1 {
            return Ok(Swept::Full);
        }
        let (parent, after, last) = (kept.id.clone(), kept.after, stack.len() - 1);
        // Leaves are taken a batch at a time; a row with kept rows of its own is walked before the next is read.
        let leaf = kept_under(child).is_empty();
        let take = if leaf { (counts.room(batch) / 2).clamp(1, READ_BATCH) } else { READ_BATCH };
        let rows = kept_rows(w, (child, field), workspace, &parent, after, take)?;
        if rows.is_empty() {
            stack[last].edge += 1;
            stack[last].after = i64::MIN;
            continue;
        }
        for row in rows {
            stack[last].after = row.rowid;
            if !row.of_its_table(w)? || open.contains(&(child, row.id.clone())) {
                continue;
            }
            if !leaf {
                open.insert((child, row.id.clone()));
                stack.push(row);
                break;
            }
            if counts.room(batch) < row.cost() {
                return Ok(Swept::Full);
            }
            if let Some(page) = page_of(&row)? {
                return Ok(Swept::Page(page));
            }
            if retain_kept_page_file(w, &row, workspace, live, row_place, origin)? {
                // Charge the traversal to this batch even though the claim survived.
                counts.kept_retained += 1;
            } else {
                drop_kept_row(w, &row, counts)?;
            }
        }
    }
    Ok(Swept::Done)
}

/// Sweep files recorded against the workspace. Move surviving claims' storage accounting out of the
/// workspace so the next batch advances past them. TS: lib/purge.ts:641 dropUnclaimedFiles
fn drop_unclaimed_files(w: &Write, workspace_id: &str, counts: &mut Counts, room: i64) -> AppResult<bool> {
    let files = storage::stored_files_in(w, workspace_id, room as f64)?;
    for file in &files {
        if let Some(claimed_in) = surviving_file_workspace(w, &file.id, workspace_id)? {
            storage::move_stored_file_workspace(w, &file.id, &claimed_in)?;
            continue;
        }
        storage::delete(w, &file.id)?;
        counts.files += 1;
        counts.bytes += file.size as f64;
    }
    Ok((files.len() as i64) < room)
}

/// What krnl-import kept aside for a workspace: rows of tables the core has no port of yet
/// (`importedRows`, a database's among them until databases:moveIn moves it) and the bytes of the files
/// they name (`importedFiles`). Today they would be rows and files of the workspace, and they go with it.
/// They are in none of the tables the walk goes through. True when there are none left.
fn drop_kept(w: &Write, workspace_id: &str, counts: &mut Counts, room: i64) -> AppResult<bool> {
    let files: Vec<(String, f64)> = {
        let mut stmt = w
            .conn()
            .prepare_cached("select id, size from importedFiles where workspaceId = ?1 limit ?2")
            .map_err(anyhow::Error::from)?;
        let found = stmt
            .query_map(params![workspace_id, room], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(anyhow::Error::from)?;
        found.collect::<Result<_, _>>().map_err(anyhow::Error::from)?
    };
    for (id, size) in &files {
        if let Some(claimed_in) = surviving_file_workspace(w, id, workspace_id)? {
            w.conn()
                .execute("update importedFiles set workspaceId = ?2 where id = ?1", params![id, claimed_in])
                .map_err(anyhow::Error::from)?;
            w.conn().execute(
                "update importedRows set workspaceId = ?2,
                 doc = case when json_valid(doc) then json_set(json_remove(doc, '$.owner', '$.grant'), '$.workspaceId', ?2) else doc end
                 where id = ?1 and tbl = '_storage' and workspaceId = ?3",
                params![id, claimed_in, workspace_id],
            ).map_err(anyhow::Error::from)?;
            continue;
        }
        w.conn().execute("delete from importedFiles where id = ?1", [id]).map_err(anyhow::Error::from)?;
        counts.files += 1;
        counts.bytes += size;
    }
    let left = room - files.len() as i64;
    if left <= 0 {
        return Ok(false);
    }
    let rows = w
        .conn()
        .execute(
            "delete from importedRows where rowid in (select rowid from importedRows where workspaceId = ?1 limit ?2)",
            params![workspace_id, left],
        )
        .map_err(anyhow::Error::from)? as i64;
    counts.rows += rows;
    Ok(rows < left)
}

/// One pass over everything beneath the root: depth first, children before parents, stopping when the
/// call's room is used up. Nothing is remembered between passes. The data is the cursor: what has gone
/// is gone, and the next pass walks the same links and finds what is left. So the root is only removed
/// by a pass that found every link beneath it empty, and a row written under it meanwhile is caught by
/// the pass that comes after. True when the root has been removed. TS: lib/purge.ts:664 pass
fn pass(
    w: &Write,
    root: &Root,
    counts: &mut Counts,
    batch: i64,
    row_place: Option<&Doc>,
    origin: Option<&url::Url>,
) -> AppResult<bool> {
    let mut batch = batch;
    let root_table = root.kind.table();
    let mut stack = vec![Frame { table: root_table, id: root.id.clone(), row: w.get(root_table, &root.id)?, edge: 0 }];
    // The rows on the stack, so a row that is its own ancestor is walked once rather than for ever.
    let mut open: HashSet<(Table, String)> = HashSet::from([(root_table, root.id.clone())]);
    let push = |stack: &mut Vec<Frame>, open: &mut HashSet<(Table, String)>, table: Table, row: Doc| {
        open.insert((table, id_of(&row)));
        stack.push(Frame { table, id: id_of(&row), row: Some(row), edge: 0 });
    };

    while let Some(frame) = stack.last() {
        let below = edges_of(frame.table);
        if frame.edge >= below.len() {
            // Everything beneath is gone: what was kept aside under the row goes, and then the row.
            match drop_kept_under(w, frame, &open, counts, batch, row_place, origin)? {
                Swept::Done => {}
                Swept::Full => return Ok(false),
                Swept::Page(page) => {
                    push(&mut stack, &mut open, Table::Docs, page);
                    continue;
                }
            }
            if counts.room(batch) < cost(frame.table) {
                return Ok(false);
            }
            if frame.table == Table::Projects {
                if let Some(project) = &frame.row {
                    let range = Index::get(Table::DocMedia, "by_retained_project")?
                        .eq("workspaceId", str_of(project, "workspaceId"))
                        .eq("retainedPlace.projectId", frame.id.as_str());
                    for claim in take_rows(
                        w.walk(&range, Order::Asc, None)?,
                        (counts.room(batch) / cost(Table::DocMedia) + 1) as usize,
                    ) {
                        if counts.room(batch) < cost(Table::DocMedia) {
                            return Ok(false);
                        }
                        remove_row(w, Table::DocMedia, &claim, counts)?;
                    }
                }
            }
            if counts.room(batch) < cost(frame.table) {
                return Ok(false);
            }
            // Kept rows go even once the workspace's row has (a purge that starts again after it went).
            if frame.table == Table::Workspaces && !drop_kept(w, &frame.id, counts, counts.room(batch) - 1)? {
                return Ok(false);
            }
            if frame.table == Table::Workspaces
                && frame.row.is_some()
                && !drop_unclaimed_files(w, &frame.id, counts, counts.room(batch) - 1)?
            {
                return Ok(false);
            }
            if let Some(row) = &frame.row {
                remove_row(w, frame.table, row, counts)?;
            }
            open.remove(&(frame.table, frame.id.clone()));
            stack.pop();
            continue;
        }
        if counts.room(batch) < 1 {
            return Ok(false);
        }
        let (child, link) = below[frame.edge];
        let last = stack.len() - 1;

        match link {
            Link::Held { held, .. } => {
                let found = match frame.row.as_ref().and_then(|row| row.get(*held)).and_then(Value::as_str) {
                    Some(id) => w.get(child, id)?,
                    None => None,
                };
                match found {
                    Some(row) if !open.contains(&(child, id_of(&row))) => push(&mut stack, &mut open, child, row),
                    _ => stack[last].edge += 1,
                }
            }
            Link::Under { index, eq, .. } if is_leaf(child) => {
                // Nothing hangs off these rows: take a batch and remove it.
                let take = (counts.room(batch) / cost(child)).clamp(1, READ_BATCH);
                let rows = children(w, child, index, eq, frame, take)?;
                if rows.is_empty() {
                    stack[last].edge += 1;
                    continue;
                }
                for row in &rows {
                    if counts.room(batch) < cost(child) {
                        return Ok(false);
                    }
                    let scope = row_place.filter(|place| {
                        stack.get(1).is_some_and(|page| {
                            page.table == Table::Docs
                                && page.id == str_of(place, "docId")
                                && page.row.as_ref().and_then(|doc| doc.get("workspaceId")) == row.get("workspaceId")
                        })
                    });
                    if child == Table::DocMedia
                        && retain_page_file(
                            w,
                            row,
                            |table, id| stack.iter().any(|f| f.table == table && f.id == id),
                            scope,
                            origin,
                        )?
                    {
                        batch -= 1;
                        continue;
                    }
                    remove_row(w, child, row, counts)?;
                }
            }
            Link::Under { index, eq, .. } => {
                // Rows with children of their own are walked one at a time. Enough are read that one is not on the stack.
                let rows = children(w, child, index, eq, frame, stack.len() as i64 + 1)?;
                match rows.into_iter().find(|row| !open.contains(&(child, id_of(row)))) {
                    Some(next) => push(&mut stack, &mut open, child, next),
                    None => stack[last].edge += 1,
                }
            }
        }
    }
    Ok(true)
}

/* ------------------------------------------------------------------ what a purge would take */

/// The most rows a census reads before it answers "at least". TS: lib/purge.ts:728
pub(crate) const CENSUS_ROWS: i64 = 2000;
/// The page titles a census keeps, for the confirm dialog to name.
const CENSUS_PAGES: usize = 10;

/// TS: lib/purge.ts:732 Census
#[derive(Debug, Default)]
pub(crate) struct Census {
    /// Rows beneath the root, the root itself left out, by table name, in the order each table was first met.
    /// What krnl-import kept aside is counted under its table's name, as today's backend counts the live row.
    pub rows: Vec<(&'static str, i64)>,
    /// Stored files those rows hold. One another row still claims stays, so this is the most that goes.
    pub files: i64,
    /// The census stopped at CENSUS_ROWS, so there is at least this much.
    pub more: bool,
    /// The titles of the first pages beneath the root.
    pub pages: Vec<String>,
}

impl Census {
    /// `rows[table] = (rows[table] ?? 0) + n`: a table met again keeps its place.
    pub(crate) fn add(&mut self, table: &'static str, n: i64) {
        match self.rows.iter_mut().find(|(t, _)| *t == table) {
            Some((_, count)) => *count += n,
            None => self.rows.push((table, n)),
        }
    }
}

/// What a purge from `root` would remove, found through the links the walk takes, with nothing
/// removed. The confirm dialog reads it, so it stops after `limit` rows (CENSUS_ROWS) and says so.
/// TS: lib/purge.ts:747 census
pub(crate) fn census(r: &Read, root: &Root, limit: i64) -> AppResult<Census> {
    let root_table = root.kind.table();
    let mut tally = Tally::new(limit, (root_table.name(), root.id.clone()));
    let Some(top) = r.get(root_table, &root.id)? else { return Ok(tally.done()) };
    let mut stack = vec![Node::Live(Frame { table: root_table, id: root.id.clone(), row: Some(top), edge: 0 })];
    while let Some(node) = stack.pop() {
        match node {
            Node::Live(frame) => {
                let workspace = workspace_of(&frame).map(str::to_owned);
                for below in below(frame.table) {
                    match below {
                        Below::Live(child, link) => {
                            let found = match link {
                                Link::Held { held, .. } => {
                                    match frame.row.as_ref().and_then(|row| row.get(*held)).and_then(Value::as_str) {
                                        Some(id) => r.get(child, id)?.into_iter().collect(),
                                        None => Vec::new(),
                                    }
                                }
                                Link::Under { index, eq, .. } => {
                                    children(r, child, index, eq, &frame, tally.left() + 1)?
                                }
                            };
                            for row in found {
                                if !tally.live(child, row, &mut stack) {
                                    return Ok(tally.done());
                                }
                            }
                        }
                        Below::Kept(child, field) => {
                            let Some(workspace) = &workspace else { continue };
                            if !count_kept(r, (child, field), workspace, &frame.id, &mut tally, &mut stack)? {
                                return Ok(tally.done());
                            }
                        }
                    }
                }
            }
            Node::Kept { table, id, workspace } => {
                for link in kept_under(table) {
                    if !count_kept(r, link, &workspace, &id, &mut tally, &mut stack)? {
                        return Ok(tally.done());
                    }
                }
            }
        }
    }
    Ok(tally.done())
}

/// What a census walks beneath: a live row, or a row krnl-import kept aside, with the workspace it was kept in.
enum Node {
    Live(Frame),
    Kept { table: &'static str, id: String, workspace: String },
}

/// What hangs under a live row: one of the map's links, or a kept table and the field that names the row.
enum Below {
    Live(Table, &'static Link),
    Kept(&'static str, &'static str),
}

/// What hangs under a live row of `table`, in today's order (ORDER), so a census meets the tables as today's does
/// and its limit cuts in the same place. A table's live rows come before its kept ones.
fn below(table: Table) -> Vec<Below> {
    let mut out: Vec<Below> = edges_of(table).into_iter().map(|(child, link)| Below::Live(child, link)).collect();
    out.extend(kept_under(table.name()).into_iter().map(|(child, field)| Below::Kept(child, field)));
    out.sort_by_key(|b| {
        position(match b {
            Below::Live(child, _) => child.name(),
            Below::Kept(child, _) => child,
        })
    });
    out
}

/// What a census has met so far.
struct Tally {
    out: Census,
    seen: HashSet<(&'static str, String)>,
    files: HashSet<String>,
    read: i64,
    limit: i64,
}

/// What became of a row a census met.
enum Met {
    Seen,
    New,
    Full,
}

impl Tally {
    fn new(limit: i64, root: (&'static str, String)) -> Tally {
        Tally { out: Census::default(), seen: HashSet::from([root]), files: HashSet::new(), read: 0, limit }
    }

    fn left(&self) -> i64 {
        self.limit - self.read
    }

    /// A row of `table` met beneath the root: counted once, unless the census has reached its limit.
    fn meet(&mut self, table: &'static str, id: &str) -> Met {
        if self.seen.contains(&(table, id.to_owned())) {
            return Met::Seen;
        }
        if self.read >= self.limit {
            self.out.more = true;
            return Met::Full;
        }
        self.read += 1;
        self.seen.insert((table, id.to_owned()));
        self.out.add(table, 1);
        Met::New
    }

    /// A live row met: counted with its files and, for a page, its title, and walked beneath unless nothing
    /// hangs off it. False when the census has reached its limit.
    fn live(&mut self, table: Table, row: Doc, stack: &mut Vec<Node>) -> bool {
        match self.meet(table.name(), str_of(&row, "_id")) {
            Met::Seen => return true,
            Met::Full => return false,
            Met::New => {}
        }
        for field in entry(table).map_or(&[][..], |e| e.files) {
            if let Some(id) = row.get(*field).and_then(Value::as_str).filter(|id| !id.is_empty()) {
                self.files.insert(id.to_owned());
            }
        }
        if table == Table::Docs && self.out.pages.len() < CENSUS_PAGES {
            self.out.pages.push(row.get("title").and_then(Value::as_str).unwrap_or_default().to_owned());
        }
        if !is_leaf(table) {
            stack.push(Node::Live(Frame { table, id: id_of(&row), row: Some(row), edge: 0 }));
        }
        true
    }

    fn done(mut self) -> Census {
        self.out.files = self.files.len() as i64;
        self.out
    }
}

/// Counts the kept rows of one kept table under a row, the files they claim and the live pages they hold, as
/// `drop_kept_under` would take them; a held page is walked beneath as a live row is, and a kept row with kept
/// rows of its own is walked later. Rows already met (a kept copy of a live row) are passed over before the
/// limit counts them, a page at a time. False when the census reached its limit first.
fn count_kept(
    r: &Read,
    (child, field): (&'static str, &'static str),
    workspace: &str,
    parent: &str,
    tally: &mut Tally,
    stack: &mut Vec<Node>,
) -> AppResult<bool> {
    let mut after = i64::MIN;
    loop {
        let rows = kept_rows(r, (child, field), workspace, parent, after, tally.left() + 1)?;
        let Some(last) = rows.last() else { return Ok(true) };
        after = last.rowid;
        for kept in rows {
            if !kept.of_its_table(r)? {
                continue;
            }
            match tally.meet(child, &kept.id) {
                Met::Seen => continue,
                Met::Full => return Ok(false),
                Met::New => {}
            }
            if let Some(file) = &kept.file {
                tally.files.insert(file.clone());
            }
            if let Some(page) = held_page(r, &kept, workspace)? {
                if !tally.live(Table::Docs, page, stack) {
                    return Ok(false);
                }
            }
            if !kept_under(child).is_empty() {
                stack.push(Node::Kept { table: child, id: kept.id, workspace: workspace.to_owned() });
            }
        }
    }
}

/* ------------------------------------------------------------------ what a purge refuses */

/// The states in which a run is still wanted by a device's runner.
const LIVE_RUNS: [&str; 2] = ["queued", "running"];
/// How many live runs are counted before the answer is "that many or more".
pub(crate) const LIVE_RUNS_SHOWN: usize = 100;

/// Whether a row hangs beneath the root. It follows the row's own links upward, through the same map
/// the walk goes down: a link where the row holds its parent's id in a field. Links that point down
/// from a parent (held) are not followed. The workspace link is skipped unless the root is a workspace,
/// since every row is in one. TS: lib/purge.ts:793 isBeneath
fn is_beneath(r: &Read, table: Table, row: &Doc, root: &Root, seen: &mut HashSet<(Table, String)>) -> AppResult<bool> {
    if !seen.insert((table, id_of(row))) {
        return Ok(false);
    }
    for link in entry(table).map_or(&[][..], |e| e.parents) {
        let Link::Under { parent, eq, keep: None, .. } = link else { continue };
        let Some((field, _)) = eq.iter().find(|(_, from)| *from == "_id") else { continue };
        let Some(id) = row.get(*field).and_then(Value::as_str) else { continue };
        if *parent == root.kind.table() && id == root.id {
            return Ok(true);
        }
        if *parent == Table::Workspaces {
            continue;
        }
        if let Some(above) = r.get(*parent, id)? {
            if is_beneath(r, *parent, &above, root, seen)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// The queued and running runs beneath the root, and whether there are more than were counted. Purge
/// deletes runs with everything else, and a run that a device is working on would vanish under its
/// runner. Reading every run of the workspace in those two states is bounded by what can be live at
/// once; each is then placed under the root or not. TS: lib/purge.ts:814 liveRunsUnder
///
/// Decided: a run krnl-import kept aside because it had not ended does not refuse the purge as a live one
/// does. It came in inert, nothing on this device runs or can stop it, so it goes with its issue or project.
fn live_runs_under(r: &Read, root: &Root) -> AppResult<(usize, bool)> {
    let table = root.kind.table();
    // An account, a doc and a database have no run beneath them.
    if !reachable_from(table).contains(&Table::Runs) {
        return Ok((0, false));
    }
    let workspace_id = match root.kind {
        RootKind::Workspace => Some(root.id.clone()),
        _ => r.get(table, &root.id)?.and_then(|row| row.get("workspaceId").and_then(Value::as_str).map(str::to_owned)),
    };
    // The root is already gone: this purge was started before and checked then.
    let Some(workspace_id) = workspace_id else { return Ok((0, false)) };
    let (mut count, mut more) = (0, false);
    for status in LIVE_RUNS {
        let limit = LIVE_RUNS_SHOWN - count;
        let range = Index::get(Table::Runs, "by_workspaceId_and_status")?
            .eq("workspaceId", workspace_id.as_str())
            .eq("status", status);
        let mut found = 0;
        for run in take_rows(r.walk(&range, Order::Asc, None)?, usize::MAX) {
            if !is_beneath(r, Table::Runs, &run, root, &mut HashSet::new())? {
                continue;
            }
            if found == limit {
                more = true;
                break;
            }
            found += 1;
        }
        count += found;
    }
    Ok((count, more))
}

/// Why this root cannot be purged now, or None. Checked when a purge starts, before anything is
/// written, so a refusal changes nothing. TS: lib/purge.ts:846 refusalFor
/// - A message with replies: its replies are other people's, and are not taken with it. Step 2 leaves
///   an empty "deleted" line there instead. Once the last reply is gone, the message can be purged.
/// - A live run beneath the root: stop it first.
pub(crate) fn refusal_for(r: &Read, root: &Root) -> AppResult<Option<String>> {
    if root.kind == RootKind::Message && !replies_to(r, &root.id)?.is_empty() {
        return Ok(Some("This message has replies; step 2 replaces it with a deleted line instead".into()));
    }
    let (count, more) = live_runs_under(r, root)?;
    if count > 0 {
        let more = if more { "+" } else { "" };
        return Ok(Some(format!("Stop the runs on this first ({count}{more} running or queued)")));
    }
    Ok(None)
}

/// The first reply to a message, if it has one.
fn replies_to(r: &Read, id: &str) -> AppResult<Vec<Doc>> {
    Ok(take_rows(r.scan(Table::Messages, &[("parentId", json!(id))], Order::Asc, None)?, 1))
}

/* ------------------------------------------------------------------ calls */

/// How far a purge got. TS: lib/purge.ts:861 PurgeProgress
#[derive(Debug)]
pub(crate) struct Progress {
    pub deletion_id: String,
    /// The root and everything beneath it is gone.
    pub done: bool,
    /// What this call removed.
    pub removed: Counts,
}

impl Progress {
    pub(crate) fn to_json(&self) -> Value {
        json!({ "deletionId": self.deletion_id, "done": self.done, "removed": self.removed.to_json() })
    }
}

/// Who asked for a purge, and the log of one already under way.
#[derive(Default)]
pub(crate) struct Options {
    /// The member or person who asked: absent when the service started it.
    pub by: Option<String>,
    pub deletion_id: Option<String>,
}

fn number(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or(0.0)
}

const PURGE_RETRY_MS: f64 = 5.0 * 60_000.0;
const MERGE_LOGS: usize = 32;

// TS: hub/convex/lib/purge.ts:863 queuePurgeStep
fn queue_purge_step(w: &Write, deletion_id: &str) -> AppResult<Doc> {
    let next = scheduler::run_after(w, 0.0, "deletions:step", json!({"deletionId":deletion_id}))?;
    Ok(fields(json!({"next":next, "retryAt":js_number(now_ms() + PURGE_RETRY_MS)})))
}

// TS: hub/convex/lib/purge.ts:868 recoverPurges
pub(super) fn recover_purges(w: &Write) -> AppResult<()> {
    let now = now_ms();
    let range = Index::get(Table::Deletions, "by_finishedAt_and_retryAt")?
        .eq("finishedAt", Value::Null)
        .lte("retryAt", js_number(now));
    for log in take_rows(w.walk(&range, Order::Asc, None)?, 16) {
        let deletion_id = id_of(&log);
        let current = active_deletion(w, str_of(&log, "rootId"))?;
        let retry =
            current.as_ref().is_some_and(|current| id_of(current) == deletion_id) && stalled(w, log.get("next"))?;
        let patch = if retry {
            queue_purge_step(w, &deletion_id)?
        } else {
            fields(json!({"retryAt":js_number(now + PURGE_RETRY_MS)}))
        };
        w.patch(Table::Deletions, &deletion_id, patch)?;
    }
    Ok(())
}

/// Remove a root and everything beneath it, up to PURGE_BATCH rows and files in this call. When more is
/// left the call schedules the next (`deletions:step`), which carries on until nothing is. The first
/// call writes the `deletions` log row; later ones add to it. Nothing about the thing is logged but its
/// kind and id, who asked, and how much went. TS: lib/purge.ts:894 purge
pub(crate) fn purge(w: &Write, root: &Root, options: Options) -> AppResult<Progress> {
    purge_within(w, root, options, None)
}

/// `purge` with what is left of PURGE_BATCH when one call deletes several things (KOB-146,
/// `options.budget`): they share it, and what does not fit carries on in the background as a big one does.
pub(crate) fn purge_within(w: &Write, root: &Root, options: Options, budget: Option<&mut i64>) -> AppResult<Progress> {
    purge_from(w, root, options, budget, None, None)
}

pub(crate) fn purge_from(
    w: &Write,
    root: &Root,
    options: Options,
    budget: Option<&mut i64>,
    row_place: Option<Doc>,
    origin: Option<&url::Url>,
) -> AppResult<Progress> {
    let found = active_deletion(w, &root.id)?;
    // A superseded step or a log that went with its workspace has no work left.
    if let Some(id) = &options.deletion_id {
        if found.as_ref().is_none_or(|log| id_of(log) != *id) {
            return Ok(Progress { deletion_id: id.clone(), done: true, removed: Counts::default() });
        }
    }
    if let (None, Some(log)) = (&options.deletion_id, &found) {
        if !stalled(w, log.get("next"))? {
            return Ok(Progress { deletion_id: id_of(log), done: false, removed: Counts::default() });
        }
    }
    let log = match found {
        Some(log) => log,
        None => {
            if let Some(why) = refusal_for(w, root)? {
                return Err(AppError::app("conflict", why));
            }
            let table = root.kind.table();
            // A workspace or an account is logged apart from any workspace, so its row outlasts it.
            let workspace_id = match root.kind {
                RootKind::Workspace | RootKind::User => None,
                _ => w.get(table, &root.id)?.and_then(|row| row.get("workspaceId").cloned()),
            };
            let mut row = json!({
                "kind": root.kind, "rootId": root.id, "startedAt": js_number(now_ms()),
                "rows": 0, "files": 0, "bytes": 0,
            });
            if let Some(ws) = workspace_id {
                row["workspaceId"] = ws;
            }
            if let Some(by) = &options.by {
                row["by"] = json!(by);
            }
            if let Some(place) = row_place {
                row["rowPlace"] = Value::Object(place);
            }
            let id = w.insert(Table::Deletions, fields(row))?;
            w.get(Table::Deletions, &id)?
                .ok_or_else(|| AppError::Internal(anyhow::anyhow!("the deletion log is gone")))?
        }
    };
    let log_id = id_of(&log);
    // Old writers could leave multiple logs. Roll their committed counts into the current one, in batches.
    let range = Index::get(Table::Deletions, "by_rootId_and_finishedAt")?
        .eq("rootId", root.id.as_str())
        .eq("finishedAt", Value::Null);
    let logs = take_rows(w.walk(&range, Order::Desc, None)?, MERGE_LOGS + 1);
    let (mut rows, mut files, mut bytes) = (number(&log, "rows"), number(&log, "files"), number(&log, "bytes"));
    for duplicate in logs.iter().skip(1) {
        rows += number(duplicate, "rows");
        files += number(duplicate, "files");
        bytes += number(duplicate, "bytes");
        w.patch(
            Table::Deletions,
            &id_of(duplicate),
            fields(json!({
                "rows":0, "files":0, "bytes":0, "finishedAt":js_number(now_ms()), "next":null, "retryAt":null,
                "supersededBy":log_id,
            })),
        )?;
    }
    // A reply's row goes last, in whichever call finishes it; its thread is seen to then (`reply_gone`).
    let parent_id = match root.kind {
        RootKind::Message => w
            .get(Table::Messages, &root.id)?
            .and_then(|m| m.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()).map(str::to_owned)),
        _ => None,
    };
    let mut removed = Counts::default();
    let done = logs.len() <= MERGE_LOGS
        && pass(
            w,
            root,
            &mut removed,
            budget.as_deref().copied().unwrap_or(PURGE_BATCH),
            log.get("rowPlace").and_then(Value::as_object),
            origin,
        )?;
    if let Some(left) = budget {
        *left -= removed.rows + removed.files + removed.kept_retained;
    }
    // The next batch's job is kept, so asking again can tell a deletion that stopped from one still going.
    let mut patch = if done {
        fields(json!({"next":null, "retryAt":null, "finishedAt":js_number(now_ms())}))
    } else {
        queue_purge_step(w, &log_id)?
    };
    patch.extend(fields(json!({
        "rows": js_number(rows + removed.rows as f64),
        "files": js_number(files + removed.files as f64),
        "bytes": js_number(bytes + removed.bytes),
    })));
    if done {
        patch.insert("rowPlace".into(), Value::Null);
    }
    w.patch(Table::Deletions, &log_id, patch)?;
    if let (true, Some(parent)) = (done, parent_id) {
        let by = options.by.or_else(|| log.get("by").and_then(Value::as_str).map(str::to_owned));
        reply_gone(w, &parent, by)?;
    }
    Ok(Progress { deletion_id: log_id, done, removed })
}

/// A reply has gone for good: its thread counts one fewer, and a deleted root left with no replies goes
/// too (KOB-35). TS: lib/purge.ts:930 replyGone
fn reply_gone(w: &Write, root_id: &str, by: Option<String>) -> AppResult<()> {
    let Some(root) = w.get(Table::Messages, root_id)? else { return Ok(()) };
    let empty = is_deleted(&root) && replies_to(w, root_id)?.is_empty();
    let message = Root { kind: RootKind::Message, id: root_id.to_owned() };
    if empty && refusal_for(w, &message)?.is_none() {
        purge(w, &message, Options { by, deletion_id: None })?;
        return Ok(());
    }
    let count = root.get("replyCount").and_then(Value::as_f64).unwrap_or(1.0);
    w.patch(Table::Messages, root_id, fields(json!({ "replyCount": js_number((count - 1.0).max(0.0)) })))?;
    Ok(())
}

/// The root a log row started from. TS: lib/purge.ts:944 rootOf
pub(crate) fn root_of(log: &Doc) -> Option<Root> {
    let kind: RootKind = serde_json::from_value(log.get("kind")?.clone()).ok()?;
    let id = log.get("rootId").and_then(Value::as_str)?;
    is_id_of(id, kind.table()).then(|| Root { kind, id: id.to_owned() })
}

#[cfg(test)]
mod tests;
