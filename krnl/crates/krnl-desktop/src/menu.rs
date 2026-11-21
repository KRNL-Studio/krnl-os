use tauri::menu::{Menu, MenuEvent, MenuItemBuilder, PredefinedMenuItem, HELP_SUBMENU_ID};
use tauri::{AppHandle, Manager};

const SETTINGS: &str = "krnl-settings";
const COMMANDS: &str = "krnl-command-menu";

pub fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    // On macOS the standard menu starts with the app submenu, with About first.
    if let Some(app_menu) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        let settings = MenuItemBuilder::with_id(SETTINGS, "Settings…").accelerator("CmdOrCtrl+Comma").build(app)?;
        app_menu.insert(&settings, 2)?;
        app_menu.insert(&PredefinedMenuItem::separator(app)?, 3)?;
    }
    if let Some(help) = menu.get(HELP_SUBMENU_ID).as_ref().and_then(|item| item.as_submenu()) {
        help.append(&MenuItemBuilder::with_id(COMMANDS, "Command menu…").build(app)?)?;
    }
    Ok(menu)
}

fn menu_script(id: &str) -> Option<&'static str> {
    match id {
        SETTINGS => Some("window.dispatchEvent(new Event('krnl:open-settings'))"),
        COMMANDS => Some("window.dispatchEvent(new Event('krnl:open-command-menu'))"),
        _ => None,
    }
}

pub fn handle(app: &AppHandle, event: MenuEvent) {
    let Some(script) = menu_script(event.id().as_ref()) else { return };
    let windows = app.webview_windows();
    let Some(window) = windows.values().find(|window| window.is_focused().unwrap_or(false)) else { return };
    if let Err(error) = window.eval(script) {
        tracing::warn!(%error, "could not open the native menu destination");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_menu_routes_only_its_own_items_to_the_webview() {
        assert_eq!(menu_script(SETTINGS), Some("window.dispatchEvent(new Event('krnl:open-settings'))"));
        assert_eq!(menu_script(COMMANDS), Some("window.dispatchEvent(new Event('krnl:open-command-menu'))"));
        assert_eq!(menu_script("quit"), None);
    }
}
