//! `/signal` WebSocket: host + audience client handling (v1 shapes preserved).
use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        ConnectInfo, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use fi_protocol::{
    AudienceEvent, DisplayPayload, InteractionClientMessage, InteractionErrorCode,
    InteractionHostMessage, InteractionSnapshot, ServerToClientMessage, ServerToHostMessage,
    SignalData, AUDIENCE_EVENT_MAX_BYTES, AUDIENCE_MESSAGE_LIMIT, AUDIENCE_MESSAGE_WINDOW_MS,
    INTERACTION_MESSAGE_LIMIT, INTERACTION_MESSAGE_MAX_BYTES, INTERACTION_MESSAGE_WINDOW_MS,
    INTERACTION_PROTOCOL_VERSION, PROTOCOL_VERSION, SIGNAL_MESSAGE_MAX_BYTES,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

use crate::app::{client_ip, origin_allowed, public_base, AppState};
use crate::interaction::{
    sanitize_snapshot, snapshot_is_newer, validate_client_message, validate_host_message,
    validate_snapshot,
};
use crate::store::{normalize_display, now_ms, public_display, ClientConn, Store};
use crate::tokens;

const CLIENT_CHANNEL_CAP: usize = 256;
const HOST_CHANNEL_CAP: usize = 1024;
const INTERACTION_HOST_BROADCAST_MAX_BYTES: usize = 64 * 1024;

fn interaction_frame(message: InteractionHostMessage) -> String {
    serde_json::to_string(&ServerToClientMessage::Interaction { message }).unwrap_or_default()
}

fn send_interaction_to_tx(tx: &mpsc::Sender<String>, message: InteractionHostMessage) {
    let _ = tx.try_send(interaction_frame(message));
}

fn interaction_request_meta(v: &serde_json::Value) -> (String, Option<String>) {
    let Some(message) = v.get("message") else {
        return (String::new(), None);
    };
    if message.get("type").and_then(|x| x.as_str()) != Some("action") {
        return (String::new(), None);
    }
    let request_id: String = message
        .get("requestId")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .chars()
        .take(fi_protocol::INTERACTION_REQUEST_ID_MAX_CHARS)
        .collect();
    let activity_id = message.get("activityId").and_then(|x| x.as_str()).map(|a| {
        a.chars()
            .take(fi_protocol::INTERACTION_ACTIVITY_ID_MAX_CHARS)
            .collect()
    });
    (request_id, activity_id)
}

/// Why a connection lease could not be acquired (both map to 503).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseReject {
    Global,
    PerIp,
}

fn lock_count_map(
    map: &Arc<std::sync::Mutex<HashMap<String, usize>>>,
) -> std::sync::MutexGuard<'_, HashMap<String, usize>> {
    // Poison-tolerant: a panicked holder of this tiny critical section
    // must never wedge accounting (or a Drop-time release) forever.
    map.lock().unwrap_or_else(|e| e.into_inner())
}

/// RAII connection accounting lease.
///
/// Acquire increments the global counter and the per-IP counter (the
/// host lease later also tracks the host-IP counter via `track_host`).
/// `release` is synchronous and idempotent; `Drop` releases, so every
/// exit path returns the budget exactly once: normal close, TCP reset,
/// abnormal WS close, task abort, task panic/unwind, session deletion
/// (socket loop exits and drops it), host/client replacement, and
/// requests rejected after the lease was taken (auth/capacity failures
/// drop the lease inside the upgrade handlers). Counters are decremented
/// with saturation and map entries are removed at zero, keeping the
/// global and per-IP views consistent and the maps bounded by live
/// peers.
pub struct ConnectionLease {
    total_connections: Arc<AtomicUsize>,
    ip_connections: Arc<std::sync::Mutex<HashMap<String, usize>>>,
    host_ip_connections: Arc<std::sync::Mutex<HashMap<String, usize>>>,
    ip: String,
    host_tracked: bool,
    released: bool,
}

impl ConnectionLease {
    pub fn try_acquire(st: &AppState, ip: &str) -> Result<Self, LeaseReject> {
        let total = st.total_connections.fetch_add(1, Ordering::Relaxed) + 1;
        if total > st.config.max_connections {
            st.total_connections.fetch_sub(1, Ordering::Relaxed);
            return Err(LeaseReject::Global);
        }
        {
            let mut m = lock_count_map(&st.ip_connections);
            let e = m.entry(ip.to_string()).or_insert(0);
            *e += 1;
            if *e > st.config.max_connections_per_ip {
                *e -= 1;
                if *e == 0 {
                    m.remove(ip);
                }
                drop(m);
                st.total_connections.fetch_sub(1, Ordering::Relaxed);
                return Err(LeaseReject::PerIp);
            }
        }
        Ok(Self {
            total_connections: st.total_connections.clone(),
            ip_connections: st.ip_connections.clone(),
            host_ip_connections: st.host_ip_connections.clone(),
            ip: ip.to_string(),
            host_tracked: false,
            released: false,
        })
    }

    /// Additionally track this lease in the host-per-IP counter. Called
    /// synchronously right after the host-IP increment succeeds, before
    /// any await, so the counter and the lease never disagree.
    #[cfg(test)]
    pub fn track_host(&mut self) -> bool {
        if self.released {
            return false;
        }
        if self.host_tracked {
            return true;
        }
        let mut m = lock_count_map(&self.host_ip_connections);
        *m.entry(self.ip.clone()).or_insert(0) += 1;
        self.host_tracked = true;
        true
    }

    /// Increment the host-per-IP counter under its limit and take
    /// ownership of that increment in this lease (single increment —
    /// the lease's release decrements exactly what it incremented).
    /// Returns `false` when the limit is already reached; the counter
    /// is left unchanged in that case.
    pub fn track_host_limited(&mut self, limit: usize) -> bool {
        // Released leases are dead: they must never register host budget
        // again (a late track after release would leak an increment no
        // future release would ever undo). An already-tracked live lease
        // is a no-op success so the single increment stays single-owned.
        if self.released {
            return false;
        }
        if self.host_tracked {
            return true;
        }
        let mut m = lock_count_map(&self.host_ip_connections);
        let e = m.entry(self.ip.clone()).or_insert(0);
        *e += 1;
        if *e > limit {
            *e -= 1;
            if *e == 0 {
                m.remove(&self.ip);
            }
            return false;
        }
        self.host_tracked = true;
        true
    }

    pub fn release(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        let _ = self
            .total_connections
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                Some(v.saturating_sub(1))
            });
        decrement_count(&self.ip_connections, &self.ip);
        if self.host_tracked {
            decrement_count(&self.host_ip_connections, &self.ip);
        }
    }
}

impl Drop for ConnectionLease {
    fn drop(&mut self) {
        self.release();
    }
}

fn decrement_count(map: &Arc<std::sync::Mutex<HashMap<String, usize>>>, ip: &str) {
    let mut m = lock_count_map(map);
    if let Some(e) = m.get_mut(ip) {
        *e = e.saturating_sub(1);
        if *e == 0 {
            m.remove(ip);
        }
    }
}

/// Unregister the host generation and notify clients offline, as ONE
/// store-lock critical section: the generation check, the removal, and
/// the `HostStatus(false)` enqueue either all happen before a
/// replacement host can register (`host_generation` bumped under the
/// same lock), or not at all. Enqueueing inside the lock (a
/// non-blocking `try_send`; receivers never need the store lock to
/// drain it, so no lock-order inversion vs. the socket loops, which
/// only ever take the store lock outside `try_send`) is what keeps the
/// per-client frame order truthful: a stale `false` can never land in
/// a client queue after the replacement's `true`, which is enqueued
/// only after the replacement's registration took the same lock.
/// Used by both the normal cleanup path and the Drop guard so the two
/// paths cannot drift apart. Returns true when this generation was
/// the registered host and was removed.
fn unregister_host_and_notify(
    store: &Store,
    session_id: &str,
    generation: u64,
    dropped_frames: &Arc<AtomicU64>,
) -> bool {
    let frame = host_status_frame(false);
    store
        .with_session(session_id, |s| {
            if s.host_generation == generation {
                s.host_tx = None;
                s.host_generation += 1;
                s.touch();
                for c in s.clients.values() {
                    if c.tx.try_send(frame.clone()).is_err() {
                        dropped_frames.fetch_add(1, Ordering::Relaxed);
                    }
                }
                true
            } else {
                false
            }
        })
        .unwrap_or(false)
}

