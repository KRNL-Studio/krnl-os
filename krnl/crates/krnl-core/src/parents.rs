//! The fields that link a row of a table to its parent, with the parent's table, by today's table names:
//! the hosted app's cascade map (TS: hub/convex/lib/purge.ts:108 `cascade`, each table's `parents`) for the
//! tables a workspace export carries, besides a row's workspace and its person, which are checked on their
//! own. krnl-import checks an imported row's parents by it, and krnl-api's purge takes the rows krnl-import
//! kept aside with their parent by it: one copy for both.
//!
//! The export finds each row from its parent (TS: krnl/tools/export/export.mts:153 `walk`), and the hosted
//! app deletes a row's children with it, so a real export holds every parent its rows name. The editor's
//! copy of a page names the page as `id` (export.mts `EDITOR_TABLES`). Three links the map calls references
//! count too, because the hosted app never leaves them pointing at a row that went, and the core writes
//! through them: a reply's root, a sub-issue's parent and a sub-item's row (the map's `references` for
//! messages, issues and databaseRows `parentId`). And a row or template holds its page (the map's
//! `held: 'pageId'` for docs): the page goes with it and never on its own (TS:
//! hub/convex/deleteForever.ts:198), and the core writes the page's title through it. A form's actor and the
//! person who published it are members of the file too, as the core writes through both; krnl-import's
//! `check_forms` then asks that the actor is the form's own. And a board reply names its thread, which
//! krnl-import's `check_threads` asks is a first comment on the reply's own board.

use crate::{table_number_of, Table};

const PROJECT: (&str, &str) = ("projectId", "projects");
const FOLDER: (&str, &str) = ("folderId", "folders");
const ISSUE: (&str, &str) = ("issueId", "issues");
const DATABASE: (&str, &str) = ("databaseId", "databases");
const ROW: (&str, &str) = ("rowId", "databaseRows");
const BOARD: (&str, &str) = ("boardId", "boards");
const PAGE: (&str, &str) = ("pageId", "docs");
const EDITED: &[(&str, &str)] = &[("id", "docs")];

/// Each table with parents, and its links to them: (field, parent table).
pub static PARENTS: &[(&str, &[(&str, &str)])] = &[
    ("roomCodes", &[PROJECT]),
    ("grants", &[PROJECT]),
    ("folders", &[PROJECT]),
    ("retiredKeys", &[PROJECT]),
    ("sites", &[PROJECT]),
    ("githubRepos", &[PROJECT]),
    ("workingRules", &[PROJECT]),
    ("changelogEntries", &[PROJECT]),
    ("whatsTrueLinks", &[PROJECT]),
    ("channels", &[PROJECT, FOLDER]),
    ("databases", &[PROJECT, FOLDER]),
    ("boards", &[PROJECT, FOLDER]),
    ("issues", &[PROJECT, FOLDER, ("parentId", "issues")]),
    ("messages", &[("channelId", "channels"), ("parentId", "messages")]),
    ("issueDescriptions", &[ISSUE]),
    ("issueActivity", &[ISSUE]),
    ("issueMedia", &[ISSUE]),
    ("reviews", &[ISSUE]),
    ("issueMoves", &[ISSUE]),
    ("pins", &[ISSUE, ("siteId", "sites")]),
    ("githubLinks", &[ISSUE, PROJECT]),
    ("releaseFeeds", &[PROJECT, ("githubRepoId", "githubRepos")]),
    ("docs", &[PROJECT, ("parentId", "docs"), FOLDER]),
    ("docRevisions", &[("docId", "docs")]),
    ("docMedia", &[("docId", "docs")]),
    ("docLinks", &[("fromId", "docs"), ("toId", "docs")]),
    ("databaseRows", &[DATABASE, ("parentId", "databaseRows"), PAGE]),
    ("databaseTemplates", &[DATABASE, PAGE]),
    ("databaseViews", &[DATABASE]),
    ("databaseForms", &[DATABASE, ("actorId", "members"), ("publishedBy", "members")]),
    ("databaseComments", &[ROW]),
    ("databaseRelationEdges", &[("sourceId", "databaseRows"), ("targetId", "databaseRows")]),
    ("databaseChanges", &[DATABASE, ROW]),
    ("boardOps", &[BOARD]),
    ("boardComments", &[BOARD, ("threadId", "boardComments")]),
    ("boardMedia", &[BOARD]),
    ("runs", &[PROJECT, ISSUE, ("channelId", "channels"), ("threadId", "messages")]),
    ("prosemirrorSync/snapshots", EDITED),
    ("prosemirrorSync/deltas", EDITED),
];

