//! Relay configuration from `RELAY_*` env vars (see docs/relay-deployment.md).
use std::collections::HashSet;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct RelayConfig {
    pub host: String,
    pub port: u16,
    pub audience_dir: PathBuf,
    pub interactive_dir: PathBuf,
    pub host_key: String,
    pub public_base_url: Option<String>,
    pub allowed_origins: Vec<String>,
    pub trust_proxy: bool,
    pub session_ttl_ms: u64,
    pub session_idle_ms: u64,
    pub max_sessions: usize,
    /// Relay-mode per-session audience ceiling. 0 = no fixed product
    /// cap: admission is bounded by max_connections, per-IP limits and
    /// the resource guard below instead.
    pub max_clients_per_session: usize,
    /// Resource-based admission guard: reject NEW audience credentials
    /// when host MemAvailable falls below this many MiB (0 disables).
    /// Existing connections are never dropped by this guard.
    pub min_available_memory_mb: u64,
    /// Reject new credentials when 1-minute load average exceeds this
    /// multiple of CPU count (x100; 0 disables). 400 = 4.0x cores.
    pub max_load_per_core_x100: u64,
    pub max_p2p_clients_per_session: usize,
    pub max_connections: usize,
    pub max_connections_per_ip: usize,
    pub max_host_connections_per_ip: usize,
    pub max_buffered_bytes: usize,
    pub max_asset_bytes: usize,
    pub max_active_sessions_per_ip: usize,
    pub unclaimed_session_ms: u64,
    pub create_window_ms: u64,
    pub create_limit: usize,
    pub connect_window_ms: u64,
    pub connect_limit: usize,
    /// `/signal` WebSocket handshake attempts per IP per window. The
    /// default must absorb a legitimate join storm behind ONE shared NAT
    /// address (venue Wi-Fi / carrier-grade NAT with ~200 audience
    /// members reconnecting within the same minute, retries included)
    /// while still bounding a single-IP flood to a finite rate. Operators
    /// with many legitimately distinct IPs can lower it.
    pub handshake_window_ms: u64,
    pub handshake_limit: usize,
    /// Server->peer WS ping cadence and the inbound-activity deadline
    /// (any frame, incl. auto-pong, resets it). Half-open peers that stop
    /// responding are closed so their connection slots are recycled.
    pub signal_ping_ms: u64,
    pub signal_pong_timeout_ms: u64,
    // --- cluster (new) ---
    pub node_id: String,
    pub peers: Vec<String>,
    pub internal_secret: String,
    pub credential_secret: String,
    pub build_commit: String,
}

fn num(env: &str, fallback: u64, min: u64, max: u64) -> u64 {
    match std::env::var(env) {
        Ok(v) if !v.is_empty() => v
            .trim()
            .parse::<f64>()
            .map(|n| {
                if n.is_finite() {
                    n.clamp(min as f64, max as f64) as u64
                } else {
                    fallback
                }
            })
            .unwrap_or(fallback),
        _ => fallback,
    }
}

fn boolean(env: &str, fallback: bool) -> bool {
    match std::env::var(env) {
        Ok(v) => {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true")
        }
        Err(_) => fallback,
    }
}

fn origin_list(raw: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for part in raw.split(',') {
        let t = part.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(u) = url::Url::parse(t) {
            if (u.scheme() == "https" || u.scheme() == "http")
                && seen.insert(u.origin().ascii_serialization())
            {
                out.push(u.origin().ascii_serialization());
            }
        }
    }
    out
}

