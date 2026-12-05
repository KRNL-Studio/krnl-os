fn main() {
    // The `smoke` feature prints the launch token (src/main.rs). Its compile_error! there keys on debug
    // assertions, which a release profile can turn on; this refuses any build from the release
    // profile, or one inheriting from it, whatever its settings.
    if std::env::var_os("CARGO_FEATURE_SMOKE").is_some() && std::env::var("PROFILE").as_deref() == Ok("release") {
        panic!("the `smoke` feature prints the launch token: it is for the smoke test's debug builds, never a release");
    }
    // The app's own commands (src/remote_homes.rs COMMANDS, and src/save_file.rs). With an app manifest every
    // app command needs a capability, and only the main windows on the core's loopback origin are given one
    // (remote_homes::install, save_file::install).
    const COMMANDS: &[&str] = &[
        "remote_home_save",
        "remote_home_redeem",
        "remote_home_forget",
        "remote_home_status",
        "remote_home_probe",
        "remote_home_fetch",
        "remote_home_cancel",
        "remote_home_broadcast",
        "remote_home_socket_open",
        "remote_home_socket_next",
        "remote_home_socket_send",
        "remote_home_socket_close",
        "remote_home_move",
        "remote_home_move_status",
        "remote_home_move_cancel",
        "remote_home_move_finish",
        "remote_home_move_interrupted",
        "remote_home_move_resume",
        "cloud_sign_in",
        "cloud_sign_in_cancel",
        "cloud_account",
        "cloud_sign_out",
        "cloud_home_save",
        "cloud_open",
        "save_core_file",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("building the app's Tauri context");
}
