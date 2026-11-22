//! Authenticated local controls for the active authority profile.
use super::*;
use axum::http::StatusCode;
use krnl_core::AppError;
use krnl_identity::{DeviceId, SignPub};
use serde_json::Value;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(super) enum Action {
    Devices,
    RemoveMember { member_id: String },
    RevokeDevice { device_id: String },
}

pub(super) async fn request(control: Arc<Control>, body: &[u8]) -> Response {
    let Ok(action) = serde_json::from_slice::<Action>(body) else {
        return crate::json_answer(StatusCode::BAD_REQUEST, json!({"error": "invalid_request"}));
    };
    let result = tokio::spawn(execute(control.clone(), action)).await;
    match result {
        Ok(Ok(mut value)) => {
            value["status"] = json!(control.status());
            crate::json_answer(StatusCode::OK, value)
        }
        Ok(Err((status, code))) => crate::json_answer(status, json!({"error": code})),
        Err(_) => crate::json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({"error": "unavailable"})),
    }
}

type Failure = (StatusCode, &'static str);
const UNAVAILABLE: Failure = (StatusCode::SERVICE_UNAVAILABLE, "unavailable");
const CONFLICT: Failure = (StatusCode::CONFLICT, "profile_conflict");

async fn execute(control: Arc<Control>, action: Action) -> std::result::Result<Value, Failure> {
    if !control.status().rollout_enabled {
        return Err((StatusCode::FORBIDDEN, "rollout_disabled"));
    }
    let host = control.host().map_err(|_| CONFLICT)?.clone();
    let _work = control.work.lock().await;
    if !control.status().active {
        return Err(CONFLICT);
    }
    let identity = control.app.identity.clone();
    tokio::task::spawn_blocking(move || {
        match action {
            Action::Devices => host.shared_devices(&identity).map(|devices| json!({"devices": devices})),
            Action::RemoveMember { member_id } => {
                host.remove_shared_member(&identity, json!({"memberId": member_id}), None).map(|_| json!({}))
            }
            Action::RevokeDevice { device_id } => {
                let mut key = [0; 32];
                if hex::decode_to_slice(device_id, &mut key).is_err() {
                    return Err((StatusCode::BAD_REQUEST, "invalid_request"));
                }
                host.revoke_shared_device(&identity, DeviceId(SignPub(key))).map(|hash| json!({"removal": hash.hex()}))
            }
        }
        .map_err(|error| match error {
            AppError::Unauthenticated => (StatusCode::UNAUTHORIZED, "unauthorized"),
            AppError::Internal(_) => UNAVAILABLE,
            _ => CONFLICT,
        })
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}
