//! Which key a row's changes are sealed under. KOB-18 keys a scope by where (the workspace, a
//! project, a restricted folder) and by kind (chat, issues, docs, boards), because grants are per
//! kind and per place. The draft has one place, the workspace, and the kinds its tables need.

use std::collections::BTreeMap;

use anyhow::{Context, Result};
use krnl_core::sync_types::{Change, Feature, Field, Operation, Place, Scope as V2Scope};
use krnl_core::Table;
use krnl_identity::log::replay_at;
use krnl_identity::{
    Control, ControlFeature, ControlPlace, CutStream, DeviceId, Entry, Hash32, PolicyAddress, Role, Signer, State,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
            Table::Channels | Table::Messages | Table::MessageMedia => Some(Scope::Chat),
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
            | Table::Docs
            // Knowledge App Pages and their widgets live beside the databases they draw.
            | Table::UiPages
            | Table::UiWidgets => Some(Scope::Docs),
            // A project's what's true? link travels with the project (D9).
            Table::WhatsTrueLinks => Some(Scope::Workspace),
            // The events what's true? sent stay on the device that took them (D9); the issues they
            // opened and moved travel as changes of their own.
            Table::SupportAccess | Table::WhatsTrueEvents => None,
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
            | Table::WorkspaceAppearance
            | Table::WorkingRules
            | Table::Workspaces
            | Table::Folders => Some(Scope::Workspace),
            // A device's own records and keys: its API keys and the codes that make them, OAuth
            // connections to this device, errors, live sessions, scheduled work, agent status, and
            // who it signs in as (KOB-299).
            Table::ApiKeys
            | Table::AgentStatus
            | Table::AppearancePreferences
            | Table::SavedThemes
            | Table::ThemePictures
            | Table::WorkspaceThemes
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
            | Table::Handoffs
            // A person's About me page belongs to their account on this core. A workspace it is shared with
            // reads it here.
            | Table::AboutChanges
            | Table::AboutPages
            | Table::Pairings
            | Table::RetiredKeys
            | Table::SiteConnections
            | Table::ScheduledFunctions => None,
            // The dedupe keys `post` has seen stay with the device whose krnl-serve the connectors post to;
            // the messages they made travel as messages.
            Table::AlertKeys => None,
            // A cloud agent's doorbell holds a secret sealed with this device's key, and rings from here.
            Table::AgentWakes | Table::RunRequests => None,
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

/// Placement rules for the v2 data stream. Control projections and blob manifests have their
/// own ingestion paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum V2Routing {
    Workspace,
    BoundUser,
    Project,
    Folder,
    Direct,
    Inherit(&'static str, Table),
    /// Inherits from the parent the field names when it names one (a page embedded in a doc), and is
    /// placed by its own project and folder otherwise.
    InheritWhen(&'static str, Table),
    Doc,
    Run,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2Table {
    pub feature: Feature,
    pub routing: V2Routing,
}

/// Every table is classified explicitly. None excludes the table from ordinary v2 mutations.
pub fn v2_table(table: Table) -> Option<V2Table> {
    use Feature::*;
    use V2Routing::{BoundUser, Direct, Doc, Folder, Inherit, InheritWhen, Project, Run};
    let (feature, routing) = match table {
        Table::Workspaces | Table::GithubInstallations => (Workspace, V2Routing::Workspace),
        Table::Users => (Workspace, BoundUser),
        Table::Projects => (Workspace, Project),
        Table::Folders => (Workspace, Folder),
        Table::GithubRepos
        | Table::GithubStrays
        | Table::ReleaseFeeds
        | Table::ReleaseSends
        | Table::WhatsTrueLinks
        | Table::WorkspaceAppearance
        | Table::WorkingRules => (Workspace, Direct),
        Table::Channels => (Chat, Direct),
        Table::Messages => (Chat, Inherit("channelId", Table::Channels)),
        Table::MessageMedia => (Chat, Inherit("messageId", Table::Messages)),
        Table::Issues | Table::Sites | Table::ChangelogEntries => (Issues, Direct),
        Table::IssueActivity
        | Table::IssueDescriptions
        | Table::IssueMedia
        | Table::IssueMoves
        | Table::GithubLinks
        | Table::GithubProposals
        | Table::Pins
        | Table::Reviews
        | Table::RunIssues => (Issues, Inherit("issueId", Table::Issues)),
        Table::Runs => (Issues, Run),
        Table::Boards => (Boards, Direct),
        Table::BoardComments | Table::BoardMedia | Table::BoardOps => (Boards, Inherit("boardId", Table::Boards)),
        Table::Databases | Table::UiWidgets => (Docs, Direct),
        Table::UiPages => (Docs, InheritWhen("embeddedInDocId", Table::Docs)),
        Table::DatabaseRows
        | Table::DatabaseChanges
        | Table::DatabaseForms
        | Table::DatabaseTemplates
        | Table::DatabaseViews => (Docs, Inherit("databaseId", Table::Databases)),
        Table::DatabaseComments => (Docs, Inherit("rowId", Table::DatabaseRows)),
        Table::Docs => (Docs, Doc),
        Table::DocUpdates | Table::DocMedia => (Docs, Inherit("docId", Table::Docs)),
        Table::AgentSessions
        | Table::AgentStatus
        | Table::AgentWakes
        | Table::RunRequests
        | Table::Handoffs
        | Table::AboutChanges
        | Table::AboutPages
        | Table::AlertKeys
        | Table::ApiKeys
        | Table::AppearancePreferences
        | Table::SavedThemes
        | Table::ThemePictures
        | Table::WorkspaceThemes
        | Table::ClientErrors
        | Table::DatabaseConfirmations
        | Table::DatabaseImportChunks
        | Table::DatabaseImports
        | Table::DatabaseRelationEdges
        | Table::Deletions
        | Table::DeviceSignIns
        | Table::DocEdits
        | Table::DocLinks
        | Table::DocRevisions
        | Table::ErrorDigests
        | Table::GithubDeliveries
        | Table::Grants
        | Table::HistoryItems
        | Table::HistoryMessages
        | Table::HistoryNodes
        | Table::HistorySessions
        | Table::IssueBulkJobs
        | Table::IssueBulkPieces
        | Table::IssueViews
        | Table::LiveSessions
        | Table::McpClients
        | Table::McpCodes
        | Table::McpGrants
        | Table::McpTokens
        | Table::Members
        | Table::Notifications
        | Table::Pairings
        | Table::ReleaseFeedQueue
        | Table::RetiredKeys
        | Table::RoomCodes
        | Table::RunRefusals
        | Table::ScheduledFunctions
        | Table::SiteConnections
        | Table::StaleDigests
        | Table::Storage
        | Table::SupportAccess
        | Table::WhatsTrueEvents => return None,
    };
    Some(V2Table { feature, routing })
}

/// Map the core scope to the address signed by the identity crate.
pub fn v2_address(scope: &V2Scope) -> PolicyAddress {
    let place = match &scope.place {
        Place::Workspace => ControlPlace::Workspace,
        Place::Project(id) => ControlPlace::Project(id.id().into()),
        Place::RestrictedFolder(id) => ControlPlace::RestrictedFolder(id.id().into()),
    };
    let feature = match scope.feature {
        Feature::Workspace => ControlFeature::Workspace,
        Feature::Chat => ControlFeature::Chat,
        Feature::Issues => ControlFeature::Issues,
        Feature::Docs => ControlFeature::Docs,
        Feature::Boards => ControlFeature::Boards,
    };
    PolicyAddress { place, feature }
}

/// Keep removal stream addresses separate from the single-byte legacy addresses.
pub fn v2_stream(scope: &V2Scope) -> Vec<u8> {
    let mut stream = b"krnl/sync/2:".to_vec();
    stream.extend(serde_json::to_vec(scope).expect("serializes"));
    stream
}

/// Both accepted membership removals and accepted v2 controls can pin a stream. Distinct
/// pins apply together, so a later fork resolution cannot expand an earlier removal's cut.
pub fn v2_signed_cuts(state: &State, scope: &V2Scope, author: DeviceId) -> Vec<(u64, Hash32)> {
    let mut cuts = Vec::new();
    if let Some(cut) = state.cuts.get(&(author, v2_stream(scope))) {
        cuts.push((cut.seq, cut.head));
    }
    if let Some(cut) = state.shared_controls().and_then(|controls| {
        controls.cuts.get(&CutStream { address: v2_address(scope), epoch: scope.epoch, device: author })
    }) {
        let head = (cut.sequence, cut.head);
        if !cuts.contains(&head) {
            cuts.push(head);
        }
    }
    cuts
}

/// The first accepted policy for an epoch. Grant additions within the epoch leave this pin stable.
pub fn v2_epoch_birth(state: &State, log: &BTreeMap<Hash32, Entry>, scope: &V2Scope) -> Option<(Hash32, DeviceId)> {
    let address = v2_address(scope);
    let mut hash = state.shared_controls()?.head?;
    let mut birth = None;
    while hash != state.workspace.0 {
        let entry = log.get(&hash)?;
        let control = entry.control.as_ref()?;
        match (entry.signer, &control.change) {
            (Signer::Device(author), Control::SetPolicy { policy, .. })
                if policy.address == address && policy.epoch == scope.epoch =>
            {
                birth = Some((hash, author));
            }
            _ => {}
        }
        hash = control.predecessor;
    }
    birth
}

/// An accepted device removal can invalidate the current epoch even before its replacement
/// policy is available. Every device that held a grant must have been removed before this epoch.
pub fn v2_scope_needs_rotation(state: &State, log: &BTreeMap<Hash32, Entry>, scope: &V2Scope) -> Result<bool> {
    let controls = state.shared_controls().context("shared policy is unavailable")?;
    let Some(policy) = controls.policies.get(&v2_address(scope)).filter(|policy| policy.epoch == scope.epoch) else {
        return Ok(true);
    };
    let could_hold =
        |device: &krnl_identity::log::Device| device.removed && policy.grants.contains_key(&device.card.user);
    if !state.devices.values().any(could_hold) {
        return Ok(false);
    }
    let (birth, _) = v2_epoch_birth(state, log, scope).context("scope epoch policy is missing")?;
    let past = replay_at(&state.workspace, log, &[birth])?.context("scope epoch frontier is missing")?;
    Ok(state.devices.values().any(|device| {
        could_hold(device)
            && past.devices.get(&device.card.device).is_none_or(|old| old.removed_by != device.removed_by)
    }))
}

/// Return the portable part of one operation, removing device-only fields before encryption.
pub fn v2_export_operation(table: Table, operation: &Operation) -> Option<Operation> {
    v2_table(table)?;
    let (field, value) = match &operation.change {
        Change::Set { field, value } => (field, Some(value)),
        Change::Clear { field } => (field, None),
        Change::Delete => return Some(operation.clone()),
    };
    let field = match field {
        Field::Column(field) => field,
        Field::Cell(_) => return (table == Table::DatabaseRows).then(|| operation.clone()),
        Field::ValuesPresent => {
            return (table == Table::DatabaseRows && value.is_some_and(Value::is_boolean)).then(|| operation.clone());
        }
    };
    if v2_local_column(table, field) {
        return None;
    }
    if let (Table::Projects, "whatChanged", Some(value)) = (table, field.as_str(), value) {
        let clean = |link: &Value| {
            let mut link = link.as_object()?.clone();
            link.retain(|key, _| matches!(key.as_str(), "origin" | "productId" | "name" | "slug"));
            Some(Value::Object(link))
        };
        let value = if let Some(list) = value.as_array() {
            Value::Array(list.iter().map(clean).collect::<Option<Vec<_>>>()?)
        } else {
            clean(value)?
        };
        return Some(Operation {
            change: Change::Set { field: Field::Column(field.clone()), value },
            ..operation.clone()
        });
    }
    Some(operation.clone())
}

fn v2_local_column(table: Table, field: &str) -> bool {
    match table {
        Table::Users => matches!(
            field,
            "tokenIdentifier" | "previousTokenIdentifier" | "historyWatch" | "lastWorkspaceId" | "deletion" | "terms"
        ),
        Table::Workspaces => field == "deletion",
        Table::Projects => matches!(
            field,
            "whatChangedLease"
                | "whatChangedOpen"
                | "whatsTrueLease"
                | "moving"
                | "movingIn"
                | "deletingAt"
                | "deletionId"
        ),
        Table::Folders => field == "restrictedTo",
        Table::ChangelogEntries => field == "issueIds",
        Table::DatabaseForms => matches!(field, "token" | "tokenHash"),
        Table::WhatsTrueLinks => matches!(field, "credential" | "tokenId" | "remoteWorkspaceId"),
        Table::Databases => matches!(
            field,
            "timeRefreshAt" | "storedComputed" | "computedLeases" | "computedRelations" | "conversion" | "rowCount"
        ),
        Table::DatabaseRows => matches!(
            field,
            "values" | "computedErrors" | "searchText" | "pendingConversion" | "ancestors" | "hierarchyOrder"
        ),
        Table::Docs => matches!(field, "markdown" | "searchTail" | "blocks" | "metadataVersion" | "contentVersion"),
        Table::Runs => matches!(
            field,
            "cwd"
                | "deviceKeyId"
                | "requesterKeyId"
                | "resume"
                | "tokenHash"
                | "releaseHash"
                | "claimNonceHash"
                | "heldOn"
        ),
        _ => false,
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

#[cfg(test)]
mod v2_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn v2_has_an_explicit_disposition_for_every_app_table() {
        use Table::*;
        let local = [
            AgentSessions,
            AgentStatus,
            AgentWakes,
            RunRequests,
            Handoffs,
            AboutChanges,
            AboutPages,
            AlertKeys,
            ApiKeys,
            AppearancePreferences,
            SavedThemes,
            ThemePictures,
            WorkspaceThemes,
            ClientErrors,
            DatabaseConfirmations,
            DatabaseImportChunks,
            DatabaseImports,
            DatabaseRelationEdges,
            Deletions,
            DeviceSignIns,
            DocEdits,
            DocLinks,
            DocRevisions,
            ErrorDigests,
            GithubDeliveries,
            Grants,
            HistoryItems,
            HistoryMessages,
            HistoryNodes,
            HistorySessions,
            IssueBulkJobs,
            IssueBulkPieces,
            IssueViews,
            LiveSessions,
            McpClients,
            McpCodes,
            McpGrants,
            McpTokens,
            Members,
            Notifications,
            Pairings,
            ReleaseFeedQueue,
            RetiredKeys,
            RoomCodes,
            RunRefusals,
            ScheduledFunctions,
            SiteConnections,
            StaleDigests,
            Storage,
            SupportAccess,
            WhatsTrueEvents,
        ];
        for table in Table::ALL {
            assert_eq!(v2_table(table).is_none(), local.contains(&table), "{}", table.name());
        }
        let features: &[(&[Table], Feature)] = &[
            (
                &[
                    Workspaces,
                    GithubInstallations,
                    Users,
                    Projects,
                    Folders,
                    GithubRepos,
                    GithubStrays,
                    ReleaseFeeds,
                    ReleaseSends,
                    WhatsTrueLinks,
                    WorkingRules,
                    WorkspaceAppearance,
                ],
                Feature::Workspace,
            ),
            (&[Channels, Messages, MessageMedia], Feature::Chat),
            (
                &[
                    Issues,
                    Sites,
                    ChangelogEntries,
                    IssueActivity,
                    IssueDescriptions,
                    IssueMedia,
                    IssueMoves,
                    GithubLinks,
                    GithubProposals,
                    Pins,
                    Reviews,
                    RunIssues,
                    Runs,
                ],
                Feature::Issues,
            ),
            (&[Boards, BoardComments, BoardMedia, BoardOps], Feature::Boards),
            (
                &[
                    Databases,
                    DatabaseRows,
                    DatabaseChanges,
                    DatabaseForms,
                    DatabaseTemplates,
                    DatabaseViews,
                    DatabaseComments,
                    Docs,
                    DocUpdates,
                    DocMedia,
                    UiPages,
                    UiWidgets,
                ],
                Feature::Docs,
            ),
        ];
        assert_eq!(local.len() + features.iter().map(|(tables, _)| tables.len()).sum::<usize>(), Table::ALL.len());
        for (tables, feature) in features {
            for table in *tables {
                assert_eq!(v2_table(*table).unwrap().feature, *feature, "{}", table.name());
            }
        }
    }

    fn field(name: &str, value: Value) -> Operation {
        Operation {
            hlc: Operation::BASELINE_CLOCK,
            kind: krnl_core::sync_types::WriteKind::Baseline,
            change: Change::Set { field: Field::Column(name.into()), value },
        }
    }

    #[test]
    fn portable_fields_keep_link_metadata_without_device_credentials_and_sign_in() {
        for (table, keys) in [
            (Table::DatabaseForms, &["token", "tokenHash"][..]),
            (Table::WhatsTrueLinks, &["credential", "tokenId", "remoteWorkspaceId"][..]),
            (Table::Users, &["tokenIdentifier", "previousTokenIdentifier"][..]),
            (Table::Databases, &["timeRefreshAt", "computedLeases"][..]),
            (Table::DatabaseRows, &["computedErrors", "values"][..]),
        ] {
            for key in keys {
                assert!(v2_export_operation(table, &field(key, json!("local"))).is_none());
            }
        }
        let metadata = json!({"productId": "p", "origin": "https://example.test", "name": "P"});
        let mut original = metadata.clone();
        original["credential"] = json!("encrypted local credential");
        original["tokenId"] = json!("local token id");
        original["workspaceId"] = json!("local token workspace");
        for (input, output) in [(original.clone(), metadata.clone()), (json!([original]), json!([metadata]))] {
            assert_eq!(
                v2_export_operation(Table::Projects, &field("whatChanged", input)),
                Some(field("whatChanged", output))
            );
        }
        let published = field("enabled", json!(true));
        assert_eq!(v2_export_operation(Table::DatabaseForms, &published), Some(published));
    }
}
