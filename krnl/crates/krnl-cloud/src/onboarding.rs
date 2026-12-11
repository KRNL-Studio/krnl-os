//! The dashboard's "Getting started" list: what a new owner does, in order, from reserving a
//! workspace to opening it. Each step is ticked from the workspace's status, so nothing new is
//! stored. The list goes away once a workspace is ready.

use std::fmt::Write as _;

use crate::db::Workspace;
use crate::policy::TRIAL_DAYS;

/// Past checkout: the trial or a paid plan has started.
fn started(status: &str) -> bool {
    matches!(status, "provisioning" | "ready" | "needs_attention" | "suspended" | "active")
}

/// The list, or nothing once it is all done or there is nothing the owner can do yet.
pub(crate) fn section(workspaces: &[Workspace], may_reserve: bool) -> String {
    let live = |w: &&Workspace| !matches!(w.status.as_str(), "reservation_expired" | "deleting" | "deleted");
    let reserved = workspaces.iter().any(|w| live(&w));
    if !reserved && !may_reserve {
        return String::new();
    }
    let steps = [
        ("Choose a name and an address for your workspace in the form below.", reserved),
        (
            &*format!("Review checkout. Your first workspace starts with a {TRIAL_DAYS}-day free trial."),
            workspaces.iter().any(|w| started(&w.status)),
        ),
        (
            "Wait while we set it up. Once it shows Ready, open it here, or in the KRNL OS desktop app choose \
             Add remote home, then Sign in to KRNL Cloud.",
            workspaces.iter().any(|w| w.status == "ready"),
        ),
    ];
    if steps.iter().all(|(_, done)| *done) {
        return String::new();
    }
    let next = steps.iter().position(|(_, done)| !done);
    let mut list = String::new();
    for (n, (text, done)) in steps.iter().enumerate() {
        let mark = if *done {
            "Done: "
        } else if Some(n) == next {
            "Next: "
        } else {
            ""
        };
        let current = if Some(n) == next { r#" aria-current="step""# } else { "" };
        write!(list, "<li{current}>{mark}{text}</li>").expect("writing to a string");
    }
    format!(
        r#"<section aria-labelledby="getting-started"><h2 id="getting-started">Getting started</h2><ol>{list}</ol></section>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace(status: &str) -> Workspace {
        Workspace {
            id: "id".into(),
            display_name: "Name".into(),
            slug: Some("slug".into()),
            plan: "solo".into(),
            seats: 1,
            region: "sin".into(),
            status: status.into(),
            reservation_expires_at: None,
            checkout_available: false,
            billing_portal_available: false,
        }
    }

    fn next(html: &str) -> &str {
        html.split_once(r#"aria-current="step">Next: "#).map(|(_, rest)| rest.split('<').next().unwrap()).unwrap_or("")
    }

    #[test]
    fn a_new_owner_starts_at_reserving() {
        let html = section(&[], true);
        assert!(next(&html).starts_with("Choose a name"), "{html}");
        assert!(html.contains("14-day free trial"));
        assert!(!html.contains("Done: "));
    }

    #[test]
    fn each_step_ticks_from_the_workspace_status() {
        let expired = section(&[workspace("reservation_expired")], true);
        assert!(next(&expired).starts_with("Choose a name"), "{expired}");
        let reserved = section(&[workspace("pending_checkout")], true);
        assert!(next(&reserved).starts_with("Review checkout"), "{reserved}");
        assert_eq!(reserved.matches("Done: ").count(), 1);
        let paid = section(&[workspace("provisioning")], true);
        assert!(next(&paid).starts_with("Wait while we set it up"), "{paid}");
        assert!(paid.contains("Sign in to KRNL Cloud"));
        // One ready workspace is enough, whatever the others are doing.
        assert_eq!(section(&[workspace("pending_checkout"), workspace("ready")], true), "");
    }

    #[test]
    fn it_goes_away_when_a_workspace_is_ready_or_nothing_can_be_done() {
        assert_eq!(section(&[workspace("ready")], false), "");
        // Invite-only and no invite: the dashboard says so instead.
        assert_eq!(section(&[], false), "");
        // An owner who already has a workspace keeps the list even after their invite is used.
        assert!(next(&section(&[workspace("pending_checkout")], false)).starts_with("Review checkout"));
    }
}
