//! The machine's own record of SSH host keys, OpenSSH's `known_hosts` files, read and added to the
//! way `ssh` does it. So krnld trusts exactly the hosts the person's own `ssh` trusts, and a host
//! it learns is one `ssh` then trusts too.

use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

use crate::paths::trusted_file;

use data_encoding::BASE64;
use hmac::{Hmac, KeyInit, Mac};
use russh::keys::ssh_key::{Algorithm, Certificate, PublicKey};
use sha1::Sha1;

/// What the files say about the key a host showed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// A line for this host has this key.
    Known,
    /// No line is for this host.
    Unknown,
    /// A line for this host has another key, of this kind or another.
    Changed { file: PathBuf, line: usize },
    /// A line marks this key `@revoked`, or a revoked keys file lists it.
    Revoked { file: PathBuf, line: usize },
    /// A file that could say something about the host could not be read, so nothing is trusted.
    Unreadable { file: PathBuf, why: String },
}

/// The name a host's keys are filed under: the host itself on port 22, `[host]:port` otherwise.
pub fn name_for(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Looks `key` up for the host filed as `name` in each of `files`. A missing file says nothing; a
/// file that is there but cannot be read, or that another user could have written (see
/// `paths::trusted_file`), refuses every key, since it may hold the host's line. A
/// revoked key is refused wherever it is listed; a key listed for the host is known even if
/// another line has an older one; any other key listed for the host, of any kind, is a change.
pub fn check(files: &[PathBuf], name: &str, key: &PublicKey) -> Verdict {
    let mut known = false;
    let mut changed = None;
    for file in files {
        let lines = match read_lines(file) {
            Ok(Some(lines)) => lines,
            Ok(None) => continue,
            Err(e) => return Verdict::Unreadable { file: file.clone(), why: e.to_string() },
        };
        for (i, line) in lines.iter().enumerate() {
            let Some(entry) = Entry::parse(line) else { continue };
            let same = entry.key.key_data() == key.key_data();
            match entry.marker {
                Marker::Revoked if same => return Verdict::Revoked { file: file.clone(), line: i + 1 },
                Marker::Revoked | Marker::CertAuthority => {}
                Marker::None if !entry.matches(name) => {}
                Marker::None if same => known = true,
                Marker::None => {
                    changed.get_or_insert(Verdict::Changed { file: file.clone(), line: i + 1 });
                }
            }
        }
    }
    match (known, changed) {
        (true, _) => Verdict::Known,
        (false, Some(changed)) => changed,
        (false, None) => Verdict::Unknown,
    }
}

/// The kinds of key filed for the host, so the connection can ask for one of those first, as
/// `ssh` does: a host known by its ECDSA key is not refused for offering a new Ed25519 one.
pub fn kinds(files: &[PathBuf], name: &str) -> Vec<Algorithm> {
    let mut kinds = Vec::new();
    for lines in files.iter().filter_map(|f| read_lines(f).ok().flatten()) {
        for entry in lines.iter().filter_map(|l| Entry::parse(l)) {
            if entry.marker == Marker::None && entry.matches(name) && !kinds.contains(&entry.key.algorithm()) {
                kinds.push(entry.key.algorithm());
            }
        }
    }
    kinds
}

/// What OpenSSH's `RevokedHostKeys` files say of `key`: `Revoked` when one lists the key, or a
/// certificate for it, `Unknown` when none does. As in `ssh`, a file that is missing or cannot be
/// read, a line that is not a key, and a key revocation list (KRL), which krnld cannot read yet,
/// refuse every key; so does a file another user could have written.
pub fn revoked(files: &[PathBuf], key: &PublicKey) -> Verdict {
    for file in files {
        let unreadable = |why: String| Verdict::Unreadable { file: file.clone(), why };
        let lines = match read_lines(file) {
            Ok(Some(lines)) => lines,
            Ok(None) => return unreadable("there is no such file".into()),
            Err(e) => return unreadable(e.to_string()),
        };
        if lines.first().is_some_and(|l| l.starts_with("SSHKRL")) {
            return unreadable("it is a key revocation list, which krnld cannot read yet".into());
        }
        for (i, line) in lines.iter().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut fields = line.split_whitespace();
            let (Some(kind), Some(data)) = (fields.next(), fields.next()) else {
                return unreadable(format!("line {} is not a key", i + 1));
            };
            let text = format!("{kind} {data}");
            let listed = match kind.ends_with("-cert-v01@openssh.com") {
                true => Certificate::from_openssh(&text).map(|c| c.public_key().clone()),
                false => PublicKey::from_openssh(&text).map(|k| k.key_data().clone()),
            };
            match listed {
                Ok(listed) if listed == *key.key_data() => return Verdict::Revoked { file: file.clone(), line: i + 1 },
                Ok(_) => {}
                Err(_) => return unreadable(format!("line {} is not a key krnld can read", i + 1)),
            }
        }
    }
    Verdict::Unknown
}

