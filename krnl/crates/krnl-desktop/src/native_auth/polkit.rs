//! Policy and challenge lifetime, independent of the D-Bus transport.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use krnl_api::native_auth::{Authenticated, VerificationError};
use tokio::sync::Mutex;

pub(super) const ACTION: &str = "studio.krnl.os.delete-local-data";
const POLL: Duration = Duration::from_millis(25);
const RETIRE_LIMIT: Duration = Duration::from_secs(2);

#[derive(Debug)]
pub(super) struct Reply {
    pub authorized: bool,
    pub challenge: bool,
    pub details: HashMap<String, String>,
}

#[derive(Debug)]
pub(super) enum CallError {
    Unavailable,
    Malformed,
    Method { name: String, message: String },
}

impl From<CallError> for VerificationError {
    fn from(error: CallError) -> Self {
        match error {
            CallError::Unavailable => Self::Unavailable,
            CallError::Method { name, message }
                if name == "org.freedesktop.PolicyKit1.Error.Failed"
                    && message == format!("Action {ACTION} is not registered") =>
            {
                Self::LinuxPolicyMissing
            }
            _ => Self::Failed,
        }
    }
}

pub(super) type PendingReply = Pin<Box<dyn Future<Output = Result<Reply, CallError>> + Send>>;

pub(super) trait Authority: Sync {
    /// Return once the check has been sent. The second future only receives its reply.
    fn start(&self, interactive: bool, id: &str) -> impl Future<Output = Result<PendingReply, CallError>> + Send;
    fn cancel(&self, id: &str) -> impl Future<Output = ()> + Send;
}

pub(super) async fn verify<A: Authority>(
    operation: &Mutex<()>,
    connect: impl Future<Output = Result<A, CallError>>,
    id: &str,
    live: impl Fn() -> Result<(), VerificationError>,
) -> Result<Authenticated, VerificationError> {
    // A dropped HTTP request can finish while its worker is still retiring the previous prompt.
    let _guard = operation.try_lock().map_err(|_| VerificationError::Failed)?;
    let bus = while_live(&live, connect).await??;
    require_challenge(noninteractive(&bus, &live).await?)?;

    // Cancellation uses the original connection and cancellation ID. Retain the reply future
    // during cleanup so a new prompt cannot start before this one retires or its bus disconnects.
    let mut pending = tokio::select! {
        biased;
        reason = stopped(&live) => {
            retire(&bus, id, None).await;
            return Err(reason);
        }
        result = bus.start(true, id) => result?,
    };
    let reply = tokio::select! {
        biased;
        reason = stopped(&live) => {
            retire(&bus, id, Some(pending)).await;
            return Err(reason);
        }
        result = &mut pending => {
            // The reply can become ready in the same poll that expires the challenge.
            if let Err(reason) = live() {
                retire(&bus, id, None).await;
                return Err(reason);
            }
            result?
        }
    };
    interactive_result(reply)?;
    // Capture the OS completion now. Recheck the challenge without interaction to catch a
    // persistent policy change to implicit authorization between the first and second checks.
    let proof = Authenticated::now();
    require_challenge(noninteractive(&bus, &live).await?)?;
    live()?;
    Ok(proof)
}

async fn retire(bus: &impl Authority, id: &str, pending: Option<PendingReply>) {
    let _ = tokio::time::timeout(RETIRE_LIMIT, async {
        bus.cancel(id).await;
        if let Some(pending) = pending {
            let _ = pending.await;
        }
    })
    .await;
}

async fn noninteractive(
    bus: &impl Authority,
    live: &impl Fn() -> Result<(), VerificationError>,
) -> Result<Reply, VerificationError> {
    let pending = while_live(live, bus.start(false, "")).await??;
    Ok(while_live(live, pending).await??)
}

async fn while_live<T>(
    live: &impl Fn() -> Result<(), VerificationError>,
    future: impl Future<Output = T>,
) -> Result<T, VerificationError> {
    live()?;
    tokio::select! {
        result = future => {
            live()?;
            Ok(result)
        }
        error = stopped(live) => Err(error),
    }
}

async fn stopped(live: &impl Fn() -> Result<(), VerificationError>) -> VerificationError {
    loop {
        if let Err(error) = live() {
            return error;
        }
        tokio::time::sleep(POLL).await;
    }
}

fn require_challenge(reply: Reply) -> Result<(), VerificationError> {
    if reply.authorized || !challenge_details(&reply) {
        return Err(VerificationError::Failed);
    }
    if !reply.challenge {
        return Err(VerificationError::LinuxSessionUnavailable);
    }
    Ok(())
}

fn challenge_details(reply: &Reply) -> bool {
    // Versions through 0.105 and 124 may return no details. Newer polkit identifies the
    // effective mode; refuse anything other than a non-retained administrator challenge.
    reply.details.is_empty()
        || (reply.details.len() == 1 && reply.details.get("polkit.result").is_some_and(|mode| mode == "auth_admin"))
}

fn interactive_result(reply: Reply) -> Result<(), VerificationError> {
    match (reply.authorized, reply.challenge) {
        (true, false) if reply.details.is_empty() => Ok(()),
        // Without an agent, upstream polkit returns the original, still-pending challenge.
        (false, true) if challenge_details(&reply) => Err(VerificationError::LinuxSessionUnavailable),
        (false, false) if reply.details.contains_key("polkit.dismissed") => Err(VerificationError::Cancelled),
        _ => Err(VerificationError::Failed),
    }
}

#[cfg(test)]
mod tests;
