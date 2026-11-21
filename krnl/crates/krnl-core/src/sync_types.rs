//! Native device sync v2 contracts. Changing a serialized shape or identity requires a new version.

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::{id::is_id_of, Hlc, Table};

pub const FORMAT: u16 = 2;
pub const SYNC_ALPN_V2: &[u8] = b"krnl/sync/2";
pub const JOIN_ALPN_V2: &[u8] = b"krnl/join/2";
pub const PAIR_ALPN_V2: &[u8] = b"krnl/pair/2";

/// The tag is checked before decoding the record's data.
struct V2;

impl Serialize for V2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        FORMAT.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for V2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let format = u16::deserialize(deserializer)?;
        if format == FORMAT {
            Ok(Self)
        } else {
            Err(serde::de::Error::custom(format!("unsupported sync format {format}")))
        }
    }
}

// Keep the version at the encoding boundary and leave the domain types usable as ordinary
// Rust values. Each standalone record uses [format, data], including when embedded in another.
macro_rules! versioned {
    ($record:ident, $remote:literal) => {
        impl Serialize for $record {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                #[derive(Serialize)]
                struct Wire<'a>(V2, #[serde(with = $remote)] &'a $record);
                Wire(V2, self).serialize(serializer)
            }
        }

        impl<'de> Deserialize<'de> for $record {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                #[derive(Deserialize)]
                struct Wire(V2, #[serde(with = $remote)] $record);
                Ok(Wire::deserialize(deserializer)?.1)
            }
        }
    };
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "RowId")]
pub struct TypedRowId {
    table: u32,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RowId {
    table: u32,
    id: String,
}

impl TryFrom<RowId> for TypedRowId {
    type Error = anyhow::Error;

    fn try_from(row: RowId) -> Result<Self> {
        Self::new(Table::from_number(row.table).context("unknown sync table")?, row.id)
    }
}

impl TypedRowId {
    pub fn new(table: Table, id: String) -> Result<Self> {
        ensure!(is_id_of(&id, table), "sync row ID does not belong to {}", table.name());
        Ok(Self { table: table.number(), id })
    }

    pub fn table(&self) -> Table {
        Table::from_number(self.table).expect("validated sync table")
    }

