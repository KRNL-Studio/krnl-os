//! Where OAuth's issuer and audience come from, and the checks on the addresses an OAuth client names.
//! TS: hub/server/mcpConfig.ts
//!
//! The origin is read from configuration on every call, never from a request's `Host` (D7).

use std::collections::BTreeSet;
use std::sync::{Arc, OnceLock, RwLock};

use regex::Regex;
use url::Url;

use super::js::{js_len, js_space};

/// Where mcpConfig.ts reads `process.env`.
pub(crate) type Env = dyn Fn(&str) -> Option<String> + Send + Sync;

/// What one app reads as mcpConfig.ts's `process.env` (`App::mcp`): the process environment, unless the
/// app was given its own address (`App::set_mcp_origin`, which the desktop does with its loopback port).
pub(crate) struct Config(RwLock<Arc<Env>>);

impl Default for Config {
    fn default() -> Self {
        Config(RwLock::new(Arc::new(process_env)))
    }
}

impl Config {
    /// The configuration as it is now.
    pub(crate) fn env(&self) -> Arc<Env> {
        self.0.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Reads `env` from now on.
    pub(crate) fn set(&self, env: impl Fn(&str) -> Option<String> + Send + Sync + 'static) {
        *self.0.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(env);
    }

    /// `origin` alone, as `ATLAS_MCP_DEV_ORIGIN` with `ATLAS_PUBLIC_URL` and `VERCEL` unset: whatever the
    /// process environment says is no longer read.
    pub(crate) fn serve_at(&self, origin: &str) {
        let origin = origin.to_owned();
        self.set(move |name| (name == "ATLAS_MCP_DEV_ORIGIN").then(|| origin.clone()));
    }

    /// configuredMcpOrigin() as this app is configured.
    pub(crate) fn origin(&self) -> Result<String, &'static str> {
        configured_mcp_origin(&*self.env())
    }

    /// mcpResource() as this app is configured.
    pub(crate) fn resource(&self) -> Result<String, &'static str> {
        mcp_resource(&*self.env())
    }
}

/// `process.env`, read on every call as mcpConfig.ts reads it.
#[cfg(not(test))]
pub(crate) fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// The tests' process environment, as mcpOAuth.test.ts:23 stubs it for every connection:
/// `vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test')`. Tests of other configurations pass their own `Env`.
#[cfg(test)]
pub(crate) fn process_env(name: &str) -> Option<String> {
    (name == "ATLAS_PUBLIC_URL").then(|| "https://atlas.test".to_owned())
}

/// OAuth's issuer and audience come from deployment configuration, never a request. The error is the
/// message the TS throws (`new URL`'s TypeError says "Invalid URL").
/// TS: mcpConfig.ts:2 configuredMcpOrigin
pub(crate) fn configured_mcp_origin(env: &Env) -> Result<String, &'static str> {
    let configured = env("ATLAS_PUBLIC_URL");
    // `!process.env.VERCEL && !configured`: unset and empty are both false.
    let development = if env("VERCEL").is_none_or(|v| v.is_empty()) && configured.as_deref().is_none_or(str::is_empty) {
        env("ATLAS_MCP_DEV_ORIGIN")
    } else {
        None
    };
    // `configured ?? development`: an empty ATLAS_PUBLIC_URL is kept, and refused below.
    let Some(value) = configured.or_else(|| development.clone()).filter(|v| !v.is_empty()) else {
        return Err("Configure ATLAS_PUBLIC_URL for remote MCP");
    };
    let url = Url::parse(&value).map_err(|_| "Invalid URL")?;
    if !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || url.path() != "/"
    {
        return Err("MCP public URL must be an origin");
    }
    let from_development = development.is_some_and(|d| !d.is_empty());
    if url.scheme() != "https" && !(from_development && url.scheme() == "http" && is_loopback_redirect(&value)) {
        return Err("MCP public URL must use HTTPS");
    }
    Ok(url.origin().ascii_serialization())
}

/// TS: mcpConfig.ts:16 isLoopbackRedirect. Case is ASCII-only, as a regex without the `u` flag folds it.
pub(crate) fn is_loopback_redirect(value: &str) -> bool {
    static LOOPBACK: OnceLock<Regex> = OnceLock::new();
    LOOPBACK
        .get_or_init(|| {
            Regex::new(r"(?i-u)^http://(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:[/?]|$)").expect("pattern")
        })
        .is_match(value)
}

