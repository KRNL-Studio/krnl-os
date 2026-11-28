use std::fs::File;
use std::io::{Read, Write};

use anyhow::{bail, ensure, Context, Result};
use hpke::Serializable;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::record::{self, Kind, PrivateKey};
use super::{decode_key, encode_workspace, escrow_keys, WorkspaceSecrets, KEY, RECOVERY_KEY};

const HELP: &str = "krnl-cloud escrow-public-key <private-key-file>\nkrnl-cloud escrow-canary <workspace-uuid> <record-file>\nkrnl-cloud escrow-recover <workspace-uuid> <keys|r2> <record-file> <private-key-file> <output-file>";

pub fn run_escrow_command(command: &str, args: &[String], mut output: impl Write) -> Result<()> {
    if matches!(args, [help] if help == "--help" || help == "-h") {
        writeln!(output, "{HELP}")?;
        return Ok(());
    }
    match (command, args) {
        ("escrow-public-key", [private]) => {
            writeln!(output, "{}", hex::encode(record::derive_public_key(&read_private_key(private)?).to_bytes()))?;
            Ok(())
        }
        ("escrow-canary", [workspace, destination]) => {
            let get = |name: &str| std::env::var(name).ok();
            let key = Zeroizing::new(crate::required(get, KEY)?);
            let public = Zeroizing::new(crate::required(get, RECOVERY_KEY)?);
            seal_canary(workspace, destination, &key, &public)
        }
        ("escrow-recover", [workspace, kind, object, private, destination]) => {
            recover(workspace, kind, object, private, destination)
        }
        _ => bail!("{HELP}"),
    }
}

fn seal_canary(workspace: &str, destination: &str, key: &str, public: &str) -> Result<()> {
    let workspace = Uuid::parse_str(workspace).map_err(|_| anyhow::anyhow!("invalid workspace UUID"))?;
    let (cipher, public) = escrow_keys(key, public)?;
    let payload = encode_workspace(&WorkspaceSecrets::generate()?)?;
    let bytes = record::seal(&cipher, &public, Kind::Keys, workspace, &payload)?;
    let mut file = File::create_new(destination).context("creating the canary record")?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    Ok(())
}

fn read_private_key(path: &str) -> Result<PrivateKey> {
    let text = read_bounded(path, 66).context("reading the offline private key")?;
    let text = std::str::from_utf8(&text).ok().and_then(|text| decode_key(text.trim().as_bytes()));
    let key = text.context("the offline private key needs 32 random bytes in hex")?;
    Ok(record::private_key(&key)?)
}

fn read_bounded(path: &str, max: usize) -> Result<Zeroizing<Vec<u8>>> {
    let mut bytes = Zeroizing::new(Vec::with_capacity(max + 1));
    File::open(path)?.take((max + 1) as u64).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= max, "input exceeds the escrow format's size limit");
    Ok(bytes)
}

#[cfg(unix)]
fn recover(workspace: &str, kind: &str, object: &str, private: &str, destination: &str) -> Result<()> {
    use std::fs::OpenOptions;
    use std::os::unix::fs::OpenOptionsExt;

    use super::record::RECORD_BYTES;
    use super::{decode_credentials, decode_workspace};
    use serde::Serialize;

    let workspace = Uuid::parse_str(workspace).map_err(|_| anyhow::anyhow!("invalid workspace UUID"))?;
    let kind = match kind {
        "keys" => Kind::Keys,
        "r2" => Kind::R2,
        _ => bail!("choose keys or r2"),
    };
    let bytes = read_bounded(object, RECORD_BYTES).context("reading the escrow object")?;
    let payload = record::open_recovery(&read_private_key(private)?, kind, workspace, &bytes)?;

    fn write(destination: &str, value: impl Serialize) -> Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(destination)
            .context("creating the private recovery output")?;
        serde_json::to_writer(&mut file, &value)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    }

    match kind {
        Kind::Keys => {
            #[derive(Serialize)]
            struct Keys<'a> {
                db_key_hex: &'a str,
                admin_token: &'a str,
            }
            let keys = decode_workspace(&payload)?;
            let db_key_hex = Zeroizing::new(hex::encode(keys.db_key()));
            write(destination, Keys { db_key_hex: &db_key_hex, admin_token: keys.admin_token() })
        }
        Kind::R2 => {
            #[derive(Serialize)]
            struct R2<'a> {
                access_key_id: &'a str,
                secret_access_key: &'a str,
            }
            let keys = decode_credentials(&payload)?;
            write(destination, R2 { access_key_id: keys.access_key_id(), secret_access_key: keys.secret_access_key() })
        }
    }
}

#[cfg(not(unix))]
fn recover(_: &str, _: &str, _: &str, _: &str, _: &str) -> Result<()> {
    bail!("run offline escrow recovery on macOS or Linux")
}
