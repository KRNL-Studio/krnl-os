//! The shared table of blocks (hub/shared/uiBlocks.json): what fields each block has, and what each one is. The
//! renderer's checks (schema.ts), the core's (ui_spec.rs) and the guide agents read all follow it, so a new field is
//! written once.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use serde::Deserialize;
use serde_json::{Map, Value};

/// What a binding needs of its property. `Figure` is a number, unless the block only counts rows.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Fit {
    Any,
    Number,
    Date,
    Groupable,
    /// What a chart can be split by: that, and the rows of another table they are linked to.
    Splits,
    Text,
    Figure,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Is {
    Text,
    Id,
    Slug,
    Database,
    Property,
    Properties,
    One,
    Yes,
    True,
    Whole,
    Number,
    Colour,
    Drawing,
    Time,
    Filter,
    Sort,
    Action,
    /// What a button writes, by property.
    Values,
    Bindings,
    Blocks,
    Tabs,
    Part,
    Parts,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Must {
    Always(bool),
    /// Needed unless another field is there (null) or has this value.
    Unless {
        unless: BTreeMap<String, Option<String>>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Of {
    Named(String),
    These(Vec<Value>),
}

#[derive(Debug, Deserialize)]
pub(crate) struct Field {
    pub name: String,
    pub is: Is,
    must: Option<Must>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub above: Option<f64>,
    of: Option<Of>,
    pub fit: Option<Fit>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Shape {
    #[serde(default)]
    pub word: String,
    pub fields: Vec<Field>,
}

#[derive(Debug, Deserialize)]
struct Table {
    lists: BTreeMap<String, Vec<Value>>,
    parts: BTreeMap<String, Shape>,
    blocks: BTreeMap<String, Shape>,
}

static TABLE: LazyLock<Table> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../../hub/shared/uiBlocks.json")).expect("the table of blocks reads")
});

/// The names of the drawings an app can have.
pub(crate) static DRAWINGS: LazyLock<Vec<String>> = LazyLock::new(|| {
    let named: Map<String, Value> =
        serde_json::from_str(include_str!("../../../../../hub/shared/uiDrawings.json")).expect("the drawings read");
    named.keys().cloned().collect()
});

/// A block's shape by its type.
pub(crate) fn block(ty: &str) -> Option<&'static Shape> {
    TABLE.blocks.get(ty)
}

/// A part of a block by its name.
pub(crate) fn part(name: &str) -> &'static Shape {
    &TABLE.parts[name]
}

#[cfg(test)]
pub(crate) fn block_names() -> impl Iterator<Item = &'static str> {
    TABLE.blocks.keys().map(String::as_str)
}
#[cfg(test)]
pub(crate) fn part_names() -> impl Iterator<Item = &'static str> {
    TABLE.parts.keys().map(String::as_str)
}

impl Field {
    /// Whether this field has to be there, given the others.
    pub(crate) fn needed(&self, value: &Map<String, Value>) -> bool {
        match &self.must {
            None => false,
            Some(Must::Always(yes)) => *yes,
            Some(Must::Unless { unless }) => !unless.iter().any(|(key, is)| match is {
                None => value.contains_key(key),
                Some(is) => value.get(key).and_then(Value::as_str) == Some(is),
            }),
        }
    }

    /// What a `one` can be.
    pub(crate) fn choices(&self) -> &[Value] {
        match &self.of {
            Some(Of::These(list)) => list,
            Some(Of::Named(name)) => &TABLE.lists[name],
            None => &[],
        }
    }

    /// Whether what it can be is one of the lists many fields share.
    pub(crate) fn is_listed(&self) -> bool {
        self.is == Is::One && matches!(self.of, Some(Of::Named(_)))
    }

    /// Whether it is never needed. One that depends on the others is told as needed.
    pub(crate) fn may_be_left_out(&self) -> bool {
        matches!(self.must, None | Some(Must::Always(false)))
    }

    /// The name of the part a `part` or `parts` field holds.
    pub(crate) fn shape_name(&self) -> &str {
        match &self.of {
            Some(Of::Named(name)) => name,
            _ => unreachable!("a part is named in the table"),
        }
    }

    /// The part a `part` or `parts` field holds.
    pub(crate) fn shape(&self) -> &'static Shape {
        part(self.shape_name())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An agent's names are looked up by how a field ends (agent_api/page_spec.rs).
    #[test]
    fn a_field_that_names_a_property_says_so_in_its_name() {
        for shape in TABLE.blocks.values().chain(TABLE.parts.values()) {
            for field in &shape.fields {
                assert_eq!(field.name.ends_with("ropertyId"), field.is == Is::Property, "{}", field.name);
                assert_eq!(field.name.ends_with("ropertyIds"), field.is == Is::Properties, "{}", field.name);
                assert_eq!(field.name == "databaseId", field.is == Is::Database, "{}", field.name);
                if matches!(field.is, Is::Part | Is::Parts) {
                    assert!(!field.shape().word.is_empty(), "{}", field.name);
                }
                if field.is == Is::One {
                    assert!(!field.choices().is_empty(), "{}", field.name);
                }
            }
        }
    }

    #[test]
    fn the_lists_are_the_ones_the_checks_know() {
        let words = |name: &str| TABLE.lists[name].iter().filter_map(Value::as_str).collect::<Vec<_>>();
        assert_eq!(words("aggregations"), super::super::ui_spec::AGGREGATIONS);
        assert_eq!(words("formats"), super::super::ui_spec::VALUE_FORMATS);
    }
}