/// Trusts `key` for the host filed as `name`, as `ssh` does when a person accepts a new host: a
/// line is added to the first of `files` (made private, with a private folder, if new; the name
/// hashed when `hashed`, OpenSSH's `HashKnownHosts`). The files are checked again while that file
/// is locked, and the line is added only if they still know nothing of the host, so two
/// connections approving two keys at once cannot both be added. Returns what the files said:
/// `Unknown` means the key was added. `lock` is one file every krnld of this user locks, whatever
/// known_hosts files each was given and in whatever order.
pub fn trust(files: &[PathBuf], name: &str, key: &PublicKey, hashed: bool, lock: &Path) -> io::Result<Verdict> {
    let file = files.first().ok_or_else(|| io::Error::other("there is no known_hosts file to add the host to"))?;
    if name.is_empty()
        || name.starts_with(['|', '@', '#'])
        || name.contains(|c: char| "*?!,".contains(c) || c.is_whitespace())
    {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("{name:?} is not a host's name")));
    }
    if let Some(dir) = file.parent() {
        if !dir.exists() {
            fs::create_dir_all(dir)?;
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).write(true);
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let held = options.open(lock)?;
    // SAFETY: flock(2) on a descriptor we own; the lock goes when `held` is closed.
    if unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let verdict = check(files, name, key);
    if verdict == Verdict::Unknown {
        let mut options = fs::OpenOptions::new();
        options.create(true).read(true).append(true);
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut f = options.open(file)?;
        trusted_file(file)?;
        append(&mut f, name, key, hashed)?;
    }
    drop(held);
    Ok(verdict)
}

fn append(f: &mut File, name: &str, key: &PublicKey, hashed: bool) -> io::Result<()> {
    let host = if hashed { hash_name(name, &rand::random::<[u8; 20]>()) } else { name.to_string() };
    let mut plain = key.clone();
    plain.set_comment("");
    let line = plain.to_openssh().map_err(io::Error::other)?;
    let mut last = [0u8; 1];
    let ends_cleanly = match f.seek(SeekFrom::End(-1)) {
        Ok(_) => f.read_exact(&mut last).is_err() || last[0] == b'\n',
        Err(_) => true,
    };
    let lead = if ends_cleanly { "" } else { "\n" };
    f.write_all(format!("{lead}{host} {}\n", line.trim_end()).as_bytes())
}

