//! The owner's own page for one workspace's data: export it, or delete it. Both act through the JSON
//! endpoints in `export` and `removal`, which keep every check (CSRF, origin, a fresh sign-in, the typed
//! slug). The page only gives them buttons, with a script, so the endpoints stay JSON.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};

use crate::{db, db_result, escape_html, now, session_digest, Dashboard, HttpResult};

const SCRIPT: &str = include_str!("manage.js");

/// Whether the workspace has been through checkout and is not being deleted: the states the delete
/// endpoint acts on. An unpaid reservation has no assigned slug yet, so neither button could work.
fn manageable(workspace: &db::Workspace) -> bool {
    workspace.slug.is_some()
        && matches!(workspace.status.as_str(), "provisioning" | "ready" | "needs_attention" | "suspended" | "active")
}

pub(crate) fn link(workspace: &db::Workspace) -> String {
    if manageable(workspace) {
        format!(r#" <a href="/workspaces/{}/manage">Export or delete</a>"#, crate::ui::attr(&workspace.id))
    } else {
        String::new()
    }
}

pub(crate) async fn page_for(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> HttpResult<Response> {
    let digest = match session_digest(&state, &headers) {
        Ok(digest) => digest,
        Err(StatusCode::UNAUTHORIZED) => return Ok(Redirect::to("/login").into_response()),
        Err(status) => return Err(status),
    };
    let owner = match state.account(digest).await {
        Ok(owner) => owner,
        Err(StatusCode::UNAUTHORIZED) => return Ok(Redirect::to("/login").into_response()),
        Err(status) => return Err(status),
    };
    let workspace = db_result(state.db.run(move |conn| db::workspace_status(conn, &owner, &id, now())).await)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let Some(slug) = workspace.slug.as_deref().filter(|_| manageable(&workspace)) else {
        return Err(StatusCode::NOT_FOUND);
    };
    let slug = escape_html(slug);
    let csrf = state.csrf_token(&digest);
    let view = crate::ui::sheet(
        &workspace.display_name,
        &format!(
            r#"
{retention}
<div id="manage" data-workspace="{id}" data-csrf="{csrf}">
<section><h2>Export</h2>
<p>An export is an encrypted copy of your workspace, including files. Download it within 24 hours of requesting it.
Keep the unlock key. You need it to open the export.</p>
<p><button type="button" id="export">Export this workspace</button></p>
<div id="export-status" role="status"></div>
</section><section><h2>Delete</h2>
<p><strong>Deleting cannot be undone.</strong> This closes the workspace immediately and starts deleting its data. It also
cancels any export in progress and disables all export download links. Encrypted backups may remain temporarily. Download what you need first.</p>
<form id="delete">
<p id="confirm">You may need to sign in again. Type this address to confirm.<br><code>{slug}</code></p>
<label for="confirm-slug">Address</label>
<input id="confirm-slug" name="confirm_slug" autocomplete="off" required aria-describedby="confirm delete-status">
<button type="submit">Delete this workspace</button></form>
<div id="delete-status" role="status"></div></section>
</div>
<noscript><p>Turn on JavaScript to export or delete this workspace.</p></noscript>
<script src="/workspace-manage.js" defer></script>"#,
            id = crate::ui::attr(&workspace.id),
            retention = crate::ui::retention_notice(&workspace),
        ),
    );
    let csp = HeaderValue::from_static(
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; connect-src 'self'",
    );
    Ok(([(header::CONTENT_SECURITY_POLICY, csp)], view).into_response())
}

pub(crate) async fn script() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], SCRIPT)
}
