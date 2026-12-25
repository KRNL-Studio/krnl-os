//! The library's order (krnl-api's functions/library.rs). A page's text can be a megabyte, so what a list needs of each
//! page is kept beside it, with an index that puts a long list in order. A page behind a database row is read in its
//! table, so `ofRow` marks it and the list asks for the others.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

/// The columns of `page_heads`, read from a row of `docs`. `pages.rs` has the function and says what `head` holds.
#[rustfmt::skip]
macro_rules! head {
    ($page:literal) => {
        concat!(
            $page, ".id, ", $page, ".created, ", $page, ".doc ->> '$.workspaceId', ",
            "json_type(", $page, ".doc, '$.databaseRowId') is not null, ", $page, ".doc ->> '$.projectId', ",
            $page, ".doc ->> '$.updatedAt', ", $page, ".doc ->> '$.title', krnl_page_head(", $page, ".doc)"
        )
    };
}

pub(super) static SCHEMA: Schema = Schema {
    // The columns of `updatedAt` are the ones `handoffs/001-table` adds, so this module comes after it.
    migrations: &[
        Migration {
            name: "library/001-order",
            sql: concat!(
                key!("docs", "databaseRowId"),
                "create index docs_by_workspaceId_and_databaseRowId_and_projectId_and_updatedAt on docs",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_databaseRowId_t, ix_databaseRowId_v,",
                " ix_projectId_t, ix_projectId_v, ix_updatedAt_t, ix_updatedAt_v, created, id);\n",
                // A table's last change is its newest row here: the table itself keeps no such time.
                "create index databaseChanges_by_databaseId on databaseChanges",
                " (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            ),
        },
        Migration {
            // SQLite opens the page itself for every entry it reads of an index like the one above, whatever its plan
            // says, because these tables have no rowid. This one is on a table of its own, which has no words in it.
            name: "library/002-page-heads",
            sql: concat!(
                "create table page_heads (id text primary key, created real not null, workspaceId text,",
                " ofRow integer not null, projectId text, updatedAt real, title text, head text not null) without rowid;\n",
                "insert into page_heads select ", head!("docs"), " from docs;\n",
                "create index page_heads_in_workspace on page_heads",
                " (workspaceId, ofRow, projectId, updatedAt, created, title);\n",
                "create trigger page_heads_insert after insert on docs begin",
                " insert into page_heads values (", head!("new"), "); end;\n",
                "create trigger page_heads_update after update of created, doc on docs begin",
                " update page_heads set (id, created, workspaceId, ofRow, projectId, updatedAt, title, head) =",
                " (", head!("new"), ") where id = old.id; end;\n",
                "create trigger page_heads_delete after delete on docs begin",
                " delete from page_heads where id = old.id; end;\n",
                "drop index docs_by_workspaceId_and_databaseRowId_and_projectId_and_updatedAt;\n",
            ),
        },
        Migration {
            // What each page says, for a search (`pages.rs`), or null where that cannot be told. With a rowid, as a
            // table without one reads the long rows beside the one it looks for. A page's words are written again only
            // when they change. SQLite asks for them once, as it keeps the answer of a `from` that has no table in it.
            name: "library/003-page-text",
            sql: "create table page_text (n integer primary key, id text not null unique, text text);
                insert into page_text (id, text) select id, krnl_page_text(doc) from docs order by id;
                create trigger page_text_insert after insert on docs begin
                 insert into page_text (id, text) values (new.id, krnl_page_text(new.doc)); end;
                create trigger page_text_update after update of doc on docs begin
                 update page_text set text = now.text from (select krnl_page_text(new.doc) as text) as now
                 where id = old.id and page_text.text is not now.text; end;
                create trigger page_text_delete after delete on docs begin
                 delete from page_text where id = old.id; end;
                ",
        },
    ],
    indexes: &[Index::new(Table::DatabaseChanges, "by_databaseId", &["databaseId"])],
};
