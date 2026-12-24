//! The core without a window: for the side-by-side check, the measurements, a browser, and a hosted
//! workspace server (a VPS, Fly, Hetzner, KRNL Cloud).
//!
//!   krnl-serve [serve] --db PATH [--keychain PROFILE | --key-hex HEX] [--listen HOST:PORT | --port N]
//!              [--ui DIR] [--token T] [--name N] [--email E]
//!              [--auth-mode local|token|workos] [--tokens-file FILE] [--public-origin ORIGIN]
//!              [[--workos-client-id CLIENT] [--jwks-url URL --issuer ISS] [--audience AUD]
//!               (--workos-org-id ORG | --workos-subject SUB) [--admin-role ROLE]...]
//!              [--cors-origin ORIGIN]... [--allowed-host HOST]...
//!              [--trust-proxy [--trust-proxy-header x-forwarded-for|fly-client-ip] [--trusted-proxy CIDR]...]
//!              [--workos-allowed-origin ORIGIN]
//!              [--backup-interval-secs N [--backup-retain N] [--changes-interval-secs N]]
//!              [--blob-delete-grace-secs N] [--init | --restore]
//!   krnl-serve snapshot export --db PATH (--keychain PROFILE | --key-hex HEX) --out FILE
//!              [--snapshot-key-hex HEX] [--force]
//!   krnl-serve snapshot import --in FILE --db PATH (--keychain PROFILE | --key-hex HEX)
//!              [--snapshot-key-hex HEX] [--force] [--max-import-bytes N] [--rebind-owner FROM:TO]
//!   krnl-serve backup fenced --db PATH
//!   krnl-serve backup restore --db PATH (--keychain PROFILE | --key-hex HEX) [--force]
//!              [--backup-key KEY [--with-changes]]
//!              [--max-import-bytes N]
//!   krnl-serve backup list
//!   krnl-serve maintenance confirm-single-writer --db PATH (--keychain PROFILE | --key-hex HEX)
//!   krnl-serve maintenance prune-ops --db PATH --confirm-single-writer (--keychain PROFILE | --key-hex HEX)
//!   krnl-serve maintenance vacuum --db PATH (--keychain PROFILE | --key-hex HEX)
//!   krnl-serve auth sign-ins --db PATH (--keychain PROFILE | --key-hex HEX)
//!   krnl-serve auth rebind-owner --db PATH (--keychain PROFILE | --key-hex HEX) --from FROM|auto --to TO
//!   krnl-serve auth rebind --db PATH (--keychain PROFILE | --key-hex HEX) --email EMAIL --to TO [--also]
//!   krnl-serve inbox import --db PATH (--keychain PROFILE | --key-hex HEX) --in FILE
//!   krnl-serve invite create [--server URL] [--host HOST] (--email E | --id ID) [--name N] [--admin]
//!              [--expires-in-secs N] [--note TEXT]
//!   krnl-serve invite list [--server URL] [--host HOST]
//!   krnl-serve invite withdraw ID [--server URL] [--host HOST]
//!   krnl-serve devices list [--server URL] [--host HOST]
//!   krnl-serve devices revoke ID [--server URL] [--host HOST]
//!   krnl-serve help | --help
//!   krnl-serve version | --version
//!
//! (`snapshot-export` and `snapshot-import` are the same as `snapshot export` and `snapshot import`.)
//!
//! `serve` prints one line of JSON, `{"url": ..., "token": ..., "mode": ...}`, once it is listening. With
//! no flags beyond today's it listens on 127.0.0.1 at a free port with the launch token, as it always has.
//! `--auth-mode local` (the default) listens on a loopback address only: it refuses to start on any
//! other, since its one token is the whole of its sign-in. A hosted core (`--auth-mode token | workos`)
//! prints no token: its callers bring their own, and browsers sign in at `/auth/sign-in`. Put a TLS proxy
//! in front of it (Caddy, a load balancer): bearer tokens must never cross a network in clear.
//!
//! Each flag can come from the environment instead: KRNL_DB, KRNL_DB_KEY_HEX, KRNL_KEYCHAIN_PROFILE,
//! KRNL_LISTEN, KRNL_UI_DIR, KRNL_AUTH_MODE, KRNL_AUTH_TOKENS (a JSON array), KRNL_TOKENS_FILE,
//! KRNL_PUBLIC_ORIGIN, KRNL_WORKOS_JWKS_URL, KRNL_WORKOS_ISSUER, KRNL_WORKOS_AUDIENCE, KRNL_WORKOS_ORG_ID,
//! KRNL_WORKOS_SUBJECT, KRNL_WORKOS_ADMIN_ROLES (comma separated), KRNL_WORKOS_CLIENT_ID,
//! KRNL_WORKOS_API_KEY (no flag: a flag shows in the process list), KRNL_ADMIN_TOKEN, KRNL_CORS_ORIGINS and
//! KRNL_ALLOWED_HOSTS (comma separated), KRNL_BACKUP_INTERVAL_SECS, KRNL_BACKUP_RETAIN,
//! KRNL_BLOB_DELETE_GRACE_SECS, KRNL_MAX_IMPORT_BYTES, KRNL_SHUTDOWN_GRACE_SECS, KRNL_TRUST_PROXY (1),
//! KRNL_TRUST_PROXY_HEADER, KRNL_TRUSTED_PROXIES (comma separated), KRNL_INIT (1), KRNL_RESTORE (1),
//! KRNL_WORKOS_ALLOWED_ORIGIN, KRNL_BACKUP_KEY, KRNL_BACKUP_CHANGES (1), KRNL_CHANGES_INTERVAL_SECS,
//! KRNL_CLOUD_WORKSPACE_ID, and the object store's KRNL_BLOB_BACKEND and KRNL_S3_* (storage_s3.rs).
//! A hosted core whose ATLAS_PUBLIC_URL is unset takes it from an https:// public origin
//! (KRNL_PUBLIC_ORIGIN), so remote MCP, dev mode passes and what changed? links are served at the address
//! browsers use rather than answering "Configure ATLAS_PUBLIC_URL". A value that is set is kept as it is.
//!
//! The server defaults to two Tokio workers and up to 16 blocking threads. Set KRNL_WORKER_THREADS or
//! TOKIO_WORKER_THREADS to change the worker count, and KRNL_MAX_BLOCKING_THREADS for the blocking pool.
//!
//! `--workos-client-id` (with KRNL_WORKOS_API_KEY) has a WorkOS core sign browsers in itself, with WorkOS
//! AuthKit (remote_auth/authkit.rs): `/auth/sign-in` goes to WorkOS, which comes back to the redirect URI
//! `--public-origin` + `/auth/callback`, so the public origin is required, and the redirect URI must be
//! listed in the WorkOS dashboard. The JWKS URL and issuer then default to the client's own
//! (`https://api.workos.com/sso/jwks/CLIENT`, `https://api.workos.com/user_management/CLIENT`).
//! Such a core with KRNL_WORKOS_DELETE_LOGINS=1 deletes an account's WorkOS login (with KRNL_WORKOS_API_KEY)
//! once the account has been deleted, as the legacy app does. Set it only where the WorkOS environment serves
//! this core alone: a WorkOS login is the person's across the whole environment (functions/account_deletion.rs).
//!
//! `auth rebind` gives the one person with `--email` the sign-in `--to` (`workos|<user id>`, `token|<id>`
//! or `local`), for an account WorkOS cannot match by itself. A WorkOS sign-in no one is bound to yet is
//! given, when WorkOS says its email is verified, to the one member here with that email and no WorkOS
//! sign-in, without this (snapshot.rs `bind_by_verified_email`). With the core stopped, `--also` adds
//! an unused `workos|<user id>` to an active member's sign-ins and keeps the existing ones.
//!
//! A hosted core refuses to start when its database is missing (a new or unmounted volume) rather than
//! make an empty workspace: restore a backup or import an export first, or pass `--init` (KRNL_INIT=1)
//! once for a workspace that is meant to be new. A core for one person makes its database as before.
//! `--restore` (KRNL_RESTORE=1) makes the start a restore: with no database, the newest verified
//! backup (or KRNL_BACKUP_KEY's) is put in place first, as `backup restore` would, and then served. With
//! a database there it does nothing. The newest backup brings back what was sent after it
//! (`--changes-interval-secs`, 30 by default); one that is named does only with `--with-changes`
//! (KRNL_BACKUP_CHANGES=1). Unset both once the workspace is up (docs/fly.md).
//!
//! `--trust-proxy` takes a loopback peer (a TLS proxy such as Caddy on this machine) at its word about the
//! caller's address (the last `X-Forwarded-For` entry, else `X-Real-IP`), so the per-address limits count
//! each caller. `--trusted-proxy CIDR` names the peers that are the proxy instead of loopback, and
//! `--trust-proxy-header fly-client-ip` reads Fly's `Fly-Client-IP` instead (docs/fly.md). A header from
//! any other peer is ignored.
//! `--workos-allowed-origin` names the one KRNL Cloud dashboard origin that may hand a browser a session
//! (`POST /auth/session`) across origins; it must be on the same site as this core for the cookie to
//! stick.
//!
//! `invite` and `devices` talk to a token core that is running (`--auth-mode token`), with KRNL_ADMIN_TOKEN
//! from the environment (never a flag: a flag shows in the process list). `invite create` makes a one-use
//! invite for a person and prints its code and, when the server knows its public origin, its link, for
//! the desktop's Add home dialog. The code is shown once. `devices revoke` signs one device out
//! (remote_auth/invites.rs). The server is `--server` (KRNL_SERVER_URL), else this machine at
//! `--listen`'s port (KRNL_LISTEN). The request names `--host`, else the public origin's host
//! (KRNL_PUBLIC_ORIGIN), else the first allowed host (KRNL_ALLOWED_HOSTS), so a server that keeps to its
//! own name answers. A server with KRNL_ADMIN_TOKEN may start with no static tokens at all, and invite
//! everyone.
//!
//! `backup restore` restores `--backup-key` (one `backup list` names, or the object key of the last changes a
//! final backup named), or else the newest verified backup that passes every check, passing over a damaged one
//! for the next older.
//!
//! An import that was cut short (`{db}.importing` is there) stops the core from starting: it says where
//! the database it replaced is kept, and how to keep the import or go back.
//!
//! A workspace moved here from another core while this one ran (krnl-api moves.rs) is put in place by
//! stopping the core and starting it again on the same address with the same token: the database it
//! replaces is kept beside it, and the copy comes up fenced until the move ends. KRNL_MAX_IMPORT_BYTES
//! (`--max-import-bytes`) also bounds what a move brings in (8 GiB by default).
//!
//! A workspace fenced before it stopped (`POST /api/admin/fence`) comes back fenced: read-only, its
//! scheduler and offloader held, until an admin takes the fence down. Backups go on: they only read.
//!
//! SIGTERM or Ctrl-C stops taking connections, tells the realtime sockets, the scheduler, the offloader
//! and the backup job to stop, waits for them and for the requests in flight within one deadline of
//! KRNL_SHUTDOWN_GRACE_SECS (10), and only then folds the WAL into the database file.

