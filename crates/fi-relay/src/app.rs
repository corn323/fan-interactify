//! HTTP API (v1 shapes, additive shard fields for cross-node failover).
use axum::{
    body::Bytes,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use fi_protocol::{DisplayPayload, VpsSessionMode, PROTOCOL_VERSION};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, AtomicUsize};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

use crate::config::RelayConfig;
use crate::ratelimit::RateLimiter;
use crate::store::{normalize_display, now_ms, public_display, Session, Store, StoredDisplay};
use crate::tokens;

pub const IDEMPOTENCY_TTL_MS: u64 = 2 * 60 * 1000;
const MAX_IDEMPOTENCY: usize = 1_000;
pub const HOST_MESSAGE_LIMIT: usize = 20_000;
pub const HOST_MESSAGE_WINDOW_MS: u64 = 1_000;

/// Composite idempotency identity: (source IP, Idempotency-Key). The IP
/// component keeps two clients sharing the same key text from overwriting
/// each other's completed-entry cache (or serializing against each
/// other's flight lock): each IP replays only its own session, exactly as
/// the entry-level IP check in `idem_existing_response` always intended.
/// A tuple (not a joined string) so no separator collision is possible.
pub type IdemKey = (String, String);

/// Per-(IP, key) idempotency flight registry: composite key -> (lock, refcount).
pub type IdemFlights = HashMap<IdemKey, (Arc<tokio::sync::Mutex<()>>, usize)>;

#[derive(Clone)]
pub struct IdemEntry {
    pub session_id: String,
    pub host_token: String,
    pub join_token: String,
    pub ip: String,
    pub expires_at: u64,
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<RelayConfig>,
    pub store: Store,
    pub create_limiter: Arc<RateLimiter>,
    pub connect_limiter: Arc<RateLimiter>,
    pub handshake_limiter: Arc<RateLimiter>,
    pub host_msg_limiter: Arc<RateLimiter>,
    pub idem: Arc<Mutex<HashMap<IdemKey, IdemEntry>>>,
    /// Per-(IP, Idempotency-Key) creation flights (composite key ->
    /// (lock, refcount)): concurrent creates with the same composite key
    /// serialize on that flight lock only; different IPs (even with the
    /// same key text) and different keys proceed in parallel. Entries are
    /// removed when the last holder/waiter releases, so the registry
    /// cannot grow without bound.
    pub idem_flights: Arc<std::sync::Mutex<IdemFlights>>,
    pub total_connections: Arc<AtomicUsize>,
    /// Connection counters use `std` mutexes with tiny critical
    /// sections so the RAII `ConnectionLease` can release them
    /// synchronously from `Drop` (panic/abort safe — no await needed).
    pub ip_connections: Arc<std::sync::Mutex<HashMap<String, usize>>>,
    pub host_ip_connections: Arc<std::sync::Mutex<HashMap<String, usize>>>,
    pub peer_client_counts: Arc<Mutex<HashMap<String, usize>>>,
    pub credential_secret: Arc<Vec<u8>>,
    pub http: reqwest::Client,
    pub dropped_motions: Arc<AtomicU64>,
    /// Outbound frames dropped because a bounded per-connection queue was
    /// full (slow consumer) — observability for backpressure losses.
    pub dropped_frames: Arc<AtomicU64>,
    pub audience_index_cache: Arc<Mutex<Option<String>>>,
}

impl AppState {
    pub fn new(config: RelayConfig) -> Self {
        let credential_secret: Vec<u8> = if !config.credential_secret.is_empty() {
            config.credential_secret.as_bytes().to_vec()
        } else {
            tracing::warn!(
                "RELAY_CREDENTIAL_SECRET unset: connect credentials valid only on this node until restart (required for cross-node failover)"
            );
            tokens::random_secret_bytes(32)
        };
        if config.internal_secret.is_empty() && !config.peers.is_empty() {
            tracing::warn!(
                "RELAY_INTERNAL_SECRET unset with RELAY_PEERS set: cross-node session sync disabled"
            );
        }
        if config.host_key.is_empty() {
            tracing::warn!(
                "RELAY_HOST_KEY unset: session creation is unauthenticated (bounded only by per-IP create limits); set a host key in production"
            );
        }
        let create_limiter = Arc::new(RateLimiter::new(
            config.create_limit,
            config.create_window_ms,
        ));
        let connect_limiter = Arc::new(RateLimiter::new(
            config.connect_limit,
            config.connect_window_ms,
        ));
        let host_msg_limiter =
            Arc::new(RateLimiter::new(HOST_MESSAGE_LIMIT, HOST_MESSAGE_WINDOW_MS));
        let handshake_limiter = Arc::new(RateLimiter::new(
            config.handshake_limit,
            config.handshake_window_ms,
        ));
        Self {
            store: Store::new(),
            config: Arc::new(config),
            create_limiter,
            connect_limiter,
            handshake_limiter,
            host_msg_limiter,
            idem: Arc::new(Mutex::new(HashMap::new())),
            idem_flights: Arc::new(std::sync::Mutex::new(HashMap::new())),
            total_connections: Arc::new(AtomicUsize::new(0)),
            ip_connections: Arc::new(std::sync::Mutex::new(HashMap::new())),
            host_ip_connections: Arc::new(std::sync::Mutex::new(HashMap::new())),
            peer_client_counts: Arc::new(Mutex::new(HashMap::new())),
            credential_secret: Arc::new(credential_secret),
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(5))
                .build()
                .unwrap_or_default(),
            dropped_motions: Arc::new(AtomicU64::new(0)),
            dropped_frames: Arc::new(AtomicU64::new(0)),
            audience_index_cache: Arc::new(Mutex::new(None)),
        }
    }

    pub fn peer_count_total(&self) -> usize {
        // Best-effort cached peer counts (filled by the sync task).
        let map = self.peer_client_counts.try_lock();
        match map {
            Ok(m) => m.values().sum(),
            Err(_) => 0,
        }
    }

    pub fn node_urls(&self, request_base: &str) -> Vec<String> {
        let mut urls = vec![request_base.trim_end_matches('/').to_string()];
        for p in &self.config.peers {
            urls.push(p.trim_end_matches('/').to_string());
        }
        urls
    }

    /// Node URLs that are *confirmed holders* of this session. A session
    /// marked single-node (peer replication failed or unconfigured) must
    /// never advertise peer URLs: no audience may be sharded onto a node
    /// that does not hold the session. Replica nodes store
    /// `single_node=false` once they hold the session, so on a replica
    /// this returns [self, configured peers...] as before.
    pub fn session_node_urls(&self, session: &Session, request_base: &str) -> Vec<String> {
        if session.single_node {
            vec![request_base.trim_end_matches('/').to_string()]
        } else {
            self.node_urls(request_base)
        }
    }

    pub fn session_limit(&self, mode: VpsSessionMode) -> usize {
        match mode {
            VpsSessionMode::VpsP2p => self.config.max_p2p_clients_per_session,
            VpsSessionMode::VpsRelay => self.config.max_clients_per_session,
        }
    }

    pub fn can_add_client_global(&self, session_id: &str, mode: VpsSessionMode) -> bool {
        let limit = self.session_limit(mode);
        if limit == 0 {
            // No fixed per-session product cap (relay mode): bounded by
            // max_connections / per-IP limits at WS upgrade and by the
            // resource guard at credential issuance.
            return true;
        }
        let local = self.store.client_count_for(session_id);
        let total = local + self.peer_count_total();
        total < limit
    }

    /// Resource-based admission for NEW audience credentials. Returns
    /// false when the host is under memory/load pressure so new joins
    /// get a clean capacity error (and can fail over to a peer node)
    /// instead of pushing the node into OOM / thrash. Existing
    /// connections are unaffected. Unreadable /proc values fail open:
    /// the hard connection caps still apply.
    pub fn resource_admission_ok(&self) -> bool {
        let cfg = &self.config;
        if cfg.min_available_memory_mb > 0 {
            if let Some(avail_kb) = mem_available_kb() {
                if avail_kb < cfg.min_available_memory_mb * 1024 {
                    return false;
                }
            }
        }
        if cfg.max_load_per_core_x100 > 0 {
            if let Some(load1) = load_average_1m() {
                let cores = std::thread::available_parallelism()
                    .map(|n| n.get() as f64)
                    .unwrap_or(1.0);
                if load1 * 100.0 > cfg.max_load_per_core_x100 as f64 * cores {
                    return false;
                }
            }
        }
        true
    }
}

