//! The update and startup notices must work without a core, browser storage or network.
use std::sync::Mutex;

use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;

/// The window's own layout, after the shared sheet. A person's own colours come with it: the page has one more sheet, and its
/// policy one more hash.
const LAYOUT: &str = include_str!("../shell/window.css");

fn document(theme: Option<&str>, extra: &str, title: &str, message: &str, action: Option<&str>) -> String {
    fn text(s: &str) -> String {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }
    let (later, focus) = if action.is_some() {
        (r#"<button value="deny" formaction="/dismiss" autofocus>Later</button>"#, "")
    } else {
        ("", "autofocus")
    };
    format!(
        include_str!("../shell/index.html"),
        theme = theme.map(|id| format!(r#" data-theme="{id}""#)).unwrap_or_default(),
        css = *krnl_api::theme::CONTROLS,
        extra = krnl_api::theme::style(extra),
        title = text(title),
        message = text(message),
        action = text(action.unwrap_or("OK")),
        later = later,
        focus = focus,
    )
}

pub fn open(
    app: &AppHandle,
    title: &str,
    message: &str,
    action: Option<&str>,
) -> tauri::Result<oneshot::Receiver<bool>> {
    let choice = crate::window_theme::read(app);
    let extra = format!("{LAYOUT}{}", choice.extra());
    let html = document(choice.fixed(), &extra, title, message, action);
    let policy = krnl_api::theme::policy_with("base-uri 'none'; form-action 'self'", &extra);
    let (tx, rx) = oneshot::channel();
    let answer = Mutex::new(Some(tx));
    // A question is a line. What stopped a start is a few sentences and where the log is.
    let (label, width, height) = if action.is_some() { ("update", 460.0, 250.0) } else { ("startup", 540.0, 440.0) };
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()));
    // The Mac's own title bar would be a white band over a dark window. This one shows the window's ground, and still moves it.
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Transparent).hidden_title(true);
    let window = builder
        .title("KRNL OS")
        .inner_size(width, height)
        .min_inner_size(320.0, 220.0)
        .center()
        .visible(false)
        .background_color(choice.ground())
        .initialization_script(
            "document.addEventListener('keydown', e => { if (e.key === 'Escape') location.replace('/dismiss') })",
        )
        .on_web_resource_request(move |_, response| {
            *response.body_mut() = html.clone().into_bytes().into();
            response.headers_mut().insert("Content-Security-Policy", policy.clone());
        })
        .on_navigation(move |url| {
            // No remote navigation or IPC permissions. Closing the window drops the sender.
            if !matches!(
                (url.scheme(), url.host_str(), url.port()),
                ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None)
            ) {
                return false;
            }
            match url.path() {
                "" | "/" | "/index.html" => true,
                "/accept" | "/dismiss" => {
                    if let Some(tx) = answer.lock().unwrap().take() {
                        let _ = tx.send(url.path() == "/accept");
                    }
                    false
                }
                _ => false,
            }
        })
        .build()?;
    choice.show(&window)?;
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_use_the_shared_sheet_and_keep_paths_as_text() {
        let html = document(Some("mixed"), "", "Error", "</p><a>&", None);
        assert!(html.contains(r#"data-theme="mixed""#));
        assert!(html.contains(*krnl_api::theme::CONTROLS));
        assert!(html.contains("&lt;/p&gt;&lt;a&gt;&amp;"));
        assert!(!html.contains("formaction="));
        assert!(document(None, "", "KRNL OS", "", Some("Install")).contains(r#"formaction="/dismiss""#));
    }

    #[test]
    fn a_small_window_has_a_layout_of_its_own_that_its_policy_lets_in() {
        let html = document(None, LAYOUT, "Error", "", None);
        assert!(html.contains(r#"<body id="notice" class="task">"#), "the layout is for this id");
        assert!(html.contains(&format!("<style>{LAYOUT}</style>")));
        let policy = krnl_api::theme::policy_with("", LAYOUT);
        assert!(policy.to_str().unwrap().contains(krnl_api::theme::hash(LAYOUT).trim()));
    }
}
