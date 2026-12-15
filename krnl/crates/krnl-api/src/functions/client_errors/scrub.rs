//! What is kept of an error, and how two reports are recognised as the same one. A port of
//! hub/convex/lib/clientErrors.ts (KOB-39).
//!
//! Only the error message and where it happened are kept, and both are scrubbed first. A message can
//! quote what a person typed (an address inside a database error, the value a check refused).
//!
//! Today's patterns are JavaScript regular expressions, some with lookaheads, which the `regex`
//! crate has no form of. So each is written out here as the scan the expression makes, with its
//! source above it: `\s` is JavaScript's whitespace (`space`), and `\b` and `\d` are ASCII only, as
//! in a pattern without the `u` flag. Every one is global but `QUOTED_DATA`: a match ends where the
//! search for the next one starts.

use sha2::{Digest, Sha256};

use crate::functions::js::{js_slice, js_space as space, js_trim};

/// A message is cut to this many characters. TS: lib/clientErrors.ts:7
pub const MESSAGE_LIMIT: usize = 500;
const ROUTE_LIMIT: usize = 200;

/// `\w`, ASCII only.
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `[A-Za-z0-9_-]`: what an id or a token is made of.
fn opaque(c: char) -> bool {
    word(c) || c == '-'
}

/// `\b` at `i`: a word character on one side of it and not on the other.
fn boundary(s: &[char], i: usize) -> bool {
    let before = i > 0 && word(s[i - 1]);
    let after = i < s.len() && word(s[i]);
    before != after
}

/// Where the run of characters `keep` says yes to, from `i`, ends.
fn run(s: &[char], i: usize, keep: impl Fn(char) -> bool) -> usize {
    let mut j = i;
    while j < s.len() && keep(s[j]) {
        j += 1;
    }
    j
}

fn starts(s: &[char], i: usize, text: &str) -> bool {
    let mut j = i;
    for c in text.chars() {
        if j >= s.len() || s[j] != c {
            return false;
        }
        j += 1;
    }
    true
}

/// Every match `at` finds, left to right, swapped for what `with` makes of it. `at` says where a
/// match from `i` ends, or None when there is none from there.
fn replace_all(
    text: &str,
    at: impl Fn(&[char], usize) -> Option<usize>,
    with: impl Fn(&[char], usize, usize) -> String,
) -> String {
    replace_skipping(text, at, |_, i| i + 1, with)
}

/// As `replace_all`, where `miss` says how far a failed match from `i` lets the scan skip: every
/// start before what it returns (and after `i`) must fail as well. It keeps a long run that never
/// matches from being read again from each of its characters, which made one huge message take
/// minutes inside the write that records it.
fn replace_skipping(
    text: &str,
    at: impl Fn(&[char], usize) -> Option<usize>,
    miss: impl Fn(&[char], usize) -> usize,
    with: impl Fn(&[char], usize, usize) -> String,
) -> String {
    let s: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < s.len() {
        match at(&s, i) {
            Some(end) if end > i => {
                out += &with(&s, i, end);
                i = end;
            }
            _ => {
                let next = miss(&s, i).clamp(i + 1, s.len());
                out.extend(&s[i..next]);
                i = next;
            }
        }
    }
    out
}

fn text(s: &[char], from: usize, to: usize) -> String {
    s[from..to].iter().collect()
}

/// `[^\s@<>"'()]`: a character an address may have.
fn in_address(c: char) -> bool {
    !(space(c) || matches!(c, '@' | '<' | '>' | '"' | '\'' | '(' | ')'))
}

/// EMAIL, `/[^\s@<>"'()]+@[^\s@<>"'()]+\.[^\s@<>"'()]+/g`: a run of address characters, an `@`, and a
/// run with a dot in it that is neither its first nor its last character. TS: lib/clientErrors.ts:10
fn email_at(s: &[char], i: usize) -> Option<usize> {
    if !in_address(s[i]) {
        return None;
    }
    let at = run(s, i, in_address);
    if s.get(at) != Some(&'@') {
        return None;
    }
    let end = run(s, at + 1, in_address);
    (at + 2..end.saturating_sub(1)).any(|p| s[p] == '.').then_some(end)
}

