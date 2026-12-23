//! The part of a theme its maker adds: `own` in hub/src/theme/made/own.ts, which checks the same rules in the browser.
//! hub/tests/fixtures/theme-own.json holds both to them.
//!
//! Someone may wear a theme a stranger made, so nothing here is taken as it comes. A drawing is only numbers, a
//! picture only a file this core stored, and styling a list of plain rules: each names a property from the table
//! below with a value of that property's own kind, within its limits. There is no free CSS in it, so there is
//! nothing that could load a file, run, hide a control or lie over one. `css` is the maker's own free text. It is
//! theirs alone, and `shared` refuses it.
use std::sync::LazyLock;

use krnl_core::id::is_id_of;
use krnl_core::Table;
use regex::Regex;
use serde_json::Value;

use super::super::js::js_len;

/// The most an `own` part takes as JSON, and what may be in it.
pub(super) const MAX_BYTES: usize = 64 * 1024;
const MAX_CSS: usize = 20_000;
const MAX_LINES: usize = 60;
const MAX_POINTS: usize = 1500;
/// Units from the centre of the drawing's sheet to its edge, and the longest all its lines may be together.
const HALF: f64 = 240.;
const MAX_LENGTH: f64 = 9000.;
const MAX_RULES: usize = 80;
const MAX_SETS: usize = 24;
const MAX_KEPT: usize = 200;

macro_rules! regex {
    ($($part:expr),+ $(,)?) => {{
        static MADE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&[$($part),+].concat()).unwrap());
        &*MADE
    }};
}

/// Every field is one of these, and each is as it should be.
fn only(v: &Value, check: impl Fn(&str, &Value) -> bool) -> bool {
    v.as_object().is_some_and(|m| m.iter().all(|(k, v)| check(k, v)))
}

/// Exactly these fields.
fn exactly(v: &Value, names: &[&str], check: impl Fn(&str, &Value) -> bool) -> bool {
    v.as_object().is_some_and(|m| m.len() == names.len() && names.iter().all(|n| m.contains_key(*n))) && only(v, check)
}

fn text_is(v: &Value, names: &[&str]) -> bool {
    v.as_str().is_some_and(|s| names.contains(&s))
}

fn whole(v: &Value, min: i64, max: i64) -> bool {
    v.as_i64().is_some_and(|n| (min..=max).contains(&n))
}

fn hex(v: &Value) -> bool {
    v.as_str().is_some_and(|s| regex!("^#[0-9a-f]{6}$").is_match(s))
}

fn made(v: &Value) -> bool {
    const SEEDS: [&str; 5] = ["ground", "paper", "ink", "action", "spark"];
    let role = regex!(r"^(frame|page)\.(surfaces|text|controls|actions|feedback|data)\.[A-Za-z0-9]{1,24}$");
    exactly(v, &["seeds", "kept"], |k, v| match k {
        "seeds" => exactly(v, &SEEDS, |_, v| hex(v)),
        _ => v.as_array().is_some_and(|kept| {
            kept.len() <= MAX_KEPT && kept.iter().all(|r| r.as_str().is_some_and(|r| role.is_match(r)))
        }),
    })
}

/// Closed outlines, each a run of x and y.
fn lines(v: &Value) -> bool {
    let Some(lines) = v.as_array().filter(|l| (1..=MAX_LINES).contains(&l.len())) else { return false };
    let mut points = 0;
    let mut length = 0.;
    for line in lines {
        let Some(line) = line.as_array().filter(|l| l.len() >= 6 && l.len() % 2 == 0) else { return false };
        points += line.len() / 2;
        if points > MAX_POINTS {
            return false;
        }
        let Some(at) =
            line.iter().map(|n| n.as_i64().map(|n| n as f64).filter(|n| n.abs() <= HALF)).collect::<Option<Vec<_>>>()
        else {
            return false;
        };
        for i in (0..at.len()).step_by(2) {
            let next = (i + 2) % at.len();
            length += (at[next] - at[i]).hypot(at[next + 1] - at[i + 1]);
        }
    }
    length <= MAX_LENGTH
}