/// Remove this socket's client entry and notify the host `ClientLeft`,
/// as ONE store-lock critical section (see
/// `unregister_host_and_notify` for why the enqueue must stay inside
/// the lock): a replacement connection for the same client id
/// registers under the same lock and its `ClientJoined` is enqueued
/// only afterwards, so the host can never observe `Left` after the
/// replacement's `Joined` — and when the replacement won the race,
/// the `same_channel` check fails and nothing is sent at all. The
/// host sender is taken from the same critical section, so the
/// notification can never be routed to a host that registered after
/// the removal. Returns true when this socket's entry was removed.
fn unregister_client_and_notify(
    store: &Store,
    session_id: &str,
    client_id: &str,
    tx: &mpsc::Sender<String>,
    dropped_frames: &Arc<AtomicU64>,
) -> bool {
    let frame = serde_json::to_string(&ServerToHostMessage::ClientLeft {
        client_id: client_id.to_string(),
    })
    .unwrap_or_default();
    store
        .with_session(session_id, |s| {
            let mine = s
                .clients
                .get(client_id)
                .map(|c| c.tx.same_channel(tx))
                .unwrap_or(false);
            if mine {
                s.clients.remove(client_id);
                s.latest_motion.remove(client_id);
                s.touch();
                if let Some(host_tx) = &s.host_tx {
                    if host_tx.try_send(frame.clone()).is_err() {
                        dropped_frames.fetch_add(1, Ordering::Relaxed);
                    }
                }
                true
            } else {
                false
            }
        })
        .unwrap_or(false)
}

/// Session-membership cleanup for a host socket: on abnormal task exit
/// (panic/abort) the socket future is dropped without running its
/// trailing cleanup, so this guard unregisters the host in `Drop` —
/// but only if the generation is still ours, never clobbering a
/// replacement host. When it does unregister, it best-effort notifies
/// the session's clients `HostStatus(false)` via bounded-channel
/// `try_send` (no await in Drop; failures bump `dropped_frames`), so
/// clients are not left believing a dead host is online — matching what
/// the normal cleanup path broadcasts. The normal path disarms it after
/// its own cleanup, so the notification is never sent twice.
struct HostMembershipGuard {
    store: Store,
    session_id: String,
    generation: u64,
    dropped_frames: Arc<std::sync::atomic::AtomicU64>,
    armed: bool,
}

impl Drop for HostMembershipGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        unregister_host_and_notify(
            &self.store,
            &self.session_id,
            self.generation,
            &self.dropped_frames,
        );
    }
}

/// Client counterpart of `HostMembershipGuard`: removes this socket's
/// client entry on abnormal exit, only when the entry is still ours
/// (`same_channel`), so a replacement connection for the same client id
/// is never removed. When it does remove the entry, it best-effort
/// notifies the host `ClientLeft` via `try_send` (no await in Drop;
/// failures bump `dropped_frames`) — matching the normal cleanup path,
/// which disarms the guard afterwards so no duplicate is sent.
struct ClientMembershipGuard {
    store: Store,
    session_id: String,
    client_id: String,
    tx: mpsc::Sender<String>,
    dropped_frames: Arc<std::sync::atomic::AtomicU64>,
    armed: bool,
}

impl Drop for ClientMembershipGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        unregister_client_and_notify(
            &self.store,
            &self.session_id,
            &self.client_id,
            &self.tx,
            &self.dropped_frames,
        );
    }
}

pub async fn signal_upgrade(
    State(st): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !origin.is_empty() && !origin_allowed(&headers, &st.config, origin) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    let v_ok = q
        .get("v")
        .and_then(|s| s.parse::<u64>().ok())
        .map(|n| n == PROTOCOL_VERSION as u64)
        .unwrap_or(false);
    if !v_ok {
        return (StatusCode::BAD_REQUEST, "Bad protocol version").into_response();
    }
    let role = q.get("role").cloned().unwrap_or_default();
    let session_id = q.get("session").cloned().unwrap_or_default();
    if session_id.is_empty() || (role != "host" && role != "client") {
        return (StatusCode::BAD_REQUEST, "Bad request").into_response();
    }
    if !st.store.contains(&session_id) {
        return (StatusCode::NOT_FOUND, "Session not found").into_response();
    }
    let ip = client_ip(&headers, Some(peer), st.config.trust_proxy);
    // Handshake flood control BEFORE any connection accounting: repeated
    // unauthenticated attempts must not consume slots or grow maps.
    if !st.handshake_limiter.consume(&ip).await {
        tracing::debug!(ip = %ip, "signal handshake rate limited");
        return (StatusCode::TOO_MANY_REQUESTS, "Too many handshakes").into_response();
    }
    // Take the connection lease: from here on the budget is owned by the
    // lease value. Role handlers either drop it on rejection (auth /
    // capacity failures return a plain error and the Drop releases the
    // slot — unauthenticated floods cannot leak budget) or move it into
    // the upgraded socket task, whose Drop releases it on close, reset,
    // abort or panic.
    let lease = match ConnectionLease::try_acquire(&st, &ip) {
        Ok(lease) => lease,
        Err(LeaseReject::Global) => {
            return (StatusCode::SERVICE_UNAVAILABLE, "Too many connections").into_response();
        }
        Err(LeaseReject::PerIp) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "Too many connections from this IP",
            )
                .into_response();
        }
    };
    let frame_cap = if role == "host" {
        INTERACTION_HOST_BROADCAST_MAX_BYTES
    } else {
        SIGNAL_MESSAGE_MAX_BYTES
    };
    let upgrade = ws.max_message_size(frame_cap).max_frame_size(frame_cap);
    if role == "host" {
        handle_host_upgrade(st.clone(), session_id, q, upgrade, headers, lease).await
    } else {
        handle_client_upgrade(
            st.clone(),
            ip.clone(),
            session_id,
            q,
            upgrade,
            headers,
            peer,
            lease,
        )
        .await
    }
}

