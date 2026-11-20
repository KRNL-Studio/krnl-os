fn main() {
    // The `smoke` feature prints the launch token (src/main.rs). Its compile_error! there keys on debug
    // assertions, which a release profile can turn on; this refuses any build from the release
    // profile, or one inheriting from it, whatever its settings.
    if std::env::var_os("CARGO_FEATURE_SMOKE").is_some() && std::env::var("PROFILE").as_deref() == Ok("release") {
        panic!("the `smoke` feature prints the launch token: it is for the smoke test's debug builds, never a release");
    }
    tauri_build::build()
}
