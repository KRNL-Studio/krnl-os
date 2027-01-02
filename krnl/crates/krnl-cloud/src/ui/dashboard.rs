use std::fmt::Write as _;

use axum::http::header;

use crate::billing::trial::TrialOffer;
use crate::db::{Plan, Workspace};
use crate::{billing, escape_html, gateway, lifecycle, policy, Dashboard, WorkspaceRequest};

use super::attr;

pub(crate) fn can_checkout(workspace: &Workspace, billing: bool) -> bool {
    billing && workspace.checkout_available
}

pub(crate) fn cards(state: &Dashboard, workspaces: &[Workspace], csrf: &str, now: i64) -> String {
    let mut list = String::new();
    for workspace in workspaces {
        let body = workspace_body(state, workspace, csrf, now, false);
        write!(list, r#"<li><div class="workspace">{body}</div></li>"#).expect("writing to a string");
    }
    format!(r#"<ul class="workspaces">{list}</ul>"#)
}

pub(crate) fn status_page(
    state: &Dashboard,
    workspace: &Workspace,
    csrf: &str,
    now: i64,
) -> axum::response::Html<String> {
    let body = workspace_body(state, workspace, csrf, now, true);
    let (watched, script) = if gateway::waiting(workspace) {
        (
            format!(r#" id="workspace-status" data-status="{}""#, attr(&workspace.status)),
            r#"<script src="/workspace-status.js" defer></script>"#,
        )
    } else {
        Default::default()
    };
    // A screen reader says the title when the page loads, so it says the new status once.
    let title = format!("{}: {}", badge(workspace).0, workspace.display_name);
    super::titled_sheet(
        &title,
        &workspace.display_name,
        &format!(r#"<div class="workspace"{watched}>{body}</div>{script}"#),
    )
}

pub(crate) fn status_path(id: &str) -> String {
    format!("/workspaces/{id}/status")
}

pub(crate) async fn status_script() -> impl axum::response::IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], include_str!("workspace-status.js"))
}

fn next_step(workspace: &Workspace, billing: bool) -> &'static str {
    match workspace.status.as_str() {
        "pending_checkout" if !billing => "Checkout is unavailable. Refresh the status later.",
        "pending_checkout" if workspace.comp.is_some() => {
            "Review checkout to start your free workspace. No card required."
        }
        "pending_checkout" => {
            "If you have just paid, wait a moment and this page will change. If not, review checkout to start your \
             workspace, or cancel to release the address."
        }
        "reservation_expired" => "The address has been released. You can make a new reservation.",
        "ready" | "active" if gateway::can_open(workspace) => "You can open your workspace now.",
        "provisioning" | "active" => {
            "We’re setting up your workspace. <span id=\"automatic-update\" hidden>This page updates automatically. </span>\
             When it’s ready, choose <strong>Open workspace</strong>."
        }
        "suspended" if workspace.trial_ended && can_checkout(workspace, billing) => {
            "Choose a plan to open your workspace again."
        }
        "suspended" if can_checkout(workspace, billing) => "Review checkout to restart your workspace.",
        "needs_attention" | "suspended" => "Contact support for help with your workspace.",
        "deleting" => "We’re deleting your workspace. Refresh the status to check progress.",
        "deleted" => "This workspace is no longer available.",
        _ => "",
    }
}

/// The status in words, and its colour.
fn badge(workspace: &Workspace) -> (&str, &'static str) {
    match workspace.status.as_str() {
        "provisioning" => ("Provisioning", "info"),
        "ready" => ("Ready", "success"),
        "active" => ("Active", "success"),
        "needs_attention" => ("Needs review", "warning"),
        "pending_checkout" => ("Pending checkout", "warning"),
        "reservation_expired" => ("Reservation expired", ""),
        "suspended" if workspace.trial_ended => ("Paused", "warning"),
        "suspended" => ("Suspended", "danger"),
        "deleting" => ("Deletion in progress", "danger"),
        "deleted" => ("Deleted", ""),
        other => (other, ""),
    }
}

