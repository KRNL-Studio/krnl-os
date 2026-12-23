//! What an agent says at the end of its turn, read from the session file its CLI keeps. The turn is over there a
//! second or two before the process has closed, and the words are whole and plain, which the terminal's are not.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::plan::plain;
use super::resume::{session_files, SessionEnv};
use super::Preset;

/// The longest answer the hub posts, in UTF-16 units.
const ANSWER_MAX: usize = 20_000;
/// Of the words, how many the terminal must end with for a turn of Claude's to be over.
const SEEN: usize = 300;

/// Follows one run's session file.
#[derive(Debug)]
pub(super) struct LastWords {
    preset: Preset,
    id: Option<String>,
    cwd: String,
    /// The session's files, and how much of each has been read. What a resumed one held already is read.
    files: Vec<(PathBuf, u64)>,
    /// Whether the run has written to one of them yet: then no other is looked for.
    found: bool,
    /// The newest thing said: the message it is in, and its words.
    said: Option<(String, String)>,
    /// Codex has said that its turn is complete.
    complete: bool,
}

impl LastWords {
    /// `id` is the session the run uses, where that is known before it starts: Codex names its own.
    pub(super) fn new(home: &Path, env: &SessionEnv, preset: Preset, id: Option<&str>, cwd: &Path) -> LastWords {
        let files = id.map(|id| session_files(home, env, preset, id, None)).unwrap_or_default();
        let files =
            files.into_iter().map(|f| fs::metadata(&f).map(|st| (f, st.len()))).filter_map(Result::ok).collect();
        LastWords {
            preset,
            id: id.map(str::to_owned),
            cwd: cwd.to_string_lossy().into_owned(),
            files,
            found: false,
            said: None,
            complete: false,
        }
    }

    /// What was said last, once the turn is over. `since` is when the run started and `output` what it has printed.
    pub(super) fn look(&mut self, home: &Path, env: &SessionEnv, since: f64, output: &str) -> Option<String> {
        if self.id.is_none() {
            self.id = codex_id(&plain(output));
        }
        self.read(home, env, since);
        let (_, words) = self.said.as_ref()?;
        let over = match self.preset {
            Preset::Codex => self.complete,
            // Claude's file does not say whether a hook, or work it left going, has it say more. It prints only what
            // it says last, once that is settled.
            Preset::Claude => {
                let end: Vec<char> = words.chars().filter(|c| !c.is_whitespace()).collect();
                let end: String = end[end.len().saturating_sub(SEEN)..].iter().collect();
                let from = output.len().saturating_sub(words.len() * 2 + 4096);
                let from = (from..=output.len()).find(|i| output.is_char_boundary(*i)).unwrap_or(0);
                let shown: String = plain(&output[from..]).chars().filter(|c| !c.is_whitespace()).collect();
                !end.is_empty() && shown.ends_with(&end)
            }
        };
        over.then(|| words.clone())
    }

    /// What was said last by a process that has ended well.
    pub(super) fn at_exit(&mut self, home: &Path, env: &SessionEnv, since: f64, output: &str) -> Option<String> {
        self.look(home, env, since, output);
        self.said.as_ref().map(|(_, words)| words.clone())
    }

    fn read(&mut self, home: &Path, env: &SessionEnv, since: f64) {
        let Some(id) = self.id.clone() else { return };
        if !self.found {
            for file in session_files(home, env, self.preset, &id, Some(since)) {
                if !self.files.iter().any(|(f, _)| *f == file) && self.is_ours(&file, &id) {
                    self.files.push((file, 0));
                }
            }
        }
        for i in 0..self.files.len() {
            let (file, from) = &self.files[i];
            let Some((text, to)) = whole_lines(file, *from) else { continue };
            self.files[i].1 = to;
            self.found = true;
            for line in text.lines() {
                if let Ok(line) = serde_json::from_str(line) {
                    self.take(&line);
                }
            }
        }
    }

    /// Codex's id comes from what it printed, so its file must agree that it is this run's.
    fn is_ours(&self, file: &Path, id: &str) -> bool {
        if self.preset == Preset::Claude {
            return true;
        }
        let first = whole_lines(file, 0).and_then(|(text, _)| serde_json::from_str::<Value>(text.lines().next()?).ok());
        first.is_some_and(|first| first["payload"]["id"] == id && first["payload"]["cwd"] == self.cwd.as_str())
    }

