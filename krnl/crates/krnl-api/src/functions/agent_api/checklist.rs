//! A description's "Done when" list (hub/shared/checklist.ts checklistOf), as the issues port reads
//! it. A copy of `functions/issues.rs` checklist_of, which that module keeps private; the two go
//! together once one of them is shared.

use crate::functions::js::{js_slice, js_trim};

/// JavaScript's `\s`: what `trim` takes away.
fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// One item's text as ticks keep it: spaces run together, nothing at either end (itemKey).
fn item_key(text: &str) -> String {
    text.split(js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

fn skip_space(s: &str) -> &str {
    s.trim_start_matches(js_space)
}

/// Up to `n` of `marks` (one byte each) at the start of `s`, skipped.
fn skip_up_to<'s>(s: &'s str, marks: &[char], n: usize) -> &'s str {
    &s[s.chars().take(n).take_while(|c| marks.contains(c)).count()..]
}

/// "Done when", "**Done when:**", "## Done when", "_Done when_:" and the like, alone on its line (`HEADING`).
fn is_heading(line: &str) -> bool {
    let mut s = skip_space(line);
    let hashes = s.chars().take_while(|c| *c == '#').count();
    if hashes > 6 {
        return false;
    }
    if hashes > 0 {
        s = skip_space(&s[hashes..]);
    }
    s = skip_space(skip_up_to(s, &['*', '_'], 2));
    if !s.get(..9).is_some_and(|w| w.eq_ignore_ascii_case("done when")) {
        return false;
    }
    s = skip_space(&s[9..]);
    s = skip_space(s.strip_prefix(':').unwrap_or(s));
    s = skip_space(skip_up_to(s, &['*', '_'], 2));
    s = skip_space(s.strip_prefix(':').unwrap_or(s));
    s.is_empty()
}

/// A bullet's text (`BULLET`): `- x`, `* x`, `+ x`, `1. x` or `1) x`, with or without a `[ ]` box.
fn bullet_text(line: &str) -> Option<&str> {
    let s = skip_space(line);
    let s = match s.strip_prefix(['-', '*', '+']) {
        Some(rest) => rest,
        None => {
            let digits = s.bytes().take_while(u8::is_ascii_digit).count();
            if digits == 0 {
                return None;
            }
            s[digits..].strip_prefix(['.', ')'])?
        }
    };
    let text = skip_space(s);
    if text.len() == s.len() {
        return None;
    }
    let boxed = ["[ ]", "[x]", "[X]"]
        .iter()
        .find_map(|b| text.strip_prefix(b))
        .map(|rest| (rest, skip_space(rest)))
        .filter(|(rest, after)| after.len() < rest.len());
    let text = boxed.map_or(text, |(_, after)| after);
    (!text.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(text)
}

/// The most items one description gives.
const CHECKLIST_MAX: usize = 50;
const ITEM_MAX: usize = 300;

/// The items of the first "Done when" list in a description, nested ones too, in order: their text.
pub fn checklist_of(description: Option<&str>) -> Vec<String> {
    let Some(description) = description.filter(|d| !d.is_empty()) else { return Vec::new() };
    let lines: Vec<&str> = description.split('\n').collect();
    let Some(start) = lines.iter().position(|l| is_heading(l)) else { return Vec::new() };
    let mut items: Vec<String> = Vec::new();
    let mut blank = false;
    for line in &lines[start + 1..] {
        if js_trim(line).is_empty() {
            blank = true;
            continue;
        }
        if let Some(text) = bullet_text(line) {
            let text = js_slice(&item_key(text), ITEM_MAX).to_owned();
            if !text.is_empty() {
                items.push(text);
            }
            blank = false;
            if items.len() >= CHECKLIST_MAX {
                break;
            }
            continue;
        }
        // An indented line carries on the item above it. Anything else ends the list, as does a gap before plain text.
        if !blank && line.chars().take_while(|c| js_space(*c)).count() >= 2 {
            if let Some(last) = items.last_mut() {
                *last = js_slice(&item_key(&format!("{last} {line}")), ITEM_MAX).to_owned();
                continue;
            }
        }
        if !items.is_empty() || !blank {
            break;
        }
    }
    items
}