#[allow(unused_assignments)]
async fn handle_host_upgrade(
    st: AppState,
    session_id: String,
    q: HashMap<String, String>,
    upgrade: WebSocketUpgrade,
    _headers: HeaderMap,
    mut lease: ConnectionLease,
) -> Response {
    let presented = q.get("token").map(|s| s.as_str());
    let epoch_param: Option<u64> = q.get("epoch").and_then(|s| s.parse().ok());
    let mut valid = false;
    #[allow(unused_assignments)]
    let mut stored_epoch: u64 = 0;
    let _ = st.store.with_session(&session_id, |s| {
        valid = tokens::token_matches(&s.host_token_hash, presented);
        stored_epoch = s.epoch;
    });
    if !valid {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    if let Some(ep) = epoch_param {
        if ep < stored_epoch {
            return (StatusCode::CONFLICT, "Stale epoch").into_response();
        }
        if ep > stored_epoch {
            let _ = st.store.with_session(&session_id, |s| {
                s.epoch = ep;
                s.interaction_snapshot = None;
            });
            stored_epoch = ep;
        }
    }
    // The lease owns the host-IP increment (single count): its Drop
    // releases all three counters together, exactly once. On limit
    // rejection the lease drops with this return, releasing the
    // global/per-IP counts taken in signal_upgrade.
    if !lease.track_host_limited(st.config.max_host_connections_per_ip) {
        return (StatusCode::SERVICE_UNAVAILABLE, "Too many host connections").into_response();
    }
    let base_for_task = st.clone();
    upgrade.on_upgrade(move |socket| {
        let st = base_for_task;
        let lease = lease;
        async move {
            run_host_socket(st, socket, session_id, stored_epoch, lease).await;
        }
    })
}

async fn run_host_socket(
    st: AppState,
    mut socket: WebSocket,
    session_id: String,
    host_epoch: u64,
    mut lease: ConnectionLease,
) {
    let (tx, mut rx) = mpsc::channel::<String>(HOST_CHANNEL_CAP);
    let mut welcome_text = String::new();
    let mut replay_joined: Vec<String> = Vec::new();
    let mut gen = 0u64;
    {
        let _ = st.store.with_session(&session_id, |s| {
            s.host_tx = Some(tx.clone());
            s.host_generation += 1;
            gen = s.host_generation;
            s.host_ever_connected = true;
            s.touch();
            let display = public_display(&s.id, &s.display.clone(), s.asset.is_some());
            welcome_text = serde_json::to_string(&ServerToHostMessage::Welcome {
                session_id: s.id.clone(),
                protocol_version: PROTOCOL_VERSION,
                mode: s.mode,
                display,
                client_count: s.clients.len(),
                session_epoch: Some(s.epoch),
            })
            .unwrap_or_default();
            replay_joined = s
                .clients
                .keys()
                .map(|id| {
                    serde_json::to_string(&ServerToHostMessage::ClientJoined {
                        client_id: id.clone(),
                    })
                    .unwrap_or_default()
                })
                .collect();
        });
        tracing::debug!(session = %session_id, generation = gen, "host registered");
    }
    // Abnormal-exit cleanup (panic/abort): unregister this host
    // generation (and notify clients offline) if the trailing cleanup
    // never runs.
    let mut membership = HostMembershipGuard {
        store: st.store.clone(),
        session_id: session_id.clone(),
        generation: gen,
        dropped_frames: st.dropped_frames.clone(),
        armed: true,
    };
    let _ = socket.send(WsMessage::Text(welcome_text.into())).await;
    for frame in replay_joined {
        let _ = socket.send(WsMessage::Text(frame.into())).await;
    }
    broadcast_to_clients(&st, &session_id, &host_status_frame(true));
    let mut ping = tokio::time::interval(Duration::from_millis(st.config.signal_ping_ms));
    ping.tick().await;
    // Half-open detection: any inbound frame (incl. automatic Pong)
    // resets the deadline; a peer that stops answering is closed so its
    // connection slot and session entry are recycled promptly instead of
    // lingering until TCP gives up.
    let pong_timeout = Duration::from_millis(st.config.signal_pong_timeout_ms);
    let mut last_inbound = tokio::time::Instant::now();
    loop {
        tokio::select! {
            biased;
            msg = socket.recv() => {
                last_inbound = tokio::time::Instant::now();
                match msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        if text.len() > INTERACTION_HOST_BROADCAST_MAX_BYTES { break; }
                        if !handle_host_text(&st, &session_id, gen, host_epoch, &text).await { break; }
                    }
                    Some(Ok(WsMessage::Ping(p))) => { let _ = socket.send(WsMessage::Pong(p)).await; }
                    Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            out = rx.recv() => {
                match out {
                    Some(text) => { if socket.send(WsMessage::Text(text.into())).await.is_err() { break; } }
                    None => break, // replaced by newer host connection
                }
            }
            _ = ping.tick() => {
                if last_inbound.elapsed() > pong_timeout { break; }
                if socket.send(WsMessage::Ping(axum::body::Bytes::new())).await.is_err() { break; }
            }
        }
    }
    // Only clear if we are still the registered host. The offline
    // notification is enqueued inside the same store-lock section as
    // the generation check (see `unregister_host_and_notify`), so a
    // replacement host registering concurrently can never have its
    // `HostStatus(true)` precede this `false` in a client queue.
    unregister_host_and_notify(&st.store, &session_id, gen, &st.dropped_frames);
    membership.armed = false;
    lease.release();
}

fn host_status_frame(online: bool) -> String {
    serde_json::to_string(&ServerToClientMessage::HostStatus { online }).unwrap_or_default()
}

fn broadcast_to_clients(st: &AppState, session_id: &str, frame: &str) {
    crate::app::send_to_session_clients(st, session_id, frame);
}

/// Returns false if the host socket should be closed (rate exceeded,
/// or the session was deleted/expired while this socket lives on).
async fn handle_host_text(
    st: &AppState,
    session_id: &str,
    generation: u64,
    host_epoch: u64,
    text: &str,
) -> bool {
    // Generation + epoch fencing: a replaced host socket (or one from
    // before an epoch advance) must not write display/interaction state
    // over the current host's. Closing it also recycles its lease.
    let current = st
        .store
        .with_session(session_id, |s| {
            s.host_generation == generation && s.epoch == host_epoch
        })
        .unwrap_or(false);
    if !current {
        return false;
    }
    let gen_key = format!("{session_id}:host");
    if !st.host_msg_limiter.consume(&gen_key).await {
        return false;
    }
    let v: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return true,
    };
    let ty = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
    if ty != "interaction-broadcast" && ty != "interaction" && text.len() > SIGNAL_MESSAGE_MAX_BYTES
    {
        return true;
    }
    match ty {
        "signal" => {
            let Some(cid) = v
                .get("clientId")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
            else {
                return true;
            };
            let Ok(data) = serde_json::from_value::<SignalData>(
                v.get("data").cloned().unwrap_or(serde_json::Value::Null),
            ) else {
                return true;
            };
            let frame =
                serde_json::to_string(&ServerToClientMessage::Signal { data }).unwrap_or_default();
            send_to_client(st, session_id, &cid, &frame);
            let _ = st.store.with_session(session_id, |s| s.touch());
        }
        "display" => {
            if let Some(dval) = v.get("display") {
                if let Some(d) = normalize_display(dval) {
                    apply_display(st, session_id, d);
                }
            }
        }
        "relay" => {
            let Some(cid) = v
                .get("clientId")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
            else {
                return true;
            };
            let ev = v.get("event");
            let is_display =
                ev.and_then(|e| e.get("type")).and_then(|t| t.as_str()) == Some("display");
            if is_display {
                if let Some(dval) = ev.and_then(|e| e.get("display")) {
                    if let Some(d) = normalize_display(dval) {
                        let _ = st.store.with_session(session_id, |s| {
                            if d.version >= s.display.version {
                                s.display = d.clone();
                            }
                            s.touch();
                        });
                        let payload = st.store.with_session(session_id, |s| {
                            public_display(&s.id, &s.display.clone(), s.asset.is_some())
                        });
                        if let Some(p) = payload {
                            let frame = serde_json::to_string(&ServerToClientMessage::Display {
                                display: p,
                            })
                            .unwrap_or_default();
                            send_to_client(st, session_id, &cid, &frame);
                        }
                    }
                }
            }
        }
        "relay-broadcast" => {
            let ev = v.get("event");
            let is_display =
                ev.and_then(|e| e.get("type")).and_then(|t| t.as_str()) == Some("display");
            if is_display {
                if let Some(dval) = ev.and_then(|e| e.get("display")) {
                    if let Some(d) = normalize_display(dval) {
                        apply_display(st, session_id, d);
                    }
                }
            }
        }
        "interaction-broadcast" => {
            if text.len() > INTERACTION_HOST_BROADCAST_MAX_BYTES {
                return true;
            }
            let Some(mut snapshot) = v
                .get("snapshot")
                .cloned()
                .and_then(|x| serde_json::from_value::<InteractionSnapshot>(x).ok())
            else {
                return true;
            };
            // Structural bounds (options/tallies/leaderboard/text) plus
            // protocol version. Invalid snapshots never replace the
            // cached valid state and are never fanned out.
            if !validate_snapshot(&snapshot) {
                return true;
            }
            // Defense in depth: broadcast/cache/peer-sync only ever
            // carry the audience view (no viewer, no host-only quiz
            // configuration, no unrevealed answers or hidden tallies).
            sanitize_snapshot(&mut snapshot, None);
            let accepted = st
                .store
                .with_session(session_id, |s| {
                    // Re-check fencing inside the lock: an epoch advance
                    // or host replacement between the entry check and
                    // here must not let this frame land in new state.
                    if s.host_generation != generation || s.epoch != host_epoch {
                        return false;
                    }
                    let accept = snapshot_is_newer(s.interaction_snapshot.as_ref(), &snapshot);
                    if accept {
                        s.interaction_snapshot = Some(snapshot.clone());
                        s.touch();
                    }
                    accept
                })
                .unwrap_or(false);
            if accepted {
                let frame = interaction_frame(InteractionHostMessage::Snapshot {
                    snapshot: snapshot.clone(),
                });
                broadcast_to_clients(st, session_id, &frame);
                // Converge peer nodes even when the host's link to a
                // peer is down: the peer caches + broadcasts under the
                // same revision/epoch rules (no re-sync loop).
                if !st.config.peers.is_empty() && !st.config.internal_secret.is_empty() {
                    let st = st.clone();
                    let session_id = session_id.to_string();
                    tokio::spawn(async move {
                        for peer in st.config.peers.clone() {
                            crate::internal::sync_interaction_snapshot(
                                &st,
                                &peer,
                                &session_id,
                                host_epoch,
                                &snapshot,
                            )
                            .await;
                        }
                    });
                }
            }
        }
        "interaction" => {
            if text.len() > INTERACTION_HOST_BROADCAST_MAX_BYTES {
                return true;
            }
            let Some(cid) = v
                .get("clientId")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
            else {
                return true;
            };
            let Some(mut message) = v
                .get("message")
                .cloned()
                .and_then(|x| serde_json::from_value::<InteractionHostMessage>(x).ok())
            else {
                return true;
            };
            if !validate_host_message(&message, &cid) {
                return true;
            }
            match &mut message {
                InteractionHostMessage::Welcome { snapshot, .. }
                | InteractionHostMessage::Snapshot { snapshot } => {
                    sanitize_snapshot(snapshot, Some(&cid));
                }
                InteractionHostMessage::Rejected { .. } => {}
            }
            // A targeted snapshot older than the cached broadcast state
            // is stale and must not rewind that client's view. Equal
            // revision is allowed (personalized view of current state);
            // targeted snapshots never update the public cache.
            if let InteractionHostMessage::Snapshot { snapshot } = &message {
                let stale = st
                    .store
                    .with_session(session_id, |s| {
                        s.interaction_snapshot
                            .as_ref()
                            .map(|current| snapshot.revision < current.revision)
                            .unwrap_or(false)
                    })
                    .unwrap_or(true);
                if stale {
                    return true;
                }
            }
            let frame = interaction_frame(message.clone());
            if !deliver_targeted_interaction(st, session_id, &cid, &frame)
                && !st.config.peers.is_empty()
                && !st.config.internal_secret.is_empty()
            {
                // Client may be sharded on a peer while this host link
                // is the only one up. Forward once; the peer dedupes
                // against direct delivery when both links are up.
                let st = st.clone();
                let session_id = session_id.to_string();
                tokio::spawn(async move {
                    crate::internal::forward_interaction_to_client(
                        &st,
                        &session_id,
                        host_epoch,
                        &cid,
                        &message,
                    )
                    .await;
                });
            }
            let _ = st.store.with_session(session_id, |s| s.touch());
        }
        _ => {}
    }
    true
}

