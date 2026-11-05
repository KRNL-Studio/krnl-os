//! Arguments as Convex validators check them, before the function runs. Any failure is a
//! `BadArgs`, which `/api/rpc` answers as today's backend does: "Server Error", with no
//! `errorData`.
//!
//! Each function's arguments are a struct with `deny_unknown_fields` (`v.object` takes no field it
//! does not name), and each field takes one of these forms:
//!
//! | Validator | Field |
//! |---|---|
//! | `v.string()`, `v.number()`, ... | `T` |
//! | `v.optional(x)` | `#[serde(default, deserialize_with = "optional")] Option<T>` |
//! | `v.union(x, v.null())` | `#[serde(deserialize_with = "required")] Option<T>` |
//! | `v.optional(v.union(x, v.null()))`, null meaning "clear it" | `#[serde(default, deserialize_with = "nullable")] Option<Option<T>>` |
//! | `v.id(table)` | a `String`, then `id_arg` |

use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::Value;

/// The arguments, as the function declares them. They are always an object: serde would also read
/// a struct from an array, which no validator takes.
pub fn args<T: DeserializeOwned>(v: Value) -> AppResult<T> {
    if !v.is_object() {
        return Err(AppError::BadArgs(format!("arguments must be an object, not {v}")));
    }
    Ok(serde_json::from_value(v)?)
}

/// `args: {}`: nothing, and no field either.
pub fn no_args(v: Value) -> AppResult<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Nothing {}
    let Nothing {} = args(v)?;
    Ok(())
}

/// An id argument of the table its validator names (`v.id(table)`).
pub fn id_arg(id: &str, table: Table, field: &str) -> AppResult<()> {
    if is_id_of(id, table) {
        Ok(())
    } else {
        Err(AppError::BadArgs(format!("{field} is not an id of {}", table.name())))
    }
}

/// `v.optional(x)`: the field may be left out, but null is refused, as is anything of the wrong type.
pub fn optional<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// `v.union(x, v.null())`: the field must be given, if only as null. Without this, serde reads a
/// missing `Option` field as None.
pub fn required<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(d)
}

/// `v.optional(v.union(x, v.null()))` where null means "clear it": left out (None), cleared
/// (Some(None)) or set.
pub fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Deserialize, Debug)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Shape {
        name: String,
        #[serde(default, deserialize_with = "optional")]
        limit: Option<f64>,
        #[serde(deserialize_with = "required")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "nullable")]
        due_date: Option<Option<String>>,
    }

    fn shape(v: Value) -> AppResult<Shape> {
        args(v)
    }

    #[test]
    fn each_form_takes_what_its_validator_takes() {
        let s = shape(json!({ "name": "a", "cursor": null })).unwrap();
        assert_eq!((s.name.as_str(), s.limit, s.cursor, s.due_date), ("a", None, None, None));
        let s = shape(json!({ "name": "a", "limit": 2, "cursor": "c", "dueDate": null })).unwrap();
        assert_eq!((s.limit, s.cursor.as_deref(), s.due_date), (Some(2.0), Some("c"), Some(None)));
        assert_eq!(
            shape(json!({ "name": "a", "cursor": null, "dueDate": "2026-11-05" })).unwrap().due_date,
            Some(Some("2026-11-05".into()))
        );
    }

    #[test]
    fn each_form_refuses_what_its_validator_refuses() {
        for bad in [
            json!({ "name": "a" }),
            json!({ "name": "a", "cursor": null, "limit": null }),
            json!({ "name": "a", "cursor": null, "limit": "2" }),
            json!({ "name": "a", "cursor": null, "extra": 1 }),
            json!({ "cursor": null }),
            json!(["a", null, null, null]),
            json!(null),
        ] {
            assert!(matches!(shape(bad.clone()), Err(AppError::BadArgs(_))), "{bad}");
        }
        assert!(no_args(json!({})).is_ok());
        assert!(no_args(json!({ "x": 1 })).is_err());
        assert!(no_args(json!([])).is_err());
        assert!(id_arg(&krnl_core::new_id(Table::Channels), Table::Channels, "channelId").is_ok());
        assert!(matches!(
            id_arg(&krnl_core::new_id(Table::Projects), Table::Channels, "channelId"),
            Err(AppError::BadArgs(_))
        ));
    }
}
