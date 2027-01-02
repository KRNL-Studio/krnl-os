use super::*;
use base64::engine::general_purpose::STANDARD;
use sha2::{Digest, Sha256};

pub(crate) async fn check_page(response: Response, status: StatusCode, referrer: &str) -> String {
    assert_eq!(response.status(), status);
    let headers = response.headers();
    assert_eq!(headers[header::CONTENT_TYPE], "text/html; charset=utf-8");
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(headers[header::REFERRER_POLICY], referrer);
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    let csp = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned();
    for rule in ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'"] {
        assert!(csp.contains(rule));
    }
    assert!(!csp.contains("unsafe"));
    let html = read_body(response).await;
    check_shell(&html, &csp);
    html
}

/// The start of the SHA-256 of each part of the founder's name.
const FOUNDER: [&str; 2] = ["4320472dca0d474b", "0e8471cfa0858f96"];

/// The studio signs its pages. No page names the person behind it, or says where they are.
fn names_nobody(page: &str) {
    let text = page.to_lowercase();
    for said in ["sole propriet", "trading as", "postal address"] {
        assert!(!text.contains(said), "a page says {said:?}");
    }
    for word in text.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()) {
        let digest = Sha256::digest(word).iter().take(8).map(|b| format!("{b:02x}")).collect::<String>();
        assert!(!FOUNDER.contains(&digest.as_str()), "a page names the founder");
    }
}