/// The lines of `file`, or None when there is no such file or it is `/dev/null`. A file another
/// user could have written, or that is not a plain file, is an error. A byte that is not UTF-8
/// spoils only its own line.
fn read_lines(file: &Path) -> io::Result<Option<Vec<String>>> {
    if file == Path::new("/dev/null") {
        return Ok(None);
    }
    match trusted_file(file) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
        Ok(()) => {}
    }
    if !fs::metadata(file)?.is_file() {
        return Err(io::Error::other("it is not a plain file"));
    }
    let bytes = fs::read(file)?;
    Ok(Some(bytes.split(|&b| b == b'\n').map(|l| String::from_utf8_lossy(l).into_owned()).collect()))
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

    // Throwaway public keys, as `ssh-keygen` writes them: two Ed25519, one ECDSA.
    const A: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPIgjSQPM2VleR5UJDc9w2oiiqn4L8vzMmAVIvhbe4fO";
    const B: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJGdLvaZIDg7G2X+3mE0TGCvceK0dRAXYiZ6rGwF1UtX";
    // A host certificate for B, from a throwaway authority.
    const B_CERT: &str = "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29tAAAAIN/9EfRT41HtmkYqqvFsTyoXl0en8STQYLXAG51jt8ZqAAAAIJGdLvaZIDg7G2X+3mE0TGCvceK0dRAXYiZ6rGwF1UtXAAAAAAAAAAAAAAACAAAAA2JveAAAAAsAAAAHYm94LmxhbgAAAAAAAAAA//////////8AAAAAAAAAAAAAAAAAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIMitlUlMuE1pfJ9N0K8NSSFafu7eHikxIOY0cBtL3xQzAAAAUwAAAAtzc2gtZWQyNTUxOQAAAEAGaqk0JlLEnqR7IH4qZ6Y2dNR2nevVN/KHUwFewjUmWjVOY1PGgUEgHO16ZKSXuMcujjo8nTCXCxr7WqBs5+gH";
    const E: &str = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBByXpMk0lE1n61osQnVrS+Xt4n5ovlHJcGzAyBod5HomG3OmqF76IBXK/r38C8sG/+eUkRnnItElKpW8itRtZEU=";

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
        let other_kind = verdict(&format!("box.lan {E}\n"), "box.lan", A);
        assert!(matches!(other_kind, Verdict::Changed { line: 1, .. }), "a key of another kind: {other_kind:?}");
        assert_eq!(verdict(&format!("box.lan {B}\nbox.lan {A}\n"), "box.lan", A), Verdict::Known, "a newer line");
        let revoked = verdict(&format!("box.lan {A}\n@revoked * {A}\n"), "box.lan", A);
        assert!(matches!(revoked, Verdict::Revoked { line: 2, .. }), "{revoked:?}");
        assert_eq!(verdict(&format!("@cert-authority *.lan {A}\n"), "box.lan", A), Verdict::Unknown);
    }

    #[test]
    fn lines_krnld_cannot_read_say_nothing_but_a_file_it_cannot_read_refuses_every_key() {
        let text = format!(
            "garbage\n@weird box.lan {A}\nbox.lan ssh-ed25519 not-base64\nbox.lan ssh-unknown AAAA\nbox.lan {A}\n"
        );
        assert_eq!(verdict(&text, "box.lan", A), Verdict::Known);
        let none = check(&[PathBuf::from("/no/such/known_hosts")], "box.lan", &key(A));
        assert_eq!(none, Verdict::Unknown);

        let f = file("");
        fs::write(&f.0, [b"# caf\xe9\n".as_slice(), format!("box.lan {B}\n").as_bytes()].concat()).unwrap();
        let after_bad_byte = check(std::slice::from_ref(&f.0), "box.lan", &key(A));
        assert!(matches!(after_bad_byte, Verdict::Changed { line: 2, .. }), "{after_bad_byte:?}");
        let folder = std::env::temp_dir();
        let unreadable = check(&[folder], "box.lan", &key(A));
        assert!(matches!(unreadable, Verdict::Unreadable { .. }), "{unreadable:?}");
    }

    #[test]
    fn a_revoked_keys_file_refuses_the_keys_it_lists_and_a_list_krnld_cannot_read_refuses_all() {
        let f = file(&format!("# old\n{B} gone\n"));
        let revoked = |f: &File, k: &str| super::revoked(std::slice::from_ref(&f.0), &key(k));
        assert!(matches!(revoked(&f, B), Verdict::Revoked { line: 2, .. }));
        assert_eq!(revoked(&f, A), Verdict::Unknown);
        let cert = file(&format!("{B_CERT}\n"));
        assert!(matches!(revoked(&cert, B), Verdict::Revoked { line: 1, .. }), "a certificate revokes its key");
        let two = [file(&format!("{A}\n")), file(&format!("{B}\n"))];
        let both: Vec<PathBuf> = two.iter().map(|f| f.0.clone()).collect();
        assert!(matches!(super::revoked(&both, &key(B)), Verdict::Revoked { .. }), "every file is read");
        for bad in ["SSHKRL\n\0\0\0\0\x01", "not-a-key\n", "ssh-ed25519 not-base64\n"] {
            fs::write(&f.0, bad).unwrap();
            assert!(matches!(revoked(&f, A), Verdict::Unreadable { .. }), "{bad:?}");
        }
        let missing = super::revoked(&[PathBuf::from("/no/such/revoked")], &key(A));
        assert!(matches!(missing, Verdict::Unreadable { .. }));
    }

    #[test]
    fn a_file_another_user_could_have_written_is_not_trusted() {
        use std::os::unix::fs::PermissionsExt;
        let f = file(&format!("box.lan {A}\n"));
        fs::set_permissions(&f.0, fs::Permissions::from_mode(0o666)).unwrap();
        let open = check(std::slice::from_ref(&f.0), "box.lan", &key(A));
        assert!(matches!(open, Verdict::Unreadable { .. }), "{open:?}");
        fs::set_permissions(&f.0, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(check(std::slice::from_ref(&f.0), "box.lan", &key(A)), Verdict::Known);
        assert_eq!(check(&[PathBuf::from("/dev/null")], "box.lan", &key(A)), Verdict::Unknown);
    }

    #[test]
    fn kinds_lists_the_keys_filed_for_the_host() {
        let f = file(&format!("box.lan {E}\nother.lan {A}\n@revoked box.lan {B}\nbox.lan {B}\n"));
        let kinds = kinds(std::slice::from_ref(&f.0), "box.lan");
        assert_eq!(kinds, [key(E).algorithm(), key(A).algorithm()]);
    }

    #[test]
    fn trusting_a_host_adds_it_only_while_nothing_is_known_of_it_and_never_as_a_pattern() {
        let f = file(&format!("box.lan {B}"));
        let lock = file("");
        let trust =
            |files: &[PathBuf], name: &str, k: &PublicKey, hashed| super::trust(files, name, k, hashed, &lock.0);
        let files = [f.0.clone()];
        assert_eq!(trust(&files, "[new.lan]:2222", &key(A), true).unwrap(), Verdict::Unknown);
        assert_eq!(trust(&files, "plain.lan", &key(A), false).unwrap(), Verdict::Unknown);
        let second = trust(&files, "plain.lan", &key(B), false).unwrap();
        assert!(matches!(second, Verdict::Changed { line: 3, .. }), "a second key is not added: {second:?}");
        for pattern in ["*", "*.lan", "a,b", "!x", "|1|x|y", "two words", ""] {
            assert!(trust(&files, pattern, &key(A), false).is_err(), "{pattern:?}");
        }
        assert_eq!(check(&files, "[new.lan]:2222", &key(A)), Verdict::Known);
        assert_eq!(check(&files, "plain.lan", &key(A)), Verdict::Known);
        assert_eq!(check(&files, "box.lan", &key(B)), Verdict::Known, "the line before was kept whole");
        let text = fs::read_to_string(&f.0).unwrap();
        assert!(!text.contains("new.lan") && text.contains("plain.lan"), "{text}");
        assert_eq!(text.lines().count(), 3);
        assert!(text.ends_with('\n'), "{text}");
    }
}
