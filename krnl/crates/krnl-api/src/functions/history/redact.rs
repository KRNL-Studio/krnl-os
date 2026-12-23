//! Taking out text that looks like a password or a key, before a history message is kept. A port of
//! `removeSecrets` from hub/public/agent/atlas-redact.mjs, which history import runs over every
//! message (hub/convex/history.ts:45).
//!
//! The rules there are JavaScript regular expressions with lookbehinds and lookaheads, which the
//! `regex` crate has no form of. So each is written out here as the scan the expression makes, with
//! its source above it. None has the `u` flag, and that decides a lot:
//!
//! - Text is read in UTF-16 units, as JavaScript holds it. Lengths, `{n,}` counts and the 24 units
//!   looked at before forty hex digits are all in units, and each half of a character outside the
//!   Basic Multilingual Plane is a unit of its own that a class such as `[^\s"']` takes.
//! - `\w`, `\d` and `\b` are ASCII only, `\s` is JavaScript's whitespace (`space`), and the `i` flag
//!   folds ASCII letters only: no other character ever reads as an ASCII one.
//!
//! Every rule is global: the search for the next match starts where a match ends, even when the
//! rule's test refuses it and it stays as it was. Where an expression could give characters back to
//! try again, the scan says why giving back never helps, so the one way it can match is the one read.

use std::collections::HashMap;

/// What a secret becomes.
const MARK: &str = "[redacted]";
/// Longest certificate, public key or request that counts as one block, from its BEGIN to the start
/// of its END. TS: hub/public/agent/atlas-redact.mjs:143
const PEM_MAX: i64 = 20000;
/// The rules run again until they change nothing, at most this many times. TS: hub/public/agent/atlas-redact.mjs:147
const RUNS: usize = 8;

/// Takes secrets out of one piece of text, and says how many went: the `[redacted]` added, and at
/// least one when anything was taken out, even where a rule took in a `[redacted]` the text had
/// already. Running it again on what it returns changes nothing.
/// TS: hub/public/agent/atlas-redact.mjs:260 (and `tally`, :252)
pub fn remove_secrets(text: &str) -> (String, usize) {
    let before: Vec<u16> = text.encode_utf16().collect();
    let mut took = false;
    let after = settle(&before, &mut took);
    let redacted = if took { (marks(&after) as i64 - marks(&before) as i64).max(1) as usize } else { 0 };
    // No rule cuts between the halves of a character: every match starts and ends next to an ASCII
    // character or at an end of the text, so the units always make whole characters again.
    (String::from_utf16_lossy(&after), redacted)
}

/// Runs every rule until nothing changes. Text still changing after RUNS runs is secrets built inside
/// secrets, and it goes whole. TS: hub/public/agent/atlas-redact.mjs:230
fn settle(text: &[u16], took: &mut bool) -> Vec<u16> {
    let mut t = text.to_vec();
    for _ in 0..RUNS {
        let next = once(&t);
        if next == t {
            return t;
        }
        *took = true;
        t = next;
    }
    units(MARK)
}

/// One run of every rule over the text, PEM blocks first, then RULES in their order. Each rule is given
/// with a test of the unit before a match and of its first unit, which the walk makes in line, so it
/// passes over the rest of the text without asking the rule. Each rule makes both tests again itself.
/// TS: hub/public/agent/atlas-redact.mjs:212
fn once(text: &[u16]) -> Vec<u16> {
    let dash = |_, u| u == b'-' as u16;
    let word_start = |before, u| !word(before) && word(u);
    let mut t = pem_blocks(text);
    replace_all(&mut t, dash, private_key_at);
    replace_all(&mut t, |before, u| !token(before) && one_of(u, "srwgxhnAyG1vSdlMNO"), provider_at);
    replace_all(&mut t, |before, u| !token(before) && u == b'e' as u16, jwt_at);
    replace_all(&mut t, |before, u| !word(before) && one_of(u, "apd"), device_key_at);
    replace_all(&mut t, |before, u| !word(before) && u == b'B' as u16, bearer_at);
    replace_all(&mut t, |before, u| (!scheme(before) || before == b'.' as u16) && letter(u), url_at);
    replace_all(&mut t, word_start, password_at);
    replace_all(&mut t, word_start, secret_at);
    replace_all(&mut t, word_start, key_at);
    replace_all(&mut t, |before, u| !word(before) && lower(u), camel_key_at);
    replace_all(&mut t, dash, flag_at);
    replace_all(&mut t, |before, u| !word(before) && one_of(u, "pP"), sentence_at);
    replace_all(&mut t, |before, u| !before_aws(before) && aws(u), aws_at);
    replace_all(&mut t, |before, u| !token(before) && lower_hex(u), hex_at);
    replace_all(&mut t, |before, u| !(token(before) || one_of(before, "/.")) && token(u), long_token_at);
    t
}

/// How many `[redacted]` the text has. TS: hub/public/agent/atlas-redact.mjs:149
fn marks(s: &[u16]) -> usize {
    let mark = units(MARK);
    s.windows(mark.len()).filter(|w| *w == mark.as_slice()).count()
}

// Characters, one UTF-16 unit at a time.

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn ascii(u: u16) -> Option<u8> {
    (u < 0x80).then_some(u as u8)
}

/// `\s`: JavaScript's whitespace, which takes in U+FEFF and leaves out U+0085. All of it is in the
/// Basic Multilingual Plane, so one unit is one character here.
fn space(u: u16) -> bool {
    matches!(u, 0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f)
        || u == 0x3000
        || u == 0xfeff
}

fn alnum(u: u16) -> bool {
    ascii(u).is_some_and(|b| b.is_ascii_alphanumeric())
}

/// `\w`, ASCII only.
fn word(u: u16) -> bool {
    alnum(u) || u == b'_' as u16
}

/// `[A-Za-z0-9_-]`: what a token is made of.
fn token(u: u16) -> bool {
    word(u) || u == b'-' as u16
}

fn letter(u: u16) -> bool {
    ascii(u).is_some_and(|b| b.is_ascii_alphabetic())
}

fn upper(u: u16) -> bool {
    ascii(u).is_some_and(|b| b.is_ascii_uppercase())
}

fn lower(u: u16) -> bool {
    ascii(u).is_some_and(|b| b.is_ascii_lowercase())
}

fn digit(u: u16) -> bool {
    ascii(u).is_some_and(|b| b.is_ascii_digit())
}

/// `[0-9a-f]`.
fn lower_hex(u: u16) -> bool {
    digit(u) || (b'a' as u16..=b'f' as u16).contains(&u)
}

/// `[0-9A-Z]`.
fn upper_or_digit(u: u16) -> bool {
    upper(u) || digit(u)
}

/// `[A-Za-z0-9-]`.
fn alnum_or_dash(u: u16) -> bool {
    alnum(u) || u == b'-' as u16
}

/// `[a-z0-9+.-]` under the `i` flag: what a URL's scheme is made of.
fn scheme(u: u16) -> bool {
    alnum(u) || one_of(u, "+.-")
}

/// `[A-Za-z0-9/+]`: what an AWS secret access key is made of.
fn aws(u: u16) -> bool {
    alnum(u) || one_of(u, "/+")
}

/// `[A-Za-z0-9/+=_.-]`: what an AWS key may not come straight after.
fn before_aws(u: u16) -> bool {
    alnum(u) || one_of(u, "/+=_.-")
}

fn one_of(u: u16, set: &str) -> bool {
    u < 0x80 && set.bytes().any(|b| b as u16 == u)
}

