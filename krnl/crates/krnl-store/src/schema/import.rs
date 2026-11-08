//! Moving in (krnl-import): what a workspace exported from os.krnl.studio holds that the core has no
//! table for yet, kept in the database as it came. `importedRows` holds those rows (boards, databases,
//! page contents, reviews and the rest), and `importedFiles` the bytes of the files they name. A module
//! that ports one of those tables moves its rows from here into its own: through the change log, so sync
//! sends them on, as krnl-api's database_move_in.rs and doc_move_in.rs do in a job. They
//! are this device's alone: not in the change log, so sync never sends them. Under the table name
//! `issues.workQueue` it also keeps, by issue id, a work queue job that was still open in the hosted
//! app: the issue moved in without it, so it is never run twice, and the work queue's port decides.
//! Under `databases.timeRefresh` it notes, by database id, a database moved in whose round of clock
//! formulas is to start again here (database_move_in.rs starts it).

use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "import/001-held",
        sql: "create table importedRows (id text primary key, tbl text not null, created real not null, doc text not null, workspaceId text not null);
create index importedRows_by_tbl on importedRows (tbl, workspaceId);
create table importedFiles (id text primary key, workspaceId text not null, contentType text, size integer not null, sha256 text not null, content blob not null);",
    }],
    indexes: &[],
};
