//! `ui_guide`: all an agent has to read to make a good app from one sentence. What each block is for is written in
//! ui_guide.json; the fields it takes come from the shared table of blocks, so the guide cannot say one that is not
//! there or leave a new one out.

use std::fmt::Write as _;
use std::sync::LazyLock;

use serde::Deserialize;
use serde_json::{json, Value};

use super::ui_blocks::{block, part, Field, Fit, Is, Shape, DRAWINGS};
use super::ui_spec::{AGGREGATIONS, FILTER_OPS, VALUELESS_FILTER_OPS, VALUE_FORMATS};
use super::ui_templates::{dressed, latest_built_in};

#[derive(Deserialize)]
struct Words {
    start: Vec<String>,
    tables: Vec<String>,
    good: Vec<String>,
    spec: String,
    filter: String,
    /// What each is for, in the order they are told.
    blocks: Vec<(String, String)>,
    parts: Vec<(String, String)>,
    example: Value,
}

static WORDS: LazyLock<Words> =
    LazyLock::new(|| serde_json::from_str(include_str!("ui_guide.json")).expect("the guide reads"));

/// The guide, and the templates there are to learn from.
pub(crate) fn guide() -> Value {
    static GUIDE: LazyLock<Value> = LazyLock::new(|| {
        let templates: Vec<Value> = latest_built_in()
            .iter()
            .map(|t| json!({ "template": t["key"], "name": t["name"], "for": t["description"] }))
            .collect();
        json!({ "guide": written(&WORDS), "example": WORDS.example, "templates": templates })
    });
    GUIDE.clone()
}

/// One template in full, as an agent would write it: its tables and its page.
pub(crate) fn worked(name: &str) -> Option<Value> {
    let bundle = dressed(name)?;
    Some(json!({ "template": bundle["key"], "databases": bundle["databases"], "spec": bundle["pages"][0]["spec"] }))
}

fn written(w: &Words) -> String {
    let mut out = String::new();
    let mut points = |title: &str, lines: &[String]| {
        _ = writeln!(out, "# {title}");
        lines.iter().for_each(|l| _ = writeln!(out, "- {l}"));
        out.push('\n');
    };
    points("How to make an app", &w.start);
    points("The tables", &w.tables);
    points("What makes it good", &w.good);
    _ = writeln!(out, "# The page spec\n{}\n", w.spec);
    out.push_str(
        "# Blocks\nA field with ? may be left out. {name} is one of the parts below, [name] a list of them.\n",
    );
    for (name, about) in &w.blocks {
        told(&mut out, name, about, block(name).expect("a block of the table"));
    }
    out.push_str("\n# Parts\n");
    for (name, about) in &w.parts {
        told(&mut out, name, about, part(name));
    }
    let plain: Vec<_> = FILTER_OPS.iter().filter(|op| !VALUELESS_FILTER_OPS.contains(op)).copied().collect();
    _ = write!(
        out,
        "\n# Words\naggregation: {}. format: {}; left out, it is the column's own.\nfilter: {} op: {}; with no value: {}.\ndrawing: {}.\n",
        AGGREGATIONS.join(", "),
        VALUE_FORMATS.join(", "),
        w.filter,
        plain.join(", "),
        VALUELESS_FILTER_OPS.join(", "),
        DRAWINGS.join(", "),
    );
    out
}

fn told(out: &mut String, name: &str, about: &str, shape: &Shape) {
    let fields: Vec<String> = shape.fields.iter().map(field).collect();
    _ = writeln!(out, "{name}: {about}");
    if !fields.is_empty() {
        _ = writeln!(out, "  {}", fields.join(", "));
    }
}

