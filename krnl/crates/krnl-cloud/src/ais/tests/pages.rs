//! What a person sees when they let an AI in, in a real browser.
use super::doors::at_its_own_address;
use super::*;
use crate::billing::tests::comp::run_script;

/// Letting an AI in, and giving an older one every space, on a desktop and a phone, light and dark. It needs
/// `atlas-verify.mjs up --preview` and leaves its pictures where the verify skill keeps them.
#[tokio::test]
#[ignore = "Run with the verify skill and Playwright installed in hub"]
async fn ais_browser() {
    for flags in [&[][..], &["--dark"], &["--phone"], &["--phone", "--dark"]] {
        let s = Spaces::start().await;
        let (_, grant) = at_its_own_address(&s, &s.home).await;
        s.sql("UPDATE workspaces SET display_name = 'Harbour & Fennel Design Studio' WHERE display_name = 'Studio'");
        let known = s.register(HOST, "Claude", CLAUDE).await;
        let query = s.query(&known, "read write");
        let elsewhere = "https://assistant.example.test/back";
        let unknown = s.register(HOST, "Claude, the official one from the people who make it", elsewhere).await;
        let encoded = |to: &str| url::form_urlencoded::byte_serialize(to.as_bytes()).collect::<String>();
        let asked = json!({
            "cookie": s.h.signin_as(ALICE, person(ALICE)).await,
            "consent": format!("/connect/mcp?{query}"),
            "unknown": format!("/connect/mcp?{}", s.query(&unknown, "read").replace(&encoded(CLAUDE), &encoded(elsewhere))),
            "widen": format!("/connect/mcp?space={}&connection={grant}", s.home.id),
        });
        run_script("krnl/tools/cloud-ais.mjs", flags, s.gateway.address, ("TEST_AIS", asked.to_string())).await;
        assert_eq!(s.one::<i64>("SELECT count(*) FROM ai_connections"), 2);
    }
}
