//! Only the server-used helper from hub/shared/databaseCsv.ts. File parsing belongs to the client.
use super::database_shared::{automatic, field, parse_cell, string};
use serde_json::{json, Map, Value};

// TS: hub/shared/databaseCsv.ts:65-88 (csvValues)
pub(super) fn csv_values(
    record: &[String],
    mapping: &[Option<&Value>],
    members: &[Value],
) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    for (i, property) in mapping.iter().enumerate() {
        let Some(p) = property.filter(|p| !automatic(field(p, "type"))) else { continue };
        let id = string(field(p, "id"));
        if out.contains_key(id) {
            return Err("Map each property to one column.".into());
        }
        let mut value = parse_cell(record.get(i).map(String::as_str).unwrap_or(""), p, &json!({}))?;
        if field(p, "type") == "person" {
            if let Some(values) = value.as_array_mut() {
                for v in values {
                    if let Some(member) = members.iter().find(|m| field(m, "id") == v).or_else(|| {
                        members.iter().find(|m| {
                            field(m, "name")
                                .as_str()
                                .is_some_and(|name| !name.is_empty() && name.to_lowercase() == string(v).to_lowercase())
                        })
                    }) {
                        *v = field(member, "id").clone();
                    }
                }
            }
        }
        out.insert(id.to_owned(), value);
    }
    Ok(out)
}
