//! `cases.json` holds titles and what today's lib/duplicates.ts makes of them, and the order
//! issues.ts duplicateChoices gives candidates (tools/duplicates-cases.mjs).

use std::collections::BTreeSet;

use serde::Deserialize;

use super::*;

#[derive(Deserialize)]
struct Cases {
    words: Vec<Words>,
    pairs: Vec<Pair>,
    choices: Vec<Choice>,
}

#[derive(Deserialize)]
struct Words {
    title: String,
    words: Vec<String>,
}

#[derive(Deserialize)]
struct Pair {
    a: String,
    b: String,
    bits: String,
}

#[derive(Deserialize)]
struct Choice {
    title: String,
    candidates: Vec<String>,
    order: Vec<usize>,
    likely: Vec<bool>,
}

fn cases() -> Cases {
    serde_json::from_str(include_str!("cases.json")).unwrap()
}

#[test]
fn a_title_has_the_words_today_s_code_finds() {
    let cases = cases().words;
    let wrong: Vec<String> = cases
        .iter()
        .filter_map(|c| {
            let got = words_of(&c.title);
            let want: BTreeSet<String> = c.words.iter().cloned().collect();
            (got != want).then(|| format!("{:?}: {got:?}, today {want:?}", c.title))
        })
        .collect();
    assert!(wrong.is_empty(), "{} of {}: {wrong:#?}", wrong.len(), cases.len());
}

#[test]
fn two_titles_are_as_alike_as_today_bit_for_bit() {
    let cases = cases().pairs;
    let wrong: Vec<String> = cases
        .iter()
        .filter_map(|c| {
            let got = likeness(&words_of(&c.a), &words_of(&c.b));
            let want = f64::from_bits(u64::from_str_radix(&c.bits, 16).unwrap());
            (got.to_bits() != want.to_bits()).then(|| format!("{:?} {:?}: {got}, today {want}", c.a, c.b))
        })
        .collect();
    assert!(wrong.is_empty(), "{} of {}: {wrong:#?}", wrong.len(), cases.len());
    assert!(cases.iter().filter(|c| c.bits != "0000000000000000").count() > 200, "too few alike pairs to tell");
}

#[test]
fn choices_come_likeliest_first_and_in_the_walk_s_order_among_equals() {
    let cases = cases().choices;
    let wrong: Vec<String> = cases
        .iter()
        .filter_map(|c| {
            let rows: Vec<(usize, &str)> = c.candidates.iter().map(String::as_str).enumerate().collect();
            let got = likeliest(&words_of(&c.title), rows, |(_, t)| t);
            let (order, likely): (Vec<usize>, Vec<bool>) = got.into_iter().map(|((i, _), l)| (i, l)).unzip();
            (order != c.order || likely != c.likely)
                .then(|| format!("{:?}: {order:?} {likely:?}, today {:?} {:?}", c.title, c.order, c.likely))
        })
        .collect();
    assert!(wrong.is_empty(), "{} of {}: {wrong:#?}", wrong.len(), cases.len());
}

#[test]
fn the_rules_as_written() {
    let w = |t: &str| words_of(t).into_iter().collect::<Vec<_>>();
    // Numbers count however short; other words need three characters and must not be common.
    assert_eq!(w("Step 3 of the plan"), ["3", "plan", "step"]);
    // A plural "s" goes, but not from "ss" or a word of three.
    assert_eq!(w("Boards classes bus"), ["board", "bus", "classe"]);
    // Accents go with NFKD; a ligature opens up.
    assert_eq!(w("Café ﬁle"), ["cafe", "file"]);
    // One shared word is not enough, unless it is all either title says.
    assert_eq!(likeness(&words_of("Export boards"), &words_of("Export pages")), 0.0);
    assert_eq!(likeness(&words_of("Export"), &words_of("export")), 1.0);
    assert_eq!(likeness(&words_of("Fix login page"), &words_of("login page broken")), 0.5);
    assert_eq!(likeness(&words_of("the and"), &words_of("for with")), 0.0);
}
