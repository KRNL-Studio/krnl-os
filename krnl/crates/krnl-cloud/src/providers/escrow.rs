//! Independent, create-once escrow for the provisioning worker.

mod record;
mod recovery;
mod s3;

#[cfg(test)]
mod tests;

use std::time::Duration;

use aes_gcm::{Aes256Gcm, KeyInit};
use async_trait::async_trait;
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::r2::{CredentialEscrow, Credentials};
use super::secrets::{KeyEscrow, WorkspaceSecrets};
use super::{http, Error, Result};
use record::{Kind, Payload, PublicKey, PAYLOAD_BYTES};
use s3::Bucket;

pub use recovery::run_escrow_command;

const KEY: &str = "KRNL_CLOUD_ESCROW_KEY";
const RECOVERY_KEY: &str = "KRNL_CLOUD_ESCROW_RECOVERY_PUBLIC_KEY";
const ENDPOINT: &str = "KRNL_CLOUD_ESCROW_S3_ENDPOINT";
const BUCKET: &str = "KRNL_CLOUD_ESCROW_S3_BUCKET";
const ACCESS_ID: &str = "KRNL_CLOUD_ESCROW_S3_ACCESS_KEY_ID";
const ACCESS_SECRET: &str = "KRNL_CLOUD_ESCROW_S3_SECRET_ACCESS_KEY";
const REGION: &str = "KRNL_CLOUD_ESCROW_S3_REGION";
const REQUIRED: [&str; 6] = [KEY, RECOVERY_KEY, ENDPOINT, BUCKET, ACCESS_ID, ACCESS_SECRET];
const FIRST_FIELD: usize = 32;

pub(crate) struct BucketEscrow {
    bucket: Bucket,
    cipher: Aes256Gcm,
    public: PublicKey,
}

impl BucketEscrow {
    pub(crate) fn read(get: impl Fn(&str) -> Option<String>) -> Result<Option<Self>> {
        let mut values = REQUIRED.map(|name| get(name).map(Zeroizing::new));
        let region = get(REGION);
        if values.iter().all(Option::is_none) && region.is_none() {
            return Ok(None);
        }
        let mut required = |index: usize| {
            values[index].take().filter(|value| !value.trim().is_empty()).ok_or(Error::Config(REQUIRED[index]))
        };
        let key = required(0)?;
        let public_key = required(1)?;
        let endpoint = required(2)?;
        let name = required(3)?;
        let access_key_id = required(4)?;
        let secret_access_key = required(5)?;

        let (cipher, public) = escrow_keys(&key, &public_key)?;

        let endpoint = Url::parse(&endpoint).map_err(|_| Error::Config(ENDPOINT))?;
        let loopback =
            cfg!(test) && endpoint.scheme() == "http" && matches!(endpoint.host_str(), Some("127.0.0.1" | "[::1]"));
        if (endpoint.scheme() != "https" && !loopback)
            || endpoint.host_str().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.path() != "/"
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(Error::Config(ENDPOINT));
        }
        let valid_bucket_char = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.');
        if !(3..=63).contains(&name.len())
            || !name.bytes().all(valid_bucket_char)
            || !name.as_bytes()[0].is_ascii_alphanumeric()
            || !name.as_bytes()[name.len() - 1].is_ascii_alphanumeric()
            || name.contains("..")
            || name.parse::<std::net::Ipv4Addr>().is_ok()
            || name.starts_with("krnl-ws-")
        {
            return Err(Error::Config(BUCKET));
        }
        let signing_name = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_');
        let region = region.unwrap_or_else(|| "auto".into());
        if region.is_empty() || !region.bytes().all(signing_name) {
            return Err(Error::Config(REGION));
        }
        if !access_key_id.bytes().all(signing_name) {
            return Err(Error::Config(ACCESS_ID));
        }
        if !secret_access_key.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(Error::Config(ACCESS_SECRET));
        }
        Ok(Some(Self {
            bucket: Bucket {
                client: http::client(!loopback)?,
                endpoint,
                name: name.to_string(),
                region,
                access_key_id,
                secret_access_key,
            },
            cipher,
            public,
        }))
    }

    async fn load(&self, workspace: Uuid, kind: Kind) -> Result<Option<Payload>> {
        self.bucket.get(&kind.object(workspace)).await?.map(|record| self.open(workspace, kind, &record)).transpose()
    }

    fn open(&self, workspace: Uuid, kind: Kind, bytes: &[u8]) -> Result<Payload> {
        record::open_worker(&self.cipher, &self.public, kind, workspace, bytes)
    }

    async fn load_or_create(&self, workspace: Uuid, kind: Kind, payload: &Payload) -> Result<Payload> {
        let object = kind.object(workspace);
        if let Some(bytes) = self.bucket.get(&object).await? {
            return self.open(workspace, kind, &bytes);
        }
        let bytes = record::seal(&self.cipher, &self.public, kind, workspace, payload)?;
        self.bucket.create(&object, bytes).await?;
        // Both the successful writer and the loser read the persisted winner.
        let stored = self.bucket.get(&object).await?.ok_or(Error::Uncertain)?;
        self.open(workspace, kind, &stored)
    }
}