/// The end of the run `email_at` failed on from `i`: from anywhere before it the run, the `@` after
/// it and the part after that are the same, so there is no match from there either. Lets a scan
/// skip the rest of a run instead of reading it again from every character of it.
fn email_miss(s: &[char], i: usize) -> usize {
    if in_address(s[i]) {
        run(s, i, in_address)
    } else {
        i + 1
    }
}

/// UUID, `/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi`. TS: lib/clientErrors.ts:11
fn uuid_at(s: &[char], i: usize) -> Option<usize> {
    let end = i + 36;
    if end > s.len() || !boundary(s, i) || !boundary(s, end) {
        return None;
    }
    let shape = s[i..end].iter().enumerate().all(|(k, c)| match k {
        8 | 13 | 18 | 23 => *c == '-',
        _ => c.is_ascii_hexdigit(),
    });
    shape.then_some(end)
}

/// OPAQUE, `/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}\b/g`: a long run with a digit in it, an id, a
/// token, a hash. Plain long words are left alone. The run is as long as it can be while still
/// ending on a word boundary. TS: lib/clientErrors.ts:13
fn opaque_at(s: &[char], i: usize) -> Option<usize> {
    if !boundary(s, i) || !opaque(s[i]) {
        return None;
    }
    let end = run(s, i, opaque);
    if end - i < 20 || !s[i..end].iter().any(char::is_ascii_digit) {
        return None;
    }
    (i + 20..=end).rev().find(|&p| boundary(s, p))
}

/// How far a failed `opaque_at` from `i` lets the scan skip. When `i` is a word boundary, a start
/// inside the same run sees a shorter part of it, with no more digits and no later boundary to end
/// on, so it fails too. (A run that opens with `-` is no boundary there, and may match one later.)
fn opaque_miss(s: &[char], i: usize) -> usize {
    if opaque(s[i]) && boundary(s, i) {
        run(s, i, opaque)
    } else {
        i + 1
    }
}

/// BEARER, `/\bBearer\s+\S+/gi`. TS: lib/clientErrors.ts:14
fn bearer_at(s: &[char], i: usize) -> Option<usize> {
    if i + 6 > s.len() || !boundary(s, i) {
        return None;
    }
    if !s[i..i + 6].iter().zip("bearer".chars()).all(|(a, b)| a.to_ascii_lowercase() == b) {
        return None;
    }
    let gap = run(s, i + 6, space);
    let end = run(s, gap, |c| !space(c));
    (gap > i + 6 && end > gap).then_some(end)
}

/// QUERY_VALUE, `/([?&][^=\s&#]+)=[^\s&#]*/g`: the name is kept (`$1=[removed]`), and where it ends.
/// TS: lib/clientErrors.ts:15
fn query_at(s: &[char], i: usize) -> Option<(usize, usize)> {
    if !matches!(s[i], '?' | '&') {
        return None;
    }
    let name = run(s, i + 1, |c| !(c == '=' || c == '&' || c == '#' || space(c)));
    if name == i + 1 || s.get(name) != Some(&'=') {
        return None;
    }
    Some((name, run(s, name + 1, |c| !(c == '&' || c == '#' || space(c)))))
}

/// How far a failed `query_at` from `i` lets the scan skip. A `?` inside a name that runs out
/// without an `=` reaches the same end, so it fails too; `&` ends a name, so it is never skipped.
fn query_miss(s: &[char], i: usize) -> usize {
    if s[i] != '?' {
        return i + 1;
    }
    let name = run(s, i + 1, |c| !(c == '=' || c == '&' || c == '#' || space(c)));
    if s.get(name) == Some(&'=') {
        // The name is empty here (a later start would see one), so only this start fails.
        i + 1
    } else {
        name
    }
}

