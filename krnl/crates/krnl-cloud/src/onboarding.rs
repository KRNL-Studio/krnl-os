//! The dashboard's "Getting started" list: what a new owner does, in order, from reserving a
//! workspace to opening it. Each step is ticked from the workspace's status, so nothing new is
//! stored. The list goes away once a workspace is ready, and is not for an owner whose workspace has
//! been suspended or for someone who joined a workspace: they are past getting started.

use std::fmt::Write as _;

use crate::billing::trial::TrialOffer;
use crate::db::Workspace;
use crate::{gateway, policy, ui};

/// The guide must offer the same checkout action as the workspace card.
pub(crate) fn section(workspaces: &[Workspace], may_reserve: bool, trial: TrialOffer, billing: bool) -> String {
    let owned = || workspaces.iter().filter(|w| w.owned);
    let has = |status| owned().any(|w| w.status == status);
    let reserved = owned().any(|w| !matches!(w.status.as_str(), "reservation_expired" | "deleting" | "deleted"));
    let joined = workspaces.iter().any(|w| !w.owned);
    if (!reserved && (!may_reserve || joined)) || has("ready") || has("suspended") {
        return String::new();
    }
    let started = has("provisioning") || has("active") || has("needs_attention");
    let checkout = if reserved && !started && !owned().any(|w| ui::can_checkout(w, billing)) {
        "Checkout is unavailable. Choose Refresh status to check again later.".to_owned()
    } else if owned().any(|w| w.comp.is_some()) || (!reserved && matches!(trial, TrialOffer::Granted(..))) {
        "Review checkout to start your free workspace. No card required.".to_owned()
    } else if trial == TrialOffer::Card {
        format!("Review checkout. Eligible customers get a {}-day free trial. A card is required.", policy::TRIAL_DAYS)
    } else {
        "Review checkout.".to_owned()
    };
    let open = if owned().any(gateway::can_open) {
        "Open your workspace here."
    } else if has("needs_attention") {
        "Contact support about the workspace that needs review."
    } else {
        "Wait while we set it up. When it shows Ready, open your workspace here."
    };
    let trial_start =
        format!("Name your workspace and start your {}-day free trial. No card is needed.", policy::TRIAL_DAYS);
    let steps = if owned().any(|w| w.seat) {
        vec![("Choose an address for your Personal space.", true), (open, false)]
    } else if owned().any(|w| w.trial_ends_at.is_some()) || (!reserved && trial == TrialOffer::Open) {
        vec![(trial_start.as_str(), started), (open, false)]
    } else {
        vec![("Name your workspace and choose its address.", reserved), (checkout.as_str(), started), (open, false)]
    };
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
        r#"<section class="guide" aria-labelledby="getting-started"><h2 id="getting-started">Getting started</h2><ol>{list}</ol>
<details><summary>Open in the desktop app</summary>
<p>In KRNL OS, choose <strong>Add a remote home</strong>. Select KRNL Cloud, then choose <strong>Sign in to KRNL Cloud</strong>.</p>
</details></section>"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace(status: &str) -> Workspace {
        Workspace {
            owned: true,
            id: "id".into(),
            display_name: "Name".into(),
            slug: Some("slug".into()),
            plan: "solo".into(),
            seats: 1,
            region: "sin".into(),
            status: status.into(),
            reservation_expires_at: None,
            checkout_available: status == "pending_checkout",
            billing_portal_available: false,
            retention_deadline: None,
            comp: None,
            trial_ends_at: None,
            trial_ended: false,
            seat: false,
            seat_ends_at: None,
        }
    }

    fn section(workspaces: &[Workspace], may_reserve: bool) -> String {
        super::section(workspaces, may_reserve, TrialOffer::Card, true)
    }

    #[test]
    fn unavailable_checkout_offers_the_action_on_the_card() {
        let mut pending = workspace("pending_checkout");
        for billing in [false, true] {
            pending.checkout_available = !billing;
            let html = super::section(std::slice::from_ref(&pending), true, TrialOffer::Card, billing);
            assert!(next(&html).contains("Refresh status"));
            assert!(!html.contains("Review checkout"));
        }
    }

    fn next(html: &str) -> &str {
        html.split_once(r#"aria-current="step">Next: "#).map(|(_, rest)| rest.split('<').next().unwrap()).unwrap_or("")
    }

    #[test]
    fn joining_a_workspace_is_getting_started_and_leaves_the_owners_checkout_alone() {
        for status in ["ready", "suspended"] {
            let mut joined = workspace(status);
            joined.owned = false;
            joined.plan = "team".into();
            joined.seats = 2;
            joined.id = "joined".into();
            let only = std::slice::from_ref(&joined);
            assert!(section(only, true).is_empty() && section(only, false).is_empty());
            let html = section(&[workspace("pending_checkout"), joined], false);
            assert!(next(&html).starts_with("Review checkout"), "{html}");
        }
    }

    #[test]
    fn a_new_owner_starts_at_reserving() {
        let html = section(&[], true);
        assert!(next(&html).starts_with("Name your workspace"), "{html}");
        assert!(html.contains("Eligible customers get a 14-day free trial."));
        assert!(!html.contains("Done: "));
    }

    #[test]
    fn a_trial_with_no_card_has_no_checkout_step() {
        let new = super::section(&[], true, TrialOffer::Open, true);
        assert_eq!(next(&new), "Name your workspace and start your 14-day free trial. No card is needed.");
        let mut running = workspace("provisioning");
        running.trial_ends_at = Some(1);
        running.checkout_available = true;
        // Its owner has no second trial on offer, and the switch may have moved back.
        for offer in [TrialOffer::Used, TrialOffer::None] {
            let html = super::section(std::slice::from_ref(&running), true, offer, true);
            assert!(next(&html).starts_with("Wait while we set it up"), "{html}");
            assert!(!html.contains("heckout"), "{html}");
        }
        for offer in [TrialOffer::Full(None), TrialOffer::Used] {
            let html = super::section(&[], true, offer, true);
            assert!(html.contains("Review checkout.") && !html.contains("trial"), "{html}");
        }
    }

    #[test]
    fn each_step_ticks_from_the_workspace_status() {
        let expired = section(&[workspace("reservation_expired")], true);
        assert!(next(&expired).starts_with("Name your workspace"), "{expired}");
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
        // An owner whose workspace was suspended is past getting started, and is not told to wait.
        assert_eq!(section(&[workspace("suspended")], true), "");
        assert_eq!(section(&[workspace("suspended"), workspace("pending_checkout")], true), "");
    }

    #[test]
    fn the_trial_is_promised_only_while_the_owner_still_has_it() {
        let html = section(&[], true);
        assert!(html.contains("14-day free trial"), "{html}");
        // Checkout started once already, then the reservation lapsed: the next checkout has no trial.
        let html = super::section(&[workspace("reservation_expired")], true, TrialOffer::None, true);
        assert!(next(&html).starts_with("Name your workspace"), "{html}");
        assert!(html.contains("Review checkout.") && !html.contains("free trial"), "{html}");
    }

    #[test]
    fn deletion_history_does_not_determine_progress() {
        for status in ["deleting", "deleted"] {
            let history = section(&[workspace(status)], true);
            assert!(next(&history).starts_with("Name your workspace"));
            assert!(section(&[workspace(status)], false).is_empty());
            let pending = section(&[workspace(status), workspace("pending_checkout")], false);
            assert!(next(&pending).starts_with("Review checkout"));
        }
        for status in ["active", "needs_attention"] {
            let html = super::section(&[workspace(status)], false, TrialOffer::None, true);
            assert_eq!(html.matches("Done: ").count(), 2);
            assert!(!next(&html).is_empty());
        }
    }
}
