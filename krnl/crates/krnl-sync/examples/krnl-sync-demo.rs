//! Two profiles, two processes, one workspace, no KRNL server: the runner for
//! `tools/sync-two-profiles.sh`. Each profile is a throwaway folder with its own device root,
//! encrypted app database and sync database. The root and the app database's key sit in files in
//! that folder (mode 0600), which only a demo does: the app keeps them in the OS keychain.
//!
//!   krnl-sync-demo init  <dir> <workspace> <person>
//!   krnl-sync-demo serve <dir> [--invite <file>] [--for <secs>] [--relay-only]
//!   krnl-sync-demo join  <dir> <invite file> <person> [--relay-only]
//!   krnl-sync-demo new   <dir> <title>
//!   krnl-sync-demo set   <dir> <issue id> <field> <json value>
//!   krnl-sync-demo sync  <dir> [--relay-only]
//!   krnl-sync-demo show  <dir>
//!
//! Invite links carry a secret, so `serve --invite` writes the link to a file (mode 0600) rather
//! than printing it.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use krnl_core::Table;
use krnl_identity::crypto::random32;
use krnl_identity::{DeviceRoot, Role};
use krnl_store::Store;
use krnl_sync::invite::InviteLink;
use krnl_sync::net::{Hooks, Net, Node, Relays};
use krnl_sync::profile::Profile;
use serde_json::{json, Map, Value};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let net = Net { relays: Relays::Public, relay_only: args.iter().any(|a| a == "--relay-only") };
    let cmd = args.first().map(String::as_str).unwrap_or("");
    let dir = PathBuf::from(args.get(1).ok_or_else(|| anyhow!("which profile folder?"))?);
    match cmd {
        "init" => {
            let p = open(&dir)?;
            let words = p.create_workspace(arg(&args, 2)?, arg(&args, 3)?, &device_name(&dir), None, None)?;
            println!(
                "made workspace {:?} as {}; recovery words: {} words (shown to the person once, not printed here)",
                p.state()?.name,
                arg(&args, 3)?,
                words.phrase().split(' ').count()
            );
            p.words_shown()?;
            describe(&p)?;
        }
        "serve" => {
            let p = Arc::new(open(&dir)?);
            let node = start(p.clone(), net.clone()).await?;
            if let Some(file) = flag("--invite") {
                let link = p.invite(Role::Member, 10 * 60 * 1000, None)?;
                write_private(Path::new(&file), link.encode().as_bytes())?;
                println!("invite link for {:?} written to {file} (single use, 10 minutes)", link.name);
            }
            let until = flag("--for").map(|s| Instant::now() + Duration::from_secs(s.parse().unwrap_or(60)));
            println!("serving; catching up with the other devices every 3 seconds");
            let mut seen = 0usize;
            loop {
                for (peer, r) in node.sync_all().await {
                    match r {
                        Ok((got, sent)) if got.batches + sent.batches + got.entries + sent.entries > 0 => println!(
                            "  {peer}: took {} entries, {} batches ({} rows changed); sent {} entries, {} batches",
                            got.entries, got.batches, got.rows_changed, sent.entries, sent.batches
                        ),
                        Ok(_) => {}
                        Err(e) => println!("  {peer}: unreachable ({e:#})"),
                    }
                }
                let members = p.state()?.members.values().filter(|m| !m.removed).count();
                if members != seen {
                    seen = members;
                    describe(&p)?;
                }
                if until.is_some_and(|t| Instant::now() > t) {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            node.shutdown().await?;
        }
        "join" => {
            let link = InviteLink::parse(&std::fs::read_to_string(arg(&args, 2)?).context("reading the invite file")?)?;
            let p = Arc::new(open(&dir)?);
            let node = start(p.clone(), net).await?;
            let started = Instant::now();
            let words = node.join(&link, arg(&args, 3)?, &device_name(&dir), None).await?;
            println!(
                "joined {:?} through {} in {:.1}s; recovery words: {} (not printed here)",
                link.name,
                hex::encode(&link.admit_by[..4]),
                started.elapsed().as_secs_f64(),
                words.map_or("shown earlier".to_owned(), |w| format!("{} words", w.phrase().split(' ').count()))
            );
            p.words_shown()?;
            describe(&p)?;
            node.shutdown().await?;
        }
        "new" => {
            let p = open(&dir)?;
            let id =
                p.store.write(|w| w.insert(Table::Issues, obj(json!({"title": arg(&args, 2)?, "status": "todo"}))))?;
            println!("{id}");
        }
        "set" => {
            let p = open(&dir)?;
            let value: Value = serde_json::from_str(arg(&args, 4)?).context("the value must be JSON")?;
            let mut fields = Map::new();
            fields.insert(arg(&args, 3)?.to_owned(), value);
            p.store.write(|w| w.patch(Table::Issues, arg(&args, 2)?, fields))?;
            println!("set {} on {}", arg(&args, 3)?, arg(&args, 2)?);
        }
        "sync" => {
            let p = Arc::new(open(&dir)?);
            let node = start(p.clone(), net).await?;
            for (peer, r) in node.sync_all().await {
                match r {
                    Ok((got, sent)) => println!(
                        "{peer}: took {} entries, {} batches ({} rows changed, {} refused); sent {} entries, {} batches",
                        got.entries,
                        got.batches,
                        got.rows_changed,
                        got.refused.len(),
                        sent.entries,
                        sent.batches
                    ),
                    Err(e) => println!("{peer}: unreachable ({e:#})"),
                }
            }
            node.shutdown().await?;
        }
        "show" => {
            let p = open(&dir)?;
            let rows: Vec<(String, Value)> = p.store.read(|r| {
                let mut stmt = r.conn().prepare("select distinct id from ops where tbl = ?1 order by id")?;
                let ids = stmt
                    .query_map([Table::Issues.number()], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                let mut rows = Vec::new();
                for id in ids {
                    if let Some(doc) = r.get(Table::Issues, &id)? {
                        rows.push((id, Value::Object(doc)));
                    }
                }
                Ok(rows)
            })?;
            for (id, doc) in rows {
                println!("{id} {}", serde_json::to_string(&doc)?);
            }
        }
        _ => return Err(anyhow!("commands: init, serve, join, new, set, sync, show")),
    }
    Ok(())
}

/// The profile in `dir`, made on first use: a new device root and app database key, kept in files.
fn open(dir: &Path) -> Result<Profile> {
    std::fs::create_dir_all(dir)?;
    let root = secret_file(&dir.join("device-root"))?;
    let key = secret_file(&dir.join("store-key"))?;
    let store = Store::open_with_legacy_ops(&dir.join("krnl.db"), &key)?;
    Profile::open(dir, DeviceRoot::from_bytes(root), store)
}

/// A 32-byte secret kept in `path`, made the first time.
fn secret_file(path: &Path) -> Result<[u8; 32]> {
    if !path.exists() {
        write_private(path, &*random32())?;
    }
    std::fs::read(path)?.try_into().map_err(|_| anyhow!("{} is not 32 bytes", path.display()))
}

fn hooks() -> Hooks {
    Hooks {
        user_row: Box::new(|_| Ok(krnl_core::new_id(Table::Users))),
        // The demo pairs no devices.
        confirm: Box::new(|_, _| Box::pin(async { false })),
    }
}

async fn start(p: Arc<Profile>, net: Net) -> Result<Node> {
    let node = Node::start(p, net.clone(), hooks()).await?;
    tokio::time::timeout(Duration::from_secs(20), node.online()).await.map_err(|_| anyhow!("not online after 20s"))?;
    let addr = node.addr();
    println!(
        "device {} online ({} relay, {} direct addresses{})",
        node.endpoint().id().fmt_short(),
        addr.relay_urls().count(),
        addr.ip_addrs().count(),
        if net.relay_only { ", relay only" } else { "" }
    );
    Ok(node)
}

fn describe(p: &Profile) -> Result<()> {
    let s = p.state()?;
    for m in s.members.values().filter(|m| !m.removed) {
        let devices: Vec<String> =
            s.devices.values().filter(|d| d.card.user == m.card.user).map(|d| d.card.name.clone()).collect();
        println!("  member {} ({:?}) on {}", m.card.name, m.role, devices.join(", "));
    }
    Ok(())
}

fn arg(args: &[String], i: usize) -> Result<&str> {
    args.get(i).map(String::as_str).ok_or_else(|| anyhow!("missing argument {i}"))
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn device_name(dir: &Path) -> String {
    let host =
        std::fs::read_to_string("/etc/hostname").map(|h| h.trim().to_owned()).unwrap_or_else(|_| "device".into());
    format!("{host}/{}", dir.file_name().and_then(|n| n.to_str()).unwrap_or("profile"))
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    // An existing file keeps its mode on open: make it private before the secret goes in.
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    file.write_all(bytes)?;
    Ok(())
}