/// REFUSED_VALUE, `/Value:[\s\S]*?(?=\s*Validator:)/g`: Convex's check message quotes the refused
/// value between `Value:` and `Validator:`. The match ends where the space before the first
/// `Validator:` after it begins. TS: lib/clientErrors.ts:17
fn refused_at(s: &[char], i: usize) -> Option<usize> {
    if !starts(s, i, "Value:") {
        return None;
    }
    // A place inside a run of spaces finds the same `Validator:` as the run's first space, which comes
    // earlier, so only the first place of each run is tried: from every place of a long run of spaces
    // it read the rest of the run again.
    (i + 6..=s.len()).find(|&j| (j == i + 6 || !space(s[j - 1])) && starts(s, run(s, j, space), "Validator:"))
}

/// A `Value:` with no `Validator:` after it fails to the end, and so does every later one.
fn refused_miss(s: &[char], i: usize) -> usize {
    if starts(s, i, "Value:") {
        s.len()
    } else {
        i + 1
    }
}

/// VALIDATION_ERROR, `/^(?:Argument|Returns)ValidationError:/`: the engine's check of a call's
/// arguments or result, which quotes them: `... expected a string, got {"name":"Ana"} (in
/// issues:create)`. TS: lib/clientErrors.ts:20
fn validation_error(message: &str) -> bool {
    message.starts_with("ArgumentValidationError:") || message.starts_with("ReturnsValidationError:")
}

/// The tail QUOTED_DATA stops at: `\s*\(in [^()\s]+\)\s*$`.
fn function_tail(s: &[char], j: usize) -> bool {
    let open = run(s, j, space);
    if !starts(s, open, "(in ") {
        return false;
    }
    let name = run(s, open + 4, |c| !(c == '(' || c == ')' || space(c)));
    name > open + 4 && s.get(name) == Some(&')') && run(s, name + 1, space) == s.len()
}

/// QUOTED_DATA, `/\bgot\s[\s\S]*?(?=\s*\(in [^()\s]+\)\s*$|$)/`, the first match only, swapped for
/// `got [removed]`: from the first `got` and a space to the function's name at the end, or to the end.
/// TS: lib/clientErrors.ts:21
fn without_quoted_data(message: &str) -> String {
    let s: Vec<char> = message.chars().collect();
    let found =
        (0..s.len()).find(|&i| boundary(&s, i) && starts(&s, i, "got") && s.get(i + 3).is_some_and(|c| space(*c)));
    let Some(i) = found else { return message.to_owned() };
    // A tail found inside a run of spaces is found from the run's first space already, so only the
    // first place of each run is tried: from every place of a long run it read the run again.
    let end = (i + 4..=s.len())
        .find(|&j| j == s.len() || ((j == i + 4 || !space(s[j - 1])) && function_tail(&s, j)))
        .unwrap_or(s.len());
    text(&s, 0, i) + "got [removed]" + &text(&s, end, s.len())
}

/// The message with anything that identifies a person or a record taken out, cut to the limit.
/// TS: lib/clientErrors.ts:24
pub fn clean_message(message: &str) -> String {
    let message = if validation_error(message) { without_quoted_data(message) } else { message.to_owned() };
    let message = replace_skipping(&message, refused_at, refused_miss, |_, _, _| "Value: [removed]".into());
    let message = replace_all(&message, bearer_at, |_, _, _| "Bearer [removed]".into());
    let message = replace_skipping(
        &message,
        |s, i| query_at(s, i).map(|(_, end)| end),
        query_miss,
        |s, i, _| text(s, i, query_at(s, i).map_or(i, |(name, _)| name)) + "=[removed]",
    );
    let message = replace_skipping(&message, email_at, email_miss, |_, _, _| "[email]".into());
    let message = replace_all(&message, uuid_at, |_, _, _| "[id]".into());
    let message = replace_skipping(&message, opaque_at, opaque_miss, |_, _, _| "[id]".into());
    js_slice(js_trim(&message), MESSAGE_LIMIT).to_owned()
}

