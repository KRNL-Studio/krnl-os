//! Version 3 adds an archive assertion to the same signed scope, claim and storage ID.

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{ImportOrigin, TypedRowId, FORMAT};
use krnl_identity::{Bootstrap, State};

use super::SignedBlobManifest;

/// A v2 reader rejects the new record through its strict manifest decoder.
pub(super) const IMPORTED_FORMAT: u16 = 3;

pub(super) fn format(origin: Option<&ImportOrigin>) -> u16 {
    if origin.is_some() {
        IMPORTED_FORMAT
    } else {
        FORMAT
    }
}

pub(super) fn origin(read: &krnl_store::Read<'_>, state: &State, storage: &TypedRowId) -> Result<Option<ImportOrigin>> {
    let Some(origin) = krnl_store::import_provenance::row_origin(read, storage)? else {
        return Ok(None);
    };
    let pin = state.controls.bootstrap.as_ref().context("signed workspace policy is unavailable")?;
    check_pin(&origin, pin)?;
    Ok(Some(origin))
}

pub(super) fn verify(manifest: &SignedBlobManifest, pin: &Bootstrap, past: &State) -> Result<()> {
    let Some(origin) = manifest.import_origin() else { return Ok(()) };
    check_pin(origin, pin)?;
    let controls = past.shared_controls().context("attachment authority frontier is unavailable")?;
    ensure!(
        controls.authority.is_some_and(|authority| authority.device == manifest.body.signer)
            && controls.bootstrap.as_ref() == Some(pin),
        "imported attachment was not attested by the pinned authority"
    );
    Ok(())
}

fn check_pin(origin: &ImportOrigin, pin: &Bootstrap) -> Result<()> {
    ensure!(
        pin.origin.as_ref().is_some_and(
            |import| import.archive_sha256 == origin.archive_sha256 && import.importer_plan == origin.importer_plan
        ),
        "attachment import differs from the signed workspace archive or importer plan"
    );
    Ok(())
}