/// The links of a row of `table` to its parents; none for a table with no parents here.
pub fn parents(table: &str) -> &'static [(&'static str, &'static str)] {
    PARENTS.iter().find(|(t, _)| *t == table).map_or(&[], |&(_, links)| links)
}

/// Today's numbers for the tables of PARENTS the core has no table for yet (TS: hub/server/engine/registry.ts
/// APP_NUMBERS), so an id kept aside for one can be checked as an id of that table. The editor's copy of a page
/// is left out: it is the page's, found by the page's id, and never a parent. The core's own tables have
/// `Table::number`.
pub static NUMBERS: &[(&str, u32)] = &[];

/// The number today's backend gives `table`, by its name: the core's, or one of NUMBERS.
pub fn number_of(table: &str) -> Option<u32> {
    Table::ALL
        .into_iter()
        .find(|t| t.name() == table)
        .map(Table::number)
        .or_else(|| NUMBERS.iter().find(|(t, _)| *t == table).map(|&(_, n)| n))
}

/// Whether `id` is an id of today's table `table`. A table with no number here (a kept row's file, the editor's
/// copy of a page) answers no.
pub fn is_id_of_table(id: &str, table: &str) -> bool {
    number_of(table).is_some_and(|n| table_number_of(id) == Some(n))
}

/// The treatment of a typed secondary reference in native sync. Its primary placement parent
/// must also be present and admitted before the child can become visible.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncDependency {
    Required,
    WhenPresent,
    Placeholder,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SyncRelation {
    pub field: &'static str,
    pub table: Table,
    pub dependency: SyncDependency,
    /// When set, both rows must name the same immediate container in this field.
    pub same_container: Option<&'static str>,
}

const fn sync_relation(field: &'static str, table: Table, dependency: SyncDependency) -> SyncRelation {
    SyncRelation { field, table, dependency, same_container: None }
}

const fn same_container(field: &'static str, table: Table, container: &'static str) -> SyncRelation {
    SyncRelation { field, table, dependency: SyncDependency::WhenPresent, same_container: Some(container) }
}

/// Typed parents that must remain materialized for an admitted sync row. Optional
/// placeholders preserve a row when their target is unavailable.
pub fn sync_material_parents(table: Table) -> impl Iterator<Item = (&'static str, Table)> {
    let routed: &[(&str, Table)] = match table {
        Table::Docs => &[("databaseRowId", Table::DatabaseRows), ("databaseTemplateId", Table::DatabaseTemplates)],
        Table::DocUpdates => &[("docId", Table::Docs)],
        Table::GithubStrays => &[("projectId", Table::Projects)],
        Table::GithubProposals => &[("issueId", Table::Issues)],
        Table::ReleaseSends => &[("projectId", Table::Projects)],
        Table::RunIssues => &[("issueId", Table::Issues)],
        _ => &[],
    };
    let relations = sync_relations(table);
    parents(table.name())
        .iter()
        .filter_map(move |&(field, name)| {
            let target = Table::from_number(number_of(name)?)?;
            (!relations
                .iter()
                .any(|relation| relation.field == field && relation.dependency == SyncDependency::Placeholder))
            .then_some((field, target))
        })
        .chain(routed.iter().copied())
        .chain(relations.iter().filter_map(|relation| {
            (relation.dependency != SyncDependency::Placeholder && relation.table != Table::Storage)
                .then_some((relation.field, relation.table))
        }))
}

