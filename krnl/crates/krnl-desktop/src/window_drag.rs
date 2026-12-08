//! The window's own title bar (docs/design/kernel-ui-spec.md 4.1). On a Mac the window draws no title bar: the page
//! runs under the traffic lights, its sidebar title row and page header are drag regions, and the native ground is
//! the chrome colour so a resize never shows white. Linux and Windows keep the system's decorations.
//!
//! The page moves the window through Tauri's own drag script (`data-tauri-drag-region`), which calls
//! `start_dragging` and, on a double-click, `internal_toggle_maximize`. It asks `is_fullscreen` after a resize, so
//! the room kept for the lights goes in full screen, and sets the window ground when the theme changes. These four
//! commands are granted to the main windows on this launch's loopback origin only, like the theme command
//! (window_theme.rs).

use tauri::ipc::CapabilityBuilder;
use tauri::window::Color;
use tauri::{AppHandle, Manager};

/// The window commands the page may call, and nothing else of the window plugin.
pub const PERMISSIONS: [&str; 4] = [
    "core:window:allow-start-dragging",
    "core:window:allow-internal-toggle-maximize",
    "core:window:allow-is-fullscreen",
    "core:window:allow-set-background-color",
];

/// Where the traffic lights sit, from the window's top left in points: their centre lands on y = 30, the middle of
/// the 44 px page header under the panel's 8 px inset, and of the sidebar's 52 px title row.
// Only a Mac window has traffic lights; elsewhere the constant is read by the tests alone.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const TRAFFIC_LIGHTS: (f64, f64) = (18.0, 23.0);

/// The system the window runs on, as the page reads it from `__KRNL_LOCAL__.platform`.
pub const PLATFORM: &str = if cfg!(target_os = "macos") {
    "macos"
} else if cfg!(target_os = "windows") {
    "windows"
} else {
    "linux"
};

/// The chrome colour, the window's ground (spec 2.1): `#0b0b0a` in dark, `#f3f3f1` in light.
pub fn chrome(dark: bool) -> Color {
    if dark {
        Color(0x0b, 0x0b, 0x0a, 0xff)
    } else {
        Color(0xf3, 0xf3, 0xf1, 0xff)
    }
}

fn capability(origin: &str) -> CapabilityBuilder {
    PERMISSIONS.iter().fold(
        CapabilityBuilder::new("window-drag").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, permission| cap.permission(*permission),
    )
}

/// Grant the UI at this launch's loopback origin the title bar's window commands.
pub fn allow(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(capability(origin))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;

    #[test]
    fn drag_permission_is_only_for_the_main_windows_on_the_launched_origin() {
        let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
            panic!("expected one capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main-*"]);
        assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
        let granted: Vec<&str> = cap.permissions.iter().map(|p| p.identifier().get()).collect();
        assert_eq!(granted, PERMISSIONS);
    }

    #[test]
    fn the_page_may_move_and_zoom_the_window_but_not_close_or_resize_it() {
        for needed in ["allow-start-dragging", "allow-internal-toggle-maximize"] {
            assert!(PERMISSIONS.iter().any(|p| p.ends_with(needed)), "{needed} is missing");
        }
        for refused in ["close", "destroy", "set-size", "set-position", "set-title", "default"] {
            assert!(!PERMISSIONS.iter().any(|p| p.contains(refused)), "{refused} must not be granted");
        }
    }

    #[test]
    fn the_ground_is_the_chrome_colour_of_each_theme() {
        assert_eq!(chrome(true), Color(11, 11, 10, 255));
        assert_eq!(chrome(false), Color(243, 243, 241, 255));
    }

    #[test]
    fn the_lights_centre_on_the_header_line() {
        // The buttons are about 14 points tall, placed by their top left: 23 + 14 / 2 = 30.
        let (x, y) = TRAFFIC_LIGHTS;
        assert_eq!(y + 7.0, 30.0);
        assert_eq!(x, 18.0);
    }

    #[test]
    fn the_platform_is_one_the_page_knows() {
        assert!(["macos", "linux", "windows"].contains(&PLATFORM));
    }
}
