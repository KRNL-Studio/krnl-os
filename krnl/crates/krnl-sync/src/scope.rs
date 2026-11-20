//! Which key a row's changes are sealed under. KOB-18 keys a scope by where (the workspace, a
//! project, a restricted folder) and by kind (chat, issues, docs, boards), because grants are per
//! kind and per place. The draft has one place, the workspace, and the kinds its tables need.

use krnl_core::Table;
use krnl_identity::Role;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub enum Scope {
    /// The workspace's structure: projects, folders, views, members.
    Workspace,
    Chat,
    Issues,
    Docs,
    Boards,
}

impl Scope {
    pub const ALL: [Scope; 5] = [Scope::Workspace, Scope::Chat, Scope::Issues, Scope::Docs, Scope::Boards];

    /// The scope a table's rows sync in, or None for a table sync never sends: a device's own
    /// records (its API keys, errors, live sessions, scheduled work, agent status). A new table
    /// fails to build here until someone decides which it is.
    pub fn of(table: Table) -> Option<Scope> {
        match table {
            Table::Boards | Table::BoardOps | Table::BoardMedia | Table::BoardComments => Some(Scope::Boards),
            Table::Sites
            | Table::Pins
            | Table::IssueMedia
            | Table::Issues
            | Table::Reviews
            | Table::IssueActivity
            | Table::IssueDescriptions
            | Table::IssueMoves
            | Table::IssueViews
            | Table::RunIssues => Some(Scope::Issues),
            Table::Channels | Table::Messages => Some(Scope::Chat),
            // Pages, their history and content, and databases, which live in pages.
            Table::DatabaseChanges
            | Table::DatabaseComments
            | Table::DatabaseConfirmations
            | Table::DatabaseForms
            | Table::DatabaseRelationEdges
            | Table::DatabaseRows
            | Table::DatabaseTemplates
            | Table::DatabaseViews
            | Table::Databases
            | Table::DocEdits
            | Table::DocLinks
            | Table::DocMedia
            | Table::DocRevisions
            | Table::DocUpdates
            | Table::Docs => Some(Scope::Docs),
            // A project's what's true? link travels with the project (D9).
            Table::WhatsTrueLinks => Some(Scope::Workspace),
            // The events what's true? sent stay on the device that took them (D9); the issues they
            // opened and moved travel as changes of their own.
            Table::WhatsTrueEvents => None,
            // A stored file's row. Its bytes (`fileChunks`) do not travel yet: KOB-349.
            Table::Storage => Some(Scope::Workspace),
            Table::AgentSessions
            | Table::Grants
            | Table::Members
            | Table::Projects
            | Table::RoomCodes
            | Table::RunRefusals
            | Table::Runs
            | Table::Users
            | Table::WorkingRules
            | Table::Workspaces
            | Table::Folders => Some(Scope::Workspace),
            // A device's own records and keys: its API keys and the codes that make them, OAuth
            // connections to this device, errors, live sessions, scheduled work, agent status, and
            // who it signs in as (KOB-299).
            Table::ApiKeys
            | Table::AgentStatus
            | Table::ClientErrors
            | Table::DeviceSignIns
            | Table::ErrorDigests
            | Table::LiveSessions
            | Table::McpClients
            | Table::McpCodes
            | Table::McpGrants
            | Table::McpTokens
            // Each is for one person, and every member's device opens the workspace's scopes
            // (review-309). A person hears on their own devices once places are scopes: KOB-445.
            | Table::Notifications
            | Table::Pairings
            | Table::RetiredKeys
            | Table::SiteConnections
            | Table::ScheduledFunctions => None,
            // A person's own transcripts, private to the `userId` each row names. Every member's
            // device opens the workspace's scopes, so these stay on the device until a scope of
            // one person's own exists.
            Table::HistoryItems | Table::HistoryMessages | Table::HistoryNodes | Table::HistorySessions => None,
            // Import jobs and the rows uploaded for them stay on the device that runs them
            // (Table::is_local). The rows an import adds travel as changes of their own.
            Table::DatabaseImportChunks | Table::DatabaseImports => None,
            // The days this device's stale-issue digest ran, and how far it got (D9). The items it
            // sends are notifications, which stay on the device too.
            Table::StaleDigests => None,
            // The log of what this device deleted for good, and the job carrying each deletion on. The
            // rows a deletion removes travel as deletes of their own; whether the log travels too waits
            // for sync to decide who may delete what on another device (KOB-183).
            Table::Deletions => None,
            // Like deletion jobs, these carry local scheduled work; their issue changes travel.
            // TS: hub/convex/issueBulk.ts:234-255
            Table::IssueBulkJobs | Table::IssueBulkPieces => None,
            // GitHub and releases (D9). What an export carries syncs with the workspace's structure or with its
            // issues, as the reads that show it are gated. A pull request no connected repository sent and what
            // connecting one found are shown to the project's members, who may be on other devices, so they go
            // with the project and with the issue each proposal names.
            Table::GithubInstallations => Some(Scope::Workspace),
            Table::GithubRepos => Some(Scope::Workspace),
            Table::ReleaseFeeds => Some(Scope::Workspace),
            Table::GithubStrays => Some(Scope::Workspace),
            Table::GithubLinks => Some(Scope::Issues),
            Table::ChangelogEntries => Some(Scope::Issues),
            Table::GithubProposals => Some(Scope::Issues),
            // Webhook deliveries already handled, and the changes on their way to what changed?, stay with the
            // device that handled the delivery and sends them. Each try's record goes with the workspace, so a
            // project is not deleted for good on another device while a try may still reach what changed?.
            Table::GithubDeliveries => None,
            Table::ReleaseFeedQueue => None,
            Table::ReleaseSends => Some(Scope::Workspace),
        }
    }