use std::net::SocketAddr;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use krnl_api::backup::BackupConfig;
use krnl_api::hosted::{provisioning, Cors, TrustProxy};
use krnl_api::remote_auth::{AuthKitConfig, AuthMode, RemoteAuth, WorkosConfig};
use krnl_api::snapshot::{ExportOptions, ImportOptions, Rebind};
use krnl_api::storage_s3::{S3Client, S3Config};
use krnl_api::{App, Identity};
use krnl_keys::KeySource;
use krnl_store::Store;

/// The value after `name`, or the environment's `env`.
fn arg(args: &[String], name: &str, env: Option<&str>) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
        .or_else(|| env.and_then(|e| std::env::var(e).ok()).filter(|v| !v.trim().is_empty()))
}

/// Every value after `name`, and the environment's `env`, comma separated.
fn args_all(args: &[String], name: &str, env: &str) -> Vec<String> {
    let mut out: Vec<String> = args.windows(2).filter(|w| w[0] == name).map(|w| w[1].clone()).collect();
    if let Ok(v) = std::env::var(env) {
        out.extend(v.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned));
    }
    out
}

fn flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn number(args: &[String], name: &str, env: &str) -> Result<Option<u64>> {
    arg(args, name, Some(env))
        .map(|v| v.trim().parse().with_context(|| format!("{name} {v:?} is not a number")))
        .transpose()
}

fn serve_runtime(env: impl Fn(&str) -> Option<String>) -> Result<tokio::runtime::Runtime> {
    let configured = |name: &str| env(name).filter(|value| !value.trim().is_empty());
    let limit = |name: &str, fallback: Option<&str>, default| {
        let (name, value) = match configured(name) {
            Some(value) => (name, Some(value)),
            None => fallback.map_or((name, None), |name| (name, configured(name))),
        };
        match value {
            Some(value) => value
                .trim()
                .parse::<NonZeroUsize>()
                .map(NonZeroUsize::get)
                .with_context(|| format!("{name} must be a positive thread count")),
            None => Ok(default),
        }
    };
    Ok(tokio::runtime::Builder::new_multi_thread()
        .worker_threads(limit("KRNL_WORKER_THREADS", Some("TOKIO_WORKER_THREADS"), 2)?)
        .max_blocking_threads(limit("KRNL_MAX_BLOCKING_THREADS", None, 16)?)
        .enable_all()
        .build()?)
}

/// What a person running a server needs. The module's own words have every flag.
const HELP: &str = "\
krnl-serve runs a KRNL OS server.

  krnl-serve serve                                     start it, set up by the KRNL_ settings
  krnl-serve version                                   print the version

People and devices, on a server that is running (KRNL_ADMIN_TOKEN from the environment):
  krnl-serve invite create --email <email> [--admin]   make an invite for one person
  krnl-serve invite list                               list the invites
  krnl-serve invite withdraw <id>                      take one back
  krnl-serve devices list                              list the devices signed in
  krnl-serve devices revoke <id>                       sign one out

Backups and copies, with the server stopped for a restore or an import:
  krnl-serve backup list                               list the backups
  krnl-serve backup restore --db <file>                put the newest one back
  krnl-serve snapshot export --db <file> --out <file>  copy a workspace to a file
  krnl-serve snapshot import --in <file> --db <file>   make a workspace from a copy

More: https://github.com/KRNL-Studio/krnl-os/blob/main/docs/vps.md
";

/// The answer to `help` or `version`, however it is asked. `maintenance` has help of its own.
fn about(args: &[String]) -> Option<String> {
    let word = args.get(1).map_or("", String::as_str);
    let asked = |names: [&str; 2]| args.iter().skip(1).any(|a| names.contains(&a.as_str()));
    match word {
        "maintenance" => None,
        _ if word == "help" || asked(["--help", "-h"]) => Some(HELP.to_owned()),
        "version" | "--version" | "-V" => Some(format!("krnl-serve {}\n", env!("CARGO_PKG_VERSION"))),
        _ => None,
    }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if let Some(answer) = about(&args) {
        print!("{answer}");
        return Ok(());
    }
    krnl_api::limit_heaps();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env().add_directive("info".parse()?))
        .with_writer(std::io::stderr)
        .init();
    let sub = |i: usize| args.get(i).map(String::as_str);
    match (sub(1), sub(2)) {
        (Some("snapshot-export"), _) | (Some("snapshot"), Some("export")) => snapshot_export(&args),
        (Some("snapshot-import"), _) | (Some("snapshot"), Some("import")) => snapshot_import(&args),
        (Some("snapshot"), other) => bail!("snapshot takes export or import, not {other:?}"),
        (Some("backup"), Some("fenced")) => backup_fenced(&args),
        (Some("backup"), Some("restore")) => backup_restore(&args),
        (Some("backup"), Some("list")) => backup_list(),
        (Some("backup"), other) => bail!("backup takes fenced, restore or list, not {other:?}"),
        (Some("maintenance"), _) => maintenance(&args),
        (Some("auth"), Some("rebind-owner")) => auth_rebind(&args),
        (Some("auth"), Some("rebind")) => auth_rebind_email(&args),
        (Some("auth"), Some("sign-ins")) => auth_sign_ins(&args),
        (Some("auth"), other) => bail!("auth takes rebind-owner, rebind or sign-ins, not {other:?}"),
        (Some("inbox"), Some("import")) => import_inbox(&args),
        (Some("inbox"), _) => bail!("inbox takes import"),
        (Some("invite" | "devices"), _) => {
            serve_runtime(|name| std::env::var(name).ok())?.block_on(admin_command(&args))
        }
        // A flag, or nothing, is `serve`. Another word is a mistake, not a server to start.
        (Some(word), _) if word != "serve" && !word.starts_with('-') => {
            bail!("unknown command {word} (`krnl-serve help` lists them)")
        }
        _ => {
            // It changes the environment, so it comes before the runtime starts any thread.
            if let Some(url) = derived_public_url(&args, |name| std::env::var(name).ok()) {
                tracing::info!("ATLAS_PUBLIC_URL is not set: using the public origin, {url}");
                std::env::set_var("ATLAS_PUBLIC_URL", url);
            }
            serve_runtime(|name| std::env::var(name).ok())?.block_on(serve(&args))
        }
    }
}

/// ATLAS_PUBLIC_URL for a hosted core that was given none: its https:// public origin. None for a core for
/// one person, an http:// origin (remote MCP refuses one), or a value that is set already.
fn derived_public_url(args: &[String], env: impl Fn(&str) -> Option<String>) -> Option<String> {
    if env("ATLAS_PUBLIC_URL").is_some_and(|v| !v.trim().is_empty()) {
        return None;
    }
    let configured = |name: &str, var: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1).cloned())
            .or_else(|| env(var))
            .filter(|v| !v.trim().is_empty())
    };
    let mode: AuthMode = configured("--auth-mode", "KRNL_AUTH_MODE").as_deref().unwrap_or("local").parse().ok()?;
    if mode == AuthMode::Local {
        return None;
    }
    let origin = krnl_api::storage::parse_public_origin(&configured("--public-origin", "KRNL_PUBLIC_ORIGIN")?).ok()?;
    (origin.scheme() == "https").then(|| origin.origin().ascii_serialization())
}

