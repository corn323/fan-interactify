mod app;
mod config;
mod interaction;
mod internal;
mod ratelimit;
mod store;
mod tokens;
mod ws;

use std::time::Duration;

#[cfg(windows)]
pub fn platform_rss_bytes() -> u64 {
    // Minimal FFI to psapi GetProcessMemoryInfo without extra crates.
    #[repr(C)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    #[link(name = "psapi")]
    extern "C" {
        fn GetCurrentProcess() -> isize;
        fn GetProcessMemoryInfo(proc: isize, counters: *mut Counters, cb: u32) -> i32;
    }
    unsafe {
        let mut c = Counters {
            cb: std::mem::size_of::<Counters>() as u32,
            page_fault_count: 0,
            peak_working_set_size: 0,
            working_set_size: 0,
            quota_peak_paged_pool_usage: 0,
            quota_paged_pool_usage: 0,
            quota_peak_non_paged_pool_usage: 0,
            quota_non_paged_pool_usage: 0,
            pagefile_usage: 0,
            peak_pagefile_usage: 0,
        };
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) != 0 {
            return c.working_set_size as u64;
        }
    }
    0
}

#[cfg(not(windows))]
pub fn platform_rss_bytes() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmRSS:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|v| v.parse::<u64>().ok())
                .map(|kb| kb * 1024)
        })
        .unwrap_or(0)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let config = config::RelayConfig::from_env();
    let host = config.host.clone();
    let port = config.port;
    let state = app::AppState::new(config);

    // Aggregation flusher: every 50ms send latest-motion batches to hosts.
    {
        let st = state.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(50));
            loop {
                tick.tick().await;
                for (sid, items) in st.store.drain_batches() {
                    if let Some(tx) = st.store.host_of(&sid) {
                        let frame =
                            serde_json::to_string(&fi_protocol::ServerToHostMessage::RelayBatch {
                                events: items,
                            })
                            .unwrap_or_default();
                        if tx.try_send(frame).is_err() {
                            st.dropped_motions
                                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        }
                    }
                }
            }
        });
    }
    // Session cleanup.
    {
        let st = state.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(30));
            loop {
                tick.tick().await;
                st.store
                    .cleanup(st.config.session_idle_ms, st.config.unclaimed_session_ms);
                let now = store::now_ms();
                let mut map = st.idem.lock().await;
                map.retain(|_, e| e.expires_at > now);
            }
        });
    }
    // Peer health / capacity cache (control plane only).
    {
        let st = state.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            loop {
                tick.tick().await;
                for peer in st.config.peers.clone() {
                    let url = format!("{}/internal/v1/health", peer.trim_end_matches('/'));
                    if let Ok(resp) = st.http.get(&url).send().await {
                        if resp.status().is_success() {
                            if let Ok(v) = resp.json::<serde_json::Value>().await {
                                if let Some(n) = v.get("clients").and_then(|x| x.as_u64()) {
                                    st.peer_client_counts
                                        .lock()
                                        .await
                                        .insert(peer.clone(), n as usize);
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    let router = app::router(state);
    let listener = tokio::net::TcpListener::bind(format!("{host}:{port}")).await?;
    tracing::info!(host = %host, port, "fi-relay listening");
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    tracing::info!("fi-relay shut down");
    Ok(())
}

/// SIGTERM (systemd stop/restart) and Ctrl-C drain in-flight HTTP
/// requests and active WebSockets before the process exits, instead of
/// dropping every connection abruptly at process kill.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
