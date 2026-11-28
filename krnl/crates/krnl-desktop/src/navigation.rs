/// Keep the webview on the core. Hand the fixed download link to the system browser.
pub fn allow_navigation(url: &str, core: &str, open_release: impl FnOnce(&'static str)) -> bool {
    const RELEASE: &str = "https://github.com/KRNL-Studio/krnl-os-releases/releases/latest";
    if url == RELEASE {
        open_release(RELEASE);
        return false;
    }
    url.strip_prefix(core).is_some_and(|path| path.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::allow_navigation;

    #[test]
    fn only_the_desktop_release_opens_in_the_system_browser() {
        const CORE: &str = "http://127.0.0.1:8123";
        const RELEASE: &str = "https://github.com/KRNL-Studio/krnl-os-releases/releases/latest";
        let mut opened = Vec::new();
        for (url, stays_in_webview) in [
            ("http://127.0.0.1:8123/download", true),
            (RELEASE, false),
            ("https://github.com/KRNL-Studio/krnl-os-releases/releases/latest?other=1", false),
            ("https://github.com/KRNL-Studio/krnl-os-releases/releases", false),
            ("http://github.com/KRNL-Studio/krnl-os-releases/releases/latest", false),
        ] {
            assert_eq!(allow_navigation(url, CORE, |url| opened.push(url)), stays_in_webview);
        }
        assert_eq!(opened, [RELEASE]);
    }
}
