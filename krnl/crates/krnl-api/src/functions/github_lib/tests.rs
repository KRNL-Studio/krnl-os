//! lib/github.ts's own tests (github.test.ts:129-177, 270-278), and tests of what the TS tests reach
//! only through the webhook and the actions: the configuration, the App's token, `gh`, the two
//! tokens and the shapes `digest` keeps. The key is a 2048-bit RSA key made for these tests alone, in
//! both PEM forms.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use ring::signature::{RsaKeyPair, UnparsedPublicKey, RSA_PKCS1_2048_8192_SHA256};
use serde_json::{json, Value};
use sha2::Sha256;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::PrivateKeyDer;

use super::*;
use crate::outbound::{Failure, Response, Routes};

const PKCS1: &str = include_str!("test-app-pkcs1.pem");
const PKCS8: &str = include_str!("test-app-pkcs8.pem");
/// `Date.now()` for `digest`.
const NOW: f64 = 1_800_000_000_000.0;
/// 2026-10-10T10:00:00Z.
const AT: f64 = 1_791_626_400_000.0;

fn signed(secret: &str, body: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(body.as_bytes());
    format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
}

fn state(w: &str, exp: f64) -> State {
    State { w: w.into(), m: "m1".into(), p: "p1".into(), exp, nonce: None }
}

