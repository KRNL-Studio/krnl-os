//! Provider operations for the workspace worker. Hold the workspace lease across calls.

pub mod fly;
pub mod r2;
pub mod secrets;

mod http;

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
    Recorded(String),
}

/// Durable, per-workspace records. Keep them after a resource is deleted.
/// The worker must hold the workspace lease around a sequence of provider calls.
#[async_trait]
pub trait CreationJournal: Send + Sync {
    async fn read(&self, workspace: Uuid, resource: Resource) -> Result<Option<Creation>>;

    /// Atomically write Pending only if no row exists. Return true only after commit.
    async fn claim(&self, workspace: Uuid, resource: Resource) -> Result<bool>;

    /// Replace Pending with the observed ID, or keep the same ID on replay.
    /// Reject a missing claim or a different recorded ID.
    async fn record(&self, workspace: Uuid, resource: Resource, id: &str) -> Result<()>;
}

fn resource_name(workspace: Uuid) -> String {
    format!("krnl-ws-{}", workspace.simple())
}

fn required(get: &impl Fn(&str) -> Option<String>, key: &'static str) -> Result<String> {
    get(key).filter(|value| !value.trim().is_empty()).ok_or(Error::Config(key))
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
    Submit: Future<Output = Result<Option<String>>>,
{
    let state = journal.read(workspace, resource).await?;
    let existing = find().await?;
    let (item, observed_id) = match (state.as_ref(), existing) {
        (Some(_), Some(item)) => (item, recorded_id(state.as_ref()).map(str::to_owned)),
        (None, Some(_)) => return Err(Error::OperatorReview("provider resource has no creation claim")),
        (Some(_), None) => return Err(Error::OperatorReview("claimed provider resource is missing")),
        (None, None) => {
            if !journal.claim(workspace, resource).await? {
                return Err(Error::OperatorReview("provider create already claimed"));
            }
            tracing::info!(%workspace, ?resource, "Submitting provider create");
            let created = match create().await {
                Ok(id) => id,
                Err(Error::Uncertain | Error::Http(409)) => None,
                Err(error) => return Err(error),
            };
            if let Some(id) = &created {
                if id.is_empty() {
                    return Err(Error::OperatorReview("provider returned an empty resource ID"));
                }
                journal.record(workspace, resource, id).await?;
            }
            let item = find().await?.ok_or(Error::OperatorReview("claimed provider resource is missing"))?;
            (item, created)
        }
    };
    if id(&item).is_empty() || observed_id.is_some_and(|expected| expected != id(&item)) {
        return Err(Error::OperatorReview("provider resource ID differs from the recorded ID"));
    }
    journal.record(workspace, resource, id(&item)).await?;
    Ok(item)
}

#[cfg(test)]
mod tests;