/// Outlines, or a letter of the app's own alphabet.
fn drawing(v: &Value) -> bool {
    let letter = |v: &Value| v.as_str().is_some_and(|s| (1..=16).contains(&js_len(s)) && !s.contains(char::is_control));
    exactly(v, &["letter"], |_, v| letter(v))
        || exactly(v, &["lines", "solid"], |k, v| if k == "lines" { lines(v) } else { v.is_boolean() })
}

fn picture(v: &Value) -> bool {
    exactly(v, &["file", "hash", "way", "strength", "blur"], |k, v| match k {
        "file" => v.as_str().is_some_and(|id| is_id_of(id, Table::Storage)),
        "hash" => v.as_str().is_some_and(|h| regex!("^[0-9a-f]{64}$").is_match(h)),
        "way" => text_is(v, &["dots", "plain"]),
        _ => whole(v, 0, 100),
    })
}

fn letters(v: &Value) -> bool {
    exactly(v, &["words", "titles"], |_, v| text_is(v, &["geist", "system", "serif", "rounded", "mono"]))
}

/// What a rule may be about: tags, classes, attributes and a few states, joined the ordinary ways. No `:has()`,
/// which could look at what is on the page, no `::before`, and no escapes.
fn selector(s: &str) -> bool {
    let one = regex!(
        r"^(?:\*|[a-zA-Z][a-zA-Z0-9-]{0,31})?(?:[.][a-zA-Z][a-zA-Z0-9_-]{0,63}",
        r#"|\[[a-z][a-z-]{0,31}(?:="[A-Za-z0-9_/-]{0,64}")?\]"#,
        "|:(?:root|hover|active|focus-visible|checked|disabled|empty|first-child|last-child|only-child",
        r"|nth-child\((?:odd|even|[0-9]{1,2}n?(?:[+][0-9]{1,2})?)\))){0,8}$",
    );
    s.len() <= 300
        && s.split(", ").count() <= 13
        && s.split(", ").all(|path| {
            // One thing, or several with a space or a joining sign between each two.
            let steps: Vec<_> = path.split(' ').collect();
            let joins = |step: &str| matches!(step, ">" | "+" | "~");
            steps.len() <= 9
                && steps.iter().all(|step| joins(step) || !step.is_empty() && one.is_match(step))
                && !steps.windows(2).any(|two| joins(two[0]) && joins(two[1]))
                && steps.first().is_some_and(|s| !joins(s))
                && steps.last().is_some_and(|s| !joins(s))
        })
}

/// A length in pixels, the only unit a size has: a rem or an em could grow with another rule.
fn pixels(s: &str) -> Option<f64> {
    if s == "0" {
        return Some(0.);
    }
    regex!(r"^-?[0-9]{1,3}(?:\.[0-9]{1,4})?px$").is_match(s).then(|| s[..s.len() - 2].parse().ok())?
}

fn between(s: &str, min: f64, max: f64) -> bool {
    pixels(s).is_some_and(|n| (min..=max).contains(&n))
}

fn number(s: &str, min: f64, max: f64) -> bool {
    regex!(r"^[0-9]{1,3}(?:\.[0-9]{1,4})?$").is_match(s) && s.parse::<f64>().is_ok_and(|n| (min..=max).contains(&n))
}

fn colour(s: &str) -> bool {
    s == "currentcolor"
        || regex!(r"^var\(--[a-z][a-z0-9-]{0,39}\)$").is_match(s)
        || super::model::colour(&Value::String(s.to_owned()))
}

/// One to four of them, as `padding` and `border-radius` take.
fn sides(s: &str, one: impl Fn(&str) -> bool) -> bool {
    let parts: Vec<_> = s.split(' ').collect();
    parts.len() <= 4 && parts.into_iter().all(one)
}

fn corner(s: &str) -> bool {
    between(s, 0., 64.) || regex!("^(?:[0-9]|[1-4][0-9]|50)%$").is_match(s)
}

/// Shadows stay near what casts them, so none can lie over something else. None is inside, where it would be a new
/// ground under the words.
fn shadow(s: &str) -> bool {
    s == "none"
        || s.split(", ").count() <= 4
            && s.split(", ").all(|one| {
                let parts: Vec<_> = one.splitn(5, ' ').collect();
                let [x, y, blur, spread, ink] = parts[..] else { return false };
                between(x, -12., 12.)
                    && between(y, -12., 12.)
                    && between(blur, 0., 32.)
                    && between(spread, -8., 4.)
                    && colour(ink)
            })
}

