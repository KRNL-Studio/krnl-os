//! The server's part of hub/shared/databaseCsv.ts: a record's values (`csvValues`), and for a Google
//! Sheets import, reading the sheet's CSV (`readCsv`, with the parts of PapaParse 5.7.0 it uses) and
//! the type a new column is given (`inferredProperty`). A file a person picks is parsed by the client.
use std::collections::HashSet;

use super::database_shared::{automatic, field, parse_cell, string};
use super::js::{date_parse, js_len, js_slice, js_space, js_trim};
use serde_json::{json, Map, Value};

// TS: hub/shared/databaseCsv.ts csvValues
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
        // TS: a phone value is stored as text, so the spaces round a cell are left out.
        let cell = record.get(i).map(String::as_str).unwrap_or("");
        let cell = if field(p, "type") == "phone" { js_trim(cell) } else { cell };
        let mut value = parse_cell(cell, p, &json!({}))?;
        if field(p, "type") == "person" {
            if let Some(values) = value.as_array_mut() {
                values.retain(|v| !js_trim(string(v)).is_empty());
                for v in values {
                    let token = string(v).to_lowercase();
                    if let Some(member) = members.iter().find(|m| {
                        let name = string(field(m, "name"));
                        field(m, "id") == v || (!js_trim(name).is_empty() && name.to_lowercase() == token)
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

/// A CSV as `readCsv` answers it: unique header names, and the records under them.
pub(super) struct Csv {
    pub headers: Vec<String>,
    pub records: Vec<Vec<String>>,
}

// TS: hub/shared/databaseCsv.ts:4 readCsv
pub(super) fn read_csv(text: &str) -> Result<Csv, String> {
    let parsed = papa_parse(text);
    if let Some(e) = parsed.errors.iter().find(|e| e.code != "UndetectableDelimiter") {
        let row = e.row.map(|r| format!(" row {}", r + 1)).unwrap_or_default();
        return Err(format!("CSV{row}: {}", e.message));
    }
    // Exports escape a cell that starts like a formula with a leading apostrophe ('-5, '+91 …, '=SUM).
    // Reading takes it off again, so negative numbers and phone numbers come back as they were.
    let mut rows = parsed.data.into_iter().map(|record| {
        record
            .into_iter()
            .map(|cell| {
                let escaped = cell.starts_with('\'')
                    && matches!(cell.as_bytes().get(1), Some(b'=' | b'+' | b'-' | b'@' | b'\t' | b'\r'));
                if escaped {
                    cell[1..].to_owned()
                } else {
                    cell
                }
            })
            .collect::<Vec<_>>()
    });
    let head = rows.next().unwrap_or_default();
    let records: Vec<Vec<String>> = rows.collect();
    if head.is_empty() || head.len() > 100 || records.len() > 50_000 {
        return Err("Use a header, at most 100 columns and 50,000 rows.".into());
    }
    let mut names = HashSet::new();
    let headers: Vec<String> = head
        .iter()
        .enumerate()
        .map(|(i, v)| {
            let base = match js_trim(v) {
                "" => format!("Column {}", i + 1),
                trimmed => trimmed.to_owned(),
            };
            let mut name = base.clone();
            let mut n = 2;
            while names.contains(&name.to_lowercase()) {
                name = format!("{base} ({n})");
                n += 1;
            }
            names.insert(name.to_lowercase());
            name
        })
        .collect();
    if records.iter().any(|r| r.len() > headers.len()) {
        return Err("A row has more cells than the header.".into());
    }
    Ok(Csv { headers, records })
}

/// `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`: one `@` with something before it, and after it a dot with something
/// on each side, and no whitespace anywhere.
fn email_like(v: &str) -> bool {
    if v.chars().any(js_space) {
        return false;
    }
    let Some((local, domain)) = v.split_once('@') else { return false };
    !local.is_empty()
        && !domain.contains('@')
        && domain.char_indices().any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len())
}

/// `/^\d{4}-\d{2}-\d{2}(T.*)?$/`, where `.` is anything but a line terminator.
fn iso_day(v: &str) -> bool {
    let b = v.as_bytes();
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    b.len() >= 10
        && digits(0..4)
        && b[4] == b'-'
        && digits(5..7)
        && b[7] == b'-'
        && digits(8..10)
        && (b.len() == 10 || (b[10] == b'T' && !v[11..].contains(['\n', '\r', '\u{2028}', '\u{2029}'])))
}

/// TS: hub/shared/databaseCsv.ts (inferredProperty's option colours)
const OPTION_COLOURS: [&str; 4] = ["#3b82f6", "#22c55e", "#a855f7", "#f59e0b"];

/// TS: hub/shared/databaseCsv.ts NUMBER_CELL. Its comment there sets out the rule: a column is guessed as
/// Number only when every value reads as one without losing anything (no `+`, no leading zero, no inner
/// spaces, no exponent, commas only as grouping, at most 15 significant digits).
static NUMBER_CELL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(
        r"^-?(?:([₹$]) ?)?([1-9][0-9]{0,2}(?:,[0-9]{3})+|[1-9][0-9]?(?:,[0-9]{2})*,[0-9]{3}|0|[1-9][0-9]*)(\.[0-9]+)?(%)?$",
    )
    .expect("a valid pattern")
});

/// TS: hub/shared/databaseCsv.ts numberColumn: the Number settings a column is given, or `None` when it
/// is not a Number column.
fn number_column(values: &[&str]) -> Option<Value> {
    if values.is_empty() {
        return None;
    }
    let mut currencies: Vec<&str> = Vec::new();
    let mut percents = 0;
    let mut cents = true;
    for v in values {
        let m = NUMBER_CELL.captures(v)?;
        let fraction = m.get(3).map_or("", |f| f.as_str());
        let digits: String = format!("{}{fraction}", &m[2]).chars().filter(char::is_ascii_digit).collect();
        if digits.trim_start_matches('0').len() > if m.get(4).is_some() { 12 } else { 15 } {
            return None;
        }
        if fraction.len() > 3 {
            cents = false;
        }
        if let Some(c) = m.get(1) {
            if !currencies.contains(&c.as_str()) {
                currencies.push(c.as_str());
            }
        }
        if m.get(4).is_some() {
            percents += 1;
        }
    }
    if currencies.len() > 1 || (percents > 0 && percents < values.len()) {
        return None;
    }
    if percents > 0 {
        return Some(json!({ "format": "percent" }));
    }
    Some(match currencies.first() {
        Some(c) if cents && values.iter().all(|v| v.contains(c)) => json!({ "format": "currency", "currency": c }),
        _ => json!({}),
    })
}

/// TS: hub/shared/databaseCsv.ts phoneShaped: digits with an optional leading `+`, spaces, dashes or
/// brackets, 7 to 15 digits, at most 30 characters.
fn phone_shaped(v: &str) -> bool {
    let b = v.as_bytes();
    let digits = b.iter().filter(|c| c.is_ascii_digit()).count();
    let body = b.strip_prefix(b"+").unwrap_or(b);
    js_len(v) <= 30
        && body.first().is_some_and(|c| c.is_ascii_digit() || *c == b'(')
        && body.last().is_some_and(u8::is_ascii_digit)
        && body.iter().all(|c| c.is_ascii_digit() || b" ()-".contains(c))
        && (7..=15).contains(&digits)
}

/// TS: hub/shared/databaseCsv.ts phoneLike: phone shaped, with a `+`, a space, a bracket or two dashes.
fn phone_like(v: &str) -> bool {
    phone_shaped(v) && (v.contains(['+', ' ', '(', ')']) || v.matches('-').count() >= 2)
}

/// TS: hub/shared/databaseCsv.ts phoneName: whether a column's name has the word Phone, Mobile, Tel,
/// Telephone or WhatsApp, or one of them with an s (`Phones`). A word ends at the name's ends, at any byte but an ASCII letter (so `Phone2`
/// counts), or where a lower-case letter meets a capital (`PhoneNumber`). Only ASCII letters change case: the
/// TS walks UTF-16 units and this walks bytes, and every non-ASCII unit or byte is a break in both.
fn phone_name(name: &str) -> bool {
    let b = name.as_bytes();
    let lower = name.to_ascii_lowercase();
    let at = |i: usize| b.get(i).copied();
    let word_byte = |c: Option<u8>| c.is_some_and(|c| c.is_ascii_alphabetic());
    let lower_then_capital = |x: Option<u8>, y: Option<u8>| {
        x.is_some_and(|x| x.is_ascii_lowercase()) && y.is_some_and(|y| y.is_ascii_uppercase())
    };
    let ends_at = |e: usize| !word_byte(at(e)) || lower_then_capital(at(e - 1), at(e));
    // TS PHONE_WORDS, the same list. A new word must not overlap itself (start with the letters it ends with):
    // match_indices skips overlapping matches and the TS finds them, so the two would disagree. Nor may it be a word
    // that names columns of other things: `cell`, `mob` and `contact` stay out. ASCII letters only.
    ["phone", "mobile", "tel", "telephone", "whatsapp"].iter().any(|word| {
        lower.match_indices(word).any(|(start, _)| {
            let end = start + word.len();
            let before = start.checked_sub(1).and_then(at);
            (!word_byte(before) || lower_then_capital(before, at(start)))
                && (ends_at(end) || (lower.as_bytes().get(end) == Some(&b's') && ends_at(end + 1)))
        })
    })
}

// TS: hub/shared/databaseCsv.ts inferredProperty, as databaseSheets.ts calls it: never a title.
pub(super) fn inferred_property(name: &str, cells: &[&str], id: &str) -> Value {
    let values: Vec<&str> = cells.iter().map(|v| js_trim(v)).filter(|v| !v.is_empty()).collect();
    let mut seen = HashSet::new();
    let unique: Vec<&str> = values.iter().copied().filter(|v| seen.insert(*v)).collect();
    let all = |test: &dyn Fn(&str) -> bool| !values.is_empty() && values.iter().all(|v| test(v));
    let mut number = None;
    let ty = if all(&email_like) {
        "email"
    } else if all(&|v| ["true", "false", "yes", "no"].iter().any(|w| v.eq_ignore_ascii_case(w))) {
        "checkbox"
    } else if phone_name(name) {
        // A column named for phone numbers is Phone or text, never a guess that could change a number.
        if all(&phone_shaped) {
            "phone"
        } else {
            "text"
        }
    } else if let Some(settings) = number_column(&values) {
        number = Some(settings);
        "number"
    } else if all(&|v| iso_day(v) && date_parse(v).is_finite()) {
        "date"
    } else if all(&phone_like) {
        "phone"
    } else if all(&|v| v.starts_with("http://") || v.starts_with("https://")) {
        "url"
    } else if unique.len() <= 20 && values.len() >= 5 && unique.len() as f64 <= values.len() as f64 / 2.0 {
        "select"
    } else {
        "text"
    };
    let mut property = json!({ "id": id, "name": name, "type": ty });
    if let Some(settings) = number.filter(|s| s.as_object().is_some_and(|o| !o.is_empty())) {
        property["settings"] = settings;
    }
    if ty == "select" {
        let options: Vec<Value> = unique
            .iter()
            .enumerate()
            .map(|(i, name)| json!({ "id": format!("o{i}"), "name": name, "color": OPTION_COLOURS[i % 4] }))
            .collect();
        property["settings"] = json!({ "options": options });
    }
    property
}

/// A problem PapaParse reports, as `readCsv` reads it.
struct Problem {
    code: &'static str,
    message: &'static str,
    /// The record it was found in, before empty lines are left out.
    row: Option<usize>,
}

struct Parsed {
    data: Vec<Vec<String>>,
    errors: Vec<Problem>,
}

/// The delimiters PapaParse tries, in its order (papaparse.js:1277): `Papa.RECORD_SEP` and `UNIT_SEP` last.
const DELIMITERS: [u8; 6] = [b',', b'\t', b'|', b';', 0x1e, 0x1f];

/// `Papa.parse(text, { skipEmptyLines: 'greedy' })` on a string: a byte order mark dropped, the line
/// ending and delimiter guessed, the text parsed as one chunk, and records whose cells hold only
/// whitespace left out (papaparse.js:156, 1019, 1139).
///
/// The parser finds only ASCII (the quote, the delimiter and the line ending), so it walks bytes where
/// JavaScript walks UTF-16 units: every cut falls between the same characters.
fn papa_parse(text: &str) -> Parsed {
    let input = text.strip_prefix('\u{feff}').unwrap_or(text);
    let newline = guess_line_endings(input);
    let delimiter = guess_delimiter(input, newline);
    let mut parsed = parse(input, delimiter.unwrap_or(b','), newline, None);
    if delimiter.is_none() {
        parsed.errors.push(Problem {
            code: "UndetectableDelimiter",
            message: "Unable to auto-detect delimiting character; defaulted to ','",
            row: None,
        });
    }
    parsed.data.retain(|record| !empty_line(record));
    parsed
}

// papaparse.js:1125 testEmptyLine, for 'greedy'.
fn empty_line(record: &[String]) -> bool {
    js_trim(&record.concat()).is_empty()
}

// papaparse.js:1100 guessLineEndings, with '"' as the quote.
fn guess_line_endings(input: &str) -> &'static str {
    let head = js_slice(input, 1024 * 1024);
    // Replace all the text inside quotes: `/"([^]*?)"/gm`.
    let mut kept = String::new();
    let mut rest = head;
    while let Some(open) = rest.find('"') {
        let Some(close) = rest[open + 1..].find('"') else { break };
        kept.push_str(&rest[..open]);
        rest = &rest[open + 1 + close + 1..];
    }
    kept.push_str(rest);
    let r: Vec<&str> = kept.split('\r').collect();
    let n: Vec<&str> = kept.split('\n').collect();
    let n_appears_first = n.len() > 1 && n[0].len() < r[0].len();
    if r.len() == 1 || n_appears_first {
        return "\n";
    }
    let with_n = r.iter().filter(|s| s.starts_with('\n')).count();
    if with_n as f64 >= r.len() as f64 / 2.0 {
        "\r\n"
    } else {
        "\r"
    }
}

// papaparse.js:1274 guessDelimiter: of those whose first ten records average more than 1.99 fields,
// the one whose field count changes least from record to record, more fields breaking a tie.
fn guess_delimiter(input: &str, newline: &str) -> Option<u8> {
    let mut best: Option<(u8, f64, f64)> = None;
    for delim in DELIMITERS {
        let preview = parse(input, delim, newline, Some(10));
        let (mut delta, mut average, mut empty) = (0.0_f64, 0.0_f64, 0usize);
        let mut previous: Option<usize> = None;
        for record in &preview.data {
            if empty_line(record) {
                empty += 1;
                continue;
            }
            let count = record.len();
            average += count as f64;
            match previous {
                None => previous = Some(count),
                Some(p) if count > 0 => {
                    delta += (count as f64 - p as f64).abs();
                    previous = Some(count);
                }
                Some(_) => {}
            }
        }
        if !preview.data.is_empty() {
            average /= (preview.data.len() - empty) as f64;
        }
        if average > 1.99 && best.is_none_or(|(_, d, most)| delta < d || (delta == d && average > most)) {
            best = Some((delim, delta, average));
        }
    }
    best.map(|(delim, ..)| delim)
}

/// `input.indexOf(needle, from)`, -1 when it is not there.
fn index_of(b: &[u8], needle: &[u8], from: isize) -> isize {
    let from = from.max(0) as usize;
    b.get(from..)
        .and_then(|hay| hay.windows(needle.len()).position(|w| w == needle))
        .map_or(-1, |at| (from + at) as isize)
}

/// `input.substring(from, to)`: both clamped to the text, and swapped when the first is later.
fn substring(b: &[u8], from: isize, to: isize) -> &[u8] {
    let clamp = |i: isize| i.clamp(0, b.len() as isize) as usize;
    let (from, to) = (clamp(from), clamp(to));
    &b[from.min(to)..from.max(to)]
}

fn text_of(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

/// A quoted field's text, each `""` read as one `"`.
fn unquote(b: &[u8]) -> String {
    text_of(b).replace("\"\"", "\"")
}

// papaparse.js:1352 Parser, with '"' as both quote and escape, no comments, no step function and the
// whole text as the last chunk. `preview` stops after that many records.
fn parse(input: &str, delim: u8, newline: &str, preview: Option<usize>) -> Parsed {
    let b = input.as_bytes();
    let len = b.len() as isize;
    let nl = newline.as_bytes();
    let nl_len = nl.len() as isize;
    let delim_bytes = [delim];
    let mut data: Vec<Vec<String>> = Vec::new();
    let mut errors = Vec::new();
    if input.is_empty() {
        return Parsed { data, errors };
    }
    if !b.contains(&b'"') {
        for (i, record) in input.split(newline).enumerate() {
            data.push(record.split(delim as char).map(str::to_owned).collect());
            if let Some(p) = preview.filter(|p| i >= *p) {
                data.truncate(p);
                return Parsed { data, errors };
            }
        }
        return Parsed { data, errors };
    }
    let at = |i: isize| if i < 0 { None } else { b.get(i as usize).copied() };
    // papaparse.js:1619 extraSpaces: the whitespace between a closing quote and `index`, if that is all
    // there is.
    let extra_spaces = |index: isize, quote_search: isize| -> isize {
        if index == -1 {
            return 0;
        }
        // Read in place, stopping at the first character that is not a space: a copy of the rest
        // of the line for every closing quote made a long quoted line quadratic.
        let clamp = |i: isize| i.clamp(0, len) as usize;
        let (from, to) = (clamp(quote_search + 1), clamp(index));
        let between = input.get(from.min(to)..from.max(to)).unwrap_or_default();
        let spaces = !between.is_empty() && between.chars().all(js_space);
        if spaces {
            between.len() as isize
        } else {
            0
        }
    };
    let mut row: Vec<String> = Vec::new();
    let mut cursor: isize = 0;
    let mut next_delim = index_of(b, &delim_bytes, cursor);
    let mut next_newline = index_of(b, nl, cursor);
    loop {
        // Field has opening quote
        if at(cursor) == Some(b'"') {
            let mut quote_search = cursor;
            cursor += 1;
            loop {
                quote_search = index_of(b, b"\"", quote_search + 1);
                // No closing quote: the rest of the text is the field.
                if quote_search == -1 {
                    errors.push(Problem {
                        code: "MissingQuotes",
                        message: "Quoted field unterminated",
                        row: Some(data.len()),
                    });
                    row.push(text_of(substring(b, cursor, len)));
                    data.push(row);
                    return Parsed { data, errors };
                }
                // Closing quote at EOF
                if quote_search == len - 1 {
                    row.push(unquote(substring(b, cursor, quote_search)));
                    data.push(row);
                    return Parsed { data, errors };
                }
                // An escaped quote is part of the data.
                if at(quote_search + 1) == Some(b'"') {
                    quote_search += 1;
                    continue;
                }
                if next_delim != -1 && next_delim < quote_search + 1 {
                    next_delim = index_of(b, &delim_bytes, quote_search + 1);
                }
                if next_newline != -1 && next_newline < quote_search + 1 {
                    next_newline = index_of(b, nl, quote_search + 1);
                }
                let check_up_to = if next_newline == -1 { next_delim } else { next_delim.min(next_newline) };
                let spaces = extra_spaces(check_up_to, quote_search);
                // Closing quote followed by delimiter or 'unnecessary spaces + delimiter'
                if at(quote_search + 1 + spaces) == Some(delim) {
                    row.push(unquote(substring(b, cursor, quote_search)));
                    cursor = quote_search + 1 + spaces + 1;
                    next_delim = index_of(b, &delim_bytes, cursor);
                    // The newline found before is still the next one unless the field went past it:
                    // looking again from every field made a long line of quoted cells quadratic.
                    if next_newline != -1 && next_newline < cursor {
                        next_newline = index_of(b, nl, cursor);
                    }
                    break;
                }
                let spaces = extra_spaces(next_newline, quote_search);
                // Closing quote followed by newline or 'unnecessary spaces + newLine'
                let after = quote_search + 1 + spaces;
                if substring(b, after, after + nl_len) == nl {
                    row.push(unquote(substring(b, cursor, quote_search)));
                    cursor = after + nl_len;
                    data.push(std::mem::take(&mut row));
                    next_newline = index_of(b, nl, cursor);
                    if next_delim != -1 && next_delim < cursor {
                        next_delim = index_of(b, &delim_bytes, cursor);
                    }
                    if preview.is_some_and(|p| data.len() >= p) {
                        return Parsed { data, errors };
                    }
                    break;
                }
                errors.push(Problem {
                    code: "InvalidQuotes",
                    message: "Trailing quote on quoted field is malformed",
                    row: Some(data.len()),
                });
                quote_search += 1;
            }
            continue;
        }
        // Next delimiter comes before next newline, so we've reached end of field
        if next_delim != -1 && (next_delim < next_newline || next_newline == -1) {
            row.push(text_of(substring(b, cursor, next_delim)));
            cursor = next_delim + 1;
            next_delim = index_of(b, &delim_bytes, cursor);
            continue;
        }
        // End of row
        if next_newline != -1 {
            row.push(text_of(substring(b, cursor, next_newline)));
            cursor = next_newline + nl_len;
            data.push(std::mem::take(&mut row));
            next_newline = index_of(b, nl, cursor);
            if preview.is_some_and(|p| data.len() >= p) {
                return Parsed { data, errors };
            }
            continue;
        }
        break;
    }
    row.push(text_of(substring(b, cursor, len)));
    data.push(row);
    Parsed { data, errors }
}

#[cfg(test)]
mod tests;
