//! The branch name KRNL OS suggests for an issue (hub/shared/branchName.ts), which claiming an issue
//! over the agent API returns. GitHub links a pull request to an issue by its key in the branch as
//! well as the title and body, so a branch that starts with the key links the work even when the
//! title forgets it.

use icu_normalizer::DecomposingNormalizerBorrowed;
use icu_properties::props::{GeneralCategory, GeneralCategoryGroup};
use icu_properties::CodePointMapData;

/// GitHub accepts far more, but a branch that fits in a terminal line is one people leave alone.
/// TS: shared/branchName.ts:7
const BRANCH_MAX: usize = 50;
const WORDS_MAX: usize = 4;

/// Words that say nothing in a branch name. TS: shared/branchName.ts:12
const SKIPPED: [&str; 21] = [
    "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "at", "by", "is", "are", "be", "from", "as",
    "it", "this", "that",
];

/// Latin letters that do not break into a letter and a mark, so normalising alone would drop them.
fn latin(c: char) -> Option<&'static str> {
    Some(match c {
        'ß' => "ss",
        'ø' => "o",
        'æ' => "ae",
        'œ' => "oe",
        'đ' => "d",
        'ł' => "l",
        _ => return None,
    })
}

/// `\p{M}`.
fn mark(c: char) -> bool {
    GeneralCategoryGroup::Mark.contains(CodePointMapData::<GeneralCategory>::new().get(c))
}

/// `<key in lower case>-<up to four words of the title>`, at most 50 characters, ASCII only, with no
/// trailing hyphen: `kob-22-agents-name-issue-key`. A title with nothing usable in it gives the key
/// alone. A word that starts with a digit is left out: after a hyphen it would read as the number of
/// another issue key ("top-10" is TOP-10), and GitHub would link the pull request to that issue too.
/// TS: shared/branchName.ts:30
pub(crate) fn branch_name(key: &str, title: &str) -> String {
    let prefix: String =
        key.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-').collect();
    let plain: String =
        DecomposingNormalizerBorrowed::new_nfkd().normalize(title).chars().filter(|c| !mark(*c)).collect();
    let mut lower = String::new();
    for c in plain.to_lowercase().chars() {
        match latin(c) {
            Some(s) => lower.push_str(s),
            None => lower.push(c),
        }
    }
    // `match(/[a-z0-9]+/g)`.
    let words: Vec<&str> = lower
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|w| !w.is_empty() && !w.starts_with(|c: char| c.is_ascii_digit()))
        .collect();
    let meaningful: Vec<&str> = words.iter().copied().filter(|w| !SKIPPED.contains(w)).collect();
    let chosen = if meaningful.is_empty() { &words } else { &meaningful };
    let mut name = prefix.clone();
    for word in chosen.iter().take(WORDS_MAX) {
        let room = BRANCH_MAX as isize - name.len() as isize - 1;
        if room < 1 {
            break;
        }
        let room = room as usize;
        if word.len() <= room {
            name.push('-');
            name.push_str(word);
        } else {
            // One word longer than the branch may be: cut it, but only when it is the first.
            if name == prefix {
                name.push('-');
                name.push_str(&word[..room]);
            }
            break;
        }
    }
    name.trim_end_matches('-').to_owned()
}

#[cfg(test)]
mod tests {
    use super::{branch_name, BRANCH_MAX};

    // TS: hub/tests/branch-name.test.ts:5
    #[test]
    fn the_key_in_lower_case_then_a_few_words_of_the_title() {
        assert_eq!(
            branch_name("KOB-22", "Agents name the issue key in branches and PRs"),
            "kob-22-agents-name-issue-key"
        );
        assert_eq!(branch_name("RES-7", "Fix login redirect"), "res-7-fix-login-redirect");
        assert_eq!(branch_name("kob-22", "Already lower"), "kob-22-already-lower");
        assert_eq!(branch_name("R2D2-105", "Add a thing"), "r2d2-105-add-thing");
    }

