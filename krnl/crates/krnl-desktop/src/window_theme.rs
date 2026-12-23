//! Check the saved preference with the same rules as the account and workspace.
use std::io::Read;
use std::path::{Path, PathBuf};

use krnl_api::theme::{builtin, system, Builtin};
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::window::Color;
use tauri::{AppHandle, Manager, Theme, WebviewWindow};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    id: String,
    system: bool,
    #[serde(default)]
    device: bool,
    preference: Option<serde_json::Value>,
    palette: Option<String>,
}

const LIMIT: u64 = 18 * 1024;

fn path(app: &AppHandle) -> Option<PathBuf> {
    Some(crate::profile::chosen().ok()?.data_dir(&app.path().app_data_dir().ok()?).join("theme.json"))
}

fn load(path: &Path) -> Option<Choice> {
    let file = std::fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > LIMIT {
        return None;
    }
    let choice: Choice = serde_json::from_reader(file.take(LIMIT + 1)).ok()?;
    choice.checked()
}

pub fn read(app: &AppHandle) -> Choice {
    path(app).and_then(|p| load(&p)).unwrap_or_else(|| Choice {
        id: system(false).id.clone(),
        system: true,
        device: false,
        preference: None,
        palette: None,
    })
}

fn colour([r, g, b]: [u8; 3]) -> Color {
    Color(r, g, b, 255)
}

// The portal can be absent or have no preference. WebKit also reads GTK.
#[cfg(target_os = "linux")]
fn gtk_dark(last: &str) -> bool {
    use gtk::prelude::GtkSettingsExt;

    if !gtk::is_initialized_main_thread() {
        // The updater runs off the GTK thread. The main window keeps this id current.
        return last == system(true).id;
    }
    let dark = |name: &str| name.to_ascii_lowercase().ends_with("dark");
    if let Ok(name) = std::env::var("GTK_THEME") {
        return dark(&name);
    }
    gtk::Settings::default().is_some_and(|settings| {
        settings.is_gtk_application_prefer_dark_theme() || settings.gtk_theme_name().as_deref().is_some_and(dark)
    })
}

impl Choice {
    fn checked(mut self) -> Option<Self> {
        builtin(&self.id)?;
        if let Some(pref) = self.preference.take() {
            let pref = krnl_api::functions::appearance_preference(pref).ok()?;
            if self.system != (pref["mode"] == "system") {
                return None;
            }
            self.preference = Some(pref);
        }
        if self.palette.is_some() {
            self.custom()?;
        }
        Some(self)
    }

    fn custom(&self) -> Option<krnl_api::theme::Palette> {
        let channels = self.palette.as_deref()?;
        let appearance = self.preference.as_ref()?["custom"]["appearance"].as_str()?;
        krnl_api::theme::palette(channels, self.system.then_some(appearance))
    }

    pub fn extra(&self) -> String {
        self.custom().map(|palette| palette.css).unwrap_or_default()
    }

    fn background(&self, dark: bool) -> Color {
        if let Some(palette) = self.custom() {
            if !self.system || self.preference.as_ref().is_some_and(|p| (p["custom"]["appearance"] == "dark") == dark) {
                return colour(palette.frame);
            }
        }
        colour(self.resolve(dark).frame)
    }

    pub fn fixed(&self) -> Option<&str> {
        (!self.system).then_some(&self.id)
    }

