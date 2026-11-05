//! The schema, as numbered migrations. A database records how many it has run (`user_version`) and
//! runs the rest when it opens. Never edit a migration that has shipped: add a new one.
//!
//! Each kind of row has its own table: its id, its creation time and the row as JSON. A field a
//! listing filters on gets an index on that field, so the expression in the index and in the query
//! must match (`docs::field`). An optional field needs no migration; an index does.
//!
//! An index the API walks in Convex's order (`index.rs`) keeps two virtual columns per field, made
//! by `key!`: computed from the row's JSON when an index needs them, never stored in the row. To
//! add one, declare it in `index::INDEXES` and add its columns and index in a new migration; a test
//! fails until the two agree.

/// The columns an index keeps for a field of the row: `ix_<field>_t`, the kind of value in Convex's
/// order (absent, null, number, boolean, string, array, object), and `ix_<field>_v`, the value
/// (0 when absent or null). Strings compare by their bytes (SQLite's binary collation).
macro_rules! key {
    ($table:literal, $field:literal) => {
        concat!(
            "alter table ",
            $table,
            " add column ix_",
            $field,
            "_t as (case json_type(doc, '$.",
            $field,
            "')",
            " when 'null' then 1 when 'integer' then 2 when 'real' then 2 when 'false' then 3 when 'true' then 3",
            " when 'text' then 4 when 'array' then 5 when 'object' then 6 else 0 end) virtual;\n",
            "alter table ",
            $table,
            " add column ix_",
            $field,
            "_v as (ifnull(doc ->> '$.",
            $field,
            "', 0)) virtual;\n"
        )
    };
}

pub const MIGRATIONS: &[&str] = &[
    // 1: the device, its change log and its issue number blocks.
    "create table meta (key text primary key, value text not null) without rowid;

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
     ) without rowid",
    // 2: the rows the issues and chat slice needs.
    "create table users (id text primary key, created real not null, doc text not null) without rowid;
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
     ) without rowid",
    // 3: the Convex indexes the issues and chat pages walk in their own order (index::INDEXES), and
    // the descriptions an issue had before.
    concat!(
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
    ),
];