fn workspace_body(state: &Dashboard, workspace: &Workspace, csrf: &str, now: i64, detail: bool) -> String {
    let name = escape_html(&workspace.display_name);
    let id = attr(&workspace.id);
    let address = workspace.slug.as_deref().map(|slug| escape_html(&state.gateway.host(slug)));
    let (status, tone) = badge(workspace);
    let plan = match workspace.plan.as_str() {
        "solo" => "Solo",
        "team" => "Team",
        other => other,
    };
    let trial_seats = workspace.trial_ends_at.map(|_| policy::TRIAL_TEAM_SEATS);
    let seats = trial_seats.map_or(workspace.seats, |most| workspace.seats.min(most));
    let unit = if seats == 1 { "seat" } else { "seats" };
    let mut primary = gateway::open_link(workspace);
    if !workspace.owned {
        return format!(
            r#"<div><div class="heading"><h2>{name}</h2><span class="badge {tone}">{}</span></div>
<div class="facts">{} · Joined</div></div>
<div class="actions"><div class="primary">{primary}</div></div>"#,
            escape_html(status),
            address.as_deref().unwrap_or_default(),
        );
    }
    let mut other = lifecycle::manage::link(workspace);
    let mut note = super::retention_notice(workspace);
    if workspace.status == "pending_checkout" && workspace.reservation_expires_at.is_some() {
        write!(
            other,
            r#"<form action="/workspaces/{id}/cancel-reservation" method="post">
<input type="hidden" name="csrf_token" value="{csrf}"><button type="submit">Cancel reservation</button></form>"#
        )
        .expect("writing to a string");
        if workspace.reservation_expires_at.is_some_and(|end| end <= now) {
            note.push_str("<p>The hour is up. Your open checkout is still holding this address.</p>");
        }
    }
    if let Some(term) = &workspace.comp {
        write!(note, "<p>{}</p>", term.description()).expect("writing to a string");
        if workspace.plan == "team" {
            note.push_str("<p>Seats are fixed. For changes, contact support@krnl.studio.</p>");
        }
    }
    if let Some(end) = workspace.trial_ends_at {
        let date = super::when(end);
        if end - now <= crate::email::TRIAL_NOTICE_SECS {
            write!(
                note,
                "<p><strong>Your free trial ends on {date}.</strong> The workspace pauses then. Choose a plan to keep it open. \
                 If you do not, we keep your data for {} days after it closes, then delete it.</p>",
                policy::SUSPENDED_DATA_RETENTION_DAYS
            )
        } else {
            write!(
                note,
                "<p>Free trial until {date}. The workspace then pauses until you choose a plan. If you choose one now, \
                 the first charge waits until the trial ends.</p>"
            )
        }
        .expect("writing to a string");
        if seats < workspace.seats {
            write!(note, "<p>The trial has {seats} seats. With a plan you have {}.</p>", workspace.seats)
                .expect("writing to a string");
        }
    }
    if let Some(end) = workspace.seat_ends_at {
        write!(
            note,
            "<p><strong>You no longer have the Team seat this space came with.</strong> It stays open until {} and \
             everything in it is yours. To keep it open after that, choose a plan. The first charge waits until \
             then. You can also export your data.</p>",
            super::when(end)
        )
        .expect("writing to a string");
    } else if workspace.seat && !workspace.trial_ended {
        note.push_str("<p>It comes with your Team seat, so there is nothing to pay.</p>");
    }
    if can_checkout(workspace, state.billing.is_some()) {
        let checkout = |label| format!(r#"<a href="/workspaces/{id}/checkout">{label}</a>"#);
        if workspace.trial_ends_at.is_some() || workspace.seat_ends_at.is_some() {
            other.push_str(&checkout("Choose a plan"));
        } else {
            primary = checkout(if workspace.trial_ended { "Choose a plan" } else { "Review checkout" });
        }
    }
    if state.billing.is_some() && workspace.billing_portal_available {
        let portal = billing::portal_form(&workspace.id, csrf);
        if primary.is_empty() && workspace.status == "suspended" {
            primary = portal;
        } else {
            other.push_str(&portal);
        }
    }
    // The status page of one that waits changes by itself.
    let watch = if gateway::waiting(workspace) { status_path(&id) } else { String::new() };
    let refresh = format!(r#"<a href="{watch}">Refresh status</a>"#);
    if detail && primary.is_empty() && matches!(workspace.status.as_str(), "provisioning" | "active") {
        other.push_str(&refresh);
    } else if primary.is_empty() {
        primary = match workspace.status.as_str() {
            "needs_attention" | "suspended" => r#"<a href="mailto:support@krnl.studio">Contact support</a>"#,
            "provisioning" | "active" | "pending_checkout" | "deleting" => &refresh,
            _ => "",
        }
        .into();
    } else if detail && workspace.status == "pending_checkout" {
        other.push_str(&refresh);
    }
    let heading = if detail {
        write!(note, "<p>{}</p>", next_step(workspace, state.billing.is_some())).expect("writing to a string");
        String::new()
    } else {
        format!(r#"<h2><a href="{}">{name}</a></h2>"#, status_path(&id))
    };
    format!(
        r#"<div><div class="heading">{heading}<span class="badge {tone}">{}</span></div>
<div class="facts">{}{}{} · {seats} {unit}</div>{note}</div>
<div class="actions">{other}<div class="primary">{primary}</div></div>"#,
        escape_html(status),
        address.as_deref().unwrap_or_default(),
        if address.is_some() { " · " } else { "" },
        escape_html(plan),
    )
}

pub(crate) enum FieldError {
    Name,
    Slug,
    Taken,
    Seats,
}

impl FieldError {
    fn address(&self) -> &'static str {
        match self {
            Self::Taken => "That address is taken. Choose another.",
            _ => "Choose a different address. Start and end with a letter or number. Some addresses are reserved.",
        }
    }
}

fn invalid(error: &str) -> &'static str {
    if error.is_empty() {
        ""
    } else {
        r#" aria-invalid="true" autofocus"#
    }
}

/// Where a workspace will be. `id` keeps two forms on one page apart.
fn address(id: &str, example: &str, slug: &str, error: &str, domain: &str) -> String {
    format!(
        r#"<div><label for="{id}"><span id="{id}-title">Address</span>
<span class="address"><input id="{id}" aria-labelledby="{id}-title" name="slug" required minlength="3" maxlength="40" placeholder="{example}" value="{slug}" autocapitalize="none" spellcheck="false" aria-describedby="{id}-error {id}-domain {id}-help"{invalid}><span id="{id}-domain">.{domain}</span></span></label>
<p id="{id}-error" role="alert">{error}</p>
<p class="hint" id="{id}-help">Use 3 to 40 letters, numbers or hyphens.</p></div>"#,
        slug = attr(slug),
        invalid = invalid(error),
        domain = escape_html(domain),
    )
}

/// Open the Personal space that comes with a Team seat. It is named in the app.
pub(crate) fn personal_space(domain: &str, csrf: &str, retry: Option<(&str, FieldError)>) -> String {
    let (terms, privacy) = super::checkout_versions();
    let (slug, error) = retry.as_ref().map_or(("", ""), |(slug, error)| (*slug, error.address()));
    format!(
        r#"<p>Your Team seat comes with a space of your own. Only you can see what is in it, and there is nothing to pay.
If you leave the team, it stays open for {days} days while you choose a plan or export your data.</p>
<form class="reservation" action="/workspaces" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
<input type="hidden" name="terms_version" value="{terms}">
<input type="hidden" name="privacy_version" value="{privacy}">
<input type="hidden" name="display_name" value="Personal">
<input type="hidden" name="plan" value="solo"><input type="hidden" name="seats" value="{seats}">
<div class="fields">{address}</div>
<div class="submit"><span>By opening it you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy Policy</a>.</span>
<button type="submit" name="start" value="seat">Open your Personal space</button></div></form>"#,
        days = policy::SEAT_SPACE_STAYS_DAYS,
        seats = policy::SOLO_SEATS,
        address = address("personal", "your-name", slug, error, domain),
    )
}

pub(super) fn price(cents: u32) -> String {
    if cents.is_multiple_of(100) {
        format!("${}", cents / 100)
    } else {
        format!("${}.{:02}", cents / 100, cents % 100)
    }
}

/// Where the form ends: what the workspace starts with, and the buttons.
fn submit(trial: TrialOffer) -> String {
    let days = policy::TRIAL_DAYS;
    let notice = match trial {
        TrialOffer::Open => {
            let (terms, privacy) = super::checkout_versions();
            return format!(
                r#"<input type="hidden" name="terms_version" value="{terms}">
<input type="hidden" name="privacy_version" value="{privacy}">
<div class="submit"><span>Free for {days} days, no card needed. The workspace then pauses until you choose a plan.
By starting you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy Policy</a>.</span>
<div class="choices"><button type="submit" name="start" value="trial">Start free trial</button>
<button type="submit" name="start" value="plan">Start with a plan</button></div></div>"#
            );
        }
        // Round up to the minute, so the page never names a time before the place opens.
        TrialOffer::Full(Some(at)) => format!(
            "All free trials are taken right now. The next one opens on {}. You can start with a plan now.",
            super::when((at + 59) / 60 * 60)
        ),
        TrialOffer::Full(None) => {
            "We are not starting new free trials right now. You can start with a plan now.".to_owned()
        }
        TrialOffer::Used => "You have had your free trial. A new workspace starts with a plan.".to_owned(),
        // The form opens with these words.
        TrialOffer::Granted(..) | TrialOffer::Card | TrialOffer::None => String::new(),
    };
    let notice = if notice.is_empty() { notice } else { format!(r#"<p role="status">{notice}</p>"#) };
    format!(
        r#"{notice}<div class="submit"><span>We hold your address for one hour.</span><button type="submit">Reserve workspace</button></div>"#
    )
}

pub(crate) fn reservation(
    domain: &str,
    csrf: &str,
    trial: TrialOffer,
    plan: Plan,
    retry: Option<(&WorkspaceRequest, Option<FieldError>)>,
) -> String {
    use policy::{SOLO_MONTHLY_USD_CENTS, TEAM_MINIMUM_SEATS, TEAM_MONTHLY_USD_CENTS_PER_SEAT};
    let cadence = super::TERMS.period();
    let included = super::TERMS.owner_inclusion();
    let seat_help = match (policy::AGENTS_COUNT_AS_SEATS, policy::GUESTS_COUNT_AS_SEATS) {
        (false, false) => "Agents and guests do not take seats.",
        (true, false) => "Agents take seats. Guests do not.",
        (false, true) => "Guests take seats. Agents do not.",
        (true, true) => "Agents and guests take seats.",
    };
    let mut name = String::new();
    let mut slug = String::new();
    let (plan, mut seats) = match trial {
        // Their free workspace is for one plan, so that is the one filled in.
        TrialOffer::Granted(granted, seats) if retry.is_none() => (granted, seats.max(TEAM_MINIMUM_SEATS)),
        _ => (plan, TEAM_MINIMUM_SEATS),
    };
    let (mut name_error, mut slug_error, mut seat_error) = ("", "", String::new());
    if let Some((fields, error)) = retry {
        name = attr(&fields.display_name);
        slug.clone_from(&fields.slug);
        seats = if fields.plan == Plan::Team { fields.seats } else { seats };
        match error {
            None => (),
            Some(FieldError::Name) => name_error = "Enter a name of up to 120 characters without control characters.",
            Some(error @ (FieldError::Slug | FieldError::Taken)) => slug_error = error.address(),
            Some(FieldError::Seats) => {
                seat_error = format!("Team needs at least {TEAM_MINIMUM_SEATS} seats.");
            }
        }
    }
    let waiting = match trial {
        TrialOffer::Granted(plan, seats) => {
            let plan = match plan {
                Plan::Solo => "Solo".to_owned(),
                Plan::Team => format!("Team with {seats} seats"),
            };
            format!(
                r#"<p role="status">You have a free workspace waiting. Keep the plan at {plan}, then review checkout. No card is needed.</p>
"#
            )
        }
        _ => String::new(),
    };
    let trial_help = if trial == TrialOffer::Open {
        format!(" A trial has up to {} seats. With a plan you get every seat.", policy::TRIAL_TEAM_SEATS)
    } else {
        String::new()
    };
    let (solo, team) = match plan {
        Plan::Solo => (" checked", ""),
        Plan::Team => ("", " checked"),
    };
    format!(
        r#"<form class="reservation" action="/workspaces" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
{waiting}<div class="fields">
<div><label for="display-name">Name</label>
<input id="display-name" name="display_name" required maxlength="120" placeholder="Studio" value="{name}" aria-describedby="name-error"{name_invalid}>
<p id="name-error" role="alert">{name_error}</p></div>
{address}
</div>
<fieldset><legend>Plan</legend><div class="plans">
<label><input type="radio" name="plan" value="solo"{solo}><strong>Solo</strong>
<span><b>{solo_price}</b> {cadence}</span><small>For one person</small></label>
<label><input type="radio" name="plan" value="team"{team}><strong>Team</strong>
<span><b>{team_price}</b> per seat {cadence}</span><small>From {TEAM_MINIMUM_SEATS} seats{included}</small></label>
</div><p class="hint">Prices are in USD before tax.</p></fieldset>
<div class="seats"><label for="seats">Seats</label>
<input id="seats" name="seats" type="number" min="{TEAM_MINIMUM_SEATS}" value="{seats}" required aria-describedby="seat-error seat-help"{seat_invalid}>
<p id="seat-error" role="alert">{seat_error}</p>
<p class="hint" id="seat-help">At least {TEAM_MINIMUM_SEATS} seats. {seat_help}{trial_help}</p></div>
{submit}
</form>"#,
        submit = submit(trial),
        address = address("slug", "studio", &slug, slug_error, domain),
        solo_price = price(SOLO_MONTHLY_USD_CENTS),
        team_price = price(TEAM_MONTHLY_USD_CENTS_PER_SEAT),
        name_invalid = invalid(name_error),
        seat_invalid = invalid(&seat_error),
    )
}
