//! The child command line and the output tail (TS: atlas-runner.mjs).

use anyhow::bail;

use super::config::resolve_command;
use super::Config;

// TS: atlas-runner.mjs CMD_SAFE, /^[A-Za-z0-9_\-=+.,:@/\\]*$/
#[cfg_attr(not(test), allow(dead_code, reason = "TS uses it only for a Windows .cmd shim, which krnld never starts"))]
fn cmd_safe(text: &str) -> bool {
    text.bytes().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'=' | b'+' | b'.' | b',' | b':' | b'@' | b'/' | b'\\')
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Plan {
    pub file: String,
    pub args: Vec<String>,
    pub stdin: Option<String>,
}

// TS: atlas-runner.mjs plan
pub(super) fn plan(cfg: &Config, cmd: &[String], prompt: &str, agent: &str) -> anyhow::Result<Plan> {
    // The agent's name comes from KRNL OS, where any member who may edit agents chooses it. It never
    // chooses the program: a program named by it alone could be any on PATH, and in the program's name
    // it may not be a path or start like an option.
    if cmd.first().is_some_and(|program| program.trim_start().starts_with("{agent}")) {
        bail!("the program in {} begins with {{agent}}, so an agent's name would choose it", cfg.path.display());
    }
    if cmd.first().is_some_and(|program| program.contains("{agent}"))
        && (agent.contains(['/', '\\']) || agent.starts_with(['-', '.']))
    {
        bail!("an agent named {agent:?} cannot name the program in {}", cfg.path.display());
    }
    let quoted = serde_json::to_string(agent)?;
    let escaped = &quoted[1..quoted.len() - 1];
    // Nor is it ever the tool's options, as the prompt is not (below): a name like `--flag` that would
    // begin an argument gets the same leading space.
    let mut args: Vec<_> = cmd
        .iter()
        .map(|a| {
            let replaced = a.replace("{agent}", escaped);
            if a.starts_with("{agent}") && escaped.starts_with('-') {
                format!(" {replaced}")
            } else {
                replaced
            }
        })
        .collect();
    let stdin = if let Some(i) = args.iter().position(|a| a.contains("{prompt}")) {
        let replaced = args[i].replace("{prompt}", prompt);
        // A prompt is text, never the tool's options: `claude -p {prompt}` given `--mcp-config=...` or
        // `codex ... {prompt}` given `--dangerously-bypass-approvals-and-sandbox` would read it as a flag and
        // run with what it names. A leading space keeps it an argument to every option parser and means
        // nothing to the model.
        let leads = args[i].starts_with("{prompt}") && prompt.starts_with('-');
        args[i] = if leads { format!(" {replaced}") } else { replaced };
        None
    } else {
        Some(prompt.to_owned())
    };
    let Some(file) = resolve_command(&args[0]) else {
        bail!(
            "{} is not on this device's PATH; install it or give an absolute path in {}",
            args[0],
            cfg.path.display()
        );
    };
    // The remaining TS lines are the Windows .cmd shim path; krnld does not run on Windows.
    Ok(Plan { file, args: args[1..].to_vec(), stdin })
}

// TS: atlas-runner.mjs TAIL_BYTES
const TAIL_BYTES: usize = 3000;

// TS: atlas-runner.mjs ANSI,
// /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g
fn ansi_len(text: &[u8]) -> usize {
    if text.first() != Some(&0x1b) {
        return 0;
    }
    if text.get(1) == Some(&b']') {
        let mut i = 2;
        while let Some(&b) = text.get(i) {
            match b {
                0x07 => return i + 1,
                0x1b => {
                    if text.get(i + 1) == Some(&b'\\') {
                        return i + 2;
                    }
                    break;
                }
                _ => i += 1,
            }
        }
    }
    if text.get(1) == Some(&b'[') {
        let mut i = 2;
        while text.get(i).is_some_and(|b| (b'0'..=b'?').contains(b)) {
            i += 1;
        }
        while text.get(i).is_some_and(|b| (b' '..=b'/').contains(b)) {
            i += 1;
        }
        if text.get(i).is_some_and(|b| (b'@'..=b'~').contains(b)) {
            return i + 1;
        }
    }
    if text.get(1).is_some_and(|b| (b'@'..=b'Z').contains(b) || (b'\\'..=b'_').contains(b)) {
        return 2;
    }
    0
}

