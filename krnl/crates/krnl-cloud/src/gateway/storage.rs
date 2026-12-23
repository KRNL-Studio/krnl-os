//! A link may arrive without a cookie. Use its issuer only to refuse access or
//! close a transfer. The core still verifies the signature and file permissions.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_api::storage::StorageContext;
use krnl_store::rusqlite::params;

pub(super) enum Link {
    Upload(String),
    Download(String),
}

impl Link {
    pub fn read(req: &Request) -> Option<Self> {
        // The gateway already rejects __path. Match the core's URL and first query value.
        let mut url = Url::parse("https://workspace.invalid").ok()?;
        url.set_path(req.uri().path());
        let path = url.path().trim_end_matches('/').strip_prefix("/api/storage/")?;
        let query = req.uri().query()?;
        let value = |name: &str| {
            url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
        };
        if req.method() == Method::POST && path == "upload" {
            return Some(Self::Upload(value("owner")?));
        }
        let token = value("token")?;
        if token.len() > 8000 {
            return None;
        }
        let payload = URL_SAFE_NO_PAD.decode(token.split_once('.')?.0).ok()?;
        let context: StorageContext = serde_json::from_slice(&payload).ok()?;
        Some(Self::Download(context.identity?.token_identifier.strip_prefix("workos|")?.into()))
    }

    pub fn allowed(&self, c: &Connection, ws: &str, at: i64, accounts: &mut Vec<String>) -> Result<bool> {
        // A signed link names its issuer. A signed-in guest must also be that issuer.
        // The core checks that their level lets them add the file.
        let guest = if let Some(actor) = accounts.first() {
            c.query_row(
                "SELECT EXISTS(SELECT 1 FROM cloud_people WHERE workspace=? AND account=? AND role='guest')",
                params![ws, actor],
                |r| r.get::<_, bool>(0),
            )?
        } else {
            false
        };
        let account = match self {
            Self::Upload(member) => {
                // Owners and agents have no admission row. The core checks those members.
                let row: Option<Option<String>> = c
                    .query_row(
                        "SELECT account FROM cloud_people WHERE workspace=? AND member=?",
                        params![ws, member],
                        |r| r.get(0),
                    )
                    .optional()?;
                match row {
                    None => return Ok(!guest),
                    Some(Some(account)) => account,
                    Some(None) => return Ok(false),
                }
            }
            Self::Download(subject) => {
                let Some(account) = c
                    .query_row("SELECT id FROM accounts WHERE workos_subject=?", [subject], |r| r.get::<_, String>(0))
                    .optional()?
                else {
                    return Ok(false);
                };
                account
            }
        };
        if crate::people::revision(c, ws, &account, at)?.is_none()
            || c.query_row(
                "SELECT EXISTS(SELECT 1 FROM cloud_people WHERE workspace=? AND account=? AND deletion_at IS NOT NULL)",
                params![ws, account],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(false);
        }
        if !accounts.contains(&account) {
            if guest {
                return Ok(false);
            }
            accounts.push(account);
        }
        Ok(true)
    }
}
