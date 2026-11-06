//! The folders module's indexes (hub/convex/folders.ts). Deleting a folder and listing what is in
//! one read the channels, issues and docs filed in it by their own `folderId` (Convex's
//! `by_folderId`), so neither walks the rest of the project. Those reads are `Read::scan`s on one
//! field, in creation order, which these indexes serve.

use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "folders/001-filed-by-folder",
        sql: "create index channels_by_folder on channels (doc ->> '$.folderId', created, id);
     create index issues_by_folder on issues (doc ->> '$.folderId', created, id);
     create index docs_by_folder on docs (doc ->> '$.folderId', created, id)",
    }],
    indexes: &[],
};