/// Row links with independent admission rules. This is separate from the export cascade,
/// which also lists local projection tables and legacy kept rows.
pub fn sync_relations(table: Table) -> &'static [SyncRelation] {
    use SyncDependency::*;
    match table {
        Table::Pins => const { &[sync_relation("siteId", Table::Sites, Required)] },
        Table::BoardComments => const { &[same_container("threadId", Table::BoardComments, "boardId")] },
        Table::Messages => {
            const {
                &[
                    same_container("parentId", Table::Messages, "channelId"),
                    sync_relation("issueId", Table::Issues, Placeholder),
                    sync_relation("runId", Table::Runs, Placeholder),
                ]
            }
        }
        Table::Issues => const { &[same_container("parentId", Table::Issues, "projectId")] },
        Table::DatabaseRows => {
            const {
                &[
                    same_container("parentId", Table::DatabaseRows, "databaseId"),
                    sync_relation("pageId", Table::Docs, Placeholder),
                ]
            }
        }
        Table::DatabaseForms => {
            const {
                &[
                    sync_relation("actorId", Table::Members, Required),
                    sync_relation("publishedBy", Table::Members, WhenPresent),
                ]
            }
        }
        Table::DatabaseTemplates => const { &[sync_relation("pageId", Table::Docs, Placeholder)] },
        Table::DatabaseChanges => const { &[same_container("rowId", Table::DatabaseRows, "databaseId")] },
        Table::Docs => const { &[sync_relation("supersededBy", Table::Docs, Placeholder)] },
        Table::ReleaseFeeds => const { &[sync_relation("githubRepoId", Table::GithubRepos, Required)] },
        Table::RunIssues => const { &[sync_relation("runId", Table::Runs, Required)] },
        Table::Runs => {
            const {
                &[
                    sync_relation("issueId", Table::Issues, WhenPresent),
                    sync_relation("channelId", Table::Channels, WhenPresent),
                    same_container("threadId", Table::Messages, "channelId"),
                ]
            }
        }
        Table::IssueMedia | Table::DocMedia | Table::BoardMedia => {
            const { &[sync_relation("storageId", Table::Storage, Required)] }
        }
        _ => &[],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_table_is_listed_once() {
        let mut seen = std::collections::HashSet::new();
        for (table, links) in PARENTS {
            assert!(seen.insert(*table), "{table}");
            assert!(!links.is_empty(), "{table}");
        }
        assert_eq!(parents("pins"), [ISSUE, ("siteId", "sites")]);
        assert!(parents("users").is_empty());
    }

    // The numbers are today's, read from the registry itself, for every table of PARENTS but the editor's copy of a
    // page; and a table the core gains leaves NUMBERS, so there is one copy of each number.
    #[test]
    fn each_table_has_todays_number() {
        let registry =
            std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../hub/server/engine/registry.ts"))
                .unwrap();
        let todays = |table: &str| -> Option<u32> {
            registry.lines().find_map(|line| {
                let (name, number) = line.trim().split_once(": ")?;
                (name.trim_matches('\'') == table).then(|| number.trim_end_matches(',').parse().ok())?
            })
        };
        for (table, _) in PARENTS.iter().filter(|(t, _)| !t.starts_with("prosemirrorSync/")) {
            assert_eq!(number_of(table), todays(table), "{table}");
            assert!(number_of(table).is_some(), "{table}");
        }
        for (table, _) in NUMBERS {
            assert!(Table::ALL.iter().all(|t| t.name() != *table), "{table} is the core's now: take it out of NUMBERS");
        }
        let issue = crate::id::new_id(Table::Issues);
        assert!(is_id_of_table(&issue, "issues"));
        assert!(!is_id_of_table(&issue, "docs") && !is_id_of_table(&issue, "githubRepos"));
        assert!(!is_id_of_table(&issue, "prosemirrorSync/snapshots"));
    }

    #[test]
    fn sync_relations_distinguish_required_and_optional_typed_targets() {
        use SyncDependency::*;
        assert_eq!(sync_relations(Table::Pins), [sync_relation("siteId", Table::Sites, Required)]);
        assert!(sync_relations(Table::DatabaseForms)
            .iter()
            .any(|link| { link.field == "actorId" && link.table == Table::Members && link.dependency == Required }));
        assert!(sync_relations(Table::Messages)
            .iter()
            .any(|link| { link.field == "runId" && link.table == Table::Runs && link.dependency == Placeholder }));
        assert_eq!(parents("pins"), [ISSUE, ("siteId", "sites")]);
    }
}