    pub fn id(&self) -> &str {
        &self.id
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Place {
    Workspace,
    Project(TypedRowId),
    RestrictedFolder(TypedRowId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Workspace,
    Chat,
    Issues,
    Docs,
    Boards,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct Scope {
    pub workspace: TypedRowId,
    pub place: Place,
    pub feature: Feature,
    pub epoch: u64,
}

versioned!(Scope, "Scope");

impl Scope {
    /// Check the address shape. Admission must separately verify placement and the epoch's grant.
    pub fn validate(&self) -> Result<()> {
        ensure!(self.workspace.table() == Table::Workspaces, "invalid sync workspace");
        match &self.place {
            Place::Workspace => {}
            Place::Project(row) => ensure!(row.table() == Table::Projects, "invalid sync project"),
            Place::RestrictedFolder(row) => ensure!(row.table() == Table::Folders, "invalid sync folder"),
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct ImportOrigin {
    pub archive_sha256: [u8; 32],
    pub importer_plan: u32,
}

versioned!(ImportOrigin, "ImportOrigin");

/// Chosen once at the writing transaction and retained on replay or retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct TransactionId(pub [u8; 16]);

/// The creation of a row incarnation. Ordinary edits must carry the same origin.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(remote = "Self", rename_all = "snake_case", deny_unknown_fields)]
pub enum RowOrigin {
    Created {
        device: [u8; 32],
        transaction: TransactionId,
    },
    Imported(ImportOrigin),
    /// Published by the authority's baseline manifest for a pre-v2 native row.
    LegacyBaseline {
        manifest: [u8; 32],
    },
}

versioned!(RowOrigin, "RowOrigin");

/// Changes address an ordinary field, a cell, or the presence of databaseRows.values.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Field {
    Column(String),
    Cell(String),
    ValuesPresent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Set {
        field: Field,
        #[serde(deserialize_with = "unique_value")]
        value: Value,
    },
    Clear {
        field: Field,
    },
    Delete,
}

/// Read a change value directly from the decoder so no object can silently discard a key.
fn unique_value<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Value, D::Error> {
    use serde::de::{Error, MapAccess, SeqAccess, Visitor};

    #[derive(Deserialize)]
    struct Unique(#[serde(deserialize_with = "unique_value")] Value);

    struct UniqueValue;

    impl<'de> Visitor<'de> for UniqueValue {
        type Value = Value;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("JSON with unique object keys")
        }

        fn visit_unit<E: Error>(self) -> Result<Value, E> {
            Ok(Value::Null)
        }

        fn visit_bool<E: Error>(self, value: bool) -> Result<Value, E> {
            Ok(Value::from(value))
        }

        fn visit_i64<E: Error>(self, value: i64) -> Result<Value, E> {
            Ok(Value::from(value))
        }

        fn visit_u64<E: Error>(self, value: u64) -> Result<Value, E> {
            Ok(Value::from(value))
        }

        fn visit_f64<E: Error>(self, value: f64) -> Result<Value, E> {
            serde_json::Number::from_f64(value).map(Value::Number).ok_or_else(|| E::custom("nonfinite sync number"))
        }

        fn visit_str<E: Error>(self, value: &str) -> Result<Value, E> {
            Ok(Value::from(value))
        }

        fn visit_string<E: Error>(self, value: String) -> Result<Value, E> {
            Ok(Value::from(value))
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
            let mut values = Vec::new();
            while let Some(Unique(value)) = seq.next_element()? {
                values.push(value);
            }
            Ok(Value::Array(values))
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
            let mut fields = serde_json::Map::new();
            while let Some(key) = map.next_key::<String>()? {
                if fields.contains_key(&key) {
                    return Err(A::Error::custom("duplicate sync object key"));
                }
                let Unique(value) = map.next_value()?;
                fields.insert(key, value);
            }
            Ok(Value::Object(fields))
        }
    }

    deserializer.deserialize_any(UniqueValue)
}

/// The declaration order is merge precedence, least to greatest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteKind {
    Baseline,
    User,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct Operation {
    #[serde(with = "clock")]
    pub hlc: Hlc,
    pub kind: WriteKind,
    pub change: Change,
}

versioned!(Operation, "Operation");

impl Operation {
    /// Baselines use one fixed stamp. Import scan order and promotion time do not affect identity.
    pub const BASELINE_CLOCK: Hlc = Hlc { millis: 0, counter: 0, device: 0 };

    pub fn id(&self, origin: &RowOrigin, row: &TypedRowId) -> OperationId {
        let mut canonical = serde_json::to_value((
            FORMAT,
            origin,
            (self.hlc.millis, self.hlc.counter, self.hlc.device),
            row.table,
            &row.id,
            self.kind,
            &self.change,
        ))
        .expect("sync identity is JSON");
        canonical.sort_all_objects();
        OperationId(serde_json::to_vec(&canonical).expect("sync identity is JSON"))
    }

    /// Decode a canonical key kept in the local journal, recovering the operation it identifies.
    pub fn from_id(bytes: &[u8]) -> Result<(RowOrigin, TypedRowId, Self)> {
        type Identity = (u16, RowOrigin, (u64, u32, u64), u32, String, WriteKind, Change);
        let (format, origin, (millis, counter, device), table, id, kind, change): Identity =
            serde_json::from_slice(bytes)?;
        ensure!(format == FORMAT, "unsupported sync operation identity format {format}");
        let row = TypedRowId::try_from(RowId { table, id })?;
        let operation = Self { hlc: Hlc { millis, counter, device }, kind, change };
        ensure!(operation.id(&origin, &row).as_bytes() == bytes, "noncanonical sync operation identity");
        Ok((origin, row, operation))
    }
}

/// The canonical tuple itself, ordered bytewise. It is private change data, just like the value
/// it identifies. Batch position, transaction and placement do not participate in its identity.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OperationId(Vec<u8>);

impl OperationId {
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

mod clock {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    use crate::Hlc;

    pub(super) fn serialize<S: Serializer>(hlc: &Hlc, serializer: S) -> Result<S::Ok, S::Error> {
        (hlc.millis, hlc.counter, hlc.device).serialize(serializer)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Hlc, D::Error> {
        let (millis, counter, device) = Deserialize::deserialize(deserializer)?;
        Ok(Hlc { millis, counter, device })
    }
}

/// Claimed placement of a complete row mutation. The receiver resolves both sides independently.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct Placement {
    #[serde(deserialize_with = "nullable_scope")]
    pub before: Option<Scope>,
    #[serde(deserialize_with = "nullable_scope")]
    pub after: Option<Scope>,
}

versioned!(Placement, "placement_wire");

mod placement_wire {
    use serde::de::{value::MapAccessDeserializer, MapAccess, Visitor};

    use super::*;

    pub(super) fn serialize<S: Serializer>(placement: &Placement, serializer: S) -> Result<S::Ok, S::Error> {
        Placement::serialize(placement, serializer)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Placement, D::Error> {
        struct PlacementMap;

        impl<'de> Visitor<'de> for PlacementMap {
            type Value = Placement;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a placement object with before and after")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Placement, A::Error> {
                Placement::deserialize(MapAccessDeserializer::new(map))
            }
        }

        deserializer.deserialize_map(PlacementMap)
    }
}

fn nullable_scope<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Scope>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct RowMutation {
    pub transaction: TransactionId,
    pub row: TypedRowId,
    pub origin: RowOrigin,
    pub placement: Placement,
    pub operations: Vec<Operation>,
}

versioned!(RowMutation, "RowMutation");

/// Transport provenance, kept independently of the identity of the operations being carried.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct BatchProvenance {
    pub scope: Scope,
    pub author: [u8; 32],
    pub sequence: u64,
    pub batch_hash: [u8; 32],
}

versioned!(BatchProvenance, "BatchProvenance");

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(remote = "Self", deny_unknown_fields)]
pub struct ApplyReceipt {
    pub batch: BatchProvenance,
    pub dirty_rows: Vec<TypedRowId>,
}

versioned!(ApplyReceipt, "ApplyReceipt");

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ISSUE: &str = "k172tw8p8avjdc2405h7safvngsfa2ya";
    const CREATED: &str = r#"[2,{"created":{"device":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"transaction":[1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1]}}]"#;

    fn id(change: Change) -> String {
        let row = TypedRowId::new(Table::Issues, ISSUE.into()).unwrap();
        let origin = RowOrigin::Created { device: [0; 32], transaction: TransactionId([1; 16]) };
        let hlc = Hlc { millis: 42, counter: 7, device: 9 };
        let op = Operation { hlc, kind: WriteKind::User, change };
        String::from_utf8(op.id(&origin, &row).0).unwrap()
    }

    #[test]
    fn golden_operation_ids_pin_null_removal_and_order() {
        let field = Field::Column("note".into());
        let null = id(Change::Set { field: field.clone(), value: Value::Null });
        let clear = id(Change::Clear { field });
        let delete = id(Change::Delete);
        let prefix = format!(r#"[2,{CREATED},[42,7,9],10008,"{ISSUE}","user","#);
        assert_eq!(null, format!(r#"{prefix}{{"set":{{"field":{{"column":"note"}},"value":null}}}}]"#));
        assert_eq!(clear, format!(r#"{prefix}{{"clear":{{"field":{{"column":"note"}}}}}}]"#));
        assert_eq!(delete, format!(r#"{prefix}"delete"]"#));
        assert!(delete < clear && clear < null);
        assert!(WriteKind::Baseline < WriteKind::User);
    }

    #[test]
    fn golden_nested_values_and_wire_operation() {
        let change = Change::Set { field: Field::Cell("x".into()), value: json!({"z": [{"b": 2, "a": 1}], "a": 0}) };
        assert!(id(change.clone()).ends_with(r#",{"set":{"field":{"cell":"x"},"value":{"a":0,"z":[{"a":1,"b":2}]}}}]"#));
        let op = Operation { hlc: Operation::BASELINE_CLOCK, kind: WriteKind::Baseline, change };
        let wire = r#"[2,{"hlc":[0,0,0],"kind":"baseline","change":{"set":{"field":{"cell":"x"},"value":{"a":0,"z":[{"a":1,"b":2}]}}}}]"#;
        assert_eq!(serde_json::to_string(&op).unwrap(), wire);
        assert_eq!(serde_json::from_str::<Operation>(wire).unwrap(), op);
    }

    #[test]
    fn golden_values_presence_has_its_own_operation_identity() {
        let change = Change::Set { field: Field::ValuesPresent, value: json!(false) };
        let op = Operation { hlc: Operation::BASELINE_CLOCK, kind: WriteKind::Baseline, change: change.clone() };
        let wire = r#"[2,{"hlc":[0,0,0],"kind":"baseline","change":{"set":{"field":"values_present","value":false}}}]"#;
        assert_eq!(serde_json::to_string(&op).unwrap(), wire);
        assert_eq!(serde_json::from_str::<Operation>(wire).unwrap(), op);
        assert!(id(change).ends_with(r#",{"set":{"field":"values_present","value":false}}]"#));
    }

    #[test]
    fn deserialization_checks_table_and_scope_validation_checks_place() {
        let typed = format!(r#"{{"table":10008,"id":"{ISSUE}"}}"#);
        let row: TypedRowId = serde_json::from_str(&typed).unwrap();
        assert_eq!(serde_json::to_string(&row).unwrap(), typed);
        assert!(serde_json::from_str::<TypedRowId>(&typed.replace("10008", "10016")).is_err());
        let workspace = TypedRowId::new(Table::Workspaces, crate::new_id(Table::Workspaces)).unwrap();
        let mut scope = Scope { workspace, place: Place::Workspace, feature: Feature::Issues, epoch: 4 };
        assert!(scope.validate().is_ok());
        scope.place = Place::Project(row);
        assert!(scope.validate().is_err());
    }

    #[test]
    fn wire_rejects_duplicate_values_and_omitted_placement_sides() {
        for value in [r#"{"x":1,"x":2}"#, r#"{"outer":[{"x":1,"\u0078":2}]}"#] {
            let wire = format!(
                r#"[2,{{"hlc":[0,0,0],"kind":"baseline","change":{{"set":{{"field":{{"cell":"x"}},"value":{value}}}}}}}]"#
            );
            let error = serde_json::from_str::<Operation>(&wire).unwrap_err();
            assert!(error.to_string().contains("duplicate sync object key"), "{error}");
        }
        for body in
            [r#"{"before":null}"#, r#"{"after":null}"#, r#"{"before":null,"before":null,"after":null}"#, "[null,null]"]
        {
            assert!(serde_json::from_str::<Placement>(&format!("[2,{body}]")).is_err());
        }
        let placement: Placement = serde_json::from_str(r#"[2,{"before":null,"after":null}]"#).unwrap();
        assert_eq!(placement, Placement { before: None, after: None });
    }

    #[test]
    fn golden_row_mutation_and_unknown_required_versions() {
        let mutation = RowMutation {
            transaction: TransactionId([1; 16]),
            row: TypedRowId::new(Table::Issues, ISSUE.into()).unwrap(),
            origin: RowOrigin::Created { device: [0; 32], transaction: TransactionId([1; 16]) },
            placement: Placement { before: None, after: None },
            operations: vec![Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Delete,
            }],
        };
        let wire = format!(
            concat!(
                r#"[2,{{"transaction":[1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1],"row":{{"table":10008,"id":"{}"}},"#,
                r#""origin":{},"placement":[2,{{"before":null,"after":null}}],"#,
                r#""operations":[[2,{{"hlc":[0,0,0],"kind":"baseline","change":"delete"}}]]}}]"#
            ),
            ISSUE, CREATED,
        );
        assert_eq!(serde_json::to_string(&mutation).unwrap(), wire);
        assert_eq!(serde_json::from_str::<RowMutation>(&wire).unwrap(), mutation);
        for future in [wire.replacen("[2,", "[3,", 1), wire.replace(r#""placement":[2,"#, r#""placement":[3,"#)] {
            let error = serde_json::from_str::<RowMutation>(&future).unwrap_err();
            assert!(error.to_string().contains("unsupported sync format 3"));
        }
        assert!(serde_json::from_str::<RowMutation>(&wire[3..wire.len() - 1]).is_err());
        assert!(Operation::from_id(id(Change::Delete).replacen("[2,", "[3,", 1).as_bytes())
            .unwrap_err()
            .to_string()
            .contains("unsupported sync operation identity format 3"));
    }

    #[test]
    fn golden_scope_and_import_origin() {
        let workspace = "m5700000000000000000000000001vwg";
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, workspace.into()).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 4,
        };
        let wire = format!(
            r#"[2,{{"workspace":{{"table":10017,"id":"{workspace}"}},"place":"workspace","feature":"docs","epoch":4}}]"#
        );
        assert_eq!(serde_json::to_string(&scope).unwrap(), wire);
        assert_eq!(serde_json::from_str::<Scope>(&wire).unwrap(), scope);
        assert!(scope < Scope { epoch: 5, ..scope.clone() });
        let placement = Placement { before: None, after: Some(scope.clone()) };
        let placement_wire = format!(r#"[2,{{"before":null,"after":{wire}}}]"#);
        assert_eq!(serde_json::to_string(&placement).unwrap(), placement_wire);
        assert_eq!(serde_json::from_str::<Placement>(&placement_wire).unwrap(), placement);

        let receipt = ApplyReceipt {
            batch: BatchProvenance { scope, author: [6; 32], sequence: 8, batch_hash: [7; 32] },
            dirty_rows: vec![TypedRowId::new(Table::Issues, ISSUE.into()).unwrap()],
        };
        const AUTHOR: &str = "[6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6,6]";
        const HASH: &str = "[7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7,7]";
        let receipt_wire = format!(
            concat!(
                r#"[2,{{"batch":[2,{{"scope":{scope},"author":{author},"sequence":8,"batch_hash":{hash}}}],"#,
                r#""dirty_rows":[{{"table":10008,"id":"{issue}"}}]}}]"#,
            ),
            scope = wire,
            author = AUTHOR,
            hash = HASH,
            issue = ISSUE
        );
        assert_eq!(serde_json::to_string(&receipt).unwrap(), receipt_wire);
        assert_eq!(serde_json::from_str::<ApplyReceipt>(&receipt_wire).unwrap(), receipt);
        let future_receipt = receipt_wire.replacen("[2,", "[3,", 1);
        assert!(serde_json::from_str::<ApplyReceipt>(&future_receipt)
            .unwrap_err()
            .to_string()
            .contains("unsupported sync format 3"));

        let origin = ImportOrigin { archive_sha256: [2; 32], importer_plan: 3 };
        let wire = r#"[2,{"archive_sha256":[2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2],"importer_plan":3}]"#;
        assert_eq!(serde_json::to_string(&origin).unwrap(), wire);
        assert_eq!(serde_json::from_str::<ImportOrigin>(wire).unwrap(), origin);
        let row = TypedRowId::new(Table::Issues, ISSUE.into()).unwrap();
        let op = Operation { hlc: Operation::BASELINE_CLOCK, kind: WriteKind::Baseline, change: Change::Delete };
        let key = op.id(&RowOrigin::Imported(origin.clone()), &row);
        assert_eq!(
            Operation::from_id(key.as_bytes()).unwrap(),
            (RowOrigin::Imported(origin.clone()), row.clone(), op.clone())
        );
        assert_ne!(key, op.id(&RowOrigin::Imported(ImportOrigin { importer_plan: 4, ..origin }), &row),);
    }
}
