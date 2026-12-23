use super::*;
use std::cell::Cell;
use std::fs;
use std::os::unix::{fs::PermissionsExt, process::ExitStatusExt};
use std::process::ExitStatus;

fn output(code: i32, message: &str) -> io::Result<Output> {
    Ok(Output { status: ExitStatus::from_raw(code << 8), stderr: message.into(), stdout: vec![] })
}

#[test]
fn only_main_windows_on_this_cores_origin_can_install() {
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;
    let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
        panic!("expected one capability");
    };
    assert!(!cap.local);
    assert_eq!(cap.windows, ["main-*"]);
    assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
    assert_eq!(cap.permissions.len(), 1);
    assert_eq!(cap.permissions[0].identifier().get(), "allow-install-deletion-policy");
}

#[tokio::test]
async fn only_the_deb_bytes_go_to_stdin_and_no_source_path_goes_to_root() {
    let config: serde_json::Value = serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
    let source = config["bundle"]["linux"]["deb"]["files"][DESTINATION].as_str().unwrap();
    let packaged = fs::read(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(source)).unwrap();
    let calls = Cell::new(0);
    install(
        async |command, bytes| {
            let command = command.as_std();
            assert_eq!(command.get_program(), "/usr/bin/pkexec");
            let hash = hex::encode(Sha256::digest(&packaged));
            assert_eq!(
                command.get_args().collect::<Vec<_>>(),
                ["--disable-internal-agent", "/bin/sh", "-ec", INSTALL, "krnl-os", DESTINATION, &hash]
            );
            assert_eq!(bytes, packaged);
            output(0, "")
        },
        async |path| {
            assert_eq!(path, DESTINATION);
            Ok(POLICY.to_vec())
        },
        async || {
            calls.set(calls.get() + 1);
            Ok(calls.get() == 3)
        },
    )
    .await
    .unwrap();
    assert_eq!(calls.get(), 3);
}

#[tokio::test]
async fn an_unprivileged_staging_run_rejects_short_input_and_never_overwrites_a_file() {
    let dir = std::env::temp_dir().join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&dir).unwrap();
    let dest = dir.join("test.policy");
    // Run the same pipe and shell as the caller in a disposable folder. Skip only the change of owner.
    let script = INSTALL.replace("/usr/bin/chown 0:0", "/usr/bin/true");
    let shell = || {
        let mut command = Command::new("/bin/sh");
        command.args(["-ec", &script, "krnl-os"]).arg(&dest).arg(hex::encode(Sha256::digest(POLICY)));
        command.stdin(Stdio::piped()).stderr(Stdio::piped());
        command
    };
    assert!(!run(shell(), &POLICY[..10]).await.unwrap().status.success());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    assert!(run(shell(), POLICY).await.unwrap().status.success());
    assert_eq!(fs::read(&dest).unwrap(), POLICY);
    assert_eq!(fs::metadata(&dest).unwrap().permissions().mode() & 0o777, 0o644);
    fs::write(&dest, b"existing").unwrap();
    assert!(!run(shell(), POLICY).await.unwrap().status.success());
    assert_eq!(fs::read(&dest).unwrap(), b"existing");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn installer_failures_are_distinct_and_do_not_leak_diagnostics() {
    for (result, expected) in [
        (Err(io::ErrorKind::NotFound.into()), Failure::MissingPkexec),
        (output(127, "Error executing command as another user: No authentication agent found."), Failure::NoAgent),
        (output(126, ""), Failure::Cancelled),
        (output(1, "mktemp: cannot create file: Read-only file system"), Failure::ReadOnly),
        (output(127, "Not authorized"), Failure::Failed),
        (output(1, "other diagnostic"), Failure::Failed),
    ] {
        let answer = install(async |_, _| result, async |_| panic!("unexpected read"), async || Ok(false)).await;
        assert_eq!(answer, Err(expected));
    }
}

#[tokio::test]
async fn success_requires_both_read_back_and_a_registered_action() {
    for data in [Ok(vec![]), Err(io::ErrorKind::NotFound.into())] {
        let answer = install(async |_, _| output(0, ""), async |_| data, async || Ok(false)).await;
        assert_eq!(answer, Err(Failure::Unverified));
    }
    let first = Cell::new(true);
    let answer = install(
        async |_, _| output(0, ""),
        async |_| Ok(POLICY.to_vec()),
        async || {
            if first.replace(false) {
                Ok(false)
            } else {
                Err(Failure::Unverified)
            }
        },
    )
    .await;
    assert_eq!(answer, Err(Failure::Unverified));
}

#[tokio::test]
async fn a_registered_action_never_triggers_another_prompt() {
    install(async |_, _| panic!("unexpected prompt"), async |_| Ok(POLICY.to_vec()), async || Ok(true)).await.unwrap();
}