/// Decrement one flight-registry refcount, removing the entry at zero.
/// Poison-tolerant: a panicked holder of the registry mutex must never
/// wedge the refcount (every Drop path relies on this running).
fn release_idem_flight_ref(flights: &Arc<std::sync::Mutex<IdemFlights>>, key: &IdemKey) {
    let mut flights = flights.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = flights.get_mut(key) {
        entry.1 = entry.1.saturating_sub(1);
        if entry.1 == 0 {
            flights.remove(key);
        }
    }
}

/// RAII per-(IP, key) creation flight for `create_session`: while held,
/// other requests with the same composite key wait; on release the
/// registry refcount drops and the entry is removed when it reaches
/// zero, so the flight registry stays bounded by in-flight creates only.
pub struct IdemFlightGuard {
    flights: Arc<std::sync::Mutex<IdemFlights>>,
    key: IdemKey,
    // Held for its whole lifetime; `take()`n in Drop (see there).
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for IdemFlightGuard {
    fn drop(&mut self) {
        // Release order matters: the actual tokio mutex guard goes
        // FIRST, then the registry refcount. Decrementing first could
        // remove the registry entry (dropping its Arc<Mutex>) while
        // this guard still held the lock, letting a new arrival create
        // a second mutex for the same key and run its create section
        // concurrently with a woken waiter. Releasing the lock first
        // wakes the next waiter (whose refcount keeps the entry —
        // and that same mutex — alive); only then does our refcount
        // drop, and the entry is removed only when the last
        // holder/waiter is gone.
        let _ = self.guard.take();
        release_idem_flight_ref(&self.flights, &self.key);
    }
}

/// Cancellation-safe flight registration. Created *before* awaiting the
/// per-key lock and held across that await: if the waiting future is
/// cancelled (client disconnect, task abort), dropping this registration
/// decrements the refcount that was bumped before the await — the entry
/// can never leak a phantom waiter. On success it is disarmed and the
/// resulting `IdemFlightGuard` owns the single decrement instead.
struct IdemFlightRegistration {
    flights: Arc<std::sync::Mutex<IdemFlights>>,
    key: IdemKey,
    armed: bool,
}

impl Drop for IdemFlightRegistration {
    fn drop(&mut self) {
        if self.armed {
            release_idem_flight_ref(&self.flights, &self.key);
        }
    }
}

impl AppState {
    /// Acquire the singleflight lock for one (IP, Idempotency-Key) pair.
    /// The registry lock is held only to bump the refcount and clone the
    /// flight lock — never across the await or any peer sync — so
    /// unrelated IPs/keys (and unrelated creates) are never blocked by a
    /// slow cross-node replication.
    pub async fn acquire_idem_flight(&self, ip: &str, idem_key: &str) -> IdemFlightGuard {
        let key: IdemKey = (ip.to_string(), idem_key.to_string());
        let entry = {
            let mut flights = self.idem_flights.lock().unwrap_or_else(|e| e.into_inner());
            let e = flights
                .entry(key.clone())
                .or_insert_with(|| (Arc::new(tokio::sync::Mutex::new(())), 0));
            e.1 += 1;
            e.0.clone()
        };
        // Registration guard lives across the await below: cancellation
        // while queued releases the refcount via its Drop.
        let mut registration = IdemFlightRegistration {
            flights: self.idem_flights.clone(),
            key: key.clone(),
            armed: true,
        };
        let guard = entry.lock_owned().await;
        // Lock acquired: the flight guard now owns the decrement.
        registration.armed = false;
        IdemFlightGuard {
            flights: self.idem_flights.clone(),
            key,
            guard: Some(guard),
        }
    }
}

/// Shared test configuration (unit tests in this crate).
#[cfg(test)]
pub(crate) fn test_relay_config(trust_proxy: bool) -> RelayConfig {
    RelayConfig {
        host: "127.0.0.1".into(),
        port: 8787,
        audience_dir: std::path::PathBuf::from("audience"),
        interactive_dir: std::path::PathBuf::from("interactive"),
        host_key: String::new(),
        public_base_url: None,
        allowed_origins: Vec::new(),
        trust_proxy,
        session_ttl_ms: 60_000,
        session_idle_ms: 1_000,
        max_sessions: 30,
        max_clients_per_session: 1000,
        min_available_memory_mb: 0,
        max_load_per_core_x100: 0,
        max_p2p_clients_per_session: 500,
        max_connections: 5000,
        max_connections_per_ip: 1500,
        max_host_connections_per_ip: 40,
        max_buffered_bytes: 1024,
        max_asset_bytes: 1024,
        max_active_sessions_per_ip: 3,
        unclaimed_session_ms: 1000,
        create_window_ms: 1000,
        create_limit: 10,
        connect_window_ms: 1000,
        connect_limit: 10,
        handshake_window_ms: 1000,
        handshake_limit: 10,
        signal_ping_ms: 1000,
        signal_pong_timeout_ms: 1000,
        node_id: "test".into(),
        peers: Vec::new(),
        internal_secret: String::new(),
        credential_secret: String::new(),
        build_commit: "test".into(),
    }
}

fn mem_available_kb() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    text.lines()
        .find(|l| l.starts_with("MemAvailable:"))?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

fn load_average_1m() -> Option<f64> {
    std::fs::read_to_string("/proc/loadavg")
        .ok()?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

pub fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>, trust_proxy: bool) -> String {
    let peer_ip = peer.map(|p| p.ip());
    // X-Forwarded-For is honored ONLY when the direct peer is a loopback
    // proxy (the documented deployment: Caddy on the same host) and only
    // the RIGHTMOST entry is taken: the local proxy appends the real
    // client there, while every entry to its left may have been supplied
    // by the client itself. Only that rightmost entry is considered: if
    // it does not parse as an IP, earlier entries are NOT searched for a
    // parseable one (a client-forged left-hand entry must never become
    // the trusted client just because the proxy-appended entry is
    // malformed) — the loopback peer itself is used instead. The
    // deployed Caddy shape overwrites XFF with a single validated IP
    // (and rejects Cloudflare-range peers without one at the proxy), so
    // in that deployment the rightmost entry is the only entry. A
    // directly exposed relay must run with RELAY_TRUST_PROXY=false; with
    // trust on but a non-loopback peer the header is ignored entirely,
    // so it can neither evade per-IP limits nor frame another address.
    if trust_proxy {
        if let Some(ip) = peer_ip.filter(|ip| ip.is_loopback()) {
            if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
                let rightmost = xff.rsplit(',').next().map(str::trim).unwrap_or("");
                if let Ok(real) = rightmost.parse::<std::net::IpAddr>() {
                    return real.to_string();
                }
            }
            return ip.to_string();
        }
    }
    peer_ip
        .map(|p| p.to_string())
        .unwrap_or_else(|| "127.0.0.1".into())
}

pub fn public_base(headers: &HeaderMap, config: &RelayConfig, peer: Option<SocketAddr>) -> String {
    if let Some(p) = &config.public_base_url {
        return p.trim_end_matches('/').to_string();
    }
    // X-Forwarded-Proto gets exactly the same trust rule as
    // X-Forwarded-For (and client_ip): honored only when trust_proxy is
    // on AND the direct peer is a loopback proxy. The value is also
    // whitelisted to http/https — forwarding an arbitrary first token
    // into generated join URLs would let a direct client poison the
    // scheme of URLs built from this request.
    let trusted = config.trust_proxy && peer.map(|p| p.ip().is_loopback()).unwrap_or(false);
    let proto = if trusted {
        let first = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(',')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        match first.as_str() {
            "https" => "https",
            _ => "http",
        }
    } else {
        "http"
    };
    format!("{proto}://{}", sanitize_host_header(headers))
}