    fn take(&mut self, line: &Value) {
        match self.preset {
            Preset::Codex => {
                let event = &line["payload"];
                if line["type"] == "event_msg" && event["type"] == "task_complete" {
                    self.complete = true;
                    self.said = words_of(event["last_agent_message"].as_str()).map(|words| (String::new(), words));
                }
            }
            Preset::Claude => {
                // What its own helpers say to it is not said to anyone here.
                if line["type"] != "assistant" || line["isSidechain"] == true {
                    return;
                }
                let message = &line["message"];
                let id = message["id"].as_str().unwrap_or_default();
                let blocks = message["content"].as_array().into_iter().flatten();
                let text: Vec<&str> =
                    blocks.filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
                match (words_of(Some(&text.join("\n\n"))), &mut self.said) {
                    // A message is a line for each of its blocks.
                    (Some(words), Some((said, before))) if said == id && !id.is_empty() => {
                        before.push_str("\n\n");
                        before.push_str(&words);
                    }
                    (Some(words), said) => *said = Some((id.to_owned(), words)),
                    (None, _) => {}
                }
            }
        }
    }
}

fn words_of(text: Option<&str>) -> Option<String> {
    text.map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
}

/// The words as they go to the hub: never the run's token or the device key (`tail_of`), and no longer than it posts.
pub(super) fn cleaned(words: &str, secrets: &[String]) -> String {
    let mut text = words.to_owned();
    for secret in secrets.iter().filter(|s| s.len() >= 8) {
        text = text.replace(secret.as_str(), "[redacted]");
    }
    let units: Vec<u16> = text.encode_utf16().take(ANSWER_MAX).collect();
    String::from_utf16_lossy(&units)
}

/// What a file has gained past `from`, up to its last whole line, and where that ends.
fn whole_lines(file: &Path, from: u64) -> Option<(String, u64)> {
    if fs::metadata(file).ok()?.len() <= from {
        return None;
    }
    let mut open = fs::File::open(file).ok()?;
    open.seek(SeekFrom::Start(from)).ok()?;
    let mut bytes = Vec::new();
    open.read_to_end(&mut bytes).ok()?;
    let end = bytes.iter().rposition(|b| *b == b'\n')? + 1;
    bytes.truncate(end);
    Some((String::from_utf8_lossy(&bytes).into_owned(), from + end as u64))
}