/// A field in a few words: its name, whether it may be left out, and what goes in it when the name does not say.
fn field(f: &Field) -> String {
    let range = |least: f64| match (f.min.or(f.above), f.max) {
        (low, Some(high)) => format!(" {} to {high}", low.unwrap_or(least)),
        _ => String::new(),
    };
    let what = match f.is {
        Is::Property | Is::Properties => match f.fit {
            Some(Fit::Date) => " (a date)".into(),
            Some(Fit::Number | Fit::Figure) => " (a number)".into(),
            Some(Fit::Groupable) => " (a choice or a date)".into(),
            Some(Fit::Splits) => " (a choice, a date or a relation)".into(),
            Some(Fit::Text) => " (text)".into(),
            _ if f.is == Is::Properties => f.max.map_or(String::new(), |most| format!(" (up to {most})")),
            _ => String::new(),
        },
        // The two long lists are said once, at the end.
        Is::One if f.is_listed() => String::new(),
        Is::One => {
            let all: Vec<String> =
                f.choices().iter().map(|c| c.as_str().map_or_else(|| c.to_string(), str::to_owned)).collect();
            format!(" {}", all.join("|"))
        }
        Is::Yes | Is::True => " true".into(),
        Is::Blocks => " [block]".into(),
        Is::Tabs => " [{label, children}]".into(),
        Is::Whole => range(1.0),
        Is::Number => " number".into(),
        Is::Text => f.max.filter(|most| *most <= 40.0).map_or(String::new(), |most| format!(" (to {most} letters)")),
        Is::Part => format!(" {{{}}}", f.shape_name()),
        Is::Values => " {column: value}".into(),
        Is::Parts => format!(" [{}]{}", f.shape_name(), range(0.0)),
        _ => String::new(),
    };
    // An agent's page takes a format from the column (agent_api/page_spec.rs).
    let open = f.may_be_left_out() || f.name == "format";
    format!("{}{}{what}", f.name, if open { "?" } else { "" })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::ui_blocks::{block_names, part_names};

    #[test]
    fn the_guide_tells_of_every_block_part_field_and_word() {
        let named = |all: &[(String, String)]| {
            let mut names: Vec<String> = all.iter().map(|(name, _)| name.clone()).collect();
            names.sort();
            names
        };
        assert_eq!(named(&WORDS.blocks), block_names().collect::<Vec<_>>());
        assert_eq!(named(&WORDS.parts), part_names().collect::<Vec<_>>());
        let told = guide()["guide"].as_str().unwrap().to_owned();
        for (name, shape) in WORDS
            .blocks
            .iter()
            .map(|(n, _)| (n, block(n).unwrap()))
            .chain(WORDS.parts.iter().map(|(n, _)| (n, part(n))))
        {
            let at = told.find(&format!("\n{name}: ")).unwrap_or_else(|| panic!("{name} is not told"));
            let its: String = told[at + 1..].lines().take(2).collect();
            for f in &shape.fields {
                assert!(its.contains(&f.name), "{name} does not say {}", f.name);
            }
        }
        for word in FILTER_OPS.iter().copied().chain(DRAWINGS.iter().map(String::as_str)) {
            assert!(told.contains(word), "{word}");
        }
        // It is read whole before every app, so it stays short, and it is written as the rest of KRNL OS is.
        assert!(told.len() < 16_000, "{} characters", told.len());
        assert!(!told.contains('\u{2014}'));
    }

    #[test]
    fn a_field_says_what_goes_in_it() {
        let of = |name: &str, key: &str| {
            field(block(name).unwrap_or_else(|| part(name)).fields.iter().find(|f| f.name == key).unwrap())
        };
        assert_eq!(of("kpi_card", "title"), "title");
        assert_eq!(of("kpi_card", "propertyId"), "propertyId (a number)");
        assert_eq!(of("kpi_card", "aggregation"), "aggregation");
        assert_eq!(of("kpi_card", "format"), "format?");
        assert_eq!(of("kpi_card", "over"), "over? {over}");
        assert_eq!(of("chart_block", "chartType"), "chartType bar|line|donut|weeks|trend");
        assert_eq!(of("chart_block", "running"), "running? true");
        assert_eq!(of("grid", "children"), "children [block]");
        assert_eq!(of("tabs", "tabs"), "tabs [{label, children}]");
        assert_eq!(of("log_block", "entries"), "entries [entry] 1 to 12");
        assert_eq!(of("list_view", "propertyIds"), "propertyIds? (up to 6)");
        assert_eq!(of("over", "last"), "last? 1 to 400");
        assert_eq!(of("over", "propertyId"), "propertyId (a date)");
    }

    #[test]
    fn a_template_is_given_in_full_by_its_key() {
        let deals = worked("deals").unwrap();
        assert_eq!(deals["spec"]["title"], "Deals");
        assert!(deals["databases"].as_array().is_some_and(|d| !d.is_empty()));
        assert_eq!(worked("nothing"), None);
    }
}
