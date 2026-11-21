use super::*;

fn config() -> Config {
    Config {
        executable: "/opt/krnl/bin/cloudflared".into(),
        tunnel: Uuid::nil(),
        credentials_file: "/private/fixture/creds.json".into(),
    }
}

#[test]
fn named_connector_has_one_unix_origin_and_a_denying_fallback() {
    let config = config();
    let socket = Path::new("/private/fixture/public.sock");
    let settings = connector_config(&config, socket, "forms.example.test").unwrap();
    assert_eq!(settings["tunnel"], config.tunnel.to_string());
    assert_eq!(settings["credentials-file"], "/private/fixture/creds.json");
    assert_eq!(settings["warp-routing"]["enabled"], false);
    assert_eq!(
        settings["ingress"],
        json!([
            {"hostname":"forms.example.test","service":"unix:/private/fixture/public.sock"},
            {"service":"http_status:404"}
        ])
    );
    let child = command(&config, Path::new("/private/fixture/generated.json"));
    let child = child.as_std();
    assert_eq!(child.get_program(), config.executable);
    assert_eq!(
        child.get_args().collect::<Vec<_>>(),
        [
            "tunnel",
            "--config",
            "/private/fixture/generated.json",
            "--no-autoupdate",
            "--loglevel",
            "fatal",
            "run",
            "00000000-0000-0000-0000-000000000000"
        ]
    );
}

#[tokio::test]
async fn exited_connector_is_restarted_and_killed_on_shutdown() {
    let first = Command::new("/bin/sh").args(["-c", "exit 1"]).kill_on_drop(true).spawn().unwrap();
    let (stop, stopped) = oneshot::channel();
    let (restarted, pid) = oneshot::channel();
    let mut restarted = Some(restarted);
    let task = tokio::spawn(async move {
        supervise(
            first,
            || {
                let child = Command::new("/bin/sleep").arg("60").kill_on_drop(true).spawn()?;
                restarted.take().unwrap().send(child.id().unwrap()).unwrap();
                Ok(child)
            },
            stopped,
        )
        .await;
    });
    let pid = time::timeout(Duration::from_secs(10), pid).await.unwrap().unwrap() as libc::pid_t;
    PublicTunnel { stop: Some(stop), task }.shutdown().await;
    // SAFETY: signal zero checks whether the child still exists and sends no signal.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
}

#[tokio::test]
async fn start_checks_private_files_and_cleans_up_the_fake_connector_config() {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::UnixListener;

    struct Directory(PathBuf);
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let directory = Directory(std::env::temp_dir().join(format!("kt-{}", Uuid::new_v4().simple())));
    fs::DirBuilder::new().mode(0o700).create(&directory.0).unwrap();
    let dir = &directory.0;
    let socket = dir.join("public.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let credentials = dir.join("credentials.json");
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(&credentials).unwrap();
    let executable = dir.join("connector");
    fs::write(&executable, "#!/bin/sh\nexec /bin/sleep 60\n").unwrap();
    fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
    let config =
        || Config { executable: executable.clone(), tunnel: Uuid::nil(), credentials_file: credentials.clone() };

    fs::set_permissions(&socket, fs::Permissions::from_mode(0o666)).unwrap();
    assert!(start(config(), &socket, "forms.example.test").is_err());
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();

    // SAFETY: geteuid only reads the process's effective user ID.
    if unsafe { libc::geteuid() } != 0 {
        let tunnel = start(config(), &socket, "forms.example.test").unwrap();
        let generated = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|entry| entry.file_name().unwrap().to_string_lossy().starts_with("cloudflared-"))
            .unwrap();
        assert_eq!(fs::symlink_metadata(&generated).unwrap().mode() & 0o777, 0o600);
        tunnel.shutdown().await;
        assert!(!generated.exists());
    }
    drop(listener);
}
