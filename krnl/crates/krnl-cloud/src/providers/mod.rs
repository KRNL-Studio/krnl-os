//! Provider operations for the workspace worker. Hold the workspace lease across calls.

pub mod fly;
pub mod r2;
pub mod secrets;

pub(crate) mod escrow;
mod http;
pub(crate) mod workos;

use std::future::Future;

use async_trait::async_trait;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0} is required or invalid")]
    Config(&'static str),
    #[error("provider returned HTTP {0}")]
    Http(u16),
    #[error("provider result is uncertain")]
    Uncertain,
    #[error("operator review: {0}")]
    OperatorReview(&'static str),
    #[error("provider creation journal is unavailable")]
    Journal,
    #[error("workspace secret escrow is unavailable")]
    Escrow,
    #[error("could not generate workspace secrets")]
    Random,
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Resource {
    App,
    Flycast,
    Volume,
    Machine,
    Bucket,
    BucketToken,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Creation {
    Pending,
    Rejected(u16),
    Recorded(String),
}

/// Durable, per-workspace records. Keep them after a resource is deleted.
/// The worker must hold the workspace lease around a sequence of provider calls.
#[async_trait]
pub trait CreationJournal: Send + Sync {
    async fn read(&self, workspace: Uuid, resource: Resource) -> Result<Option<Creation>>;

    /// Names of disks proved by a restore, including any kept for recovery.
    async fn volume_history(&self, _: Uuid) -> Result<std::collections::HashMap<String, String>> {
        Ok(Default::default())
    }

    /// Atomically write Pending if no row exists or the last create was rejected without a collision.
    /// The caller must first check for an empty inventory. Return true only after commit.
    async fn claim(&self, workspace: Uuid, resource: Resource) -> Result<bool>;

    /// Atomically replace Pending with a definitive HTTP rejection.
    async fn reject(&self, workspace: Uuid, resource: Resource, status: u16) -> Result<()>;

    /// Clear an unresolved create after fenced removal has verified provider absence.
    async fn clear_pending(&self, _workspace: Uuid, _resource: Resource) -> Result<()> {
        Err(Error::Journal)
    }

    /// Replace Pending with an ID proved by the create response, or keep the same ID on replay.
    /// Reject a missing claim or a different recorded ID.
    async fn record(&self, workspace: Uuid, resource: Resource, id: &str) -> Result<()>;
}

fn resource_name(workspace: Uuid) -> String {
    format!("krnl-ws-{}", workspace.simple())
}

fn required(get: &impl Fn(&str) -> Option<String>, key: &'static str) -> Result<String> {
    get(key).filter(|value| !value.trim().is_empty()).ok_or(Error::Config(key))
}

fn escrow_failure(error: Error) -> Error {
    match error {
        Error::Uncertain => Error::Uncertain,
        _ => Error::Escrow,
    }
}

fn recorded_id(state: Option<&Creation>) -> Option<&str> {
    match state {
        Some(Creation::Recorded(id)) => Some(id),
        _ => None,
    }
}

fn one<T>(mut candidates: Vec<T>, valid: impl FnOnce(&T) -> bool) -> Result<Option<T>> {
    match candidates.pop() {
        None => Ok(None),
        Some(candidate) if candidates.is_empty() && valid(&candidate) => Ok(Some(candidate)),
        Some(_) => Err(Error::OperatorReview("multiple or unexpected provider resources")),
    }
}

async fn ensure<T, Find, Observe, Create, Submit>(
    journal: &dyn CreationJournal,
    workspace: Uuid,
    resource: Resource,
    id: impl Fn(&T) -> &str,
    find: Find,
    create: Create,
) -> Result<T>
where
    Find: Fn() -> Observe,
    Observe: Future<Output = Result<Option<T>>>,
    Create: FnOnce() -> Submit,
    Submit: Future<Output = Result<String>>,
{
    let state = journal.read(workspace, resource).await?;
    if matches!(state, Some(Creation::Rejected(409))) {
        return Err(Error::OperatorReview("provider create collided with an existing resource"));
    }
    let existing = find().await?;
    match (state, existing) {
        (Some(Creation::Recorded(expected)), item) => return verify_id(item, &expected, id),
        (Some(Creation::Pending), item) => return Err(unproved_create(item.is_some())),
        (_, Some(_)) => return Err(Error::OperatorReview("provider resource has no proved creation")),
        (_, None) => {}
    }

    if !journal.claim(workspace, resource).await? {
        return Err(Error::OperatorReview("provider create already claimed"));
    }
    tracing::info!(%workspace, ?resource, "Submitting provider create");
    let created = match create().await {
        Ok(id) if !id.is_empty() => id,
        // R2 records the ID before escrowing the one-time secret. Only the escrow is uncertain.
        Err(Error::Uncertain) if matches!(journal.read(workspace, resource).await?, Some(Creation::Recorded(_))) => {
            return Err(Error::Uncertain);
        }
        Ok(_) | Err(Error::Uncertain) => return Err(unproved_create(find().await?.is_some())),
        Err(Error::Http(status @ 400..=499)) => {
            journal.reject(workspace, resource, status).await?;
            if status == 409 {
                return Err(Error::OperatorReview("provider create collided with an existing resource"));
            }
            if resource == Resource::App && status == 422 {
                // Fly reports name_taken as a validation failure, not a conflict.
                return Err(Error::OperatorReview("Fly rejected the app name or settings"));
            }
            return Err(Error::Http(status));
        }
        Err(error) => return Err(error),
    };
    journal.record(workspace, resource, &created).await?;
    verify_id(find().await?, &created, id)
}

fn verify_id<T>(item: Option<T>, expected: &str, id: impl FnOnce(&T) -> &str) -> Result<T> {
    let item = item.ok_or(Error::OperatorReview("recorded provider resource is missing"))?;
    if expected.is_empty() || id(&item) != expected {
        return Err(Error::OperatorReview("provider resource ID differs from the recorded ID"));
    }
    Ok(item)
}

fn unproved_create(found: bool) -> Error {
    Error::OperatorReview(if found {
        "provider resource exists but its creation is unproved"
    } else {
        "provider create is unresolved and the resource is missing"
    })
}

#[cfg(test)]
pub(crate) mod tests;

/// Used when constructing a provider client solely to read a recorded object.
pub(crate) struct NoCreationJournal;

#[async_trait]
impl CreationJournal for NoCreationJournal {
    async fn read(&self, _: Uuid, _: Resource) -> Result<Option<Creation>> {
        Err(Error::Journal)
    }

    async fn claim(&self, _: Uuid, _: Resource) -> Result<bool> {
        Err(Error::Journal)
    }

    async fn reject(&self, _: Uuid, _: Resource, _: u16) -> Result<()> {
        Err(Error::Journal)
    }

    async fn record(&self, _: Uuid, _: Resource, _: &str) -> Result<()> {
        Err(Error::Journal)
    }
}
