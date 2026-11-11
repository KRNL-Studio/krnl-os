//! The canvas's text merge, for the replay of a board (TS: hub/convex/lib/textMerge.ts, itself
//! Rebase.mergeText in public/canvas/rebase.js). Two people who change one card's text from the same
//! starting point both keep their words (KOB-101). It must give exactly what the canvas gives, so it
//! works in whole characters as `Array.from` splits them, and `cases.json` holds what the TS makes of
//! 3,015 merges (krnl/tools/text-merge-cases.mjs).

use std::collections::{HashMap, HashSet};

/// A stretch of the old text: kept as it is, or replaced by new characters.
#[derive(Clone, Debug, PartialEq)]
enum Run {
    Kept(usize),
    Changed(usize, Vec<char>),
}

impl Run {
    /// How many characters of the old text the run covers (TS `r[1]`).
    fn len(&self) -> usize {
        match self {
            Run::Kept(n) | Run::Changed(n, _) => *n,
        }
    }
}

/// A change at one place: [at, characters deleted, characters inserted].
type Hunk = (usize, usize, Vec<char>);

// Past this many single edits the two texts are simply different: one replacement.
const MOST_EDITS: usize = 1000;

/// `base` is what both started from, `theirs` what the board holds now, `mine` what this edit wrote.
/// Every character either one added is kept, theirs first where both wrote at one place, and a
/// character either one deleted stays deleted.
// TS: hub/convex/lib/textMerge.ts:14 (mergeText)
pub(crate) fn merge_text(base: &str, theirs: &str, mine: &str) -> String {
    if theirs == base || theirs == mine {
        return mine.to_owned();
    }
    if mine == base {
        return theirs.to_owned();
    }
    let from: Vec<char> = base.chars().collect();
    let (a_added, a_gone) = changes(&from, &theirs.chars().collect::<Vec<_>>());
    let (b_added, b_gone) = changes(&from, &mine.chars().collect::<Vec<_>>());
    let mut out = String::new();
    for p in 0..=from.len() {
        out.extend(a_added.get(&p).into_iter().flatten());
        out.extend(b_added.get(&p).into_iter().flatten());
        if p < from.len() && !a_gone.contains(&p) && !b_gone.contains(&p) {
            out.push(from[p]);
        }
    }
    out
}

/// What turns `a` into `b`: the text added before each place in `a`, and the places deleted.
// TS: textMerge.ts:29 (changes)
fn changes(a: &[char], b: &[char]) -> (HashMap<usize, Vec<char>>, HashSet<usize>) {
    let mut added: HashMap<usize, Vec<char>> = HashMap::new();
    let mut gone = HashSet::new();
    for (at, cut, put) in hunks(a, b) {
        if !put.is_empty() {
            added.entry(at).or_default().extend(put);
        }
        gone.extend(at..at + cut);
    }
    (added, gone)
}

/// The changes from `a` to `b`, in order. A short stretch left alone between two larger changes joins
/// them, as on the canvas.
// TS: textMerge.ts:44 (hunks)
fn hunks(a: &[char], b: &[char]) -> Vec<Hunk> {
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end = 0;
    while end < a.len() - start && end < b.len() - start && a[a.len() - 1 - end] == b[b.len() - 1 - end] {
        end += 1;
    }
    let x = &a[start..a.len() - end];
    let y = &b[start..b.len() - end];
    if x.is_empty() && y.is_empty() {
        return Vec::new();
    }
    let mut runs = diff(x, y).unwrap_or_else(|| vec![Run::Changed(x.len(), y.to_vec())]);
    // TS walks `i` from 1 while `i < runs.length - 1`, and after a join steps back to max(0, i - 3)
    // before its loop adds one.
    let mut i = 1;
    while i + 1 < runs.len() {
        let joined = match (&runs[i - 1], &runs[i], &runs[i + 1]) {
            (Run::Changed(b_cut, b_put), Run::Kept(kept), Run::Changed(a_cut, a_put))
                if *kept <= (*b_cut).max(b_put.len()) && *kept <= (*a_cut).max(a_put.len()) =>
            {
                let at: usize = runs[..i - 1].iter().map(Run::len).sum();
                let same = &x[at + b_cut..at + b_cut + kept];
                let put = b_put.iter().chain(same).chain(a_put).copied().collect();
                Some(Run::Changed(b_cut + kept + a_cut, put))
            }
            _ => None,
        };
        match joined {
            Some(run) => {
                runs.splice(i - 1..i + 2, [run]);
                i = i.saturating_sub(3) + 1;
            }
            None => i += 1,
        }
    }
    let mut out: Vec<Hunk> = Vec::new();
    let mut at = start;
    for r in runs {
        let len = r.len();
        if let Run::Changed(cut, put) = r {
            let floor = out.last().map_or(0, |(at, cut, _)| at + cut);
            out.push(left_of_space(a, (at, cut, put), floor));
        }
        at += len;
    }
    out
}

