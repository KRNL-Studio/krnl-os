//! Where the window lets a link go. The window only ever shows the core, so no other site runs where
//! the launch token is. A web page on another site opens in the system browser instead, and an email or
//! phone link the person clicks opens in the system's mail or phone app.

/// The desktop download page, which a page of the core may move the window to.
pub const RELEASE: &str = "https://github.com/KRNL-Studio/krnl-os-releases/releases/latest";

/// Keep the webview on the core. Hand the fixed download link to the system browser.
///
/// This runs for frames inside the page too, and a frame can move itself without anyone clicking: an
/// agent's widget, say. It also runs first for a click on a link that opens in a new tab, and can't
/// tell the two apart. So only the fixed download link leaves for the browser here. A click on a link
/// to another site reaches `new_window` through `link_script` instead.
///
/// A `blob:` link is stopped too, even one the core's page made: a file the page makes is saved through
/// page_file.rs, never downloaded by the window.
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
    /// A `mailto:` or `tel:` link the person clicked in the core's page (`link_script`): it opens in the
    /// system's mail or phone app.
    System(String),
    /// Anything else (another scheme, an address with a password, a blank page): nothing opens.
    Refused,
}

/// The core's address `link_script` sends a clicked email or phone link to, never a page of the core.
const SYSTEM_OPEN: &str = "/__krnl/system-open";

/// The longest email or phone link handed to the system.
const LONGEST_SYSTEM_LINK: usize = 2048;

/// The key `link_script` puts on a clicked email or phone link, made from this launch's token. Only the
/// core's own page knows it: a frame on another origin (an agent's widget) can't open a mail or phone app
/// by itself, with or without a click.
pub fn click_key(token: &str) -> String {
    use sha2::Digest;
    hex::encode(&sha2::Sha256::digest(format!("krnl-desktop system-open {token}"))[..16])
}

/// What to do with a new window the page asked for at `url`. A clicked email or phone link is checked
/// first, then the core's own pages, then only a plain http or https address goes to the system browser.
pub fn new_window(url: &str, core: &str, key: &str) -> NewWindow {
    if let Some(asked) = url.strip_prefix(core).filter(|rest| rest.starts_with(SYSTEM_OPEN)) {
        return system_link(asked, key).map_or(NewWindow::Refused, NewWindow::System);
    }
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
/// by `allow_navigation` first. A `mailto:` or `tel:` link the person clicked (a click the browser made,
/// not a script) goes to the core's `SYSTEM_OPEN` address with `key` (`click_key`), for `new_window` to hand
/// to the system.
pub fn link_script(core: &str, key: &str) -> String {
    let opener = serde_json::to_string(&format!("{core}{SYSTEM_OPEN}")).expect("a string serialises");
    let core = serde_json::to_string(core).expect("a string serialises");
    let key = serde_json::to_string(key).expect("a string serialises");
    format!(
        r#"if (window.location.origin === {core}) {{
  window.addEventListener('click', (event) => {{
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || typeof link.href !== 'string') return;
    let url;
    try {{ url = new URL(link.href, window.location.href); }} catch {{ return; }}
    if (['mailto:', 'tel:'].includes(url.protocol)) {{
      event.preventDefault();
      if (!event.isTrusted) return;
      const query = new URLSearchParams({{ key: {key}, to: url.href }});
      window.open({opener} + '?' + query.toString(), '_blank', 'noopener');
      return;
    }}
    if (url.origin === window.location.origin || !['http:', 'https:'].includes(url.protocol)) return;
    event.preventDefault();
    window.open(url.href, '_blank', 'noopener');
  }});
}}"#
    )
}

