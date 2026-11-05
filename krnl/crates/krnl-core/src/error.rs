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
            // Arguments a validator refuses get no detail over HTTP today, only this.
            AppError::BadArgs(_) | AppError::Internal(_) => {
                json!({ "status": "error", "errorMessage": "Server Error" })
            }
        }
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::BadArgs(e.to_string())
    }
}