fn apply_display(st: &AppState, session_id: &str, d: crate::store::StoredDisplay) {
    let payload: Option<DisplayPayload> = st.store.with_session(session_id, |s| {
        if d.version >= s.display.version {
            s.display = d.clone();
        }
        s.touch();
        public_display(&s.id, &s.display.clone(), s.asset.is_some())
    });
    if let Some(p) = payload {
        crate::app::broadcast_display(st, session_id, &p);
    }
}

fn send_to_client(st: &AppState, session_id: &str, client_id: &str, frame: &str) {
    let tx = st
        .store
        .with_session(session_id, |s| {
            s.clients.get(client_id).map(|c| c.tx.clone())
        })
        .flatten();
    if let Some(tx) = tx {
        if tx.try_send(frame.to_string()).is_err() {
            // Bounded queue full (or receiver gone): the frame is dropped
            // to protect the relay, but the loss is counted and visible
            // in /health so slow-consumer abuse is diagnosable.
            st.dropped_frames
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

/// Deliver a targeted host -> audience interaction frame to a client
/// connected to THIS node, deduped against the same frame arriving via
/// peer forwarding (the host transport sends targeted frames to every
/// node it is connected to). Returns true when delivered locally.
pub fn deliver_targeted_interaction(
    st: &AppState,
    session_id: &str,
    client_id: &str,
    frame: &str,
) -> bool {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    client_id.hash(&mut hasher);
    frame.hash(&mut hasher);
    let frame_hash = hasher.finish();
    let now = now_ms();
    let tx = st
        .store
        .with_session(session_id, |s| {
            let tx = s.clients.get(client_id).map(|c| c.tx.clone())?;
            if s.claim_targeted_interaction(frame_hash, now) {
                Some(tx)
            } else {
                None
            }
        })
        .flatten();
    match tx {
        Some(tx) => {
            if tx.try_send(frame.to_string()).is_err() {
                st.dropped_frames.fetch_add(1, Ordering::Relaxed);
                false
            } else {
                true
            }
        }
        None => false,
    }
}

// 8 args: the lease joins the existing upgrade context (state, peer
// identity, query, headers) that already threaded through this handler.
#[allow(clippy::too_many_arguments)]
async fn handle_client_upgrade(
    st: AppState,
    ip: String,
    session_id: String,
    q: HashMap<String, String>,
    upgrade: WebSocketUpgrade,
    headers: HeaderMap,
    peer: SocketAddr,
    lease: ConnectionLease,
) -> Response {
    let cid = q.get("cid").cloned().unwrap_or_default();
    let cred = q.get("credential").cloned();
    let now = now_ms();
    if cid.is_empty()
        || !tokens::validate_credential(
            &st.credential_secret,
            &session_id,
            Some(&cid),
            cred.as_deref(),
            now,
        )
    {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    // Capacity enforced locally at connect time as well.
    let mode_ok = st
        .store
        .with_session(&session_id, |s| (s.mode, s.clients.len()))
        .map(|(mode, local)| {
            let limit = st.session_limit(mode);
            limit == 0 || local < limit
        });
    if mode_ok != Some(true) {
        return (StatusCode::TOO_MANY_REQUESTS, "Session is full").into_response();
    }
    let base = public_base(&headers, &st.config, Some(peer));
    // Only confirmed holder nodes are advertised to the audience client;
    // a degraded single-node session fails over to this node alone.
    let single = st
        .store
        .with_session(&session_id, |s| s.single_node)
        .unwrap_or(true);
    let failover = if single {
        vec![base.clone()]
    } else {
        st.node_urls(&base)
    };
    let st_task = st.clone();
    let cid_task = cid.clone();
    let ip_task = ip.clone();
    upgrade.on_upgrade(move |socket| {
        let st = st_task;
        let lease = lease;
        async move {
            run_client_socket(st, socket, session_id, cid_task, ip_task, failover, lease).await
        }
    })
}

async fn run_client_socket(
    st: AppState,
    mut socket: WebSocket,
    session_id: String,
    client_id: String,
    ip: String,
    failover_urls: Vec<String>,
    mut lease: ConnectionLease,
) {
    let (tx, mut rx) = mpsc::channel::<String>(CLIENT_CHANNEL_CAP);
    let now = now_ms();
    let mut welcome = String::new();
    let mut interaction_welcome = String::new();
    let mut accepted = false;
    let _ = st.store.with_session(&session_id, |s| {
        // Capacity is re-checked at insert time, atomically with the
        // insertion: the upgrade-stage check races concurrent joins
        // (two sockets can both observe len == limit-1), and without
        // this the session could overshoot its client limit.
        // Reconnects of an already-joined client_id replace in place.
        let already = s.clients.contains_key(&client_id);
        let limit = st.session_limit(s.mode);
        if !already && limit != 0 && s.clients.len() >= limit {
            return;
        }
        let joined = s
            .clients
            .get(&client_id)
            .map(|c| c.joined_at)
            .unwrap_or(now);
        let last_seq = s.clients.get(&client_id).map(|c| c.last_seq).unwrap_or(-1);
        s.clients.insert(
            client_id.clone(),
            ClientConn {
                id: client_id.clone(),
                ip: ip.clone(),
                joined_at: joined,
                last_seq,
                window_start: now,
                window_count: 0,
                interaction_window_start: now,
                interaction_window_count: 0,
                tx: tx.clone(),
            },
        );
        s.touch_at(now);
        let display = public_display(&s.id, &s.display.clone(), s.asset.is_some());
        welcome = serde_json::to_string(&ServerToClientMessage::Welcome {
            client_id: client_id.clone(),
            protocol_version: PROTOCOL_VERSION,
            mode: s.mode,
            display,
            heartbeat_ms: fi_protocol::HEARTBEAT_MS,
            host_online: s.host_tx.is_some(),
            failover_urls: if failover_urls.len() > 1 {
                Some(failover_urls.clone())
            } else {
                None
            },
            session_epoch: Some(s.epoch),
        })
        .unwrap_or_default();
        interaction_welcome = interaction_frame(InteractionHostMessage::Welcome {
            participant_id: client_id.clone(),
            protocol_version: INTERACTION_PROTOCOL_VERSION,
            snapshot: s
                .interaction_snapshot
                .clone()
                .unwrap_or_else(InteractionSnapshot::empty),
        });
        accepted = true;
    });
    if !accepted {
        let _ = socket
            .send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                code: 1013,
                reason: "session capacity reached".into(),
            })))
            .await;
        lease.release();
        return;
    }
    // Abnormal-exit cleanup (panic/abort): remove this socket's client
    // entry (and notify the host) if the trailing cleanup never runs.
    let mut membership = ClientMembershipGuard {
        store: st.store.clone(),
        session_id: session_id.clone(),
        client_id: client_id.clone(),
        tx: tx.clone(),
        dropped_frames: st.dropped_frames.clone(),
        armed: true,
    };
    let _ = socket.send(WsMessage::Text(welcome.into())).await;
    if !interaction_welcome.is_empty() {
        let _ = socket
            .send(WsMessage::Text(interaction_welcome.into()))
            .await;
    }
    if let Some(host_tx) = st.store.host_of(&session_id) {
        if host_tx
            .try_send(
                serde_json::to_string(&ServerToHostMessage::ClientJoined {
                    client_id: client_id.clone(),
                })
                .unwrap_or_default(),
            )
            .is_err()
        {
            st.dropped_frames
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
    let mut ping = tokio::time::interval(Duration::from_millis(st.config.signal_ping_ms));
    ping.tick().await;
    let pong_timeout = Duration::from_millis(st.config.signal_pong_timeout_ms);
    let mut last_inbound = tokio::time::Instant::now();
    loop {
        tokio::select! {
            biased;
            msg = socket.recv() => {
                last_inbound = tokio::time::Instant::now();
                match msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        if !handle_client_text(&st, &session_id, &client_id, &text, &tx).await { break; }
                    }
                    Some(Ok(WsMessage::Ping(p))) => { let _ = socket.send(WsMessage::Pong(p)).await; }
                    Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            out = rx.recv() => {
                match out {
                    Some(text) => { if socket.send(WsMessage::Text(text.into())).await.is_err() { break; } }
                    None => break, // replaced
                }
            }
            _ = ping.tick() => {
                if last_inbound.elapsed() > pong_timeout { break; }
                if socket.send(WsMessage::Ping(axum::body::Bytes::new())).await.is_err() { break; }
            }
        }
    }
    // Removal + `ClientLeft` enqueue are one store-lock section (see
    // `unregister_client_and_notify`): a replacement connection for
    // this client id registering concurrently either already won
    // (same_channel check fails, nothing sent) or registers strictly
    // after, so its `ClientJoined` always follows this `ClientLeft`.
    unregister_client_and_notify(&st.store, &session_id, &client_id, &tx, &st.dropped_frames);
    membership.armed = false;
    lease.release();
}

/// Returns false to close the socket.
async fn handle_client_text(
    st: &AppState,
    session_id: &str,
    client_id: &str,
    text: &str,
    self_tx: &mpsc::Sender<String>,
) -> bool {
    // Session deleted/expired under a still-connected socket: close it
    // on the next inbound frame instead of lingering as a ghost task
    // (and connection slot) until the client happens to disconnect.
    // Replaced-socket fencing: after a reconnect registers a new entry
    // for this clientId, the old socket must not write (or burn the new
    // entry's rate budget) as that participant.
    let current = st
        .store
        .with_session(session_id, |s| {
            s.clients
                .get(client_id)
                .map(|c| c.tx.same_channel(self_tx))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    if !current {
        return false;
    }
    let parsed: Result<serde_json::Value, _> = serde_json::from_str(text);
    let ty = parsed
        .as_ref()
        .ok()
        .and_then(|v| v.get("type"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let is_interaction = ty == "interaction";
    // Per-client fixed-window rate checks. Interaction actions carry their own
    // independent budget so waving-stick traffic can never exhaust it and vice versa.
    let mut close = false;
    let mut over_soft = false;
    let _ = st.store.with_session(session_id, |s| {
        if let Some(c) = s.clients.get_mut(client_id) {
            let now = now_ms();
            if is_interaction {
                if now.saturating_sub(c.interaction_window_start) > INTERACTION_MESSAGE_WINDOW_MS {
                    c.interaction_window_start = now;
                    c.interaction_window_count = 0;
                }
                c.interaction_window_count += 1;
                if c.interaction_window_count > INTERACTION_MESSAGE_LIMIT * 4 {
                    close = true;
                } else if c.interaction_window_count > INTERACTION_MESSAGE_LIMIT {
                    over_soft = true;
                }
            } else {
                if now.saturating_sub(c.window_start) > AUDIENCE_MESSAGE_WINDOW_MS {
                    c.window_start = now;
                    c.window_count = 0;
                }
                c.window_count += 1;
                if c.window_count > AUDIENCE_MESSAGE_LIMIT * 4 {
                    close = true;
                } else if c.window_count > AUDIENCE_MESSAGE_LIMIT {
                    over_soft = true;
                }
            }
        }
    });
    if is_interaction {
        let Ok(v) = parsed else {
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id: String::new(),
                    activity_id: None,
                    code: InteractionErrorCode::InvalidMessage,
                    message: "訊息格式不正確。".into(),
                },
            );
            return true;
        };
        let (request_id, activity_id) = interaction_request_meta(&v);
        if text.len() > INTERACTION_MESSAGE_MAX_BYTES {
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id,
                    activity_id,
                    code: InteractionErrorCode::InvalidMessage,
                    message: "訊息長度超過上限。".into(),
                },
            );
            return false;
        }
        if close {
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id,
                    activity_id,
                    code: InteractionErrorCode::RateLimited,
                    message: "操作太頻繁，請稍後再試。".into(),
                },
            );
            return false;
        }
        if over_soft {
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id,
                    activity_id,
                    code: InteractionErrorCode::RateLimited,
                    message: "操作太頻繁，請稍後再試。".into(),
                },
            );
            return true;
        }
        let Some(message) = v
            .get("message")
            .cloned()
            .and_then(|x| serde_json::from_value::<InteractionClientMessage>(x).ok())
        else {
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id,
                    activity_id,
                    code: InteractionErrorCode::InvalidMessage,
                    message: "互動訊息格式不正確。".into(),
                },
            );
            return true;
        };
        if !validate_client_message(&message) {
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id,
                    activity_id,
                    code: InteractionErrorCode::InvalidInput,
                    message: "互動訊息內容不正確。".into(),
                },
            );
            return true;
        }
        // Deliver to the host on this node; if that link is down (or its
        // bounded queue is full), forward once over the signed internal
        // channel to a peer node holding the host connection, so a
        // vote/answer is not lost while the host is reachable on the
        // other shard. The peer never re-forwards.
        let epoch = st.store.with_session(session_id, |s| s.epoch).unwrap_or(0);
        let mut delivered = false;
        if let Some(host_tx) = st.store.host_of(session_id) {
            let frame = serde_json::to_string(&ServerToHostMessage::Interaction {
                client_id: client_id.to_string(),
                message: message.clone(),
            })
            .unwrap_or_default();
            delivered = host_tx.try_send(frame).is_ok();
        }
        if !delivered && !st.config.peers.is_empty() && !st.config.internal_secret.is_empty() {
            delivered =
                crate::internal::forward_interaction(st, session_id, epoch, client_id, &message)
                    .await;
        }
        if delivered {
            let _ = st.store.with_session(session_id, |s| s.touch());
        } else {
            st.dropped_frames
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            send_interaction_to_tx(
                self_tx,
                InteractionHostMessage::Rejected {
                    request_id,
                    activity_id,
                    code: InteractionErrorCode::HostOffline,
                    message: "直播主持人目前離線。".into(),
                },
            );
        }
        return true;
    }
    if close {
        let _ = self_tx.try_send(
            serde_json::to_string(&ServerToClientMessage::Error {
                code: "rate_limited".into(),
                message: "message rate exceeded".into(),
            })
            .unwrap_or_default(),
        );
        return false;
    }
    let _ = over_soft;
    let Ok(v) = parsed else {
        return true;
    };
    match ty.as_str() {
        "signal" => {
            let data: SignalData = match serde_json::from_value(
                v.get("data").cloned().unwrap_or(serde_json::Value::Null),
            ) {
                Ok(d) => d,
                Err(_) => return true,
            };
            let host_tx = st.store.host_of(session_id);
            match host_tx {
                Some(tx) => {
                    let frame = serde_json::to_string(&ServerToHostMessage::Signal {
                        client_id: client_id.to_string(),
                        data,
                    })
                    .unwrap_or_default();
                    if tx.try_send(frame).is_err() {
                        st.dropped_frames
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                }
                None => {
                    let _ = self_tx.try_send(
                        serde_json::to_string(&ServerToClientMessage::Error {
                            code: "host_offline".into(),
                            message: "Host is offline.".into(),
                        })
                        .unwrap_or_default(),
                    );
                }
            }
            let _ = st.store.with_session(session_id, |s| s.touch());
        }
        "relay" => {
            if text.len() > AUDIENCE_EVENT_MAX_BYTES {
                return false; // mirrors close 1009 too-large
            }
            let ev: AudienceEvent = match serde_json::from_value(
                v.get("event").cloned().unwrap_or(serde_json::Value::Null),
            ) {
                Ok(e) => e,
                Err(_) => return true,
            };
            if !ev.validate() {
                return true;
            }
            let seq = ev.seq() as i64;
            let mut duplicate = false;
            let _ = st.store.with_session(session_id, |s| {
                if let Some(c) = s.clients.get_mut(client_id) {
                    if seq > 0 && seq <= c.last_seq {
                        duplicate = true;
                    } else if seq > 0 {
                        c.last_seq = seq;
                    }
                }
                if !duplicate {
                    if let AudienceEvent::Motion {
                        gamma,
                        seq: mseq,
                        ts,
                    } = ev
                    {
                        s.latest_motion
                            .insert(client_id.to_string(), (mseq, gamma, ts));
                    }
                }
                s.touch();
            });
            if duplicate {
                return true;
            }
            if ev.is_motion() {
                return true; // delivered by 50ms flusher as relay-batch
            }
            if let Some(host_tx) = st.store.host_of(session_id) {
                let frame = serde_json::to_string(&ServerToHostMessage::Relay {
                    client_id: client_id.to_string(),
                    event: ev,
                })
                .unwrap_or_default();
                if host_tx.try_send(frame).is_err() {
                    st.dropped_motions
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::test_relay_config;

    fn test_state() -> AppState {
        AppState::new(test_relay_config(false))
    }

    fn counts(st: &AppState, ip: &str) -> (usize, usize, usize) {
        let total = st.total_connections.load(Ordering::Relaxed);
        let per_ip = lock_count_map(&st.ip_connections)
            .get(ip)
            .copied()
            .unwrap_or(0);
        let host_ip = lock_count_map(&st.host_ip_connections)
            .get(ip)
            .copied()
            .unwrap_or(0);
        (total, per_ip, host_ip)
    }

    #[test]
    fn lease_release_is_idempotent_and_clears_maps() {
        let st = test_state();
        let mut lease = ConnectionLease::try_acquire(&st, "203.0.113.1").unwrap();
        assert_eq!(counts(&st, "203.0.113.1"), (1, 1, 0));
        lease.release();
        assert_eq!(counts(&st, "203.0.113.1"), (0, 0, 0));
        // Double release (and the Drop that follows) must not underflow.
        lease.release();
        drop(lease);
        assert_eq!(counts(&st, "203.0.113.1"), (0, 0, 0));
        assert!(lock_count_map(&st.ip_connections).is_empty());
    }

    #[test]
    fn lease_drop_releases_without_explicit_release() {
        let st = test_state();
        {
            let _lease = ConnectionLease::try_acquire(&st, "203.0.113.2").unwrap();
            assert_eq!(counts(&st, "203.0.113.2"), (1, 1, 0));
        }
        assert_eq!(counts(&st, "203.0.113.2"), (0, 0, 0));
    }

    #[test]
    fn host_lease_tracks_and_releases_host_counter() {
        let st = test_state();
        let mut lease = ConnectionLease::try_acquire(&st, "203.0.113.3").unwrap();
        lease.track_host();
        lease.track_host(); // tracking twice must count once
        assert_eq!(counts(&st, "203.0.113.3"), (1, 1, 1));
        drop(lease);
        assert_eq!(counts(&st, "203.0.113.3"), (0, 0, 0));
        assert!(lock_count_map(&st.host_ip_connections).is_empty());
    }

    #[test]
    fn lease_rejects_global_and_per_ip_without_leaking() {
        let mut cfg = test_relay_config(false);
        cfg.max_connections = 1;
        cfg.max_connections_per_ip = 10;
        let st = AppState::new(cfg);
        let _first = ConnectionLease::try_acquire(&st, "198.51.100.1").unwrap();
        assert_eq!(
            ConnectionLease::try_acquire(&st, "198.51.100.2").err(),
            Some(LeaseReject::Global)
        );
        assert_eq!(counts(&st, "198.51.100.1"), (1, 1, 0));
        // Total still counts the first (held) lease; the rejected IP
        // holds no per-IP or host budget.
        assert_eq!(counts(&st, "198.51.100.2"), (1, 0, 0));

        let mut cfg = test_relay_config(false);
        cfg.max_connections_per_ip = 1;
        let st = AppState::new(cfg);
        let _first = ConnectionLease::try_acquire(&st, "198.51.100.9").unwrap();
        assert_eq!(
            ConnectionLease::try_acquire(&st, "198.51.100.9").err(),
            Some(LeaseReject::PerIp)
        );
        assert_eq!(
            counts(&st, "198.51.100.9"),
            (1, 1, 0),
            "rejected attempt leaked nothing"
        );
    }

    #[tokio::test]
    async fn lease_released_on_task_abort() {
        let st = test_state();
        let st_task = st.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let _lease = ConnectionLease::try_acquire(&st_task, "192.0.2.1").unwrap();
            let _ = ready_tx.send(());
            std::future::pending::<()>().await;
        });
        let _ = ready_rx.await;
        assert_eq!(counts(&st, "192.0.2.1"), (1, 1, 0));
        handle.abort();
        let err = handle.await.unwrap_err();
        assert!(err.is_cancelled());
        assert_eq!(
            counts(&st, "192.0.2.1"),
            (0, 0, 0),
            "abort must return the budget"
        );
    }

    #[tokio::test]
    async fn lease_released_on_task_panic() {
        let st = test_state();
        let st_task = st.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let mut lease = ConnectionLease::try_acquire(&st_task, "192.0.2.2").unwrap();
            lease.track_host();
            let _ = ready_tx.send(());
            panic!("simulated socket-handler panic");
        });
        let _ = ready_rx.await;
        let err = handle.await.unwrap_err();
        assert!(err.is_panic());
        assert_eq!(
            counts(&st, "192.0.2.2"),
            (0, 0, 0),
            "panic/unwind must return global, per-IP and host-IP budget"
        );
    }

    #[test]
    fn lease_track_after_release_is_rejected_without_registering() {
        let st = test_state();
        let mut lease = ConnectionLease::try_acquire(&st, "203.0.113.44").unwrap();
        assert!(lease.track_host_limited(10));
        assert_eq!(counts(&st, "203.0.113.44"), (1, 1, 1));
        lease.release();
        assert_eq!(counts(&st, "203.0.113.44"), (0, 0, 0));
        // Released lease: tracking must fail and register nothing, on
        // both the limited and the test-only tracking entry points.
        assert!(
            !lease.track_host_limited(10),
            "released lease must not re-register host budget"
        );
        assert!(!lease.track_host(), "released lease must not re-register");
        assert_eq!(counts(&st, "203.0.113.44"), (0, 0, 0));
        assert!(lock_count_map(&st.host_ip_connections).is_empty());
        assert!(lock_count_map(&st.ip_connections).is_empty());
        // Repeated release after the rejected tracks still cannot go negative.
        lease.release();
        drop(lease);
        assert_eq!(counts(&st, "203.0.113.44"), (0, 0, 0));
    }

    #[test]
    fn lease_released_before_track_never_registers() {
        let st = test_state();
        let mut lease = ConnectionLease::try_acquire(&st, "203.0.113.45").unwrap();
        lease.release();
        assert!(!lease.track_host_limited(10));
        assert_eq!(counts(&st, "203.0.113.45"), (0, 0, 0));
        // A still-live untracked lease tracks exactly once.
        let mut live = ConnectionLease::try_acquire(&st, "203.0.113.46").unwrap();
        assert!(live.track_host_limited(10));
        assert!(
            live.track_host_limited(10),
            "re-track of live lease is a no-op"
        );
        assert_eq!(counts(&st, "203.0.113.46"), (1, 1, 1));
        drop(live);
        assert_eq!(counts(&st, "203.0.113.46"), (0, 0, 0));
    }

    #[test]
    fn lease_host_limit_rejection_does_not_leak() {
        let st = test_state();
        let mut lease = ConnectionLease::try_acquire(&st, "203.0.113.47").unwrap();
        assert!(!lease.track_host_limited(0), "zero host limit must reject");
        assert_eq!(counts(&st, "203.0.113.47"), (1, 1, 0));
        assert!(
            lock_count_map(&st.host_ip_connections)
                .get("203.0.113.47")
                .is_none(),
            "rejected host tracking left no map entry"
        );
        lease.release();
        assert_eq!(counts(&st, "203.0.113.47"), (0, 0, 0));
    }

    // --- Membership guard Drop notifications ----------------------------

    use crate::store::{ClientConn, Session, StoredDisplay};
    use fi_protocol::VpsSessionMode;

    fn test_session(id: &str) -> Session {
        Session {
            id: id.to_string(),
            mode: VpsSessionMode::VpsRelay,
            created_at: 1,
            expires_at: u64::MAX / 2,
            last_activity: 1,
            creator_ip: "127.0.0.1".into(),
            host_ever_connected: true,
            host_token_hash: String::new(),
            join_token_hash: String::new(),
            display: StoredDisplay::default(),
            asset: None,
            host_tx: None,
            host_generation: 0,
            epoch: 1,
            primary_node: "test".into(),
            single_node: true,
            clients: HashMap::new(),
            latest_motion: HashMap::new(),
            interaction_snapshot: None,
            recent_targeted_interaction: std::collections::VecDeque::new(),
        }
    }

    fn insert_session(st: &AppState, s: Session) {
        st.store
            .sessions
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(s.id.clone(), s);
    }

    fn client_conn(id: &str, tx: mpsc::Sender<String>) -> ClientConn {
        ClientConn {
            id: id.to_string(),
            ip: "127.0.0.1".into(),
            joined_at: 1,
            last_seq: -1,
            window_start: 1,
            window_count: 0,
            interaction_window_start: 1,
            interaction_window_count: 0,
            tx,
        }
    }

    fn dropped(st: &AppState) -> u64 {
        st.dropped_frames.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[test]
    fn host_guard_drop_matching_generation_notifies_clients_offline_once() {
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 7;
        s.clients.insert("c1".into(), client_conn("c1", ctx));
        insert_session(&st, s);
        let guard = HostMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            generation: 7,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        };
        drop(guard);
        let view = st
            .store
            .with_session("s1", |s| (s.host_generation, s.host_tx.is_some()))
            .unwrap();
        assert_eq!(
            view,
            (8, false),
            "matching host unregistered, generation bumped"
        );
        let frame: serde_json::Value =
            serde_json::from_str(&crx.try_recv().expect("offline frame")).unwrap();
        assert_eq!(frame["type"], "host-status");
        assert_eq!(frame["online"], false);
        assert!(crx.try_recv().is_err(), "exactly one offline notification");
        assert_eq!(dropped(&st), 0);
    }

    #[test]
    fn host_guard_drop_stale_generation_never_notifies() {
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(8);
        let (htx, _hrx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 8; // replacement host already registered
        s.host_tx = Some(htx);
        s.clients.insert("c1".into(), client_conn("c1", ctx));
        insert_session(&st, s);
        let guard = HostMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            generation: 7,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        };
        drop(guard);
        let view = st
            .store
            .with_session("s1", |s| (s.host_generation, s.host_tx.is_some()))
            .unwrap();
        assert_eq!(
            view,
            (8, true),
            "replacement host must survive old guard drop"
        );
        assert!(
            crx.try_recv().is_err(),
            "no offline frame for a replaced host"
        );
        assert_eq!(dropped(&st), 0);
    }

    #[test]
    fn host_guard_drop_full_client_queue_counts_dropped_frame() {
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(1);
        ctx.try_send("fill".to_string()).unwrap();
        let mut s = test_session("s1");
        s.host_generation = 3;
        s.clients.insert("c1".into(), client_conn("c1", ctx));
        insert_session(&st, s);
        let guard = HostMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            generation: 3,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        };
        drop(guard);
        assert_eq!(dropped(&st), 1, "failed offline notification is counted");
        assert_eq!(crx.try_recv().unwrap(), "fill");
        assert!(crx.try_recv().is_err());
    }

    #[test]
    fn client_guard_drop_matching_channel_notifies_host_left_once() {
        let st = test_state();
        let (ctx, _crx) = mpsc::channel::<String>(8);
        let (htx, mut hrx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 1;
        s.host_tx = Some(htx);
        s.clients
            .insert("c1".into(), client_conn("c1", ctx.clone()));
        insert_session(&st, s);
        let guard = ClientMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            client_id: "c1".into(),
            tx: ctx,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        };
        drop(guard);
        let remaining = st.store.with_session("s1", |s| s.clients.len()).unwrap();
        assert_eq!(remaining, 0, "matching client entry removed");
        let frame: serde_json::Value =
            serde_json::from_str(&hrx.try_recv().expect("client-left frame")).unwrap();
        assert_eq!(frame["type"], "client-left");
        assert_eq!(frame["clientId"], "c1");
        assert!(hrx.try_recv().is_err(), "exactly one client-left");
        assert_eq!(dropped(&st), 0);
    }

    #[test]
    fn client_guard_drop_stale_channel_never_removes_or_notifies() {
        let st = test_state();
        let (live_tx, _live_rx) = mpsc::channel::<String>(8);
        let (old_tx, _old_rx) = mpsc::channel::<String>(8);
        let (htx, mut hrx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_tx = Some(htx);
        s.clients.insert("c1".into(), client_conn("c1", live_tx));
        insert_session(&st, s);
        let guard = ClientMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            client_id: "c1".into(),
            tx: old_tx,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        };
        drop(guard);
        let remaining = st.store.with_session("s1", |s| s.clients.len()).unwrap();
        assert_eq!(remaining, 1, "replacement connection must survive");
        assert!(hrx.try_recv().is_err(), "no client-left for a stale guard");
        assert_eq!(dropped(&st), 0);
    }

    #[test]
    fn client_guard_drop_full_host_queue_counts_dropped_frame() {
        let st = test_state();
        let (ctx, _crx) = mpsc::channel::<String>(8);
        let (htx, mut hrx) = mpsc::channel::<String>(1);
        htx.try_send("fill".to_string()).unwrap();
        let mut s = test_session("s1");
        s.host_tx = Some(htx);
        s.clients
            .insert("c1".into(), client_conn("c1", ctx.clone()));
        insert_session(&st, s);
        let guard = ClientMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            client_id: "c1".into(),
            tx: ctx,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        };
        drop(guard);
        assert_eq!(dropped(&st), 1, "failed client-left is counted");
        assert_eq!(hrx.try_recv().unwrap(), "fill");
    }

    #[test]
    fn disarmed_guards_do_not_remove_or_notify() {
        // Normal-close path: cleanup already ran and disarmed the guards,
        // so Drop must be a complete no-op (no duplicate notifications).
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(8);
        let (htx, mut hrx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 5;
        s.host_tx = Some(htx);
        s.clients
            .insert("c1".into(), client_conn("c1", ctx.clone()));
        insert_session(&st, s);
        drop(HostMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            generation: 5,
            dropped_frames: st.dropped_frames.clone(),
            armed: false,
        });
        drop(ClientMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            client_id: "c1".into(),
            tx: ctx,
            dropped_frames: st.dropped_frames.clone(),
            armed: false,
        });
        let view = st
            .store
            .with_session("s1", |s| {
                (s.host_generation, s.host_tx.is_some(), s.clients.len())
            })
            .unwrap();
        assert_eq!(view, (5, true, 1));
        assert!(crx.try_recv().is_err());
        assert!(hrx.try_recv().is_err());
        assert_eq!(dropped(&st), 0);
    }

    #[tokio::test]
    async fn host_guard_released_on_task_abort_notifies_clients() {
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 9;
        s.clients.insert("c1".into(), client_conn("c1", ctx));
        insert_session(&st, s);
        let st_task = st.clone();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(async move {
            let _guard = HostMembershipGuard {
                store: st_task.store.clone(),
                session_id: "s1".into(),
                generation: 9,
                dropped_frames: st_task.dropped_frames.clone(),
                armed: true,
            };
            let _ = ready_tx.send(());
            std::future::pending::<()>().await;
        });
        let _ = ready_rx.await;
        handle.abort();
        let err = handle.await.unwrap_err();
        assert!(err.is_cancelled());
        let view = st
            .store
            .with_session("s1", |s| (s.host_generation, s.host_tx.is_some()))
            .unwrap();
        assert_eq!(view, (10, false), "abort must unregister the host");
        let frame: serde_json::Value =
            serde_json::from_str(&crx.try_recv().expect("offline frame")).unwrap();
        assert_eq!(frame["type"], "host-status");
        assert_eq!(frame["online"], false);
    }

    fn drain_frames(rx: &mut mpsc::Receiver<String>) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        while let Ok(f) = rx.try_recv() {
            out.push(serde_json::from_str(&f).unwrap());
        }
        out
    }

    #[test]
    fn stale_host_guard_never_sends_false_after_replacement_true() {
        // Replacement host already registered AND already broadcast
        // HostStatus(true): the old guard's late Drop must not append
        // a HostStatus(false) behind it (that ordering would make the
        // client believe the live replacement is offline).
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(8);
        let (htx_new, _hrx_new) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 8;
        s.host_tx = Some(htx_new);
        s.clients
            .insert("c1".into(), client_conn("c1", ctx.clone()));
        insert_session(&st, s);
        ctx.try_send(host_status_frame(true)).unwrap();
        drop(HostMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            generation: 7,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        });
        let frames = drain_frames(&mut crx);
        assert_eq!(frames.len(), 1, "only the replacement's true frame");
        assert_eq!(frames[0]["type"], "host-status");
        assert_eq!(frames[0]["online"], true);
        let view = st
            .store
            .with_session("s1", |s| (s.host_generation, s.host_tx.is_some()))
            .unwrap();
        assert_eq!(view, (8, true), "replacement host untouched");
        assert_eq!(dropped(&st), 0);
    }

    #[test]
    fn host_unregister_then_replacement_frames_arrive_false_then_true() {
        // Old host unregisters first (normal fast reconnect): clients
        // see false, then the replacement's true — in that order.
        let st = test_state();
        let (ctx, mut crx) = mpsc::channel::<String>(8);
        let (htx_old, _hrx_old) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_generation = 7;
        s.host_tx = Some(htx_old);
        s.clients
            .insert("c1".into(), client_conn("c1", ctx.clone()));
        insert_session(&st, s);
        assert!(unregister_host_and_notify(
            &st.store,
            "s1",
            7,
            &st.dropped_frames
        ));
        // Replacement registers (mirrors run_host_socket: bump under
        // the store lock), then broadcasts true.
        let (htx_new, _hrx_new) = mpsc::channel::<String>(8);
        let _ = st.store.with_session("s1", |s| {
            s.host_tx = Some(htx_new.clone());
            s.host_generation += 1;
        });
        ctx.try_send(host_status_frame(true)).unwrap();
        let frames = drain_frames(&mut crx);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["online"], false, "old host offline first");
        assert_eq!(frames[1]["online"], true, "replacement online second");
    }

    #[test]
    fn stale_client_guard_after_replacement_joined_sends_no_left() {
        // New connection for the same client id already registered and
        // its ClientJoined already enqueued at the host: the old
        // socket's late Drop must neither remove the new entry nor
        // append a ClientLeft behind the Joined.
        let st = test_state();
        let (live_tx, _live_rx) = mpsc::channel::<String>(8);
        let (old_tx, _old_rx) = mpsc::channel::<String>(8);
        let (htx, mut hrx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_tx = Some(htx.clone());
        s.clients.insert("c1".into(), client_conn("c1", live_tx));
        insert_session(&st, s);
        htx.try_send(
            serde_json::to_string(&ServerToHostMessage::ClientJoined {
                client_id: "c1".into(),
            })
            .unwrap(),
        )
        .unwrap();
        drop(ClientMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            client_id: "c1".into(),
            tx: old_tx,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        });
        let frames = drain_frames(&mut hrx);
        assert_eq!(frames.len(), 1, "only the replacement's Joined");
        assert_eq!(frames[0]["type"], "client-joined");
        let remaining = st.store.with_session("s1", |s| s.clients.len()).unwrap();
        assert_eq!(remaining, 1, "replacement entry survives old guard");
    }

    #[test]
    fn client_left_before_replacement_joined_on_fast_reconnect() {
        // Old client unregisters first, then the same id rejoins:
        // host sees Left then Joined, and the new entry lives. When
        // the NEW socket later exits, its own guard sends exactly one
        // Left and removes the entry.
        let st = test_state();
        let (tx1, _rx1) = mpsc::channel::<String>(8);
        let (htx, mut hrx) = mpsc::channel::<String>(8);
        let mut s = test_session("s1");
        s.host_tx = Some(htx.clone());
        s.clients
            .insert("c1".into(), client_conn("c1", tx1.clone()));
        insert_session(&st, s);
        assert!(unregister_client_and_notify(
            &st.store,
            "s1",
            "c1",
            &tx1,
            &st.dropped_frames
        ));
        let (tx2, _rx2) = mpsc::channel::<String>(8);
        let _ = st.store.with_session("s1", |s| {
            s.clients
                .insert("c1".into(), client_conn("c1", tx2.clone()));
        });
        htx.try_send(
            serde_json::to_string(&ServerToHostMessage::ClientJoined {
                client_id: "c1".into(),
            })
            .unwrap(),
        )
        .unwrap();
        let frames = drain_frames(&mut hrx);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["type"], "client-left");
        assert_eq!(frames[1]["type"], "client-joined");
        // New socket exits abnormally: its guard removes + notifies.
        drop(ClientMembershipGuard {
            store: st.store.clone(),
            session_id: "s1".into(),
            client_id: "c1".into(),
            tx: tx2,
            dropped_frames: st.dropped_frames.clone(),
            armed: true,
        });
        let frames = drain_frames(&mut hrx);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["type"], "client-left");
        let remaining = st.store.with_session("s1", |s| s.clients.len()).unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn concurrent_host_guard_drop_vs_replacement_never_false_after_true() {
        // Barrier-synchronized race (no sleeps): old host guard Drop
        // vs replacement registration + HostStatus(true), mirroring
        // run_host_socket (register under lock, broadcast after).
        // Invariant every iteration: the client queue is [false,true]
        // or [true] — never true followed by false.
        use std::sync::Barrier;
        for _ in 0..200 {
            let st = test_state();
            let (ctx, mut crx) = mpsc::channel::<String>(8);
            let (htx_old, _hrx_old) = mpsc::channel::<String>(8);
            let mut s = test_session("s1");
            s.host_generation = 7;
            s.host_tx = Some(htx_old);
            s.clients
                .insert("c1".into(), client_conn("c1", ctx.clone()));
            insert_session(&st, s);
            let barrier = Arc::new(Barrier::new(2));
            let st_a = st.clone();
            let b_a = barrier.clone();
            let old_drop = std::thread::spawn(move || {
                b_a.wait();
                unregister_host_and_notify(&st_a.store, "s1", 7, &st_a.dropped_frames);
            });
            let st_b = st.clone();
            let new_host = std::thread::spawn(move || {
                barrier.wait();
                let _ = st_b.store.with_session("s1", |s| {
                    s.host_generation += 1;
                    s.host_tx = Some(ctx.clone());
                });
                ctx.try_send(host_status_frame(true)).unwrap();
            });
            old_drop.join().unwrap();
            new_host.join().unwrap();
            let frames = drain_frames(&mut crx);
            let online: Vec<bool> = frames
                .iter()
                .map(|f| f["online"].as_bool().unwrap())
                .collect();
            assert!(
                online == [false, true] || online == [true],
                "client-visible host status order must stay truthful, got {online:?}"
            );
            let (gen, has_host) = st
                .store
                .with_session("s1", |s| (s.host_generation, s.host_tx.is_some()))
                .unwrap();
            assert!(has_host, "replacement host registered at the end");
            assert!(gen >= 8);
        }
    }

    #[test]
    fn concurrent_client_guard_drop_vs_replacement_never_left_after_joined() {
        // Barrier-synchronized race (no sleeps): old client guard
        // Drop vs replacement registration + ClientJoined, mirroring
        // run_client_socket (insert under lock, enqueue Joined after).
        // Invariant: host never sees Left after Joined for c1, and if
        // a Joined was enqueued the replacement entry survives.
        use std::sync::Barrier;
        for _ in 0..200 {
            let st = test_state();
            let (htx, mut hrx) = mpsc::channel::<String>(8);
            let (old_tx, _old_rx) = mpsc::channel::<String>(8);
            let (new_tx, _new_rx) = mpsc::channel::<String>(8);
            let mut s = test_session("s1");
            s.host_tx = Some(htx.clone());
            s.clients
                .insert("c1".into(), client_conn("c1", old_tx.clone()));
            insert_session(&st, s);
            let barrier = Arc::new(Barrier::new(2));
            let st_a = st.clone();
            let b_a = barrier.clone();
            let old_drop = std::thread::spawn(move || {
                b_a.wait();
                unregister_client_and_notify(
                    &st_a.store,
                    "s1",
                    "c1",
                    &old_tx,
                    &st_a.dropped_frames,
                );
            });
            let st_b = st.clone();
            let htx_b = htx.clone();
            let joiner = std::thread::spawn(move || {
                barrier.wait();
                let _ = st_b.store.with_session("s1", |s| {
                    s.clients.insert("c1".into(), client_conn("c1", new_tx));
                });
                htx_b
                    .try_send(
                        serde_json::to_string(&ServerToHostMessage::ClientJoined {
                            client_id: "c1".into(),
                        })
                        .unwrap(),
                    )
                    .unwrap();
            });
            old_drop.join().unwrap();
            joiner.join().unwrap();
            let frames = drain_frames(&mut hrx);
            let types: Vec<&str> = frames.iter().map(|f| f["type"].as_str().unwrap()).collect();
            let joined_at = types.iter().position(|t| *t == "client-joined");
            let left_after_joined = joined_at
                .map(|p| types[p + 1..].contains(&"client-left"))
                .unwrap_or(false);
            assert!(
                !left_after_joined,
                "host must never see Left after Joined, got {types:?}"
            );
            let remaining = st.store.with_session("s1", |s| s.clients.len()).unwrap();
            assert_eq!(
                remaining, 1,
                "replacement entry must survive the old guard, frames={types:?}"
            );
        }
    }
}