/// `[\d!-/:-@[-`{-~]`: a digit or an ASCII symbol, which a word of the language does not have.
fn symbol_or_digit(u: u16) -> bool {
    matches!(u, 0x21..=0x40 | 0x5b..=0x60 | 0x7b..=0x7e)
}

/// The unit at `i` is one `keep` says yes to.
fn at(s: &[u16], i: usize, keep: impl Fn(u16) -> bool) -> bool {
    s.get(i).is_some_and(|&u| keep(u))
}

fn is(s: &[u16], i: usize, c: u8) -> bool {
    s.get(i) == Some(&(c as u16))
}

/// Where the run of units `keep` says yes to, from `i`, ends.
fn run(s: &[u16], i: usize, keep: impl Fn(u16) -> bool) -> usize {
    let mut j = i;
    while j < s.len() && keep(s[j]) {
        j += 1;
    }
    j
}

/// `text` (ASCII) at `i`, in ASCII letters of either case when `any_case`, as under the `i` flag.
fn starts_as(s: &[u16], i: usize, text: &str, any_case: bool) -> bool {
    let b = text.as_bytes();
    i + b.len() <= s.len()
        && s[i..i + b.len()].iter().zip(b).all(|(&u, &c)| match ascii(u) {
            Some(a) if any_case => a.eq_ignore_ascii_case(&c),
            Some(a) => a == c,
            None => false,
        })
}

fn starts(s: &[u16], i: usize, text: &str) -> bool {
    starts_as(s, i, text, false)
}

fn starts_any_case(s: &[u16], i: usize, text: &str) -> bool {
    starts_as(s, i, text, true)
}

fn ends_as(s: &[u16], end: usize, text: &str, any_case: bool) -> bool {
    end >= text.len() && starts_as(s, end - text.len(), text, any_case)
}

fn equals_any_case(s: &[u16], text: &str) -> bool {
    s.len() == text.len() && starts_any_case(s, 0, text)
}

/// `\b` at `i`: a word character on one side of it and not on the other.
fn boundary(s: &[u16], i: usize) -> bool {
    (i > 0 && word(s[i - 1])) != at(s, i, word)
}

/// `(?<![...])` for the class `keep` stands for: no unit just before `i` that it says yes to.
fn after_none(s: &[u16], i: usize, keep: impl Fn(u16) -> bool) -> bool {
    i == 0 || !keep(s[i - 1])
}

/// `\b` then a word character: the start of a run of word characters, and where it ends, when it
/// is no longer than `longest`. A rule's name has a longest it can be, so the walk stops one past it.
fn word_at(s: &[u16], i: usize, longest: usize) -> Option<usize> {
    if !(after_none(s, i, word) && at(s, i, word)) {
        return None;
    }
    let stop = s.len().min(i + longest + 1);
    let end = i + s[i..stop].iter().take_while(|&&u| word(u)).count();
    (end - i <= longest).then_some(end)
}

// Finding and swapping.

/// A match a rule found: where it ends, and what becomes of it.
struct Found {
    end: usize,
    swap: Swap,
}

enum Swap {
    /// The rule's test refused the match, which stays as it was.
    Keep,
    /// What the match has before `keep` stays, and the rest becomes `with`, then the quote the value
    /// opened with, if it had one.
    Replace { keep: usize, with: &'static str, quote: Option<u16> },
}

/// The match from `i` to `end` becomes `[redacted]`.
fn whole(i: usize, end: usize) -> Found {
    Found { end, swap: Swap::Replace { keep: i, with: MARK, quote: None } }
}

/// `${m[1]}[redacted]`: the name stays and the value from `value` to `end` goes.
fn named(value: usize, end: usize) -> Found {
    Found { end, swap: Swap::Replace { keep: value, with: MARK, quote: None } }
}

/// A match the rule's `when` test gave `ok` for, or one that stays as it was.
fn unless_refused(ok: bool, found: Found) -> Found {
    if ok {
        found
    } else {
        Found { end: found.end, swap: Swap::Keep }
    }
}

/// What `begins` is given as the unit before the start of the text. It is in no class a rule looks
/// behind for, as nothing is: a U+FFFF in the text reads the same, and the rule then looks for itself.
const NOTHING: u16 = 0xffff;

/// `String.prototype.replace` with a global expression, over `t` in place: every match `rule` finds,
/// left to right, each search starting where the last match ended. `rule` says what matches at `i`,
/// or None, and is only asked where `begins`, given the unit before `i` and the one at it, says a
/// match could start. Text with nothing to swap is left as it is, not copied.
fn replace_all(t: &mut Vec<u16>, begins: impl Fn(u16, u16) -> bool, rule: impl Fn(&[u16], usize) -> Option<Found>) {
    let s = t.as_slice();
    let mut out = Vec::new();
    let (mut i, mut copied, mut swapped) = (0, 0, false);
    loop {
        i = next_start(s, i, &begins);
        if i == s.len() {
            break;
        }
        let Some(found) = rule(s, i) else {
            i += 1;
            continue;
        };
        if let Swap::Replace { keep, with, quote } = found.swap {
            if !swapped {
                out.reserve(s.len());
                swapped = true;
            }
            out.extend_from_slice(&s[copied..keep]);
            out.extend(with.encode_utf16());
            out.extend(quote);
            copied = found.end;
        }
        i = found.end;
    }
    if swapped {
        out.extend_from_slice(&s[copied..]);
        *t = out;
    }
}

/// The first place from `i` where `begins` says a match could start, or the end of the text. Where
/// sixteen units in a row can be looked at, they are looked at together, without a branch for each,
/// which the compiler can make a few wide steps.
fn next_start(s: &[u16], mut i: usize, begins: &impl Fn(u16, u16) -> bool) -> usize {
    if i == 0 {
        if s.is_empty() || begins(NOTHING, s[0]) {
            return 0;
        }
        i = 1;
    }
    while i + 16 <= s.len() {
        let w: &[u16; 17] = s[i - 1..i + 16].try_into().expect("seventeen units");
        if (0..16).fold(false, |hit, k| hit | begins(w[k], w[k + 1])) {
            break;
        }
        i += 16;
    }
    while i < s.len() && !begins(s[i - 1], s[i]) {
        i += 1;
    }
    i
}

// PEM blocks.

/// `-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----` (or END): where the header ends. Its name
/// runs to the first character that cannot be in one, which must be the first dash: everything
/// before the dashes is in the name's class, and a dash is not. TS: hub/public/agent/atlas-redact.mjs:34
fn private_header(s: &[u16], i: usize, open: &str) -> Option<usize> {
    if !starts(s, i, open) {
        return None;
    }
    let from = i + open.len();
    let to = run(s, from, |u| upper_or_digit(u) || u == b' ' as u16);
    let name = &s[from..to];
    let private =
        ends_as(name, name.len(), "PRIVATE KEY", false) || ends_as(name, name.len(), "PRIVATE KEY BLOCK", false);
    (private && starts(s, to, "-----")).then_some(to + 5)
}

/// RULES[0], `/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g`:
/// a private key, to the first END of one or to the end of the text. TS: hub/public/agent/atlas-redact.mjs:34
fn private_key_at(s: &[u16], i: usize) -> Option<Found> {
    let mut j = private_header(s, i, "-----BEGIN ")?;
    loop {
        if j == s.len() {
            return Some(whole(i, j));
        }
        if let Some(end) = private_header(s, j, "-----END ") {
            return Some(whole(i, end));
        }
        j += 1;
    }
}

/// HEAD, `/-----(?=(BEGIN|END) ([A-Z0-9 ]{1,40})-----)/g`, at `i`: whether it begins a block, and the
/// name. The name is the whole run of name characters, at most 40: `{1,40}` giving one back leaves a
/// name character where the dashes must be. TS: hub/public/agent/atlas-redact.mjs:159
fn pem_head(s: &[u16], i: usize) -> Option<(bool, usize, usize)> {
    if !starts(s, i, "-----") {
        return None;
    }
    let (begin, from) = if starts(s, i + 5, "BEGIN ") {
        (true, i + 11)
    } else if starts(s, i + 5, "END ") {
        (false, i + 9)
    } else {
        return None;
    };
    let mut to = from;
    while to < s.len() && to - from <= 40 && (upper_or_digit(s[to]) || s[to] == b' ' as u16) {
        to += 1;
    }
    (to > from && to - from <= 40 && starts(s, to, "-----")).then_some((begin, from, to))
}

/// A BEGIN not yet closed: where it starts in the text and in the text as cut so far, and where its
/// header ends.
struct Open<'a> {
    name: &'a [u16],
    at: usize,
    start: i64,
    head_end: usize,
}

