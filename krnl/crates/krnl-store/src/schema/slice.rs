//! The slice's schema (KOB-165): the device's own tables and the rows the issues and chat slice
//! needed, made before migrations were owned per module. These tables now belong to the modules
//! that use them (members to people, issues to issues, and so on). The first three migrations
//! have run on development databases and stay byte for byte as they are. The journal lives here.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        // 1: the device, its change log and its issue number blocks.
        Migration { name: "slice/001-device", sql: "create table meta (key text primary key, value text not null) without rowid;

     -- Every change this device made or applied, one field at a time, ordered by hybrid logical
     -- clock. Sync sends these (sealed with the scope key), and the newest clock wins per field.
     create table ops (
       seq integer primary key,
       hlc text not null unique,
       tbl integer not null,
       id text not null,
       field text not null,
       value text
     );
     create index ops_by_field on ops (id, field, hlc);

     -- The issue numbers each device may hand out per project, so two devices offline never give
     -- two issues the same key.
     create table number_blocks (
       project text not null,
       first integer not null,
       last integer not null,
       device text not null,
       used integer not null,
       hlc text not null,
       primary key (project, first)
     ) without rowid" },
        // 2: the rows the issues and chat slice needs.
        Migration { name: "slice/002-tables", sql: "create table users (id text primary key, created real not null, doc text not null) without rowid;
     create index users_by_email on users (doc ->> '$.email');
     create index users_by_token on users (doc ->> '$.tokenIdentifier');
     create table workspaces (id text primary key, created real not null, doc text not null) without rowid;
     create table members (id text primary key, created real not null, doc text not null) without rowid;
     create index members_by_workspace on members (doc ->> '$.workspaceId', created, id);
     create index members_by_user on members (doc ->> '$.userId', created, id);
     create table projects (id text primary key, created real not null, doc text not null) without rowid;
     create index projects_by_workspace on projects (doc ->> '$.workspaceId', created, id);
     create table channels (id text primary key, created real not null, doc text not null) without rowid;
     create index channels_by_workspace on channels (doc ->> '$.workspaceId', created, id);
     create table messages (id text primary key, created real not null, doc text not null) without rowid;
     create index messages_by_channel on messages (doc ->> '$.channelId', doc ->> '$.parentId', created, id);
     create index messages_by_parent on messages (doc ->> '$.parentId', created, id);
     create table issues (id text primary key, created real not null, doc text not null) without rowid;
     create index issues_by_project on issues (doc ->> '$.projectId', created, id);
     create index issues_by_number on issues (doc ->> '$.projectId', doc ->> '$.number');
     create table issueActivity (id text primary key, created real not null, doc text not null) without rowid;
     create index issueActivity_by_issue on issueActivity (doc ->> '$.issueId', created, id);
     create table notifications (id text primary key, created real not null, doc text not null) without rowid;
     create index notifications_by_recipient on notifications (doc ->> '$.recipientId', created, id);
     create table issueViews (id text primary key, created real not null, doc text not null) without rowid;
     create index issueViews_by_project on issueViews (doc ->> '$.projectId', created, id);
     create table folders (id text primary key, created real not null, doc text not null) without rowid;
     create index folders_by_workspace on folders (doc ->> '$.workspaceId', created, id);
     create table docs (id text primary key, created real not null, doc text not null) without rowid;
     create table grants (id text primary key, created real not null, doc text not null) without rowid;
     create table runs (id text primary key, created real not null, doc text not null) without rowid;

     -- A change the UI sent with an operation id, kept for a day, so a resend after a dropped
     -- connection returns the first answer instead of making the change twice.
     create table receipts (
       owner text not null,
       op_id text not null,
       path text not null,
       result text not null,
       writes text not null,
       at real not null,
       primary key (owner, op_id)
     ) without rowid" },
        // 3: the Convex indexes the issues and chat pages walk in their own order (index::INDEXES), and
        // the descriptions an issue had before.
        Migration { name: "slice/003-index-walks", sql: concat!(
        "create table issueDescriptions (id text primary key, created real not null, doc text not null) without rowid;\n",
        key!("issues", "projectId"),
        key!("issues", "status"),
        key!("issues", "rank"),
        key!("issues", "number"),
        key!("issues", "parentId"),
        key!("issues", "workspaceId"),
        key!("issues", "assigneeId"),
        key!("channels", "workspaceId"),
        key!("channels", "projectId"),
        key!("issueDescriptions", "issueId"),
        key!("issueDescriptions", "revision"),
        key!("folders", "workspaceId"),
        key!("folders", "projectId"),
        key!("folders", "order"),
        key!("grants", "memberId"),
        key!("grants", "projectId"),
        "create index issues_by_projectId_and_status_and_rank on issues",
        " (ix_projectId_t, ix_projectId_v, ix_status_t, ix_status_v, ix_rank_t, ix_rank_v, created, id);\n",
        "create index issues_by_projectId_and_number on issues (ix_projectId_t, ix_projectId_v, ix_number_t, ix_number_v, created, id);\n",
        "create index issues_by_parentId on issues (ix_parentId_t, ix_parentId_v, created, id);\n",
        "create index issues_by_workspaceId_and_assigneeId on issues",
        " (ix_workspaceId_t, ix_workspaceId_v, ix_assigneeId_t, ix_assigneeId_v, created, id);\n",
        "create index channels_by_workspaceId_and_projectId on channels",
        " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
        "create index issueDescriptions_by_issueId_and_revision on issueDescriptions",
        " (ix_issueId_t, ix_issueId_v, ix_revision_t, ix_revision_v, created, id);\n",
        "create index folders_by_workspaceId_and_projectId_and_order on folders",
        " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, ix_order_t, ix_order_v, created, id);\n",
        "create index grants_by_memberId_and_projectId on grants (ix_memberId_t, ix_memberId_v, ix_projectId_t, ix_projectId_v, created, id)",
    ) },
        Migration {
            name: "slice/004-redact-one-time-receipts",
            sql: "update receipts set result = 'null' where path in ('devmode:connect', 'keys:create', 'keys:createWorkspaceKey', 'keys:startPairing', 'mcpOAuth:consent')",
        },
        Migration {
            name: "slice/004-sync-journal-v2",
            sql: "create table sync_journal_v2 (
                    seq integer primary key,
                    op_id blob not null unique,
                    tbl integer not null,
                    id text not null,
                    transaction_id blob not null check (length(transaction_id) = 16)
                  );
                  create index sync_journal_v2_by_row on sync_journal_v2 (tbl, id, seq);
                  create table sync_origins_v2 (
                    tbl integer not null,
                    id text not null,
                    origin text not null,
                    primary key (tbl, id, origin)
                  ) without rowid;
                  create view legacy_sync_ops as
                    select ops.*, cast(json_array(1, hlc, tbl, id, field,
                      case when value is not null then hex(cast(value as blob)) end) as blob) as op_id
                      from ops;
                  create view legacy_sync_origins as
                    select tbl, id, min(hlc) as creation_hlc from ops
                      where field = '_creationTime' group by tbl, id;",
        },
        Migration {
            name: "slice/005-compact-legacy-history",
            sql: "create table legacy_row_history (
                    id text primary key, saw_change integer not null, saw_delete integer not null,
                    merged_change integer not null, merged_delete integer not null
                  ) without rowid;
                  create table known_workspaces (id text primary key) without rowid;
                  create table template_creation (
                    tbl integer not null, id text not null, field text not null, hlc text not null, value text,
                    primary key (tbl, id, field, hlc)
                  ) without rowid;
                  create view known_rows as
                    select id from legacy_row_history where saw_change
                    union all select id from ops;
                  create view deleted_rows as
                    select id from legacy_row_history where saw_delete
                    union all select id from ops where field = '_deleted';
                  create view template_field_history as
                    select tbl, id, field, hlc, value from template_creation
                    union all select tbl, id, field, hlc, value from ops;",
        },
        // Every change the UI sends drops the receipts older than a day; without this index that
        // read the whole table, results and all, inside the write.
        Migration { name: "slice/006-receipts-by-at", sql: "create index receipts_by_at on receipts (at)" },
    ],
    indexes: &[
        Index::new(Table::Issues, "by_projectId_and_status_and_rank", &["projectId", "status", "rank"]),
        Index::new(Table::Issues, "by_projectId_and_number", &["projectId", "number"]),
        Index::new(Table::Issues, "by_parentId", &["parentId"]),
        Index::new(Table::Issues, "by_workspaceId_and_assigneeId", &["workspaceId", "assigneeId"]),
        Index::new(Table::Channels, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::IssueDescriptions, "by_issueId_and_revision", &["issueId", "revision"]),
        Index::new(Table::Folders, "by_workspaceId_and_projectId_and_order", &["workspaceId", "projectId", "order"]),
        Index::new(Table::Grants, "by_memberId_and_projectId", &["memberId", "projectId"]),
    ],
};