impl RelayConfig {
    pub fn from_env() -> Self {
        let audience_dir = std::env::var("RELAY_AUDIENCE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("audience"));
        let interactive_dir = std::env::var("RELAY_INTERACTIVE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("interactive"));
        let public_base_url = std::env::var("RELAY_PUBLIC_URL")
            .ok()
            .map(|s| s.trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let peers: Vec<String> = std::env::var("RELAY_PEERS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let configured = std::env::var("RELAY_ALLOWED_ORIGINS").unwrap_or_default();
        let mut allowed_origins = {
            let l = origin_list(&configured);
            if !l.is_empty() {
                l
            } else if let Some(p) = &public_base_url {
                origin_list(p)
            } else {
                Vec::new()
            }
        };
        // Browser failover: an audience page loaded from a peer node must be
        // able to open its WebSocket to this node (origin != this Host), so
        // configured peer origins are always allowed. Arbitrary origins are
        // still rejected; credentials remain required for client role.
        for origin in origin_list(&peers.join(",")) {
            if !allowed_origins.contains(&origin) {
                allowed_origins.push(origin);
            }
        }
        Self {
            host: std::env::var("RELAY_HOST").unwrap_or_else(|_| "127.0.0.1".into()),
            port: num("RELAY_PORT", 8787, 1, 65_535) as u16,
            audience_dir,
            interactive_dir,
            host_key: std::env::var("RELAY_HOST_KEY")
                .unwrap_or_default()
                .trim()
                .to_string(),
            public_base_url,
            allowed_origins,
            trust_proxy: boolean("RELAY_TRUST_PROXY", false),
            session_ttl_ms: num(
                "RELAY_SESSION_TTL_MS",
                12 * 60 * 60 * 1000,
                60_000,
                7 * 24 * 60 * 60 * 1000,
            ),
            session_idle_ms: num(
                "RELAY_SESSION_IDLE_MS",
                2 * 60 * 60 * 1000,
                60_000,
                7 * 24 * 60 * 60 * 1000,
            ),
            max_sessions: num("RELAY_MAX_SESSIONS", 30, 1, 1_000) as usize,
            max_clients_per_session: num("RELAY_MAX_CLIENTS_PER_SESSION", 1_000, 0, 100_000)
                as usize,
            min_available_memory_mb: num("RELAY_MIN_AVAILABLE_MEMORY_MB", 1_024, 0, 65_536),
            max_load_per_core_x100: num("RELAY_MAX_LOAD_PER_CORE_X100", 400, 0, 10_000),
            max_p2p_clients_per_session: num("RELAY_MAX_P2P_CLIENTS_PER_SESSION", 500, 1, 5_000)
                as usize,
            max_connections: num("RELAY_MAX_CONNECTIONS", 5_000, 1, 100_000) as usize,
            max_connections_per_ip: num("RELAY_MAX_CONNECTIONS_PER_IP", 1_500, 1, 20_000) as usize,
            max_host_connections_per_ip: num("RELAY_MAX_HOST_CONNECTIONS_PER_IP", 40, 1, 1_000)
                as usize,
            max_buffered_bytes: num(
                "RELAY_MAX_BUFFERED_BYTES",
                512 * 1024,
                16 * 1024,
                16 * 1024 * 1024,
            ) as usize,
            max_asset_bytes: num(
                "RELAY_MAX_ASSET_BYTES",
                3 * 1024 * 1024,
                1_024,
                3 * 1024 * 1024,
            ) as usize,
            max_active_sessions_per_ip: num("RELAY_MAX_ACTIVE_SESSIONS_PER_IP", 3, 1, 1_000)
                as usize,
            unclaimed_session_ms: num(
                "RELAY_UNCLAIMED_SESSION_MS",
                5 * 60 * 1000,
                10_000,
                24 * 60 * 60 * 1000,
            ),
            create_window_ms: num(
                "RELAY_CREATE_WINDOW_MS",
                60 * 60 * 1000,
                1_000,
                24 * 60 * 60 * 1000,
            ),
            create_limit: num("RELAY_CREATE_LIMIT", 120, 1, 10_000) as usize,
            connect_window_ms: num(
                "RELAY_CONNECT_WINDOW_MS",
                60 * 1000,
                1_000,
                24 * 60 * 60 * 1000,
            ),
            connect_limit: num("RELAY_CONNECT_LIMIT", 1_500, 1, 100_000) as usize,
            handshake_window_ms: num("RELAY_HANDSHAKE_WINDOW_MS", 60_000, 1_000, 3_600_000),
            handshake_limit: num("RELAY_HANDSHAKE_LIMIT", 3_000, 1, 100_000) as usize,
            signal_ping_ms: num("RELAY_SIGNAL_PING_MS", 30_000, 100, 300_000),
            signal_pong_timeout_ms: num("RELAY_SIGNAL_PONG_TIMEOUT_MS", 90_000, 200, 600_000),
            node_id: std::env::var("RELAY_NODE_ID").unwrap_or_else(|_| "node-1".into()),
            peers,
            internal_secret: std::env::var("RELAY_INTERNAL_SECRET").unwrap_or_default(),
            credential_secret: std::env::var("RELAY_CREDENTIAL_SECRET").unwrap_or_default(),
            build_commit: std::env::var("RELAY_BUILD_COMMIT").unwrap_or_else(|_| "dev".into()),
        }
    }
}