/// Host header reduced to a bare authority for URL building: trailing
/// path/userinfo/whitespace tricks are cut, anything unusable falls
/// back to loopback. (With `RELAY_PUBLIC_URL` configured this is unused.)
fn sanitize_host_header(headers: &HeaderMap) -> String {
    let raw = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    let authority: String = raw
        .chars()
        .take_while(|c| !c.is_whitespace() && *c != '/' && *c != '\\')
        .collect();
    if authority.is_empty() || authority.contains('@') || authority.chars().any(|c| c.is_control())
    {
        return "127.0.0.1".into();
    }
    authority
}

fn err(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"ok": false, "error": {"code": code, "message": message}})),
    )
        .into_response()
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let h = headers.get("authorization")?.to_str().ok()?;
    h.strip_prefix("Bearer ").map(|s| s.trim().to_string())
}

#[derive(Debug, Deserialize)]
pub struct TokenQuery {
    pub t: Option<String>,
    /// Optional persisted client id (credential refresh / failover reuse).
    pub cid: Option<String>,
}

pub fn origin_allowed(headers: &HeaderMap, config: &RelayConfig, origin: &str) -> bool {
    if config.allowed_origins.iter().any(|o| o == origin) {
        return true;
    }
    if let Ok(u) = url::Url::parse(origin) {
        if let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) {
            return u
                .host_str()
                .map(|_h| {
                    // `host` may include port; compare authority.
                    u.authority() == host
                })
                .unwrap_or(false);
        }
    }
    false
}

pub async fn health(State(st): State<AppState>) -> Response {
    let rss = crate::platform_rss_bytes();
    let dropped = st
        .dropped_motions
        .load(std::sync::atomic::Ordering::Relaxed);
    Json(json!({
        "ok": true,
        "build": {"commit": st.config.build_commit, "dirty": false},
        "resources": {"rssBytes": rss},
        "nodeId": st.config.node_id,
        "sessions": st.store.size(),
        "clients": st.store.client_count(),
        "connections": st.total_connections.load(std::sync::atomic::Ordering::Relaxed),
        "droppedMotions": dropped,
        "droppedFrames": st
            .dropped_frames
            .load(std::sync::atomic::Ordering::Relaxed),
        "maxBufferedBytes": st.config.max_buffered_bytes,
        "protocolVersion": PROTOCOL_VERSION,
    }))
    .into_response()
}

/// Replay a completed create for the composite `(ip, idem_key)` pair
/// (unexpired, session still live), returning the exact stored host/join
/// tokens. Expired entries are pruned. Used both as the fast path and as
/// the re-check after acquiring the flight lock. The entry's stored IP
/// is re-verified as a defensive check even though the composite key
/// already scopes the lookup.
async fn idem_existing_response(
    st: &AppState,
    composite_key: &IdemKey,
    ip: &str,
    base: &str,
) -> Option<Response> {
    let mut map = st.idem.lock().await;
    let entry = map.get(composite_key).cloned()?;
    if entry.expires_at > now_ms() && entry.ip == ip && st.store.contains(&entry.session_id) {
        let join_url = format!(
            "{base}/j/{}?t={}",
            entry.session_id,
            urlencoding(&entry.join_token)
        );
        let (single, epoch, nodes) = st
            .store
            .with_session(&entry.session_id, |s| {
                (s.single_node, s.epoch, st.session_node_urls(s, base))
            })
            .unwrap_or((true, 1, vec![base.to_string()]));
        return Some(
            (
                StatusCode::CREATED,
                Json(json!({
                    "ok": true,
                    "session": {"id": entry.session_id},
                    "hostToken": entry.host_token,
                    "joinUrl": join_url,
                    "nodes": nodes,
                    "singleNode": single,
                    "sessionEpoch": epoch,
                })),
            )
                .into_response(),
        );
    }
    if entry.expires_at <= now_ms() {
        map.remove(composite_key);
    }
    None
}

pub async fn create_session(
    State(st): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let cfg = st.config.clone();
    if !cfg.host_key.is_empty() {
        let presented = headers
            .get("x-relay-host-key")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if !tokens::safe_equal(&cfg.host_key, presented) {
            return err(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Invalid host key.",
            );
        }
    }
    let ip = client_ip(&headers, Some(peer), cfg.trust_proxy);
    let idem_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string();
    if idem_key.chars().count() > 200 {
        return err(
            StatusCode::BAD_REQUEST,
            "invalid_idempotency_key",
            "Idempotency key is too long.",
        );
    }
    let base = public_base(&headers, &cfg, Some(peer));
    // Idempotency singleflight, scoped by the composite (IP, key): the
    // same key text from a different IP is an unrelated flight with its
    // own cache entry — it must neither wait on nor overwrite this IP's
    // session. Concurrent creates with the same composite key must
    // produce exactly one session. The completed-entry check alone races
    // (both requests miss, both create, the second overwrites the idem
    // entry and orphans the first session), so after the fast-path miss
    // we serialize on the per-composite-key flight lock and re-check:
    // waiters replay the winner's response verbatim (same session id,
    // host token and join token) without consuming create quota again.
    // The flight is held across peer replication for this composite key
    // only — unrelated IPs/keys proceed in parallel, and a failed create
    // (validation/capacity/limiter) records no entry, so a waiter simply
    // retries its own creation attempt under the lock.
    let composite_key: IdemKey = (ip.clone(), idem_key.clone());
    let _idem_flight = if !idem_key.is_empty() {
        if let Some(resp) = idem_existing_response(&st, &composite_key, &ip, &base).await {
            return resp;
        }
        Some(st.acquire_idem_flight(&ip, &idem_key).await)
    } else {
        None
    };
    if !idem_key.is_empty() {
        if let Some(resp) = idem_existing_response(&st, &composite_key, &ip, &base).await {
            return resp;
        }
    }
    let mode_raw = body
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("vps-p2p");
    let mode = if mode_raw == "vps-relay" {
        VpsSessionMode::VpsRelay
    } else {
        VpsSessionMode::VpsP2p
    };
    let display: StoredDisplay = match body.get("display") {
        None => StoredDisplay::default(),
        Some(v) => match normalize_display(v) {
            Some(d) => d,
            None => {
                return err(
                    StatusCode::BAD_REQUEST,
                    "invalid_display",
                    "Invalid display settings.",
                )
            }
        },
    };
    if st.store.at_capacity(cfg.max_sessions) {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "capacity",
            "Relay session capacity reached.",
        );
    }
    // Active-sessions-per-IP check must not consume create quota on rejection.
    let now = now_ms();
    let active = st.store.active_count_for_ip(&ip);
    if active >= cfg.max_active_sessions_per_ip {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many active sessions.",
        );
    }
    if !st.create_limiter.consume(&ip).await {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many sessions.",
        );
    }
    let host_token = tokens::random_token(32);
    let join_token = tokens::random_token(32);
    let session_id = tokens::client_id();
    let session = Session {
        id: session_id.clone(),
        mode,
        created_at: now,
        expires_at: now + cfg.session_ttl_ms,
        last_activity: now,
        creator_ip: ip.clone(),
        host_ever_connected: false,
        host_token_hash: tokens::hash_token(&host_token),
        join_token_hash: tokens::hash_token(&join_token),
        display: display.clone(),
        asset: None,
        host_tx: None,
        host_generation: 0,
        epoch: 1,
        primary_node: cfg.node_id.clone(),
        // Conservative until every peer has acked replication: a connect
        // racing session creation must never shard onto an unconfirmed node.
        single_node: true,
        clients: HashMap::new(),
        latest_motion: HashMap::new(),
        interaction_snapshot: None,
        recent_targeted_interaction: std::collections::VecDeque::new(),
    };
    {
        let mut map = match st.store.sessions.write() {
            Ok(m) => m,
            Err(_) => {
                return err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "Internal error.",
                )
            }
        };
        if map.len() >= cfg.max_sessions {
            return err(
                StatusCode::TOO_MANY_REQUESTS,
                "capacity",
                "Relay session capacity reached.",
            );
        }
        map.insert(session_id.clone(), session);
    }
    // Cross-node replication (best effort, low frequency control plane only).
    // The session starts single-node; the flag is cleared only when every
    // configured peer has acknowledged holding the session.
    let mut single = true;
    if !cfg.peers.is_empty() && !cfg.internal_secret.is_empty() {
        let mut all_ok = true;
        for peer_url in &cfg.peers {
            let rec = json!({
                "id": session_id, "mode": mode_str(mode), "createdAt": now,
                "expiresAt": now + cfg.session_ttl_ms, "creatorIp": ip,
                "hostTokenHash": tokens::hash_token(&host_token),
                "joinTokenHash": tokens::hash_token(&join_token),
                "display": stored_display_json(&display), "epoch": 1,
                "primaryNode": cfg.node_id,
            });
            if !crate::internal::sync_session(&st, peer_url, &rec).await {
                all_ok = false;
                tracing::warn!(peer = %peer_url, "session sync to peer failed; session marked single-node");
            }
        }
        single = !all_ok;
    }
    if !single {
        let _ = st
            .store
            .with_session(&session_id, |s| s.single_node = false);
    }
    if !idem_key.is_empty() {
        let mut map = st.idem.lock().await;
        while map.len() >= MAX_IDEMPOTENCY {
            if let Some(k) = map.keys().next().cloned() {
                map.remove(&k);
            } else {
                break;
            }
        }
        map.insert(
            composite_key,
            IdemEntry {
                session_id: session_id.clone(),
                host_token: host_token.clone(),
                join_token: join_token.clone(),
                ip,
                expires_at: now + IDEMPOTENCY_TTL_MS,
            },
        );
    }
    let join_url = format!("{base}/j/{session_id}?t={}", urlencoding(&join_token));
    // Degraded sessions advertise only the primary: peers that never acked
    // do not hold this session and must receive neither host nor audience.
    let nodes = if single {
        vec![base.clone()]
    } else {
        st.node_urls(&base)
    };
    (StatusCode::CREATED, Json(json!({
        "ok": true,
        "session": {"id": session_id, "mode": mode_str(mode), "expiresAt": now + cfg.session_ttl_ms},
        "hostToken": host_token,
        "joinUrl": join_url,
        "nodes": nodes,
        "sessionEpoch": 1,
        "singleNode": single,
    })))
    .into_response()
}