/// ID_SEGMENT, `/^(?:\d+|[0-9a-f-]{8,}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,})$/i`: a part of a path
/// that is a record's id. TS: lib/clientErrors.ts:35
fn id_segment(part: &str) -> bool {
    let all = |keep: fn(char) -> bool| part.chars().all(keep);
    let n = part.chars().count();
    (n > 0 && all(|c| c.is_ascii_digit()))
        || (n >= 8 && all(|c| c.is_ascii_hexdigit() || c == '-'))
        || (n >= 16 && all(opaque) && part.chars().any(|c| c.is_ascii_digit()))
}

/// The page or function an error came from, without what identifies a record: no query string, no
/// fragment, and every id in a path as `:id` (`/w/:id/docs/:id`). A function path such as
/// `issues:create` is kept as it is. TS: lib/clientErrors.ts:41
pub fn clean_route(route: &str) -> String {
    let path = js_slice(route.split(['?', '#']).next().unwrap_or_default(), ROUTE_LIMIT);
    let parts: Vec<&str> = path.split('/').map(|part| if id_segment(part) { ":id" } else { part }).collect();
    clean_message(&parts.join("/"))
}

/// `/\d+/g` swapped for `#`.
pub(super) fn without_numbers(message: &str) -> String {
    let mut out = String::with_capacity(message.len());
    let mut in_number = false;
    for c in message.chars() {
        if c.is_ascii_digit() {
            if !in_number {
                out.push('#');
            }
            in_number = true;
        } else {
            out.push(c);
            in_number = false;
        }
    }
    out
}

