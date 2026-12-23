use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::{http::Http, one, required, Error, Result};

const API_KEY: &str = "KRNL_WORKOS_API_KEY";
const MEMBERSHIPS: &[&str] = &["user_management", "organization_memberships"];
pub(super) const ADMIN_ROLE: &str = "admin";

pub(crate) struct Client(Http);

#[derive(Deserialize)]
struct Organisation {
    id: String,
    external_id: Option<String>,
}

impl Organisation {
    fn check(&self, external_id: &str, recorded_id: Option<&str>) -> Result<()> {
        let valid_id = self
            .id
            .strip_prefix("org_")
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric()));
        if !valid_id || self.external_id.as_deref() != Some(external_id) || recorded_id.is_some_and(|id| id != self.id)
        {
            return Err(Error::OperatorReview("WorkOS organisation does not match the workspace"));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct Membership {
    id: Option<String>,
    organization_id: String,
    user_id: String,
    status: String,
    role: Option<Role>,
}

#[derive(Deserialize)]
struct Role {
    slug: String,
}

#[derive(Deserialize)]
struct Memberships {
    data: Vec<Membership>,
    list_metadata: ListMetadata,
}

#[derive(Deserialize)]
struct ListMetadata {
    after: Option<String>,
}

impl Membership {
    fn is_admin(&self, organisation: &str, user: &str) -> bool {
        self.organization_id == organisation
            && self.user_id == user
            && self.status == "active"
            && self.role.as_ref().is_some_and(|role| role.slug == ADMIN_ROLE)
    }
}

impl Client {
    pub(crate) fn read(get: &impl Fn(&str) -> Option<String>) -> Result<Self> {
        Ok(Self(Http::new("https://api.workos.com", Zeroizing::new(required(get, API_KEY)?), API_KEY)?))
    }

    #[cfg(test)]
    pub(crate) fn loopback(addr: std::net::SocketAddr) -> Self {
        assert!(addr.ip().is_loopback());
        Self(
            Http::with_client(
                &format!("http://{addr}"),
                Zeroizing::new("test-workos-key".into()),
                API_KEY,
                super::http::client(false).unwrap(),
            )
            .unwrap(),
        )
    }

    pub(crate) async fn create_organisation(&self, workspace: Uuid, name: &str) -> Result<String> {
        let external_id = workspace.to_string();
        let key = format!("krnl-cloud-org-{external_id}");
        let result =
            self.0.post_json(&["organizations"], json!({"name": name, "external_id": external_id}), Some(&key)).await;
        let organisation: Organisation = match result {
            // WorkOS enforces external ID uniqueness even after the idempotency key expires.
            Err(Error::Http(400 | 409 | 422)) => self
                .0
                .get(&["organizations", "external_id", &external_id], &[])
                .await
                .map_err(|error| review_missing(error, "WorkOS organisation create could not be reconciled"))?,
            other => other?,
        };
        organisation.check(&external_id, None)?;
        Ok(organisation.id)
    }

    pub(crate) async fn confirm_organisation(&self, workspace: Uuid, id: &str) -> Result<()> {
        let organisation: Organisation = self
            .0
            .get(&["organizations", id], &[])
            .await
            .map_err(|error| review_missing(error, "recorded WorkOS organisation is missing"))?;
        organisation.check(&workspace.to_string(), Some(id))
    }

    pub(crate) async fn delete_organisation(&self, workspace: Uuid, binding: Option<&str>) -> Result<()> {
        let external = workspace.to_string();
        let path = ["organizations", "external_id", &external];
        let response: Result<Organisation> = match binding {
            Some(id) => self.0.get(&["organizations", id], &[]).await,
            None => self.0.get(&path, &[]).await,
        };
        let organisation = match response {
            Ok(organisation) => organisation,
            Err(Error::Http(404)) => return Ok(()),
            Err(error) => return Err(error),
        };
        organisation.check(&external, binding)?;
        let path = ["organizations", &organisation.id];
        match self.0.command(reqwest::Method::DELETE, &path, &[], None).await {
            Ok(()) | Err(Error::Uncertain) => (),
            Err(error) => return Err(error),
        }
        match self.0.get::<Organisation>(&path, &[]).await {
            Err(Error::Http(404)) => Ok(()),
            Ok(_) => Err(Error::Uncertain),
            Err(error) => Err(error),
        }
    }

    async fn owner_is_admin(&self, organisation: &str, user: &str) -> Result<bool> {
        let memberships: Memberships = self
            .0
            .get(
                MEMBERSHIPS,
                &[
                    ("organization_id", organisation),
                    ("user_id", user),
                    ("statuses", "active,inactive,pending"),
                    ("limit", "2"),
                ],
            )
            .await
            .map_err(|error| review_missing(error, "WorkOS organisation or owner is missing"))?;
        if memberships.list_metadata.after.is_some() {
            return Err(Error::OperatorReview("unexpected additional WorkOS owner memberships"));
        }
        Ok(one(memberships.data, |member| member.is_admin(organisation, user))?.is_some())
    }

    pub(crate) async fn confirm_owner(&self, organisation: &str, user: &str) -> Result<()> {
        if !self.owner_is_admin(organisation, user).await? {
            return Err(Error::OperatorReview("WorkOS owner membership is missing"));
        }
        Ok(())
    }

    pub(crate) async fn ensure_owner(&self, workspace: Uuid, organisation: &str, user: &str) -> Result<()> {
        if self.owner_is_admin(organisation, user).await? {
            return Ok(());
        }
        let key = format!("krnl-cloud-owner-{workspace}");
        let result = self
            .0
            .post_json(
                MEMBERSHIPS,
                json!({"organization_id": organisation, "user_id": user, "role_slug": ADMIN_ROLE}),
                Some(&key),
            )
            .await;
        match result {
            Ok(member) if Membership::is_admin(&member, organisation, user) => Ok(()),
            Err(Error::Http(400 | 409 | 422)) if self.owner_is_admin(organisation, user).await? => Ok(()),
            Ok(_) | Err(Error::Http(400 | 404 | 409 | 422)) => {
                Err(Error::OperatorReview("WorkOS owner membership does not match the workspace"))
            }
            Err(error) => Err(error),
        }
    }
}

fn review_missing(error: Error, reason: &'static str) -> Error {
    match error {
        Error::Http(404) => Error::OperatorReview(reason),
        error => error,
    }
}

impl Client {
    // A workspace role never grants WorkOS administration. Pin the exact membership so
    // deleting it and later adding the same user cannot revive the old admission.
    pub(crate) async fn join(&self, org: &str, user: &str, invitation: &str) -> Result<String> {
        let existing: Memberships = self
            .0
            .get(
                MEMBERSHIPS,
                &[("organization_id", org), ("user_id", user), ("statuses", "active,inactive,pending"), ("limit", "2")],
            )
            .await?;
        if existing.list_metadata.after.is_some() {
            return Err(Error::Uncertain);
        }
        let member = match one(existing.data, |_| true)? {
            Some(m) => m,
            None => {
                self.0
                    .post_json::<Membership>(
                        MEMBERSHIPS,
                        json!({"organization_id":org,"user_id":user,"role_slug":"member"}),
                        Some(&format!("krnl-team-{invitation}")),
                    )
                    .await?
            }
        };
        let id = member
            .id
            .as_deref()
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
            .ok_or(Error::Uncertain)?;
        if !member.matches(org, user, id) {
            return Err(Error::Uncertain);
        }
        Ok(id.into())
    }

    pub(crate) async fn present(&self, org: &str, user: &str, id: &str) -> Result<bool> {
        match self.0.get::<Membership>(&["user_management", "organization_memberships", id], &[]).await {
            Ok(m) => Ok(m.matches(org, user, id)),
            Err(Error::Http(404)) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub(crate) async fn leave(&self, id: &str) -> Result<()> {
        match self
            .0
            .command(reqwest::Method::DELETE, &["user_management", "organization_memberships", id], &[], None)
            .await
        {
            Ok(()) | Err(Error::Http(404)) => Ok(()),
            Err(e) => Err(e),
        }
    }
}

impl Membership {
    fn matches(&self, org: &str, user: &str, id: &str) -> bool {
        self.organization_id == org
            && self.user_id == user
            && self.id.as_deref() == Some(id)
            && self.status == "active"
            && self.role.as_ref().is_some_and(|r| r.slug == "member")
    }
}
