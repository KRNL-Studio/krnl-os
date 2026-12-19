use anyhow::{bail, Context, Result};
use krnl_cloud::{router, run_escrow_command, run_invite_command, run_ops_command, Config};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.split_first() {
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
            if matches!(command.as_str(), "ops-status" | "ops-backup-control" | "ops-restore-drill") =>
        {
            return run_ops_command(command, args, std::io::stdout().lock()).await;
        }
        Some((help, [])) if help == "--help" || help == "-h" => {
            println!("Run krnl-cloud to serve the dashboard. Operator commands include bring-in, invite, escrow-recover, ops-status, ops-backup-control and ops-restore-drill.");
            return Ok(());
        }
        Some(_) => bail!("Unknown command. Run krnl-cloud --help."),
        None => (),
    }
    tracing_subscriber::fmt().with_max_level(tracing::Level::INFO).init();
    let config = Config::from_env()?;
    let listener = tokio::net::TcpListener::bind(config.listen).await.context("binding KRNL Cloud")?;
    let app = router(config)?;
    tracing::info!("KRNL Cloud listening on {}", listener.local_addr()?);
    axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>())
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