/// The same error from the same place is the same fingerprint, whatever numbers are in the message.
/// TS: lib/clientErrors.ts:53
pub fn fingerprint_of(source: &str, workspace_id: Option<&str>, message: &str, route: &str) -> String {
    let text = [source, workspace_id.unwrap_or_default(), route, &without_numbers(message)].join("\n");
    hex::encode(&Sha256::digest(text.as_bytes())[..16])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_pattern_matches_where_the_expression_does() {
        // EMAIL: the run before the @ starts the match, and the dot must have something on each side.
        assert_eq!(clean_message("to a@b@c.d now"), "to a@[email] now");
        assert_eq!(clean_message("x@.com y@com z@a."), "x@.com y@com z@a.");
        assert_eq!(clean_message("<ana.rao@example.co.uk>"), "<[email]>");
        // UUID: either case, and only between word boundaries.
        assert_eq!(clean_message("3F2B8C1E-1111-4222-8333-444455556666"), "[id]");
        // Not a UUID after a word character, but a long run with digits all the same.
        assert_eq!(clean_message("x3f2b8c1e-1111-4222-8333-444455556666"), "[id]");
        // OPAQUE: a run ending in '-' gives the dash back to end on a boundary.
        assert_eq!(clean_message("k57abc9def0123456789x-- done"), "[id]-- done");
        assert_eq!(clean_message("abcdefghij0123456789"), "[id]");
        assert_eq!(clean_message("abcdefghij012345678"), "abcdefghij012345678");
        // BEARER: any case, but it is written back as `Bearer`.
        assert_eq!(clean_message("bEaReR\t abc"), "Bearer [removed]");
        assert_eq!(clean_message("Bearer "), "Bearer");
        assert_eq!(clean_message("xBearer abc"), "xBearer abc");
        // QUERY_VALUE: a value runs on over `?` and `=`, up to a space, `&` or `#`.
        assert_eq!(clean_message("/x?a=b?c=d#e"), "/x?a=[removed]#e");
        assert_eq!(clean_message("?=a &b c=d"), "?=a &b c=d");
        // REFUSED_VALUE: up to the space before the first Validator: after it, and nothing without one.
        assert_eq!(clean_message("Value: 1 Value: 2  Validator: x"), "Value: [removed]  Validator: x");
        assert_eq!(clean_message("Value: 1"), "Value: 1");
        assert_eq!(clean_message("Value:   Validator: x"), "Value: [removed]   Validator: x");
        assert_eq!(clean_message("Value:\t1 \n Validator: x"), "Value: [removed] \n Validator: x");
        assert_eq!(clean_message("Value: a  b  Validator: x"), "Value: [removed]  Validator: x");
        // QUOTED_DATA: only in a validation error, the first `got` to the function's name or the end.
        assert_eq!(
            clean_message("ArgumentValidationError: got 1 (in a) got 2 (in issues:create)  "),
            "ArgumentValidationError: got [removed] (in issues:create)"
        );
        assert_eq!(
            clean_message("ReturnsValidationError: forgot it, got {\"a\":1}"),
            "ReturnsValidationError: forgot it, got [removed]"
        );
        assert_eq!(clean_message("Error: got 1 (in a)"), "Error: got 1 (in a)");
    }

    #[test]
    fn a_route_keeps_its_words_and_loses_its_ids() {
        assert_eq!(clean_route("/w/k57abc9def0123456789xyz0123456789/docs/deadbeef?x=1"), "/w/:id/docs/:id");
        assert_eq!(clean_route("/settings/notifications#top"), "/settings/notifications");
        assert_eq!(clean_route("/w/x/ab-cd-ef-gh/0"), "/w/x/ab-cd-ef-gh/:id");
        assert_eq!(clean_route(""), "");
    }

    #[test]
    fn a_huge_message_is_scrubbed_in_one_pass() {
        // Each shape kept every scan reading the rest of a long run again from each of its
        // characters: a few hundred thousand of them took minutes, inside the write that keeps the
        // report. Now they take one pass. (On the code before, this test was still running after
        // five minutes.)
        let n = 400_000;
        let shapes = [
            "a".repeat(n),
            "a-".repeat(n / 2),
            "?a".repeat(n / 2),
            "Value: x ".repeat(n / 9),
            format!("Value:{}", " ".repeat(n)),
            format!("Value:{}Validator: x", " ".repeat(n)),
            format!("ArgumentValidationError: got {}x", " ".repeat(n)),
        ];
        for text in shapes {
            assert!(crate::functions::js::js_len(&clean_message(&text)) <= MESSAGE_LIMIT);
        }
    }

    #[test]
    fn skipping_a_failed_run_still_finds_a_match_inside_it() {
        // A run that opens with `-` is no word boundary there; the id after it still matches.
        assert_eq!(clean_message("x -abcdefghij0123456789 y"), "x -[id] y");
        // A `?` in a name that never reaches `=` is skipped; an `&` after it still starts one.
        assert_eq!(clean_message("p?a?b&c=secret"), "p?a?b&c=[removed]");
        assert_eq!(clean_message("long.name.no.at a@b.co"), "long.name.no.at [email]");
    }

    /// Cases today's code made (tools/scrub-cases.mjs): each comes out of the port the same.
    #[test]
    fn every_case_from_today_s_code_comes_out_the_same() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("scrub_cases.json")).unwrap();
        assert!(cases.len() >= 400);
        for c in &cases {
            let (message, route) = (c["message"].as_str().unwrap(), c["route"].as_str().unwrap());
            assert_eq!(clean_message(message), c["cleanMessage"], "cleanMessage({message:?})");
            assert_eq!(clean_route(route), c["cleanRoute"], "cleanRoute({route:?})");
            let fingerprint = fingerprint_of(c["source"].as_str().unwrap(), c["workspaceId"].as_str(), message, route);
            assert_eq!(fingerprint, c["fingerprint"], "fingerprintOf({c})");
        }
    }

    #[test]
    fn a_fingerprint_reads_numbers_as_one() {
        let a = fingerprint_of("browser", None, "Row 12 is missing", "/w/:id/docs");
        assert_eq!(a, fingerprint_of("browser", None, "Row 3 is missing", "/w/:id/docs"));
        assert_ne!(a, fingerprint_of("server", None, "Row 3 is missing", "/w/:id/docs"));
        assert_eq!(a.len(), 32);
        // As today's: the first 16 bytes of the SHA-256 of the four parts joined by new lines.
        assert_eq!(
            fingerprint_of("browser", Some("w"), "a1", "/"),
            hex::encode(&Sha256::digest("browser\nw\n/\na#".as_bytes())[..16])
        );
    }
}