    // TS: hub/tests/branch-name.test.ts:12
    #[test]
    fn accents_are_dropped_to_their_letters_and_other_scripts_leave_only_the_key() {
        assert_eq!(branch_name("KOB-22", "Café résumé export"), "kob-22-cafe-resume-export");
        assert_eq!(branch_name("KOB-22", "Ünïcödé ﬁx"), "kob-22-unicode-fix");
        assert_eq!(branch_name("KOB-22", "Søren and Straße"), "kob-22-soren-strasse");
        assert_eq!(branch_name("KOB-22", "日本語のタイトル"), "kob-22");
        assert_eq!(branch_name("KOB-22", "Fix 日本語 bug 🐛"), "kob-22-fix-bug");
        assert_eq!(branch_name("KOB-22", "Привет мир"), "kob-22");
    }

    // TS: hub/tests/branch-name.test.ts:21
    #[test]
    fn a_title_of_only_symbols_nothing_or_small_words_still_gives_a_branch_that_links() {
        for title in ["!!! ??? --- ***", "", "   ", "🐛🔥"] {
            assert_eq!(branch_name("KOB-22", title), "kob-22", "{title}");
        }
        assert_eq!(branch_name("KOB-22", "The"), "kob-22-the");
        assert_eq!(branch_name("KOB-22", "To do"), "kob-22-do");
    }

    // TS: hub/tests/branch-name.test.ts:30
    #[test]
    fn a_long_title_is_cut_at_four_words_and_a_long_word_is_cut_to_fit() {
        let long: Vec<String> = (0..60).map(|i| format!("word{}", (b'a' + (i % 26) as u8) as char)).collect();
        assert_eq!(branch_name("KOB-22", &long.join(" ")), "kob-22-worda-wordb-wordc-wordd");
        let cut = branch_name("KOB-22", &"x".repeat(120));
        assert_eq!(cut, format!("kob-22-{}", "x".repeat(BRANCH_MAX - 7)));
        // Words that do not fit are left whole out, not cut in the middle.
        let fits = branch_name("KOB-22", &format!("{} {} {}", "a".repeat(20), "b".repeat(20), "c".repeat(20)));
        assert_eq!(fits, format!("kob-22-{}-{}", "a".repeat(20), "b".repeat(20)));
    }

    // TS: hub/tests/branch-name.test.ts:43
    #[test]
    fn a_word_that_starts_with_a_digit_is_left_out() {
        assert_eq!(branch_name("KOB-22", "Fix top 10 bug"), "kob-22-fix-top-bug");
        assert_eq!(branch_name("KOB-22", "Support 3D models"), "kob-22-support-models");
        assert_eq!(branch_name("KOB-22", "2FA for sign in"), "kob-22-sign");
        assert_eq!(branch_name("KOB-22", "Q3 plan for e2e tests"), "kob-22-q3-plan-e2e-tests");
    }

    // TS: hub/tests/branch-name.test.ts:51
    #[test]
    fn every_branch_is_plain_ascii_words_and_numbers_joined_by_single_hyphens_within_the_limit() {
        let titles = [
            "Agents name the issue key in branches and PRs".to_owned(),
            "   leading and trailing   spaces   ".to_owned(),
            "Under_score and.dots/slashes".to_owned(),
            "UPPER CASE TITLE".to_owned(),
            "a".repeat(300),
            "emoji 🚀 in the middle".to_owned(),
            "日本語 only".to_owned(),
            "---".to_owned(),
            "It's a \"quoted\" title".to_owned(),
            "x".repeat(46),
            "x".repeat(43) + " yy",
        ];
        for title in &titles {
            let name = branch_name("KOB-22", title);
            let rest = name.strip_prefix("kob-22").unwrap();
            assert!(
                rest.is_empty()
                    || rest
                        .split('-')
                        .skip(1)
                        .all(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
                        && rest.starts_with('-'),
                "{title}: {name}"
            );
            assert!(name.len() <= BRANCH_MAX, "{title}");
        }
    }
}
