//! The docs module's tables and indexes (docs.ts, prosemirror.ts, revisionMaintenance.ts and
//! knowledge.ts's links): the indexes schema.ts declares on `docs`, a page's history
//! (`docRevisions`), typing not yet recorded (`docEdits`), links between pages (`docLinks`), and the
//! page's content as Yjs updates (`docUpdates`, which only the core has: today's backend keeps the
//! content as ProseMirror snapshots and steps in the prosemirror-sync component).

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "docs/001-tables",
        sql: concat!(
            key!("docs", "workspaceId"),
            key!("docs", "title"),
            key!("docs", "sourceId"),
            key!("docs", "projectId"),
            key!("docs", "folderId"),
            key!("docs", "parentId"),
            "create index docs_by_workspaceId on docs (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index docs_by_workspaceId_and_title on docs",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_title_t, ix_title_v, created, id);\n",
            "create index docs_by_workspaceId_and_sourceId on docs",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_sourceId_t, ix_sourceId_v, created, id);\n",
            "create index docs_by_workspaceId_and_projectId on docs",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index docs_by_folderId on docs (ix_folderId_t, ix_folderId_v, created, id);\n",
            "create index docs_by_parentId on docs (ix_parentId_t, ix_parentId_v, created, id);\n",
            "create table docRevisions (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("docRevisions", "docId"),
            key!("docRevisions", "revision"),
            key!("docRevisions", "createdAt"),
            "create index docRevisions_by_docId_and_revision on docRevisions",
            " (ix_docId_t, ix_docId_v, ix_revision_t, ix_revision_v, created, id);\n",
            "create index docRevisions_by_docId_and_createdAt on docRevisions",
            " (ix_docId_t, ix_docId_v, ix_createdAt_t, ix_createdAt_v, created, id);\n",
            "create table docEdits (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("docEdits", "docId"),
            "create index docEdits_by_docId on docEdits (ix_docId_t, ix_docId_v, created, id);\n",
            "create table docLinks (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("docLinks", "fromId"),
            key!("docLinks", "toId"),
            "create index docLinks_by_fromId on docLinks (ix_fromId_t, ix_fromId_v, created, id);\n",
            "create index docLinks_by_toId on docLinks (ix_toId_t, ix_toId_v, created, id);\n",
            "create table docUpdates (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("docUpdates", "docId"),
            "create index docUpdates_by_docId on docUpdates (ix_docId_t, ix_docId_v, created, id)",
        ),
    },
    // TS: hub/convex/schema.ts:1113-1115. A migration of its own, so a store that ran 001 before
    // these were added still gets them.
    Migration {
        name: "docs/002-search",
        sql: concat!(
            search!("docs", "search_markdown", "markdown"),
            search!("docs", "search_tail", "searchTail"),
            search!("docs", "search_title", "title"),
        ),
    }, Migration {
        name: "docs/003-rank-vectors",
        sql: concat!(
            search_ranking!("docs", "search_markdown", "markdown", "workspaceId"),
            search_ranking!("docs", "search_tail", "searchTail", "workspaceId"),
            search_ranking!("docs", "search_title", "title", "workspaceId"),
        ),
    },
    // Keep both migration names for stores that ran them. New upgrades never build the retired
    // substring index. Detach and purge already parse revision links directly.
    Migration { name: "docs/003-revision-files", sql: "" },
    Migration {
        name: "docs/004-retire-revision-file-text-index",
        sql: "drop trigger if exists docRevisionFiles_insert;
              drop trigger if exists docRevisionFiles_update;
              drop table if exists docRevisionFiles;",
    },
        Migration {
            name: "docs/004-scoped-postings",
            sql: concat!(
            scoped_search!("docs", "search_markdown", "markdown", "workspaceId"),
            scoped_search!("docs", "search_tail", "searchTail", "workspaceId"),
            scoped_search!("docs", "search_title", "title", "workspaceId"),
        ),
        },
    ],
    indexes: &[
        Index::new(Table::Docs, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::Docs, "by_workspaceId_and_title", &["workspaceId", "title"]),
        Index::new(Table::Docs, "by_workspaceId_and_sourceId", &["workspaceId", "sourceId"]),
        Index::new(Table::Docs, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::Docs, "by_folderId", &["folderId"]),
        Index::new(Table::Docs, "by_parentId", &["parentId"]),
        Index::new(Table::DocRevisions, "by_docId_and_revision", &["docId", "revision"]),
        Index::new(Table::DocRevisions, "by_docId_and_createdAt", &["docId", "createdAt"]),
        Index::new(Table::DocEdits, "by_docId", &["docId"]),
        Index::new(Table::DocLinks, "by_fromId", &["fromId"]),
        Index::new(Table::DocLinks, "by_toId", &["toId"]),
        Index::new(Table::DocUpdates, "by_docId", &["docId"]),
    ],
};

// TS: hub/convex/schema.ts:1113
pub(super) static MARKDOWN: SearchIndex =
    SearchIndex::new(Table::Docs, "search_markdown", "markdown", &["workspaceId"]);

// TS: hub/convex/schema.ts:1114
pub(super) static TAIL: SearchIndex = SearchIndex::new(Table::Docs, "search_tail", "searchTail", &["workspaceId"]);

// TS: hub/convex/schema.ts:1115
pub(super) static TITLE: SearchIndex = SearchIndex::new(Table::Docs, "search_title", "title", &["workspaceId"]);
