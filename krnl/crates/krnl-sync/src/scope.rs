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
}

impl Scope {
    pub const ALL: [Scope; 4] = [Scope::Workspace, Scope::Chat, Scope::Issues, Scope::Docs];

    /// The scope a table's rows sync in, or None for a table sync never sends: a device's own
    /// records (its API keys, errors, live sessions, scheduled work, agent status). A new table
    /// fails to build here until someone decides which it is.
    pub fn of(table: Table) -> Option<Scope> {
        match table {
            Table::Issues | Table::IssueActivity | Table::IssueDescriptions | Table::IssueViews => Some(Scope::Issues),
            Table::Channels | Table::Messages => Some(Scope::Chat),
            Table::Docs => Some(Scope::Docs),
            Table::Grants
            | Table::Members
            | Table::Notifications
            | Table::Projects
            | Table::Runs
            | Table::Users
            | Table::Workspaces
            | Table::Folders => Some(Scope::Workspace),
            Table::ApiKeys
            | Table::AgentStatus
            | Table::ClientErrors
            | Table::ErrorDigests
            | Table::LiveSessions
            | Table::ScheduledFunctions => None,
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
