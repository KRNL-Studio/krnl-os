//! The machine's own record of SSH host keys, OpenSSH's `known_hosts` files, read and added to the
//! way `ssh` does it. So krnld trusts exactly the hosts the person's own `ssh` trusts, and a host
//! it learns is one `ssh` then trusts too.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use data_encoding::BASE64;
use hmac::{Hmac, KeyInit, Mac};
use russh::keys::ssh_key::PublicKey;
use sha1::Sha1;

/// What the files say about the key a host showed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// A line for this host has this key.
    Known,
    /// No line for this host has a key of this kind.
    Unknown,
    /// A line for this host has another key of the same kind.
    Changed { file: PathBuf, line: usize },
    /// A line marks this key `@revoked`.
    Revoked { file: PathBuf, line: usize },
}

/// The name a host's keys are filed under: the host itself on port 22, `[host]:port` otherwise.
pub fn name_for(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Looks `key` up for the host filed as `name` in each of `files` (a file that is missing or
/// cannot be read says nothing). A revoked key is refused wherever it is listed; a key listed for
/// the host is known even if another line has an older one.
pub fn check(files: &[PathBuf], name: &str, key: &PublicKey) -> Verdict {
    let mut known = false;
    let mut changed = None;
    for file in files {
        let Ok(text) = fs::read_to_string(file) else { continue };
        for (i, line) in text.lines().enumerate() {
            let Some(entry) = Entry::parse(line) else { continue };
            let same = entry.key.key_data() == key.key_data();
            match entry.marker {
                Marker::Revoked if same => return Verdict::Revoked { file: file.clone(), line: i + 1 },
                Marker::Revoked | Marker::CertAuthority => {}
                Marker::None if !entry.matches(name) => {}
                Marker::None if same => known = true,
                Marker::None if entry.key.algorithm() == key.algorithm() => {
                    changed.get_or_insert(Verdict::Changed { file: file.clone(), line: i + 1 });
                }
                Marker::None => {}
            }
        }
    }
    match (known, changed) {
        (true, _) => Verdict::Known,
        (false, Some(changed)) => changed,
        (false, None) => Verdict::Unknown,
    }
}

/// Adds a line trusting `key` for the host filed as `name` to `file`, as `ssh` does when a person
/// accepts a new host: the file and its folder are made private if they are new, and the name is
/// hashed when `hashed` (OpenSSH's `HashKnownHosts`).
pub fn add(file: &Path, name: &str, key: &PublicKey, hashed: bool) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        if !dir.exists() {
            fs::create_dir_all(dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
            }
        }
    }
    let host = if hashed { hash_name(name, &rand::random::<[u8; 20]>()) } else { name.to_string() };
    let mut plain = key.clone();
    plain.set_comment("");
    let line = plain.to_openssh().map_err(io::Error::other)?;
    let ends_cleanly = fs::read(file).map(|b| b.last().is_none_or(|&c| c == b'\n')).unwrap_or(true);
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut f = options.open(file)?;
    let lead = if ends_cleanly { "" } else { "\n" };
    f.write_all(format!("{lead}{host} {}\n", line.trim_end()).as_bytes())
}

#[derive(Debug, PartialEq, Eq)]
enum Marker {
    None,
    Revoked,
    CertAuthority,
}

struct Entry {
    marker: Marker,
    hosts: String,
    key: PublicKey,
}

impl Entry {
    /// One line of a known_hosts file. Comments, blank lines and lines krnld cannot read (an
    /// unknown marker, a key type it does not know) say nothing, as they say nothing to `ssh`.
    fn parse(line: &str) -> Option<Entry> {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            return None;
        }
        let mut fields = line.split_whitespace();
        let mut hosts = fields.next()?;
        let marker = match hosts {
            "@revoked" => Marker::Revoked,
            "@cert-authority" => Marker::CertAuthority,
            m if m.starts_with('@') => return None,
            _ => Marker::None,
        };
        if marker != Marker::None {
            hosts = fields.next()?;
        }
        let kind = fields.next()?;
        let data = fields.next()?;
        let key = PublicKey::from_openssh(&format!("{kind} {data}")).ok()?;
        Some(Entry { marker, hosts: hosts.to_string(), key })
    }

    /// Whether the line is for the host filed as `name`. Names are compared without case, `*` and
    /// `?` match as in OpenSSH, and a pattern starting with `!` that matches rules the line out.
    fn matches(&self, name: &str) -> bool {
        if let Some(hashed) = self.hosts.strip_prefix("|1|") {
            return hashed_matches(hashed, name);
        }
        let name = name.to_ascii_lowercase();
        let mut hit = false;
        for pattern in self.hosts.split(',') {
            let pattern = pattern.to_ascii_lowercase();
            match pattern.strip_prefix('!') {
                Some(not) if glob(not, &name) => return false,
                Some(_) => {}
                None => hit |= glob(&pattern, &name),
            }
        }
        hit
    }
}

/// `salt|hash`, both base64: whether HMAC-SHA1 of `name` keyed with the salt is the hash.
fn hashed_matches(salt_and_hash: &str, name: &str) -> bool {
    let Some((salt, hash)) = salt_and_hash.split_once('|') else { return false };
    let (Ok(salt), Ok(hash)) = (BASE64.decode(salt.as_bytes()), BASE64.decode(hash.as_bytes())) else {
        return false;
    };
    let Ok(mut mac) = <Hmac<Sha1> as KeyInit>::new_from_slice(&salt) else { return false };
    mac.update(name.as_bytes());
    mac.verify_slice(&hash).is_ok()
}

