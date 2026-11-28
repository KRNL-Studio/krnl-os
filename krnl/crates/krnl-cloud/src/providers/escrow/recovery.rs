use std::fs::File;
use std::io::{Read, Write};

use anyhow::{bail, ensure, Context, Result};
use hpke::Serializable;
use zeroize::Zeroizing;

use super::decode_key;
use super::record::{self, PrivateKey};

const HELP: &str = "krnl-cloud escrow-public-key <private-key-file>\nkrnl-cloud escrow-recover <workspace-uuid> <keys|r2> <record-file> <private-key-file> <output-file>";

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
        ("escrow-recover", [workspace, kind, object, private, destination]) => {
            recover(workspace, kind, object, private, destination)
        }
        _ => bail!("{HELP}"),
    }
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

    use serde::Serialize;
    use uuid::Uuid;

    use super::record::{Kind, RECORD_BYTES};
    use super::{decode_credentials, decode_workspace};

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