/// The email or phone link in `asked` (the path and query after the core's origin), when it carries this
/// launch's key and is a plain `mailto:` or `tel:` address.
fn system_link(asked: &str, key: &str) -> Option<String> {
    let asked = url::Url::parse("http://core.invalid").ok()?.join(asked).ok()?;
    if asked.path() != SYSTEM_OPEN || asked.fragment().is_some() {
        return None;
    }
    let (mut given, mut to) = (None, None);
    for (name, value) in asked.query_pairs() {
        let slot = match name.as_ref() {
            "key" => &mut given,
            "to" => &mut to,
            _ => return None,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    if given.as_deref() != Some(key) || key.is_empty() {
        return None;
    }
    let link = url::Url::parse(&to?).ok()?;
    // Only the address: a mail link's query can carry headers a mail app acts on (`attach=`), and a cell
    // never makes one. The characters are those of an email address or a phone number, so no opener, and no
    // shell an older `xdg-open` passes the link through, reads anything else in it.
    let opened = match link.scheme() {
        "mailto" => {
            let path = link.path();
            let mail = |c: char| c.is_ascii_alphanumeric() || "@.+-_%,!#*/=^{}~".contains(c);
            (!path.is_empty() && path.chars().all(mail)).then(|| link.to_string())
        }
        "tel" => phone(link.path()).map(|number| format!("tel:{number}")),
        _ => None,
    }?;
    let plain = link.query().is_none() && link.fragment().is_none();
    // It starts with its scheme, so it is never read as one of the opener's options.
    (plain && opened.len() <= LONGEST_SYSTEM_LINK).then_some(opened)
}

/// A character of a phone number, as a `tel:` link spells it.
fn phone_char(c: char) -> bool {
    c.is_ascii_digit() || "+()*#.-".contains(c)
}

/// The phone number in a `tel:` link's path, with any extension written as RFC 3966 has it (`;ext=12`). An
/// extension may come as `;ext=12`, `ext.12`, `ext12` or `x12`, in any case, as a number typed into a cell
/// often has one. Anything else after the number is refused. The `;ext=` is the only character outside a
/// number's own that reaches the opener, and a shell would read it as setting a variable, nothing more.
fn phone(path: &str) -> Option<String> {
    let (number, rest) = path.split_at(path.find(|c: char| !phone_char(c)).unwrap_or(path.len()));
    if !number.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }
    if rest.is_empty() {
        return Some(number.to_owned());
    }
    let rest = rest.to_ascii_lowercase();
    let extension = [";ext=", "ext.", "ext", "x"].iter().find_map(|mark| rest.strip_prefix(mark))?;
    let digits = (1..=10).contains(&extension.len()) && extension.bytes().all(|b| b.is_ascii_digit());
    digits.then(|| format!("{number};ext={extension}"))
}

fn on_core(url: &str, core: &str) -> bool {
    url.strip_prefix(core).is_some_and(|path| path.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CORE: &str = "http://127.0.0.1:8123";
    const KEY: &str = "0123456789abcdef0123456789abcdef";

    /// What the link script asks for when `to` is clicked, with `key`.
    fn clicked(to: &str, key: &str) -> String {
        let query: String =
            url::form_urlencoded::Serializer::new(String::new()).append_pair("key", key).append_pair("to", to).finish();
        format!("{CORE}{SYSTEM_OPEN}?{query}")
    }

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
            // A file the page made is saved through page_file.rs, never by the window: no blob passes.
            ("blob:http://127.0.0.1:8123/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11", false),
            ("blob:http://127.0.0.1:9000/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11", false),
            ("blob:https://example.com/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11", false),
            ("blob:null/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11", false),
            ("data:text/html,<p>hi</p>", false),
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
            assert_eq!(new_window(url, CORE, KEY), NewWindow::Browser(opened.into()), "{url}");
        }
    }

    #[test]
    fn a_core_page_in_a_new_window_opens_another_app_window() {
        assert_eq!(new_window("http://127.0.0.1:8123/", CORE, KEY), NewWindow::App);
        assert_eq!(new_window("http://127.0.0.1:8123/w/acme/issues", CORE, KEY), NewWindow::App);
    }

    #[test]
    fn the_link_script_runs_only_on_the_core_and_only_for_web_links_elsewhere() {
        let script = link_script(CORE, KEY);
        assert!(script.starts_with(r#"if (window.location.origin === "http://127.0.0.1:8123") {"#), "{script}");
        assert!(script.contains("event.defaultPrevented"), "{script}");
        assert!(script.contains("['http:', 'https:'].includes(url.protocol)"), "{script}");
        assert!(script.contains("url.origin === window.location.origin"), "{script}");
        assert!(script.contains("window.open(url.href, '_blank', 'noopener')"), "{script}");
        // The origin goes in as a JavaScript string, so it can't break out of the comparison.
        assert!(link_script(r#"http://x"); alert(1); ("#, KEY)
            .starts_with(r#"if (window.location.origin === "http://x\"); alert(1); (") {"#));
        // Email and phone links go to the core's opener address with the key, only for a click the browser made.
        assert!(script.contains("['mailto:', 'tel:'].includes(url.protocol)"), "{script}");
        assert!(script.contains("if (!event.isTrusted) return;"), "{script}");
        assert!(script.contains(&format!(r#"key: "{KEY}""#)), "{script}");
        assert!(script.contains(r#""http://127.0.0.1:8123/__krnl/system-open" + '?'"#), "{script}");
        assert!(link_script(CORE, r#"k"}); alert(1); ({"#).contains(r#"key: "k\"}); alert(1); ({""#));
    }

    #[test]
    fn a_clicked_email_or_phone_link_opens_in_the_system() {
        for (to, opened) in [
            ("mailto:someone@example.com", "mailto:someone@example.com"),
            ("mailto:first.last+tag@b.test", "mailto:first.last+tag@b.test"),
            ("tel:+442079460958", "tel:+442079460958"),
            ("tel:(020)7946-0958", "tel:(020)7946-0958"),
            // A number with an extension, however a cell spells it (cellHref.ts drops the spaces).
            ("tel:+442079460958;ext=123", "tel:+442079460958;ext=123"),
            ("tel:+442079460958ext.123", "tel:+442079460958;ext=123"),
            ("tel:+442079460958Ext123", "tel:+442079460958;ext=123"),
            ("tel:+442079460958x123", "tel:+442079460958;ext=123"),
            ("tel:020-7946-0958X9", "tel:020-7946-0958;ext=9"),
        ] {
            assert_eq!(new_window(&clicked(to, KEY), CORE, KEY), NewWindow::System(opened.into()), "{to}");
        }
        assert_eq!(click_key("token").len(), 32);
        assert_eq!(click_key("token"), click_key("token"));
        assert_ne!(click_key("token"), click_key("another"));
    }

    #[test]
    fn email_and_phone_links_open_nothing_without_the_key_or_with_another_scheme() {
        let mail = "mailto:someone@example.com";
        let refused = [
            // Without this launch's key: a frame on another origin, or a script guessing.
            clicked(mail, "wrong"),
            clicked(mail, ""),
            format!("{CORE}{SYSTEM_OPEN}?to=mailto%3Asomeone%40example.com"),
            // Only mail and phone, never a page, a script or a file.
            clicked("javascript:alert(1)", KEY),
            clicked("https://example.com/", KEY),
            clicked("data:text/html,hi", KEY),
            clicked("file:///etc/passwd", KEY),
            clicked("krnl://open", KEY),
            clicked("mailto:", KEY),
            clicked("tel:", KEY),
            clicked("not a url", KEY),
            // A mail link's headers, and characters a shell would read, never reach the opener.
            clicked("mailto:a@b.test?attach=/home/me/.ssh/id_rsa", KEY),
            clicked("mailto:a@b.test?subject=Hi", KEY),
            clicked("mailto:a$(touch x)@b.test", KEY),
            clicked("mailto:a;rm@b.test", KEY),
            clicked("mailto:a'b@b.test", KEY),
            clicked("mailto:a|b@b.test", KEY),
            clicked("mailto:a@b.test#x", KEY),
            clicked("tel:+44 20", KEY),
            clicked("tel:1;ext=", KEY),
            clicked("tel:1;ext=2;ext=3", KEY),
            clicked("tel:1;ext=2a", KEY),
            clicked("tel:1;ext=12345678901", KEY),
            clicked("tel:1;phone-context=example.com", KEY),
            clicked("tel:1;ext=2$(id)", KEY),
            clicked("tel:1x2x3", KEY),
            clicked("tel:x123", KEY),
            clicked("tel:+", KEY),
            clicked("tel:1`id`", KEY),
            clicked(&format!("mailto:{}@example.com", "a".repeat(2048)), KEY),
            // Exactly the opener's address, asked once.
            format!("{}&to=tel%3A1", clicked(mail, KEY)),
            format!("{}&key={KEY}", clicked(mail, KEY)),
            format!("{}&other=1", clicked(mail, KEY)),
            format!("{}#x", clicked(mail, KEY)),
            clicked(mail, KEY).replace(SYSTEM_OPEN, "/__krnl/system-opened"),
        ];
        for url in &refused {
            assert_eq!(new_window(url, CORE, KEY), NewWindow::Refused, "{url}");
        }
        // With an empty key nothing opens, whatever is asked.
        assert_eq!(new_window(&clicked(mail, ""), CORE, ""), NewWindow::Refused);
        // The opener's address on another port is only a web page, never the system's mail app.
        let elsewhere = clicked(mail, KEY).replace(CORE, "http://127.0.0.1:9000");
        assert!(!matches!(new_window(&elsewhere, CORE, KEY), NewWindow::System(_)));
        // And a page moving itself to a mail link is still stopped.
        assert!(!allow_navigation(mail, CORE, |_| panic!("nothing opens")));
        assert!(!allow_navigation("tel:+442079460958", CORE, |_| panic!("nothing opens")));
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
            assert_eq!(new_window(url, CORE, KEY), NewWindow::Refused, "{url}");
        }
    }
}
