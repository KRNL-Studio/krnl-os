//! Match the core's session cookie and short-lived API tokens to the admission
//! that made them. Management needs a session cookie or a verified desktop grant.
//! An API token digest can identify streams to close. Only the core verifies its signature.
//!
//! The core keeps a session it is handed for as long as it is used (krnl-api remote_auth/session.rs). This
//! gateway holds the refresh token it came with, so it asks WorkOS every few minutes of use whether the
//! person may still open the workspace, and forgets the session when not. Nobody signs in again for as long
//! as WorkOS and the workspace let them in, whatever restarts or sleeps meanwhile.
use super::*;
use crate::people::{revision, Actor};
use crate::HttpResult;
use krnl_api::remote_auth::browser::cookie;
use krnl_store::rusqlite::params;
use sha2::{Digest, Sha256};

const COOKIE: &str = "__Host-krnl_session";

/// WorkOS is asked again this long after it last answered.
const CHECK_EVERY: i64 = 5 * 60;
/// A page opens on an answer this old while WorkOS is asked again. A refusal ends its session a moment later.
const TRUSTED: i64 = 12 * 60 * 60;

pub(super) struct Session {
    pub account: String,
    pub revision: i64,
    /// The dashboard session it was opened from.
    pub dashboard: [u8; 32],
}

/// The session cookie a core sets, and how many seconds it lasts.
fn issued(headers: &HeaderMap) -> Option<(&str, i64)> {
    headers.get_all(header::SET_COOKIE).iter().filter_map(|v| v.to_str().ok()).find_map(|cookie| {
        let mut parts = cookie.split(';').map(str::trim);
        let id = parts.next()?.strip_prefix(COOKIE)?.strip_prefix('=').filter(|id| !id.is_empty())?;
        let age = parts.find_map(|part| part.strip_prefix("Max-Age="))?.parse().ok()?;
        Some((id, age))
    })
}

impl Session {
    pub async fn record(self, state: &Dashboard, target: Target, headers: &HeaderMap) -> HttpResult<()> {
        let (id, age) = issued(headers).ok_or(StatusCode::BAD_GATEWAY)?;
        let digest: [u8; 32] = Sha256::digest(id).into();
        let current = db_result(
            state
                .db
                .run(move |c| {
                    let at = crate::now();
                    if accessible_target(c, &self.account, &target.id)? != Some((target.clone(), self.revision)) {
                        return Ok(false);
                    }
                    c.execute("DELETE FROM cloud_browsers WHERE expires<=?", [at])?;
                    c.execute(
                        "INSERT INTO cloud_browsers(digest,workspace,account,revision,expires,session,checked)
                         VALUES(?,?,?,?,?,?,?)",
                        params![digest, target.id, self.account, self.revision, at + age, self.dashboard, at],
                    )?;
                    Ok(true)
                })
                .await,
        )?;
        current.then_some(()).ok_or(StatusCode::FORBIDDEN)
    }
}

/// The core sent the cookie again to last longer: so does what is known of it here.
pub(super) async fn renewed(state: &Dashboard, digest: [u8; 32], headers: &HeaderMap) -> HttpResult<()> {
    let Some((_, age)) = issued(headers) else { return Ok(()) };
    db_result(
        state
            .db
            .run(move |c| {
                let expires = crate::now() + age;
                Ok(c.execute("UPDATE cloud_browsers SET expires=?2 WHERE digest=?1", params![digest, expires])?)
            })
            .await,
    )
    .map(drop)
}

/// A browser session made from a dashboard sign-in, and when WorkOS last let its person in here.
pub(super) struct Kept {
    digest: [u8; 32],
    dashboard: [u8; 32],
    checked: i64,
}

impl Kept {
    pub fn read(c: &Connection, digest: [u8; 32]) -> Result<Option<Self>> {
        let sql = "SELECT session,checked FROM cloud_browsers WHERE digest=? AND session IS NOT NULL";
        Ok(c.query_row(sql, [digest], |r| Ok(Self { digest, dashboard: r.get(0)?, checked: r.get(1)? })).optional()?)
    }

    /// Before the core answers with a new access token: whether WorkOS still lets this person in.
    pub async fn confirm(self, state: &Arc<Dashboard>, target: &Target, account: &str) -> HttpResult<()> {
        let age = crate::now() - self.checked;
        if age < CHECK_EVERY {
            return Ok(());
        }
        let asked = self.ask(state.clone(), target.clone(), account.to_owned());
        if age < TRUSTED {
            tokio::spawn(asked);
            return Ok(());
        }
        asked.await
    }

