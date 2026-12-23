use anyhow::{bail, Context, Result};
use krnl_cloud::{router, run_escrow_command, run_invite_command, run_ops_command, Config};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.split_first() {
        Some((command, args)) if command == "comp" => {
            return krnl_cloud::run_comp_command(args, std::io::stdout().lock())
        }
        Some((command, args)) if command == "bring-in" => return krnl_cloud::run_bring_in_command(args).await,
        Some((command, args)) if command == "invite" => {
            return run_invite_command(args, std::io::stdout().lock()).await;
        }
        Some((command, args))
            if matches!(command.as_str(), "escrow-public-key" | "escrow-canary" | "escrow-recover") =>
        {
            return run_escrow_command(command, args, std::io::stdout().lock());
        }
        Some((command, args))
            if matches!(
                command.as_str(),
                "ops-status"
                    | "ops-visit"
                    | "ops-restore-workspace"
                    | "ops-upgrade"
                    | "ops-review"
                    | "ops-backup-control"
                    | "ops-restore-drill"
            ) =>
        {
            return run_ops_command(command, args, std::io::stdout().lock()).await;
        }
        Some((help, [])) if help == "--help" || help == "-h" => {
            println!("Run krnl-cloud to serve the dashboard. Operator commands include bring-in, comp, invite, escrow-recover, ops-status, ops-visit, ops-restore-workspace, ops-upgrade, ops-review, ops-backup-control and ops-restore-drill.");
            return Ok(());
        }
        Some(_) => bail!("Unknown command. Run krnl-cloud --help."),
        None => (),
    }
    tracing_subscriber::fmt().with_max_level(tracing::Level::INFO).init();
    let config = Config::from_env()?;
    let listener = tokio::net::TcpListener::bind(config.listen).await.context("binding KRNL Cloud")?;
    let door = config.door.clone();
    let app = router(config)?;
    tracing::info!("KRNL Cloud listening on {}", listener.local_addr()?);
    let serve = |app: axum::Router| async {
        let app = app.into_make_service_with_connect_info::<std::net::SocketAddr>();
        anyhow::Ok(axum::serve(listener, app).with_graceful_shutdown(stopped()).await?)
    };
    match door {
        Some(door) => tokio::try_join!(serve(door.beside(app.clone())), door.serve(app, stopped())).map(drop),
        None => serve(app).await,
    }
}

async fn stopped() {
    let _ = tokio::signal::ctrl_c().await;
}