/// Where `invite` and `devices` reach the running server, and the host they name (see the module's
/// documentation).
fn admin_target(args: &[String]) -> Result<(url::Url, Option<String>)> {
    let (server, named) = match arg(args, "--server", Some("KRNL_SERVER_URL")) {
        Some(server) => (server, true),
        None => {
            let listen = arg(args, "--listen", Some("KRNL_LISTEN"))
                .context("name the running server with --server URL (KRNL_SERVER_URL), or set KRNL_LISTEN")?;
            let addr: SocketAddr =
                listen.parse().with_context(|| format!("KRNL_LISTEN {listen:?} is not HOST:PORT"))?;
            let ip = match addr.ip() {
                ip if !ip.is_unspecified() => ip,
                std::net::IpAddr::V4(_) => std::net::Ipv4Addr::LOCALHOST.into(),
                std::net::IpAddr::V6(_) => std::net::Ipv6Addr::LOCALHOST.into(),
            };
            (format!("http://{}", SocketAddr::new(ip, addr.port())), false)
        }
    };
    let server = url::Url::parse(server.trim()).with_context(|| format!("--server {server:?} is not a URL"))?;
    ensure!(matches!(server.scheme(), "http" | "https"), "--server must be an http:// or https:// address");
    // The admin token goes with every call: in the clear only to this machine.
    let loopback = match server.host() {
        Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    ensure!(
        server.scheme() == "https" || !named || loopback,
        "--server may be http:// only on this machine (localhost, 127.0.0.1, [::1]): use https:// for another, \
         so the admin token is not sent in the clear"
    );
    let host = arg(args, "--host", None)
        .or_else(|| {
            let origin = arg(args, "--public-origin", Some("KRNL_PUBLIC_ORIGIN"))?;
            let url = url::Url::parse(origin.trim()).ok()?;
            Some(match url.port() {
                Some(port) => format!("{}:{port}", url.host_str()?),
                None => url.host_str()?.to_owned(),
            })
        })
        .or_else(|| args_all(args, "--allowed-host", "KRNL_ALLOWED_HOSTS").into_iter().next());
    Ok((server, host))
}

/// `krnl-serve invite ...` and `krnl-serve devices ...`: one admin call to the running server.
async fn admin_command(args: &[String]) -> Result<()> {
    let (method, path, body) = admin_request(args)?;
    let token = std::env::var("KRNL_ADMIN_TOKEN")
        .ok()
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .context("set KRNL_ADMIN_TOKEN, the server's admin token, in the environment")?;
    let (server, host) = admin_target(args)?;
    let (status, answer) =
        krnl_api::remote_auth::invites::admin_call(&server, host.as_deref(), &token, method, &path, body)
            .await
            .with_context(|| format!("could not reach the server at {server}"))?;
    if status == 404 && answer.get("errorMessage").is_none() {
        bail!("the server at {server} has no invites: is it a token core (--auth-mode token) of this version?");
    }
    ensure!(
        status == 200,
        "the server answered {status}: {}",
        answer["errorMessage"].as_str().or(answer["error"].as_str()).unwrap_or("no reason given")
    );
    println!("{}", serde_json::to_string_pretty(&answer)?);
    Ok(())
}

/// What `invite` or `devices` asks the server: the method, the path and the body.
fn admin_request(args: &[String]) -> Result<(&'static str, String, Option<serde_json::Value>)> {
    use krnl_api::remote_auth::invites::{ADMIN_DEVICES, ADMIN_INVITES};
    let id = || -> Result<String> {
        let id = args.get(3).filter(|a| !a.starts_with("--")).context("name the one to remove: its id, from list")?;
        ensure!(id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'), "{id:?} is not an id from list");
        Ok(id.clone())
    };
    Ok(match (args.get(1).map(String::as_str), args.get(2).map(String::as_str)) {
        (Some("invite"), Some("create")) => {
            let mut body = serde_json::json!({ "admin": flag(args, "--admin") });
            for (name, key) in [("--id", "id"), ("--email", "email"), ("--name", "name"), ("--note", "note")] {
                if let Some(value) = arg(args, name, None) {
                    body[key] = value.into();
                }
            }
            ensure!(
                body.get("id").is_some() || body.get("email").is_some(),
                "name the person the invite is for: --email E or --id ID"
            );
            if let Some(secs) = number(args, "--expires-in-secs", "KRNL_INVITE_EXPIRES_IN_SECS")? {
                body["expiresInSecs"] = secs.into();
            }
            ("POST", ADMIN_INVITES.to_owned(), Some(body))
        }
        (Some("invite"), Some("list")) => ("GET", ADMIN_INVITES.to_owned(), None),
        (Some("invite"), Some("withdraw")) => ("DELETE", format!("{ADMIN_INVITES}/{}", id()?), None),
        (Some("invite"), other) => bail!("invite takes create, list or withdraw, not {other:?}"),
        (Some("devices"), Some("list")) => ("GET", ADMIN_DEVICES.to_owned(), None),
        (Some("devices"), Some("revoke")) => ("DELETE", format!("{ADMIN_DEVICES}/{}", id()?), None),
        (Some("devices"), other) => bail!("devices takes list or revoke, not {other:?}"),
        _ => bail!("not an invite or devices command"),
    })
}

fn import_inbox(args: &[String]) -> Result<()> {
    let db = db_path(args)?;
    let input = arg(args, "--in", None).context("--in FILE is required")?;
    let key = database_key(args, false)?;
    let report = krnl_api::inbox_history::import_file(&db, &key, Path::new(&input))?;
    println!("{}", serde_json::to_string(&report)?);
    Ok(())
}

fn db_path(args: &[String]) -> Result<PathBuf> {
    Ok(PathBuf::from(arg(args, "--db", Some("KRNL_DB")).context("--db PATH is required")?))
}

/// The database key: `--key-hex`, `--keychain`, or KRNL_DB_KEY_HEX / KRNL_KEYCHAIN_PROFILE. A keychain
/// key is made only for a database with no data yet (`may_create`).
fn database_key(args: &[String], may_create: bool) -> Result<[u8; 32]> {
    let hex = args.iter().position(|a| a == "--key-hex").and_then(|i| args.get(i + 1).cloned());
    let profile = args.iter().position(|a| a == "--keychain").and_then(|i| args.get(i + 1).cloned());
    match (hex, profile) {
        (Some(hex), _) => krnl_keys::database_key(&KeySource::Hex(hex), may_create),
        (None, Some(profile)) => krnl_keys::database_key(&KeySource::Keychain { profile }, may_create),
        (None, None) => match (std::env::var("KRNL_DB_KEY_HEX").ok(), std::env::var("KRNL_KEYCHAIN_PROFILE").ok()) {
            (Some(hex), _) if !hex.trim().is_empty() => {
                krnl_keys::database_key(&KeySource::Hex(hex.trim().into()), may_create)
            }
            (_, Some(profile)) if !profile.trim().is_empty() => {
                krnl_keys::database_key(&KeySource::Keychain { profile: profile.trim().into() }, may_create)
            }
            _ => bail!("--keychain PROFILE or --key-hex HEX (or KRNL_DB_KEY_HEX) is required"),
        },
    }
}

fn snapshot_key(args: &[String]) -> Result<Option<[u8; 32]>> {
    arg(args, "--snapshot-key-hex", Some("KRNL_SNAPSHOT_KEY_HEX"))
        .map(|hex| krnl_keys::database_key(&KeySource::Hex(hex), false))
        .transpose()
}

fn blob_client() -> Result<Option<S3Client>> {
    Ok(S3Config::from_env(|name| std::env::var(name).ok())?.map(S3Client::new))
}

fn snapshot_export(args: &[String]) -> Result<()> {
    let db = db_path(args)?;
    let out = PathBuf::from(arg(args, "--out", None).context("--out FILE is required")?);
    let key = database_key(args, false)?;
    let snapshot_key = snapshot_key(args)?;
    let blobs = blob_client()?;
    let options =
        ExportOptions { snapshot_key: snapshot_key.as_ref(), blobs: blobs.as_ref(), force: flag(args, "--force") };
    let info = krnl_api::snapshot::export(&db, &key, &out, options)?;
    println!("{}", serde_json::to_string(&info)?);
    Ok(())
}

fn snapshot_import(args: &[String]) -> Result<()> {
    let input = PathBuf::from(arg(args, "--in", None).context("--in FILE is required")?);
    let db = db_path(args)?;
    let has_data = db.metadata().is_ok_and(|m| m.len() > 0);
    let key = database_key(args, !has_data)?;
    let snapshot_key = snapshot_key(args)?;
    let rebind = arg(args, "--rebind-owner", Some("KRNL_REBIND_OWNER")).map(|r| r.parse::<Rebind>()).transpose()?;
    let max_bytes = number(args, "--max-import-bytes", "KRNL_MAX_IMPORT_BYTES")?
        .unwrap_or(krnl_api::snapshot::DEFAULT_MAX_IMPORT_BYTES);
    let options =
        ImportOptions { snapshot_key: snapshot_key.as_ref(), force: flag(args, "--force"), max_bytes, rebind };
    let info = krnl_api::snapshot::import(&input, &db, &key, options)?;
    println!("{}", serde_json::to_string(&info)?);
    Ok(())
}

fn backup_fenced(args: &[String]) -> Result<()> {
    ensure!(
        !args.iter().any(|arg| arg == "--key-hex" || arg.starts_with("--key-hex=")),
        "backup fenced requires KRNL_DB_KEY_HEX or a keychain profile"
    );
    let db = krnl_keys::real_path(&db_path(args)?)?;
    let fence = krnl_api::hosted::fence_path(&db);
    ensure!(fence.is_file(), "fence the source before making its final backup");
    let key = database_key(args, false)?;
    let client = blob_client()?.context("backup fenced needs KRNL_BLOB_BACKEND=s3 and KRNL_S3_*")?;
    let info = krnl_api::backup::migration_backup(&db, &key, &client)?;
    ensure!(fence.is_file(), "the source fence was lifted during backup");
    println!("{}", serde_json::to_string(&info)?);
    Ok(())
}

fn chosen_backup(args: &[String]) -> Option<String> {
    arg(args, "--backup-key", Some("KRNL_BACKUP_KEY")).map(|k| k.trim().to_owned())
}

/// The newest backup comes back with what changed after it. A chosen one comes back as it was, unless what changed
/// is asked for as well: KRNL Cloud names the newest backup when it restores a workspace.
fn with_changes(args: &[String]) -> bool {
    chosen_backup(args).is_none() || flag(args, "--with-changes") || env_on("KRNL_BACKUP_CHANGES")
}

fn backup_restore(args: &[String]) -> Result<()> {
    let db = db_path(args)?;
    let has_data = db.metadata().is_ok_and(|m| m.len() > 0);
    let key = database_key(args, false).or_else(|e| if has_data { Err(e) } else { database_key(args, true) })?;
    let client = blob_client()?.context("backup restore needs KRNL_BLOB_BACKEND=s3 and KRNL_S3_*")?;
    let options = krnl_api::backup::RestoreOptions {
        force: flag(args, "--force"),
        backup: chosen_backup(args),
        changes: with_changes(args),
        max_bytes: number(args, "--max-import-bytes", "KRNL_MAX_IMPORT_BYTES")?
            .unwrap_or(krnl_api::snapshot::DEFAULT_MAX_IMPORT_BYTES),
    };
    let info = krnl_api::backup::restore(&client, &db, &key, &options)?;
    println!("{}", serde_json::to_string(&info)?);
    Ok(())
}

fn backup_list() -> Result<()> {
    let client = blob_client()?.context("backup list needs KRNL_BLOB_BACKEND=s3 and KRNL_S3_*")?;
    println!("{}", serde_json::to_string(&krnl_api::backup::verified(&client)?)?);
    Ok(())
}

fn maintenance(args: &[String]) -> Result<()> {
    let action = args.get(2).map(String::as_str);
    let prune = action == Some("prune-ops");
    let usage = match action {
        Some("confirm-single-writer") =>
            "usage: krnl-serve maintenance confirm-single-writer --db PATH [--key-hex HEX | --keychain PROFILE]",
        Some("prune-ops") =>
            "usage: krnl-serve maintenance prune-ops --db PATH --confirm-single-writer [--key-hex HEX | --keychain PROFILE]",
        Some("vacuum") =>
            "usage: krnl-serve maintenance vacuum --db PATH [--key-hex HEX | --keychain PROFILE]",
        _ => bail!("maintenance takes confirm-single-writer, prune-ops or vacuum"),
    };
    let options = &args[3..];
    if options.iter().any(|arg| matches!(arg.as_str(), "--help" | "-h")) {
        println!("{usage}");
        return Ok(());
    }

    let mut db = None;
    let mut key = false;
    let mut confirmed = false;
    let mut options = options.iter();
    while let Some(option) = options.next() {
        let mut value = || {
            options
                .next()
                .filter(|v| !v.is_empty() && !v.starts_with('-'))
                .with_context(|| format!("{option} requires a value\n{usage}"))
        };
        match option.as_str() {
            "--db" if db.is_none() => db = Some(PathBuf::from(value()?)),
            "--key-hex" | "--keychain" if !key => {
                value()?;
                key = true;
            }
            "--confirm-single-writer" if prune && !confirmed => confirmed = true,
            _ => bail!("unexpected or duplicate maintenance argument\n{usage}"),
        }
    }
    let db = db.with_context(|| usage)?;
    ensure!(!prune || confirmed, "{usage}");
    let key = database_key(args, false)?;
    match action {
        Some("confirm-single-writer") => {
            krnl_api::hosted::confirm_workspace_single_writer(&db, &key)?;
            println!("{}", serde_json::json!({ "confirmedSingleWriter": true }));
        }
        Some("prune-ops") => {
            let deleted = krnl_api::hosted::prune_workspace_ops(&db, &key, confirmed)?;
            println!("{}", serde_json::json!({ "deletedOps": deleted }));
        }
        Some("vacuum") => {
            let (before, after) = krnl_api::hosted::vacuum_workspace(&db, &key)?;
            println!("{}", serde_json::json!({ "beforeBytes": before, "afterBytes": after }));
        }
        _ => unreachable!(),
    }
    Ok(())
}

fn auth_rebind(args: &[String]) -> Result<()> {
    let db = db_path(args)?;
    let key = database_key(args, false)?;
    let from = arg(args, "--from", None).unwrap_or_else(|| "auto".into());
    let to = arg(args, "--to", None).context("--to SIGN-IN is required (token|ID, workos|ID or local)")?;
    let rebind: Rebind = format!("{from}:{to}").parse()?;
    let store = Store::open(&db, &key)?;
    let done = krnl_api::snapshot::rebind_owner(&store, &rebind)?;
    println!("{}", serde_json::to_string(&done)?);
    Ok(())
}

fn auth_rebind_email(args: &[String]) -> Result<()> {
    let also = flag(args, "--also");
    if also {
        let mut seen = std::collections::HashSet::new();
        let mut options = args[3..].iter().map(String::as_str);
        while let Some(option) = options.next() {
            ensure!(seen.insert(option), "duplicate auth rebind argument {option}");
            match option {
                "--also" => {}
                "--db" | "--key-hex" | "--keychain" | "--email" | "--to" => {
                    ensure!(
                        options.next().is_some_and(|v| !v.is_empty() && !v.starts_with('-')),
                        "{option} requires a value"
                    );
                }
                _ => bail!("unexpected auth rebind argument"),
            }
        }
        ensure!(!(seen.contains("--key-hex") && seen.contains("--keychain")), "pass one database key source");
    }
    let db = db_path(args)?;
    let key = database_key(args, false)?;
    let email = arg(args, "--email", None).context("--email EMAIL is required")?;
    let to = arg(args, "--to", None).context("--to SIGN-IN is required (workos|ID, token|ID or local)")?;
    let done = if also {
        krnl_api::snapshot::add_workos_sign_in(&db, &key, &email, &to)?
    } else {
        let store = Store::open(&db, &key)?;
        krnl_api::snapshot::rebind_email(&store, &email, &to)?
    };
    println!("{}", serde_json::to_string(&done)?);
    Ok(())
}

fn auth_sign_ins(args: &[String]) -> Result<()> {
    let db = db_path(args)?;
    let key = database_key(args, false)?;
    println!("{}", serde_json::to_string(&krnl_api::snapshot::sign_ins(&db, &key)?)?);
    Ok(())
}

/// Where to listen: `--listen HOST:PORT`, else 127.0.0.1 at `--port` (0, a free one, by default).
fn listen_addr(args: &[String]) -> Result<SocketAddr> {
    if let Some(listen) = arg(args, "--listen", Some("KRNL_LISTEN")) {
        return listen.parse().with_context(|| format!("--listen {listen:?} is not HOST:PORT"));
    }
    let port: u16 = arg(args, "--port", None).map(|p| p.parse()).transpose()?.unwrap_or(0);
    Ok(SocketAddr::from(([127, 0, 0, 1], port)))
}

/// A core for one person (`--auth-mode local`) answers this machine only: it signs every caller in as
/// its person, so it never listens where another machine could reach it.
fn check_listen(mode: AuthMode, listen: SocketAddr) -> Result<()> {
    ensure!(
        mode != AuthMode::Local || listen.ip().is_loopback(),
        "--auth-mode local serves this machine only: --listen {listen} is not a loopback address. Use --auth-mode token or workos (behind TLS) to serve other machines"
    );
    Ok(())
}

fn remote_auth(args: &[String], mode: AuthMode) -> Result<RemoteAuth> {
    let admin = std::env::var("KRNL_ADMIN_TOKEN").ok();
    match mode {
        AuthMode::Local => RemoteAuth::local(admin.as_deref()),
        AuthMode::Token => {
            let json = match arg(args, "--tokens-file", Some("KRNL_TOKENS_FILE")) {
                Some(file) => std::fs::read_to_string(&file).with_context(|| format!("reading {file}"))?,
                // With an admin token, a server may start with no static token: it invites devices instead.
                None => match std::env::var("KRNL_AUTH_TOKENS") {
                    Ok(json) => json,
                    Err(_) if admin.as_deref().is_some_and(|a| !a.trim().is_empty()) => "[]".to_owned(),
                    Err(_) => bail!(
                        "--auth-mode token needs KRNL_AUTH_TOKENS or --tokens-file, or KRNL_ADMIN_TOKEN to invite devices with"
                    ),
                },
            };
            RemoteAuth::tokens(&json, admin.as_deref())
        }
        AuthMode::Workos => {
            let client = arg(args, "--workos-client-id", Some("KRNL_WORKOS_CLIENT_ID")).map(|c| c.trim().to_owned());
            let jwks = arg(args, "--jwks-url", Some("KRNL_WORKOS_JWKS_URL"))
                .or_else(|| client.as_deref().map(AuthKitConfig::default_jwks_url))
                .context("--auth-mode workos needs --jwks-url (or --workos-client-id)")?;
            let issuer = arg(args, "--issuer", Some("KRNL_WORKOS_ISSUER"))
                .or_else(|| client.as_deref().map(AuthKitConfig::default_issuer))
                .context("--auth-mode workos needs KRNL_WORKOS_ISSUER (or --workos-client-id)")?;
            let mut config = WorkosConfig::new(url::Url::parse(&jwks).context("--jwks-url is not a URL")?, issuer);
            if let Some(client_id) = client {
                let api_key = std::env::var("KRNL_WORKOS_API_KEY")
                    .ok()
                    .map(|k| k.trim().to_owned())
                    .filter(|k| !k.is_empty())
                    .context("--workos-client-id needs KRNL_WORKOS_API_KEY")?;
                config.authkit = Some(AuthKitConfig { client_id, api_key });
            }
            config.audience = arg(args, "--audience", Some("KRNL_WORKOS_AUDIENCE"));
            config.admin_roles = args_all(args, "--admin-role", "KRNL_WORKOS_ADMIN_ROLES");
            config.org_id = arg(args, "--workos-org-id", Some("KRNL_WORKOS_ORG_ID"));
            config.subject = arg(args, "--workos-subject", Some("KRNL_WORKOS_SUBJECT"));
            RemoteAuth::workos(config, admin.as_deref())
        }
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(term) => term,
            Err(e) => {
                tracing::warn!("cannot listen for SIGTERM: {e}");
                tokio::signal::ctrl_c().await.ok();
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await.ok();
}

/// The backup job's settings, and the grace the offloader keeps unreferenced objects for. A grace
/// shorter than the backups kept reach back is refused: an old backup could name objects already gone.
fn backups_and_grace(args: &[String], blobs: bool) -> Result<(Option<BackupConfig>, Duration)> {
    let interval = number(args, "--backup-interval-secs", "KRNL_BACKUP_INTERVAL_SECS")?;
    let retain = number(args, "--backup-retain", "KRNL_BACKUP_RETAIN")?.unwrap_or(24);
    let grace = number(args, "--blob-delete-grace-secs", "KRNL_BLOB_DELETE_GRACE_SECS")?
        .map_or(krnl_api::storage::DEFAULT_DELETE_GRACE, Duration::from_secs);
    let Some(interval) = interval.filter(|n| *n > 0) else { return Ok((None, grace)) };
    ensure!(blobs, "--backup-interval-secs needs the object store (KRNL_BLOB_BACKEND=s3 and KRNL_S3_*)");
    let mut config = BackupConfig::new(Duration::from_secs(interval), usize::try_from(retain)?)?;
    let changes = number(args, "--changes-interval-secs", "KRNL_CHANGES_INTERVAL_SECS")?.unwrap_or(30);
    ensure!(changes == 0 || changes >= 5, "--changes-interval-secs must be at least 5, or 0 to send no changes");
    config.changes = (changes > 0).then(|| Duration::from_secs(changes));
    ensure!(
        grace >= config.window(),
        "--blob-delete-grace-secs ({}s) must be at least --backup-interval-secs × (--backup-retain + 1) ({}s), so every backup kept can be restored whole",
        grace.as_secs(),
        config.window().as_secs()
    );
    Ok((Some(config), grace))
}

fn open_workspace(
    args: &[String],
    db: &Path,
    hosted: bool,
    blobs: Option<&S3Config>,
    cloud_id: Option<&str>,
) -> Result<(Store, [u8; 32], Option<uuid::Uuid>)> {
    let cloud_id = cloud_id.map(provisioning::parse_workspace_id).transpose()?;
    ensure!(hosted || cloud_id.is_none(), "{} needs hosted authentication", provisioning::WORKSPACE_ID_ENV);
    // Do not set KRNL_RESTORE for a bring-in. An older image must refuse
    // the empty volume instead of restoring without the write fence.
    let bring_in = std::env::var_os(provisioning::SEED_ENV).is_some();
    ensure!(
        !bring_in || (cloud_id.is_some() && std::env::var("KRNL_BACKUP_KEY").is_ok_and(|s| !s.is_empty())),
        "a Cloud import needs a workspace and a named restore object"
    );
    let (init, restore) = (init(args), bring_in || flag(args, "--restore") || env_on("KRNL_RESTORE"));
    ensure!(!(init && restore), "--init makes a new workspace and --restore brings one back: pass one of them");
    let (db, lock) = krnl_api::snapshot::lock_destination(db)?;
    // A workspace moved here while the core ran waits beside the database: it goes in place first.
    let lock = if krnl_api::moves::pending(&db) {
        let key = database_key(args, false)?;
        let (lock, done) = krnl_api::moves::install_pending(lock, &key, hosted);
        match done {
            Ok(true) => tracing::info!(
                "put the moved workspace in place in {}; it is read-only until the move ends",
                db.display()
            ),
            Ok(false) => {}
            Err(e) => tracing::error!(
                "the moved workspace was not put in place, so {} is served as it was: {e:#}",
                db.display()
            ),
        }
        lock
    } else {
        lock
    };
    let new = krnl_api::hosted::check_new_workspace(&db, hosted, init || restore)?;
    if restore {
        let config = blobs.context("--restore needs KRNL_BLOB_BACKEND=s3 and KRNL_S3_*")?;
        let options = krnl_api::backup::RestoreOptions {
            backup: chosen_backup(args),
            changes: with_changes(args),
            max_bytes: number(args, "--max-import-bytes", "KRNL_MAX_IMPORT_BYTES")?
                .unwrap_or(krnl_api::snapshot::DEFAULT_MAX_IMPORT_BYTES),
            force: false,
        };
        if new {
            let key = database_key(args, true)?;
            let client = S3Client::new(config.clone());
            let (info, store) = krnl_api::backup::restore_locked(&client, lock, &db, &key, &options, hosted, cloud_id)?;
            tracing::info!(backup_format = info.format, backup_bytes = info.bytes, database_bytes = ?info.database_bytes,
                "restored {} onto {} before starting", info.object, db.display());
            if let Some(on_top) = info.changes {
                let until = krnl_api::functions::js::to_iso_string(on_top.until_ms as f64).unwrap_or_default();
                tracing::info!(changes = on_top.count, "with what changed after it, up to {until}");
            }
            return Ok((store, key, cloud_id));
        }
        tracing::info!("--restore: {} has data already, so nothing was restored", db.display());
    }
    let key = database_key(args, new)?;
    let store = Store::open_for_serving(lock, &db, &key, hosted)?;
    if hosted {
        provisioning::bind_workspace(&store, cloud_id, init)?;
    }
    Ok((store, key, cloud_id))
}

/// What stays the same when the core starts again to put a moved workspace in place: its address and
/// its launch token, so the window and the mover reach it as before.
struct Kept {
    listen: SocketAddr,
    token: Option<String>,
    /// The first start printed its line: a start again prints none, as whoever read it may be gone.
    announced: bool,
}

async fn serve(args: &[String]) -> Result<()> {
    let mut kept = Kept { listen: listen_addr(args)?, token: arg(args, "--token", None), announced: false };
    while serve_once(args, &mut kept).await? {
        tracing::info!("starting again to put the moved workspace in place");
    }
    Ok(())
}

/// Serve until stopped (false) or until a move asks for a reload (true, moves.rs).
async fn serve_once(args: &[String], kept: &mut Kept) -> Result<bool> {
    let db = db_path(args)?;
    let listen = kept.listen;
    let mode: AuthMode = arg(args, "--auth-mode", Some("KRNL_AUTH_MODE")).as_deref().unwrap_or("local").parse()?;
    check_listen(mode, listen)?;
    let auth = remote_auth(args, mode)?;
    let cors = Cors::new(args_all(args, "--cors-origin", "KRNL_CORS_ORIGINS"))?;
    let blobs = S3Config::from_env(|name| std::env::var(name).ok())?;
    let public_origin = arg(args, "--public-origin", Some("KRNL_PUBLIC_ORIGIN"))
        .map(|o| krnl_api::storage::parse_public_origin(&o))
        .transpose()?;
    ensure!(
        !auth.has_authkit() || public_origin.is_some(),
        "--workos-client-id needs --public-origin (KRNL_PUBLIC_ORIGIN): WorkOS sends browsers back to its /auth/callback"
    );
    let (backups, grace) = backups_and_grace(args, blobs.is_some())?;
    let trust = trust_proxy(args)?;
    let cloud_id = std::env::var_os(provisioning::WORKSPACE_ID_ENV)
        .map(|value| {
            value.into_string().map_err(|_| anyhow::anyhow!("{} must be valid UTF-8", provisioning::WORKSPACE_ID_ENV))
        })
        .transpose()?;
    // Listen before the workspace opens. Opening takes a moment, and a restore takes far longer. A caller
    // who comes meanwhile waits in the queue and is answered once the core serves. Refused, it would make
    // Fly's proxy keep every caller out for about ten seconds more.
    let listener = krnl_api::bind_addr(listen).await.with_context(|| format!("cannot listen on {listen}"))?;
    let bound = listener.local_addr()?;
    kept.listen = bound;
    let (store, key, workspace_id) =
        open_workspace(args, &db, mode != AuthMode::Local, blobs.as_ref(), cloud_id.as_deref())?;
    if let Some(seed) = std::env::var_os(provisioning::SEED_ENV) {
        provisioning::fence_import(&store, provisioning::parse_workspace_id(seed.to_str().context("invalid seed")?)?)?;
    }
    let identity = Identity {
        token_identifier: format!("local|{}", store.device()),
        name: arg(args, "--name", None).unwrap_or_default(),
        email: arg(args, "--email", None).unwrap_or_default(),
    };
    // A fence kept from before a restart is back in force here, before anything is served or runs.
    let mut app = App::new(store, identity, arg(args, "--ui", Some("KRNL_UI_DIR")).map(PathBuf::from));
    app.set_provisioned_workspace(workspace_id);
    match &kept.token {
        Some(t) => app.token = t.clone(),
        None => kept.token = Some(app.token.clone()),
    }
    if let Some(max) = number(args, "--max-import-bytes", "KRNL_MAX_IMPORT_BYTES")? {
        app.set_max_move_bytes(max);
    }
    app.install_remote_auth(auth);
    app.set_cors(cors);
    app.set_allowed_hosts(args_all(args, "--allowed-host", "KRNL_ALLOWED_HOSTS"));
    if let Some(trust) = trust {
        tracing::info!("trusting {:?} from {:?} for callers' addresses", trust.header, trust.peers);
        app.set_trust_proxy(trust);
    }
    if let Some(origin) = arg(args, "--workos-allowed-origin", Some("KRNL_WORKOS_ALLOWED_ORIGIN")) {
        ensure!(app.remote_auth.is_remote(), "--workos-allowed-origin needs --auth-mode token or workos");
        app.set_session_origin(krnl_api::remote_auth::parse_allowed_origin(&origin)?);
    }
    app.install_maintenance(key)?;
    if let Some(origin) = public_origin {
        app.set_public_origin(origin);
    }
    app.set_blob_delete_grace(grace);
    if let Some(blobs) = blobs {
        tracing::info!("stored files' bytes move to {blobs:?}");
        app.install_blob_store(blobs);
    }
    if let Some(backups) = backups {
        tracing::info!("encrypted backups every {}s, the newest {} kept", backups.interval.as_secs(), backups.retain);
        if let Some(changes) = backups.changes {
            tracing::info!("what changed since the newest is sent every {}s", changes.as_secs());
        }
        app.install_backups(backups)?;
    }
    #[cfg(feature = "github-stub")]
    if let Some(base) = arg(args, "--github-stub", None) {
        ensure!(mode == AuthMode::Local, "--github-stub is for a local core only");
        let client_id = arg(args, "--github-stub-client-id", None);
        app.install_github_stub(&base, client_id.as_deref())?;
        tracing::warn!("GitHub's requests go to the stand-in at {base}");
    }
    if app.read_only() {
        tracing::warn!(
            "serving read-only: this workspace is fenced (POST /api/admin/fence {{\"readOnly\": false}} lifts it)"
        );
    }
    let app = Arc::new(app);
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let (port, mut task) = krnl_api::serve_on_until(app.clone(), listener, async {
        stopped.await.ok();
    })?;
    app.start_legacy_history_backfill();
    app.start_moving_search();
    let url = match app.public_origin_text() {
        Some(origin) => origin,
        None => {
            let host = if bound.ip().is_unspecified() || bound.ip().is_loopback() {
                "127.0.0.1".to_owned()
            } else {
                bound.ip().to_string()
            };
            format!("http://{host}:{port}")
        }
    };
    let token = (!app.remote_auth.is_remote()).then(|| app.token.clone());
    if !kept.announced {
        kept.announced = true;
        println!(
            "{}",
            serde_json::json!({ "url": url, "token": token, "mode": app.mode(), "listen": bound.to_string(), "readOnly": app.read_only() })
        );
    } else {
        tracing::info!("serving again at {url}");
    }
    let grace = std::env::var("KRNL_SHUTDOWN_GRACE_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(10u64);
    let reload = tokio::select! {
        _ = &mut task => None,
        _ = shutdown_signal() => Some(false),
        () = app.reload_requested() => Some(true),
    };
    if let Some(reload) = reload {
        tracing::info!("stopping: answering the requests in flight and stopping the background work (up to {grace}s)");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(grace);
        app.begin_shutdown();
        stop.send(()).ok();
        if tokio::time::timeout_at(deadline, &mut task).await.is_err() {
            tracing::warn!("requests still open after {grace}s were cut off");
            task.abort();
        }
        let left = app.finish_shutdown(deadline).await;
        if !left.is_empty() {
            tracing::warn!("stopped with work unfinished at the deadline: {left:?}");
        }
        if reload {
            let worker = app.clone();
            let done = tokio::task::spawn_blocking(move || {
                worker.close_writes();
                worker.checkpoint()
            })
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r);
            final_checkpoint(&db, &done)?;
            // The database, its lock and the address go with the last hold on the core.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(grace.max(1));
            while Arc::strong_count(&app) > 1 {
                ensure!(
                    tokio::time::Instant::now() < deadline,
                    "the core did not let go of {} to put the moved workspace in place",
                    db.display()
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            drop(app);
            return Ok(true);
        }
    }
    // Every writer has stopped: no write on any path may start from here (one still running at the
    // deadline is waited for, then refused), and the WAL is folded into the database file.
    let worker = app.clone();
    let done = tokio::task::spawn_blocking(move || {
        worker.close_writes();
        worker.checkpoint()
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r);
    final_checkpoint(&db, &done)?;
    Ok(false)
}

/// The final checkpoint as the process's outcome: a blocked or partial one, or one that failed, makes
/// krnl-serve exit non-zero, so a supervisor never takes an unfolded WAL for a clean stop.
fn final_checkpoint(db: &std::path::Path, done: &Result<Option<krnl_api::hosted::Checkpoint>>) -> Result<()> {
    match checkpoint_report(db, done) {
        (true, line) => {
            tracing::info!("{line}");
            Ok(())
        }
        (false, line) => {
            tracing::error!("{line}");
            bail!("{line}")
        }
    }
}

/// What the final checkpoint did, and whether that is all right: a checkpoint SQLite says was blocked
/// (`busy`), or that left frames in the WAL, is not.
fn checkpoint_report(db: &std::path::Path, done: &Result<Option<krnl_api::hosted::Checkpoint>>) -> (bool, String) {
    match done {
        Ok(Some(c)) if c.busy => (
            false,
            format!(
                "the WAL of {} could not be folded in on the way out: the checkpoint was blocked (busy), {} of {} frames folded in; it stays in the WAL and is read on the next start",
                db.display(),
                c.checkpointed_frames,
                c.log_frames
            ),
        ),
        Ok(Some(c)) if c.checkpointed_frames < c.log_frames => (
            false,
            format!(
                "the WAL of {} was folded in only in part: {} of {} frames",
                db.display(),
                c.checkpointed_frames,
                c.log_frames
            ),
        ),
        Ok(Some(c)) => (true, format!("folded the WAL into {}: {c:?}", db.display())),
        Ok(None) => (true, format!("{} needed no checkpoint on the way out", db.display())),
        Err(e) => (false, format!("could not fold the WAL of {} in on the way out: {e:#}", db.display())),
    }
}

fn env_on(name: &str) -> bool {
    std::env::var(name).is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// `--init`, or KRNL_INIT=1: this hosted core may make a new, empty workspace.
fn init(args: &[String]) -> bool {
    flag(args, "--init") || env_on("KRNL_INIT")
}

/// `--trust-proxy` (KRNL_TRUST_PROXY=1), with the header to read (`--trust-proxy-header`,
/// KRNL_TRUST_PROXY_HEADER; X-Forwarded-For by default) and the peers that are the proxy
/// (`--trusted-proxy CIDR`..., KRNL_TRUSTED_PROXIES; loopback by default).
fn trust_proxy(args: &[String]) -> Result<Option<TrustProxy>> {
    let header = arg(args, "--trust-proxy-header", Some("KRNL_TRUST_PROXY_HEADER"));
    let peers = args_all(args, "--trusted-proxy", "KRNL_TRUSTED_PROXIES");
    if !(flag(args, "--trust-proxy") || env_on("KRNL_TRUST_PROXY")) {
        ensure!(
            header.is_none() && peers.is_empty(),
            "--trust-proxy-header and --trusted-proxy need --trust-proxy (KRNL_TRUST_PROXY=1)"
        );
        return Ok(None);
    }
    let mut trust = TrustProxy::loopback();
    if let Some(header) = header {
        trust.header = header.parse()?;
    }
    if !peers.is_empty() {
        trust.peers = peers.iter().map(|p| p.parse()).collect::<Result<_>>()?;
    }
    Ok(Some(trust))
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_api::hosted::ProxyHeader;
    use krnl_store::test_support::test_dir;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    // Remote MCP answers 503 "Configure ATLAS_PUBLIC_URL" without it, so a hosted core takes it from the
    // https:// origin browsers use; a value that is set is the operator's and is kept.
    #[test]
    fn a_hosted_core_takes_atlas_public_url_from_its_https_public_origin() {
        fn env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
            move |name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| v.to_string())
        }
        let none = args(&["krnl-serve"]);
        let hosted = [("KRNL_AUTH_MODE", "workos"), ("KRNL_PUBLIC_ORIGIN", "https://os.krnl.studio")];
        assert_eq!(derived_public_url(&none, env(&hosted)).as_deref(), Some("https://os.krnl.studio"));
        // From the flags as from the environment, with a port kept and the slash dropped.
        let flags = args(&["krnl-serve", "--auth-mode", "token", "--public-origin", "https://Krnl.Example:8443/"]);
        assert_eq!(derived_public_url(&flags, env(&[])).as_deref(), Some("https://krnl.example:8443"));
        let set = [
            ("KRNL_AUTH_MODE", "token"),
            ("KRNL_PUBLIC_ORIGIN", "https://a.example"),
            ("ATLAS_PUBLIC_URL", "https://b.example"),
        ];
        assert_eq!(derived_public_url(&none, env(&set)), None, "a value that is set is kept");
        let blank =
            [("KRNL_AUTH_MODE", "token"), ("KRNL_PUBLIC_ORIGIN", "https://a.example"), ("ATLAS_PUBLIC_URL", " ")];
        assert_eq!(derived_public_url(&none, env(&blank)).as_deref(), Some("https://a.example"));
        for vars in [
            &[("KRNL_PUBLIC_ORIGIN", "https://a.example")][..],
            &[("KRNL_AUTH_MODE", "local"), ("KRNL_PUBLIC_ORIGIN", "https://a.example")],
            &[("KRNL_AUTH_MODE", "token"), ("KRNL_PUBLIC_ORIGIN", "http://a.example")],
            &[("KRNL_AUTH_MODE", "token"), ("KRNL_PUBLIC_ORIGIN", "https://a.example/path")],
            &[("KRNL_AUTH_MODE", "token")],
        ] {
            assert_eq!(derived_public_url(&none, env(vars)), None, "{vars:?}");
        }
    }

    #[test]
    fn invite_and_devices_commands_ask_the_running_server_what_they_name() {
        let made = admin_request(&args(&[
            "krnl-serve",
            "invite",
            "create",
            "--email",
            "ana@example.com",
            "--name",
            "Ana",
            "--admin",
            "--expires-in-secs",
            "3600",
        ]))
        .unwrap();
        assert_eq!((made.0, made.1.as_str()), ("POST", "/api/admin/invites"));
        assert_eq!(
            made.2.unwrap(),
            serde_json::json!({ "email": "ana@example.com", "name": "Ana", "admin": true, "expiresInSecs": 3600 })
        );
        let revoke = admin_request(&args(&["krnl-serve", "devices", "revoke", "dev_0123456789abcdef"])).unwrap();
        assert_eq!((revoke.0, revoke.1.as_str()), ("DELETE", "/api/admin/devices/dev_0123456789abcdef"));
        assert_eq!(admin_request(&args(&["krnl-serve", "invite", "list"])).unwrap().0, "GET");
        for bad in [
            &["krnl-serve", "invite", "create", "--name", "No one"][..],
            &["krnl-serve", "devices", "revoke"],
            &["krnl-serve", "devices", "revoke", "../fence"],
            &["krnl-serve", "invite", "make"],
        ] {
            assert!(admin_request(&args(bad)).is_err(), "{bad:?}");
        }
        let (server, host) = admin_target(&args(&[
            "krnl-serve",
            "invite",
            "list",
            "--server",
            "http://127.0.0.1:8080",
            "--host",
            "krnl.example.com",
        ]))
        .unwrap();
        assert_eq!((server.as_str(), host.as_deref()), ("http://127.0.0.1:8080/", Some("krnl.example.com")));
        // The admin token is sent in the clear only to this machine.
        for (server, ok) in [
            ("http://localhost:8080", true),
            ("http://[::1]:8080", true),
            ("https://krnl.example.com", true),
            ("http://krnl.example.com", false),
            ("http://10.0.0.5:8080", false),
        ] {
            let target = admin_target(&args(&["krnl-serve", "invite", "list", "--server", server]));
            assert_eq!(target.is_ok(), ok, "{server}");
        }
        let (server, _) =
            admin_target(&args(&["krnl-serve", "invite", "list", "--listen", "0.0.0.0:8080", "--host", "h"])).unwrap();
        // A server listening on every address is reached on this machine. Unless KRNL_SERVER_URL names another.
        if std::env::var("KRNL_SERVER_URL").is_err() {
            assert_eq!(server.as_str(), "http://127.0.0.1:8080/");
        }
    }

    #[test]
    fn auth_rebind_also_adds_only_an_unused_workos_sign_in_to_an_active_member() {
        use krnl_api::functions::fields;
        use krnl_core::Table;
        use krnl_store::{sign_in, DbLock, ALREADY_OPEN};
        use serde_json::json;

        let dir = test_dir("krnl-rebind-also");
        let db = dir.path().join("krnl.db");
        let key = [4; 32];
        let store = Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &key, true).unwrap();
        let user = store
            .write(|w| {
                let workspace = w.insert(Table::Workspaces, fields(json!({ "name": "KRNL" })))?;
                let person = |email, token, removed| {
                    let user = w.insert(Table::Users, fields(json!({ "email": email, "tokenIdentifier": token })))?;
                    w.insert(
                        Table::Members,
                        fields(json!({ "workspaceId": workspace, "userId": user, "removed": removed })),
                    )?;
                    sign_in::bind(w, token, &user, sign_in::Via::Ensure)?;
                    Ok::<_, anyhow::Error>(user)
                };
                let user = person("one@example.com", "workos|user_one", false)?;
                person("two@example.com", "workos|user_two", false)?;
                person("two@example.com", "workos|user_other", false)?;
                person("gone@example.com", "workos|user_gone", true)?;
                Ok(user)
            })
            .unwrap();
        let rebind = |email, to| {
            args(&[
                "krnl-serve",
                "auth",
                "rebind",
                "--db",
                db.to_str().unwrap(),
                "--key-hex",
                &hex::encode(key),
                "--email",
                email,
                "--to",
                to,
                "--also",
            ])
        };
        let add = rebind("one@example.com", "workos|user_personal");
        assert!(auth_rebind_email(&add).unwrap_err().to_string().contains(ALREADY_OPEN));
        drop(store);
        let before = krnl_api::snapshot::sign_ins(&db, &key).unwrap();
        for (email, to, why) in [
            ("one@example.com", "workos|user_two", "already signs in another person"),
            ("one@example.com", "workos|user_one", "already signs in with"),
            ("none@example.com", "workos|user_personal", "nobody here has"),
            ("two@example.com", "workos|user_personal", "more than one person"),
            ("gone@example.com", "workos|user_personal", "is not an active member"),
            ("one@example.com", "token|personal", "--also requires --to workos|ID"),
        ] {
            let err = auth_rebind_email(&rebind(email, to)).unwrap_err().to_string();
            assert!(err.contains(why), "{email} {to}: {err}");
        }
        let mut invalid = add.clone();
        invalid.insert(invalid.len() - 1, "--email".into());
        assert!(auth_rebind_email(&invalid).is_err());
        assert_eq!(krnl_api::snapshot::sign_ins(&db, &key).unwrap(), before);

        auth_rebind_email(&add).unwrap();
        assert!(auth_rebind_email(&add).unwrap_err().to_string().contains("already signs in with"));
        let mut expected = before.as_array().unwrap().clone();
        expected.push(json!({ "tokenIdentifier": "workos|user_personal", "userId": user, "via": "import" }));
        assert_eq!(krnl_api::snapshot::sign_ins(&db, &key).unwrap(), json!(expected));
        let store = Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &key, true).unwrap();
        store
            .read(|r| {
                let person = r.get(Table::Users, &user)?.unwrap();
                assert_eq!(person["tokenIdentifier"], "workos|user_one");
                assert_eq!(
                    r.conn().query_row(
                        "select count(*) from meta where key = 'hosted_journal_opened_locally'",
                        [],
                        |row| row.get::<_, u32>(0)
                    )?,
                    0
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn the_server_runtime_bounds_threads_and_accepts_overrides() {
        assert_eq!(serve_runtime(|_| None).unwrap().metrics().num_workers(), 2);
        let runtime = serve_runtime(|name| match name {
            "KRNL_WORKER_THREADS" => Some("3".into()),
            "TOKIO_WORKER_THREADS" => Some("4".into()),
            "KRNL_MAX_BLOCKING_THREADS" => Some("8".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(runtime.metrics().num_workers(), 3);
        let runtime = serve_runtime(|name| (name == "TOKIO_WORKER_THREADS").then(|| "4".into())).unwrap();
        assert_eq!(runtime.metrics().num_workers(), 4);
        for blank in ["", " \t"] {
            let runtime = serve_runtime(|_| Some(blank.into())).unwrap();
            assert_eq!(runtime.metrics().num_workers(), 2);
            let runtime =
                serve_runtime(|name| Some(if name == "TOKIO_WORKER_THREADS" { "4" } else { blank }.into())).unwrap();
            assert_eq!(runtime.metrics().num_workers(), 4);
        }
        for key in ["KRNL_WORKER_THREADS", "TOKIO_WORKER_THREADS", "KRNL_MAX_BLOCKING_THREADS"] {
            let err = serve_runtime(|name| (key == name).then(|| "0".into())).unwrap_err();
            assert!(err.to_string().contains(key), "{err:#}");
        }
    }

    fn restore_config() -> S3Config {
        S3Config::from_env(|name| {
            Some(
                match name {
                    "KRNL_BLOB_BACKEND" => "s3",
                    "KRNL_S3_ENDPOINT" => "http://127.0.0.1:1",
                    "KRNL_S3_BUCKET" => "backup-test",
                    "KRNL_S3_ACCESS_KEY_ID" | "KRNL_S3_SECRET_ACCESS_KEY" => "test",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap()
        .unwrap()
    }

    #[test]
    fn init_and_restore_keep_logs_beside_an_empty_database() {
        let dir = std::env::temp_dir().join(format!("krnl-serve-logs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("krnl.db");
        std::fs::write(&db, []).unwrap();
        for (name, kind) in [("krnl.db-wal", "write-ahead log"), ("krnl.db-journal", "rollback journal")] {
            let log = dir.join(name);
            std::fs::write(&log, b"pages").unwrap();
            for flag in ["--init", "--restore"] {
                let err = open_workspace(&args(&[flag]), &db, true, Some(&restore_config()), None).err().unwrap();
                assert!(err.to_string().contains(kind), "{flag}: {err:#}");
                assert_eq!(std::fs::metadata(&db).unwrap().len(), 0);
                assert_eq!(std::fs::read(&log).unwrap(), b"pages");
            }
            std::fs::remove_file(log).unwrap();
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn init_opens_missing_and_empty_databases_and_restore_keeps_them_on_restart() {
        let dir = std::env::temp_dir().join(format!("krnl-serve-init-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = hex::encode([4; 32]);
        for name in ["missing.db", "empty.db"] {
            let db = dir.join(name);
            if name == "empty.db" {
                std::fs::write(&db, []).unwrap();
            }
            let (store, _, _) = open_workspace(&args(&["--init", "--key-hex", &key]), &db, true, None, None).unwrap();
            assert!(std::fs::metadata(&db).unwrap().len() > 0);
            let device = store.device().to_owned();
            drop(store);
            let (store, _, _) =
                open_workspace(&args(&["--restore", "--key-hex", &key]), &db, true, Some(&restore_config()), None)
                    .unwrap();
            assert_eq!(store.device(), device);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_cloud_workspace_persists_its_identity_on_init_and_checks_it_on_restart() {
        let dir = krnl_store::test_support::test_dir("krnl-serve-cloud-id-");
        let db = dir.path().join("krnl.db");
        let key = hex::encode([4; 32]);
        let id = uuid::Uuid::from_u128(1);
        let setting = id.to_string();
        let mut config = restore_config();
        config.prefix = format!("workspaces/{id}");
        let initial = args(&["--init", "--key-hex", &key]);
        let regular = args(&["--key-hex", &key]);
        let restore = args(&["--restore", "--key-hex", &key]);
        let (store, _, persisted) = open_workspace(&initial, &db, true, Some(&config), Some(&setting)).unwrap();
        assert_eq!(persisted, Some(id));
        drop(store);

        let other = uuid::Uuid::from_u128(2).to_string();
        for args in [&regular, &initial, &restore] {
            for (setting, message) in
                [(None, "KRNL_CLOUD_WORKSPACE_ID is missing"), (Some(other.as_str()), "workspace ID differs")]
            {
                let err = open_workspace(args, &db, true, Some(&config), setting).err().unwrap();
                assert!(err.to_string().contains(message), "{err:#}");
            }
        }
        config.prefix = "another-prefix".into();
        for args in [&regular, &initial] {
            let (_, _, persisted) = open_workspace(args, &db, true, Some(&config), Some(&setting)).unwrap();
            assert_eq!(persisted, Some(id));
        }
    }

    #[test]
    fn cloud_init_validates_the_setting_before_creation_and_can_retry_after_schema_creation() {
        let dir = krnl_store::test_support::test_dir("krnl-serve-cloud-init-");
        let db = dir.path().join("krnl.db");
        let key = [4; 32];
        let key_hex = hex::encode(key);
        let initial = args(&["--init", "--key-hex", &key_hex]);
        let regular = args(&["--key-hex", &key_hex]);
        let id = uuid::Uuid::parse_str("abcd1234-5678-4abc-8def-1234567890ab").unwrap();
        let setting = id.to_string();
        for invalid in [
            String::new(),
            "bad-uuid".into(),
            setting.to_uppercase(),
            id.simple().to_string(),
            format!(" {setting}"),
            format!("{{{setting}}}"),
            format!("urn:uuid:{setting}"),
        ] {
            let err = open_workspace(&initial, &db, true, None, Some(&invalid)).err().unwrap();
            assert!(err.to_string().contains("KRNL_CLOUD_WORKSPACE_ID must be a canonical lowercase hyphenated UUID"));
            assert!(!db.exists());
            assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none());
        }

        // Stop at the point where the schema is durable but its workspace ID has not been bound.
        let (db, lock) = krnl_api::snapshot::lock_destination(&db).unwrap();
        let store = Store::open_for_serving(lock, &db, &key, true).unwrap();
        let device = store.device().to_owned();
        drop(store);
        let err = open_workspace(&regular, &db, true, None, Some(&setting)).err().unwrap();
        assert!(err.to_string().contains("no persisted cloud workspace ID"));
        let (store, _, persisted) = open_workspace(&initial, &db, true, None, Some(&setting)).unwrap();
        assert_eq!(store.device(), device);
        assert_eq!(persisted, Some(id));
    }

    #[test]
    fn an_existing_hosted_database_stays_unbound_with_a_uuid_prefix_and_cannot_bind_over_data() {
        let dir = krnl_store::test_support::test_dir("krnl-serve-cloud-legacy-");
        let db = dir.path().join("krnl.db");
        let key = hex::encode([4; 32]);
        let id = uuid::Uuid::from_u128(1).to_string();
        let mut config = restore_config();
        config.prefix = format!("workspaces/{id}");
        let initial = args(&["--init", "--key-hex", &key]);
        let regular = args(&["--key-hex", &key]);
        let (store, _, persisted) = open_workspace(&initial, &db, true, Some(&config), None).unwrap();
        assert_eq!(persisted, None);
        store
            .write(|w| {
                w.conn().execute("INSERT INTO workspaces VALUES ('existing', 1, '{}')", [])?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let err = open_workspace(&initial, &db, true, Some(&config), Some(&id)).err().unwrap();
        assert!(err.to_string().contains("database with existing data"));
        let (_, _, persisted) = open_workspace(&regular, &db, true, Some(&config), None).unwrap();
        assert_eq!(persisted, None);
    }

    #[cfg(unix)]
    #[test]
    fn offline_restore_and_import_through_a_symlink_cannot_replace_an_open_database() {
        let dir = std::env::temp_dir().join(format!("krnl-serve-lock-alias-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("actual.db");
        let alias = dir.join("workspace.db");
        let key = hex::encode([4; 32]);
        let (store, key, _) = open_workspace(&args(&["--init", "--key-hex", &key]), &db, true, None, None).unwrap();
        std::os::unix::fs::symlink(&db, &alias).unwrap();
        let client = S3Client::new(restore_config());
        let options = krnl_api::backup::RestoreOptions { force: true, ..Default::default() };
        let err = krnl_api::backup::restore(&client, &alias, &key, &options).unwrap_err();
        assert!(err.to_string().contains(krnl_store::ALREADY_OPEN), "{err:#}");
        let snapshot = dir.join("snapshot.krnl");
        std::fs::write(&snapshot, []).unwrap();
        let options = ImportOptions { snapshot_key: None, force: true, max_bytes: 1, rebind: None };
        let err = krnl_api::snapshot::import(&snapshot, &alias, &key, options).unwrap_err();
        assert!(err.to_string().contains(krnl_store::ALREADY_OPEN), "{err:#}");
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_core_for_one_person_listens_on_this_machine_only() {
        for addr in ["0.0.0.0:3000", "192.168.1.4:3000", "[::]:3000"] {
            let err = check_listen(AuthMode::Local, addr.parse().unwrap()).unwrap_err();
            assert!(err.to_string().contains("not a loopback address"), "{addr}: {err}");
            check_listen(AuthMode::Token, addr.parse().unwrap()).unwrap();
            check_listen(AuthMode::Workos, addr.parse().unwrap()).unwrap();
        }
        for addr in ["127.0.0.1:3000", "[::1]:3000"] {
            check_listen(AuthMode::Local, addr.parse().unwrap()).unwrap();
        }
        assert_eq!(listen_addr(&args(&[])).unwrap(), "127.0.0.1:0".parse().unwrap());
    }

    #[test]
    fn backups_need_the_object_store_and_a_grace_that_covers_them() {
        let (none, grace) = backups_and_grace(&args(&[]), false).unwrap();
        assert!(none.is_none());
        assert_eq!(grace, krnl_api::storage::DEFAULT_DELETE_GRACE);
        let hourly = args(&["--backup-interval-secs", "3600", "--backup-retain", "24"]);
        let err = backups_and_grace(&hourly, false).unwrap_err();
        assert!(err.to_string().contains("object store"), "{err}");
        let (config, _) = backups_and_grace(&hourly, true).unwrap();
        assert_eq!(config.unwrap().retain, 24);
        // A grace shorter than the backups reach back is refused: an old backup could name deleted objects.
        let short =
            args(&["--backup-interval-secs", "3600", "--backup-retain", "24", "--blob-delete-grace-secs", "3600"]);
        let err = backups_and_grace(&short, true).unwrap_err();
        assert!(err.to_string().contains("--blob-delete-grace-secs"), "{err}");
        let enough =
            args(&["--backup-interval-secs", "3600", "--backup-retain", "24", "--blob-delete-grace-secs", "90000"]);
        assert_eq!(backups_and_grace(&enough, true).unwrap().1, Duration::from_secs(90_000));
        assert!(backups_and_grace(&args(&["--backup-interval-secs", "10"]), true).is_err());
    }

    #[test]
    fn a_blocked_or_partial_final_checkpoint_is_reported_as_a_failure() {
        use krnl_api::hosted::Checkpoint;
        let db = std::path::Path::new("/data/krnl.db");
        let ok = Checkpoint { busy: false, log_frames: 10, checkpointed_frames: 10 };
        assert!(checkpoint_report(db, &Ok(Some(ok))).0);
        assert!(checkpoint_report(db, &Ok(None)).0);
        let busy = Checkpoint { busy: true, log_frames: 10, checkpointed_frames: 4 };
        let (fine, line) = checkpoint_report(db, &Ok(Some(busy)));
        assert!(!fine && line.contains("busy") && line.contains("4 of 10"), "{line}");
        let partial = Checkpoint { busy: false, log_frames: 10, checkpointed_frames: 9 };
        assert!(!checkpoint_report(db, &Ok(Some(partial))).0);
        assert!(!checkpoint_report(db, &Err(anyhow::anyhow!("disk gone"))).0);
        // And the process says so by its exit code.
        assert!(final_checkpoint(db, &Ok(Some(ok))).is_ok());
        assert!(final_checkpoint(db, &Ok(None)).is_ok());
        let err = final_checkpoint(db, &Ok(Some(busy))).unwrap_err().to_string();
        assert!(err.contains("busy"), "{err}");
        assert!(final_checkpoint(db, &Ok(Some(partial))).is_err());
        assert!(final_checkpoint(db, &Err(anyhow::anyhow!("disk gone"))).is_err());
    }

    #[test]
    fn a_proxy_is_trusted_only_when_told_so() {
        if std::env::var_os("KRNL_TRUST_PROXY").is_none() {
            assert_eq!(trust_proxy(&args(&[])).unwrap(), None);
            let err = trust_proxy(&args(&["--trusted-proxy", "0.0.0.0/0"])).unwrap_err();
            assert!(err.to_string().contains("need --trust-proxy"), "{err}");
        }
        // Alone: loopback peers, X-Forwarded-For, as before.
        assert_eq!(trust_proxy(&args(&["--trust-proxy"])).unwrap(), Some(TrustProxy::loopback()));
        // On Fly.
        let fly = trust_proxy(&args(&[
            "--trust-proxy",
            "--trust-proxy-header",
            "fly-client-ip",
            "--trusted-proxy",
            "0.0.0.0/0",
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(fly.header, ProxyHeader::FlyClientIp);
        assert_eq!(fly.peers, vec!["0.0.0.0/0".parse().unwrap()]);
        assert!(trust_proxy(&args(&["--trust-proxy", "--trusted-proxy", "10.0.0.1/8"])).is_err());
        assert!(trust_proxy(&args(&["--trust-proxy", "--trust-proxy-header", "forwarded"])).is_err());
    }

    #[test]
    fn a_core_whose_import_was_cut_short_does_not_open_its_database() {
        let dir = test_dir("krnl-serve-interrupted-");
        let db = dir.path().join("krnl.db");
        krnl_api::snapshot::check_interrupted(&db).unwrap();
        std::fs::write(krnl_api::snapshot::import_sentinel(&db), br#"{"rollback":"/data/krnl.db.replaced-1-ab"}"#)
            .unwrap();
        let err = open_workspace(&args(&["--init"]), &db, true, None, None).err().unwrap().to_string();
        assert!(err.contains("interrupted") && err.contains("/data/krnl.db.replaced-1-ab"), "{err}");
        assert!(!db.exists(), "an empty database was made in its place");
    }

    #[test]
    fn offline_prune_refuses_to_open_a_fenced_database() {
        let dir = test_dir("krnl-prune-fenced-");
        let db = dir.path().join("workspace.db");
        let key = [3; 32];
        let store = Store::open_with_legacy_ops(&db, &key).unwrap();
        store.write(|w| w.insert(krnl_core::Table::Workspaces, Default::default())).unwrap();
        drop(store);
        let before = std::fs::read(&db).unwrap();
        let marker = krnl_api::hosted::fence_path(&db);
        std::fs::write(&marker, b"{}").unwrap();
        let db_arg = db.to_str().unwrap();
        let key_hex = hex::encode(key);
        let command = |name: &str| {
            args(&[
                "krnl-serve",
                "maintenance",
                "prune-ops",
                "--db",
                name,
                "--confirm-single-writer",
                "--key-hex",
                &key_hex,
            ])
        };
        let error = maintenance(&command(db_arg)).unwrap_err().to_string();
        assert!(error.contains("workspace is fenced"), "{error}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
        #[cfg(unix)]
        {
            let alias = dir.path().join("alias.db");
            std::os::unix::fs::symlink(&db, &alias).unwrap();
            let error = maintenance(&command(alias.to_str().unwrap())).unwrap_err().to_string();
            assert!(error.contains("workspace is fenced"), "{error}");
        }
        std::fs::remove_file(marker).unwrap();
        let error = maintenance(&command(db_arg)).unwrap_err();
        assert!(error.to_string().contains("confirmed hosted single-writer workspace"), "{error:#}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let (existing, _, _) = open_workspace(&args(&["--key-hex", &key_hex]), &db, true, None, None).unwrap();
        assert!(existing.records_legacy_ops());
        drop(existing);
        let confirm =
            args(&["krnl-serve", "maintenance", "confirm-single-writer", "--db", db_arg, "--key-hex", &key_hex]);
        maintenance(&confirm).unwrap();
        maintenance(&confirm).unwrap();
        let (hosted, _, _) = open_workspace(&args(&["--key-hex", &key_hex]), &db, true, None, None).unwrap();
        assert!(!hosted.records_legacy_ops());
        drop(hosted);
        maintenance(&command(db_arg)).unwrap();
        krnl_api::hosted::vacuum_workspace(&db, &key).unwrap();
        // Vacuum preserves hosted eligibility. Opening through local serving revokes it.
        maintenance(&command(db_arg)).unwrap();
        let (local, _, _) = open_workspace(&args(&["--key-hex", &key_hex]), &db, false, None, None).unwrap();
        assert!(local.records_legacy_ops());
        assert!(local.retained_ops_for_test(0, 10).unwrap().0.is_empty());
        local.write(|w| w.insert(krnl_core::Table::Issues, Default::default())).unwrap();
        assert_eq!(local.retained_ops_for_test(0, 10).unwrap().0.len(), 1);
        drop(local);
        let error = maintenance(&command(db_arg)).unwrap_err();
        assert!(error.to_string().contains("opened locally"), "{error:#}");
    }

    #[test]
    fn maintenance_help_and_invalid_arguments_leave_the_database_unopened() {
        let dir = test_dir("krnl-prune-args-");
        let db = dir.path().join("workspace.db");
        let key = [3; 32];
        let store = Store::open_with_legacy_ops(&db, &key).unwrap();
        store.write(|w| w.insert(krnl_core::Table::Workspaces, Default::default())).unwrap();
        drop(store);
        let before = std::fs::read(&db).unwrap();
        let key_hex = hex::encode(key);
        let name = db.to_str().unwrap();
        for (name_arg, prune) in [("prune-ops", true), ("confirm-single-writer", false), ("vacuum", false)] {
            let mut command = args(&["krnl-serve", "maintenance", name_arg, "--db", name, "--key-hex", &key_hex]);
            if prune {
                command.push("--confirm-single-writer".into());
            }
            let run = |tail: &[&str]| {
                let mut invocation = command.clone();
                invocation.extend(args(tail));
                maintenance(&invocation)
            };
            run(&["--help"]).unwrap();
            for tail in [&["--dry-run"][..], &["extra"], &["--keychain", "other"], &["--db"], &["--db", name]] {
                assert!(run(tail).is_err(), "{tail:?}");
            }
            assert!(maintenance(&args(&["krnl-serve", "maintenance", name_arg, "--db"])).is_err());
        }
        let unconfirmed = args(&["krnl-serve", "maintenance", "prune-ops", "--db", name, "--key-hex", &key_hex]);
        assert!(maintenance(&unconfirmed).is_err());
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert!(!db.with_file_name("workspace.db.krnl-copy-lock").exists());
    }

    #[cfg(unix)]
    #[test]
    fn startup_checks_for_an_interrupted_import_at_both_names_of_a_database() {
        let dir = std::env::temp_dir().join(format!("krnl-serve-interrupted-alias-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("actual.db");
        let alias = dir.join("workspace.db");
        std::fs::write(&db, []).unwrap();
        std::os::unix::fs::symlink(&db, &alias).unwrap();
        for path in [&db, &alias] {
            let sentinel = krnl_api::snapshot::import_sentinel(path);
            std::fs::write(&sentinel, br#"{"rollback":"kept.db"}"#).unwrap();
            let err = open_workspace(&args(&["--init"]), &alias, true, None, None).err().unwrap().to_string();
            assert!(err.contains("interrupted") && err.contains("kept.db"), "{err}");
            assert_eq!(std::fs::metadata(&db).unwrap().len(), 0);
            std::fs::remove_file(sentinel).unwrap();
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
