use std::env;
use std::io::Write;

use anyhow::{bail, ensure, Context, Result};
use krnl_api::remote_auth::browser::random_token;
use krnl_store::rusqlite::params;
use ring::digest::{digest as hash, SHA256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{now, parse_callback, read_init, required, DatabaseConfig};

const DEFAULT_EXPIRY_DAYS: u32 = 14;
const USAGE: &str = "Usage:\n  krnl-cloud invite create EMAIL [--expires-in-days DAYS]\n  krnl-cloud invite list\n  krnl-cloud invite revoke ID";

pub(crate) fn normalise_email(email: &str) -> Option<String> {
    let (local, domain) = email.split_once('@')?;
    if email.len() > 254
        || local.is_empty()
        || !local.is_ascii()
        || email.chars().any(|c| c.is_control() || c.is_whitespace())
        || !domain.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
    {
        return None;
    }
    Some(email.to_ascii_lowercase())
}

/// One spelling for one mailbox: no `+tag`, and for Gmail no dots and one domain.
pub(crate) fn mailbox(email: &str) -> Option<String> {
    let email = normalise_email(email)?;
    let (local, domain) = email.split_once('@')?;
    let name = local.split('+').next().filter(|name| !name.is_empty()).unwrap_or(local);
    Some(match domain {
        "gmail.com" | "googlemail.com" => format!("{}@gmail.com", name.replace('.', "")),
        _ => format!("{name}@{domain}"),
    })
}

pub(crate) fn digest(secret: &str) -> Option<[u8; 32]> {
    if secret.len() != 43 || !secret.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')) {
        return None;
    }
    Some(hash(&SHA256, secret.as_bytes()).as_ref().try_into().expect("a SHA-256 digest"))
}

enum Command {
    Create { email: String, days: u32 },
    List,
    Revoke(Uuid),
}

impl Command {
    fn parse(args: &[String]) -> Result<Self> {
        match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
            ["create", email] => Self::create(email, DEFAULT_EXPIRY_DAYS),
            ["create", email, "--expires-in-days", days] => {
                Self::create(email, days.parse().ok().context("Expiry must be a positive number of days")?)
            }
            ["list"] => Ok(Self::List),
            ["revoke", id] => Ok(Self::Revoke(Uuid::parse_str(id).map_err(|_| anyhow::anyhow!("Invalid invite ID"))?)),
            _ => bail!(USAGE),
        }
    }

    fn create(email: &str, days: u32) -> Result<Self> {
        let email = normalise_email(email).context("Enter one valid email address")?;
        ensure!(days > 0, "Expiry must be a positive number of days");
        Ok(Self::Create { email, days })
    }
}

pub async fn run_invite_command(args: &[String], mut output: impl Write) -> Result<()> {
    if matches!(args, [help] if help == "--help" || help == "-h") {
        writeln!(output, "{USAGE}")?;
        return Ok(());
    }
    let command = Command::parse(args)?;
    let get = |name: &str| env::var(name).ok();
    let database = DatabaseConfig::read(get)?;
    database.check_existing(read_init(get)?)?;
    let db = database.open()?;
    match command {
        Command::Create { email, days } => {
            let callback = parse_callback(&required(get, "KRNL_CLOUD_CALLBACK_URL")?)?;
            let created_at = now();
            let expiry = created_at + i64::from(days) * 86_400;
            jiff::Timestamp::from_second(expiry).context("Invite expiry is out of range")?;
            let secret = Zeroizing::new(random_token());
            let digest = digest(&secret).expect("a generated invite secret");
            db.run(move |conn| {
                conn.execute(
                    "INSERT INTO workspace_invites (id, digest, email, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![Uuid::new_v4().to_string(), digest, email, created_at, expiry],
                )?;
                Ok(())
            })
            .await?;
            writeln!(output, "{}/invite#{}", callback.origin().ascii_serialization(), &*secret)?;
        }
        Command::List => {
            let invites = db
                .run(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT id, email, expires_at,
                                CASE WHEN used_at IS NOT NULL THEN 'used'
                                     WHEN revoked_at IS NOT NULL THEN 'revoked'
                                     WHEN expires_at <= ?1 THEN 'expired' ELSE 'active' END
                           FROM workspace_invites ORDER BY expires_at DESC, id",
                    )?;
                    let rows = stmt.query_map([now()], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get(2)?, row.get::<_, String>(3)?))
                    })?;
                    Ok(rows.collect::<krnl_store::rusqlite::Result<Vec<_>>>()?)
                })
                .await?;
            writeln!(output, "ID\tEMAIL\tEXPIRES AT (UTC)\tSTATUS")?;
            for (id, email, expiry, status) in invites {
                writeln!(output, "{id}\t{email}\t{}\t{status}", jiff::Timestamp::from_second(expiry)?)?;
            }
        }
        Command::Revoke(id) => {
            let changed = db
                .run(move |conn| {
                    Ok(conn.execute(
                        "UPDATE workspace_invites SET revoked_at = ?1
                          WHERE id = ?2 AND revoked_at IS NULL AND used_at IS NULL",
                        params![now(), id.to_string()],
                    )?)
                })
                .await?;
            ensure!(changed == 1, "No unrevoked, unused invite with that ID");
            writeln!(output, "Revoked invite {id}")?;
        }
    }
    Ok(())
}

#[test]
fn a_mailbox_has_one_spelling() {
    for (email, expected) in [
        ("Sam@Example.test", Some("sam@example.test")),
        ("sam+news+more@example.test", Some("sam@example.test")),
        ("sam.smith@example.test", Some("sam.smith@example.test")),
        ("S.a.m.Smith+krnl@GoogleMail.com", Some("samsmith@gmail.com")),
        ("samsmith@gmail.com", Some("samsmith@gmail.com")),
        ("+tag@example.test", Some("+tag@example.test")),
        ("not an address", None),
    ] {
        assert_eq!(mailbox(email).as_deref(), expected, "{email}");
    }
}