/// The session Codex says it is in, at the top of what it prints and before anything anyone wrote.
fn codex_id(output: &str) -> Option<String> {
    let id = output.lines().find_map(|line| line.trim().strip_prefix("session id: "))?;
    let whole =
        id.len() == 36
            && id.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            });
    whole.then(|| id.to_owned())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::cwd::now_ms;
    use super::super::resume::codex_days;
    use super::*;

    const ID: &str = "12345678-1234-1234-1234-123456789abc";

    struct Home(PathBuf);

    impl Home {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("krnld-test-words-{}", uuid::Uuid::now_v7().simple()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn claude(&self) -> PathBuf {
            let file = self.0.join(format!(".claude/projects/work/{ID}.jsonl"));
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            file
        }

        /// The file of a Codex session made now, for `cwd`.
        fn codex(&self, cwd: &str) -> PathBuf {
            let dir = self.0.join(".codex/sessions").join(&codex_days(now_ms())[0]);
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("rollout-2026-12-22T10-00-00-{ID}.jsonl"));
            line(&file, &json!({ "type": "session_meta", "payload": { "id": ID, "cwd": cwd } }));
            file
        }

        fn words(&self, preset: Preset, id: Option<&str>) -> LastWords {
            LastWords::new(&self.0, &SessionEnv::default(), preset, id, Path::new("/work"))
        }

        fn look(&self, words: &mut LastWords, output: &str) -> Option<String> {
            words.look(&self.0, &SessionEnv::default(), now_ms() - 1000.0, output)
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn line(file: &Path, line: &Value) {
        use std::io::Write as _;
        let mut open = fs::OpenOptions::new().create(true).append(true).open(file).unwrap();
        writeln!(open, "{line}").unwrap();
    }

    fn says(file: &Path, id: &str, text: &str) {
        let content = json!([{ "type": "text", "text": text }]);
        line(file, &json!({ "type": "assistant", "message": { "id": id, "content": content } }));
    }

    fn done(file: &Path, text: &str) {
        line(file, &json!({ "type": "event_msg", "payload": { "type": "task_complete", "last_agent_message": text } }));
    }

    #[test]
    fn claude_has_spoken_once_the_terminal_shows_its_last_message() {
        let home = Home::new();
        let mut words = home.words(Preset::Claude, Some(ID));
        assert_eq!(home.look(&mut words, ""), None);
        let file = home.claude();
        says(&file, "m1", "Let me look.");
        assert_eq!(home.look(&mut words, ""), None);
        says(&file, "m2", "The hall is free.");
        says(&file, "m2", "Shall I **book** it?");
        line(
            &file,
            &json!({ "type": "assistant", "isSidechain": true, "message": { "id": "h", "content": [{ "type": "text", "text": "A helper." }] } }),
        );
        assert_eq!(home.look(&mut words, "Let me look."), None);
        // The terminal ends lines its own way, wraps long ones and colours them.
        let shown = "The hall is free.\r\n\r\nShall I \u{1b}[1m**book**\r\n\u{1b}[0m it?\r\n";
        assert_eq!(home.look(&mut words, shown).as_deref(), Some("The hall is free.\n\nShall I **book** it?"));
    }

    #[test]
    fn codex_has_spoken_once_its_file_says_that_the_turn_is_complete() {
        let home = Home::new();
        let mut words = home.words(Preset::Codex, None);
        let shown = format!("OpenAI Codex\r\n--------\r\n\u{1b}[1msession id:\u{1b}[0m {ID}\r\n--------\r\n");
        let file = home.codex("/work");
        line(&file, &json!({ "type": "event_msg", "payload": { "type": "agent_message", "message": "Let me look." } }));
        assert_eq!(home.look(&mut words, &shown), None);
        done(&file, "The hall is free.");
        assert_eq!(home.look(&mut words, &shown).as_deref(), Some("The hall is free."));
    }

    #[test]
    fn codex_is_not_read_from_a_session_of_another_folder_or_one_it_does_not_name() {
        for (cwd, shown) in [("/elsewhere", format!("session id: {ID}\n")), ("/work", "session id: another\n".into())] {
            let home = Home::new();
            done(&home.codex(cwd), "Not yours.");
            assert_eq!(home.look(&mut home.words(Preset::Codex, None), &shown), None, "{cwd}");
        }
    }

    #[test]
    fn a_resumed_session_says_only_what_the_run_added() {
        for preset in [Preset::Claude, Preset::Codex] {
            let home = Home::new();
            let file = if preset == Preset::Claude { home.claude() } else { home.codex("/before") };
            let say = |text: &str| if preset == Preset::Claude { says(&file, text, text) } else { done(&file, text) };
            say("From before.");
            let mut words = home.words(preset, Some(ID));
            assert_eq!(home.look(&mut words, "From before."), None);
            assert_eq!(words.at_exit(&home.0, &SessionEnv::default(), 0.0, "From before."), None);
            say("New.");
            assert_eq!(home.look(&mut words, "New.").as_deref(), Some("New."), "{preset:?}");
        }
    }

    #[test]
    fn a_line_half_written_waits_for_its_end() {
        let home = Home::new();
        let file = home.claude();
        let mut words = home.words(Preset::Claude, Some(ID));
        let whole =
            json!({ "type": "assistant", "message": { "id": "m", "content": [{ "type": "text", "text": "Hello." }] } })
                .to_string();
        fs::write(&file, &whole[..30]).unwrap();
        assert_eq!(words.at_exit(&home.0, &SessionEnv::default(), 0.0, ""), None);
        fs::write(&file, format!("{whole}\n")).unwrap();
        assert_eq!(words.at_exit(&home.0, &SessionEnv::default(), 0.0, "").as_deref(), Some("Hello."));
    }

    #[test]
    fn words_go_up_without_secrets_and_no_longer_than_the_hub_posts() {
        assert_eq!(cleaned("key atlas_0123 there", &["atlas_0123".into()]), "key [redacted] there");
        assert_eq!(cleaned(&"é".repeat(ANSWER_MAX + 1), &[]).chars().count(), ANSWER_MAX);
    }
}
