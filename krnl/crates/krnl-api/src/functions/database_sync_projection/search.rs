//! Build the local database search projection from admitted values and schema.

use krnl_core::{AppResult, Table};
use krnl_store::Write;
use serde_json::{json, Value};

use crate::functions::{database_values::search_text, fields};

pub(super) fn refresh(w: &Write<'_>, rows: &[String]) -> AppResult<()> {
    let empty = json!({});
    w.project_locally(|w| {
        for id in rows {
            let Some(row) = w.get(Table::DatabaseRows, id)? else { continue };
            let Some(database) = row.get("databaseId").and_then(Value::as_str) else { continue };
            let Some(database) = w.get(Table::Databases, database)? else { continue };
            let Some(properties) = database.get("properties").filter(|value| value.is_array()) else { continue };
            let values = row.get("values").filter(|value| value.is_object()).unwrap_or(&empty);
            let text = search_text(properties, values)?;
            if row.get("searchText").and_then(Value::as_str) != Some(text.as_str()) {
                w.patch(Table::DatabaseRows, id, fields(json!({"searchText": text})))?;
            }
        }
        Ok(())
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_core::sync_types::TypedRowId;

    #[test]
    fn sync_rebuilds_database_search_locally_from_cells_and_schema() {
        let world = crate::functions::world::World::new("rebuild-synced-row-search");
        world
            .app
            .store
            .write(|w| {
                let schema = json!([{"id":"title","type":"title"},{"id":"description","type":"text"}]);
                let database =
                    w.insert(Table::Databases, fields(json!({"workspaceId":world.ws,"properties":schema})))?;
                let id = w.insert(Table::DatabaseRows, fields(json!({
                "workspaceId":world.ws,"databaseId":database,"values":{"title":"Schedule","description":"Release"}
            })))?;
                let row = TypedRowId::new(Table::DatabaseRows, id)?;
                assert!(w.get(Table::DatabaseRows, row.id())?.unwrap().get("searchText").is_none());
                w.enable_sync_capture_v2([27; 32])?;
                let before = w.sync_outbox_v2(0, 100)?;
                super::super::refresh_dirty(w, &[(1, row.clone())])?;
                assert_eq!(w.get(Table::DatabaseRows, row.id())?.unwrap()["searchText"], "Schedule Release");
                w.project_locally(|w| w.patch(Table::Databases, &database, fields(json!({"properties":[schema[0]]}))))?;
                super::super::refresh_dirty(w, &[(2, TypedRowId::new(Table::Databases, database)?)])?;
                assert_eq!(w.get(Table::DatabaseRows, row.id())?.unwrap()["searchText"], "Schedule");
                assert_eq!(w.sync_outbox_v2(0, 100)?.len(), before.len());
                Ok(())
            })
            .unwrap();
    }
}