const FACES: [&str; 10] = [
    "var(--font-sans)",
    "var(--font-mono)",
    "ui-serif",
    "ui-rounded",
    "ui-monospace",
    "ui-sans-serif",
    "system-ui",
    "serif",
    "sans-serif",
    "monospace",
];

/// The whole list of what a shared theme's own rules may set. No colour of words or grounds is in it: those are the
/// theme's roles, which are checked for contrast. Nor are variables, which the roles are written in. Nothing here
/// moves, hides, covers or loads anything.
fn set(name: &str, s: &str) -> bool {
    let sided = |start: &str, end: &str| {
        name.strip_prefix(start)
            .and_then(|rest| rest.strip_suffix(end))
            .is_some_and(|side| matches!(side, "" | "-top" | "-right" | "-bottom" | "-left"))
    };
    if sided("border", "-width") {
        return sides(s, |s| between(s, 0., 12.));
    }
    if sided("border", "-style") {
        return sides(s, |s| ["none", "solid", "dashed", "dotted", "double"].contains(&s));
    }
    if sided("border", "-color") {
        return colour(s);
    }
    if sided("padding", "") {
        return sides(s, |s| between(s, 0., 32.));
    }
    match name {
        "border-radius" => sides(s, corner),
        "border-top-left-radius"
        | "border-top-right-radius"
        | "border-bottom-left-radius"
        | "border-bottom-right-radius" => corner(s),
        "box-shadow" => shadow(s),
        "gap" | "row-gap" | "column-gap" => between(s, 0., 32.),
        "letter-spacing" => match s.strip_suffix("em") {
            Some(n) => {
                regex!(r"^-?[0-9]{1,3}(?:\.[0-9]{1,4})?$").is_match(n) && {
                    n.parse::<f64>().is_ok_and(|n| (-0.03..=0.4).contains(&n))
                }
            }
            None => between(s, -0.5, 6.),
        },
        "line-height" => number(s, 1., 2.4),
        "font-size" => between(s, 10., 64.),
        "font-weight" => number(s, 100., 900.),
        "font-style" => ["normal", "italic"].contains(&s),
        "font-family" => s.split(", ").count() <= 4 && s.split(", ").all(|f| FACES.contains(&f)),
        "font-variant-caps" => ["normal", "small-caps", "all-small-caps"].contains(&s),
        "text-transform" => ["none", "uppercase", "lowercase", "capitalize"].contains(&s),
        "text-align" => ["start", "center", "end"].contains(&s),
        "text-decoration-line" => ["none", "underline", "overline"].contains(&s),
        "text-decoration-style" => ["solid", "wavy", "dotted", "dashed", "double"].contains(&s),
        "text-decoration-color" | "accent-color" => colour(s),
        "text-decoration-thickness" => between(s, 0., 6.),
        "text-underline-offset" => between(s, 0., 12.),
        _ => false,
    }
}

fn rules(v: &Value) -> bool {
    v.as_array().is_some_and(|rules| {
        rules.len() <= MAX_RULES
            && rules.iter().all(|rule| {
                exactly(rule, &["on", "set"], |k, v| match k {
                    "on" => v.as_str().is_some_and(selector),
                    _ => v.as_object().is_some_and(|m| {
                        (1..=MAX_SETS).contains(&m.len())
                            && m.iter().all(|(name, v)| v.as_str().is_some_and(|s| s.len() <= 300 && set(name, s)))
                    }),
                })
            })
    })
}

pub(super) fn valid(v: &Value) -> bool {
    only(v, |k, v| match k {
        "made" => made(v),
        "print" => exactly(v, &["deep", "ink", "hot", "figure"], |_, v| hex(v)),
        "drawing" => drawing(v),
        "picture" => picture(v),
        "letters" => letters(v),
        "css" => v.as_str().is_some_and(|s| js_len(s) <= MAX_CSS),
        "rules" => rules(v),
        _ => false,
    })
}