// TS: github.test.ts:129-152
#[test]
fn signatures_state_and_issue_keys() {
    let sig = signed("s", "body");
    assert!(verify_signature("s", "body", Some(&sig)));
    assert!(!verify_signature("s", "body2", Some(&sig)));
    assert!(!verify_signature("other", "body", Some(&sig)));
    assert!(!verify_signature("s", "body", None));
    assert!(!verify_signature("s", "body", Some("sha256=abc")));
    // Only lower-case hex, and nothing after it.
    assert!(!verify_signature("s", "body", Some(&sig.to_uppercase().replace("SHA256=", "sha256="))));
    assert!(!verify_signature("s", "body", Some(&format!("{sig}\n"))));

    let signed_state = sign_state("s", &state("w1", 2000.0));
    assert_eq!(read_state("s", Some(&signed_state), 1000.0), Some(state("w1", 2000.0)));
    assert_eq!(read_state("s", Some(&signed_state), 3000.0), None); // expired
    assert_eq!(read_state("t", Some(&signed_state), 1000.0), None); // another secret
    let (body, mac) = signed_state.split_once('.').unwrap();
    // JSON.stringify's text, keys in the TS object's order.
    assert_eq!(URL_SAFE_NO_PAD.decode(body).unwrap(), br#"{"w":"w1","m":"m1","p":"p1","exp":2000}"#);
    let forged = URL_SAFE_NO_PAD.encode(r#"{"w":"w2","m":"m1","p":"p1","exp":2000}"#);
    assert_eq!(read_state("s", Some(&format!("{forged}.{mac}")), 1000.0), None);
    assert_eq!(read_state("s", Some(body), 1000.0), None);
    assert_eq!(read_state("s", None, 1000.0), None);

    let keys = |texts: &[Option<&str>]| issue_keys(texts).into_iter().map(|k| (k.key, k.number)).collect::<Vec<_>>();
    assert_eq!(
        keys(&[Some("atl-12-fix-login"), Some("Fixes ATL-3 and VAL-40"), Some("ATL-12 again")]),
        [("ATL".to_string(), 12.0), ("ATL".into(), 3.0), ("VAL".into(), 40.0)]
    );
    assert!(keys(&[Some("XATLAS-1 is too long a key, ATL-0 is no issue, ATL-1234567890 neither")]).is_empty());
}

// TS: github.test.ts:154-169
#[test]
fn which_keys_a_pull_request_says_it_finishes() {
    let keys = |branch: &str, title: &str, body: &str| {
        let mut keys = finished_keys(Some(branch), Some(title), Some(body));
        keys.sort();
        keys
    };
    // The branch, the start of the title, or a closing word anywhere.
    assert_eq!(keys("atl-1-webhooks", "Add webhooks", ""), ["ATL-1"]);
    assert_eq!(keys("main", "ATL-1: webhooks", ""), ["ATL-1"]);
    assert_eq!(keys("main", "RES-104 RES-105: drop the old tables", ""), ["RES-104", "RES-105"]);
    assert_eq!(keys("main", "[ATL-1] and ATL-2, ATL-3 – tidy up ATL-4", ""), ["ATL-1", "ATL-2", "ATL-3"]);
    assert_eq!(keys("main", "Webhooks", "Fixes ATL-2.\nCloses: atl-03, resolves ATL-4"), ["ATL-2", "ATL-3", "ATL-4"]);
    assert_eq!(keys("main", "Webhooks (fixes ATL-2)", ""), ["ATL-2"]);
    // A key later in the title, or anywhere in the body, only links.
    assert!(keys("main", "Webhooks for ATL-1", "ATL-2 is related. See ATL-3.").is_empty());
    // "Part of" or "Refs" says it does not finish the issue, even with the key in the branch or a closing word.
    assert!(keys("atl-1-webhooks", "Part of ATL-1: the first half", "").is_empty());
    assert!(keys("atl-1-webhooks", "Webhooks", "Refs ATL-1").is_empty());
    assert!(keys("main", "ATL-1: webhooks", "Fixes ATL-2. Part of ATL-2 really; ref: ATL-1").is_empty());
}

// TS: github.test.ts:171-176
#[test]
fn a_done_when_list_is_a_line_that_starts_with_those_words() {
    for text in [
        "**Done when:**\n- it works",
        "Context.\n\n## Done when\n- x",
        "Done when: x",
        "> *Done when*",
        "__Done when__ the column is gone",
    ] {
        assert!(has_done_when(Some(text)), "{text}");
    }
    for text in [
        None,
        Some(""),
        Some("We are done when it ships."),
        Some("See the Done when list on RES-1."),
        Some("Undone when"),
    ] {
        assert!(!has_done_when(text), "{text:?}");
    }
}

fn repo() -> Value {
    json!({ "id": 501, "full_name": "krnl/atlas", "default_branch": "main", "private": true })
}

fn merge(into: &mut Value, more: Value) {
    for (k, v) in more.as_object().unwrap() {
        into[k] = v.clone();
    }
}

/// A pull request event, as `pr` (github.test.ts:101-127) writes one, with `more` in its pull request.
fn pr(action: &str, more: Value) -> Value {
    let mut pull = json!({
        "number": 9,
        "title": "Add webhooks",
        "body": "",
        "html_url": "https://github.com/krnl/atlas/pull/9",
        "user": { "login": "priya" },
        "head": { "ref": "atl-1-webhooks", "sha": "aaa" },
        "draft": false,
        "merged": false,
        "merged_at": null,
        "state": "open",
        "updated_at": "2026-10-10T10:00:00Z",
    });
    merge(&mut pull, more);
    json!({ "action": action, "pull_request": pull })
}

/// A delivery as `send` (github.test.ts:80-81) makes one: the installation, the repository, the payload.
fn delivery(payload: Value) -> Value {
    let mut p = json!({ "installation": { "id": 77 }, "repository": repo() });
    merge(&mut p, payload);
    p
}

// TS: github.test.ts:270-277
#[test]
fn payloads_krnl_os_does_not_use_are_ignored() {
    assert_eq!(digest("star", &json!({ "installation": { "id": 1 }, "repository": repo() }), NOW), None);
    let mut no_installation = pr("opened", json!({}));
    no_installation["repository"] = repo();
    assert_eq!(digest("pull_request", &no_installation, NOW), None);
    let tag = json!({ "installation": { "id": 1 }, "repository": repo(), "ref": "refs/tags/v1", "commits": [] });
    assert_eq!(digest("push", &tag, NOW), None);
    let created =
        json!({ "installation": { "id": 1 }, "repository": repo(), "action": "created", "release": { "id": 1 } });
    assert_eq!(digest("release", &created, NOW), None);
}

fn repo_ref() -> RepoRef {
    RepoRef { id: 501.0, full_name: "krnl/atlas".into(), default_branch: Some("main".into()), private: Some(true) }
}

// TS: lib/github.ts:265-273, 293-314
#[test]
fn a_pull_request_keeps_what_ingest_reads() {
    let merged = pr(
        "closed",
        json!({ "merged": true, "state": "closed", "merged_at": "2026-10-10T10:00:00Z", "merge_commit_sha": "bbb", "updated_at": "not a time" }),
    );
    assert_eq!(
        digest("pull_request", &delivery(merged), NOW),
        Some(Digest::Pull(Pull {
            installation_id: 77.0,
            repo: repo_ref(),
            action: "closed".into(),
            number: 9.0,
            title: "Add webhooks".into(),
            body: WebhookText::default(),
            url: "https://github.com/krnl/atlas/pull/9".into(),
            author: Some("priya".into()),
            branch: "atl-1-webhooks".into(),
            head_sha: "aaa".into(),
            state: "merged",
            merged_at: Some(AT),
            merge_sha: Some("bbb".into()),
            at: NOW,
        }))
    );
    let pull = |more: Value| match digest("pull_request", &delivery(pr("opened", more)), NOW) {
        Some(Digest::Pull(p)) => p,
        d => panic!("{d:?}"),
    };
    let state = |more: Value| {
        let p = pull(more);
        (p.state, p.merged_at, p.merge_sha)
    };
    assert_eq!(state(json!({})), ("open", None, None));
    assert_eq!(state(json!({ "draft": true })), ("draft", None, None));
    assert_eq!(state(json!({ "draft": true, "state": "closed", "merge_commit_sha": "bbb" })), ("closed", None, None));
    // `pr.merged === true`; a merge GitHub gave no time keeps now's.
    assert_eq!(state(json!({ "merged": "true" })), ("open", None, None));
    assert_eq!(state(json!({ "merged": true })), ("merged", Some(NOW), None));
    let cut = pull(json!({ "title": "é".repeat(400), "user": null, "head": null }));
    assert_eq!((cut.title.as_str().chars().count(), cut.author, cut.branch.as_str(), cut.at), (300, None, "", AT));
    // A repository with no default branch or privacy keeps neither; one with no name is no repository.
    let mut bare = delivery(pr("opened", json!({})));
    bare["repository"] = json!({ "id": 501, "full_name": "krnl/atlas" });
    let Some(Digest::Pull(p)) = digest("pull_request", &bare, NOW) else { panic!() };
    assert_eq!(p.repo, RepoRef { id: 501.0, full_name: "krnl/atlas".into(), default_branch: None, private: None });
    bare["repository"] = json!({ "id": 501 });
    assert_eq!(digest("pull_request", &bare, NOW), None);
    assert_eq!(digest("pull_request", &delivery(pr("opened", json!({ "number": 0 }))), NOW), None);
    assert_eq!(digest("pull_request", &delivery(json!({ "action": "opened", "pull_request": true })), NOW), None);
}

// TS: lib/github.ts:315-335
#[test]
fn a_push_keeps_a_hundred_commits_and_counts_the_rest() {
    let commit = |i: usize| {
        json!({
            "id": format!("sha{i}"),
            "message": format!("Commit {i}"),
            "url": format!("https://github.com/krnl/atlas/commit/sha{i}"),
            "author": { "username": "priya", "name": "Priya" },
            "timestamp": "2026-10-10T15:30:00+05:30",
        })
    };
    let mut commits: Vec<Value> = (0..102).map(commit).collect();
    // No sha: left out, though it counts as one of the hundred kept.
    commits[1]["id"] = json!(null);
    commits[2]["author"] = json!({ "name": "Priya" });
    commits[3]["author"] = json!(null);
    let push = |payload: Value| match digest("push", &delivery(payload), NOW) {
        Some(Digest::Push(p)) => p,
        d => panic!("{d:?}"),
    };
    let p = push(json!({ "ref": "refs/heads/main", "commits": commits }));
    assert_eq!(
        (p.branch.as_ref().map(WebhookText::as_str), p.commits.len(), p.dropped, p.capped),
        (Some("main"), 99, Some(2), false)
    );
    assert_eq!(
        p.commits[0],
        Commit {
            sha: "sha0".into(),
            message: "Commit 0".into(),
            url: "https://github.com/krnl/atlas/commit/sha0".into(),
            author: Some("priya".into()),
            at: AT,
        }
    );
    assert_eq!(
        (
            p.commits[1].sha.as_str(),
            p.commits[1].author.as_ref().map(WebhookText::as_str),
            p.commits[2].author.as_ref().map(WebhookText::as_str)
        ),
        ("sha2", Some("Priya"), None)
    );
    let p = push(json!({ "ref": "refs/heads/main", "commits": (0..GITHUB_PUSH_MAX).map(commit).collect::<Vec<_>>() }));
    assert_eq!((p.commits.len(), p.dropped, p.capped), (100, Some(1948), true));
    let p = push(json!({ "ref": "refs/heads/feature/x" }));
    assert_eq!(
        (p.branch.as_ref().map(WebhookText::as_str), p.commits.len(), p.dropped, p.capped),
        (Some("feature/x"), 0, None, false)
    );
}

// TS: lib/github.ts:336-354
#[test]
fn a_release_is_kept_unless_it_is_a_draft() {
    let release = |action: &str, more: Value| {
        let mut r = json!({
            "id": 7,
            "tag_name": "v2",
            "name": "",
            "body": "Notes",
            "html_url": "https://github.com/krnl/atlas/releases/v2",
            "author": { "login": "rohit" },
            "prerelease": false,
            "draft": false,
            "published_at": "2026-10-10T10:00:00Z",
        });
        merge(&mut r, more);
        digest("release", &delivery(json!({ "action": action, "release": r })), NOW)
    };
    assert_eq!(
        release("published", json!({})),
        Some(Digest::Release(Release {
            installation_id: 77.0,
            repo: repo_ref(),
            action: "published",
            id: 7.0,
            previous: [None, None],
            tag: "v2".into(),
            name: "v2".into(),
            notes: "Notes".into(),
            url: "https://github.com/krnl/atlas/releases/v2".into(),
            author: Some("rohit".into()),
            prerelease: false,
            published_at: AT,
        }))
    );
    let Some(Digest::Release(r)) =
        release("edited", json!({ "name": "Version 2", "prerelease": true, "published_at": null }))
    else {
        panic!()
    };
    assert_eq!((r.action, r.name.as_str(), r.prerelease, r.published_at), ("edited", "Version 2", true, NOW));
    assert_eq!(release("deleted", json!({ "draft": true })), None);
    assert_eq!(release("created", json!({})), None);
    assert_eq!(release("published", json!({ "id": "7" })), None);
}

// TS: lib/github.ts:355-365
#[test]
fn a_check_suite_is_pending_until_it_completes_and_fails_on_a_failing_conclusion() {
    let suite = |status: &str, conclusion: Value| {
        let pulls = json!([{ "number": 9 }, { "number": 0 }, {}, 10]);
        let s = json!({ "head_sha": "aaa", "status": status, "conclusion": conclusion, "pull_requests": pulls });
        digest("check_suite", &delivery(json!({ "check_suite": s })), NOW)
    };
    let checks = |status: &str, conclusion: Value| match suite(status, conclusion) {
        Some(Digest::Checks(c)) => c.checks,
        d => panic!("{d:?}"),
    };
    assert_eq!(
        suite("completed", json!("success")),
        Some(Digest::Checks(CheckSuite {
            installation_id: 77.0,
            repo: repo_ref(),
            head_sha: "aaa".into(),
            checks: "success",
            pulls: vec![9.0],
        }))
    );
    assert_eq!(checks("in_progress", json!("failure")), "pending");
    assert_eq!(checks("completed", json!(null)), "pending");
    for failed in FAILED {
        assert_eq!(checks("completed", json!(failed)), "failure", "{failed}");
    }
    assert_eq!(checks("completed", json!("neutral")), "success");
    assert_eq!(suite("completed", json!("stale")), None);
    let no_sha = delivery(json!({ "check_suite": { "status": "completed" } }));
    assert_eq!(digest("check_suite", &no_sha, NOW), None);
}

// TS: lib/github.ts:278-290
#[test]
fn an_installation_change_needs_no_repository() {
    let event = |name: &str, p: Value| digest(name, &p, NOW);
    assert_eq!(
        event("installation", json!({ "installation": { "id": 77 }, "action": "suspend" })),
        Some(Digest::Installation { installation_id: 77.0, action: "suspend" })
    );
    assert_eq!(event("installation", json!({ "installation": { "id": 77 }, "action": "created" })), None);
    assert_eq!(event("installation", json!({ "installation": { "id": "77" }, "action": "deleted" })), None);
    assert_eq!(event("installation", json!(null)), None);
    let removed = json!([{ "id": 501 }, { "id": 0 }, null, { "id": 502 }]);
    assert_eq!(
        event("installation_repositories", json!({ "installation": { "id": 77 }, "repositories_removed": removed })),
        Some(Digest::Repos { installation_id: 77.0, removed: vec![501.0, 502.0] })
    );
    let added = json!({ "installation": { "id": 77 }, "repositories_added": [{ "id": 501 }] });
    assert_eq!(event("installation_repositories", added), None);
    let many: Vec<Value> = (1..=600).map(|id| json!({ "id": id })).collect();
    let Some(Digest::Repos { removed, .. }) =
        event("installation_repositories", json!({ "installation": { "id": 77 }, "repositories_removed": many }))
    else {
        panic!()
    };
    assert_eq!(removed.len(), 500);
}

// TS: lib/github.ts:66-117. Places the hand-written matchers could differ from JavaScript's patterns.
#[test]
fn keys_are_matched_as_javascripts_patterns_match_them() {
    let finishes = |title: &str| pull_keys(Some("main"), Some(title), Some("")).finishes;
    // LEADING reads only what is left of the title, so its look-behind never sees the key before.
    assert_eq!(finishes("ATL-1ATL-2: x"), ["ATL-1", "ATL-2"]);
    assert_eq!(
        finishes("( [ATL-1]) & ATL-2+ATL-3 / atl-04 AND atl-5 and then ATL-6"),
        ["ATL-1", "ATL-2", "ATL-3", "ATL-4", "ATL-5"]
    );
    // A key at the start counts though numbered 0; issueKeys leaves such a key out.
    assert_eq!(finishes("ATL-0: x"), ["ATL-0"]);
    assert!(issue_keys(&[Some("ATL-0")]).is_empty());

    // A closing word is a whole word, then a colon or not, then JavaScript's white space.
    let closes = |body: &str| pull_keys(Some("main"), Some("Webhooks"), Some(body)).finishes;
    assert_eq!(closes("Fixed:\u{a0}ATL-1, RESOLVES\tatl-2. Closed ATL-3"), ["ATL-1", "ATL-2", "ATL-3"]);
    assert!(closes(
        "prefixes ATL-1, fix_ ATL-2, fixes:ATL-3, fixing ATL-4, closes ATL-12345678, closes XATLAS-1, \u{2}fixes\u{85}ATL-5"
    )
    .is_empty());
    // "Part of" takes any white space between its words.
    let part = |body: &str| pull_keys(Some("atl-1-x"), Some("x"), Some(body)).part_of;
    assert_eq!(part("Part\n  of: ATL-1, refs ATL-2, REF ATL-3"), ["ATL-1", "ATL-2", "ATL-3"]);
    assert!(part("partly of ATL-1, part-of ATL-2, apart of ATL-3, refsx ATL-4, part ofx ATL-5").is_empty());
    // The branch's keys come first; a key seen again keeps its first place.
    assert_eq!(pull_keys(Some("atl-2-and-atl-1"), Some("ATL-1: x"), Some("fixes ATL-2")).finishes, ["ATL-2", "ATL-1"]);

    // Only the first 20,000 UTF-16 units of a text are read, and an emoji is two of them.
    let cut = format!("{} ATL-12 ATL-3", "😀".repeat(9_997));
    assert_eq!(issue_keys(&[Some(&cut)]), [IssueKey { key: "ATL".into(), number: 1.0 }]);
    // At most twenty keys, over all the texts.
    let many = (1..=25).map(|n| format!("ATL-{n}")).collect::<Vec<_>>().join(" ");
    let found = issue_keys(&[Some(&many), Some("VAL-1")]);
    assert_eq!((found.len(), found[19].number), (20, 20.0));
}

// TS: lib/github.ts:52-57: `Buffer.from(mac, 'base64url')` as Node decodes it (checked against Node 24).
#[test]
fn a_state_reads_its_mac_as_node_decodes_base64() {
    let signed_state = sign_state("s", &state("w1", 2000.0));
    let (body, mac) = signed_state.split_once('.').unwrap();
    let reads = |raw: String| read_state("s", Some(&raw), 1000.0).is_some();
    // Padding, white space and other characters are passed over; the other alphabet reads too.
    assert!(reads(format!("{body}.{mac}=")));
    assert!(reads(format!("{body}.{} {}", &mac[..10], &mac[10..])));
    assert!(reads(format!("{body}.{}", mac.replace('-', "+").replace('_', "/"))));
    assert!(reads(format!("{body}.{mac}.anything")));
    // Decoding stops at "=", so this MAC is a byte short.
    assert!(!reads(format!("{body}.{}={}", &mac[..42], &mac[42..])));
    for (text, bytes) in [
        ("QUJD", &b"ABC"[..]),
        ("QUI", b"AB"),
        ("Q", b""),
        ("QU=JD", b"A"),
        ("QU JD", b"ABC"),
        ("QU!JD", b"ABC"),
        ("QU+/", b"AO\xbf"),
        ("QU-_", b"AO\xbf"),
        // A character past Latin-1 is read as the low byte of its UTF-16 unit: U+0155 as "U".
        ("Q\u{155}JD", b"ABC"),
    ] {
        assert_eq!(node_base64(text), bytes, "{text}");
    }
}

// TS: lib/github.ts:17-29
#[test]
fn github_is_set_up_only_with_all_six_settings() {
    let out = Outbound::default();
    out.set_env(&[]);
    assert!(github_config(&out).is_none());
    let all = [
        ("GITHUB_APP_ID", "123"),
        ("GITHUB_APP_SLUG", "atlas-krnl"),
        ("GITHUB_APP_PRIVATE_KEY", "-----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----"),
        ("GITHUB_WEBHOOK_SECRET", "webhook-secret"),
        ("GITHUB_APP_CLIENT_ID", "client"),
        ("GITHUB_APP_CLIENT_SECRET", "client-secret"),
    ];
    for left_out in 0..all.len() {
        let mut some = all.to_vec();
        some.remove(left_out);
        out.set_env(&some);
        assert!(github_config(&out).is_none(), "{}", all[left_out].0);
        some.insert(left_out, (all[left_out].0, ""));
        out.set_env(&some);
        assert!(github_config(&out).is_none(), "{} empty", all[left_out].0);
    }
    out.set_env(&all);
    let c = github_config(&out).unwrap();
    assert_eq!(
        [&c.app_id, &c.slug, &c.webhook_secret, &c.client_id, &c.client_secret],
        ["123", "atlas-krnl", "webhook-secret", "client", "client-secret"]
    );
    // A PEM kept on one line with literal \n.
    assert_eq!(c.private_key, "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----");
}

fn config(private_key: &str) -> GitHubConfig {
    GitHubConfig {
        app_id: "123".into(),
        slug: "atlas-krnl".into(),
        private_key: private_key.into(),
        webhook_secret: "webhook-secret".into(),
        client_id: "client".into(),
        client_secret: "client-secret".into(),
    }
}

/// A JWT's header and claims as their JSON text, once its signature checks out with the test key.
fn read_jwt(jwt: &str) -> (String, String) {
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3, "{jwt}");
    let PrivateKeyDer::Pkcs1(der) = PrivateKeyDer::from_pem_slice(PKCS1.as_bytes()).unwrap() else { panic!() };
    let key = RsaKeyPair::from_der(der.secret_pkcs1_der()).unwrap();
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, key.public().as_ref())
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &URL_SAFE_NO_PAD.decode(parts[2]).unwrap())
        .expect("signed with the App's key");
    let text = |part: &str| String::from_utf8(URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap();
    (text(parts[0]), text(parts[1]))
}

