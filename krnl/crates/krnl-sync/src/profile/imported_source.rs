//! Scoped bootstrap for a profile that holds more than one locally imported workspace.

use anyhow::{ensure, Result};
use krnl_identity::RecoveryWords;
use krnl_store::import_provenance::workspace_origin;
use krnl_store::{rusqlite, Read};

use super::{no_other_workspace, Profile};

impl Profile {
    /// Start a scoped source without permitting the legacy transfer path to include its neighbors.
    pub fn create_imported_source(
        &self,
        name: &str,
        person: &str,
        device: &str,
        workspace: &str,
    ) -> Result<RecoveryWords> {
        self.create_workspace_checked(name, person, device, None, Some(workspace), true)
    }
}

pub(super) fn check_source_workspace(read: &Read<'_>, workspace: Option<&str>, scoped_import: bool) -> Result<()> {
    if !scoped_import {
        return no_other_workspace(read.conn(), workspace);
    }
    let mut statement = read.conn().prepare_cached("select id from workspaces order by id")?;
    let ids = statement.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    ensure!(
        workspace.is_some_and(|workspace| ids.iter().any(|id| id == workspace)),
        "imported source workspace is missing"
    );
    for id in ids {
        ensure!(workspace_origin(read, &id)?.is_some(), "workspace {id} has no verified archive");
    }
    Ok(())
}