/// Any PEM block that begins and ends with the same name, in one walk over the text. An END closes
/// the oldest BEGIN of its name within PEM_MAX of it, counting what was already taken out inside as
/// gone, so a block nested in another goes in the same run as the one around it. A BEGIN with nothing
/// in reach stays open for a later END. TS: hub/public/agent/atlas-redact.mjs:158
fn pem_blocks(s: &[u16]) -> Vec<u16> {
    let mark = MARK.len() as i64;
    // Blocks taken out, in order, as (start, end) in `s`; one that closes around others replaces them.
    let mut cut: Vec<(usize, usize)> = Vec::new();
    // How much shorter the blocks in `cut` make the text.
    let mut shorter: i64 = 0;
    // Every BEGIN seen; `open` and `by_name` hold the ones still open, oldest first.
    let mut entries: Vec<Open> = Vec::new();
    let mut open: Vec<usize> = Vec::new();
    let mut by_name: HashMap<&[u16], Vec<usize>> = HashMap::new();
    let mut i = 0;
    while i + 5 <= s.len() {
        let Some((begin, from, to)) = pem_head(s, i) else {
            i += 1;
            continue;
        };
        let at = i;
        // The match is the five dashes alone: the next search starts after them.
        i += 5;
        if cut.last().is_some_and(|&(_, end)| at < end) {
            continue; // inside a block already taken out
        }
        let name = &s[from..to];
        let head_end = to + 5;
        if begin {
            entries.push(Open { name, at, start: at as i64 - shorter, head_end });
            open.push(entries.len() - 1);
            by_name.entry(name).or_default().push(entries.len() - 1);
            continue;
        }
        let Some(mine) = by_name.get(name).filter(|mine| !mine.is_empty()) else { continue };
        // The oldest open BEGIN of this name within reach, whose header ends before this END starts.
        let reach = at as i64 - shorter - PEM_MAX;
        let (mut lo, mut hi) = (0, mine.len());
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if entries[mine[mid]].start < reach {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let Some(&first) = mine.get(lo) else { continue };
        let (begin_at, begin_head_end) = (entries[first].at, entries[first].head_end);
        if begin_head_end > at {
            continue;
        }
        while let Some(&(start, end)) = cut.last().filter(|&&(start, _)| start >= begin_at) {
            cut.pop();
            shorter -= (end - start) as i64 - mark;
        }
        cut.push((begin_at, head_end));
        shorter += (head_end - begin_at) as i64 - mark;
        // Everything opened since is inside the block, and gone with it.
        while let Some(&last) = open.last().filter(|&&last| entries[last].at >= begin_at) {
            open.pop();
            if let Some(same) = by_name.get_mut(entries[last].name) {
                same.pop();
            }
        }
    }
    let mut out = Vec::with_capacity(s.len());
    let mut from = 0;
    for &(start, end) in &cut {
        out.extend_from_slice(&s[from.min(start)..start]);
        out.extend(MARK.encode_utf16());
        from = end;
    }
    out.extend_from_slice(&s[from.min(s.len())..]);
    out
}

// Keys and tokens that begin with their provider's name.

/// What a provider's key has after its prefix.
enum Tail {
    /// `[class]{min,}`: the whole run of the class, which must not stop at a token character, as
    /// `(?![A-Za-z0-9_-])` follows. Giving one back leaves a class character, a token one, after it.
    AtLeast(fn(u16) -> bool, usize),
    /// `[class]{n}`, then no token character.
    Exactly(fn(u16) -> bool, usize),
    /// Slack's `[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]{16,}`, after the T.
    Slack,
    /// SendGrid's `[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}`, after `SG.`.
    TwoParts,
    /// Discord's `[A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.(?:[A-Za-z0-9_-]{38}|[A-Za-z0-9_-]{27})`, after its
    /// first letter. Each part is the whole run of token characters, as a dot or no token character must follow it.
    Discord,
}

/// Each prefix, with `[...]` for any one of the characters inside, and what follows it. An
/// alternation in the source is written out as one line for each of its words: they never begin the
/// same text. `sk-(?:proj-|live-|test-|or-v1-)?[A-Za-z0-9_-]{24,}` is `sk-` and 24 token characters,
/// as each of those words is token characters too and the run ends in the same place.
/// TS: hub/public/agent/atlas-redact.mjs:40
const PROVIDERS: &[(&str, Tail)] = &[
    ("sk-ant-", Tail::AtLeast(token, 20)),
    ("sk-", Tail::AtLeast(token, 24)),
    ("[sr]k_live_", Tail::AtLeast(alnum, 16)),
    ("[sr]k_test_", Tail::AtLeast(alnum, 16)),
    ("whsec_", Tail::AtLeast(alnum, 24)),
    ("gh[pousr]_", Tail::AtLeast(alnum, 30)),
    ("github_pat_", Tail::AtLeast(word, 40)),
    ("glpat-", Tail::AtLeast(token, 16)),
    ("xox[abeoprs]-", Tail::AtLeast(alnum_or_dash, 10)),
    ("xapp-[0123456789]-", Tail::AtLeast(alnum_or_dash, 16)),
    ("https://hooks.slack.com/services/T", Tail::Slack),
    ("npm_", Tail::AtLeast(alnum, 30)),
    ("A[KS]IA", Tail::Exactly(upper_or_digit, 16)),
    ("AIza", Tail::Exactly(token, 35)),
    ("ya29.", Tail::AtLeast(token, 20)),
    ("GOCSPX-", Tail::AtLeast(token, 20)),
    ("1//0", Tail::AtLeast(token, 30)),
    ("hf_", Tail::AtLeast(alnum, 30)),
    ("vc[pikra]_", Tail::AtLeast(alnum, 20)),
    ("SG.", Tail::TwoParts),
    ("SK", Tail::Exactly(lower_hex, 32)),
    ("shpat_", Tail::Exactly(lower_hex, 32)),
    ("shpca_", Tail::Exactly(lower_hex, 32)),
    ("shppa_", Tail::Exactly(lower_hex, 32)),
    ("shpss_", Tail::Exactly(lower_hex, 32)),
    ("dop_v1_", Tail::Exactly(lower_hex, 64)),
    ("sbp_", Tail::Exactly(lower_hex, 40)),
    ("lin_api_", Tail::AtLeast(alnum, 30)),
    ("secret_", Tail::AtLeast(alnum, 36)),
    ("ntn_", Tail::AtLeast(alnum, 36)),
    ("[MNO]", Tail::Discord),
];

/// `pattern` at `i`, where `[...]` stands for any one of the characters inside: where it ends.
fn prefix_at(s: &[u16], i: usize, pattern: &str) -> Option<usize> {
    let p = pattern.as_bytes();
    let (mut j, mut k) = (i, 0);
    while k < p.len() {
        let u = *s.get(j)?;
        if p[k] == b'[' {
            let close = k + p[k..].iter().position(|&b| b == b']')?;
            if !one_of(u, &pattern[k + 1..close]) {
                return None;
            }
            k = close + 1;
        } else {
            if u != p[k] as u16 {
                return None;
            }
            k += 1;
        }
        j += 1;
    }
    Some(j)
}

/// `[class]{min,}` from `i`, then a unit that is not a token character, or the end.
fn at_least(s: &[u16], i: usize, class: fn(u16) -> bool, min: usize) -> Option<usize> {
    let end = run(s, i, class);
    (end - i >= min && !at(s, end, token)).then_some(end)
}

fn tail_end(s: &[u16], i: usize, tail: &Tail) -> Option<usize> {
    match *tail {
        Tail::AtLeast(class, min) => at_least(s, i, class, min),
        Tail::Exactly(class, n) => {
            let end = i + n;
            (end <= s.len() && s[i..end].iter().all(|&u| class(u)) && !at(s, end, token)).then_some(end)
        }
        Tail::Slack => {
            // Each `[A-Z0-9]+` is the whole run, as a slash must follow it.
            let team = run(s, i, upper_or_digit);
            if team == i || !starts(s, team, "/B") {
                return None;
            }
            let bot = run(s, team + 2, upper_or_digit);
            if bot == team + 2 || !is(s, bot, b'/') {
                return None;
            }
            at_least(s, bot + 1, alnum, 16)
        }
        Tail::TwoParts => {
            let first = run(s, i, token);
            (first - i >= 20 && is(s, first, b'.')).then_some(())?;
            at_least(s, first + 1, token, 20)
        }
        Tail::Discord => {
            let first = run(s, i, token);
            ((23..=25).contains(&(first - i)) && is(s, first, b'.')).then_some(())?;
            let second = run(s, first + 1, token);
            (second - (first + 1) == 6 && is(s, second, b'.')).then_some(())?;
            let third = run(s, second + 1, token);
            [27, 38].contains(&(third - (second + 1))).then_some(third)
        }
    }
}

/// RULES[1], `(?<![A-Za-z0-9_-])(?:sk-ant-...|...)(?![A-Za-z0-9_-])`: a key that begins with its
/// provider's prefix, the first of them that matches. TS: hub/public/agent/atlas-redact.mjs:37
fn provider_at(s: &[u16], i: usize) -> Option<Found> {
    if !after_none(s, i, token) || !at(s, i, |u| one_of(u, "srwgxhnAyG1vSdlMNO")) {
        return None;
    }
    PROVIDERS.iter().find_map(|(prefix, tail)| tail_end(s, prefix_at(s, i, prefix)?, tail)).map(|end| whole(i, end))
}

/// RULES[2], `/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]*){1,4}/g`:
/// a JWT. Each part is the whole run of token characters, as a dot must follow the first two, and
/// the match takes up to four more dotted parts. TS: hub/public/agent/atlas-redact.mjs:73
fn jwt_at(s: &[u16], i: usize) -> Option<Found> {
    if !after_none(s, i, token) || !starts(s, i, "eyJ") {
        return None;
    }
    let header = run(s, i + 3, token);
    if header - (i + 3) < 5 || !is(s, header, b'.') {
        return None;
    }
    let payload = run(s, header + 1, token);
    if payload - (header + 1) < 2 || !is(s, payload, b'.') {
        return None;
    }
    let mut end = payload;
    for _ in 0..4 {
        if !is(s, end, b'.') {
            break;
        }
        end = run(s, end + 1, token);
    }
    Some(whole(i, end))
}

/// RULES[3], `/\batlas_[A-Za-z0-9_-]{30,}|\b(?:prod|dev|preview):[a-z0-9-]+\|[A-Za-z0-9+/=_-]{20,}/g`:
/// a KRNL OS device key, or a Convex deploy key. TS: hub/public/agent/atlas-redact.mjs:75
fn device_key_at(s: &[u16], i: usize) -> Option<Found> {
    if !boundary(s, i) {
        return None;
    }
    if starts(s, i, "atlas_") {
        let end = run(s, i + 6, token);
        return (end - (i + 6) >= 30).then(|| whole(i, end));
    }
    let name = ["prod", "dev", "preview"].iter().find(|name| starts(s, i, name))?;
    let from = i + name.len();
    if !is(s, from, b':') {
        return None;
    }
    // `[a-z0-9-]+` is the whole run, as a bar must follow it.
    let deployment = run(s, from + 1, |u| lower(u) || digit(u) || u == b'-' as u16);
    if deployment == from + 1 || !is(s, deployment, b'|') {
        return None;
    }
    let end = run(s, deployment + 1, |u| alnum(u) || one_of(u, "+/=_-"));
    (end - (deployment + 1) >= 20).then(|| whole(i, end))
}

/// RULES[4], `/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g`, made `${m[1]} [redacted]`.
/// TS: hub/public/agent/atlas-redact.mjs:76
fn bearer_at(s: &[u16], i: usize) -> Option<Found> {
    if !boundary(s, i) {
        return None;
    }
    let scheme = if starts(s, i, "Bearer") {
        i + 6
    } else if starts(s, i, "Basic") {
        i + 5
    } else {
        return None;
    };
    let gap = run(s, scheme, space);
    let end = run(s, gap, |u| alnum(u) || one_of(u, "._~+/=-"));
    (gap > scheme && end - gap >= 20)
        .then_some(Found { end, swap: Swap::Replace { keep: scheme, with: " [redacted]", quote: None } })
}

/// RULES[5], `/(?:(?<![a-z0-9+.-])|(?<=\[(?:redacted|blob)\]\.))([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)(?!\[redacted\]@)[^\s@/]{3,}@/gi`:
/// user:password@ in a URL, made `${m[1]}[redacted]@`. The scheme, the user and the password are
/// each the whole run of what they may have, as `://`, `:` and `@` must follow them and none of
/// them can be in the run before it. The scheme may also follow a dot after a `[redacted]` or
/// `[blob]`, in either case. TS: hub/public/agent/atlas-redact.mjs:79
fn url_at(s: &[u16], i: usize) -> Option<Found> {
    let after_mark = ends_as(s, i, "[redacted].", true) || ends_as(s, i, "[blob].", true);
    if !(after_none(s, i, scheme) || after_mark) || !at(s, i, letter) {
        return None;
    }
    let colon = run(s, i, scheme);
    if !starts(s, colon, "://") {
        return None;
    }
    // The user may be empty, as in `redis://:password@host`.
    let user = run(s, colon + 3, |u| !(space(u) || one_of(u, ":/@")));
    if !is(s, user, b':') || starts_any_case(s, user + 1, "[redacted]@") {
        return None;
    }
    let password = run(s, user + 1, |u| !(space(u) || one_of(u, "@/")));
    (password - (user + 1) >= 3 && is(s, password, b'@')).then_some(Found {
        end: password + 1,
        swap: Swap::Replace { keep: user + 1, with: "[redacted]@", quote: None },
    })
}

// Values named for a secret.

/// OP, `\s*(?:["']\s*)?[:=]\s*["']?`, from the end of a name: where the value starts. Each run of
/// spaces is read whole: giving one back leaves a space where the next part needs a quote, a `:` or
/// `=`, or a value character, none of which is a space. TS: hub/public/agent/atlas-redact.mjs:22
fn op_end(s: &[u16], i: usize) -> Option<usize> {
    let quote = |u: u16| one_of(u, "\"'");
    let mut j = run(s, i, space);
    if at(s, j, quote) {
        j = run(s, j + 1, space);
    }
    if !(is(s, j, b':') || is(s, j, b'=')) {
        return None;
    }
    j = run(s, j + 1, space);
    // A quote here starts the value after it, as a value cannot begin with one.
    Some(if at(s, j, quote) { j + 1 } else { j })
}

/// VALUE(min), `(?!\[redacted\])([^\s"'`,;)}\]]{min,}(?:(?<=\[(?:redacted|blob))\])?)`, from `i`: where
/// it ends. It runs to the first `]`, and takes that `]` when it closes a `[redacted]` or `[blob]` the
/// value ends in. The `[redacted]` and `[blob]` are read in either case when the rule has the `i` flag.
/// TS: hub/public/agent/atlas-redact.mjs:25
fn value_end(s: &[u16], i: usize, min: usize, any_case: bool) -> Option<usize> {
    if starts_as(s, i, MARK, any_case) {
        return None;
    }
    let end = run(s, i, |u| !(space(u) || one_of(u, "\"'`,;)}]")));
    if end - i < min {
        return None;
    }
    let closes = is(s, end, b']') && (ends_as(s, end, "[redacted", any_case) || ends_as(s, end, "[blob", any_case));
    Some(if closes { end + 1 } else { end })
}

/// OP and VALUE(min) after a name that ends at `name`: where the value starts and ends.
fn op_value(s: &[u16], name: usize, min: usize, any_case: bool) -> Option<(usize, usize)> {
    let value = op_end(s, name)?;
    Some((value, value_end(s, value, min, any_case)?))
}

/// `[A-Za-z0-9_]{0,40}(?:WORD|...)[A-Za-z0-9_]{0,40}` in either case, over the whole of a name: one
/// of the words in it, with at most 40 characters before it and 40 after.
fn named_for(name: &[u16], words: &[&str]) -> bool {
    (0..=name.len().min(40))
        .any(|p| words.iter().any(|w| starts_any_case(name, p, w) && name.len() - p - w.len() <= 40))
}

/// `(?:[A-Za-z0-9]{1,20}_){0,4}(?:WORD|...)(?:_[A-Za-z0-9]{1,20}){0,4}` in either case, over the whole of
/// a name: parts of 1 to 20 letters and digits joined by `_`, one of them a word of its own with at most
/// four parts before it and four after.
fn part_named(name: &[u16], words: &[&str]) -> bool {
    let parts = || name.split(|&u| u == b'_' as u16);
    let count = parts().count();
    count <= 9
        && parts().all(|p| (1..=20).contains(&p.len()))
        && parts().enumerate().any(|(j, p)| j <= 4 && count - 1 - j <= 4 && words.iter().any(|w| equals_any_case(p, w)))
}

/// NOT_A_PASSWORD: what follows "password:" that is a word of the language, or of the code, and not a
/// password. TS: hub/public/agent/atlas-redact.mjs:27
fn not_a_password(value: &[u16]) -> bool {
    [
        "true",
        "false",
        "null",
        "none",
        "undefined",
        "string",
        "number",
        "boolean",
        "required",
        "optional",
        "hidden",
        "empty",
        "input",
        "text",
        "field",
        "here",
        "your",
        "the",
        "this",
        "that",
        "and",
        "for",
        "with",
    ]
    .iter()
    .any(|w| equals_any_case(value, w))
}

/// CODE, `/[()]|=>|^(?:\$\{?[A-Za-z_]\w*\}?$|<|\{\{|process\.env|import\.meta|os\.environ|env\.)/`: a
/// value that is code reading a secret from somewhere, not the secret. TS: hub/public/agent/atlas-redact.mjs:29
fn code(value: &[u16]) -> bool {
    let has = |text: &str| (0..value.len()).any(|i| starts(value, i, text));
    has("(")
        || has(")")
        || has("=>")
        || variable(value)
        || ["<", "{{", "process.env", "import.meta", "os.environ", "env."].iter().any(|p| starts(value, 0, p))
}

/// `^\$\{?[A-Za-z_]\w*\}?$`: the whole value is `$NAME` or `${NAME}`.
fn variable(value: &[u16]) -> bool {
    if !is(value, 0, b'$') {
        return false;
    }
    let mut j = if is(value, 1, b'{') { 2 } else { 1 };
    if !at(value, j, |u| letter(u) || u == b'_' as u16) {
        return false;
    }
    j = run(value, j, word);
    if is(value, j, b'}') {
        j += 1;
    }
    j == value.len()
}

/// RULES[6], `\b([A-Za-z0-9_]{0,40}(?:PASSWORD|PASSWD|PASSPHRASE|PASSCODE)[A-Za-z0-9_]{0,40}OP|(?:[A-Za-z0-9]{1,20}_){0,4}(?:PASS|PWD)(?:_[A-Za-z0-9]{1,20}){0,4}OP)VALUE(3)`
/// with `gi`, made `${m[1]}[redacted]`. The name is a whole word: OP begins with what no word has.
/// A short value still counts, so long as it is not a word of the language. TS: hub/public/agent/atlas-redact.mjs:82
fn password_at(s: &[u16], i: usize) -> Option<Found> {
    // 40, PASSPHRASE and 40; or five parts of 20 each side of PASS, joined by `_`.
    let name = word_at(s, i, 4 * 21 + 4 + 4 * 21)?;
    let words = &s[i..name];
    if !(named_for(words, &["PASSWORD", "PASSWD", "PASSPHRASE", "PASSCODE"]) || part_named(words, &["PASS", "PWD"])) {
        return None;
    }
    let (value, end) = op_value(s, name, 3, true)?;
    let (m1, m2) = (&s[i..value], &s[value..end]);
    // TS: hub/public/agent/atlas-redact.mjs:87
    let ok = !not_a_password(m2)
        && (m1.contains(&(b'=' as u16))
            || m2.len() >= 8
            || m1.last().is_some_and(|&u| one_of(u, "\"'"))
            || m2.iter().any(|&u| symbol_or_digit(u)));
    Some(unless_refused(ok, named(value, end)))
}

/// RULES[7], `\b([A-Za-z0-9_]{0,40}(?:API_?KEY|SECRET|TOKEN|PRIVATE_?KEY|ACCESS_?KEY|ACCOUNT_?KEY|CREDENTIALS?)[A-Za-z0-9_]{0,40}OP)VALUE(8)`
/// with `gi`, made `${m[1]}[redacted]` unless the value is code. TS: hub/public/agent/atlas-redact.mjs:91
fn secret_at(s: &[u16], i: usize) -> Option<Found> {
    let name = word_at(s, i, 40 + "CREDENTIALS".len() + 40)?;
    let words = [
        "APIKEY",
        "API_KEY",
        "SECRET",
        "TOKEN",
        "PRIVATEKEY",
        "PRIVATE_KEY",
        "ACCESSKEY",
        "ACCESS_KEY",
        "ACCOUNTKEY",
        "ACCOUNT_KEY",
        "CREDENTIAL",
        "CREDENTIALS",
    ];
    if !named_for(&s[i..name], &words) {
        return None;
    }
    let (value, end) = op_value(s, name, 8, true)?;
    Some(unless_refused(!code(&s[value..end]), named(value, end)))
}

/// RULES[8], `\b((?:[A-Za-z0-9]{1,20}_){0,4}KEY(?:_[A-Za-z0-9]{1,20}){0,4}OP)VALUE(8)` with `gi`: a name
/// with KEY as a part of its own (STRIPE_KEY), but not keyboard or monkey. TS: hub/public/agent/atlas-redact.mjs:97
fn key_at(s: &[u16], i: usize) -> Option<Found> {
    let name = word_at(s, i, 4 * 21 + 3 + 4 * 21)?;
    if !part_named(&s[i..name], &["KEY"]) {
        return None;
    }
    let (value, end) = op_value(s, name, 8, true)?;
    Some(unless_refused(!code(&s[value..end]), named(value, end)))
}

/// RULES[9], `\b([a-z][A-Za-z0-9]{0,40}Key(?![a-z])OP)VALUE(8)` with `g` alone: a camel-case name
/// ending in Key (apiKey). The name is the whole run of letters and digits, which must end in Key, and
/// `[redacted]` is read in this case only. TS: hub/public/agent/atlas-redact.mjs:102
fn camel_key_at(s: &[u16], i: usize) -> Option<Found> {
    if !after_none(s, i, word) || !at(s, i, lower) {
        return None;
    }
    let name = run(s, i, alnum);
    if !(4..=44).contains(&(name - i)) || !starts(s, name - 3, "Key") {
        return None;
    }
    let (value, end) = op_value(s, name, 8, false)?;
    Some(unless_refused(!code(&s[value..end]), named(value, end)))
}

/// RULES[10], `/(--(?:password|passwd|pass|passphrase|token|secret|api-?key|access-?key|auth-?token)(?:=|\s+)["']?)(?!\[redacted\])[^\s"'`;|&]{3,}/gi`:
/// a command-line flag, made `${m[1]}[redacted]`. A flag's name must be followed by `=` or a space, so
/// one alone fits where its text is, and the spaces are read whole. TS: hub/public/agent/atlas-redact.mjs:108
fn flag_at(s: &[u16], i: usize) -> Option<Found> {
    if !starts(s, i, "--") {
        return None;
    }
    let names = [
        "password",
        "passwd",
        "pass",
        "passphrase",
        "token",
        "secret",
        "api-key",
        "apikey",
        "access-key",
        "accesskey",
        "auth-token",
        "authtoken",
    ];
    names.iter().find_map(|name| {
        let after = i + 2 + name.len();
        if !starts_any_case(s, i + 2, name) {
            return None;
        }
        let mut value = if is(s, after, b'=') { after + 1 } else { run(s, after, space) };
        if value == after {
            return None;
        }
        if at(s, value, |u| one_of(u, "\"'")) {
            value += 1;
        }
        if starts_any_case(s, value, MARK) {
            return None;
        }
        let end = run(s, value, |u| !(space(u) || one_of(u, "\"'`;|&")));
        (end - value >= 3).then(|| named(value, end))
    })
}

/// RULES[11], `/\b((?:pass(?:word|wd|phrase|code)|pwd)\s*(?:is|was|:)\s+)(["'`]?)(?!\[redacted\])([^\s"'`,;]{3,})\2/gi`:
/// "the password is hunter2", made `${m[1]}${m[2]}[redacted]${m[2]}`. A quoted value must end at the
/// same quote; giving back characters cannot find one, as the value has no quotes. Unquoted, it needs a
/// digit or a symbol. TS: hub/public/agent/atlas-redact.mjs:114
fn sentence_at(s: &[u16], i: usize) -> Option<Found> {
    if !boundary(s, i) {
        return None;
    }
    let word = ["password", "passwd", "passphrase", "passcode", "pwd"].iter().find(|w| starts_any_case(s, i, w))?;
    let verb = run(s, i + word.len(), space);
    let verb_end = if starts_any_case(s, verb, "is") {
        verb + 2
    } else if starts_any_case(s, verb, "was") {
        verb + 3
    } else if is(s, verb, b':') {
        verb + 1
    } else {
        return None;
    };
    let gap = run(s, verb_end, space);
    if gap == verb_end {
        return None;
    }
    let quote = s.get(gap).copied().filter(|&u| one_of(u, "\"'`"));
    let value = gap + usize::from(quote.is_some());
    if starts_any_case(s, value, MARK) {
        return None;
    }
    let end = run(s, value, |u| !(space(u) || one_of(u, "\"'`,;")));
    if end - value < 3 {
        return None;
    }
    let swap = Swap::Replace { keep: value, with: MARK, quote };
    match quote {
        Some(q) => (s.get(end) == Some(&q)).then_some(Found { end: end + 1, swap }),
        None => Some(unless_refused(s[value..end].iter().any(|&u| symbol_or_digit(u)), Found { end, swap })),
    }
}

// Shapes that are keys whatever they are called.

/// RULES[12], `/(?<![A-Za-z0-9/+=_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_-]|\.(?![\s)\]}"'`]|\[(?:redacted|blob)\]|$))/g`:
/// an AWS secret access key, forty base64 characters with a / or a + that a path or a word would not
/// have. A dot after it counts only where it ends a sentence or where what came after it was taken out.
/// TS: hub/public/agent/atlas-redact.mjs:122
fn aws_at(s: &[u16], i: usize) -> Option<Found> {
    if !after_none(s, i, before_aws) {
        return None;
    }
    let end = i + 40;
    if end > s.len() || !s[i..end].iter().all(|&u| aws(u)) || at(s, end, |u| alnum(u) || one_of(u, "/+=_-")) {
        return None;
    }
    if is(s, end, b'.') {
        let next = end + 1;
        let closes = next == s.len()
            || at(s, next, |u| space(u) || one_of(u, ")]}\"'`"))
            || starts(s, next, "[redacted]")
            || starts(s, next, "[blob]");
        if !closes {
            return None;
        }
    }
    // TS: hub/public/agent/atlas-redact.mjs:124
    let key = &s[i..end];
    let has = |keep: fn(u16) -> bool| key.iter().any(|&u| keep(u));
    let ok = has(upper)
        && has(lower)
        && has(digit)
        && has(|u| one_of(u, "/+"))
        && !key.windows(7).any(|w| w.iter().all(|&u| lower(u)));
    Some(unless_refused(ok, whole(i, end)))
}

/// What a commit id may be written after: `commit`, `sha1`, `git show` and the like.
const COMMIT_WORDS: [&str; 19] = [
    "commit",
    "sha",
    "sha1",
    "rev",
    "revision",
    "merge",
    "tree",
    "blob",
    "tag",
    "head",
    "parent",
    "checkout",
    "cherry-pick",
    "revert",
    "reset",
    "rebase",
    "diff",
    "show",
    "git",
];

/// HEX40_CONTEXT, `/(?:(?:commit|sha1?|...|git)[a-z]{0,3}|commits?\/|\.\.\.?)[\s:=/"'`#@(.-]*$/i`, over the
/// units before forty hex digits: a word that says a commit id follows, with up to three letters
/// after it, or a range's dots, then nothing but separators to the end. TS: hub/public/agent/atlas-redact.mjs:17
fn commit_context(s: &[u16]) -> bool {
    let separator = |u: u16| space(u) || one_of(u, ":=/\"'`#@(.-");
    // Where the separators the text ends with begin: what comes before them must end there or after.
    let mut tail = s.len();
    while tail > 0 && separator(s[tail - 1]) {
        tail -= 1;
    }
    (0..s.len()).any(|j| {
        let word = COMMIT_WORDS.iter().any(|w| {
            let end = j + w.len();
            starts_any_case(s, j, w) && (end..=run(s, end, letter).min(end + 3)).any(|x| x >= tail)
        });
        word || ["commit/", "commits/", "..", "..."].iter().any(|w| starts_any_case(s, j, w) && j + w.len() >= tail)
    })
}

/// RULES[13], `/(?<![A-Za-z0-9_-])[0-9a-f]{40}(?![A-Za-z0-9_-])/g`: forty lowercase hex digits on their
/// own, with digits and letters and at least six different ones, unless the 24 units before them say
/// it is a commit id. Those units are cut by count, so they can begin with the second half of a
/// character. TS: hub/public/agent/atlas-redact.mjs:129
fn hex_at(s: &[u16], i: usize) -> Option<Found> {
    if !after_none(s, i, token) {
        return None;
    }
    let end = i + 40;
    if end > s.len() || !s[i..end].iter().all(|&u| lower_hex(u)) || at(s, end, token) {
        return None;
    }
    // TS: hub/public/agent/atlas-redact.mjs:131
    let id = &s[i..end];
    let mut seen = [false; 128];
    id.iter().for_each(|&u| seen[u as usize] = true);
    let ok = id.iter().any(|&u| digit(u))
        && id.iter().any(|&u| lower(u))
        && seen.iter().filter(|&&b| b).count() >= 6
        && !commit_context(&s[i.saturating_sub(24)..i]);
    Some(unless_refused(ok, whole(i, end)))
}

/// RULES[14], `/(?<![\w/.-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}(?![\w/.-])/g`: any long
/// token with capitals, small letters and digits. It is the whole run of token characters, which
/// must not end at a `/` or a `.`: giving one back leaves a token character after it.
/// TS: hub/public/agent/atlas-redact.mjs:134
fn long_token_at(s: &[u16], i: usize) -> Option<Found> {
    if !after_none(s, i, |u| token(u) || one_of(u, "/.")) {
        return None;
    }
    let end = run(s, i, token);
    let t = &s[i..end];
    let mixed = t.iter().any(|&u| upper(u)) && t.iter().any(|&u| lower(u)) && t.iter().any(|&u| digit(u));
    (end - i >= 32 && mixed && !at(s, end, |u| one_of(u, "/."))).then(|| whole(i, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Forty characters the AWS rule takes, and forty hex digits that are no commit id. Both made up.
    const KEY: &str = concat!("Qw7/abcDEFghi0JKLmno", "1PQRstu2VWXyz3ABCdef");
    const HEX: &str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b";

    /// Each text comes out as today's removeSecrets makes it (node, hub/public/agent/atlas-redact.mjs),
    /// with its count, and what comes out stays as it is.
    fn check(cases: &[(&str, &str, usize)]) {
        for &(text, out, redacted) in cases {
            assert_eq!(remove_secrets(text), (out.to_owned(), redacted), "{text:?}");
            assert_eq!(remove_secrets(out), (out.to_owned(), 0), "again: {out:?}");
        }
    }

    #[test]
    fn keys_that_begin_with_their_provider_s_name() {
        check(&[
            ("key sk-ant-abcdefghijklmnopqrst", "key [redacted]", 1),
            // 19 after sk-ant-, and so 23 after sk-: too short for either.
            ("sk-ant-abcdefghijklmnopqrs", "sk-ant-abcdefghijklmnopqrs", 0),
            (concat!("AKIA", "ABCDEFGHIJKLMNOP"), "[redacted]", 1),
            ("AKIAABCDEFGHIJKLMNOPQ", "AKIAABCDEFGHIJKLMNOPQ", 0),
            ("ghp_abcdefghijklmnopqrstuvwxyzabcd", "[redacted]", 1),
            // A dash after the letters is a token character, so the key does not end there.
            ("ghp_abcdefghijklmnopqrstuvwxyzabcd-", "ghp_abcdefghijklmnopqrstuvwxyzabcd-", 0),
            ("https://hooks.slack.com/services/T0123/B0456/abcdefghijklmnop", "[redacted]", 1),
            ("eyJhbGciOi.eyJzdWIi.c2ln", "[redacted]", 1),
            ("xeyJhbGciOi.eyJzdWIi.c2ln", "xeyJhbGciOi.eyJzdWIi.c2ln", 0),
            // Two parts, then four more at most.
            ("eyJabcde.ab.1.2.3.4.5", "[redacted].5", 1),
            ("atlas_abcdefghijklmnopqrstuvwxyz0123", "[redacted]", 1),
            ("prod:my-app|abcdefghijklmnopqrst", "[redacted]", 1),
            ("Authorization: Bearer abcdefghijklmnopqrstuvwxyz", "Authorization: Bearer [redacted]", 1),
            ("postgres://admin:s3cret@db:5432", "postgres://admin:[redacted]@db:5432", 1),
            ("x://u:[REDACTED]@h", "x://u:[REDACTED]@h", 0),
            // A URL with a password and no user.
            ("redis://:s3cretpass@cache:6379", "redis://:[redacted]@cache:6379", 1),
            ("[redacted].postgres://admin:hunter2@db", "[redacted].postgres://admin:[redacted]@db", 1),
            ("[BLOB].redis://:s3cretpass@cache", "[BLOB].redis://:[redacted]@cache", 1),
            ("x.postgres://admin:hunter2@db", "x.postgres://admin:[redacted]@db", 1),
            ("ftp://:21@example.com", "ftp://:21@example.com", 0),
            // A Discord token: M, N or O, then three dotted parts.
            // Written in parts, so the file holds nothing shaped like a token.
            (
                concat!("Bot MTA4NjQ1NjE4NzQ2MjE0MjA5Ng", ".GxYz12.", "abcdefghijklmnopqrstuvwxyz0123456789AB"),
                "Bot [redacted]",
                1,
            ),
            (
                "PTA4NjQ1NjE4NzQ2MjE0MjA5Ng.GxYz12.abcdefghijklmnopqrstuvwxyz0123456789AB",
                "PTA4NjQ1NjE4NzQ2MjE0MjA5Ng.GxYz12.abcdefghijklmnopqrstuvwxyz0123456789AB",
                0,
            ),
        ]);
    }

    #[test]
    fn values_named_for_a_secret_flags_and_sentences() {
        check(&[
            ("DB_PASSWORD=hunter2", "DB_PASSWORD=[redacted]", 1),
            ("password: required", "password: required", 0),
            ("password: abcdefg", "password: abcdefg", 0),
            ("password: abcdefgh", "password: [redacted]", 1),
            ("\"password\": \"abc\"", "\"password\": \"[redacted]\"", 1),
            ("client_secret: q8w7e6r5t4y3u2i1", "client_secret: [redacted]", 1),
            ("API_KEY=${MY_API_KEY}", "API_KEY=${MY_API_KEY}", 0),
            ("TOKEN=process.env.TOKEN", "TOKEN=process.env.TOKEN", 0),
            ("max_tokens: 4096", "max_tokens: 4096", 0),
            (
                "AccountName=acme;AccountKey=Zm9vYmFyZm9vYmFyZm9vYmFy+/==;EndpointSuffix=core.windows.net",
                "AccountName=acme;AccountKey=[redacted];EndpointSuffix=core.windows.net",
                1,
            ),
            ("STRIPE_KEY=live9f3k2j4h5g6d7s8a", "STRIPE_KEY=[redacted]", 1),
            ("keyboard = createShortcut(options)", "keyboard = createShortcut(options)", 0),
            // Five parts before KEY are one too many.
            ("A_B_C_D_E_KEY=abcdefgh1", "A_B_C_D_E_KEY=abcdefgh1", 0),
            ("const apiKey = 'abcdefgh1';", "const apiKey = '[redacted]';", 1),
            // The secret rule has the `i` flag and refuses a [REDACTED]; apiKey's rule has not, and takes it.
            ("apiKey: [REDACTED]x", "apiKey: [redacted]]x", 1),
            ("pwd=ab[redacted](x)", "pwd=[redacted](x)", 1),
            ("tool --token=abcd1234efgh5678", "tool --token=[redacted]", 1),
            ("--password '[redacted]'", "--password '[redacted]'", 0),
            ("--passwords x123", "--passwords x123", 0),
            ("the password is hunter2", "the password is [redacted]", 1),
            ("The password is required", "The password is required", 0),
            ("passcode was `xyz`", "passcode was `[redacted]`", 1),
        ]);
    }

    #[test]
    fn shapes_that_are_keys_whatever_they_are_called() {
        let fine = "import page from \"src/ui/Logo2/v3/foo4/bar5/qux6/route7999.[id].tsx\";";
        let spaced = |n: usize| format!("sha{}{HEX}", " ".repeat(n));
        check(&[
            (&format!("key {KEY}."), "key [redacted].", 1),
            (&format!("{KEY}.txt"), &format!("{KEY}.txt"), 0),
            (fine, fine, 0),
            (&format!("the key {HEX} works"), "the key [redacted] works", 1),
            (&format!("commit {HEX}"), &format!("commit {HEX}"), 0),
            // `sha` and 21 spaces are the 24 units before the digits; with 22, the s is out of reach.
            (&spaced(21), &spaced(21), 0),
            (&spaced(22), &format!("sha{}[redacted]", " ".repeat(22)), 1),
            (&format!("v1..{HEX}"), &format!("v1..{HEX}"), 0),
            ("id aB3defghijklmnopqrstuvwxyz012345 end", "id [redacted] end", 1),
            ("src/aB3defghijklmnopqrstuvwxyz012345", "src/aB3defghijklmnopqrstuvwxyz012345", 0),
            ("aB3defghijklmnopqrstuvwxyz012345.ts", "aB3defghijklmnopqrstuvwxyz012345.ts", 0),
        ]);
    }

    #[test]
    fn pem_blocks_and_private_keys() {
        check(&[
            ("-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----", "[redacted]", 1),
            ("-----BEGIN PRIVATE KEY-----\nabc", "[redacted]", 1),
            ("-----BEGIN CERTIFICATE-----x-----END CERTIFICATE-----", "[redacted]", 1),
            ("-----BEGIN X-----a-----BEGIN Y-----b-----END Y-----c-----END X-----", "[redacted]", 1),
            ("-----BEGIN X-----a-----END Y-----", "-----BEGIN X-----a-----END Y-----", 0),
        ]);
        // A block counts up to PEM_MAX units from its BEGIN to the start of its END.
        let (begin, end) = ("-----BEGIN CERTIFICATE-----", "-----END CERTIFICATE-----");
        let body = format!("{}\n", "QUJD".repeat(16)).repeat(400);
        let cert = |at: usize| format!("{begin}{}{end}", &body[..at - begin.len()]);
        assert_eq!(remove_secrets(&cert(20000)), (MARK.to_owned(), 1));
        assert_eq!(remove_secrets(&cert(20001)), (cert(20001), 0));
    }

    #[test]
    fn text_is_read_in_utf16_units_and_only_ascii_folds() {
        check(&[
            // A character outside the Basic Multilingual Plane is two units: three with the a.
            ("pwd=\u{1f600}a", "pwd=[redacted]", 1),
            ("pwd=\u{1f600}", "pwd=\u{1f600}", 0),
            // U+0085 is not JavaScript whitespace; U+FEFF is.
            ("Bearer\u{85}abcdefghijklmnopqrst", "Bearer\u{85}abcdefghijklmnopqrst", 0),
            ("Bearer\u{feff}abcdefghijklmnopqrst", "Bearer [redacted]", 1),
            // Without the `u` flag a long s is no s and a Kelvin sign no K.
            ("PAS\u{17f}WORD=abc123", "PAS\u{17f}WORD=abc123", 0),
            ("\u{212a}EY=abcdefgh1", "\u{212a}EY=abcdefgh1", 0),
        ]);
    }

    #[test]
    fn the_search_goes_on_after_a_refused_match() {
        // The value éPWD is refused, and the search starts again after it: PWD = something1 inside it
        // is never tried.
        check(&[("password: \u{e9}PWD = something1", "password: \u{e9}PWD = something1", 0)]);
    }

    #[test]
    fn a_secret_inside_another_takes_a_run_more_and_past_runs_the_text_goes() {
        check(&[
            (&format!("{KEY}.{HEX}"), "[redacted].[redacted]", 2),
            (&format!("ftp://u:x!{KEY}@h"), "ftp://u:[redacted]@h", 1),
        ]);
        // Each certificate fits in PEM_MAX only once the key inside the one around it is taken out.
        let nested = |depth: usize| {
            let (begin, end) = ("-----BEGIN CERTIFICATE-----", "-----END CERTIFICATE-----");
            let mut text = format!("{begin}inner{end}");
            for _ in 0..depth {
                text = format!("{begin}{}{KEY}.{text}{end}", "!".repeat(19950));
            }
            text + " tail"
        };
        // Seven runs change it and the eighth changes nothing; at one more, the eighth still changes it.
        assert_eq!(remove_secrets(&nested(6)), ("[redacted] tail".to_owned(), 1));
        assert_eq!(remove_secrets(&nested(7)), (MARK.to_owned(), 1));
        assert_eq!(remove_secrets(&nested(12)), (MARK.to_owned(), 1));
    }

    #[test]
    fn the_count_is_above_zero_whenever_something_went() {
        check(&[
            ("http://u:abc[redacted][redacted]@ password=hunter2", "http://u:[redacted]@ password=[redacted]", 1),
            ("", "", 0),
            ("[redacted]", "[redacted]", 0),
        ]);
    }

    /// redact_cases.json: what today's atlas-redact.mjs makes of each text (tools/redact-cases.mjs
    /// writes it), the text and the count both. The file keeps each string as base64 of its UTF-8 in short
    /// runs, as the cases are made to look like keys.
    #[test]
    fn every_case_comes_out_as_todays_code_makes_it() {
        use base64::Engine;
        #[derive(serde::Deserialize)]
        struct Case {
            text: String,
            out: String,
            redacted: usize,
        }
        fn kept(s: &str) -> String {
            let bytes = base64::engine::general_purpose::STANDARD.decode(s.replace(' ', "")).unwrap();
            String::from_utf8(bytes).unwrap()
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!("redact_cases.json")).unwrap();
        assert_eq!(cases.len(), 400);
        for c in &cases {
            let (text, out) = (kept(&c.text), kept(&c.out));
            assert_eq!(remove_secrets(&text), (out, c.redacted), "{text:?}");
        }
    }
}