pub(super) fn check_shell(html: &str, csp: &str) {
    assert!(html.starts_with("<!doctype html>"));
    assert!(html.contains(r#"<div class="brand">"#));
    assert!(html.contains("KRNL Cloud</div>"));
    assert_eq!(html.matches("<main>").count(), 1);
    assert_eq!(html.matches("<h1>").count(), 1);
    assert!(!html.contains(" style="));
    let footer = html.split_once("<footer>").expect("Cloud footer").1.split_once("</footer>").unwrap().0;
    let origin = if html.contains("<style>") { ORIGIN } else { "" };
    for path in ["pricing", "terms", "privacy", "refunds", "contact", "security", "dpa"] {
        assert!(footer.contains(&format!(r#"href="{origin}/{path}""#)), "{path}");
    }
    assert!(footer.contains("Refunds and cancelling"));
    assert!(footer.contains(r#"href="mailto:support@krnl.studio">support@krnl.studio</a>"#));
    // An email address and nothing else: no name, no town.
    let signed = r#"</nav><address><a href="mailto:support@krnl.studio">support@krnl.studio</a></address>"#;
    assert!(footer.ends_with(signed), "{footer}");
    names_nobody(html);
    if let Some((_, rest)) = html.split_once("<style>") {
        let (css, _) = rest.split_once("</style>").unwrap();
        assert_eq!(css, include_str!("cloud.css"));
        let digest = STANDARD.encode(Sha256::digest(css));
        assert!(csp.contains(&format!("style-src-elem 'sha256-{digest}'")));
        assert!(csp.contains("form-action 'none'"));
    } else {
        assert!(csp.contains("style-src-elem 'self'") && csp.contains("font-src 'self'"));
        assert_eq!(html.matches(r#"<link rel="stylesheet" href="/cloud.css">"#).count(), 1);
    }
}

#[tokio::test]
async fn the_invite_page_does_not_assume_the_link_is_for_sign_up() {
    let h = Harness::new();
    let html = check_page(h.request(get_request("/invite", None)).await, StatusCode::OK, "same-origin").await;
    assert!(html.contains("Opening your link"));
    assert!(!html.contains("sign-up"));
    assert!(html.contains(r#"<script src="/invite.js" defer>"#));
}

#[tokio::test]
async fn public_pages_and_browser_errors_share_the_shell() {
    let h = Harness::new();
    let sheet = h.request(get_request("/cloud.css", None)).await;
    assert_eq!(sheet.headers()[header::CACHE_CONTROL], "public, max-age=300");
    let mut denied = get_request("/cloud.css", None);
    *denied.method_mut() = Method::POST;
    let error = h.request(denied).await;
    assert_eq!(error.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(error.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(sheet.headers()[header::CONTENT_TYPE], "text/css; charset=utf-8");
    assert_eq!(sheet.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    let sheet = read_body(sheet).await;
    assert!(sheet.starts_with(include_str!("cloud.css")) && sheet.contains("@font-face"));
    let font = h.request(get_request("/geist.woff2", None)).await;
    assert_eq!(font.headers()[header::CONTENT_TYPE], "font/woff2");
    assert_eq!(font.headers()[header::CACHE_CONTROL], "public, max-age=604800");
    for (path, status, referrer) in [
        ("/", StatusCode::OK, "same-origin"),
        ("/invite", StatusCode::OK, "same-origin"),
        ("/auth/callback", StatusCode::BAD_REQUEST, "no-referrer"),
        ("/device/authorize", StatusCode::BAD_REQUEST, "same-origin"),
        ("/workspaces/missing/checkout", StatusCode::NOT_FOUND, "same-origin"),
    ] {
        let mut request = get_request(path, None);
        request.headers_mut().insert(header::ACCEPT, HeaderValue::from_static("text/html,application/xhtml+xml"));
        check_page(h.request(request).await, status, referrer).await;
    }
    let authorize = format!(
        "/device/authorize?redirect_uri=http://127.0.0.1:5555/callback&state={}&code_challenge={}&code_challenge_method=S256&device_name=%3Cscript%3E",
        random_token(), random_token()
    );
    let html = check_page(h.request(get_request(&authorize, None)).await, StatusCode::OK, "same-origin").await;
    assert!(html.contains("&lt;script&gt;") && !html.contains("<script>"));
}

#[tokio::test]
async fn dashboard_and_reservation_errors_escape_text_and_attribute_values() {
    let h = Harness::admitting(Admission::Open);
    let landing = check_page(h.request(get_request("/", None)).await, StatusCode::OK, "same-origin").await;
    assert!(
        landing.contains(&format!("Each workspace owner can qualify for one {}-day free trial.", policy::TRIAL_DAYS))
    );
    let owner = h.signin("user_owner").await;
    let home = || h.request(get_request("/", Some(&owner)));
    let empty = check_page(home().await, StatusCode::OK, "same-origin").await;
    assert!(empty.contains(EMAIL) && empty.contains(".krnlcloud.test"));
    assert!(empty.contains("$19") && empty.contains("$25"));
    let token = csrf(&empty);
    let space = create(&h, &owner, token, solo("<script>", "north-studio")).await;
    let html = check_page(home().await, StatusCode::OK, "same-origin").await;
    assert!(html.contains("&lt;script&gt;") && !html.contains("<script>"));
    assert!(html.contains("Pending checkout") && html.contains("north-studio.krnlcloud.test"));
    for (name, slug, seats, field, status) in [
        (" ", "studio", "1", "name", StatusCode::UNPROCESSABLE_ENTITY),
        ("<script>", "bad\"><script>", "1", "slug", StatusCode::UNPROCESSABLE_ENTITY),
        ("Studio", "north-studio", "1", "slug", StatusCode::CONFLICT),
        ("Studio", "studio", "1", "seat", StatusCode::UNPROCESSABLE_ENTITY),
    ] {
        let plan = if field == "seat" { "team" } else { "solo" };
        let fields = [("display_name", name), ("slug", slug), ("plan", plan), ("seats", seats)];
        let response = h.request(form_request("/workspaces", &owner, ORIGIN, Some(token), &fields)).await;
        let html = check_page(response, status, "same-origin").await;
        assert!(!html.contains("<script>"));
        assert!(html.contains(&format!(r#"aria-describedby="{field}-error"#)));
        assert!(html.contains(r#"aria-invalid="true" autofocus"#));
        assert_eq!(csrf(&html), token);
        if slug.starts_with("bad") {
            assert!(html.contains(r#"value="bad&quot;&gt;&lt;script&gt;""#));
        }
    }
    let id = space["id"].as_str().unwrap();
    h.conn()
        .execute("UPDATE workspaces SET slug = 'north-studio', access_state = 'active' WHERE id = ?1", [id])
        .unwrap();
    let manage = format!("/workspaces/{id}/manage");
    let html = check_page(h.request(get_request(&manage, Some(&owner))).await, StatusCode::OK, "same-origin").await;
    assert!(html.contains("<title>&lt;script&gt; · KRNL Cloud</title>"));
    assert!(html.contains("Download it within 24 hours of requesting it."));
    assert!(html.contains("This closes the workspace immediately and starts deleting its data."));
    // The script hides the whole form when deletion succeeds, including its instructions.
    let (_, delete) = html.split_once(r#"<form id="delete">"#).unwrap();
    let (form, after) = delete.split_once("</form>").unwrap();
    assert!(form.contains(r#"<p id="confirm">"#) && form.contains("<br><code>north-studio</code>"));
    assert!(after.contains(r#"id="delete-status" role="status""#));
    assert!(html.contains("<h1>&lt;script&gt;<i ") && !html.contains("<script>"));
}

#[tokio::test]
async fn solo_takes_one_seat_whatever_the_hidden_team_field_sends() {
    let h = Harness::admitting(Admission::Open);
    let owner = h.signin("user_owner").await;
    let page = h.dashboard(&owner).await;
    assert!(page.contains(r#"min="2" value="2""#), "Team starts with the fewest seats it can have");
    let fields = [("display_name", "Studio"), ("slug", "studio"), ("plan", "solo"), ("seats", "5")];
    let response = h.request(form_request("/workspaces", &owner, ORIGIN, Some(csrf(&page)), &fields)).await;
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert!(h.dashboard(&owner).await.contains("Solo · 1 seat"));
}

#[tokio::test]
async fn gateway_serves_styled_browser_errors_without_a_working_upstream() {
    let h = Harness::admitting(Admission::Open);
    let owner = h.signin("user_owner").await;
    let page = h.dashboard(&owner).await;
    let workspace = create(&h, &owner, csrf(&page), solo("Studio", "studio")).await;
    let id = workspace["id"].as_str().unwrap();
    let browser = || {
        let mut request = get_request("/", None);
        request.headers_mut().insert(header::HOST, HeaderValue::from_static("studio.krnlcloud.test"));
        request.headers_mut().insert(header::ACCEPT, HeaderValue::from_static("text/html"));
        request.extensions_mut().insert(axum::extract::ConnectInfo("127.0.0.1:9000".parse::<SocketAddr>().unwrap()));
        h.request(request)
    };
    check_page(browser().await, StatusCode::NOT_FOUND, "no-referrer").await;
    // A bound port without a listener may time out on macOS. Accept and close without a response.
    let upstream = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let db = h.conn();
    db.execute("UPDATE workspaces SET slug = 'studio', access_state = 'active' WHERE id = ?1", [id]).unwrap();
    db.execute(
        "INSERT INTO resources(workspace_id, upstream_addr) VALUES(?1, ?2)",
        params![id, upstream.local_addr().unwrap().to_string()],
    )
    .unwrap();
    let open = format!("/workspaces/{id}/open");
    check_page(h.request(get_request(&open, Some(&owner))).await, StatusCode::OK, "same-origin").await;
    let close = tokio::spawn(async move { drop(upstream.accept().await.unwrap()) });
    check_page(browser().await, StatusCode::BAD_GATEWAY, "no-referrer").await;
    close.await.unwrap();
}

#[test]
fn cards_give_each_lifecycle_state_a_readable_label_and_only_available_actions() {
    let h = Harness::new();
    for (status, label, opens, manages) in [
        ("pending_checkout", "Pending checkout", false, false),
        ("reservation_expired", "Reservation expired", false, false),
        ("provisioning", "Provisioning", false, true),
        ("active", "Active", true, true),
        ("ready", "Ready", true, true),
        ("suspended", "Suspended", false, true),
        ("needs_attention", "Needs review", false, true),
        ("deleting", "Deletion in progress", false, false),
        ("deleted", "Deleted", false, false),
    ] {
        let workspace = db::Workspace {
            id: "id".into(),
            display_name: "<script>".into(),
            slug: Some("studio".into()),
            plan: "solo".into(),
            seats: 1,
            region: "sin".into(),
            status: status.into(),
            reservation_expires_at: (status == "pending_checkout").then_some(AUTH_TIME),
            owned: true,
            checkout_available: false,
            billing_portal_available: false,
            retention_deadline: None,
            comp: None,
            trial_ends_at: None,
            trial_ended: false,
            seat: false,
            seat_ends_at: None,
        };
        let detail = ui::status_page(&h.state, &workspace, "", AUTH_TIME).0;
        let html = ui::cards(&h.state, &[workspace], "", AUTH_TIME);
        for page in [&html, &detail] {
            assert_eq!(page.contains("Cancel reservation"), status == "pending_checkout");
            assert_eq!(page.contains("open checkout is still holding"), status == "pending_checkout");
            assert!(page.contains(label) && page.contains("&lt;script&gt;"));
            assert_eq!(page.contains(">Open workspace</a>"), opens);
            assert_eq!(page.contains("Export or delete"), manages);
            assert!(!page.contains("Review checkout") && !page.contains("Manage billing"));
        }
    }
}

/// Dodo Payments does not take products that call themselves these things.
pub(crate) fn check_copy(html: &str, path: &str) {
    // The Terms forbid resale. The Privacy Policy identifies who keeps request logs.
    let mut html = html.to_owned();
    for (document, clause) in [
        ("/terms", "resell the hosted service, or share one seat between several people."),
        ("/privacy", "request logs, kept by our hosting provider for a short time to find and fix errors."),
        ("/privacy", "Request logs are kept by our hosting provider for a short period, normally days."),
    ] {
        if path == document {
            html = html.replacen(clause, "", 1);
        }
    }
    let policy = matches!(path, "/terms" | "/privacy" | "/refunds" | "/security" | "/dpa" | "/contact");
    let (_, body) = html.split_once("<body").unwrap();
    // Include the text inside collapsed details, but skip tags and their attributes.
    for element in body.split('<').skip(1) {
        let (_, text) = element.split_once('>').unwrap();
        for word in text.split(|c: char| !c.is_alphabetic()) {
            assert!(
                match word.to_ascii_lowercase().as_str() {
                    "hosted" | "hosting" => false,
                    "host" | "server" | "servers" | "infrastructure" => policy,
                    _ => true,
                },
                "Unexpected wording in {text:?}"
            );
        }
    }
}

#[tokio::test]
async fn public_and_dashboard_copy_describes_the_workspace() {
    for admission in [Admission::Invite, Admission::Open] {
        let h = Harness::admitting(admission);
        for path in [
            "/",
            "/pricing",
            "/terms",
            "/privacy",
            "/refunds",
            "/contact",
            "/security",
            "/dpa",
            "/invite",
            "/auth/callback",
            "/device/authorize",
        ] {
            let html = read_body(h.request(get_request(path, None)).await).await;
            check_copy(&html, path);
            for phrase in [
                "by invitation",
                "invite only",
                "invite-only",
                "request access",
                "waitlist",
                "coming soon",
                "early access",
                "beta",
            ] {
                assert!(!html.to_ascii_lowercase().contains(phrase), "{path} contains {phrase}");
            }
        }
        let cookie = h.signin("user_owner").await;
        let empty = h.dashboard(&cookie).await;
        check_copy(&empty, "/");
        create(&h, &cookie, csrf(&empty), solo("Studio", "studio")).await;
        check_copy(&h.dashboard(&cookie).await, "/");
    }
}

const APEX: &str = "krnlcloud.test";
const WWW: &str = "www.krnlcloud.test";

fn public_request(host: &'static str, path: &str) -> Request {
    let mut req = get_request(path, None);
    req.headers_mut().insert(header::HOST, HeaderValue::from_static(host));
    req
}

#[tokio::test]
async fn public_documents_and_their_links_work_without_a_session_on_both_hosts() {
    for host in [HOST, APEX] {
        let h = Harness::admitting(Admission::Open);
        let mut visited = std::collections::HashSet::new();
        for (path, title) in [
            ("/", "KRNL OS, run for you"),
            ("/pricing", "Pricing"),
            ("/privacy", "Privacy Policy"),
            ("/terms", "Terms of Service"),
            ("/refunds", "Refund and Cancellation Policy"),
            ("/contact", "Contact"),
            ("/security", "Security"),
            ("/dpa", "Data Processing Addendum"),
        ] {
            let res = h.request(public_request(host, path)).await;
            assert!(!res.headers().contains_key(header::SET_COOKIE));
            let mut head = public_request(host, path);
            *head.method_mut() = Method::HEAD;
            let head = h.request(head).await;
            assert_eq!(head.status(), StatusCode::OK);
            for header in [header::CONTENT_TYPE, header::CONTENT_SECURITY_POLICY, header::CACHE_CONTROL] {
                assert_eq!(head.headers()[&header], res.headers()[&header]);
            }
            assert!(read_body(head).await.is_empty());
            let html = check_page(res, StatusCode::OK, "same-origin").await;
            assert!(html.contains(&format!("<h1>{title}<i ")));
            // Buyers need to know who takes the payment and holds the card. The Terms and the Privacy Policy say so.
            assert_eq!(html.contains("Dodo"), matches!(path, "/terms" | "/privacy"), "{path}");
            for forbidden in ["draft", "tier: legal", "id: legal/", "covers:", "<script", "<style", "<img"] {
                assert!(!html.to_lowercase().contains(forbidden), "{path} contains {forbidden}");
            }
            if path != "/" {
                let version = match path {
                    "/privacy" => "<em>Version 9.</em> 25 December 2026.",
                    "/pricing" | "/terms" => "<em>Version 5.</em> 23 December 2026.",
                    "/security" => "<em>Version 7.</em> 25 December 2026.",
                    "/dpa" => "<em>Version 5.</em> 24 December 2026.",
                    "/refunds" => "<em>Version 4.</em> 23 December 2026.",
                    _ => "<em>Version 3.</em> 23 December 2026.",
                };
                assert!(html.contains(version), "{path}");
            }
            let dashboard = if host == APEX { ORIGIN } else { "" };
            assert!(html.contains(&format!(r#"href="{dashboard}/login">Sign in</a>"#)));
            if matches!(path, "/" | "/pricing") {
                for plan in ["Solo", "Team"] {
                    let link =
                        format!(r#"href="{dashboard}/signup?plan={}">Start with {plan}</a>"#, plan.to_lowercase());
                    assert!(html.contains(&link), "{html}");
                }
            }
            for link in html.split("href=\"").skip(1).map(|s| s.split_once('"').unwrap().0) {
                // Follow each destination once per site. Repeated links must not start extra sign-in flows.
                if !visited.insert(link.to_owned()) {
                    continue;
                }
                if let Some(action @ ("/login" | "/signup" | "/signup?plan=solo" | "/signup?plan=team")) =
                    link.strip_prefix(dashboard)
                {
                    // Both actions start a WorkOS flow on the dashboard.
                    assert_eq!(h.request(get_request(action, None)).await.status(), StatusCode::SEE_OTHER);
                } else if link.starts_with('/') {
                    let target = h.request(public_request(host, link)).await;
                    assert_eq!(target.status(), StatusCode::OK, "{host}{path} links to {link}");
                    assert!(!target.headers().contains_key(header::SET_COOKIE));
                } else {
                    let known = ["mailto:", "https://dodopayments.com/", "https://os.krnl.studio/"];
                    assert!(known.iter().any(|start| link.starts_with(start)), "{link}");
                }
            }
        }
    }
}

#[tokio::test]
async fn landing_and_policies_show_checkout_terms_and_delivery() {
    use policy::*;
    let h = Harness::new();
    for path in ["/", "/pricing", "/terms", "/refunds"] {
        let html = read_body(h.request(get_request(path, None)).await).await;
        assert!(html.contains(&format!("{TRIAL_DAYS}-day free trial")));
        // The front page follows the switch, which is off here. The policies say what we publish.
        assert!(html.contains(if path == "/" { "You need a card to start" } else { "No card is needed" }));
        if path != "/refunds" {
            for cents in [SOLO_MONTHLY_USD_CENTS, TEAM_MONTHLY_USD_CENTS_PER_SEAT] {
                let mut usd = format!("${:.2}", f64::from(cents) / 100.);
                if usd.ends_with(".00") {
                    usd.truncate(usd.len() - 3);
                }
                assert!(html.contains(&usd), "{path} missing {usd}");
            }
            assert!(html.contains(&format!("{TEAM_MINIMUM_SEATS} seats")));
        }
        if path == "/" {
            for text in [
                "KRNL OS",
                "KRNL Studio",
                "Claude Code",
                "Codex",
                "MCP client",
                "Each workspace owner can qualify for one",
                "We check eligibility at checkout",
                "after checkout",
                "&lt;name&gt;.krnlcloud.test",
                "browser",
                "desktop app",
            ] {
                assert!(html.contains(text), "{text}");
            }
            for guests in [SOLO_GUESTS, TEAM_GUESTS] {
                assert!(html.contains(&format!("Up to {guests} guests are free.")), "{guests} guests");
            }
            assert!(html.contains("Each person with a seat gets a Personal workspace too."));
        } else if path == "/pricing" {
            for text in ["US dollars", "billed monthly", "added at checkout", "our merchant of record"] {
                assert!(html.contains(text), "{text}");
            }
        } else if path == "/refunds" {
            assert!(html.contains("You can cancel at any time") && html.contains("with the date of the charge"));
        }
    }
}

#[tokio::test]
async fn an_explicit_form_invitation_survives_a_slug_correction_without_exposing_it() {
    let h = Harness::new();
    let cookie = h.signin("user_owner").await;
    let page = h.dashboard(&cookie).await;
    assert!(!page.contains("Reserve a workspace"));
    let invite = h.issue(EMAIL);
    let fields =
        [("display_name", "Studio"), ("plan", "solo"), ("seats", "1"), ("slug", "bad slug"), ("invite", &invite)];
    let response = h.request(form_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), &fields)).await;
    let retry = check_page(response, StatusCode::UNPROCESSABLE_ENTITY, "same-origin").await;
    assert!(retry.contains("Choose a different address"));
    assert!(!retry.contains(&invite) && !retry.contains(&hex::encode(invites::digest(&invite).unwrap())));
    assert!(!retry.contains(r#"name="invite""#));
    let corrected = [("display_name", "Studio"), ("plan", "solo"), ("seats", "1"), ("slug", "studio")];
    let submit = || form_request("/workspaces", &cookie, ORIGIN, Some(csrf(&retry)), &corrected);
    assert_eq!(h.request(submit()).await.status(), StatusCode::SEE_OTHER);
    assert_eq!(reservation_counts(&h.conn()).3, 1);
    assert_eq!(h.request(submit()).await.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn only_a_matching_form_invitation_is_bound_for_retry() {
    let h = Harness::admitting(Admission::Open);
    let cookie = h.signin("user_owner").await;
    let page = h.dashboard(&cookie).await;
    let token = Some(csrf(&page));
    let mut api = solo("Studio", "bad slug");
    api["invite"] = json!(h.issue(EMAIL));
    let response = h.request(post_request("/workspaces", &cookie, ORIGIN, token, api)).await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let other = h.issue("other@example.test");
    let fields =
        [("display_name", "Studio"), ("plan", "solo"), ("seats", "1"), ("slug", "bad slug"), ("invite", &other)];
    let response = h.request(form_request("/workspaces", &cookie, ORIGIN, token, &fields)).await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let bound: bool = h
        .conn()
        .query_row(
            "SELECT invite_digest IS NOT NULL FROM dashboard_sessions WHERE digest = ?1",
            [fixture_digest(&cookie)],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!bound);
}

#[tokio::test]
async fn the_guide_and_card_wait_for_an_active_team_workspace_to_be_ready() {
    let h = Harness::admitting(Admission::Open);
    let cookie = h.signin("user_owner").await;
    let page = h.dashboard(&cookie).await;
    let team = json!({"display_name":"Studio", "slug":"studio", "plan":"team", "seats":2});
    let space = create(&h, &cookie, csrf(&page), team).await;
    let id = space["id"].as_str().unwrap();
    h.conn().execute("UPDATE workspaces SET access_state = 'active', slug = 'studio' WHERE id = ?1", [id]).unwrap();
    let active = h.dashboard(&cookie).await;
    assert!(active.contains("Active") && active.contains("Next: Wait while we set it up"));
    assert!(!active.contains("Open workspace") && !active.contains("Open your workspace here."));
    h.conn()
        .execute(
            "INSERT INTO resources (workspace_id, provision_step, provision_generation) VALUES (?1, 'complete', 1)",
            [id],
        )
        .unwrap();
    let ready = h.dashboard(&cookie).await;
    assert!(ready.contains("Open workspace") && !ready.contains("Getting started"));
}

#[tokio::test]
async fn keyboard_order_follows_the_guide_before_the_next_reservation() {
    let h = Harness::admitting(Admission::Open);
    let cookie = h.signin("user_owner").await;
    let empty = h.dashboard(&cookie).await;
    let guide = "<summary>Open in the desktop app</summary>";
    assert!(empty.find("Reserve workspace").unwrap() < empty.find(guide).unwrap());
    create(&h, &cookie, csrf(&empty), solo("Studio", "studio")).await;
    let pending = h.dashboard(&cookie).await;
    let desktop = pending.find(guide).unwrap();
    assert!(pending.find("Refresh status").unwrap() < desktop);
    assert!(desktop < pending.find("<summary>Reserve a workspace</summary>").unwrap());
}

#[tokio::test]
async fn an_empty_history_page_links_back_to_newest_workspaces() {
    let h = Harness::admitting(Admission::Open);
    let cookie = h.signin("user_owner").await;
    let empty = h.dashboard(&cookie).await;
    assert!(empty.contains("<h1>Name your workspace<i "));
    let space = create(&h, &cookie, csrf(&empty), solo("Studio", "studio")).await;
    let older = format!("/?before={}", space["id"].as_str().unwrap());
    let history = read_body(h.request(get_request(&older, Some(&cookie))).await).await;
    assert!(history.contains("No older workspaces") && history.contains("Newest workspaces"));
    assert!(!history.contains("No workspaces yet") && !history.contains("<h1>Name your workspace"));
}

#[tokio::test]
async fn dashboard_escapes_the_session_email_and_checks_for_sign_out_after_authentication() {
    let h = Harness::admitting(Admission::Open);
    let profile = json!({"id":"user_owner", "email":"<script>\"&@example.test", "email_verified":true});
    let cookie = h.signin_as("user_owner", profile).await;
    let html = h.dashboard(&cookie).await;
    assert!(html.contains(r#"title="&lt;script&gt;&quot;&amp;@example.test""#));
    assert!(html.contains(r#">&lt;script&gt;"&amp;@example.test</span>"#) && !html.contains("<script>"));

    let digest = fixture_digest(&cookie);
    let owner = h.state.account(digest).await.unwrap();
    db::logout(&mut h.conn(), digest, now()).unwrap();
    let page = owner_dashboard(&h.state, digest, owner, DashboardQuery { before: None }, Plan::Solo).await.unwrap();
    assert!(page.0.contains("Sign in") && !page.0.contains("Sign out"));
    assert!(!page.0.contains("example.test"));
}

#[tokio::test]
async fn dashboard_and_gateway_respect_zero_html_quality() {
    let h = Harness::new();
    for host in [HOST, APEX, "missing.krnlcloud.test"] {
        for accept in ["text/plain, text/html;q=0", "text/html; charset=UTF-8; Q=0.000", "text/html;q=0.00, */*"] {
            let mut request = get_request("/missing", None);
            request.headers_mut().insert(header::HOST, HeaderValue::from_static(host));
            request.headers_mut().insert(header::ACCEPT, HeaderValue::from_static(accept));
            let response = h.request(request).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            let body = read_body(response).await;
            assert_eq!(body, if matches!(host, HOST | APEX) { "" } else { "Workspace not found." });
        }
        let mut request = get_request("/missing", None);
        request.headers_mut().insert(header::HOST, HeaderValue::from_static(host));
        request.headers_mut().insert(header::ACCEPT, HeaderValue::from_static("text/html;q=0.001"));
        let referrer = if matches!(host, HOST | APEX) { "same-origin" } else { "no-referrer" };
        check_page(h.request(request).await, StatusCode::NOT_FOUND, referrer).await;
    }
}

#[tokio::test]
async fn only_the_dashboard_uses_an_owner_session_or_starts_sign_in() {
    let h = Harness::admitting(Admission::Open);
    let owner = h.signin("user_owner").await;
    let dashboard = check_page(h.request(get_request("/", Some(&owner))).await, StatusCode::OK, "same-origin").await;
    assert!(dashboard.contains("<h1>Name your workspace<i ") && dashboard.contains(EMAIL));
    assert!(dashboard.contains("Sign out") && dashboard.contains("Reserve a workspace"));
    assert!(!dashboard.contains("Start with Solo"));
    assert!(!dashboard.contains("By continuing you agree"));
    let checkout = format!("/workspaces/{}/checkout", Uuid::new_v4());
    assert_eq!(h.request(get_request(&checkout, Some(&owner))).await.status(), StatusCode::NOT_FOUND);
    let mut request = public_request(APEX, "/");
    request.headers_mut().insert(header::COOKIE, owner.parse().unwrap());
    let response = h.request(request).await;
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    let home = check_page(response, StatusCode::OK, "same-origin").await;
    assert!(!home.contains(EMAIL) && !home.contains("csrf_token") && !home.contains("by invitation"));
    assert!(home.contains(r#"href="https://app.krnlcloud.test/signup?plan=solo">Start with Solo</a>"#));
    assert_eq!(home, read_body(h.request(public_request(APEX, "/")).await).await);
    for path in ["/login", "/signup", "/invite", "/auth/callback", "/device/authorize", "/healthz"] {
        let res = h.request(public_request(APEX, path)).await;
        assert!(!res.headers().contains_key(header::SET_COOKIE));
        assert!(!res.headers().contains_key(header::LOCATION));
        check_page(res, StatusCode::NOT_FOUND, "same-origin").await;
    }
}

#[tokio::test]
async fn only_the_exact_www_host_redirects_and_only_to_the_configured_apex() {
    let h = Harness::new();
    assert!(db::normalise_slug("www").is_none());
    for path in ["/", "/privacy?lang=en", "//other.test/terms?next=https://other.test", "/%0d%0aLocation:%20bad"] {
        for method in [Method::GET, Method::HEAD] {
            let mut request = public_request(WWW, path);
            *request.method_mut() = method;
            let res = h.request(request).await;
            assert_eq!(res.status(), StatusCode::PERMANENT_REDIRECT);
            assert_eq!(res.headers()[header::LOCATION], format!("https://{APEX}{path}"));
            assert!(!res.headers().contains_key(header::SET_COOKIE));
        }
    }
    for host in [
        "www.krnlcloud.test.attacker.test",
        "www.krnlcloud.test:443",
        "www.krnlcloud.test@other.test",
        "www.krnlcloud.test.",
        "www.krnlcloud.test<script>",
        "admin.krnlcloud.test",
        "missing.krnlcloud.test",
    ] {
        let res = h.request(public_request(host, "/pricing")).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(!res.headers().contains_key(header::LOCATION));
        assert_eq!(read_body(res).await, "Workspace not found.");
    }
    for host in [WWW, APEX] {
        let mut duplicate = public_request(host, "/");
        duplicate.headers_mut().append(header::HOST, HeaderValue::from_static(HOST));
        let mut mismatch = public_request(host, "https://other.test/pricing");
        *mismatch.version_mut() = axum::http::Version::HTTP_2;
        for req in [duplicate, mismatch, public_request(host, "https://other.test/pricing")] {
            assert_eq!(h.request(req).await.status(), StatusCode::NOT_FOUND);
        }
    }
    for host in [HOST, APEX] {
        for (path, status) in [
            ("/%3Cscript%3Ebad-input?x=bad-input", StatusCode::NOT_FOUND),
            ("/?before=%3Cscript%3Ebad-input", StatusCode::OK),
        ] {
            let html = check_page(h.request(public_request(host, path)).await, status, "same-origin").await;
            assert!(!html.contains("bad-input") && !html.contains("<script"));
        }
    }
}

#[tokio::test]
async fn the_owner_sees_the_suspension_email_deadline_without_email_delivery() {
    let h = Harness::admitting(Admission::Open);
    let owner = h.signin("user_owner").await;
    let other = h.signin("another_owner").await;
    let space = create(&h, &owner, csrf(&h.dashboard(&owner).await), solo("Studio", "studio")).await;
    let id = space["id"].as_str().unwrap();
    let deadline = "2027-01-18T15:30:12Z".parse::<jiff::Timestamp>().unwrap().as_second();
    let date = email::date(deadline).unwrap();
    let conn = h.conn();
    conn.execute("UPDATE workspaces SET slug = 'studio', access_state = 'suspended' WHERE id = ?1", [id]).unwrap();
    // The final backup and stop have yet to run. There is no deadline to show.
    assert!(!h.dashboard(&owner).await.contains("Data deletion scheduled"));
    conn.execute("UPDATE workspaces SET retention_deadline = ?2 WHERE id = ?1", params![id, deadline]).unwrap();
    let page = h.dashboard(&owner).await;
    assert!(page.contains(&format!("Data deletion scheduled for {date}")));
    let manage = read_body(h.request(get_request(&format!("/workspaces/{id}/manage"), Some(&owner))).await).await;
    assert!(manage.contains(&date));
    assert!(!h.dashboard(&other).await.contains(&date));
    conn.execute("UPDATE workspaces SET access_state = 'active', retention_deadline = NULL WHERE id = ?1", [id])
        .unwrap();
    assert!(!h.dashboard(&owner).await.contains("Data deletion scheduled"));
}

#[tokio::test(start_paused = true)]
async fn public_and_sign_in_limits_share_only_their_own_routes_and_expire_after_a_minute() {
    use axum::extract::ConnectInfo;
    use limits::{PAGES, STARTS};

    let h = Harness::new();
    let request = |host, path: &str, ip: [u8; 4]| {
        let mut req = public_request(host, path);
        req.extensions_mut().insert(ConnectInfo(SocketAddr::from((ip, 9000))));
        req
    };
    let ip = [192, 0, 2, 10];
    let other = [192, 0, 2, 11];
    for (path, limit, expected) in [
        ("/login", STARTS, StatusCode::SEE_OTHER),
        ("/device/authorize", STARTS, StatusCode::BAD_REQUEST),
        ("/pricing", PAGES, StatusCode::OK),
    ] {
        for _ in 0..limit {
            assert_eq!(h.request(request(HOST, path, ip)).await.status(), expected);
        }
        assert_eq!(h.request(request(HOST, path, other)).await.status(), expected);
    }
    tokio::time::advance(Duration::from_secs(59)).await;
    for (host, path) in [
        (HOST, "/login"),
        (HOST, "/signup"),
        (HOST, "/reauth"),
        (HOST, "/device/authorize"),
        (HOST, "/"),
        (HOST, "/terms"),
        (APEX, "/"),
        (APEX, "/privacy"),
    ] {
        let mut req = request(host, path, ip);
        req.headers_mut().insert("fly-client-ip", "192.0.2.11".parse().unwrap());
        req.headers_mut().insert(header::ACCEPT, "text/html".parse().unwrap());
        let response = h.request(req).await;
        assert_eq!(response.headers()[header::RETRY_AFTER], "60");
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        let policy = if matches!(path, "/login" | "/signup" | "/reauth") { "no-referrer" } else { "same-origin" };
        let html = check_page(response, StatusCode::TOO_MANY_REQUESTS, policy).await;
        if host == APEX {
            assert!(html.contains(r#"href="/">Back to KRNL Cloud</a>"#));
        }
    }
    for path in ["/device/authorize", "/signup", "/webhooks/dodo"] {
        let mut req = request(HOST, path, ip);
        *req.method_mut() = Method::POST;
        let status = if path == "/webhooks/dodo" { StatusCode::NOT_FOUND } else { StatusCode::TOO_MANY_REQUESTS };
        assert_eq!(h.request(req).await.status(), status);
    }
    assert_eq!(h.request(request(HOST, "/healthz", ip)).await.status(), StatusCode::OK);
    tokio::time::advance(Duration::from_secs(1)).await;
    assert_eq!(h.request(request(HOST, "/login", ip)).await.status(), StatusCode::SEE_OTHER);
    assert_eq!(h.request(request(APEX, "/terms", ip)).await.status(), StatusCode::OK);
    assert_eq!(h.request(request(HOST, "/device/authorize", ip)).await.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test(start_paused = true)]
async fn fly_clients_have_separate_limits_only_with_one_address_from_a_trusted_peer() {
    use axum::extract::ConnectInfo;
    let h = Harness::with_proxies(Admission::Open, Some("172.16.0.0/12"));
    let start = |clients: &[&str]| {
        let mut request = get_request("/device/authorize", None);
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([172, 16, 0, 5], 9000))));
        for client in clients {
            request.headers_mut().append("fly-client-ip", client.parse().unwrap());
        }
        h.request(request)
    };
    for _ in 0..limits::STARTS {
        assert_eq!(start(&["192.0.2.11"]).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(start(&[]).await.status(), StatusCode::BAD_REQUEST);
    }
    for client in ["192.0.2.11", "::ffff:192.0.2.11", "invalid"] {
        assert_eq!(start(&[client]).await.status(), StatusCode::TOO_MANY_REQUESTS);
    }
    assert_eq!(start(&["192.0.2.12", "192.0.2.13"]).await.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(start(&["192.0.2.12"]).await.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn cloud_uses_the_generated_sheet_and_the_browser_choice_on_messages() {
    let h = Harness::new();
    let mut req = get_request("/invite", None);
    req.headers_mut().insert(header::COOKIE, HeaderValue::from_static("krnl-theme-0=mixed"));
    let html = check_page(h.request(req).await, StatusCode::OK, "same-origin").await;
    assert!(html.contains(r#"data-theme="mixed""#));
    let css = read_body(h.request(get_request("/cloud.css", None)).await).await;
    assert!(css.starts_with(*krnl_api::theme::CONTROLS));
    assert!(css.contains("prefers-color-scheme: dark"));
}
