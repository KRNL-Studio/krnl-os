//! `cases.json` holds three-way merges and what today's lib/textMerge.ts makes of them
//! (krnl/tools/text-merge-cases.mjs): the parity test's random edits, every kind of white space, and
//! long texts past the edit cut. Each must merge to the same text here.

use super::*;

#[test]
fn every_merge_the_typescript_makes_is_made_here() {
    let cases: Vec<[String; 4]> = serde_json::from_str(include_str!("cases.json")).unwrap();
    assert!(cases.len() > 3000);
    let wrong: Vec<_> =
        cases.iter().filter(|[base, theirs, mine, merged]| merge_text(base, theirs, mine) != *merged).take(5).collect();
    assert!(wrong.is_empty(), "{wrong:?}");
}

// TS: hub/tests/boardOpsParity.test.ts:395 (the merges; the undo half is the boardOps port's)
#[test]
fn two_people_adding_to_one_text_both_keep_their_words() {
    assert_eq!(merge_text("Original", "Original apples", "Original bananas"), "Original apples bananas");
    assert_eq!(merge_text("Original", "Hello Original", "Original!"), "Hello Original!");
    assert_eq!(merge_text("Original", "The Original", "Original text"), "The Original text");
}

#[test]
fn an_unchanged_side_gives_the_other() {
    assert_eq!(merge_text("same", "same", "mine"), "mine");
    assert_eq!(merge_text("same", "theirs", "theirs"), "theirs");
    assert_eq!(merge_text("same", "theirs", "same"), "theirs");
}

#[test]
fn a_word_added_beside_a_space_takes_the_space_before_it() {
    // Both add a word after "a": theirs wrote " b" and mine " c", so each takes the space before it.
    assert_eq!(merge_text("a", "a b", "a c"), "a b c");
    // A deletion beside a space moves left too, so deleting " b" and adding " c" keep their spaces.
    assert_eq!(merge_text("a b", "a", "a b c"), "a c");
}

#[test]
fn past_a_thousand_edits_two_texts_are_one_replacement() {
    let x: Vec<char> = "ab".repeat(700).chars().collect();
    let y: Vec<char> = "cd".repeat(700).chars().collect();
    assert_eq!(diff(&x, &y), None);
    assert_eq!(hunks(&x, &y), vec![(0, 1400, y.clone())]);
}
