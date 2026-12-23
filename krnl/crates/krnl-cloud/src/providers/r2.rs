use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use krnl_api::storage_s3::{S3Client, S3Config, MULTIPART_THRESHOLD, PART_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::http::Http;
use super::{
    ensure, escrow_failure, one, recorded_id, required, resource_name, Creation, CreationJournal, Error, Resource,
    Result,
};

const BASE: &str = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ENV: &str = "KRNL_CLOUD_CLOUDFLARE_ACCOUNT_ID";
const TOKEN_ENV: &str = "KRNL_CLOUD_CLOUDFLARE_TOKEN";
const BUCKET_SCOPE: &str = "com.cloudflare.edge.r2.bucket";
const ITEM_WRITE: &str = "Workers R2 Storage Bucket Item Write";
const TOKEN_PAGE_SIZE: usize = 50;

pub struct Credentials {
    access_key_id: String,
    secret_access_key: Zeroizing<String>,
}

impl Credentials {
    pub fn from_escrow(access_key_id: String, secret_access_key: Zeroizing<String>) -> Self {
        Self { access_key_id, secret_access_key }
    }

    pub fn access_key_id(&self) -> &str {
        &self.access_key_id
    }

    pub fn secret_access_key(&self) -> &str {
        &self.secret_access_key
    }
}

pub struct Allocation {
    workspace: Uuid,
    bucket: String,
    endpoint: String,
    credentials: Credentials,
}

impl Allocation {
    pub fn workspace(&self) -> Uuid {
        self.workspace
    }

    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn credentials(&self) -> &Credentials {
        &self.credentials
    }
}

#[async_trait]
pub trait CredentialEscrow: Send + Sync {
    /// Save before returning a new allocation. A replay may only keep the same credentials.
    async fn store(&self, workspace: Uuid, credentials: &Credentials) -> Result<()>;
    async fn load(&self, workspace: Uuid) -> Result<Option<Credentials>>;
}

pub struct Bucket {
    pub id: String,
    pub name: String,
}

#[derive(Deserialize)]
pub struct BucketListing {
    pub name: String,
    jurisdiction: Option<String>,
    creation_date: Option<String>,
}

#[derive(Deserialize)]
pub struct Token {
    pub id: String,
    pub name: String,
    status: Option<String>,
    policies: Option<Vec<Policy>>,
    expires_on: Option<String>,
    not_before: Option<String>,
    condition: Option<Value>,
}

#[derive(Deserialize)]
struct Policy {
    effect: String,
    resources: BTreeMap<String, Value>,
    permission_groups: Vec<PermissionGroup>,
}

#[derive(Deserialize)]
struct PermissionGroup {
    id: String,
    name: Option<String>,
    #[serde(default)]
    scopes: Vec<String>,
    is_selectable: Option<bool>,
}

#[async_trait]
pub trait R2: Send + Sync {
    async fn ensure_bucket(&self, workspace: Uuid) -> Result<Bucket>;
    async fn allocate(&self, workspace: Uuid, escrow: &dyn CredentialEscrow) -> Result<Allocation>;
    async fn list_buckets(&self, workspace: Uuid) -> Result<Vec<BucketListing>>;
    async fn list_tokens(&self, workspace: Uuid) -> Result<Vec<Token>>;
    async fn delete_token(&self, workspace: Uuid) -> Result<()>;
    async fn delete_bucket(&self, workspace: Uuid) -> Result<()>;
    async fn delete_workspace_bucket(&self, workspace: Uuid) -> Result<()>;
    async fn clear_workspace(&self, workspace: Uuid, escrow: &dyn CredentialEscrow) -> Result<()>;
    fn storage(&self, workspace: Uuid, credentials: &Credentials) -> Result<S3Client>;
}

pub struct Client {
    http: Http,
    journal: Arc<dyn CreationJournal>,
    account: String,
    #[cfg(test)]
    pub(super) storage_endpoint: Option<url::Url>,
}

#[derive(Deserialize)]
struct Envelope<T> {
    success: bool,
    result: Option<T>,
    result_info: Option<PageInfo>,
}

impl<T> Envelope<T> {
    fn result(self) -> Result<T> {
        if !self.success {
            return Err(Error::Uncertain);
        }
        self.result.ok_or(Error::Uncertain)
    }
}

#[derive(Deserialize)]
struct PageInfo {
    count: Option<usize>,
    cursor: Option<String>,
    page: Option<usize>,
    per_page: Option<usize>,
    total_count: Option<usize>,
}

impl Client {
    async fn revoke_token(&self, id: &str) -> Result<()> {
        if !hex_id(id) {
            return Err(Error::OperatorReview("invalid recorded R2 token ID"));
        }
        match self.delete(&["accounts", &self.account, "tokens", id]).await {
            Ok(()) | Err(Error::Uncertain) => self.confirm_token_absent(id).await,
            Err(error) => Err(error),
        }
    }

    #[cfg(test)]
    pub(super) fn with_test_transport(
        journal: Arc<dyn CreationJournal>,
        transport: Arc<dyn super::http::Transport>,
    ) -> Self {
        Self { http: Http::with_transport(BASE, transport), journal, account: "a".repeat(32), storage_endpoint: None }
    }

    pub fn from_env(journal: Arc<dyn CreationJournal>) -> Result<Self> {
        Ok(Self::read(&|key| std::env::var(key).ok())?(journal))
    }

    pub(crate) fn read(
        get: &dyn Fn(&str) -> Option<String>,
    ) -> Result<impl Fn(Arc<dyn CreationJournal>) -> Self + use<>> {
        let account = required(&get, ACCOUNT_ENV)?;
        if !hex_id(&account) {
            return Err(Error::Config(ACCOUNT_ENV));
        }
        let token = Zeroizing::new(required(&get, TOKEN_ENV)?);
        let http = Http::new(BASE, token, TOKEN_ENV)?;
        Ok(move |journal| Self {
            http: http.clone(),
            journal,
            account: account.clone(),
            #[cfg(test)]
            storage_endpoint: None,
        })
    }

    fn bucket_resource(&self, workspace: Uuid) -> String {
        format!("{BUCKET_SCOPE}.{}_default_{}", self.account, resource_name(workspace))
    }

    async fn find_bucket(&self, workspace: Uuid) -> Result<Option<Bucket>> {
        let Some(bucket) = one(self.list_buckets(workspace).await?, |bucket| {
            bucket.jurisdiction.as_deref().is_none_or(|name| name == "default")
        })?
        else {
            return Ok(None);
        };
        let id = self.private_bucket_id(&bucket.name).await?;
        Ok(Some(Bucket { id, name: bucket.name }))
    }

    async fn private_bucket_id(&self, name: &str) -> Result<String> {
        #[derive(Deserialize)]
        struct Managed {
            #[serde(rename = "bucketId")]
            bucket_id: String,
            enabled: bool,
        }
        #[derive(Deserialize)]
        struct Custom {
            domains: Vec<Domain>,
        }
        #[derive(Deserialize)]
        struct Domain {
            enabled: bool,
        }
        let mut path = ["accounts", &self.account, "r2", "buckets", name, "domains", "managed"];
        let managed: Envelope<Managed> = self.http.get(&path, &[]).await?;
        let managed = managed.result()?;
        path[6] = "custom";
        let custom: Envelope<Custom> = self.http.get(&path, &[]).await?;
        if managed.enabled || custom.result()?.domains.iter().any(|domain| domain.enabled) {
            return Err(Error::OperatorReview("R2 bucket is public"));
        }
        if !hex_id(&managed.bucket_id) {
            return Err(Error::OperatorReview("R2 bucket has no stable ID"));
        }
        Ok(managed.bucket_id)
    }

    async fn item_write_id(&self) -> Result<String> {
        let response: Envelope<Vec<PermissionGroup>> = self
            .http
            .get(
                &["accounts", &self.account, "tokens", "permission_groups"],
                &[("name", ITEM_WRITE), ("scope", BUCKET_SCOPE)],
            )
            .await?;
        let groups = response.result()?.into_iter().filter(|group| group.name.as_deref() == Some(ITEM_WRITE)).collect();
        one(groups, |group| {
            hex_id(&group.id) && group.is_selectable != Some(false) && group.scopes.as_slice() == [BUCKET_SCOPE]
        })?
        .map(|group| group.id)
        .ok_or(Error::OperatorReview("R2 bucket item write permission is unavailable"))
    }

    async fn find_token(&self, workspace: Uuid, permission_id: &str) -> Result<Option<Token>> {
        let resource = self.bucket_resource(workspace);
        let token = one(self.list_tokens(workspace).await?, |token| {
            token.name == resource_name(workspace) && hex_id(&token.id)
        })?;
        let Some(token) = token else { return Ok(None) };
        // List responses may omit policy details. Require them on the direct lookup.
        let detail: Envelope<Token> = self.http.get(&["accounts", &self.account, "tokens", &token.id], &[]).await?;
        let detail = detail.result()?;
        let expected = BTreeMap::from([(resource, json!("*"))]);
        let scoped = detail.policies.as_ref().is_some_and(|policies| {
            let [policy] = policies.as_slice() else { return false };
            policy.effect == "allow"
                && policy.resources == expected
                && policy.permission_groups.as_slice().first().is_some_and(|group| group.id == permission_id)
                && policy.permission_groups.len() == 1
        });
        if detail.id != token.id
            || detail.name != token.name
            || detail.status.as_deref() != Some("active")
            || detail.expires_on.is_some()
            || detail.not_before.is_some()
            || detail.condition.is_some()
            || !scoped
        {
            return Err(Error::OperatorReview("R2 token has an unexpected scope or status"));
        }
        Ok(Some(detail))
    }

    async fn revoke_pending_token(&self, workspace: Uuid, token: &Token) -> Result<()> {
        let detail: Result<Envelope<Token>> =
            self.http.get(&["accounts", &self.account, "tokens", &token.id], &[]).await;
        let detail = match detail {
            Ok(detail) => detail.result()?,
            Err(Error::Http(404)) => return Ok(()),
            Err(error) => return Err(error),
        };
        let scope = self.bucket_resource(workspace);
        let scoped = detail.policies.as_deref().is_some_and(|policies| {
            matches!(policies, [policy] if policy.resources.len() == 1 && policy.resources.contains_key(&scope))
        });
        if detail.id != token.id || !scoped {
            return Err(Error::OperatorReview("unrecorded R2 token has an unexpected scope"));
        }
        self.revoke_token(&token.id).await
    }

    async fn confirm_token_absent(&self, id: &str) -> Result<()> {
        if !hex_id(id) {
            return Err(Error::OperatorReview("invalid recorded R2 token ID"));
        }
        let response: Result<Envelope<Token>> = self.http.get(&["accounts", &self.account, "tokens", id], &[]).await;
        match response {
            Err(Error::Http(404)) => Ok(()),
            Ok(_) => Err(Error::OperatorReview("could not confirm revocation of the recorded R2 token")),
            Err(error) => Err(error),
        }
    }

    async fn delete(&self, path: &[&str]) -> Result<()> {
        let response: Option<Envelope<Value>> = self.http.delete_json(path).await?;
        if response.is_some_and(|response| !response.success) {
            return Err(Error::Uncertain);
        }
        Ok(())
    }
}

fn hex_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[async_trait]
impl R2 for Client {
    async fn ensure_bucket(&self, workspace: Uuid) -> Result<Bucket> {
        let name = resource_name(workspace);
        ensure(
            &*self.journal,
            workspace,
            Resource::Bucket,
            |bucket: &Bucket| &bucket.id,
            || self.find_bucket(workspace),
            || async {
                let result: Envelope<BucketListing> = self
                    .http
                    .post(&["accounts", &self.account, "r2", "buckets"], json!({"name": name, "locationHint": "apac"}))
                    .await?;
                let created = result.result()?;
                let date = created.creation_date.filter(|date| date.parse::<jiff::Timestamp>().is_ok());
                if created.name != name || date.is_none() {
                    return Err(Error::Uncertain);
                }
                // The create reply lacks an ID. Read the private ID, then confirm its creation timestamp.
                let after_create = |error| match error {
                    Error::Http(_) => Error::Uncertain,
                    error => error,
                };
                let id = self.private_bucket_id(&name).await.map_err(after_create)?;
                let observed: Envelope<BucketListing> = self
                    .http
                    .get(&["accounts", &self.account, "r2", "buckets", &name], &[])
                    .await
                    .map_err(after_create)?;
                let observed = observed.result()?;
                if observed.name != name || observed.creation_date != date {
                    return Err(Error::OperatorReview("R2 bucket does not match the successful create reply"));
                }
                Ok(id)
            },
        )
        .await
    }

    async fn allocate(&self, workspace: Uuid, escrow: &dyn CredentialEscrow) -> Result<Allocation> {
        let bucket = self.ensure_bucket(workspace).await?;
        let permission_id = self.item_write_id().await?;
        let token = ensure(
            &*self.journal,
            workspace,
            Resource::BucketToken,
            |token: &Token| &token.id,
            || self.find_token(workspace, &permission_id),
            || async {
                #[derive(Deserialize)]
                struct Created {
                    id: String,
                    #[serde(default)]
                    value: String,
                }
                let entry = self.bucket_resource(workspace);
                let body = json!({
                    "name": bucket.name,
                    "policies": [{
                        "effect": "allow",
                        "permission_groups": [{"id": permission_id}],
                        "resources": {entry: "*"},
                    }],
                });
                let reply: Envelope<Created> = self.http.post(&["accounts", &self.account, "tokens"], body).await?;
                let Created { id, value } = reply.result()?;
                let value = Zeroizing::new(value);
                if !hex_id(&id) {
                    return Err(Error::Uncertain);
                }
                // Keep the ID for revocation even if escrow fails or the one-time value is missing.
                self.journal.record(workspace, Resource::BucketToken, &id).await?;
                if value.is_empty() {
                    return Err(Error::OperatorReview("R2 token reply has no one-time secret"));
                }
                let hash = Zeroizing::new(<[u8; 32]>::from(Sha256::digest(value.as_bytes())));
                let credentials = Credentials::from_escrow(id.clone(), Zeroizing::new(hex::encode(hash.as_slice())));
                escrow.store(workspace, &credentials).await.map_err(escrow_failure)?;
                Ok(id)
            },
        )
        .await?;
        let credentials = escrow
            .load(workspace)
            .await
            .map_err(escrow_failure)?
            .filter(|keys| keys.access_key_id() == token.id && keys.secret_access_key().len() == 64)
            .ok_or(Error::OperatorReview("R2 token exists but its one-time secret is unavailable"))?;
        let endpoint = format!("https://{}.r2.cloudflarestorage.com", self.account);
        Ok(Allocation { workspace, bucket: bucket.name, endpoint, credentials })
    }

    async fn list_buckets(&self, workspace: Uuid) -> Result<Vec<BucketListing>> {
        #[derive(Deserialize)]
        struct Buckets {
            buckets: Vec<BucketListing>,
        }
        let name = resource_name(workspace);
        let mut cursor: Option<String> = None;
        let mut seen = HashSet::new();
        let mut buckets = Vec::new();
        loop {
            let mut query = vec![("name_contains", name.as_str())];
            if let Some(cursor) = &cursor {
                query.push(("cursor", cursor));
            }
            let result: Envelope<Buckets> =
                self.http.get(&["accounts", &self.account, "r2", "buckets"], &query).await?;
            let next =
                result.result_info.as_ref().and_then(|info| info.cursor.clone()).filter(|value| !value.is_empty());
            buckets.extend(result.result()?.buckets.into_iter().filter(|bucket| bucket.name == name));
            let Some(next) = next else { return Ok(buckets) };
            if !seen.insert(next.clone()) {
                return Err(Error::Uncertain);
            }
            cursor = Some(next);
        }
    }

    async fn list_tokens(&self, workspace: Uuid) -> Result<Vec<Token>> {
        let name = resource_name(workspace);
        let scope = self.bucket_resource(workspace);
        let mut tokens = Vec::new();
        let mut seen = HashSet::new();
        let mut total = None;
        let per_page = TOKEN_PAGE_SIZE.to_string();
        let mut page = 1usize;
        loop {
            let result: Envelope<Vec<Token>> = self
                .http
                .get(&["accounts", &self.account, "tokens"], &[("page", &page.to_string()), ("per_page", &per_page)])
                .await?;
            let info = result.result_info.as_ref();
            let at = info.and_then(|info| info.page);
            let size = info.and_then(|info| info.per_page);
            let count = info.and_then(|info| info.count);
            if let Some(reported) = info.and_then(|info| info.total_count) {
                if total.replace(reported).is_some_and(|previous| previous != reported) {
                    return Err(Error::Uncertain);
                }
            }
            let list = result.result()?;
            let page_len = list.len();
            if at.is_some_and(|at| at != page)
                || size.is_some_and(|size| size != TOKEN_PAGE_SIZE)
                || count.is_some_and(|count| count != page_len)
                || page_len > TOKEN_PAGE_SIZE
                || list.iter().any(|token| !hex_id(&token.id) || !seen.insert(token.id.clone()))
            {
                return Err(Error::Uncertain);
            }
            tokens.extend(list.into_iter().filter(|token| {
                token.name == name
                    || token
                        .policies
                        .as_ref()
                        .is_some_and(|policies| policies.iter().any(|policy| policy.resources.contains_key(&scope)))
            }));
            match total {
                Some(total) if seen.len() == total => return Ok(tokens),
                Some(total) if seen.len() > total || page_len < TOKEN_PAGE_SIZE => return Err(Error::Uncertain),
                None if page_len < TOKEN_PAGE_SIZE => return Ok(tokens),
                _ => page += 1,
            }
        }
    }

    async fn delete_token(&self, workspace: Uuid) -> Result<()> {
        let recorded = self.journal.read(workspace, Resource::BucketToken).await?;
        if let Some(id) = recorded_id(recorded.as_ref()) {
            self.revoke_token(id).await?;
        }
        let tokens = self.list_tokens(workspace).await?;
        if matches!(recorded, Some(Creation::Pending)) {
            for token in tokens {
                self.revoke_pending_token(workspace, &token).await?;
            }
            if !self.list_tokens(workspace).await?.is_empty() {
                return Err(Error::Uncertain);
            }
            self.journal.clear_pending(workspace, Resource::BucketToken).await?;
        } else if !tokens.is_empty() {
            return Err(Error::OperatorReview("unexpected R2 token ID"));
        }
        Ok(())
    }

    fn storage(&self, workspace: Uuid, credentials: &Credentials) -> Result<S3Client> {
        let endpoint = format!("https://{}.r2.cloudflarestorage.com", self.account)
            .parse()
            .map_err(|_| Error::Config(ACCOUNT_ENV))?;
        #[cfg(test)]
        let endpoint = self.storage_endpoint.clone().unwrap_or(endpoint);
        Ok(S3Client::new(S3Config {
            endpoint,
            bucket: resource_name(workspace),
            prefix: format!("workspaces/{workspace}"),
            access_key_id: credentials.access_key_id().to_owned(),
            secret_access_key: credentials.secret_access_key().to_owned(),
            region: "auto".into(),
            multipart_threshold: MULTIPART_THRESHOLD,
            part_bytes: PART_BYTES,
            legacy_bucket: None,
        }))
    }

    async fn clear_workspace(&self, workspace: Uuid, escrow: &dyn CredentialEscrow) -> Result<()> {
        let recorded = self.journal.read(workspace, Resource::Bucket).await?;
        if matches!(recorded, Some(Creation::Pending)) {
            return Err(Error::OperatorReview("R2 bucket creation is unresolved"));
        }
        let Some(bucket) = self.find_bucket(workspace).await? else { return Ok(()) };
        if recorded_id(recorded.as_ref()) != Some(&bucket.id) {
            return Err(Error::OperatorReview("unexpected R2 bucket ID"));
        }
        let Some(credentials) = escrow.load(workspace).await? else {
            // The management API will only delete an empty bucket. Revoke the token
            // first because its receipt can survive a failed write to escrow.
            self.delete_token(workspace).await?;
            return self.delete_workspace_bucket(workspace).await;
        };
        let mut client = self.storage(workspace, &credentials)?;
        client.config.prefix.clear();
        tokio::task::spawn_blocking(move || client.clear(""))
            .await
            .map_err(|_| Error::Uncertain)?
            .map_err(|_| Error::Uncertain)
    }

    async fn delete_workspace_bucket(&self, workspace: Uuid) -> Result<()> {
        let Some(bucket) = self.find_bucket(workspace).await? else { return Ok(()) };
        let recorded = self.journal.read(workspace, Resource::Bucket).await?;
        if recorded_id(recorded.as_ref()) != Some(&bucket.id) {
            return Err(Error::OperatorReview("unexpected R2 bucket ID"));
        }
        self.delete(&["accounts", &self.account, "r2", "buckets", &bucket.name]).await?;
        if self.find_bucket(workspace).await?.is_some() {
            return Err(Error::Uncertain);
        }
        Ok(())
    }

    async fn delete_bucket(&self, workspace: Uuid) -> Result<()> {
        let Some(bucket) = self.find_bucket(workspace).await? else { return Ok(()) };
        let recorded = self.journal.read(workspace, Resource::Bucket).await?;
        if recorded_id(recorded.as_ref()) != Some(&bucket.id) {
            return Err(Error::OperatorReview("unexpected R2 bucket ID"));
        }
        match self.journal.read(workspace, Resource::BucketToken).await? {
            Some(Creation::Recorded(id)) => self.confirm_token_absent(&id).await?,
            Some(Creation::Pending) => return Err(Error::OperatorReview("R2 token creation is unresolved")),
            _ => {}
        }
        if !self.list_tokens(workspace).await?.is_empty() {
            return Err(Error::OperatorReview("R2 bucket still has a workspace token"));
        }
        self.delete(&["accounts", &self.account, "r2", "buckets", &bucket.name]).await
    }
}