// TS: lib/github.ts:128-135
#[test]
fn the_app_token_is_rs256_with_the_app_key_in_either_pem_form() {
    let now = 1_791_626_400_123.0;
    for pem in [PKCS1, PKCS8] {
        let (head, claims) = read_jwt(&app_jwt(&config(pem), now).unwrap());
        assert_eq!(head, r#"{"alg":"RS256","typ":"JWT"}"#);
        // A minute back for GitHub's clock, nine minutes on.
        assert_eq!(claims, r#"{"iat":1791626340,"exp":1791626880,"iss":"123"}"#);
    }
    // The key as github.test.ts:18 keeps it, on one line with literal \n, read through the configuration.
    let out = Outbound::default();
    let one_line = PKCS8.replace('\n', "\\n");
    out.set_env(&[
        ("GITHUB_APP_ID", "123"),
        ("GITHUB_APP_SLUG", "atlas-krnl"),
        ("GITHUB_APP_PRIVATE_KEY", &one_line),
        ("GITHUB_WEBHOOK_SECRET", "webhook-secret"),
        ("GITHUB_APP_CLIENT_ID", "client"),
        ("GITHUB_APP_CLIENT_SECRET", "client-secret"),
    ]);
    read_jwt(&app_jwt(&github_config(&out).unwrap(), now).unwrap());
    // createPrivateKey throws on what is not a key.
    assert!(matches!(app_jwt(&config("not a key"), now), Err(GhError::Thrown(_))));
}

/// What is left of `AbortSignal.timeout(10_000)` when the first request goes.
fn ten_seconds(left: Duration) -> bool {
    left <= Duration::from_secs(10) && left > Duration::from_secs(9)
}

fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|(n, v)| (n.to_string(), v.to_string())).collect()
}

