//! Where the window lets a link go. The window only ever shows the core, so no other site runs where
//! the launch token is. A web page on another site opens in the system browser instead.

/// The desktop download page, which a page of the core may move the window to.
const RELEASE: &str = "https://github.com/KRNL-Studio/krnl-os-releases/releases/latest";

/// Keep the webview on the core. Hand the fixed download link to the system browser.
///
/// This runs for frames inside the page too, and a frame can move itself without anyone clicking: an
/// agent's widget, say. It also runs first for a click on a link that opens in a new tab, and can't
/// tell the two apart. So only the fixed download link leaves for the browser here. A click on a link
/// to another site reaches `new_window` through `link_script` instead.
pub fn allow_navigation(url: &str, core: &str, open_release: impl FnOnce(&'static str)) -> bool {
    if url == RELEASE {
        open_release(RELEASE);
        return false;
    }
    on_core(url, core)
}

/// Where a request for a new window goes: a link that opens in a new tab, or `window.open`.
#[derive(Debug, PartialEq, Eq)]
pub enum NewWindow {
    /// A page of the core: it opens in another KRNL OS window.
    App,
    /// A web page on another site: it opens in the system browser, at this address.
    Browser(String),
    /// Anything else (another scheme, an address with a password, a blank page): nothing opens.
    Refused,
}

/// What to do with a new window the page asked for at `url`. The core's own pages are checked first,
/// then only a plain http or https address goes to the system browser.
pub fn new_window(url: &str, core: &str) -> NewWindow {
    if on_core(url, core) {
        return NewWindow::App;
    }
    let Ok(parsed) = url::Url::parse(url) else { return NewWindow::Refused };
    let web = matches!(parsed.scheme(), "http" | "https") && parsed.host().is_some();
    // A name and password in the address can disguise where it goes: `https://bank.test@evil.test`.
    let plain = parsed.username().is_empty() && parsed.password().is_none();
    let core_origin = url::Url::parse(core).map(|core| core.origin());
    if !web || !plain || core_origin.is_ok_and(|origin| origin == parsed.origin()) {
        return NewWindow::Refused;
    }
    NewWindow::Browser(parsed.into())
}

/// The script that sends a click on a link to another site to `new_window`, run in the core's own pages
/// and never in a frame on another origin, such as an agent's widget. A link the page handles itself
/// (it calls `preventDefault`) is left alone, and so is a link to the core or to anything but a web page.
/// `window.open` asks for a new window straight away, where a plain click on the link would be stopped
/// by `allow_navigation` first.
pub fn link_script(core: &str) -> String {
    let core = serde_json::to_string(core).expect("a string serialises");
    format!(
        r#"if (window.location.origin === {core}) {{
  window.addEventListener('click', (event) => {{
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || typeof link.href !== 'string') return;
    let url;
    try {{ url = new URL(link.href, window.location.href); }} catch {{ return; }}
    if (url.origin === window.location.origin || !['http:', 'https:'].includes(url.protocol)) return;
    event.preventDefault();
    window.open(url.href, '_blank', 'noopener');
  }});
}}"#
    )
}

fn on_core(url: &str, core: &str) -> bool {
    url.strip_prefix(core).is_some_and(|path| path.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CORE: &str = "http://127.0.0.1:8123";

    #[test]
    fn only_the_desktop_release_opens_in_the_system_browser() {
        let mut opened = Vec::new();
        for (url, stays_in_webview) in [
            ("http://127.0.0.1:8123/download", true),
            (RELEASE, false),
            ("https://github.com/KRNL-Studio/krnl-os-releases/releases/latest?other=1", false),
            ("https://github.com/KRNL-Studio/krnl-os-releases/releases", false),
            ("http://github.com/KRNL-Studio/krnl-os-releases/releases/latest", false),
            // A frame moving itself to another site is stopped, and nothing opens.
            ("https://example.com/", false),
        ] {
            assert_eq!(allow_navigation(url, CORE, |url| opened.push(url)), stays_in_webview);
        }
        assert_eq!(opened, [RELEASE]);
    }

    #[test]
    fn a_link_to_another_site_opens_in_the_system_browser() {
        for (url, opened) in [
            ("https://github.com/KRNL-Studio/atlas/pull/1", "https://github.com/KRNL-Studio/atlas/pull/1"),
            ("http://example.com", "http://example.com/"),
            ("https://claude.com/product/claude-code?a=1#b", "https://claude.com/product/claude-code?a=1#b"),
            (RELEASE, RELEASE),
            // Another port on this computer is another site, not the core.
            ("http://127.0.0.1:9000/", "http://127.0.0.1:9000/"),
            ("http://localhost:8123/", "http://localhost:8123/"),
        ] {
            assert_eq!(new_window(url, CORE), NewWindow::Browser(opened.into()), "{url}");
        }
    }

    #[test]
    fn a_core_page_in_a_new_window_opens_another_app_window() {
        assert_eq!(new_window("http://127.0.0.1:8123/", CORE), NewWindow::App);
        assert_eq!(new_window("http://127.0.0.1:8123/w/acme/issues", CORE), NewWindow::App);
    }

    #[test]
    fn the_link_script_runs_only_on_the_core_and_only_for_web_links_elsewhere() {
        let script = link_script(CORE);
        assert!(script.starts_with(r#"if (window.location.origin === "http://127.0.0.1:8123") {"#), "{script}");
        assert!(script.contains("event.defaultPrevented"), "{script}");
        assert!(script.contains("['http:', 'https:'].includes(url.protocol)"), "{script}");
        assert!(script.contains("url.origin === window.location.origin"), "{script}");
        assert!(script.contains("window.open(url.href, '_blank', 'noopener')"), "{script}");
        // The origin goes in as a JavaScript string, so it can't break out of the comparison.
        assert!(link_script(r#"http://x"); alert(1); ("#)
            .starts_with(r#"if (window.location.origin === "http://x\"); alert(1); (") {"#));
    }

    #[test]
    fn other_schemes_and_disguised_addresses_open_nothing() {
        for url in [
            "about:blank",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "blob:http://127.0.0.1:8123/0b7c",
            "mailto:someone@example.com",
            "krnl://open",
            "ftp://example.com/file",
            "https://bank.example@evil.example/",
            "https://user:secret@example.com/",
            // The core's origin with a name in it is not the core, and must not reach the browser either.
            "http://me@127.0.0.1:8123/",
            // The core without its slash is still the core: it never goes to the browser.
            "http://127.0.0.1:8123?next=1",
            "http://127.0.0.1:81234/",
            "not a url",
            "",
        ] {
            assert_eq!(new_window(url, CORE), NewWindow::Refused, "{url}");
        }
    }
}
