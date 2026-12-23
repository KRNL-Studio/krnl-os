//! Only the native shell installs an OS producer. Platforms without a verifier and headless API
//! Apps keep the unavailable default.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "linux")]
pub(crate) mod policy_install;
#[cfg(any(target_os = "linux", test))]
mod polkit;

pub(crate) fn install(app: &mut krnl_api::App) {
    #[cfg(target_os = "macos")]
    app.install_native_verifier(macos::LocalAuthentication);
    #[cfg(target_os = "linux")]
    app.install_native_verifier(linux::Polkit);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = app;
}

// Shared with the real worker, so cancellation/timeout and late delivery are tested without an OS
// prompt. The callback carries only safe Rust values, never LAContext or NSError across queues.
#[cfg(any(target_os = "macos", test))]
fn wait_for_reply<T>(receiver: &std::sync::mpsc::Receiver<T>, mut cancelled: impl FnMut() -> bool) -> Option<T> {
    loop {
        if cancelled() {
            return None;
        }
        match receiver.recv_timeout(std::time::Duration::from_millis(25)) {
            Ok(value) => return (!cancelled()).then_some(value),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::wait_for_reply;
    use std::sync::mpsc;

    #[test]
    fn native_auth_completion_delivers_only_before_cancellation() {
        let (sender, receiver) = mpsc::channel();
        sender.send(true).unwrap();
        assert_eq!(wait_for_reply(&receiver, || false), Some(true));
        sender.send(true).unwrap();
        assert_eq!(wait_for_reply(&receiver, || true), None);
    }

    #[test]
    fn native_auth_timeout_or_cancellation_wins_over_a_late_reply() {
        let (sender, receiver) = mpsc::channel();
        sender.send(true).unwrap();
        let mut checks = 0;
        assert_eq!(
            wait_for_reply(&receiver, || {
                checks += 1;
                checks > 1
            }),
            None
        );
        let (_pending, receiver) = mpsc::channel::<bool>();
        let mut checks = 0;
        assert_eq!(
            wait_for_reply(&receiver, || {
                checks += 1;
                checks > 1
            }),
            None
        );
        let (sender, receiver) = mpsc::channel::<bool>();
        drop(sender);
        assert_eq!(wait_for_reply(&receiver, || false), None);
    }
}