/// Apps KRNL OS knows by one whole address, compared as it is written. The first uses a scheme of the app's own,
/// which any program on a computer can claim, so no other address with a scheme like it is let in: each is added
/// here by hand. Cursor sends both, with a loopback one, when it registers. hub/shared/mcpRequest.ts has the same list.
const APP_ADDRESSES: [(&str, &str); 2] = [
    ("cursor://anysphere.cursor-mcp/oauth/callback", "Cursor"),
    ("https://www.cursor.com/agents/mcp/oauth/callback", "Cursor"),
];

fn known_app(address: &str) -> Option<&'static str> {
    APP_ADDRESSES.iter().find(|(a, _)| *a == address).map(|(_, name)| *name)
}

/// TS: mcpConfig.ts:20 validRedirect. The value's type is checked by the caller.
pub(crate) fn valid_redirect(value: &str) -> bool {
    if known_app(value).is_some() {
        return true;
    }
    if js_len(value) > 2048 || value.chars().any(|c| js_space(c) || c == '\\' || (c as u32) < 32 || c as u32 == 127) {
        return false;
    }
    let Ok(url) = Url::parse(value) else { return false };
    url.host_str().is_some_and(|h| !h.is_empty())
        && url.fragment().is_none_or(str::is_empty)
        && !value.contains('#')
        && url.username().is_empty()
        && url.password().is_none_or(str::is_empty)
        && (url.scheme() == "https" || (url.scheme() == "http" && is_loopback_redirect(value)))
}

/// Apps KRNL OS recognises by where they send the person back to. Exact addresses only: a lookalike or a
/// subdomain is not on the list. Being on it means the code goes to that app and nowhere else, not that
/// the app's own name is true. TS: mcpConfig.ts:45
const VERIFIED_HOSTS: [(&str, &str); 3] = [
    ("claude.ai", "Claude"),
    // Anthropic documents both for Claude's connector callback.
    ("claude.com", "Claude"),
    ("chatgpt.com", "ChatGPT"),
];

/// The name KRNL OS vouches for, or None when it does not know where this returns to. Claude Code and
/// Codex return to a port on the person's own computer, so any such address counts: the code never leaves
/// the device. TS: mcpConfig.ts:54 verifiedApp
pub fn verified_app(redirect_uri: &str) -> Option<&'static str> {
    if is_loopback_redirect(redirect_uri) {
        return Some("an app on this device, such as Claude Code or Codex");
    }
    if let Some(name) = known_app(redirect_uri) {
        return Some(name);
    }
    let url = Url::parse(redirect_uri).ok()?;
    // `!url.port`: a default port reads as none, here as there.
    if url.scheme() != "https" || url.port().is_some() {
        return None;
    }
    let host = url.host_str()?;
    VERIFIED_HOSTS.iter().find(|(h, _)| *h == host).map(|(_, name)| *name)
}

/// TS: mcpConfig.ts:64 mcpResource
pub(crate) fn mcp_resource(env: &Env) -> Result<String, &'static str> {
    Ok(format!("{}/api/mcp", configured_mcp_origin(env)?))
}

/// The Atlas scopes in an OAuth request. Scopes Atlas does not define (offline_access, openid,
/// profile…) are ignored rather than refused: clients add them by default, and every grant already
/// carries a refresh token. No Atlas scope means read. TS: mcpConfig.ts:69 knownScopes
pub fn known_scopes(value: Option<&str>) -> Option<BTreeSet<&'static str>> {
    let Some(value) = value else { return Some(BTreeSet::from(["read"])) };
    if js_len(value) > 1000 {
        return None;
    }
    let known: BTreeSet<&'static str> = value
        .split(js_space)
        .filter_map(|scope| match scope {
            "read" => Some("read"),
            "write" => Some("write"),
            _ => None,
        })
        .collect();
    Some(if known.is_empty() { BTreeSet::from(["read"]) } else { known })
}

