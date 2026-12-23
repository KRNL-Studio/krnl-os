//! A private choice and library per account, a default and what is on offer per workspace, and their pictures.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "appearance/001-tables",
        sql: concat!(
            "create table appearancePreferences (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("appearancePreferences", "userId"),
            "create index appearancePreferences_by_userId on appearancePreferences (ix_userId_t, ix_userId_v, created, id);\n",
            "create unique index appearancePreferences_user on appearancePreferences (ix_userId_t, ix_userId_v);\n",
            "create table savedThemes (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("savedThemes", "userId"),
            key!("savedThemes", "themeId"),
            "create index savedThemes_by_userId_and_themeId on savedThemes (ix_userId_t, ix_userId_v, ix_themeId_t, ix_themeId_v, created, id);\n",
            "create unique index savedThemes_user_theme on savedThemes (ix_userId_t, ix_userId_v, ix_themeId_t, ix_themeId_v);\n",
            "create table workspaceAppearance (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("workspaceAppearance", "workspaceId"),
            "create index workspaceAppearance_by_workspaceId on workspaceAppearance (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create unique index workspaceAppearance_workspace on workspaceAppearance (ix_workspaceId_t, ix_workspaceId_v);\n",
        ),
    }, Migration {
        name: "appearance/002-made-themes",
        sql: concat!(
            "create table themePictures (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("themePictures", "userId"),
            key!("themePictures", "workspaceId"),
            key!("themePictures", "storageId"),
            "create index themePictures_by_userId on themePictures (ix_userId_t, ix_userId_v, created, id);\n",
            "create index themePictures_by_workspaceId on themePictures (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index themePictures_by_storageId on themePictures (ix_storageId_t, ix_storageId_v, created, id);\n",
            "create table workspaceThemes (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("workspaceThemes", "workspaceId"),
            key!("workspaceThemes", "themeId"),
            "create index workspaceThemes_by_workspaceId_and_themeId on workspaceThemes (ix_workspaceId_t, ix_workspaceId_v, ix_themeId_t, ix_themeId_v, created, id);\n",
            "create unique index workspaceThemes_workspace_theme on workspaceThemes (ix_workspaceId_t, ix_workspaceId_v, ix_themeId_t, ix_themeId_v);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::AppearancePreferences, "by_userId", &["userId"]),
        Index::new(Table::SavedThemes, "by_userId_and_themeId", &["userId","themeId"]),
        Index::new(Table::ThemePictures, "by_storageId", &["storageId"]),
        Index::new(Table::ThemePictures, "by_userId", &["userId"]),
        Index::new(Table::ThemePictures, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::WorkspaceAppearance, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::WorkspaceThemes, "by_workspaceId_and_themeId", &["workspaceId", "themeId"]),
    ],
};
