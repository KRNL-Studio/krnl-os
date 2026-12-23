use krnl_api::storage_s3::{amz_now, S3SigningKey, EMPTY_SHA256};
use reqwest::header::{HeaderValue, AUTHORIZATION, IF_NONE_MATCH};
use reqwest::{Method, Response, StatusCode};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use url::Url;
use zeroize::Zeroizing;

use super::super::{http, Error, Result};
use super::record::RECORD_BYTES;

pub(super) struct Bucket {
    pub(super) client: reqwest::Client,
    pub(super) endpoint: Url,
    pub(super) name: String,
    pub(super) region: String,
    pub(super) access_key_id: Zeroizing<String>,
    pub(super) secret_access_key: Zeroizing<String>,
}

impl Bucket {
    async fn request(&self, method: Method, key: &str, body: Option<Vec<u8>>) -> Result<Response> {
        let mut url = self.endpoint.clone();
        url.set_path(&format!("/{}/{key}", self.name));
        let put_headers = [(IF_NONE_MATCH.as_str(), "*".into())];
        let (hash, headers) = match &body {
            Some(bytes) => (hex::encode(Sha256::digest(bytes)), put_headers.as_slice()),
            None => (EMPTY_SHA256.to_owned(), [].as_slice()),
        };
        let headers = S3SigningKey {
            access_key_id: &self.access_key_id,
            secret_access_key: &self.secret_access_key,
            region: &self.region,
        }
        .signed_headers(method.as_str(), &url, headers, &hash, &amz_now());
        let mut request = self.client.request(method, url);
        for (name, value) in headers {
            let mut value = HeaderValue::try_from(value).map_err(|_| Error::Escrow)?;
            value.set_sensitive(name == AUTHORIZATION.as_str());
            request = request.header(name, value);
        }
        if let Some(body) = body {
            request = request.body(body);
        }
        request.send().await.map_err(|_| Error::Uncertain)
    }

    pub(super) async fn get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        let response = self.request(Method::GET, key, None).await?;
        match response.status() {
            StatusCode::OK => read_body(response, RECORD_BYTES).await.map(Some),
            StatusCode::NOT_FOUND => {
                // A missing bucket or a generic proxy 404 does not prove absence.
                if has_error_code(response, "NoSuchKey").await? {
                    Ok(None)
                } else {
                    Err(Error::Http(404))
                }
            }
            status => Err(unexpected(status)),
        }
    }

    pub(super) async fn remove(&self, key: &str) -> Result<bool> {
        if self.get(key).await?.is_none() {
            return Ok(false);
        }
        let response = self.request(Method::DELETE, key, None).await?;
        let status = response.status();
        if status == StatusCode::CONFLICT && has_error_code(response, "ObjectLockedByBucketPolicy").await? {
            return Ok(true);
        }
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            return Err(unexpected(status));
        }
        if self.get(key).await?.is_some() {
            return Err(Error::Uncertain);
        }
        Ok(false)
    }

    pub(super) async fn create(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        let response = self.request(Method::PUT, key, Some(bytes)).await?;
        match response.status() {
            StatusCode::OK | StatusCode::PRECONDITION_FAILED => Ok(()),
            StatusCode::CONFLICT => {
                // R2 checks bucket locks before it evaluates If-None-Match.
                if has_error_code(response, "ObjectLockedByBucketPolicy").await? {
                    Ok(())
                } else {
                    Err(Error::Uncertain)
                }
            }
            status => Err(unexpected(status)),
        }
    }
}

async fn read_body(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Uncertain)? {
        if chunk.len() > limit - body.len() {
            return Err(Error::Escrow);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn unexpected(status: StatusCode) -> Error {
    http::check_status(status).err().unwrap_or(Error::Http(status.as_u16()))
}

async fn has_error_code(response: Response, expected: &str) -> Result<bool> {
    #[derive(Deserialize)]
    enum Document {
        Error {
            #[serde(rename = "Code")]
            code: String,
        },
    }

    let body = read_body(response, 8 * 1024).await?;
    let mut xml = quick_xml::de::Deserializer::from_reader(body.trim_ascii());
    Ok(matches!(Document::deserialize(&mut xml), Ok(Document::Error { code }) if code == expected) && xml.is_empty())
}
