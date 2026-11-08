//! Row templates, as databases.rs uses them. TS: hub/convex/databaseTemplates.ts.
//!
//! The core has no databaseTemplates or databaseForms table yet (a later unit of KOB-187 ports
//! databaseTemplates.ts and databaseForms.ts with them), so no database here has a template or a form: an export's
//! rows of them wait in importedRows. What databases.rs asks of a template is answered for that: a row takes none,
//! and a schema change has no presets to prune. A call that names a template, or a database that says it has a
//! default one, is unported rather than quietly made without it.

use krnl_core::{unported, AppResult};
use krnl_store::{Doc, Read, Write};
use serde_json::Value;

use super::js::truthy;
use crate::rpc::Ctx;

/// The template a new row starts from: none here (see the module's notes). `name` is the one a call names; "" asks
/// for none, as it does today. TS: databaseTemplates.ts:89 templateFor
pub(crate) fn template_for(_: &Ctx, _: &Read, _: &Doc, database: &Value, name: Option<&str>) -> AppResult<()> {
    match name {
        Some("") => Ok(()),
        Some(_) => unported!("databaseTemplates: a row from a named template"),
        None if truthy(database.get("defaultTemplateId")) => {
            unported!("databaseTemplates: a database's default template")
        }
        None => Ok(()),
    }
}

/// Runs after a schema change, in the same transaction, for the database's templates and public form defaults:
/// with neither table on the core there is nothing to prune. TS: databaseTemplates.ts:59 prunePresets
pub(crate) fn prune_presets(_: &Write, _: &Doc, _: &str, _: &Value) -> AppResult<()> {
    Ok(())
}