    async fn ask(self, state: Arc<Dashboard>, target: Target, account: String) -> HttpResult<()> {
        let result = self.refresh(&state, &target, &account).await;
        if matches!(result, Err(StatusCode::UNAUTHORIZED)) {
            let digest = self.digest;
            db_result(
                state.db.run(move |c| Ok(c.execute("DELETE FROM cloud_browsers WHERE digest=?", [digest])?)).await,
            )?;
            state.gateway.disconnect_person(&target.id, &account);
        }
        result
    }

    /// UNAUTHORIZED: WorkOS or the workspace refused. Any other error says nothing of the person.
    async fn refresh(&self, state: &Arc<Dashboard>, target: &Target, account: &str) -> HttpResult<()> {
        let (digest, dashboard) = (self.digest, self.dashboard);
        // A refresh token may be used once: other tabs and other workspaces wait here.
        let lock = state.refresh_lock(dashboard)?;
        let _one = lock.lock().await;
        let read = move |c: &mut Connection| Ok((Self::read(c, digest)?, db::session(c, dashboard, crate::now())?));
        let (Some(kept), Some(session)) = db_result(state.db.run(read).await)? else {
            return Err(StatusCode::UNAUTHORIZED);
        };
        if session.account != account {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if kept.checked > self.checked {
            return Ok(());
        }
        let refresh = match state.refresh_session(dashboard, session, target.workos_org.as_deref()).await {
            // Not in this workspace's organisation any more.
            Err(StatusCode::FORBIDDEN) => return Err(StatusCode::UNAUTHORIZED),
            refresh => refresh?,
        };
        let member = target.workos_org.is_none() || target.workos_org == refresh.org_id;
        let still = db_result(
            state
                .db
                .run(move |c| {
                    let still = db::keep_refresh(c, dashboard, refresh.session)?.is_some() && member;
                    if still {
                        c.execute(
                            "UPDATE cloud_browsers SET checked=?2 WHERE digest=?1",
                            params![digest, crate::now()],
                        )?;
                    }
                    Ok(still)
                })
                .await,
        )?;
        still.then_some(()).ok_or(StatusCode::UNAUTHORIZED)
    }
}

pub(crate) struct Credentials {
    cookie: Option<[u8; 32]>,
    bearer: Option<[u8; 32]>,
}

impl Credentials {
    pub fn read(req: &Request) -> Self {
        let skip = matches!(req.uri().path(), "/auth/session" | "/auth/sign-in" | "/signin");
        let cookie = cookie(req.headers(), COOKIE).filter(|_| !skip).map(|id| Sha256::digest(id).into());
        let bearer = krnl_api::cloud_device::bearer(req.headers()).and_then(|token| {
            let id = token.strip_prefix("krnls1.")?.split('.').next()?;
            hex::decode(id).ok()?.try_into().ok()
        });
        Self { cookie, bearer }
    }

    pub fn cookie_digest(&self) -> Option<[u8; 32]> {
        self.cookie
    }

    // None rejects a stale credential. An anonymous request may still reach public pages.
    pub fn check(&self, c: &Connection, target: &Target, at: i64) -> Result<Option<Option<Actor>>> {
        let mut actor = None;
        for digest in [self.cookie, self.bearer].into_iter().flatten() {
            let found = c
                .query_row(
                    "SELECT account,revision FROM cloud_browsers WHERE digest=? AND workspace=? AND expires>?",
                    params![digest, target.id, at],
                    |r| Ok(Actor { account: r.get(0)?, revision: r.get(1)? }),
                )
                .optional()?;
            // The core keeps its sessions until this gateway says otherwise.
            let Some(found) = found else { return Ok(None) };
            if revision(c, &target.id, &found.account, at)? != Some(found.revision) {
                return Ok(None);
            }
            if self.cookie.is_some_and(|cookie| cookie != digest) {
                return Ok(None);
            }
            actor = Some(found);
        }
        Ok(Some(actor))
    }
}

/// The session has ended. A page goes to sign in and comes back; anything else is told.
pub(super) fn refused(page: Option<&str>) -> Response {
    let answer = match page {
        Some(page) => {
            let back = url::form_urlencoded::Serializer::new(String::new()).append_pair("return", page).finish();
            Redirect::to(&format!("/auth/sign-in?{back}")).into_response()
        }
        None => (StatusCode::UNAUTHORIZED, "Sign in again from KRNL Cloud.").into_response(),
    };
    let ended = [
        (header::SET_COOKIE, "__Host-krnl_session=; Path=/; Secure; HttpOnly; Max-Age=0"),
        (header::CACHE_CONTROL, "no-store"),
    ];
    (ended, answer).into_response()
}
