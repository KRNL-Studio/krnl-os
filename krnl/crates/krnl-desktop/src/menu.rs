use std::sync::Arc;

use tauri::menu::{Menu, MenuEvent, MenuItemBuilder, PredefinedMenuItem, HELP_SUBMENU_ID};
use tauri::{AppHandle, Manager};

use crate::{navigation, system_open};

const SETTINGS: &str = "krnl-settings";
const UPDATES: &str = "krnl-check-for-updates";
const COMMANDS: &str = "krnl-command-menu";
const NEW_WINDOW: &str = "krnl-new-window";

/// The File menu in Tauri's standard menu, which has no id of its own.
const FILE: &str = "File";

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    // On macOS the standard menu starts with the app submenu, with About first.
    if let Some(app_menu) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        app_menu.insert(&MenuItemBuilder::with_id(UPDATES, "Check for Updates…").build(app)?, 1)?;
        let settings = MenuItemBuilder::with_id(SETTINGS, "Settings…").accelerator("CmdOrCtrl+Comma").build(app)?;
        app_menu.insert(&settings, 3)?;
        app_menu.insert(&PredefinedMenuItem::separator(app)?, 4)?;
    }
    // File starts with New Window, above Close Window.
    for item in menu.items()? {
        let Some(file) = item.as_submenu() else { continue };
        if file.text()? == FILE {
            let new_window =
                MenuItemBuilder::with_id(NEW_WINDOW, "New Window").accelerator("CmdOrCtrl+N").build(app)?;
            file.insert(&new_window, 0)?;
            file.insert(&PredefinedMenuItem::separator(app)?, 1)?;
            break;
        }
    }
    if let Some(help) = menu.get(HELP_SUBMENU_ID).as_ref().and_then(|item| item.as_submenu()) {
        help.append(&MenuItemBuilder::with_id(COMMANDS, "Command menu…").build(app)?)?;
    }
    Ok(menu)
}

/// What one of the app's own menu items does.
#[derive(Debug, PartialEq, Eq)]
enum Action {
    /// Tell the page of the window in front, or of any, which opens what the item names.
    Page(&'static str),
    /// Open another window on the core.
    NewWindow,
}

fn action(id: &str) -> Option<Action> {
    match id {
        SETTINGS => Some(Action::Page("window.dispatchEvent(new Event('krnl:open-settings'))")),
        // The page looks, and says how it goes (hub/src/shell/appUpdate.tsx).
        UPDATES => Some(Action::Page("window.dispatchEvent(new Event('krnl:check-for-updates'))")),
        COMMANDS => Some(Action::Page("window.dispatchEvent(new Event('krnl:open-command-menu'))")),
        NEW_WINDOW => Some(Action::NewWindow),
        _ => None,
    }
}

/// The window whose page an item is for, of `(label, focused)`: the one in front, or else the first of the app's own.
fn page_window<'a>(windows: impl Iterator<Item = (&'a str, bool)>) -> Option<&'a str> {
    windows
        .filter(|(label, _)| label.starts_with("main-"))
        .min_by_key(|(label, focused)| (!focused, *label))
        .map(|w| w.0)
}

/// The web page an item leads to when the app has no window of its own. It could not start then, and may just have said
/// that it needs its latest version, which nothing in it looks for.
fn without_a_window(id: &str) -> Option<&'static str> {
    (id == UPDATES).then_some(navigation::RELEASE)
}

pub fn handle(app: &AppHandle, event: MenuEvent) {
    match action(event.id().as_ref()) {
        Some(Action::Page(script)) => {
            let windows = app.webview_windows();
            let known = windows.iter().map(|(label, window)| (label.as_str(), window.is_focused().unwrap_or(false)));
            let Some(window) = page_window(known).and_then(|label| windows.get(label)) else {
                if let Some(page) = without_a_window(event.id().as_ref()) {
                    system_open::open_in_browser(page);
                }
                return;
            };
            // The menu is there while every window is minimised, and then nobody would see what opens.
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            if let Err(error) = window.eval(script) {
                tracing::warn!(%error, "could not open the native menu destination");
            }
        }
        // Only once the core is serving: a start that failed has no core to open a window on.
        Some(Action::NewWindow) => match app.try_state::<Arc<crate::Windows>>() {
            Some(windows) => windows.open_new(app),
            None => tracing::warn!("no core to open another window on"),
        },
        None => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_menu_routes_only_its_own_items() {
        assert_eq!(action(SETTINGS), Some(Action::Page("window.dispatchEvent(new Event('krnl:open-settings'))")));
        assert_eq!(action(COMMANDS), Some(Action::Page("window.dispatchEvent(new Event('krnl:open-command-menu'))")));
        assert_eq!(action(UPDATES), Some(Action::Page("window.dispatchEvent(new Event('krnl:check-for-updates'))")));
        assert_eq!(action(NEW_WINDOW), Some(Action::NewWindow));
        assert_eq!(action("quit"), None);
    }

    #[test]
    fn an_item_goes_to_the_window_in_front_or_to_one_that_is_minimised_and_never_to_a_notice() {
        let to = |windows: &[(&'static str, bool)]| page_window(windows.iter().copied());
        assert_eq!(to(&[("main-0", false), ("main-1", true)]), Some("main-1"));
        assert_eq!(to(&[("main-1", false), ("main-0", false)]), Some("main-0"));
        assert_eq!(to(&[("update", true), ("main-0", false)]), Some("main-0"));
        assert_eq!(to(&[("startup", true)]), None);
        // An app that could not start leads to the download, and its other items to nothing.
        assert!(without_a_window(UPDATES).is_some_and(|page| page.ends_with("/releases/latest")));
        assert_eq!(without_a_window(SETTINGS), None);
    }
}