    fn resolve(&self, dark: bool) -> &'static Builtin {
        if !self.system {
            if let Some(theme) = builtin(&self.id) {
                return theme;
            }
        }
        system(dark)
    }

    pub fn ground(&self) -> Color {
        #[cfg(target_os = "macos")]
        let dark = crate::macos::prefers_dark();
        #[cfg(target_os = "linux")]
        let dark = gtk_dark(&self.id);
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let dark = self.id == system(true).id;
        self.background(dark)
    }

    // Ask the platform while the window is still hidden. This also handles a
    // change of system appearance while KRNL OS was closed.
    pub fn show(&self, window: &WebviewWindow) -> tauri::Result<()> {
        let ground = match window.theme() {
            Ok(theme) => {
                let dark = theme == Theme::Dark;
                #[cfg(target_os = "linux")]
                let dark = dark || gtk_dark(&self.id);
                self.background(dark)
            }
            Err(_) => self.ground(),
        };
        window.set_background_color(Some(ground))?;
        window.show()
    }

    // A different port has empty web storage. Supply a hint for the resolver.
    // Never turn an inherited theme into a permanent device override.
    pub fn bootstrap(&self, origin: &str) -> String {
        let origin = serde_json::to_string(origin).unwrap();
        let hint = if let Some(preference) = &self.preference {
            serde_json::json!({"preference":preference, "device":self.device})
        } else if self.system {
            return String::new();
        } else {
            serde_json::json!({"device":false, "preference":{"themeId":self.id, "mode":self.id, "density":"regular"}})
        };
        // Initialisation scripts run again on navigation. Never restore an old
        // account hint after a sign-out in the same window.
        format!(
            r#"if (window === window.top && location.origin === {origin}) {{
            try {{
                if (!sessionStorage.getItem('krnl.theme.started')) {{
                    sessionStorage.setItem('krnl.theme.started', '1');
                    window.__KRNL_THEME__ = {hint};
                }}
            }} catch {{}}
        }}"#
        )
    }
}

#[tauri::command]
pub fn remember_theme(window: WebviewWindow, choice: Choice) -> Result<(), &'static str> {
    let choice = choice.checked().ok_or("Invalid theme choice")?;
    window
        .set_background_color(Some(choice.background(choice.id == system(true).id)))
        .map_err(|_| "Could not set the window colour")?;
    let path = path(window.app_handle()).ok_or("No profile folder")?;
    let data = serde_json::to_vec(&choice).map_err(|_| "Invalid theme choice")?;
    if data.len() as u64 > LIMIT {
        return Err("Invalid theme choice");
    }
    let pending = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&pending, data).and_then(|_| std::fs::rename(&pending, path)).map_err(|_| {
        let _ = std::fs::remove_file(pending);
        "Could not save the window theme"
    })
}

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("native-window-theme")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("core:app:allow-set-app-theme")
        .permission("allow-remember-theme")
}

/// Grant the UI at this launch's loopback origin only the native appearance command.
pub fn allow(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(capability(origin))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;

    #[test]
    fn a_fixed_frame_survives_a_restart_and_system_follows_the_current_device() {
        let file = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        for input in
            ["{", r#"{"system":false,"id":"gone"}"#, r#"{"system":1,"id":"light"}"#, &"x".repeat(LIMIT as usize + 1)]
        {
            std::fs::write(&file, input).unwrap();
            assert!(load(&file).is_none());
        }
        std::fs::write(&file, r#"{"system":false,"id":"mixed"}"#).unwrap();
        let mut choice = load(&file).unwrap();
        std::fs::remove_file(&file).unwrap();
        assert_eq!(choice.resolve(false).frame, system(true).frame);
        assert_ne!(choice.resolve(false).frame, system(false).frame);
        choice.system = true;
        for dark in [false, true] {
            assert_eq!(choice.resolve(dark).id, system(dark).id);
        }
    }

    #[test]
    fn a_new_port_keeps_inheritance_and_validates_the_version_two_choice() {
        let record = serde_json::json!({
            "id":"mixed", "system":false, "device":false,
            "preference":{"themeId":"mixed", "mode":"mixed", "density":"compact"}
        });
        let choice: Choice = serde_json::from_value(record.clone()).unwrap();
        let script = choice.checked().unwrap().bootstrap("http://127.0.0.1:4123");
        assert!(script.contains(r#""device":false"#));
        assert!(script.contains(r#""density":"compact""#));
        assert!(!script.contains("localStorage"));
        let mut bad = record;
        bad["preference"]["density"] = serde_json::json!("broken");
        assert!(serde_json::from_value::<Choice>(bad).unwrap().checked().is_none());
    }

    #[test]
    fn theme_permission_is_only_for_the_main_windows_on_the_launched_origin() {
        let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
            panic!("expected one capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main-*"]);
        assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
        assert_eq!(cap.permissions.len(), 2);
        assert_eq!(cap.permissions[1].identifier().get(), "allow-remember-theme");
        assert_eq!(cap.permissions[0].identifier().get(), "core:app:allow-set-app-theme");
    }
}