pub fn mode_str(m: VpsSessionMode) -> &'static str {
    match m {
        VpsSessionMode::VpsP2p => "vps-p2p",
        VpsSessionMode::VpsRelay => "vps-relay",
    }
}

pub fn stored_display_json(d: &StoredDisplay) -> Value {
    json!({
        "preset": match d.preset { fi_protocol::WavingItemPreset::Classic => "classic", fi_protocol::WavingItemPreset::Custom => "custom" },
        "color": d.color, "size": d.size, "swingAmplitude": d.swing_amplitude, "version": d.version,
    })
}

pub fn urlencoding(s: &str) -> String {
    // join token is base64url (no padding); only needs %-escaping of '+','/','=' which never occur.
    s.replace('%', "%25")
        .replace('+', "%2B")
        .replace('/', "%2F")
        .replace('=', "%3D")
}

pub async fn connect_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let cfg = st.config.clone();
    let valid = st.store.with_session(&id, |s| {
        tokens::token_matches(&s.join_token_hash, q.t.as_deref())
    });
    match valid {
        Some(true) => {}
        _ => {
            return err(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Invalid join token.",
            )
        }
    }
    let (mode, single_node) = st
        .store
        .with_session(&id, |s| (s.mode, s.single_node))
        .unwrap_or((VpsSessionMode::VpsP2p, true));
    if !st.can_add_client_global(&id, mode) {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "capacity",
            "Session is full.",
        );
    }
    if !st.resource_admission_ok() {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            "capacity",
            "Node is under resource pressure; try another node.",
        );
    }
    let ip = client_ip(&headers, Some(peer), cfg.trust_proxy);
    if !st.connect_limiter.consume(&ip).await {
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many credentials.",
        );
    }
    let now = now_ms();
    // Credential refresh reuses the persisted client id when one is
    // presented (validated), so failover never forks one viewer into two
    // ghost identities across nodes.
    let (cid, cred, expires) = match q.cid.as_deref().filter(|c| tokens::valid_client_id(c)) {
        Some(existing) => tokens::issue_credential_for(
            &st.credential_secret,
            &id,
            existing,
            2 * 60 * 60 * 1000,
            now,
        ),
        None => tokens::issue_credential(&st.credential_secret, &id, 2 * 60 * 60 * 1000, now),
    };
    // Shard assignment: hash clientId over *holder* nodes only. A single-node
    // (degraded) session shards exclusively onto this primary.
    let base = public_base(&headers, &cfg, Some(peer));
    let nodes = if single_node {
        vec![base.clone()]
    } else {
        st.node_urls(&base)
    };
    let shard = shard_for(&cid, nodes.len());
    let shard_url = nodes.get(shard).cloned().unwrap_or(base.clone());
    Json(json!({
        "ok": true,
        "clientId": cid,
        "credential": cred,
        "expiresAt": expires,
        "shardUrl": shard_url,
        "failoverUrls": nodes,
        "singleNode": single_node,
    }))
    .into_response()
}

pub fn shard_for(client_id: &str, node_count: usize) -> usize {
    if node_count <= 1 {
        return 0;
    }
    // FNV-1a over client id bytes.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in client_id.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    (h % node_count as u64) as usize
}

async fn authorized_host(
    st: &AppState,
    headers: &HeaderMap,
    id: &str,
) -> Option<(VpsSessionMode, String, u64, bool)> {
    let token = bearer_token(headers)?;
    let mut out = None;
    let _ = st.store.with_session(id, |s| {
        if tokens::token_matches(&s.host_token_hash, Some(&token)) {
            out = Some((s.mode, s.primary_node.clone(), s.epoch, s.single_node));
        }
    });
    out
}

pub async fn delete_session(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    match authorized_host(&st, &headers, &id).await {
        None => err(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Invalid session token.",
        ),
        Some(_) => {
            if let Ok(mut map) = st.store.sessions.write() {
                if let Some(mut s) = map.remove(&id) {
                    crate::store::shutdown_session(&mut s);
                }
            }
            Json(json!({"ok": true})).into_response()
        }
    }
}

pub async fn put_display(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (mode, primary, _epoch, _single) = match authorized_host(&st, &headers, &id).await {
        Some(v) => v,
        None => {
            return err(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Invalid session token.",
            )
        }
    };
    let _ = mode;
    // Primary-only writes prevent split-brain display divergence. When no
    // cluster is configured (single node), primary is always self.
    if !st.config.peers.is_empty() && primary != st.config.node_id {
        return err(
            StatusCode::CONFLICT,
            "not_primary",
            "Session is owned by another node; retry via its URL.",
        );
    }
    let display = match normalize_display(&body) {
        Some(d) => d,
        None => {
            return err(
                StatusCode::BAD_REQUEST,
                "invalid_display",
                "Invalid display settings.",
            )
        }
    };
    let payload: Option<DisplayPayload> = st.store.with_session(&id, |s| {
        if display.version >= s.display.version {
            s.display = display.clone();
        }
        s.touch();
        public_display(&s.id, &s.display.clone(), s.asset.is_some())
    });
    let Some(payload) = payload else {
        return err(StatusCode::NOT_FOUND, "not_found", "Session not found.");
    };
    broadcast_display(&st, &id, &payload);
    // Replicate to peers (best effort).
    if !st.config.peers.is_empty() && !st.config.internal_secret.is_empty() {
        for peer in &st.config.peers {
            crate::internal::sync_display(&st, peer, &id, &stored_display_json(&display)).await;
        }
    }
    Json(json!({"ok": true, "display": payload})).into_response()
}

