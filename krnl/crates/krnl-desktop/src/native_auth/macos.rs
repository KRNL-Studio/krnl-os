//! Primary API/lifetime contracts:
//! https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthentication
//! https://docs.rs/objc2-local-authentication/0.3.2/objc2_local_authentication/struct.LAContext.html

use std::future::Future;
use std::pin::Pin;
use std::sync::{mpsc, Mutex, TryLockError};

use block2::RcBlock;
use krnl_api::native_auth::{Authenticated, Challenge, VerificationError, Verifier};
use objc2::runtime::Bool;
use objc2_foundation::{NSError, NSString};
use objc2_local_authentication::{LAContext, LAPolicy};

pub(super) struct LocalAuthentication;

// A cancelled HTTP task may finish before its worker invalidates the context. A new worker fails,
// and may be tried again, until the old worker retires it. There are never competing contexts, even
// across Apps.
static OS_OPERATION: Mutex<()> = Mutex::new(());

impl Verifier for LocalAuthentication {
    fn verify(
        &self,
        challenge: Challenge,
    ) -> Pin<Box<dyn Future<Output = Result<Authenticated, VerificationError>> + Send>> {
        Box::pin(async move {
            // Drain framework autoreleases on the same worker after its context has been retired.
            tokio::task::spawn_blocking(move || objc2::rc::autoreleasepool(|_| evaluate(challenge)))
                .await
                .unwrap_or(Err(VerificationError::Failed))
        })
    }
}

fn evaluate(challenge: Challenge) -> Result<Authenticated, VerificationError> {
    let _operation = match OS_OPERATION.try_lock() {
        Ok(operation) => operation,
        // The previous prompt is still retiring its context: this one did not complete. Try again.
        Err(TryLockError::WouldBlock) => return Err(VerificationError::Failed),
        // A worker panicked while it held the lock, which guards no data: the next prompt may start.
        Err(TryLockError::Poisoned(_)) => {
            OS_OPERATION.clear_poison();
            return Err(VerificationError::Failed);
        }
    };
    if challenge.is_cancelled() {
        return Err(VerificationError::Cancelled);
    }
    // LAContext is !Send/!Sync. Creation, strong ownership, all calls, invalidation and destruction
    // stay on this one worker. The reply never captures it or dereferences the framework's error.
    // SAFETY: New context, fixed nonempty reason, valid policy, sendable callback captures only an
    // mpsc Sender and Challenge (safe Rust Send+Sync values). No Objective-C value crosses queues.
    let context = unsafe { LAContext::new() };
    // Drop invalidates even during Rust unwinding. The callback owns no context reference.
    struct Invalidate<'a>(&'a LAContext);
    impl Drop for Invalidate<'_> {
        fn drop(&mut self) {
            // SAFETY: The retained context still lives on this worker; repeated invalidation is safe.
            unsafe { self.0.invalidate() };
        }
    }
    let _invalidate = Invalidate(&context);
    let reason = NSString::from_str("confirm deletion of this local profile or workspace");
    let (sender, receiver) = mpsc::channel();
    let callback_challenge = challenge.clone();
    // Statically require sendable captures, as evaluatePolicy's reply can run on any private queue.
    fn sendable<F: Send + Sync>(f: F) -> F {
        f
    }
    let reply = RcBlock::new(sendable(move |success: Bool, _error: *mut NSError| {
        let result = if callback_challenge.is_cancelled() {
            Err(VerificationError::Cancelled)
        } else if success.as_bool() {
            Ok(Authenticated::now())
        } else {
            Err(VerificationError::Failed)
        };
        let _ = sender.send(result);
    }));
    // SAFETY: All objects remain strongly held on this worker through completion/cancellation.
    // No preflight is called inside the reply. macOS alone handles biometrics and password fallback.
    unsafe {
        context.setTouchIDAuthenticationAllowableReuseDuration(0.0);
        if context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication).is_err() {
            return Err(VerificationError::Unavailable);
        }
        if challenge.is_cancelled() {
            return Err(VerificationError::Cancelled);
        }
        context.evaluatePolicy_localizedReason_reply(LAPolicy::DeviceOwnerAuthentication, &reason, &reply);
    }
    let result = super::wait_for_reply(&receiver, || challenge.is_cancelled());
    // Invalidate while context and our reply block are still strongly held. Framework-owned late
    // callbacks touch only their owned channel/cancellation values; a dropped receiver grants nothing.
    unsafe { context.invalidate() };
    result.unwrap_or(Err(VerificationError::Cancelled))
}