/// JavaScript's `\s`: Unicode's white space without U+0085, and U+FEFF.
fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// A word added or deleted next to a space takes the space before it, as on the canvas.
// TS: textMerge.ts:76 (leftOfSpace)
fn left_of_space(a: &[char], (mut at, cut, mut put): Hunk, floor: usize) -> Hunk {
    if cut > 0 && !put.is_empty() {
        return (at, cut, put);
    }
    while at > floor && js_space(a[at - 1]) {
        if cut > 0 && a[at - 1] == a[at + cut - 1] {
            at -= 1;
        } else if cut == 0 && Some(&a[at - 1]) == put.last() {
            put.pop();
            put.insert(0, a[at - 1]);
            at -= 1;
        } else {
            break;
        }
    }
    (at, cut, put)
}

/// Myers' shortest edit script from x to y as runs, or None past MOST_EDITS.
// TS: textMerge.ts:94 (diff)
fn diff(x: &[char], y: &[char]) -> Option<Vec<Run>> {
    let (n, m) = (x.len() as i64, y.len() as i64);
    let off = MOST_EDITS as i64 + 1;
    let mut v = vec![0i64; 2 * MOST_EDITS + 3];
    let mut trace: Vec<Vec<i64>> = Vec::new();
    for d in 0..=MOST_EDITS as i64 {
        trace.push(v[(off - d - 1) as usize..(off + d + 2) as usize].to_vec());
        let mut k = -d;
        while k <= d {
            let at = |k: i64| v[(off + k) as usize];
            let mut i = if k == -d || (k != d && at(k - 1) < at(k + 1)) { at(k + 1) } else { at(k - 1) + 1 };
            let mut j = i - k;
            while i < n && j < m && x[i as usize] == y[j as usize] {
                i += 1;
                j += 1;
            }
            v[(off + k) as usize] = i;
            if i >= n && j >= m {
                return Some(runs_of(&trace, d, x, y));
            }
            k += 2;
        }
    }
    None
}

enum Step {
    Kept,
    Deleted,
    Inserted(char),
}

/// Walk the trace back from the end into runs of kept and changed characters.
// TS: textMerge.ts:119 (runsOf)
fn runs_of(trace: &[Vec<i64>], last: i64, x: &[char], y: &[char]) -> Vec<Run> {
    let mut steps = Vec::new();
    let (mut i, mut j) = (x.len() as i64, y.len() as i64);
    for d in (1..=last).rev() {
        let v = &trace[d as usize];
        let at = |k: i64| v[(k + d + 1) as usize];
        let k = i - j;
        let down = k == -d || (k != d && at(k - 1) < at(k + 1));
        let pk = if down { k + 1 } else { k - 1 };
        let pi = at(pk);
        let pj = pi - pk;
        while i > pi + i64::from(!down) && j > pj + i64::from(down) {
            steps.push(Step::Kept);
            i -= 1;
            j -= 1;
        }
        if down {
            steps.push(Step::Inserted(y[pj as usize]));
            j -= 1;
        } else {
            steps.push(Step::Deleted);
            i -= 1;
        }
    }
    while i > 0 && j > 0 {
        steps.push(Step::Kept);
        i -= 1;
        j -= 1;
    }
    let mut runs: Vec<Run> = Vec::new();
    for step in steps.into_iter().rev() {
        match (step, runs.last_mut()) {
            (Step::Kept, Some(Run::Kept(n))) => *n += 1,
            (Step::Kept, _) => runs.push(Run::Kept(1)),
            (Step::Deleted, Some(Run::Changed(cut, _))) => *cut += 1,
            (Step::Inserted(c), Some(Run::Changed(_, put))) => put.push(c),
            (Step::Deleted, _) => runs.push(Run::Changed(1, Vec::new())),
            (Step::Inserted(c), _) => runs.push(Run::Changed(0, vec![c])),
        }
    }
    runs
}

#[cfg(test)]
mod tests;
