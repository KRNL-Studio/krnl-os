//! A word to the person in one window, from the app's native side: the page shows it as a toast
//! (hub/src/shell/appNotices.ts). It is for what the person did that the app could not do and the page cannot see,
//! such as a link held back because too many are opening (system_open.rs).
//!
//! The app runs a line of script in the window that sends the page an event, `krnl-app-notice`, with the words in
//! it. The line runs only on the core's own origin, as the launch script does (main.rs `token_script`).

use tauri::{AppHandle, Manager, Runtime};

/// The event the page listens for.
pub const EVENT: &str = "krnl-app-notice";

/// The line of script that hands `text` to the page as an error toast, only if the window shows the core at
/// `origin`.
pub fn script(origin: &str, text: &str) -> String {
    let detail = serde_json::json!({ "kind": "error", "text": text });
    let quoted = |s: &str| serde_json::to_string(s).expect("a string always serialises");
    format!(
        "if (window.location.origin === {}) {{ window.dispatchEvent(new CustomEvent({}, {{ detail: {detail} }})); }}",
        quoted(origin),
        quoted(EVENT)
    )
}

/// Say `text` in the window `label`, on the main thread. Called from a navigation callback, which is already on
/// the main thread, it runs there and then; the webview runs the script on a later turn of its own.
pub fn tell<R: Runtime>(app: &AppHandle<R>, label: &str, origin: &str, text: &str) {
    let (handle, label, line) = (app.clone(), label.to_owned(), script(origin, text));
    let queued = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window(&label) else { return };
        if let Err(error) = window.eval(&line) {
            tracing::warn!(%error, "could not tell the window what happened");
        }
    });
    if let Err(error) = queued {
        tracing::warn!(%error, "could not tell the window what happened");
    }
}

/// Tell every window of the app that an update has just been installed. The page then asks which (update.rs).
pub fn update_installed<R: Runtime>(app: &AppHandle<R>) {
    let line = format!(r#"window.dispatchEvent(new CustomEvent("{EVENT}", {{ detail: {{ kind: "update" }} }}));"#);
    for window in app.webview_windows().into_values().filter(|window| window.label().starts_with("main-")) {
        if let Err(error) = window.eval(&line) {
            tracing::warn!(%error, "could not tell the window about the update");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_hears_the_words_as_an_event_and_only_on_the_core() {
        let line = script("http://127.0.0.1:4321", "Too many links are opening. Try again in a moment.");
        assert_eq!(
            line,
            r#"if (window.location.origin === "http://127.0.0.1:4321") { window.dispatchEvent(new CustomEvent("krnl-app-notice", { detail: {"kind":"error","text":"Too many links are opening. Try again in a moment."} })); }"#
        );
    }

    #[test]
    fn words_that_look_like_script_stay_words() {
        let line = script("http://127.0.0.1:4321", r#"a"); alert(1); ("</script>"#);
        assert!(line.contains(r#""text":"a\"); alert(1); (\"</script>""#), "{line}");
        assert_eq!(line.matches("dispatchEvent(").count(), 1);
    }
}
