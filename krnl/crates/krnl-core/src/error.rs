//! Errors as the UI understands them. An `App` error is the app talking (today's ConvexError: a
//! code and a message the UI may show). Anything else is a bug or an outage, and the client only
//! ever sees "Server Error", as with today's backend.

use serde_json::{json, Value};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{message}")]
    App { code: &'static str, message: String },
    #[error("Not signed in")]
    Unauthenticated,
    #[error("Could not find public function for '{0}'")]
    UnknownFunction(String),
    #[error("ArgumentValidationError: {0}")]
    BadArgs(String),
    /// A path today's backend takes that the core has not ported yet (`unported!`). The UI says
    /// "not in the desktop app yet" rather than failing the page.
    #[error("{0} is not in the desktop app yet")]
    Unported(&'static str),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn app(code: &'static str, message: impl Into<String>) -> Self {
        AppError::App { code, message: message.into() }
    }

    pub fn not_found(what: &str) -> Self {
        AppError::app("not_found", format!("{what} not found"))
    }

    pub fn forbidden() -> Self {
        AppError::app("forbidden", "You don't have access to this.")
    }

    /// The result entry `/api/rpc` returns for this error.
    pub fn to_result(&self) -> Value {
        match self {
            // As a ConvexError: the message is the data as JSON, and the UI reads the data.
            AppError::App { code, message } => {
                let data = json!({ "code": code, "message": message });
                json!({ "status": "error", "errorMessage": data.to_string(), "errorData": data })
            }
            AppError::Unauthenticated => {
                json!({ "status": "error", "errorMessage": "Unauthenticated", "code": "unauthenticated" })
            }
            AppError::UnknownFunction(_) => json!({ "status": "error", "errorMessage": self.to_string() }),
            AppError::Unported(_) => AppError::app("unported", "Not in the desktop app yet").to_result(),
            // Arguments a validator refuses get no detail over HTTP today, only this.
            AppError::BadArgs(_) | AppError::Internal(_) => {
                json!({ "status": "error", "errorMessage": "Server Error" })
            }
        }
    }
}

/// Stops a function at a path not ported yet, with `AppError::Unported` naming today's function
/// (`unported!("runs:failQueued")`), so `grep -r 'unported!(' krnl/` lists what is left. Never
/// panics: a missing port fails one call, not the app.
#[macro_export]
macro_rules! unported {
    ($what:literal) => {
        return Err($crate::AppError::Unported($what).into())
    };
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::BadArgs(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn not_yet(go: bool) -> AppResult<u8> {
        if go {
            crate::unported!("keys:disconnectKey");
        }
        Ok(1)
    }

    fn not_yet_anyhow() -> anyhow::Result<u8> {
        crate::unported!("runs:failQueued");
    }

    #[test]
    fn an_unported_path_fails_the_call_with_an_error_the_ui_reads() {
        assert_eq!(not_yet(false).unwrap(), 1);
        let e = not_yet(true).unwrap_err();
        assert!(matches!(e, AppError::Unported("keys:disconnectKey")));
        let reply = e.to_result();
        assert_eq!(reply["errorData"], json!({ "code": "unported", "message": "Not in the desktop app yet" }));
        let e = not_yet_anyhow().unwrap_err().downcast::<AppError>().unwrap();
        assert!(matches!(e, AppError::Unported("runs:failQueued")));
    }
}