// TS: lib/github.ts:146-168
#[test]
fn a_call_to_github_carries_the_apps_headers_and_reads_json() {
    let out = Outbound::default();
    let routes = out.route(
        Routes::new()
            .json("GET https://api.github.com/repositories/501", json!({ "id": 501 }))
            .on("POST https://api.github.com/repos/krnl/atlas/issues", |r| {
                Ok(Response::of_json(201, &json!({ "got": r.text() })))
            })
            .on("GET https://api.github.com/repos/krnl/atlas/pulls", |_| {
                Ok(Response::new(404, r#"{"message":"Not Found"}"#))
            })
            .on("GET https://api.github.com/empty", |_| Ok(Response::new(502, "")))
            .on("GET https://api.github.com/text", |_| Ok(Response::new(200, "not json")))
            .on("GET https://api.github.com/slow", |_| Err(Failure::Timeout))
            .json("GET https://uploads.github.com/", json!(["a whole URL"])),
    );
    let get = |path: &str| gh(&out, path, "Bearer t", Init::default());
    assert_eq!(get("/repositories/501"), Ok(json!({ "id": 501 })));
    let asked = &routes.seen()[0];
    assert_eq!((asked.method.as_str(), asked.body.as_ref()), ("GET", None));
    assert!(ten_seconds(asked.timeout), "{:?}", asked.timeout);
    assert_eq!(
        asked.headers,
        headers(&[
            ("accept", "application/vnd.github+json"),
            ("authorization", "Bearer t"),
            ("user-agent", "KRNL-OS"),
            ("x-github-api-version", "2022-11-28"),
        ])
    );

    let post = |body: &Value| {
        gh(&out, "/repos/krnl/atlas/issues", "Bearer t", Init { method: Some("POST"), body: Some(body) })
    };
    assert_eq!(post(&json!({ "title": "x" })), Ok(json!({ "got": r#"{"title":"x"}"# })));
    assert_eq!(routes.seen()[1].header_value("content-type"), Some("application/json"));
    // `init.body ? JSON.stringify(init.body) : undefined`: a falsy body is not sent.
    post(&json!("")).unwrap();
    assert_eq!((routes.seen()[2].body.as_ref(), routes.seen()[2].header_value("content-type")), (None, None));

    // The diagnostic has the HTTP status and route.
    let said = |status: u16, message: String| -> Result<Value, GhError> { Err(GhError::GitHub { status, message }) };
    assert_eq!(
        get("/repos/krnl/atlas/pulls?state=closed&per_page=100"),
        said(404, "GitHub said 404 to /repos/krnl/atlas/pulls".into())
    );
    assert_eq!(get("/empty"), said(502, "GitHub said 502 to /empty".into()));
    // Not a GitHubError: what fetch or res.json() throw.
    for path in ["/text", "/slow", "/nowhere"] {
        assert!(matches!(get(path), Err(GhError::Thrown(_))), "{path}");
    }
    assert_eq!(get("https://uploads.github.com/x?y=1"), Ok(json!(["a whole URL"])));
    assert_eq!(routes.keys().last().unwrap(), "GET https://uploads.github.com/x?y=1");
    let e: AppError = GhError::GitHub { status: 404, message: "GitHub said 404 to /x".into() }.into();
    assert_eq!(e.to_result(), json!({ "status": "error", "errorMessage": "Server Error" }));
}

// TS: lib/github.ts:148-165, server/handler.ts:98-104
#[test]
fn github_errors_keep_credentials_out_of_diagnostics() {
    let out = Outbound::default();
    out.route(
        Routes::new()
            .on("GET https://api.github.com/body", |_| Ok(Response::new(401, "body-token")))
            .on("GET https://api.github.com/bad-location", |_| {
                Ok(Response::new(302, "body-token").with_header("location", "https://[bad]/?key=location-token"))
            })
            .on("GET https://api.github.com/bad-scheme", |_| {
                Ok(Response::new(302, "body-token")
                    .with_header("location", "ftp://user-token@files.example/?key=location-token"))
            }),
    );
    for (path, diagnostic) in [
        ("/body?key=query-token", "GitHub said 401 to /body"),
        (
            "/bad-location?key=query-token",
            "GitHub request to /bad-location: fetch failed: invalid 302 redirect location",
        ),
        (
            "/bad-scheme?key=query-token",
            "GitHub request to /bad-scheme: fetch failed: unsupported scheme in 302 redirect location",
        ),
    ] {
        let err = gh(&out, path, "Bearer t", Init::default()).unwrap_err();
        let debug = format!("{err:?}");
        let err = AppError::from(err);
        let display = err.to_string();
        assert!(display.starts_with(diagnostic), "{display}");
        for secret in ["body-token", "query-token", "location-token", "user-token", "files.example"] {
            assert!(!debug.contains(secret) && !display.contains(secret));
        }
        assert_eq!(err.to_result(), json!({ "status": "error", "errorMessage": "Server Error" }));
    }
}

// TS: lib/github.ts:170-189
#[test]
fn an_installation_token_is_asked_for_with_the_app_token_and_a_user_token_with_the_code() {
    let out = Outbound::default();
    let routes = out.route(
        Routes::new()
            .json("POST https://api.github.com/app/installations/77/access_tokens", json!({ "token": "ghs_t" }))
            .json("POST https://api.github.com/app/installations/78/access_tokens", json!({}))
            .on("POST https://github.com/login/oauth/access_token", |r| {
                let sent: Value = serde_json::from_str(&r.text()).unwrap();
                Ok(match sent["code"].as_str().unwrap() {
                    "good" => Response::of_json(200, &json!({ "access_token": "ghu_u", "token_type": "bearer" })),
                    "spent" => Response::of_json(200, &json!({ "error": "bad_verification_code" })),
                    "refused" => Response::new(401, "no"),
                    _ => Response::new(200, "not json"),
                })
            }),
    );
    let c = config(PKCS1);
    let before = (now_ms() / 1000.0).floor() - 60.0;
    assert_eq!(installation_token(&out, &c, 77.0), Ok("Bearer ghs_t".into()));
    let after = (now_ms() / 1000.0).floor() - 60.0;
    let asked = &routes.seen()[0];
    assert_eq!((asked.method.as_str(), asked.body.as_ref()), ("POST", None));
    let (_, claims) = read_jwt(asked.header_value("authorization").unwrap().strip_prefix("Bearer ").unwrap());
    let iat = serde_json::from_str::<Value>(&claims).unwrap()["iat"].as_f64().unwrap();
    assert!(before <= iat && iat <= after, "{iat}");
    // An unreadable mint reply cannot supply a credential.
    assert_eq!(installation_token(&out, &c, 78.0), Err(GhError::Interrupted));
    // A key that cannot sign asks GitHub nothing.
    assert!(matches!(installation_token(&out, &config("not a key"), 77.0), Err(GhError::Thrown(_))));
    assert_eq!(routes.seen().len(), 2);

    assert_eq!(user_token(&out, &c, "good"), Ok("Bearer ghu_u".into()));
    let sent = routes.seen().last().unwrap().clone();
    assert_eq!(
        sent.headers,
        headers(&[("accept", "application/json"), ("content-type", "application/json"), ("user-agent", "KRNL-OS")])
    );
    assert_eq!(sent.text(), r#"{"client_id":"client","client_secret":"client-secret","code":"good"}"#);
    assert!(ten_seconds(sent.timeout), "{:?}", sent.timeout);
    let refused = |status: u16| -> Result<String, GhError> {
        Err(GhError::GitHub { status, message: "GitHub did not accept the sign-in code".into() })
    };
    assert_eq!(user_token(&out, &c, "spent"), refused(200));
    assert_eq!(user_token(&out, &c, "refused"), refused(401));
    assert_eq!(user_token(&out, &c, "garbled"), Err(GhError::Interrupted));
}

// TS: lib/github.ts:148 and :180, fetch's `redirect: 'follow'`. GitHub answers 301 for a repository
// that was renamed or moved, as `/repos/${fullName}/pulls` (github.ts:475-477) asks for it by name.
#[test]
fn a_call_to_github_follows_redirects_as_fetch_does() {
    let out = Outbound::default();
    let moved = |status: u16, to: &str| Response::new(status, "").with_header("location", to);
    let routes = out.route(
        Routes::new()
            .on("GET https://api.github.com/repos/krnl/old/pulls", |_| {
                Ok(Response::new(301, r#"{"message":"Moved Permanently"}"#)
                    .with_header("location", "https://api.github.com/repositories/501/pulls?state=closed&page=1"))
            })
            .json("GET https://api.github.com/repositories/501/pulls", json!([{ "number": 9 }]))
            .on("POST https://api.github.com/found", move |_| Ok(moved(302, "/after")))
            .on("POST https://api.github.com/kept", move |_| Ok(moved(307, "/after")))
            .on("POST https://api.github.com/other", move |_| Ok(moved(303, "https://elsewhere.example/landed")))
            .on("GET https://api.github.com/loop/", move |r| {
                let n: usize = r.url.rsplit('/').next().unwrap().parse().unwrap();
                Ok(if n == 21 {
                    Response::of_json(200, &json!({ "hops": n }))
                } else {
                    moved(302, &(n + 1).to_string())
                })
            })
            .on("GET https://api.github.com/nowhere", |_| Ok(Response::new(301, r#"{"message":"Moved"}"#)))
            .on("GET https://api.github.com/ftp", move |_| Ok(moved(302, "ftp://files.example/")))
            .json("GET https://api.github.com/after", json!({ "landed": true }))
            .json("POST https://api.github.com/after", json!({ "posted": true }))
            .json("GET https://elsewhere.example/landed", json!({ "elsewhere": true }))
            .on("POST https://github.com/login/oauth/access_token", move |_| Ok(moved(308, "/login/oauth/token")))
            .json("POST https://github.com/login/oauth/token", json!({ "access_token": "ghu_moved" })),
    );
    let get = |path: &str| gh(&out, path, "Bearer t", Init::default());
    let body = json!({ "title": "x" });
    let post = |path: &str| gh(&out, path, "Bearer t", Init { method: Some("POST"), body: Some(&body) });
    let last = || routes.seen().last().unwrap().clone();

    // The repository by its new id, still with the installation's token.
    assert_eq!(get("/repos/krnl/old/pulls?state=closed&page=1"), Ok(json!([{ "number": 9 }])));
    assert_eq!(
        routes.keys(),
        [
            "GET https://api.github.com/repos/krnl/old/pulls?state=closed&page=1",
            "GET https://api.github.com/repositories/501/pulls?state=closed&page=1",
        ]
    );
    assert_eq!(last().header_value("authorization"), Some("Bearer t"));
    // A 302 to a POST asks again with GET, and without the body or what describes it.
    assert_eq!(post("/found"), Ok(json!({ "landed": true })));
    assert_eq!(
        (last().method.as_str(), last().body.as_ref(), last().header_value("content-type")),
        ("GET", None, None)
    );
    // A 307 asks again just as it asked.
    assert_eq!(post("/kept"), Ok(json!({ "posted": true })));
    assert_eq!(
        (last().text(), last().header_value("content-type")),
        (r#"{"title":"x"}"#.into(), Some("application/json"))
    );
    // A 303 to another origin: GET, and no token.
    assert_eq!(post("/other"), Ok(json!({ "elsewhere": true })));
    assert_eq!((last().method.as_str(), last().header_value("authorization")), ("GET", None));
    assert_eq!(last().header_value("user-agent"), Some("KRNL-OS"));
    // Twenty redirects are followed, and the twenty-first fails the fetch.
    assert_eq!(get("/loop/1"), Ok(json!({ "hops": 21 })));
    assert!(matches!(get("/loop/0"), Err(GhError::Thrown(_))));
    // A redirect with nowhere to go is the answer; one to another scheme fails the fetch.
    assert_eq!(get("/nowhere"), Err(GhError::GitHub { status: 301, message: "GitHub said 301 to /nowhere".into() }));
    assert!(matches!(get("/ftp"), Err(GhError::Thrown(_))));
    // The sign-in code's exchange follows them too.
    assert_eq!(user_token(&out, &config(PKCS1), "good"), Ok("Bearer ghu_moved".into()));
    assert_eq!(last().text(), r#"{"client_id":"client","client_secret":"client-secret","code":"good"}"#);
}

// TS: lib/github.ts:148 and :180, default CORS mode in Node fetch.
#[test]
fn a_github_redirect_with_url_credentials_is_refused_before_sending_the_next_request() {
    let out = Outbound::default();
    let routes = out.route(
        Routes::new()
            .on("GET https://api.github.com/username", |_| {
                Ok(Response::new(302, "").with_header("location", "https://user@api.github.com/after"))
            })
            .on("GET https://api.github.com/password", |_| {
                Ok(Response::new(307, "").with_header("location", "//:pass@elsewhere.example/after"))
            })
            .on("GET https://api.github.com/empty-userinfo", |_| {
                Ok(Response::new(308, "").with_header("location", "//:@api.github.com/after"))
            })
            .on("", |_| Ok(Response::of_json(200, &json!({ "landed": true })))),
    );
    let get = |path| gh(&out, path, "Bearer t", Init::default());
    for (path, status) in [("/username", 302), ("/password", 307)] {
        let err = get(path).unwrap_err();
        assert_eq!(
            err.to_string(),
            format!("GitHub request to {path}: fetch failed: credentials in {status} redirect location")
        );
    }
    assert_eq!(get("/empty-userinfo"), Ok(json!({ "landed": true })));
    assert_eq!(
        routes.keys(),
        [
            "GET https://api.github.com/username",
            "GET https://api.github.com/password",
            "GET https://api.github.com/empty-userinfo",
            "GET https://api.github.com/after",
        ]
    );
}