/// RFC 8707: an omitted resource means this server's MCP endpoint; a trailing slash is the same one.
/// TS: mcpConfig.ts:77 sameResource
pub fn same_resource(value: Option<&str>, resource: &str) -> bool {
    value.is_none_or(str::is_empty) || value.is_some_and(|v| v.trim_end_matches('/') == resource)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(vars: &[(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> + Send + Sync {
        let vars = vars.to_vec();
        move |name: &str| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).to_owned())
    }

    // TS: server/mcp.test.ts:291-304
    #[test]
    fn canonical_audience_requires_https_configuration_and_dev_override_is_loopback_only_and_disabled_on_vercel() {
        assert_eq!(
            configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", "https://atlas.test/")])).as_deref(),
            Ok("https://atlas.test")
        );
        assert!(configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", "http://remote.test")]))
            .unwrap_err()
            .contains("HTTPS"));
        let development = [("ATLAS_MCP_DEV_ORIGIN", "http://127.0.0.1:5173"), ("VERCEL", "")];
        // An empty canonical value is invalid, never a fallback.
        assert!(configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", ""), development[0], development[1]])).is_err());
        assert_eq!(configured_mcp_origin(&env(&development)).as_deref(), Ok("http://127.0.0.1:5173"));
        assert!(configured_mcp_origin(&env(&[development[0], ("VERCEL", "1")])).is_err());
    }

    // TS: mcpConfig.ts:2-13, each refusal's message, and the resource after the origin.
    #[test]
    fn each_refused_configuration_says_why() {
        assert_eq!(configured_mcp_origin(&env(&[])), Err("Configure ATLAS_PUBLIC_URL for remote MCP"));
        assert_eq!(configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", "not a url")])), Err("Invalid URL"));
        for not_origin in [
            "https://u@atlas.test",
            "https://u:p@atlas.test",
            "https://atlas.test/x",
            "https://atlas.test/?a",
            "https://atlas.test/#a",
        ] {
            assert_eq!(
                configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", not_origin)])),
                Err("MCP public URL must be an origin"),
                "{not_origin}"
            );
        }
        // `?` and `#` alone leave search and hash empty.
        assert_eq!(
            configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", "https://atlas.test/?#")])).as_deref(),
            Ok("https://atlas.test")
        );
        // The development origin is loopback only, and only when ATLAS_PUBLIC_URL is unset.
        assert_eq!(
            configured_mcp_origin(&env(&[("ATLAS_MCP_DEV_ORIGIN", "http://remote.test")])),
            Err("MCP public URL must use HTTPS")
        );
        assert_eq!(
            configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", "http://127.0.0.1:5173")])),
            Err("MCP public URL must use HTTPS")
        );
        assert_eq!(
            configured_mcp_origin(&env(&[("ATLAS_MCP_DEV_ORIGIN", "http://LOCALHOST:7")])).as_deref(),
            Ok("http://localhost:7")
        );
        assert_eq!(
            configured_mcp_origin(&env(&[("ATLAS_PUBLIC_URL", "https://atlas.test:443")])).as_deref(),
            Ok("https://atlas.test")
        );
        assert_eq!(
            mcp_resource(&env(&[("ATLAS_MCP_DEV_ORIGIN", "http://[::1]:5173/")])).as_deref(),
            Ok("http://[::1]:5173/api/mcp")
        );
        assert_eq!(mcp_resource(&process_env).as_deref(), Ok("https://atlas.test/api/mcp"));
    }

    // TS: server/mcp.test.ts:306-325
    #[test]
    fn registered_callbacks_are_exact_https_or_explicit_loopback_http_urls() {
        for value in
            ["https://client.test/cb", "http://localhost:1234/cb", "http://127.0.0.1:1234/cb", "http://[::1]:1234/cb"]
        {
            assert!(valid_redirect(value), "{value}");
        }
        for value in [
            "javascript:alert(1)",
            "https://user:pass@client.test/cb",
            "https://client.test/cb#fragment",
            "http://localhost.other.test/cb",
            "http://127.1/cb",
            "http://2130706433/cb",
            "https://client.test\\@other.test/cb",
            " https://client.test/cb",
        ] {
            assert!(!valid_redirect(value), "{value}");
        }
    }

    #[test]
    fn cursor_returns_to_its_own_address_and_to_nothing_like_it() {
        for exact in
            ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback"]
        {
            assert!(valid_redirect(exact), "{exact}");
            assert_eq!(verified_app(exact), Some("Cursor"), "{exact}");
        }
        for other in [
            "cursor://anysphere.cursor-mcp/oauth/callback/",
            "cursor://anysphere.cursor-mcp/oauth",
            "cursor://anysphere.cursor-mcp/oauth/callback/../callback",
            "cursor://anysphere.cursor-deeplink/oauth/callback",
            "cursor://evil.cursor-mcp/oauth/callback",
            "cursor://anysphere.cursor-mcp:1/oauth/callback",
            "cursor://me@anysphere.cursor-mcp/oauth/callback",
            "cursor://anysphere.cursor-mcp/oauth/Callback",
            "Cursor://anysphere.cursor-mcp/oauth/callback",
            "cursor://Anysphere.cursor-mcp/oauth/callback",
            "cursor://anysphere.cursor-mcp/oauth/callback?to=x",
            "cursor://anysphere.cursor-mcp/oauth/callback?",
            "cursor://anysphere.cursor-mcp/oauth/callback#",
            " cursor://anysphere.cursor-mcp/oauth/callback",
            "cursor-dev://anysphere.cursor-mcp/oauth/callback",
            "vscode://anysphere.cursor-mcp/oauth/callback",
            "grok://anysphere.cursor-mcp/oauth/callback",
            "http://anysphere.cursor-mcp/oauth/callback",
        ] {
            assert!(!valid_redirect(other), "{other}");
            assert_eq!(verified_app(other), None, "{other}");
        }
        // Any HTTPS address may register, but only the whole one is called Cursor.
        for other in ["https://www.cursor.com/other", "https://cursor.com/agents/mcp/oauth/callback"] {
            assert_eq!(verified_app(other), None, "{other}");
        }
    }

    // code.visualstudio.com/api/extension-guides/ai/mcp. The page at vscode.dev passes the answer on, so it is not vouched for.
    #[test]
    fn vs_code_returns_to_this_computer_or_to_its_own_page() {
        let (loopback, page) = ("http://127.0.0.1:33418/", "https://vscode.dev/redirect");
        assert!(valid_redirect(loopback) && valid_redirect(page));
        assert!(verified_app(loopback).is_some_and(|name| name.contains("this device")));
        assert_eq!(verified_app(page), None);
    }

    // TS: mcpConfig.ts:21-26, the length and the characters checked before parsing.
    #[test]
    fn a_callback_is_refused_for_its_length_and_its_characters() {
        let long = format!("https://client.test/{}", "a".repeat(2048 - 20));
        assert!(valid_redirect(&long));
        assert!(!valid_redirect(&format!("{long}a")));
        for c in ['\u{0}', '\u{1f}', '\u{7f}', '\u{a0}', '\u{feff}', '\u{2028}'] {
            assert!(!valid_redirect(&format!("https://client.test/c{c}b")), "{:?}", c);
        }
        // U+0085 is not JavaScript whitespace, and the URL parser escapes it.
        assert!(valid_redirect("https://client.test/c\u{85}b"));
        assert!(!valid_redirect("https://client.test/cb#"));
        // A case-folded long s is not an ASCII s, as without the `u` flag.
        assert!(!is_loopback_redirect("http://localho\u{17f}t/cb"));
        assert!(is_loopback_redirect("HTTP://LocalHost?x"));
    }

    // TS: convex/mcpOAuth.test.ts:425-446
    #[test]
    fn the_app_krnl_os_vouches_for_comes_from_where_it_returns_to_never_from_the_name_it_gives() {
        assert_eq!(verified_app("https://claude.ai/api/mcp/auth_callback"), Some("Claude"));
        assert_eq!(verified_app("https://claude.com/api/mcp/auth_callback"), Some("Claude"));
        assert_eq!(verified_app("https://chatgpt.com/connector_platform_oauth_redirect"), Some("ChatGPT"));
        for device in
            ["http://127.0.0.1:45678/callback", "http://localhost:6274/oauth/callback", "http://[::1]:5000/cb"]
        {
            assert!(verified_app(device).is_some_and(|name| name.contains("this device")), "{device}");
        }
        for other in [
            "https://claude.ai.evil.example/cb",
            "https://evilclaude.ai/cb",
            "https://sub.claude.ai/cb",
            "https://claude.ai:8443/cb",
            "https://example.com/claude.ai",
            "https://constructor/cb",
            "https://localhost/cb",
            "http://claude.ai/cb",
            "http://127.0.0.1.evil.example/cb",
            "http://localhost@evil.example/cb",
            "not a url",
        ] {
            assert_eq!(verified_app(other), None, "{other}");
        }
    }

    // TS: mcpConfig.ts:69-79
    #[test]
    fn scopes_keep_read_and_write_and_a_resource_ignores_trailing_slashes() {
        let set = |s: &[&'static str]| Some(s.iter().copied().collect::<BTreeSet<_>>());
        assert_eq!(known_scopes(None), set(&["read"]));
        assert_eq!(known_scopes(Some("")), set(&["read"]));
        assert_eq!(known_scopes(Some("offline_access openid")), set(&["read"]));
        assert_eq!(known_scopes(Some(" write\u{feff}read\t")), set(&["read", "write"]));
        assert_eq!(known_scopes(Some("Write")), set(&["read"]));
        assert_eq!(known_scopes(Some(&"a".repeat(1000))), set(&["read"]));
        assert_eq!(known_scopes(Some(&"a".repeat(1001))), None);
        let resource = "https://atlas.test/api/mcp";
        assert!(same_resource(None, resource) && same_resource(Some(""), resource));
        assert!(same_resource(Some("https://atlas.test/api/mcp///"), resource));
        assert!(!same_resource(Some("https://atlas.test/api/mcp/x"), resource));
        assert!(!same_resource(Some("/"), resource));
    }
}
