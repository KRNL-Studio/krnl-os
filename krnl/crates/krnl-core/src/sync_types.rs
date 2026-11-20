//! Native device sync v2 contracts. Changing a serialized shape or identity requires a new version.

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{id::is_id_of, Hlc, Table};

pub const FORMAT: u16 = 2;
pub const SYNC_ALPN_V2: &[u8] = b"krnl/sync/2";
pub const JOIN_ALPN_V2: &[u8] = b"krnl/join/2";
pub const PAIR_ALPN_V2: &[u8] = b"krnl/pair/2";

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
#[serde(deny_unknown_fields)]
pub struct Scope {
    pub workspace: TypedRowId,
    pub place: Place,
    pub feature: Feature,
    pub epoch: u64,
}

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
#[serde(deny_unknown_fields)]
pub struct ImportOrigin {
    pub archive_sha256: [u8; 32],
    pub importer_plan: u32,
}

/// Chosen once at the writing transaction and retained on replay or retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct TransactionId(pub [u8; 16]);

/// The creation of a row incarnation. Ordinary edits must carry the same origin.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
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

/// Changes address an entire ordinary field or an individual cell of databaseRows.values.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Field {
    Column(String),
    Cell(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Set { field: Field, value: Value },
    Clear { field: Field },
    Delete,
}

/// The declaration order is merge precedence, least to greatest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteKind {
    Baseline,
    User,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Operation {
    #[serde(with = "clock")]
    pub hlc: Hlc,
    pub kind: WriteKind,
    pub change: Change,
}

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
#[serde(deny_unknown_fields)]
pub struct Placement {
    pub before: Option<Scope>,
    pub after: Option<Scope>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RowMutation {
    pub transaction: TransactionId,
    pub row: TypedRowId,
    pub origin: RowOrigin,
    pub placement: Placement,
    pub operations: Vec<Operation>,
}

/// Transport provenance, kept independently of the identity of the operations being carried.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchProvenance {
    pub scope: Scope,
    pub author: [u8; 32],
    pub sequence: u64,
    pub batch_hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApplyReceipt {
    pub batch: BatchProvenance,
    pub dirty_rows: Vec<TypedRowId>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ISSUE: &str = "k172tw8p8avjdc2405h7safvngsfa2ya";
    const CREATED: &str = r#"{"created":{"device":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"transaction":[1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1]}}"#;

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
        let wire = r#"{"hlc":[0,0,0],"kind":"baseline","change":{"set":{"field":{"cell":"x"},"value":{"a":0,"z":[{"a":1,"b":2}]}}}}"#;
        assert_eq!(serde_json::to_string(&op).unwrap(), wire);
        assert_eq!(serde_json::from_str::<Operation>(wire).unwrap(), op);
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
    fn golden_scope_and_import_origin() {
        let workspace = "m5700000000000000000000000001vwg";
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, workspace.into()).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 4,
        };
        let wire = format!(
            r#"{{"workspace":{{"table":10017,"id":"{workspace}"}},"place":"workspace","feature":"docs","epoch":4}}"#
        );
        assert_eq!(serde_json::to_string(&scope).unwrap(), wire);
        assert_eq!(serde_json::from_str::<Scope>(&wire).unwrap(), scope);
        assert!(scope < Scope { epoch: 5, ..scope.clone() });
        let placement = Placement { before: None, after: Some(scope.clone()) };
        let placement_wire = format!(r#"{{"before":null,"after":{wire}}}"#);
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
                r#"{{"batch":{{"scope":{scope},"author":{author},"sequence":8,"batch_hash":{hash}}},"#,
                r#""dirty_rows":[{{"table":10008,"id":"{issue}"}}]}}"#,
            ),
            scope = wire,
            author = AUTHOR,
            hash = HASH,
            issue = ISSUE
        );
        assert_eq!(serde_json::to_string(&receipt).unwrap(), receipt_wire);
        assert_eq!(serde_json::from_str::<ApplyReceipt>(&receipt_wire).unwrap(), receipt);

        let origin = ImportOrigin { archive_sha256: [2; 32], importer_plan: 3 };
        let wire =
            r#"{"archive_sha256":[2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2],"importer_plan":3}"#;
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
