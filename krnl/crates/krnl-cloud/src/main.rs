use anyhow::{Context, Result};
use krnl_cloud::{router, Config};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_max_level(tracing::Level::INFO).init();
    let config = Config::from_env()?;
    let listener = tokio::net::TcpListener::bind(config.listen).await.context("binding the cloud dashboard")?;
    tracing::info!("KRNL Cloud dashboard listening on {}", listener.local_addr()?);
    axum::serve(listener, router(config)?)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
