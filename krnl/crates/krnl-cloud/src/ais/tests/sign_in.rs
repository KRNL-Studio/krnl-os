//! The page, the codes and the tokens, and what each refuses.
use super::*;

#[tokio::test]
async fn a_person_lets_an_ai_in_once_and_sees_which_spaces_it_reaches() {
    let s = Spaces::start().await;
    let cookie = s.h.signin_as(ALICE, person(ALICE)).await;
    let client = s.register(HOST, "Claude <b>", CLAUDE).await;
    let query = s.query(&client, "read write");

    // The address says where its sign-in is, and the sign-in leads to the page.
    let (status, headers, _) =
        s.send(Request::post("/api/mcp").header(header::HOST, HOST).body(Body::from("{}")).unwrap()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let ask = headers[header::WWW_AUTHENTICATE].to_str().unwrap();
    assert!(ask.contains(&format!("{ORIGIN}/.well-known/oauth-protected-resource")), "{ask}");
    let (_, _, server) = s.send(get_request("/.well-known/oauth-authorization-server", None)).await;
    let server: Value = serde_json::from_str(&server).unwrap();
    assert_eq!(server["token_endpoint"], format!("{ORIGIN}/api/mcp/token"));
    let (status, headers, _) = s.send(get_request(&format!("/api/mcp/authorize?{query}"), None)).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(headers[header::LOCATION], format!("{ORIGIN}/connect/mcp?{query}"));

    let (_, headers, html) = s.send(get_request(&format!("/connect/mcp?{query}"), Some(&cookie))).await;
    ui_tests::check_shell(&html, headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap());
    for words in ["claude.ai", "Verified as Claude", "Claude &lt;b&gt;", "Alice's own", "Studio", "Client", "alice@"] {
        assert!(html.contains(words), "{words}");
    }
    assert!(!html.contains("Claude <b>"));

    // Deny sends it back with nothing, and makes nothing.
    let back = s.review(&cookie, &query, "deny").await;
    assert_eq!(back["error"], "access_denied");
    assert!(!back.contains_key("code"));
    assert_eq!(s.one::<i64>("SELECT count(*) FROM ai_connections"), 0);

    let ai = s.connect(ALICE, "write").await;
    let (_, tools) = s.rpc(HOST, &ai, "tools/list", json!({})).await;
    let tools = tools["result"]["tools"].as_array().unwrap().clone();
    assert!(tools.iter().all(|t| t["inputSchema"]["properties"].get("space").is_some()));
    // Nothing kept here could be used as a secret.
    let kept: String = s.one("SELECT group_concat(hex(digest)) FROM ai_tokens");
    assert!(!kept.contains(&ai.access) && !kept.contains(&ai.refresh));
}

#[tokio::test]
async fn someone_signed_out_signs_in_and_comes_back_to_the_same_request() {
    let s = Spaces::start().await;
    let client = s.register(HOST, "Claude", CLAUDE).await;
    let query = s.query(&client, "read");
    let reply = s.h.request(get_request(&format!("/connect/mcp?{query}"), None)).await;
    assert_eq!(reply.status(), StatusCode::SEE_OTHER);
    let flow = Harness::read_flow(&reply, reply.headers()[header::LOCATION].to_str().unwrap(), false);
    let code = s.h.workos.code_for_profile(&flow, ALICE, person(ALICE), |_| {});
    let reply = s.h.request(flow.callback(&code)).await;
    assert_eq!(reply.headers()[header::LOCATION], format!("/connect/mcp?{query}"));
    let cookie = issued_cookie(&reply, SESSION_COOKIE);
    let html = read_body(s.h.request(get_request(&format!("/connect/mcp?{query}"), Some(&cookie))).await).await;
    // It asked to read, so the page does not offer more.
    assert!(html.contains("Allow read only") && !html.contains(r#"value="write""#));
}

#[tokio::test]
async fn a_request_that_is_not_the_clients_own_never_reaches_a_button() {
    let s = Spaces::start().await;
    let cookie = s.h.signin_as(ALICE, person(ALICE)).await;
    let client = s.register(HOST, "Claude", CLAUDE).await;
    let good = s.query(&client, "read");
    let other = s.register(HOST, "Other", "https://other.example.test/back").await;
    let to = url::form_urlencoded::byte_serialize(CLAUDE.as_bytes()).collect::<String>();
    let bad = [
        good.replace(&client, &other),
        good.replace(&client, "atlas_client_unknown"),
        good.replace(&to, "https%3A%2F%2Fevil.example.test%2F"),
        good.replace("S256", "plain"),
        good.replace("response_type=code", "response_type=token"),
        good.replace("app.krnlcloud.test", "alice.krnlcloud.test"),
        format!("{good}&redirect_uri={to}"),
    ];
    for query in bad {
        for cookie in [Some(&*cookie), None] {
            let (status, headers, html) = s.send(get_request(&format!("/connect/mcp?{query}"), cookie)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{query}");
            assert!(!headers.contains_key(header::LOCATION) && !html.contains("<form"), "{query}");
        }
    }
    // The form is checked again, and needs the page's own origin, session and token.
    let (_, _, html) = s.send(get_request(&format!("/connect/mcp?{good}"), Some(&cookie))).await;
    let fields: Vec<(String, String)> = url::form_urlencoded::parse(good.as_bytes()).into_owned().collect();
    let press = |origin: &str, token: Option<&str>, edit: &dyn Fn(&str, &str) -> String, decision: &str| {
        let mut all: Vec<(String, String)> = fields.iter().map(|(k, v)| (k.clone(), edit(k, v))).collect();
        all.push(("decision".into(), decision.into()));
        let all: Vec<(&str, &str)> = all.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        form_request("/connect/mcp", &cookie, origin, token, &all)
    };
    let same = |_: &str, v: &str| v.to_owned();
    let moved = |k: &str, v: &str| if k == "redirect_uri" { "https://evil.example.test/".into() } else { v.to_owned() };
    let token = Some(csrf(&html));
    let bob = s.h.signin_as(BOB, person(BOB)).await;
    let (_, _, bobs) = s.send(get_request(&format!("/connect/mcp?{good}"), Some(&bob))).await;
    let mut none = press(ORIGIN, token, &same, "read");
    none.headers_mut().remove(header::ORIGIN);
    for (request, status) in [
        (press("https://alice.krnlcloud.test", token, &same, "read"), StatusCode::FORBIDDEN),
        (press(ORIGIN, None, &same, "read"), StatusCode::FORBIDDEN),
        (press(ORIGIN, Some(csrf(&bobs)), &same, "read"), StatusCode::FORBIDDEN),
        (none, StatusCode::FORBIDDEN),
        (press(ORIGIN, token, &moved, "read"), StatusCode::BAD_REQUEST),
        // It asked to read. A form that says more is refused.
        (press(ORIGIN, token, &same, "write"), StatusCode::BAD_REQUEST),
        (press(ORIGIN, token, &same, "maybe"), StatusCode::BAD_REQUEST),
    ] {
        assert_eq!(s.h.request(request).await.status(), status);
    }
    assert_eq!(s.one::<i64>("SELECT count(*) FROM ai_connections"), 0);
}

#[tokio::test]
async fn a_code_works_once_for_its_own_client_and_a_second_use_ends_the_connection() {
    let s = Spaces::start().await;
    let cookie = s.h.signin_as(ALICE, person(ALICE)).await;
    let client = s.register(HOST, "Claude", CLAUDE).await;
    let other = s.register(HOST, "Other", CLAUDE).await;
    let code = s.review(&cookie, &s.query(&client, "read"), "read").await["code"].clone();
    let wrong = |key: &'static str, value: String| {
        let mut form = HashMap::from([
            ("grant_type", "authorization_code".to_owned()),
            ("client_id", client.clone()),
            ("code", code.clone()),
            ("redirect_uri", CLAUDE.to_owned()),
            ("code_verifier", VERIFIER.to_owned()),
        ]);
        form.insert(key, value);
        form
    };
    for form in [
        wrong("client_id", other.clone()),
        wrong("code_verifier", VERIFIER.replace('a', "b")),
        wrong("redirect_uri", "https://claude.ai/other".into()),
        wrong("resource", "https://alice.krnlcloud.test/api/mcp".into()),
        wrong("scope", "write".into()),
    ] {
        let form: Vec<(&str, &str)> = form.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let (status, body) = s.token(HOST, &form).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{form:?}");
        assert!(body.get("access_token").is_none());
    }
    let (status, tokens) = s.trade(&client, &code).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    let ai = Ai::from(client.clone(), &tokens);
    assert!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await.is_ok());

    assert_eq!(s.trade(&client, &code).await.1["error"], "invalid_grant");
    assert_eq!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await, Err("401".into()));
    assert_eq!(s.refresh(HOST, &ai).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn two_refreshes_at_once_never_leave_two_live_tokens() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    let next = Ai::from(ai.client.clone(), &s.refresh(HOST, &ai).await.1);
    assert!(s.tool(&next, "projects", json!({ "space": "Studio" })).await.is_ok());

    let (a, b) = tokio::join!(s.refresh(HOST, &next), s.refresh(HOST, &next));
    let mut both = [a.0.as_u16(), b.0.as_u16()];
    both.sort_unstable();
    assert_eq!(both, [200, 400]);
    // Nobody can tell which of the two was the thief, so both are out.
    let won = Ai::from(ai.client.clone(), if a.0 == StatusCode::OK { &a.1 } else { &b.1 });
    for old in [&ai, &next, &won] {
        assert_eq!(s.tool(old, "projects", json!({ "space": "Studio" })).await, Err("401".into()));
        assert_eq!(s.refresh(HOST, old).await.0, StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn tokens_run_out_and_nobody_elses_sign_in_opens_the_address() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "read").await;
    // A token of a core is not one of ours, and ours opens no core by itself.
    let made_up = Ai { access: format!("atlas_mcp_{}", random_token()), ..ai.clone() };
    assert_eq!(s.tool(&made_up, "projects", json!({})).await, Err("401".into()));
    let refresh_as_access = Ai { access: ai.refresh.clone(), ..ai.clone() };
    assert_eq!(s.tool(&refresh_as_access, "projects", json!({})).await, Err("401".into()));
    assert_eq!(s.tool_at(&s.home.host, &ai, "projects", json!({})).await, Err("401".into()));

    s.sql("UPDATE ai_tokens SET expires_at = 1 WHERE kind = 'access'");
    assert_eq!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await, Err("401".into()));
    let ai = Ai::from(ai.client.clone(), &s.refresh(HOST, &ai).await.1);
    assert!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await.is_ok());
    s.sql("UPDATE ai_tokens SET expires_at = 1");
    assert_eq!(s.refresh(HOST, &ai).await.0, StatusCode::BAD_REQUEST);
}
