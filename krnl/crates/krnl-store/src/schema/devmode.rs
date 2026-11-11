//! Dev mode sites, browser connections, pins and their issue screenshots (schema.ts).
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;
pub(super) static SCHEMA: Schema = Schema { migrations: &[Migration { name: "devmode/001-tables", sql: concat!(
"create table sites (id text primary key, created real not null, doc text not null) without rowid;\n",
key!("sites", "projectId"),
"create index sites_by_projectId on sites (ix_projectId_t, ix_projectId_v, created, id);\n",
"create table siteConnections (id text primary key, created real not null, doc text not null) without rowid;\n",
key!("siteConnections", "tokenHash"),
key!("siteConnections", "siteId"),
key!("siteConnections", "memberId"),
"create index siteConnections_by_tokenHash on siteConnections (ix_tokenHash_t, ix_tokenHash_v, created, id);\n",
"create index siteConnections_by_siteId_and_memberId on siteConnections (ix_siteId_t, ix_siteId_v, ix_memberId_t, ix_memberId_v, created, id);\n",
"create index siteConnections_by_memberId on siteConnections (ix_memberId_t, ix_memberId_v, created, id);\n",
"create table pins (id text primary key, created real not null, doc text not null) without rowid;\n",
key!("pins", "siteId"),
key!("pins", "route"),
key!("pins", "issueId"),
"create index pins_by_siteId_and_route on pins (ix_siteId_t, ix_siteId_v, ix_route_t, ix_route_v, created, id);\n",
"create index pins_by_issueId on pins (ix_issueId_t, ix_issueId_v, created, id);\n",
"create table issueMedia (id text primary key, created real not null, doc text not null) without rowid;\n",
key!("issueMedia", "issueId"),
key!("issueMedia", "storageId"),
"create index issueMedia_by_issueId on issueMedia (ix_issueId_t, ix_issueId_v, created, id);\n",
"create index issueMedia_by_storageId on issueMedia (ix_storageId_t, ix_storageId_v, created, id);\n",
) }], indexes: &[
Index::new(Table::Sites, "by_projectId", &["projectId"]),
Index::new(Table::SiteConnections, "by_tokenHash", &["tokenHash"]),
Index::new(Table::SiteConnections, "by_siteId_and_memberId", &["siteId", "memberId"]),
Index::new(Table::SiteConnections, "by_memberId", &["memberId"]),
Index::new(Table::Pins, "by_siteId_and_route", &["siteId", "route"]),
Index::new(Table::Pins, "by_issueId", &["issueId"]),
Index::new(Table::IssueMedia, "by_issueId", &["issueId"]),
Index::new(Table::IssueMedia, "by_storageId", &["storageId"]),
] };