/// A run's output is shown to everyone who may see the run, so the run's token and the device key
/// never go up in it, however the agent came to print them (KOB-401). Whole values only, once the
/// escape codes are out of the way.
// TS: atlas-runner.mjs tailOf
pub(super) fn tail_of(ring: &str, secrets: &[String]) -> String {
    let mut clean = String::new();
    let mut at = 0;
    while at < ring.len() {
        let len = ansi_len(&ring.as_bytes()[at..]);
        if len != 0 {
            at += len;
        } else {
            let c = ring[at..].chars().next().unwrap();
            clean.push(c);
            at += c.len_utf8();
        }
    }
    let mut text = String::new();
    let mut chars = clean.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' if chars.peek() != Some(&'\n') => text.push('\n'),
            '\0' => {}
            _ => text.push(c),
        }
    }
    for secret in secrets.iter().filter(|s| s.encode_utf16().count() >= 8) {
        text = text.replace(secret.as_str(), "[redacted]");
    }
    let clean = text.trim_end_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    // JS slices UTF-16 units, including a lone surrogate if it cuts an astral character in half.
    let clean: Vec<_> = clean.encode_utf16().collect();
    let tail = if clean.len() > TAIL_BYTES {
        let mut tail = Vec::with_capacity(TAIL_BYTES + 1);
        tail.push('…' as u16);
        tail.extend_from_slice(&clean[clean.len() - TAIL_BYTES..]);
        tail
    } else {
        clean
    };
    // JS would keep the half character here; Rust replaces a lone surrogate with U+FFFD.
    String::from_utf16_lossy(&tail)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("krnld-test-plan-{}", uuid::Uuid::now_v7().simple()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn config(&self) -> Config {
            Config {
                path: self.0.join("agent.json"),
                url: String::new(),
                key: String::new(),
                device: String::new(),
                agents: Vec::new(),
                chat: Default::default(),
                presets: Default::default(),
                dirs: Vec::new(),
                max_concurrent: 1,
                timeout_minutes: 60.0,
                auto_update: false,
                core_socket: None,
            }
        }

        fn command(&self, name: &str, args: &[&str]) -> Vec<String> {
            let file = self.0.join(name);
            fs::write(&file, "").unwrap();
            std::iter::once(file.to_string_lossy().into_owned()).chain(args.iter().map(|s| s.to_string())).collect()
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn agent_is_json_escaped_everywhere_and_only_the_first_prompt_argument_changes() {
        let t = Temp::new();
        let cfg = t.config();
        let cmd = t.command("tool", &[r#"{"name":"{agent}","again":"{agent}"}"#, "pre{prompt}:{prompt}", "{prompt}"]);
        let p = plan(&cfg, &cmd, "one\ntwo \"three\"", "a\"\\\nb").unwrap();
        assert_eq!(p.file, cmd[0]);
        assert_eq!(
            p.args,
            [r#"{"name":"a\"\\\nb","again":"a\"\\\nb"}"#, "preone\ntwo \"three\":one\ntwo \"three\"", "{prompt}"]
        );
        assert_eq!(p.stdin, None);
    }

    #[test]
    fn agent_replacement_happens_before_finding_the_prompt() {
        let t = Temp::new();
        let cmd = t.command("tool", &["{agent}", "{prompt}"]);
        let p = plan(&t.config(), &cmd, "hello", "{prompt}").unwrap();
        assert_eq!(p.args, ["hello", "{prompt}"]);
        assert_eq!(p.stdin, None);
    }

    #[test]
    fn a_prompt_that_looks_like_an_option_stays_the_prompt() {
        let t = Temp::new();
        let cmd = t.command("tool", &["-p", "{prompt}", "--strict-mcp-config"]);
        for prompt in ["--dangerously-skip-permissions", "-c", "--mcp-config={}", "-"] {
            let p = plan(&t.config(), &cmd, prompt, "a").unwrap();
            assert_eq!(p.args, ["-p".to_string(), format!(" {prompt}"), "--strict-mcp-config".into()], "{prompt}");
        }
        // Only a prompt that would begin the argument is changed; one inside it, or plain text, is as given.
        let p = plan(&t.config(), &t.command("tool", &["--prompt={prompt}"]), "--x", "a").unwrap();
        assert_eq!(p.args, ["--prompt=--x"]);
        let p = plan(&t.config(), &cmd, "fix the build - then test", "a").unwrap();
        assert_eq!(p.args, ["-p", "fix the build - then test", "--strict-mcp-config"]);
    }

    #[test]
    fn an_agent_name_that_looks_like_an_option_stays_the_name() {
        let t = Temp::new();
        let cmd = t.command("tool", &["--as", "{agent}", "{agent}@lab", "--name={agent}", "{prompt}"]);
        for agent in ["--dangerously-skip-permissions", "-c", "--mcp-config={}"] {
            let p = plan(&t.config(), &cmd, "hello", agent).unwrap();
            assert_eq!(
                p.args,
                [
                    "--as".to_string(),
                    format!(" {agent}"),
                    format!(" {agent}@lab"),
                    format!("--name={agent}"),
                    "hello".into()
                ],
                "{agent}"
            );
        }
        // A plain name, or a dash inside one, is as given.
        let p = plan(&t.config(), &cmd, "hello", "scout-2").unwrap();
        assert_eq!(p.args, ["--as", "scout-2", "scout-2@lab", "--name=scout-2", "hello"]);
    }

    #[test]
    fn an_agent_name_never_chooses_the_program() {
        let t = Temp::new();
        let tool = t.command("tool-scout", &[])[0].clone();
        let cmd = vec![tool.replace("scout", "{agent}"), "{prompt}".into()];
        assert_eq!(plan(&t.config(), &cmd, "hello", "scout").unwrap().file, tool);
        for agent in ["../../bin/sh", "a/b", r"a\b", "-x", "--x", ".hidden", ".."] {
            let e = plan(&t.config(), &cmd, "hello", agent).unwrap_err().to_string();
            assert!(e.contains("cannot name the program"), "{agent}: {e}");
        }
        // A program that is the name alone, or begins with it, would be whichever the name picks.
        for program in ["{agent}", "{agent}-cli", " {agent}"] {
            let cmd = vec![program.to_string(), "{prompt}".into()];
            let e = plan(&t.config(), &cmd, "hello", "sh").unwrap_err().to_string();
            assert!(e.contains("begins with {agent}, so an agent's name would choose it"), "{program}: {e}");
        }
    }

    #[test]
    fn without_a_placeholder_even_an_unsafe_prompt_goes_to_stdin() {
        let t = Temp::new();
        let prompt = "hello & exit\n$(bad) \"quoted\"";
        assert!(!cmd_safe(prompt));
        for prompt in [prompt, ""] {
            let cmd = t.command("tool.cmd", &["--name={agent}"]);
            let p = plan(&t.config(), &cmd, prompt, "a b").unwrap();
            assert_eq!(p.file, cmd[0]);
            assert_eq!(p.args, ["--name=a b"]);
            assert_eq!(p.stdin.as_deref(), Some(prompt));
        }
    }

    #[test]
    fn missing_commands_use_the_typescript_error() {
        let t = Temp::new();
        let cfg = t.config();
        let file = t.0.join("absent").to_string_lossy().into_owned();
        let e = plan(&cfg, &[file.clone(), "{prompt}".into()], "hello", "a").unwrap_err();
        assert_eq!(
            e.to_string(),
            format!(
                "{file} is not on this device's PATH; install it or give an absolute path in {}",
                cfg.path.display()
            )
        );
    }

    #[test]
    fn cmd_safe_matches_exactly_the_ascii_character_class() {
        assert!(cmd_safe(""));
        assert!(cmd_safe("Az09_-=+.,:@/\\"));
        for text in ["a b", "a\nb", "a\rb", "\"a\"", "'a'", "x&y", "a%b", "$x", "a;b", "[a]", "é"] {
            assert!(!cmd_safe(text), "{text:?}");
        }
    }

    #[test]
    fn tail_removes_both_osc_terminators_csi_and_short_escapes() {
        for escape in [
            "\x1b]0;title\x07",
            "\x1b]8;;https://example.test\x1b\\",
            "\x1b[m",
            "\x1b[0;31m",
            "\x1b[?25l",
            "\x1b[12;4 q",
            "\x1b[0? !/~",
            "\x1b@",
            "\x1bZ",
            "\x1b\\",
            "\x1b]",
            "\x1b^",
            "\x1b_",
        ] {
            assert_eq!(tail_of(&format!("before{escape}after"), &[]), "beforeafter", "{escape:?}");
        }
        assert_eq!(tail_of("é\x1b]title😀\x07中", &[]), "é中");
        assert_eq!(tail_of("\x1b]unfinished", &[]), "unfinished");
        assert_eq!(tail_of("\x1b[12\x1b!\x1ba", &[]), "\x1b[12\x1b!\x1ba");
    }

    #[test]
    fn tail_normalises_returns_removes_nuls_and_uses_js_trim_end() {
        assert_eq!(tail_of("  a\rb\r\nc\0d\n \t\u{a0}\u{feff}", &[]), "  a\nb\r\ncd");
        assert_eq!(tail_of("a\u{85}", &[]), "a\u{85}");
        assert_eq!(tail_of("\0\x1b[31m \r\n\t", &[]), "");
        assert_eq!(tail_of("a\r\0\nb", &[]), "a\n\nb");
    }

    #[test]
    fn tail_never_carries_the_runs_token_or_the_device_key() {
        let secrets = ["atlasrun_the-run-token".to_owned(), "atlas_device-key".to_owned(), "short".to_owned()];
        let ring = "token=atlas\x1b[31mrun_the-run-token key=atlas_device-key short again atlasrun_the-run-token\n";
        assert_eq!(tail_of(ring, &secrets), "token=[redacted] key=[redacted] short again [redacted]");
        // The cut comes after, so no part of a value is left at the start of a long tail.
        let long = format!("atlasrun_the-run-token{}", "x".repeat(TAIL_BYTES - 5));
        assert_eq!(tail_of(&long, &secrets), format!("…{}", &format!("[redacted]{}", "x".repeat(TAIL_BYTES - 5))[5..]));
    }

    #[test]
    fn tail_cuts_after_cleaning_at_three_thousand_utf16_units() {
        let exact = "x".repeat(TAIL_BYTES);
        assert_eq!(tail_of(&exact, &[]), exact);
        assert_eq!(tail_of(&format!("before{exact}\x1b[31m\n"), &[]), format!("…{exact}"));
        let wide = "界".repeat(TAIL_BYTES);
        assert_eq!(tail_of(&wide, &[]), wide);
        let ring = format!("😀{}", "x".repeat(TAIL_BYTES - 1));
        let mut expected = vec!['…' as u16, 0xde00];
        expected.extend("x".repeat(TAIL_BYTES - 1).encode_utf16());
        assert_eq!(tail_of(&ring, &[]), String::from_utf16_lossy(&expected));
    }
}