fn hash_name(name: &str, salt: &[u8; 20]) -> String {
    let mut mac = <Hmac<Sha1> as KeyInit>::new_from_slice(salt).expect("HMAC takes a key of any length");
    mac.update(name.as_bytes());
    format!("|1|{}|{}", BASE64.encode(salt), BASE64.encode(&mac.finalize().into_bytes()))
}

/// OpenSSH's wildcard match: `*` is any run of characters, `?` is one.
fn glob(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut pi, mut ti) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if let Some((sp, st)) = star {
            pi = sp + 1;
            ti = st + 1;
            star = Some((sp, st + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

#[cfg(test)]
mod tests {
    use super::*;

    // Two throwaway ed25519 public keys, as `ssh-keygen` writes them.
    const A: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPIgjSQPM2VleR5UJDc9w2oiiqn4L8vzMmAVIvhbe4fO";
    const B: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJGdLvaZIDg7G2X+3mE0TGCvceK0dRAXYiZ6rGwF1UtX";

    fn key(s: &str) -> PublicKey {
        PublicKey::from_openssh(s).unwrap()
    }

    struct File(PathBuf);
    impl Drop for File {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    fn file(text: &str) -> File {
        let path = std::env::temp_dir().join(format!("krnld-kh-{}-{:x}", std::process::id(), rand::random::<u64>()));
        fs::write(&path, text).unwrap();
        File(path)
    }

    fn verdict(text: &str, name: &str, k: &str) -> Verdict {
        let f = file(text);
        check(std::slice::from_ref(&f.0), name, &key(k))
    }

    #[test]
    fn a_host_is_known_by_name_port_wildcard_or_hash_and_case_does_not_matter() {
        assert_eq!(verdict(&format!("box.lan {A}\n"), "box.lan", A), Verdict::Known);
        assert_eq!(verdict(&format!("other,BOX.lan {A} me@there\n"), "box.LAN", A), Verdict::Known);
        assert_eq!(verdict(&format!("[box.lan]:2222 {A}\n"), "[box.lan]:2222", A), Verdict::Known);
        assert_eq!(verdict(&format!("box.lan {A}\n"), "[box.lan]:2222", A), Verdict::Unknown, "another port");
        assert_eq!(verdict(&format!("*.lan {A}\n"), "box.lan", A), Verdict::Known);
        assert_eq!(verdict(&format!("b?x.lan {A}\n"), "box.lan", A), Verdict::Known);
        assert_eq!(verdict(&format!("*.lan,!box.lan {A}\n"), "box.lan", A), Verdict::Unknown, "ruled out by name");
        let hashed = hash_name("[box.lan]:2222", &[7; 20]);
        assert_eq!(verdict(&format!("{hashed} {A}\n"), "[box.lan]:2222", A), Verdict::Known);
        assert_eq!(verdict(&format!("{hashed} {A}\n"), "box.lan", A), Verdict::Unknown);
    }

    #[test]
    fn another_key_for_the_host_is_a_change_and_a_revoked_key_is_refused_anywhere() {
        let changed = verdict(&format!("# mine\n\nbox.lan {B}\n"), "box.lan", A);
        assert!(matches!(changed, Verdict::Changed { line: 3, .. }), "{changed:?}");
        assert_eq!(verdict(&format!("box.lan {B}\nbox.lan {A}\n"), "box.lan", A), Verdict::Known, "a newer line");
        let revoked = verdict(&format!("box.lan {A}\n@revoked * {A}\n"), "box.lan", A);
        assert!(matches!(revoked, Verdict::Revoked { line: 2, .. }), "{revoked:?}");
        assert_eq!(verdict(&format!("@cert-authority *.lan {A}\n"), "box.lan", A), Verdict::Unknown);
    }

    #[test]
    fn lines_krnld_cannot_read_say_nothing() {
        let text = format!(
            "garbage\n@weird box.lan {A}\nbox.lan ssh-ed25519 not-base64\nbox.lan ssh-unknown AAAA\nbox.lan {A}\n"
        );
        assert_eq!(verdict(&text, "box.lan", A), Verdict::Known);
        let none = check(&[PathBuf::from("/no/such/known_hosts")], "box.lan", &key(A));
        assert_eq!(none, Verdict::Unknown);
    }

    #[test]
    fn a_host_added_is_known_afterwards_hashed_or_not() {
        let f = file(&format!("box.lan {B}"));
        add(&f.0, "[new.lan]:2222", &key(A), true).unwrap();
        add(&f.0, "plain.lan", &key(A), false).unwrap();
        let files = [f.0.clone()];
        assert_eq!(check(&files, "[new.lan]:2222", &key(A)), Verdict::Known);
        assert_eq!(check(&files, "plain.lan", &key(A)), Verdict::Known);
        assert_eq!(check(&files, "box.lan", &key(B)), Verdict::Known, "the line before was kept whole");
        let text = fs::read_to_string(&f.0).unwrap();
        assert!(!text.contains("new.lan") && text.contains("plain.lan"), "{text}");
        assert_eq!(text.lines().count(), 3);
    }
}
