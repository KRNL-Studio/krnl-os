//! Self-service changes use the authenticated admission, never a supplied person id.
use super::*;
use krnl_store::rusqlite::Transaction;

const GRACE: i64 = 7 * 86400;

pub(super) fn request(tx: Transaction<'_>, target: &Target, actor: &Actor, action: Change, at: i64) -> Result<Effect> {
    let ws = &target.id;
    if gateway::routed(&tx, ws)?.as_ref() != Some(target)
        || revision(&tx, ws, &actor.account, at)? != Some(actor.revision)
    {
        return Ok(Effect::Refused(DENIED));
    }
    if actor.revision == 0 {
        return Ok(Effect::Refused("You own this workspace. Use Export or delete on the KRNL Cloud dashboard."));
    }
    let (id, email, deadline): (String, String, Option<i64>) = tx.query_row(
        "SELECT p.id,coalesce(a.verified_email,p.email),p.deletion_at FROM cloud_people p JOIN accounts a ON a.id=p.account
         WHERE workspace=? AND account=? AND member IS NOT NULL",
        params![ws, actor.account],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let (event, next, removing) = match action {
        Change::Leave {} if deadline.is_none() => ("team.left", None, true),
        Change::Delete { confirm, session: Some(session) } if deadline.is_none() => {
            if !email.eq_ignore_ascii_case(confirm.trim()) {
                return Ok(Effect::Refused("Type your email address exactly as it is shown."));
            }
            // Consume the proof in the same write as the deadline. A second
            // browser and another grant for this person have different bindings.
            let proof: Option<i64> = tx
                .query_row(
                    "SELECT authenticated_at FROM cloud_account_checks
                 WHERE admission=? AND revision=? AND session=? AND expires_at>?",
                    params![id, actor.revision, session, at],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            if require_fresh_sign_in(proof, at, FRESH).is_err() {
                let check = Uuid::new_v4().to_string();
                tx.execute("DELETE FROM cloud_account_checks WHERE expires_at<=?", [at])?;
                tx.execute(
                    "INSERT OR REPLACE INTO cloud_account_checks(id,admission,revision,session,expires_at)
                     VALUES(?,?,?,?,?)",
                    params![check, id, actor.revision, session, at + FLOW_SECS as i64],
                )?;
                tx.commit()?;
                return Ok(Effect::Reauth(check));
            }
            tx.execute("DELETE FROM cloud_account_checks WHERE admission=?", [&id])?;
            ("team.deletion_requested", Some(at + GRACE), false)
        }
        Change::Cancel {} if deadline.is_some_and(|end| at < end) => ("team.deletion_cancelled", None, false),
        _ => return Ok(Effect::Refused(DENIED)),
    };
    db::audit(&tx, &actor.account, Some(ws), event, at)?;
    // Keep the sign-in for the cancellation screen. The core uses the newer
    // audit sequence even when the browser's admission revision stays the same.
    tx.execute(
        "UPDATE cloud_people SET pending_core=?1,deletion_at=?2,
        state=CASE WHEN ?3 THEN 'removing' ELSE state END,
        revision=CASE WHEN ?3 THEN ?1 ELSE revision END WHERE id=?4",
        params![tx.last_insert_rowid(), next, removing, id],
    )?;
    tx.commit()?;
    Ok(Effect::Apply { id, account: actor.account.clone() })
}

/// Claim the deadline under the same write lock as cancellation. Even a person
/// removed during the grace period keeps the original deadline.
pub(super) fn expire(c: &mut Connection, id: &str, at: i64) -> Result<()> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let due: Option<(String, String)> = tx
        .query_row(
            "SELECT account,workspace FROM cloud_people WHERE id=? AND deletion_at<=? AND deletion_at>0",
            params![id, at],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((account, ws)) = due {
        db::audit(&tx, &account, Some(&ws), "team.account_deleted", at)?;
        tx.execute(
            "UPDATE cloud_people SET state='removing',revision=?1,pending_core=?1,deletion_at=0 WHERE id=?2",
            params![tx.last_insert_rowid(), id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// A dashboard sign-in can still cancel after the owner ends access.
pub(crate) fn forms(c: &Connection, account: &str, at: i64, csrf: &str) -> Result<String> {
    let mut stmt = c.prepare(
        "SELECT p.id,p.deletion_at,w.display_name,p.state='removing'
        FROM cloud_people p JOIN workspaces w ON w.id=p.workspace
        WHERE p.account=? AND p.deletion_at>? AND w.access_state NOT IN ('deleting','deleted')
        ORDER BY p.deletion_at,p.id",
    )?;
    let mut rows = stmt.query(params![account, at])?;
    let mut out = String::new();
    while let Some(r) = rows.next()? {
        let id = ui::attr(&r.get::<_, String>(0)?);
        let deadline: i64 = r.get(1)?;
        let workspace: String = r.get(2)?;
        let name = escape_html(&workspace);
        let note = if r.get::<_, bool>(3)? { " Keeping it will not restore workspace access." } else { "" };
        let instant = jiff::Timestamp::from_second(deadline)?;
        let day = instant.strftime("%d %B %Y at %H:%M UTC");
        write!(
            out,
            r#"<section class="account-deletion">
<div><h2>Account deletion scheduled in {name}</h2>
<p>Your account and History in this workspace will be deleted on <time datetime="{instant}">{day}</time>.{note}</p></div>
<form action="/keep-account" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
<input type="hidden" name="admission" value="{id}">
<input type="hidden" name="deadline" value="{deadline}">
<button type="submit" aria-label="Keep my account in {}">Keep my account</button></form></section>"#,
            ui::attr(&workspace)
        )?;
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Keep {
    csrf_token: String,
    admission: String,
    deadline: i64,
}

pub(crate) async fn keep(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Form(form): Form<Keep>,
) -> HttpResult<Redirect> {
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    let account = state.account(digest).await?;
    let key = form.admission.clone();
    let changed = db_result(
        state
            .db
            .run(move |c| {
                let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let at = now();
                let ws: Option<String> = tx.query_row(
                    "SELECT workspace FROM cloud_people WHERE id=? AND account=? AND deletion_at=? AND deletion_at>?",
                    params![key, account, form.deadline, at],
                    |r| r.get(0),
                ).optional()?;
                let Some(ws) = ws else { return Ok(false) };
                db::audit(&tx, &account, Some(&ws), "team.deletion_cancelled", at)?;
                // An ended admission stays ended. Clear the lock as part of removal.
                tx.execute(
                    "UPDATE cloud_people SET deletion_at=NULL,pending_core=?1,
                     revision=CASE WHEN state='removing' THEN ?1 ELSE revision END WHERE id=?2",
                    params![tx.last_insert_rowid(), key],
                )?;
                tx.commit()?;
                Ok(true)
            })
            .await,
    )?;
    if !changed {
        return Err(StatusCode::CONFLICT);
    }
    // The worker will retry if the workspace is offline.
    let _ = sync::reconcile(&state, form.admission).await;
    Ok(Redirect::to("/"))
}

const FRESH: Duration = Duration::from_secs(600);

#[derive(Deserialize)]
pub(crate) struct Check {
    check: Uuid,
}

async fn workspace(state: &Dashboard, check: Uuid) -> HttpResult<String> {
    db_result(
        state
            .db
            .run(move |c| {
                Ok(c.query_row(
                    "SELECT w.display_name FROM cloud_account_checks k JOIN cloud_people p ON p.id=k.admission
             JOIN workspaces w ON w.id=p.workspace WHERE k.id=? AND k.revision=p.revision
             AND k.authenticated_at IS NULL AND k.expires_at>? AND p.state='active'",
                    params![check.to_string(), now()],
                    |r| r.get(0),
                )
                .optional()?)
            })
            .await,
    )?
    .ok_or(StatusCode::NOT_FOUND)
}

// A desktop browser need not have a dashboard session. A forwarded link
// must explain which action the sign-in would authorise before starting it.
pub(crate) async fn explain(
    State(state): State<Arc<Dashboard>>,
    Query(Check { check }): Query<Check>,
) -> HttpResult<Html<String>> {
    let name = workspace(&state, check).await?;
    Ok(page(
        &format!("Sign in again for {name}"),
        &format!(
            r#"<p>Only continue if you chose <strong>Delete account</strong> in Settings in this workspace.</p>
<p>Signing in lets you request deletion from that window for the next 10 minutes.</p>
<form action="/reauth" method="post">
<input type="hidden" name="check" value="{check}">
<button type="submit">Sign in again</button></form>"#
        ),
    ))
}

pub(crate) async fn begin(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Form(Check { check }): Form<Check>,
) -> HttpResult<Response> {
    if !headers.contains_key(header::ORIGIN) || !request_origin_allowed(&headers, |origin| origin == state.origin) {
        return Err(StatusCode::FORBIDDEN);
    }
    workspace(&state, check).await?;
    let (url, cookie) = start_sign_in(&state, false, None, true, None, Some(check.to_string())).await?;
    let mut response = provider_page(&url, "Sign in again");
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(response)
}

pub(crate) async fn verified(
    state: &Dashboard,
    check: String,
    subject: String,
    authenticated_at: Option<i64>,
) -> HttpResult<Response> {
    let at = now();
    require_fresh_sign_in(authenticated_at, at, FRESH)?;
    let changed = db_result(
        state
            .db
            .run(move |c| {
                Ok(c.execute(
                    "UPDATE cloud_account_checks SET authenticated_at=?1, expires_at=?1+600
             WHERE id=?2 AND expires_at>?3 AND authenticated_at IS NULL AND EXISTS (
                 SELECT 1 FROM cloud_people p JOIN accounts a ON p.account=a.id
                 WHERE p.id=cloud_account_checks.admission AND p.revision=cloud_account_checks.revision
                 AND p.state='active' AND p.deletion_at IS NULL AND a.workos_subject=?4)",
                    params![authenticated_at, check, at, subject],
                )?)
            })
            .await,
    )?;
    if changed != 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(page(
        "Sign-in confirmed",
        "<p>Close this tab and return to Settings. Choose <strong>Delete account</strong> again to start the 7 days.</p>
        <p>Nothing has been deleted.</p>",
    )
    .into_response())
}
