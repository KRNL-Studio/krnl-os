//! The fields that link a row of a table to its parent, with the parent's table, by today's table names:
//! the hosted app's cascade map (TS: hub/convex/lib/purge.ts:106 `cascade`, each table's `parents`) for the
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
//! hub/convex/deleteForever.ts:198), and the core writes the page's title through it.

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
    ("databaseForms", &[DATABASE]),
    ("databaseComments", &[ROW]),
    ("databaseRelationEdges", &[("sourceId", "databaseRows"), ("targetId", "databaseRows")]),
    ("databaseChanges", &[DATABASE, ROW]),
    ("boardOps", &[BOARD]),
    ("boardComments", &[BOARD]),
    ("boardMedia", &[BOARD]),
    ("runs", &[PROJECT, ISSUE, ("channelId", "channels"), ("threadId", "messages")]),
    ("prosemirrorSync/snapshots", EDITED),
    ("prosemirrorSync/deltas", EDITED),
];

/// The links of a row of `table` to its parents; none for a table with no parents here.
pub fn parents(table: &str) -> &'static [(&'static str, &'static str)] {
    PARENTS.iter().find(|(t, _)| *t == table).map_or(&[], |&(_, links)| links)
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
}
