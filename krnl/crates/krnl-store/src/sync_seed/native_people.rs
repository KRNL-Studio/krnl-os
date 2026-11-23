//! Portable display identities pinned by the native source. These rows do not bind credentials
//! or give devices access. A future participant must still join the signed membership graph.

use anyhow::{ensure, Result};
use krnl_core::{sync_types::TypedRowId, Table};

use super::BaselineManifestV2;

pub(super) const NATIVE_PEOPLE_FORMAT: u16 = 4;

impl BaselineManifestV2 {
    pub fn with_native_people(
        workspace: TypedRowId,
        pages: Vec<[u8; 32]>,
        native_users: Vec<TypedRowId>,
    ) -> Result<Self> {
        let manifest =
            Self { format: NATIVE_PEOPLE_FORMAT, workspace, import: None, pages, people: Vec::new(), native_users };
        manifest.validate()?;
        Ok(manifest)
    }

    pub fn native_people_format(&self) -> bool {
        self.format == NATIVE_PEOPLE_FORMAT
    }

    pub fn carries_native_user(&self, user: &TypedRowId) -> bool {
        self.native_users.binary_search(user).is_ok()
    }

    pub fn native_users(&self) -> &[TypedRowId] {
        &self.native_users
    }

    pub(super) fn validate_native_people(&self) -> Result<()> {
        if !self.native_people_format() {
            ensure!(self.native_users.is_empty(), "native users require a native people manifest");
            return Ok(());
        }
        ensure!(self.import.is_none() && self.people.is_empty(), "native display people cannot claim archive origins");
        ensure!(
            !self.native_users.is_empty()
                && self.native_users.windows(2).all(|pair| pair[0] < pair[1])
                && self.native_users.iter().all(|row| row.table() == Table::Users),
            "invalid native display user inventory"
        );
        Ok(())
    }
}
