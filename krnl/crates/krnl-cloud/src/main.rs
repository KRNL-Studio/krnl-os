use anyhow::{Context, Result};
use krnl_cloud::{router, Config};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_max_level(tracing::Level::INFO).init();
    let config = Config::from_env()?;
    let listener = tokio::net::TcpListener::bind(config.listen).await.context("binding KRNL Cloud")?;
    tracing::info!("KRNL Cloud listening on {}", listener.local_addr()?);
    axum::serve(listener, router(config)?.into_make_service_with_connect_info::<std::net::SocketAddr>())
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