fn escrow_keys(key: &str, public: &str) -> Result<(Aes256Gcm, PublicKey)> {
    let key = decode_key(key.as_bytes()).ok_or(Error::Config(KEY))?;
    let public = decode_key(public.as_bytes()).ok_or(Error::Config(RECOVERY_KEY))?;
    if bool::from(key.as_slice().ct_eq(public.as_slice())) {
        return Err(Error::Config(KEY));
    }
    let public = record::public_key(&public).map_err(|_| Error::Config(RECOVERY_KEY))?;
    Ok((Aes256Gcm::new((&*key).into()), public))
}

fn decode_key(text: &[u8]) -> Option<Zeroizing<[u8; 32]>> {
    let mut key = Zeroizing::new([0; 32]);
    hex::decode_to_slice(text, key.as_mut()).ok()?;
    (*key != [0; 32]).then_some(key)
}

fn decode_workspace(payload: &Payload) -> Result<WorkspaceSecrets> {
    let mut key = Zeroizing::new([0; FIRST_FIELD]);
    key.copy_from_slice(&payload[..FIRST_FIELD]);
    let token = hex_field(&payload[FIRST_FIELD..])?;
    let secrets = WorkspaceSecrets::from_escrow(key, Zeroizing::new(token.to_owned()));
    secrets.validate()?;
    Ok(secrets)
}

fn encode_workspace(secrets: &WorkspaceSecrets) -> Result<Payload> {
    secrets.validate()?;
    let mut payload = Zeroizing::new([0; PAYLOAD_BYTES]);
    payload[..FIRST_FIELD].copy_from_slice(secrets.db_key());
    payload[FIRST_FIELD..].copy_from_slice(secrets.admin_token().as_bytes());
    Ok(payload)
}

fn decode_credentials(payload: &Payload) -> Result<Credentials> {
    let id = hex_field(&payload[..FIRST_FIELD])?;
    let key = hex_field(&payload[FIRST_FIELD..])?;
    Ok(Credentials::from_escrow(id.to_owned(), Zeroizing::new(key.to_owned())))
}

fn hex_field(field: &[u8]) -> Result<&str> {
    if !field.iter().all(u8::is_ascii_hexdigit) {
        return Err(Error::Escrow);
    }
    std::str::from_utf8(field).map_err(|_| Error::Escrow)
}

#[async_trait]
impl KeyEscrow for BucketEscrow {
    async fn remove(&self, workspace: Uuid) -> Result<bool> {
        let keys_locked = self.bucket.remove(&Kind::Keys.object(workspace)).await?;
        let storage_locked = self.bucket.remove(&Kind::R2.object(workspace)).await?;
        Ok(keys_locked || storage_locked)
    }

    async fn load_or_store(&self, workspace: Uuid, proposed: WorkspaceSecrets) -> Result<WorkspaceSecrets> {
        let payload = encode_workspace(&proposed)?;
        let persisted = self.load_or_create(workspace, Kind::Keys, &payload).await?;
        decode_workspace(&persisted)
    }

    async fn load(&self, workspace: Uuid) -> Result<Option<WorkspaceSecrets>> {
        self.load(workspace, Kind::Keys).await?.as_ref().map(decode_workspace).transpose()
    }
}

#[async_trait]
impl CredentialEscrow for BucketEscrow {
    async fn store(&self, workspace: Uuid, credentials: &Credentials) -> Result<()> {
        let id = credentials.access_key_id().as_bytes();
        let key = credentials.secret_access_key().as_bytes();
        if id.len() != FIRST_FIELD || key.len() != PAYLOAD_BYTES - FIRST_FIELD {
            return Err(Error::Escrow);
        }
        hex_field(id)?;
        hex_field(key)?;
        let mut payload = Zeroizing::new([0; PAYLOAD_BYTES]);
        payload[..FIRST_FIELD].copy_from_slice(id);
        payload[FIRST_FIELD..].copy_from_slice(key);
        // Keep the one-time credential in memory across uncertain reads and writes.
        // Replaying the conditional create can only return the persisted winner.
        for delay_ms in [0, 250, 500, 1000, 2000] {
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            let attempt = self.load_or_create(workspace, Kind::R2, &payload);
            let persisted = match tokio::time::timeout(Duration::from_secs(5), attempt).await {
                Err(_) | Ok(Err(Error::Uncertain)) => continue,
                Ok(result) => result?,
            };
            if bool::from(payload.ct_eq(&*persisted)) {
                return Ok(());
            }
            return Err(Error::Escrow);
        }
        Err(Error::Uncertain)
    }

    async fn load(&self, workspace: Uuid) -> Result<Option<Credentials>> {
        self.load(workspace, Kind::R2).await?.as_ref().map(decode_credentials).transpose()
    }
}
