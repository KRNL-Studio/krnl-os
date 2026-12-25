fn main() {
    // The `smoke` feature prints the launch token (src/main.rs). Its compile_error! there keys on debug
    // assertions, which a release profile can turn on; this refuses any build from the release
    // profile, or one inheriting from it, whatever its settings.
    if std::env::var_os("CARGO_FEATURE_SMOKE").is_some() && std::env::var("PROFILE").as_deref() == Ok("release") {
        panic!("the `smoke` feature prints the launch token: it is for the smoke test's debug builds, never a release");
    }
    // The connectors sidecar is bundled from packages/connectors/dist (tauri.conf.json resources, and
    // src/connectors). Checking or testing the code does not need it built, only there, so a missing
    // folder is made empty and the app says the runtime is not in this build. A release must carry it.
    let manifest = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets it"));
    let sidecar = manifest.join("../../../packages/connectors/dist");
    println!("cargo:rerun-if-changed={}", sidecar.join("host.js").display());
    if std::env::var("PROFILE").as_deref() == Ok("release") && !sidecar.join("host.js").is_file() {
        panic!("the connectors sidecar is not built: run `npm ci && npm run build` in packages/connectors first");
    }
    // Written in the source tree, not OUT_DIR, because Tauri checks the resource path in tauri.conf.json
    // exists. The folder is ignored by git. Run from source without `npm run build`, the Connectors tab
    // says the runtime is not in this build, so the empty folder never hides a missing build silently.
    std::fs::create_dir_all(&sidecar).expect("making packages/connectors/dist");
    // The app's own commands (src/remote_homes.rs COMMANDS, src/save_file.rs, src/page_file.rs COMMANDS,
    // src/local_runner.rs COMMANDS, src/asleep.rs and src/native_auth/policy_install.rs).
    // With an app manifest every app command needs a capability, and only the main windows on the core's
    // loopback origin are given one (remote_homes::install, save_file::install, page_file::install,
    // local_runner::install, asleep::install and native_auth::policy_install::allow).
    const COMMANDS: &[&str] = &[
        "remote_home_save",
        "remote_home_sign_in",
        "remote_home_sign_in_cancel",
        "remote_home_redeem",
        "remote_home_forget",
        "remote_home_status",
        "remote_home_runner",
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
        "install_deletion_policy",
        "save_page_file_begin",
        "save_page_file_write",
        "save_page_file_finish",
        "save_page_file_cancel",
        "save_page_file_show",
        "remember_theme",
        "window_sleep",
        "window_slept",
        "window_woken",
        "update_status",
        "look_for_update",
        "restart_to_update",
        "local_backup",
        "local_runner_status",
        "local_runner_start",
        "local_runner_stop",
    ];
    // Tauri writes gen/schemas in the source tree and then copies it to OUT_DIR. Two builds of one
    // checkout with separate target folders, like Core CI's side-by-side checks, could each copy a file
    // the other was still writing, so they take turns. The lock goes when this script ends.
    std::fs::create_dir_all(manifest.join("gen")).expect("making gen");
    let turn = std::fs::File::create(manifest.join("gen/.build-lock")).expect("making gen/.build-lock");
    turn.lock().expect("waiting for another build of this checkout");
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("building the app's Tauri context");
}