    /// The name of this scope's stream of a device's batches, as the membership log's removal cuts
    /// name it.
    pub fn stream(self) -> Vec<u8> {
        postcard::to_stdvec(&self).expect("serialises")
    }

    /// Whether someone with `role` may write in this scope. Until places and grants are scopes
    /// (build item 5), a guest writes nowhere: nothing yet says where they may.
    pub fn may_write(self, role: Role) -> bool {
        !matches!(role, Role::Guest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dev_mode_content_follows_issues_and_connections_stay_off_sync() {
        for table in [Table::Sites, Table::Pins, Table::IssueMedia] {
            assert_eq!(Scope::of(table), Some(Scope::Issues));
        }
        assert_eq!(Scope::of(Table::SiteConnections), None);
    }

    #[test]
    fn tries_on_their_way_to_what_changed_go_with_the_workspace_and_the_changes_stay() {
        assert_eq!(Scope::of(Table::ReleaseSends), Some(Scope::Workspace));
        assert_eq!(Scope::of(Table::ReleaseFeeds), Some(Scope::Workspace));
        assert_eq!(Scope::of(Table::ReleaseFeedQueue), None);
        assert_eq!(Scope::of(Table::GithubDeliveries), None);
    }

    /// A table whose rows stay on their device (krnl-store never logs their changes) is in no scope,
    /// so sync never seals or takes one: who a device signs in as, and what it has scheduled.
    #[test]
    fn a_table_that_stays_on_its_device_is_in_no_scope() {
        for table in Table::ALL.into_iter().filter(|t| t.is_local()) {
            assert_eq!(Scope::of(table), None, "{}", table.name());
        }
        assert_eq!(Scope::of(Table::DeviceSignIns), None);
    }
    #[test]
    fn boards_changes_comments_and_media_share_the_board_scope() {
        for table in [Table::Boards, Table::BoardOps, Table::BoardMedia, Table::BoardComments] {
            assert_eq!(Scope::of(table), Some(Scope::Boards));
        }
        assert!(Scope::ALL.contains(&Scope::Boards));
        // New scopes append to the wire enum, so existing streams keep their numbers.
        assert_eq!(Scope::Docs.stream(), vec![3]);
        assert_eq!(Scope::Boards.stream(), vec![4]);
    }
}
