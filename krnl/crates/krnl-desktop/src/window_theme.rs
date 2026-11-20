use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager};

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("native-window-theme")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("core:app:allow-set-app-theme")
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
    fn theme_permission_is_only_for_the_main_windows_on_the_launched_origin() {
        let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
            panic!("expected one capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main-*"]);
        assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
        assert_eq!(cap.permissions.len(), 1);
        assert_eq!(cap.permissions[0].identifier().get(), "core:app:allow-set-app-theme");
    }
}