pub fn broadcast_display(st: &AppState, session_id: &str, payload: &DisplayPayload) {
    let frame = serde_json::json!({"type":"display","display":payload}).to_string();
    send_to_session_clients(st, session_id, &frame);
}

pub fn send_to_session_clients(st: &AppState, session_id: &str, frame: &str) {
    let targets: Vec<mpsc::Sender<String>> = st
        .store
        .with_session(session_id, |s| {
            s.clients.values().map(|c| c.tx.clone()).collect()
        })
        .unwrap_or_default();
    for tx in targets {
        if tx.try_send(frame.to_string()).is_err() {
            // Bounded queue full (slow consumer) or receiver gone: the
            // drop is counted like every other outbound loss so it is
            // visible in /health instead of silent.
            st.dropped_frames
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

fn asset_kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        Some("image/png")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub async fn put_asset(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (_mode, primary, _e, _s) = match authorized_host(&st, &headers, &id).await {
        Some(v) => v,
        None => {
            return err(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Invalid session token.",
            )
        }
    };
    if !st.config.peers.is_empty() && primary != st.config.node_id {
        return err(
            StatusCode::CONFLICT,
            "not_primary",
            "Session is owned by another node.",
        );
    }
    if body.is_empty() {
        return err(
            StatusCode::BAD_REQUEST,
            "invalid_asset",
            "Missing image data.",
        );
    }
    if body.len() > st.config.max_asset_bytes {
        return err(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "Payload too large.",
        );
    }
    let Some(kind) = asset_kind(&body) else {
        return err(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_asset",
            "Only PNG or WebP is supported.",
        );
    };
    let stored = Arc::new((body.to_vec(), kind.to_string()));
    let ok = st
        .store
        .with_session(&id, |s| {
            s.asset = Some(stored.clone());
            s.touch();
        })
        .is_some();
    if !ok {
        return err(StatusCode::NOT_FOUND, "not_found", "Session not found.");
    }
    for peer in &st.config.peers {
        crate::internal::sync_asset(&st, peer, &id, &body).await;
    }
    Json(json!({"ok": true})).into_response()
}

pub async fn delete_asset(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    match authorized_host(&st, &headers, &id).await {
        None => err(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Invalid session token.",
        ),
        Some(_) => {
            let _ = st.store.with_session(&id, |s| {
                s.asset = None;
                s.touch();
            });
            Json(json!({"ok": true})).into_response()
        }
    }
}

pub async fn get_asset(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TokenQuery>,
) -> Response {
    let valid = st
        .store
        .with_session(&id, |s| {
            tokens::token_matches(&s.join_token_hash, q.t.as_deref())
        })
        .unwrap_or(false);
    if !valid {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    let asset = st.store.with_session(&id, |s| s.asset.clone()).flatten();
    match asset {
        Some(a) => {
            let mut resp = Response::new(axum::body::Body::from(a.0.clone()));
            resp.headers_mut()
                .insert("content-type", a.1.parse().unwrap());
            resp.headers_mut()
                .insert("cache-control", "no-store".parse().unwrap());
            resp
        }
        None => {
            // Try one peer fetch (asset lives on primary until synced).
            for peer in &st.config.peers {
                if let Some(bytes) = crate::internal::fetch_asset(&st, peer, &id).await {
                    if let Some(kind) = asset_kind(&bytes) {
                        let stored = Arc::new((bytes.clone(), kind.to_string()));
                        let _ = st.store.with_session(&id, |s| s.asset = Some(stored));
                        let mut resp = Response::new(axum::body::Body::from(bytes));
                        resp.headers_mut()
                            .insert("content-type", kind.parse().unwrap());
                        return resp;
                    }
                }
            }
            (StatusCode::NOT_FOUND, "Not found").into_response()
        }
    }
}

pub async fn join_page(
    State(st): State<AppState>,
    Path(id): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<TokenQuery>,
    headers: HeaderMap,
) -> Response {
    let session_view = st.store.with_session(&id, |s| {
        (
            tokens::token_matches(&s.join_token_hash, q.t.as_deref()),
            s.single_node,
        )
    });
    let (valid, single_node) = session_view.unwrap_or((false, true));
    if !valid {
        let mut r = (StatusCode::NOT_FOUND, "此連線已結束，請重新掃描 QR Code。").into_response();
        r.headers_mut()
            .insert("cache-control", "no-store".parse().unwrap());
        return r;
    }
    match audience_index(&st).await {
        Some(html) => {
            // Inject failover node URLs for the audience client (additive).
            // Degraded sessions inject only this (primary) node.
            let base = public_base(&headers, &st.config, Some(peer));
            let nodes = if single_node {
                vec![base.clone()]
            } else {
                st.node_urls(&base)
            };
            let inject = format!(
                "<script>window.__FI_FAILOVER_URLS__={};</script>",
                serde_json::to_string(&nodes).unwrap_or_else(|_| "[]".into())
            );
            let html = html.replace("</head>", &format!("{inject}</head>"));
            let mut r = (StatusCode::OK, html).into_response();
            r.headers_mut()
                .insert("content-type", "text/html; charset=utf-8".parse().unwrap());
            r.headers_mut()
                .insert("cache-control", "no-store".parse().unwrap());
            r
        }
        None => {
            let mut r = (StatusCode::INTERNAL_SERVER_ERROR, "Internal error.").into_response();
            r.headers_mut()
                .insert("cache-control", "no-store".parse().unwrap());
            r
        }
    }
}

/// Lightweight existence probe for the fixed-bootstrap page (see
/// audience/bootstrap.js): answers whether THIS node holds a live session
/// with the presented join token, without serving the join page. CORS is
/// permissive because the bootstrap origin differs by design; the join
/// token in the query is the credential, exactly as for `/j/{id}`.
pub async fn join_check(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TokenQuery>,
) -> Response {
    let view = st.store.with_session(&id, |s| {
        (
            tokens::token_matches(&s.join_token_hash, q.t.as_deref()),
            s.single_node,
            s.mode,
        )
    });
    let mut resp = match view {
        Some((true, single, mode)) => Json(json!({
            "ok": true, "singleNode": single, "mode": mode_str(mode),
        }))
        .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({"ok": false, "error": {"code": "not_found", "message": "Session not found."}})),
        )
            .into_response(),
    };
    resp.headers_mut()
        .insert("access-control-allow-origin", "*".parse().unwrap());
    resp.headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    resp
}

pub async fn audience_index(st: &AppState) -> Option<String> {
    let mut cache = st.audience_index_cache.lock().await;
    if let Some(v) = cache.clone() {
        return Some(v);
    }
    let path = st.config.audience_dir.join("index.html");
    let raw = tokio::fs::read_to_string(&path).await.ok()?;
    // Asset-version query busting mirrors RELAY_ASSET_VERSION/build id behaviour
    // loosely: use build commit as version token.
    let v = urlencoding(&st.config.build_commit);
    let out = raw
        .replace("/audience.css", &format!("/audience.css?v={v}"))
        .replace("/audience.js", &format!("/audience.js?v={v}"));
    *cache = Some(out.clone());
    Some(out)
}

pub async fn root_page(State(st): State<AppState>, _headers: HeaderMap) -> Response {
    // Landing: serve audience index without join validation (original `/` behaviour
    // serves the audience shell; join enforcement happens via /j and connect).
    match audience_index(&st).await {
        Some(html) => {
            let mut r = (StatusCode::OK, html).into_response();
            r.headers_mut()
                .insert("content-type", "text/html; charset=utf-8".parse().unwrap());
            r.headers_mut()
                .insert("cache-control", "no-store".parse().unwrap());
            r
        }
        None => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

fn interactive_content_type(rel: &str) -> &'static str {
    if rel.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if rel.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if rel.ends_with(".svg") {
        "image/svg+xml"
    } else if rel.ends_with(".png") {
        "image/png"
    } else if rel.ends_with(".json") {
        "application/json"
    } else {
        "text/html; charset=utf-8"
    }
}

async fn interactive_page(State(st): State<AppState>, uri: axum::http::Uri) -> Response {
    if uri.path() == "/interactive" {
        let mut r = Response::new(axum::body::Body::empty());
        *r.status_mut() = StatusCode::PERMANENT_REDIRECT;
        r.headers_mut().insert(
            "location",
            axum::http::HeaderValue::from_static("/interactive/"),
        );
        return r;
    }
    let rel = uri
        .path()
        .strip_prefix("/interactive")
        .unwrap_or("")
        .trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.contains("..") || rel.contains('\\') || rel.contains('%') {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    // Confine to the interactive directory even if it contains symlinks:
    // the canonical target must stay under the canonical base.
    let base = match tokio::fs::canonicalize(&st.config.interactive_dir).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };
    let target = match tokio::fs::canonicalize(base.join(rel)).await {
        Ok(t) if t.starts_with(&base) && t.is_file() => t,
        _ => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };
    match tokio::fs::read(&target).await {
        Ok(bytes) => {
            let mut r = Response::new(axum::body::Body::from(bytes));
            let headers = r.headers_mut();
            headers.insert(
                "content-type",
                axum::http::HeaderValue::from_static(interactive_content_type(rel)),
            );
            headers.insert(
                "cache-control",
                axum::http::HeaderValue::from_static(if rel.ends_with(".html") {
                    "no-store"
                } else {
                    "public, max-age=300"
                }),
            );
            // The page is self-contained (external JS/CSS only); it
            // fetches credentials and opens WebSockets to this node and
            // configured peer nodes for failover, nothing else.
            let mut connect = "'self' ws: wss:".to_string();
            for peer in &st.config.peers {
                if let Ok(u) = url::Url::parse(peer) {
                    connect.push(' ');
                    connect.push_str(&u.origin().ascii_serialization());
                }
            }
            let csp = format!(
                "default-src 'none'; script-src 'self'; style-src 'self'; \
                 img-src 'self' data:; connect-src {connect}; \
                 base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            );
            if let Ok(v) = csp.parse() {
                headers.insert("content-security-policy", v);
            }
            headers.insert(
                "x-content-type-options",
                axum::http::HeaderValue::from_static("nosniff"),
            );
            headers.insert(
                "referrer-policy",
                axum::http::HeaderValue::from_static("no-referrer"),
            );
            headers.insert(
                "x-frame-options",
                axum::http::HeaderValue::from_static("DENY"),
            );
            r
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

pub fn router(st: AppState) -> Router {
    let audience_service = tower_http::services::ServeDir::new(st.config.audience_dir.clone())
        .append_index_html_on_directories(false);
    Router::new()
        .route("/health", get(health))
        .route("/", get(root_page))
        .route("/interactive", get(interactive_page))
        .route("/interactive/", get(interactive_page))
        .route("/interactive/{*rest}", get(interactive_page))
        .route("/v1/sessions", post(create_session))
        .route("/v1/sessions/{id}/join-check", get(join_check))
        // Credential issuance must work cross-origin after failover (page
        // served by node A, credential re-issued by surviving node B), so
        // this route answers with a permissive ACAO header. The join token
        // in the query string remains the credential.
        .route(
            "/v1/sessions/{id}/connect",
            post(connect_session).layer(axum::middleware::map_response(
                |mut resp: Response| async move {
                    resp.headers_mut()
                        .insert("access-control-allow-origin", "*".parse().unwrap());
                    resp
                },
            )),
        )
        .route("/v1/sessions/{id}", delete(delete_session))
        .route("/v1/sessions/{id}/display", put(put_display))
        .route(
            "/v1/sessions/{id}/asset",
            put(put_asset).delete(delete_asset).get(get_asset),
        )
        .route("/j/{id}", get(join_page))
        .route("/signal", get(crate::ws::signal_upgrade))
        .route(
            "/internal/v1/sessions/sync",
            post(crate::internal::sync_session_handler),
        )
        .route(
            "/internal/v1/sessions/{id}/display",
            post(crate::internal::sync_display_handler),
        )
        .route(
            "/internal/v1/sessions/{id}/asset",
            post(crate::internal::sync_asset_handler).get(crate::internal::fetch_asset_handler),
        )
        .route(
            "/internal/v1/sessions/{id}/epoch",
            post(crate::internal::sync_epoch_handler),
        )
        .route(
            "/internal/v1/sessions/{id}/interaction-snapshot",
            post(crate::internal::sync_interaction_snapshot_handler),
        )
        .route(
            "/internal/v1/sessions/{id}/interaction",
            post(crate::internal::forward_interaction_handler),
        )
        .route(
            "/internal/v1/sessions/{id}/interaction-client",
            post(crate::internal::forward_interaction_to_client_handler),
        )
        .route("/internal/v1/health", get(crate::internal::health_handler))
        .fallback_service(audience_service)
        .layer(axum::extract::DefaultBodyLimit::max(4 * 1024 * 1024))
        .with_state(st)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};

    fn headers_with_xff(xff: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", xff.parse().unwrap());
        h
    }

    fn peer(ip: IpAddr) -> SocketAddr {
        SocketAddr::new(ip, 40000)
    }

    #[test]
    fn xff_only_trusted_from_loopback_peer_and_rightmost_wins() {
        // Behind the same-host Caddy: peer is loopback, the proxy appends
        // the real client at the right; a client-supplied leftmost entry
        // must NOT be believed.
        let h = headers_with_xff("9.9.9.9, 203.0.113.7");
        let p = peer(IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(client_ip(&h, Some(p), true), "203.0.113.7");
        // Single entry from the proxy is of course honored.
        let h = headers_with_xff("203.0.113.7");
        assert_eq!(client_ip(&h, Some(p), true), "203.0.113.7");
        // Loopback peer but garbage header: fall back to the peer itself.
        let h = headers_with_xff("not-an-ip");
        assert_eq!(client_ip(&h, Some(p), true), "127.0.0.1");
        // Rightmost entry malformed: earlier (possibly forged) entries
        // must NOT be searched for a parseable substitute.
        let h = headers_with_xff("203.0.113.7, not-an-ip");
        assert_eq!(client_ip(&h, Some(p), true), "127.0.0.1");
        // Empty XFF (e.g. a proxy that failed to set it): peer fallback.
        let h = headers_with_xff("");
        assert_eq!(client_ip(&h, Some(p), true), "127.0.0.1");
        // Garbage to the LEFT of a valid rightmost entry is irrelevant:
        // only the rightmost entry is ever consulted.
        let h = headers_with_xff("garbage, 203.0.113.7");
        assert_eq!(client_ip(&h, Some(p), true), "203.0.113.7");
    }

    fn relay_config(trust_proxy: bool) -> RelayConfig {
        test_relay_config(trust_proxy)
    }

    fn headers_with(proto: &str, host: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-proto", proto.parse().unwrap());
        h.insert("host", host.parse().unwrap());
        h
    }

    #[test]
    fn xfp_honored_only_from_loopback_proxy_and_whitelisted() {
        let cfg = relay_config(true);
        let lp = peer(IpAddr::V4(Ipv4Addr::LOCALHOST));
        // Trusted loopback proxy: https honored, first token wins.
        assert_eq!(
            public_base(
                &headers_with("https, http", "relay.example"),
                &cfg,
                Some(lp)
            ),
            "https://relay.example"
        );
        // Garbage scheme from a trusted peer degrades to http, never
        // flows verbatim into generated URLs.
        assert_eq!(
            public_base(
                &headers_with("javascript:alert(1)", "relay.example"),
                &cfg,
                Some(lp)
            ),
            "http://relay.example"
        );
        // Direct (non-loopback) peer: XFP ignored even with trust on.
        let dp = peer(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 9)));
        assert_eq!(
            public_base(&headers_with("https", "relay.example"), &cfg, Some(dp)),
            "http://relay.example"
        );
        // Trust off: always http regardless of headers/peer.
        let cfg_off = relay_config(false);
        assert_eq!(
            public_base(&headers_with("https", "relay.example"), &cfg_off, Some(lp)),
            "http://relay.example"
        );
        // Host header tricks are sanitized to a bare authority.
        assert_eq!(
            public_base(&headers_with("https", "evil.example/path"), &cfg, Some(lp)),
            "https://evil.example"
        );
        assert_eq!(
            public_base(&headers_with("https", "user@evil.example"), &cfg, Some(lp)),
            "https://127.0.0.1"
        );
    }

    #[test]
    fn xff_ignored_for_direct_peers_and_when_proxy_trust_off() {
        // Directly exposed relay (non-loopback peer): a forged header can
        // neither evade per-IP limits nor frame another address.
        let h = headers_with_xff("203.0.113.7");
        let p = peer(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 9)));
        assert_eq!(client_ip(&h, Some(p), true), "198.51.100.9");
        assert_eq!(client_ip(&h, Some(p), false), "198.51.100.9");
        // Trust off even with a loopback peer: header ignored.
        let lp = peer(IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(client_ip(&h, Some(lp), false), "127.0.0.1");
    }

    #[test]
    fn cf_connecting_ip_and_x_real_ip_are_never_trusted_by_the_relay() {
        // Behind Cloudflare Orange Cloud the ONLY client-IP signal the
        // relay honors is the X-Forwarded-For that the same-host Caddy
        // resolved (trusted_proxies + client_ip_headers) and appended.
        // A CF-Connecting-IP or X-Real-IP header reaching the relay —
        // forged by a direct origin client, or left in place by a
        // misconfigured proxy — must be ignored completely.
        let lp = peer(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let mut h = HeaderMap::new();
        h.insert("cf-connecting-ip", "203.0.113.99".parse().unwrap());
        h.insert("x-real-ip", "203.0.113.100".parse().unwrap());
        assert_eq!(client_ip(&h, Some(lp), true), "127.0.0.1");
        // With a Caddy-resolved XFF present, that (and only that)
        // supplies the client IP; the forged single-value headers
        // beside it change nothing.
        h.insert("x-forwarded-for", "198.51.100.5".parse().unwrap());
        assert_eq!(client_ip(&h, Some(lp), true), "198.51.100.5");
        // IPv6 loopback peer (Caddy listening on ::1): an IPv6 XFF
        // rightmost entry is honored the same way, IPv4 or IPv6.
        let lp6 = peer(IpAddr::V6(std::net::Ipv6Addr::LOCALHOST));
        let h6 = headers_with_xff("2001:db8::1, 2001:db8::42");
        assert_eq!(client_ip(&h6, Some(lp6), true), "2001:db8::42");
    }

    // --- Idempotency composite key + singleflight cancellation ----------

    async fn create_via_handler(
        st: &AppState,
        ip: &str,
        idem: Option<&str>,
    ) -> (StatusCode, Value) {
        let peer_addr: SocketAddr = format!("{ip}:40000").parse().unwrap();
        let mut headers = HeaderMap::new();
        if let Some(k) = idem {
            headers.insert("idempotency-key", k.parse().unwrap());
        }
        let resp = create_session(
            State(st.clone()),
            axum::extract::ConnectInfo(peer_addr),
            headers,
            Json(json!({"mode": "vps-relay"})),
        )
        .await;
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn flight_refcount(st: &AppState, ip: &str, key: &str) -> usize {
        let m = st.idem_flights.lock().unwrap_or_else(|e| e.into_inner());
        m.get(&(ip.to_string(), key.to_string()))
            .map(|e| e.1)
            .unwrap_or(0)
    }

    fn flight_entry_count(st: &AppState) -> usize {
        st.idem_flights
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    async fn wait_until(mut pred: impl FnMut() -> bool, what: &str) {
        for _ in 0..400 {
            if pred() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for: {what}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn idem_same_ip_concurrent_creates_one_session() {
        let st = AppState::new(test_relay_config(false));
        let mut handles = Vec::new();
        for _ in 0..20 {
            let st_task = st.clone();
            handles.push(tokio::spawn(async move {
                create_via_handler(&st_task, "198.51.100.20", Some("conc-key-1")).await
            }));
        }
        let mut ids = std::collections::HashSet::new();
        let mut tokens = std::collections::HashSet::new();
        for h in handles {
            let (status, body) = h.await.unwrap();
            assert_eq!(status, StatusCode::CREATED);
            ids.insert(body["session"]["id"].as_str().unwrap().to_string());
            tokens.insert(body["hostToken"].as_str().unwrap().to_string());
        }
        assert_eq!(
            ids.len(),
            1,
            "one session for 20 concurrent same-key creates"
        );
        assert_eq!(tokens.len(), 1, "one host token replayed to every waiter");
        assert_eq!(st.store.size(), 1);
        assert_eq!(flight_entry_count(&st), 0, "flight registry drained");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn idem_same_key_different_ips_do_not_collide() {
        let st = AppState::new(test_relay_config(false));
        let (s1, a) = create_via_handler(&st, "198.51.100.31", Some("shared-key")).await;
        assert_eq!(s1, StatusCode::CREATED);
        let (s2, b) = create_via_handler(&st, "198.51.100.32", Some("shared-key")).await;
        assert_eq!(s2, StatusCode::CREATED);
        assert_ne!(
            a["session"]["id"], b["session"]["id"],
            "different IPs with the same key text must get distinct sessions"
        );
        assert_ne!(a["hostToken"], b["hostToken"]);
        // Each IP replays its OWN session afterwards (no cache overwrite).
        let (s3, a2) = create_via_handler(&st, "198.51.100.31", Some("shared-key")).await;
        assert_eq!(s3, StatusCode::CREATED);
        assert_eq!(a2["session"]["id"], a["session"]["id"]);
        assert_eq!(a2["hostToken"], a["hostToken"]);
        let (s4, b2) = create_via_handler(&st, "198.51.100.32", Some("shared-key")).await;
        assert_eq!(s4, StatusCode::CREATED);
        assert_eq!(b2["session"]["id"], b["session"]["id"]);
        assert_eq!(st.store.size(), 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn idem_different_keys_create_distinct_sessions_concurrently() {
        let st = AppState::new(test_relay_config(false));
        let mut handles = Vec::new();
        for i in 0..3 {
            let st_task = st.clone();
            handles.push(tokio::spawn(async move {
                let key = format!("distinct-key-{i}");
                create_via_handler(&st_task, "198.51.100.40", Some(&key)).await
            }));
        }
        let mut ids = std::collections::HashSet::new();
        for h in handles {
            let (status, body) = h.await.unwrap();
            assert_eq!(status, StatusCode::CREATED);
            ids.insert(body["session"]["id"].as_str().unwrap().to_string());
        }
        assert_eq!(
            ids.len(),
            3,
            "different keys proceed in parallel, one session each"
        );
    }

    #[tokio::test]
    async fn idem_flight_different_ip_same_key_not_blocked() {
        let st = AppState::new(test_relay_config(false));
        let _held = st.acquire_idem_flight("198.51.100.50", "k").await;
        // Same key text, different IP: independent flight, no waiting.
        let other = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            st.acquire_idem_flight("198.51.100.51", "k"),
        )
        .await;
        assert!(
            other.is_ok(),
            "different IP must not wait on another IP's flight"
        );
        drop(other.unwrap());
        // Different key, same IP: also independent.
        let other_key = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            st.acquire_idem_flight("198.51.100.50", "other"),
        )
        .await;
        assert!(
            other_key.is_ok(),
            "different key must not wait on this flight"
        );
        drop(other_key.unwrap());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn idem_flight_waiter_cancellation_releases_refcount() {
        let st = AppState::new(test_relay_config(false));
        let ip = "198.51.100.60";
        let key = "cancel-key";
        // Holder: acquires the flight and keeps it until released.
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let st_holder = st.clone();
        let holder = tokio::spawn(async move {
            let _g = st_holder.acquire_idem_flight(ip, key).await;
            let _ = ready_tx.send(());
            let _ = release_rx.await;
        });
        ready_rx.await.unwrap();
        assert_eq!(flight_refcount(&st, ip, key), 1);
        // Three waiters queue on the same flight lock.
        let mut waiters = Vec::new();
        for _ in 0..3 {
            let st_w = st.clone();
            waiters.push(tokio::spawn(async move {
                let _g = st_w.acquire_idem_flight(ip, key).await;
                std::future::pending::<()>().await;
            }));
        }
        wait_until(
            || flight_refcount(&st, ip, key) == 4,
            "all waiters registered",
        )
        .await;
        // Cancel two waiters while they are still queued: their
        // registrations must be returned, not leaked.
        waiters[0].abort();
        waiters[1].abort();
        for w in waiters.iter_mut().take(2) {
            let err = std::mem::replace(w, tokio::spawn(async {}))
                .await
                .unwrap_err();
            assert!(err.is_cancelled(), "waiter task must be cancelled: {err}");
        }
        wait_until(
            || flight_refcount(&st, ip, key) == 2,
            "cancelled waiters released their refcounts",
        )
        .await;
        // A different key is not blocked by the held flight.
        let other = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            st.acquire_idem_flight(ip, "unrelated-key"),
        )
        .await;
        assert!(other.is_ok(), "unrelated key blocked by held flight");
        drop(other.unwrap());
        // Release the holder: the surviving waiter acquires the lock.
        let _ = release_tx.send(());
        let _ = holder.await;
        // Abort the survivor too; the registry must drain to empty.
        waiters[2].abort();
        let survivor = std::mem::replace(&mut waiters[2], tokio::spawn(async {}));
        let _ = survivor.await;
        wait_until(|| flight_entry_count(&st) == 0, "flight registry empty").await;
        // The same key remains usable afterwards.
        let g = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            st.acquire_idem_flight(ip, key),
        )
        .await
        .expect("same key acquire after cancellation storm");
        drop(g);
        assert_eq!(flight_entry_count(&st), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn idem_flight_waiter_inherits_same_mutex_after_holder_drop() {
        // Drop order: holder releases the tokio mutex guard before
        // its registry refcount. A queued waiter must therefore
        // acquire THE SAME mutex (same registry Arc), and a third
        // arrival during the waiter's tenure must queue behind it —
        // never create a parallel mutex for the same key.
        let st = AppState::new(test_relay_config(false));
        let ip = "198.51.100.70";
        let key = "handover-key";
        let holder = st.acquire_idem_flight(ip, key).await;
        let mutex_ptr = {
            let m = st.idem_flights.lock().unwrap_or_else(|e| e.into_inner());
            Arc::as_ptr(&m[&(ip.to_string(), key.to_string())].0)
        };
        // Waiter queues behind the holder.
        let (waiter_tx, waiter_rx) = tokio::sync::oneshot::channel::<()>();
        let (waiter_release_tx, waiter_release_rx) = tokio::sync::oneshot::channel::<()>();
        let st_w = st.clone();
        let waiter = tokio::spawn(async move {
            let _g = st_w.acquire_idem_flight(ip, key).await;
            let _ = waiter_tx.send(());
            let _ = waiter_release_rx.await;
        });
        wait_until(|| flight_refcount(&st, ip, key) == 2, "waiter registered").await;
        // Holder drops: lock released, refcount 2 -> 1, entry kept.
        drop(holder);
        waiter_rx.await.unwrap();
        assert_eq!(
            flight_refcount(&st, ip, key),
            1,
            "waiter tenure keeps the registry entry alive"
        );
        let ptr_after = {
            let m = st.idem_flights.lock().unwrap_or_else(|e| e.into_inner());
            Arc::as_ptr(&m[&(ip.to_string(), key.to_string())].0)
        };
        assert_eq!(ptr_after, mutex_ptr, "waiter inherited the same mutex");
        // Third arrival must NOT complete while the waiter holds:
        // give its task ample scheduling turns (yield, not a timing
        // assumption about the waiter — the waiter is parked on a
        // oneshot it cannot pass); a parallel-mutex bug would let the
        // third task complete and flip the flag.
        let acquired_third = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let st_t = st.clone();
        let flag_t = acquired_third.clone();
        let third = tokio::spawn(async move {
            let _g = st_t.acquire_idem_flight(ip, key).await;
            flag_t.store(true, std::sync::atomic::Ordering::SeqCst);
            std::future::pending::<()>().await;
        });
        wait_until(
            || flight_refcount(&st, ip, key) == 2,
            "third arrival registered",
        )
        .await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        assert!(
            !acquired_third.load(std::sync::atomic::Ordering::SeqCst),
            "third arrival ran concurrently with the waiter (split mutex)"
        );
        // Release the waiter: the third arrival now acquires the same
        // mutex, and after it is aborted the registry drains.
        let _ = waiter_release_tx.send(());
        let _ = waiter.await;
        wait_until(
            || acquired_third.load(std::sync::atomic::Ordering::SeqCst),
            "third arrival acquired after waiter release",
        )
        .await;
        third.abort();
        let _ = third.await;
        wait_until(|| flight_entry_count(&st) == 0, "registry drained").await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idem_flight_holder_panic_releases_lock_and_refcount() {
        // Panic unwind drops the guard: lock released, refcount
        // returned, registry entry removed, key reusable.
        let st = AppState::new(test_relay_config(false));
        let ip = "198.51.100.71";
        let key = "panic-key";
        let st_p = st.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let panicker = tokio::spawn(async move {
            let _g = st_p.acquire_idem_flight(ip, key).await;
            let _ = ready_tx.send(());
            panic!("simulated holder panic");
        });
        ready_rx.await.unwrap();
        let err = panicker.await.unwrap_err();
        assert!(err.is_panic(), "holder task must panic: {err}");
        wait_until(
            || flight_entry_count(&st) == 0,
            "registry drained after holder panic",
        )
        .await;
        let g = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            st.acquire_idem_flight(ip, key),
        )
        .await
        .expect("same key acquire after holder panic");
        drop(g);
        assert_eq!(flight_entry_count(&st), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idem_flight_holder_abort_releases_lock_and_refcount() {
        // Abort of the lock HOLDER (not just waiters): the guard Drop
        // must release the lock and the refcount exactly once.
        let st = AppState::new(test_relay_config(false));
        let ip = "198.51.100.72";
        let key = "abort-key";
        let st_h = st.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let holder = tokio::spawn(async move {
            let _g = st_h.acquire_idem_flight(ip, key).await;
            let _ = ready_tx.send(());
            std::future::pending::<()>().await;
        });
        ready_rx.await.unwrap();
        assert_eq!(flight_refcount(&st, ip, key), 1);
        holder.abort();
        let err = holder.await.unwrap_err();
        assert!(err.is_cancelled(), "holder task must be cancelled: {err}");
        wait_until(
            || flight_entry_count(&st) == 0,
            "registry drained after holder abort",
        )
        .await;
        let g = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            st.acquire_idem_flight(ip, key),
        )
        .await
        .expect("same key acquire after holder abort");
        drop(g);
        assert_eq!(flight_entry_count(&st), 0);
    }
}
