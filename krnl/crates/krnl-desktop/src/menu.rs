use std::sync::Arc;

use tauri::menu::{Menu, MenuEvent, MenuItemBuilder, PredefinedMenuItem, HELP_SUBMENU_ID};
use tauri::{AppHandle, Manager};

const SETTINGS: &str = "krnl-settings";
const COMMANDS: &str = "krnl-command-menu";
const NEW_WINDOW: &str = "krnl-new-window";

/// The File menu in Tauri's standard menu, which has no id of its own.
const FILE: &str = "File";

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    // On macOS the standard menu starts with the app submenu, with About first.
    if let Some(app_menu) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        let settings = MenuItemBuilder::with_id(SETTINGS, "Settings…").accelerator("CmdOrCtrl+Comma").build(app)?;
        app_menu.insert(&settings, 2)?;
        app_menu.insert(&PredefinedMenuItem::separator(app)?, 3)?;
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
    /// Tell the focused window's page, which opens what the item names.
    Page(&'static str),
    /// Open another window on the core.
    NewWindow,
}

fn action(id: &str) -> Option<Action> {
    match id {
        SETTINGS => Some(Action::Page("window.dispatchEvent(new Event('krnl:open-settings'))")),
        COMMANDS => Some(Action::Page("window.dispatchEvent(new Event('krnl:open-command-menu'))")),
        NEW_WINDOW => Some(Action::NewWindow),
        _ => None,
    }
}

pub fn handle(app: &AppHandle, event: MenuEvent) {
    match action(event.id().as_ref()) {
        Some(Action::Page(script)) => {
            let windows = app.webview_windows();
            let Some(window) = windows.values().find(|window| window.is_focused().unwrap_or(false)) else { return };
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
        assert_eq!(action(NEW_WINDOW), Some(Action::NewWindow));
        assert_eq!(action("quit"), None);
    }
}
