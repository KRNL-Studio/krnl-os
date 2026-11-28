use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, Url};
use serde::{de::DeserializeOwned, Serialize};
use zeroize::{Zeroize, Zeroizing};

use super::{Error, Result};

const MAX_BODY: usize = 8 * 1024 * 1024;

#[async_trait]
pub(super) trait Transport: Send + Sync {
    async fn send(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        idempotency_key: Option<&str>,
    ) -> Result<Zeroizing<Vec<u8>>>;
}

struct Https {
    client: reqwest::Client,
    bearer: HeaderValue,
}

#[async_trait]
impl Transport for Https {
    async fn send(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        idempotency_key: Option<&str>,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let mut request = self.client.request(method, url).header(AUTHORIZATION, self.bearer.clone());
        if let Some(key) = idempotency_key {
            request = request.header("Idempotency-Key", key);
        }
        if let Some(body) = body {
            request = request.header(CONTENT_TYPE, "application/json").body(body);
        }
        let mut response = request.send().await.map_err(|_| Error::Uncertain)?;
        check_status(response.status())?;
        let mut body = Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.map_err(|_| Error::Uncertain)? {
            if body.len() + chunk.len() > MAX_BODY {
                return Err(Error::Uncertain);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }
}

pub(super) fn check_status(status: reqwest::StatusCode) -> Result<()> {
    if status.is_success() {
        Ok(())
    } else if status.is_server_error() || matches!(status.as_u16(), 408 | 429) {
        Err(Error::Uncertain)
    } else {
        Err(Error::Http(status.as_u16()))
    }
}

#[derive(Clone)]
pub(super) struct Http {
    base: Url,
    transport: Arc<dyn Transport>,
}

impl Http {
    pub(super) fn new(base: &str, token: Zeroizing<String>, key: &'static str) -> Result<Self> {
        Self::with_client(base, token, key, client(true)?)
    }

    pub(super) fn with_client(
        base: &str,
        token: Zeroizing<String>,
        key: &'static str,
        client: reqwest::Client,
    ) -> Result<Self> {
        let mut value = Zeroizing::new(format!("Bearer {}", token.as_str()));
        let mut bearer = HeaderValue::from_str(&value).map_err(|_| Error::Config(key))?;
        value.zeroize();
        bearer.set_sensitive(true);
        Ok(Self::with_transport(base, Arc::new(Https { client, bearer })))
    }

    pub(super) fn with_transport(base: &str, transport: Arc<dyn Transport>) -> Self {
        Self { base: Url::parse(base).expect("fixed provider URL"), transport }
    }

    pub(super) fn url(&self, path: &[&str], query: &[(&str, &str)]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut().expect("provider has an HTTPS URL").extend(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        url
    }

    pub(super) async fn get<T: DeserializeOwned>(&self, path: &[&str], query: &[(&str, &str)]) -> Result<T> {
        let body = self.transport.send(Method::GET, self.url(path, query), None, None).await?;
        serde_json::from_slice(&body).map_err(|_| Error::Uncertain)
    }

    pub(super) async fn post<T: DeserializeOwned>(&self, path: &[&str], body: impl Serialize) -> Result<T> {
        self.post_json(path, body, None).await
    }

    pub(super) async fn post_json<T: DeserializeOwned>(
        &self,
        path: &[&str],
        body: impl Serialize,
        idempotency_key: Option<&str>,
    ) -> Result<T> {
        let bytes = serde_json::to_vec(&body).map_err(|_| Error::Uncertain)?;
        let body = self.transport.send(Method::POST, self.url(path, &[]), Some(bytes), idempotency_key).await?;
        serde_json::from_slice(&body).map_err(|_| Error::Uncertain)
    }

    pub(super) async fn delete_json<T: DeserializeOwned>(&self, path: &[&str]) -> Result<Option<T>> {
        match self.transport.send(Method::DELETE, self.url(path, &[]), None, None).await {
            Ok(body) => serde_json::from_slice(&body).map(Some).map_err(|_| Error::Uncertain),
            Err(Error::Http(404)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub(super) async fn command(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        body: Option<Vec<u8>>,
    ) -> Result<()> {
        match self.transport.send(method.clone(), self.url(path, query), body, None).await {
            Ok(_) => Ok(()),
            Err(Error::Http(404)) if method == Method::DELETE => Ok(()),
            Err(error) => Err(error),
        }
    }
}

pub(super) fn client(https_only: bool) -> Result<reqwest::Client> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .https_only(https_only)
        .connection_verbose(false)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|_| Error::Config("provider HTTPS client"))
}
