//! Which key a row's changes are sealed under. KOB-18 keys a scope by where (the workspace, a
//! project, a restricted folder) and by kind (chat, issues, docs, boards), because grants are per
//! kind and per place. The prototype has one place, the workspace, and the kinds its tables need.

use krnl_core::Table;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub enum Scope {
    /// The workspace's structure: projects, folders, views.
    Workspace,
    Chat,
    Issues,
    Docs,
}

impl Scope {
    pub const ALL: [Scope; 4] = [Scope::Workspace, Scope::Chat, Scope::Issues, Scope::Docs];

    pub fn of(table: Table) -> Scope {
        match table {
            Table::Issues | Table::IssueActivity | Table::IssueDescriptions | Table::IssueViews => Scope::Issues,
            Table::Channels | Table::Messages => Scope::Chat,
            Table::Docs => Scope::Docs,
            Table::Grants
            | Table::Members
            | Table::Notifications
            | Table::Projects
            | Table::Runs
            | Table::Users
            | Table::Workspaces
            | Table::Folders => Scope::Workspace,
        }
    }
}
