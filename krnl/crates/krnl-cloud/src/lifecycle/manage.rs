//! The owner's own page for one workspace's data: export it, or delete it. Both act through the JSON
//! endpoints in `export` and `removal`, which keep every check (CSRF, origin, a fresh sign-in, the typed
//! slug). The page only gives them buttons, with a script, so the endpoints stay JSON.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};

use crate::{db, db_result, escape_html, now, page, session_digest, Dashboard, HttpResult};

const SCRIPT: &str = include_str!("manage.js");

/// Whether the workspace has been through checkout and is not being deleted: the states the delete
/// endpoint acts on. An unpaid reservation has no assigned slug yet, so neither button could work.
fn manageable(workspace: &db::Workspace) -> bool {
    workspace.slug.is_some()
        && matches!(workspace.status.as_str(), "provisioning" | "ready" | "needs_attention" | "suspended" | "active")
}

pub(crate) fn link(workspace: &db::Workspace) -> String {
    if manageable(workspace) {
        format!(r#" <a href="/workspaces/{}/manage">Export or delete</a>"#, workspace.id)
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
    let name = escape_html(&workspace.display_name);
    let slug = escape_html(slug);
    let csrf = state.csrf_token(&digest);
    let view = page(&format!(
        r#"<h1>{name}</h1>
<div id="manage" data-workspace="{id}" data-csrf="{csrf}">
<h2>Export</h2>
<p>An export is an encrypted copy of the whole workspace, files included. It can be downloaded for a day. Keep
the unlock key shown with it: the export cannot be opened without it.</p>
<p><button type="button" id="export">Export this workspace</button></p>
<div id="export-status" role="status"></div>
<h2>Delete</h2>
<p><strong>Deleting cannot be undone.</strong> It closes the workspace at once and removes its data. It also
cancels any export still being made, and stops every export's download link working, so download what you need
first. You may be asked to sign in again. Type the workspace's address, <code>{slug}</code>, to confirm.</p>
<form id="delete"><p><label>Address <input name="confirm_slug" autocomplete="off" required></label>
<button type="submit">Delete this workspace</button></p></form>
<div id="delete-status" role="status"></div>
</div>
<noscript><p>Turn on JavaScript to export or delete this workspace.</p></noscript>
<p><a href="/">Back to your workspaces</a></p>
<script src="/workspace-manage.js" defer></script>"#,
        id = workspace.id,
    ));
    let csp = HeaderValue::from_static(
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; connect-src 'self'",
    );
    Ok(([(header::CONTENT_SECURITY_POLICY, csp)], view).into_response())
}

pub(crate) async fn script() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], SCRIPT)
}
