use axum::http::StatusCode;
use std::fmt;

#[derive(Clone, Copy, Debug)]
pub(super) struct SourceRefusal(StatusCode, &'static str, &'static str);

impl SourceRefusal {
    pub(super) fn response(self) -> (StatusCode, &'static str) {
        (self.0, self.1)
    }
}

impl fmt::Display for SourceRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.2)
    }
}

impl std::error::Error for SourceRefusal {}

pub(super) const OWNER: SourceRefusal = SourceRefusal(
    StatusCode::FORBIDDEN,
    "sync_owner_required",
    "Ask a workspace owner to turn on sync from their own signed-in profile.",
);
pub(super) const MISSING: SourceRefusal = SourceRefusal(
    StatusCode::NOT_FOUND,
    "sync_workspace_missing",
    "Open an existing workspace on this device before turning on sync.",
);
pub(super) const SIGN_IN: SourceRefusal = SourceRefusal(
    StatusCode::CONFLICT,
    "sync_source_sign_in_required",
    "Select the workspace owner's sign-in on this device and try again.",
);
pub(super) const CHANGED: SourceRefusal = SourceRefusal(
    StatusCode::CONFLICT,
    "sync_source_changed",
    "Workspace data or the selected sign-in changed during enrollment. Try turning on sync again.",
);
pub(super) const CHANNEL_AUDIENCE: SourceRefusal = SourceRefusal(
    StatusCode::CONFLICT,
    "sync_channel_scope_required",
    "A channel has a legacy private audience. Move it into a restricted folder with the same audience before sharing.",
);
pub(super) const HANDOFF_SIZE: SourceRefusal = SourceRefusal(
    StatusCode::CONFLICT,
    "sync_baseline_handoff_too_large",
    "This workspace's membership or scope information exceeds the enrollment limit. Contact support before sharing.",
);
pub(super) const UNAVAILABLE: SourceRefusal = SourceRefusal(
    StatusCode::SERVICE_UNAVAILABLE,
    "sync_enrollment_unavailable",
    "This device could not finish preparing the workspace for sync. Reopen the app and try again.",
);

pub(super) fn message(code: &str) -> Option<&'static str> {
    [OWNER, MISSING, SIGN_IN, CHANGED, CHANNEL_AUDIENCE, HANDOFF_SIZE, UNAVAILABLE]
        .into_iter()
        .find(|refusal| refusal.1 == code)
        .map(|refusal| refusal.2)
}
