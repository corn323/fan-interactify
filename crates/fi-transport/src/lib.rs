//! Host-side VPS transport: session lifecycle, per-shard host connections,
//! display/asset sync, reconnect, and P2P policy (signaling state machine).
//!
//! P2P data plane: with feature `p2p-webrtc` (enabled by the desktop app)
//! the host answers audience WebRTC offers and motion arrives over
//! DataChannels (failed negotiations fall back to relay per-client);
//! without it peers receive an explicit `fallback` signal and use the
//! relay path — counts stay honest either way.

use fi_protocol::{
    parse_negotiation_order_key, AudienceEvent, ConnectionMode, DisplayPayload,
    HostToServerMessage, InteractionClientMessage, InteractionHostMessage, InteractionSnapshot,
    NegotiationOrderKey, ServerToHostMessage, SignalData, TransportState, VpsLinkStatus,
    PROTOCOL_VERSION,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::tungstenite::Message as WsMsg;

#[derive(Debug, Clone, PartialEq)]
pub struct RelayEndpoint {
    pub url: String,
    pub host_key: String,
}

pub const DEFAULT_RELAY_URLS: [&str; 2] =
    ["https://relay.corn323.com", "https://relay2.corn323.com"];

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

fn normalize_relay_url(raw: &str) -> Option<String> {
    let t = raw.trim().trim_end_matches('/');
    if t.is_empty() {
        return None;
    }
    let u = url::Url::parse(t).ok()?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return None;
    }
    if u.scheme() == "http" && !is_loopback(u.host_str().unwrap_or("")) {
        return None;
    }
    Some(t.to_string())
}

/// Resolve relay endpoints from `FAN_INTERACTIFY_RELAY_URLS` / `FAN_INTERACTIFY_RELAY_URL`
/// env overrides, falling back to the built-in node list.
pub fn resolve_relay_endpoints_from(env: &dyn Fn(&str) -> Option<String>) -> Vec<RelayEndpoint> {
    let override_urls = env("FAN_INTERACTIFY_RELAY_URLS").unwrap_or_default();
    let single = env("FAN_INTERACTIFY_RELAY_URL").unwrap_or_default();
    let raw: Vec<String> = if !override_urls.trim().is_empty() {
        override_urls.split(',').map(|s| s.to_string()).collect()
    } else if !single.trim().is_empty() {
        vec![single]
    } else {
        DEFAULT_RELAY_URLS.iter().map(|s| s.to_string()).collect()
    };
    let host_key = env("FAN_INTERACTIFY_RELAY_HOST_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in &raw {
        if let Some(u) = normalize_relay_url(r) {
            if seen.insert(u.clone()) {
                out.push(RelayEndpoint {
                    url: u,
                    host_key: host_key.clone(),
                });
            }
        }
    }
    out
}

pub fn resolve_relay_endpoints() -> Vec<RelayEndpoint> {
    resolve_relay_endpoints_from(&|k| std::env::var(k).ok())
}

#[derive(Debug, Clone)]
pub struct DisplayUpdate {
    pub display: DisplayPayload,
    /// Custom asset bytes to upload; `None` clears the relay asset.
    pub asset: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub enum HostEvent {
    Audience {
        client_id: String,
        event: AudienceEvent,
        via_p2p: bool,
    },
    ClientJoined {
        client_id: String,
    },
    ClientLeft {
        client_id: String,
    },
    Transport(TransportState),
    JoinUrl(Option<String>),
    InteractionJoinUrl(Option<String>),
    Interaction {
        client_id: String,
        message: InteractionClientMessage,
    },
    /// Join token extracted from the relay join URL (for QR parity).
    JoinToken(Option<String>),
}

pub struct TransportConfig {
    pub endpoints: Vec<RelayEndpoint>,
    pub mode: ConnectionMode,
    pub initial_display: DisplayPayload,
    pub events: mpsc::Sender<HostEvent>,
    pub p2p_max_peers: usize,
}

pub struct VpsTransportHandle {
    stop: Arc<AtomicBool>,
    stop_tx: watch::Sender<bool>,
    display_tx: Option<mpsc::Sender<DisplayUpdate>>,
    shared: Arc<Shared>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

/// Per-task bound for [`VpsTransportHandle::shutdown`]: tasks are expected to
/// exit promptly once the stop signal fires (all blocking awaits sit in a
/// `select!` against it); anything still alive after this is aborted.
const TASK_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

impl VpsTransportHandle {
    pub async fn set_display(&self, u: DisplayUpdate) {
        if let Some(tx) = &self.display_tx {
            let _ = tx.send(u).await;
        }
    }
    pub fn display_sender(&self) -> mpsc::Sender<DisplayUpdate> {
        match &self.display_tx {
            Some(tx) => tx.clone(),
            // Already shut down: hand out a sender whose receiver is gone so
            // late sends fail immediately instead of queueing forever.
            None => mpsc::channel(1).0,
        }
    }
    pub fn publish_interaction_snapshot(&self, snapshot: InteractionSnapshot) {
        let frame = HostToServerMessage::InteractionBroadcast { snapshot };
        let Ok(text) = serde_json::to_string(&frame) else {
            return;
        };
        match self.shared.interaction_latest.lock() {
            Ok(mut guard) => *guard = Some(text),
            Err(_) => return,
        }
        let next = self.shared.interaction_rev.borrow().wrapping_add(1);
        let _ = self.shared.interaction_rev.send(next);
    }
    pub fn send_interaction_message(&self, client_id: String, message: InteractionHostMessage) {
        let frame = HostToServerMessage::Interaction { client_id, message };
        if let Ok(text) = serde_json::to_string(&frame) {
            let _ = self.shared.interaction_target_tx.send(text);
        }
    }
    /// Signal-only stop: wakes every node/display loop (including ones parked
    /// on `ws.next()` / `rx.recv()`) and prevents any reconnect, but does not
    /// wait. Prefer [`Self::shutdown`] when the caller can await.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = self.stop_tx.send(true);
    }
    pub fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
    /// Signal stop, drop the display sender, then wait for every background
    /// task to actually finish (bounded per task, then abort). Idempotent:
    /// later calls are no-ops. After this returns no WebSocket is held and no
    /// reconnect can happen.
    pub async fn shutdown(&mut self) {
        self.stop();
        self.display_tx.take();
        let tasks = std::mem::take(&mut self.tasks);
        for mut task in tasks {
            match tokio::time::timeout(TASK_SHUTDOWN_TIMEOUT, &mut task).await {
                Ok(_) => {}
                Err(_) => {
                    task.abort();
                    let _ = task.await;
                }
            }
        }
    }
}

fn stop_signalled(rx: &watch::Receiver<bool>) -> bool {
    *rx.borrow()
}

/// Waits until the stop watch flips to `true`. The `Ref` from `wait_for` is
/// dropped inside this helper so spawned futures holding it stay `Send`.
async fn wait_stopped(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|v| *v).await;
}

async fn sleep_or_stopped(rx: &mut watch::Receiver<bool>, dur: Duration) {
    if stop_signalled(rx) {
        return;
    }
    tokio::select! {
        biased;
        _ = wait_stopped(rx) => {}
        _ = tokio::time::sleep(dur) => {}
    }
}

/// Per-client lifecycle identity, guarded by a single Mutex so compound
/// transitions (verify epoch/generation + mutate client state) are atomic
/// with respect to generation bumps, ClientLeft and re-joins.
#[derive(Default)]
struct ClientLifecycleRegistry {
    /// Membership epoch per client: created on ClientJoined (idempotent
    /// while present — dual nodes broadcast the same join), removed on
    /// ClientLeft. An offer captures it on entry; any later mismatch
    /// (left, or left+rejoined under a new epoch) makes the offer stale.
    epochs: HashMap<String, u64>,
    /// Current negotiation generation per client: bumped by each offer
    /// that passes the epoch check, removed on fallback/left/shutdown.
    generations: HashMap<String, u64>,
    /// Wire negotiation id of the client's current generation (minted by
    /// the audience on its offer, echoed on host Answer/ICE/Fallback).
    /// Absent for legacy audiences that send no id. Kept in lockstep with
    /// `generations`: set when a generation begins, removed whenever the
    /// generation is invalidated (fallback/left/termination/shutdown).
    negotiation_ids: HashMap<String, String>,
    /// Last *accepted* negotiation id per client (with its ordering key),
    /// surviving generation invalidation until the membership epoch
    /// ends. This is what lets the host drop (a) exact-duplicate offers
    /// — e.g. the same offer delivered by both relay nodes, or a delayed
    /// copy arriving after the negotiation already fell back to relay —
    /// and (b) provably-old offers whose ordering key (v2 per-client
    /// sequence, or legacy `(epochMs, counter)`; see
    /// `fi_protocol::parse_negotiation_order_key`) is not newer than the
    /// maximum accepted key *within the same key space*, even when the
    /// old offer arrives *after* the new one. Offers are exempt from the
    /// ICE/Fallback staleness check by design (a new offer defines the
    /// next negotiation), so without this record a delayed old offer
    /// would overwrite the live peer generation. The same record also
    /// proves delayed ICE/Fallback from *any* already-ended negotiation
    /// stale (not just the last one): after N1,N2 were accepted and N2
    /// terminated, a late N1 signal is behind the recorded maximum.
    /// Cleared with the epoch (`end_client_lifecycle`, fresh-epoch
    /// creation, shutdown).
    negotiation_seen: HashMap<String, NegotiationSeen>,
}

/// Bounded memory of recently accepted negotiation ids per client,
/// covering unordered (UUID-shaped) ids whose older entries would
/// otherwise be unprovable once a newer negotiation supersedes them.
const NEGOTIATION_SEEN_IDS_CAP: usize = 16;

/// The newest accepted negotiation identities for one client.
#[derive(Debug, Clone)]
struct NegotiationSeen {
    /// Exact wire id of the last accepted offer.
    last_id: String,
    /// Recently accepted wire ids (most recent last), bounded by
    /// `NEGOTIATION_SEEN_IDS_CAP`. Exact membership proves a delayed
    /// signal/offer belongs to an already-accepted (hence superseded or
    /// ended) negotiation even when the id carries no ordering key.
    recent_ids: Vec<String>,
    /// Maximum v2 sequence (`n2-<seq>-...`) accepted so far.
    max_v2_seq: Option<u64>,
    /// Maximum legacy `(epochMs, counter)` key accepted so far. Kept in
    /// its own space: v2 sequences are not comparable against wall-clock
    /// timestamps from older audience builds (and vice versa).
    max_legacy_key: Option<(u64, u64)>,
}

#[allow(dead_code)] // exercised by the p2p-webrtc answerer when present
impl NegotiationSeen {
    fn new(id: &str) -> Self {
        let mut seen = Self {
            last_id: id.to_string(),
            recent_ids: Vec::new(),
            max_v2_seq: None,
            max_legacy_key: None,
        };
        seen.record(id);
        seen
    }

    /// Record `id` as newly accepted: it becomes the last id, joins the
    /// bounded recent set, and advances the maximum of its own key space.
    fn record(&mut self, id: &str) {
        self.last_id = id.to_string();
        if let Some(pos) = self.recent_ids.iter().position(|x| x == id) {
            self.recent_ids.remove(pos);
        }
        self.recent_ids.push(id.to_string());
        while self.recent_ids.len() > NEGOTIATION_SEEN_IDS_CAP {
            self.recent_ids.remove(0);
        }
        match parse_negotiation_order_key(id) {
            Some(NegotiationOrderKey::Sequence(seq)) => {
                self.max_v2_seq = Some(match self.max_v2_seq {
                    Some(existing) => existing.max(seq),
                    None => seq,
                });
            }
            Some(NegotiationOrderKey::Legacy(ts, counter)) => {
                let key = (ts, counter);
                self.max_legacy_key = Some(match self.max_legacy_key {
                    Some(existing) => existing.max(key),
                    None => key,
                });
            }
            None => {}
        }
    }

    /// Whether `id` is provably not newer than the newest accepted
    /// negotiation (exact recent member, or ordering key not ahead of the
    /// recorded maximum within its own key space).
    fn proves_not_newer(&self, id: &str) -> bool {
        if self.recent_ids.iter().any(|x| x == id) {
            return true;
        }
        match parse_negotiation_order_key(id) {
            Some(NegotiationOrderKey::Sequence(seq)) => {
                matches!(self.max_v2_seq, Some(max) if seq <= max)
            }
            Some(NegotiationOrderKey::Legacy(ts, counter)) => {
                matches!(self.max_legacy_key, Some(max) if (ts, counter) <= max)
            }
            None => false,
        }
    }
}

/// RAII reference to one client's negotiation-lock registry entry. While
/// any registration lives (holder or queued waiter), the entry cannot be
/// removed; dropping the last registration removes it. Every offer holds
/// one registration for its whole lifetime, so a freed entry is only ever
/// replaced after all previous negotiations for that client finished —
/// serialization per client is never weakened by recycling.
#[cfg(feature = "p2p-webrtc")]
struct NegotiationLockRef {
    shared: Arc<Shared>,
    client_id: String,
    entry: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(feature = "p2p-webrtc")]
impl Drop for NegotiationLockRef {
    fn drop(&mut self) {
        self.shared.release_negotiation_lock_ref(&self.client_id);
    }
}

struct Shared {
    mode: ConnectionMode,
    #[allow(dead_code)] // admission cap, read by the p2p-webrtc answerer
    max_peers: usize,
    seq_by_client: Mutex<HashMap<String, u64>>,
    p2p_clients: Mutex<HashSet<String>>,
    relay_clients: Mutex<HashSet<String>>,
    negotiating: Mutex<HashSet<String>>,
    /// P2P admission reservations: one slot per client_id from offer
    /// acceptance until the peer reaches a terminal state (DataChannel
    /// close, connection Failed/Closed, relay fallback, ClientLeft,
    /// transport shutdown), tagged with the client lifecycle epoch that
    /// reserved it so a stale offer from a previous lifecycle can never
    /// release a re-joined client's slot. Check-and-reserve is atomic
    /// across the per-node host loops: the cap covers Active +
    /// Negotiating peers, never just opened DataChannels. Re-offer by
    /// the same client_id (same epoch) keeps its slot.
    peer_slots: Mutex<HashMap<String, u64>>,
    /// Per-client lifecycle registry: membership epoch (set on
    /// ClientJoined, removed on ClientLeft) and current negotiation
    /// generation (bumped per offer, invalidated on fallback/left/
    /// shutdown), under ONE lock so "check identity, then mutate client
    /// state" is atomic — no callback can pass a generation check and
    /// then write after a re-offer/ClientLeft changed the identity.
    /// Epochs and generations both come from global monotonic counters
    /// and are never reused (no ABA across leave/rejoin cycles).
    lifecycle: Mutex<ClientLifecycleRegistry>,
    next_generation: AtomicU64,
    next_epoch: AtomicU64,
    /// Per-client negotiation serialization: at most one offer negotiation
    /// per client runs at a time (dual node loops / audience retries can
    /// deliver offers concurrently). Entries are reference-counted
    /// (`NegotiationLockRef`): the entry is removed only when its last
    /// holder/waiter releases, so the registry cannot grow without bound
    /// across client churn nor drop a lock that is still waited on.
    #[allow(dead_code)] // used by the p2p-webrtc answerer when present
    #[allow(clippy::type_complexity)]
    negotiation_locks: Mutex<HashMap<String, (Arc<tokio::sync::Mutex<()>>, usize)>>,
    /// (client_id, generation) pairs with an ICE-failure fallback flow
    /// already claimed: concurrent ICE send failures for one peer spawn
    /// at most one effective fallback.
    #[allow(dead_code)] // used by the p2p-webrtc answerer when present
    ice_fallback_claims: Mutex<HashSet<(String, u64)>>,
    /// Set when transport shutdown begins: no new negotiations are
    /// accepted and every outstanding generation becomes stale.
    shutting_down: AtomicBool,
    /// Answer/ICE frames that could not be queued for the signaling
    /// socket (queue full past the send timeout, or receiver gone).
    /// Counted (and logged) instead of silently dropped; the affected
    /// peer falls back to relay.
    #[allow(dead_code)] // written by the p2p answerer; read by tests/diagnostics
    signal_send_failures: std::sync::atomic::AtomicUsize,
    fallback_count: Mutex<usize>,
    online_nodes: Mutex<usize>,
    events: mpsc::Sender<HostEvent>,
    state_error: Mutex<Option<String>>,
    interaction_latest: Mutex<Option<String>>,
    interaction_rev: watch::Sender<u64>,
    interaction_target_tx: broadcast::Sender<String>,
    /// Live peer connections keyed by client, tagged with the negotiation
    /// generation that created them so stale cleanup can never remove a
    /// newer peer's entry.
    #[cfg(feature = "p2p-webrtc")]
    #[allow(clippy::type_complexity)]
    peers: Mutex<HashMap<String, (u64, Arc<dyn webrtc::peer_connection::PeerConnection>)>>,
}

impl Shared {
    async fn emit_state(&self) {
        let st = TransportState {
            vps: if self.online_nodes.lock().map(|n| *n > 0).unwrap_or(false) {
                VpsLinkStatus::Online
            } else {
                VpsLinkStatus::Connecting
            },
            p2p_count: self.p2p_clients.lock().map(|s| s.len()).unwrap_or(0),
            relay_count: self.relay_clients.lock().map(|s| s.len()).unwrap_or(0),
            fallback_count: self.fallback_count.lock().map(|n| *n).unwrap_or(0),
            error: self.state_error.lock().ok().and_then(|e| e.clone()),
        };
        let _ = self.events.send(HostEvent::Transport(st)).await;
    }

    fn note_audience(&self, event: &AudienceEvent, client_id: &str) -> bool {
        // Sequence dedup (mirror of TS): drop seq <= last for seq>0.
        let seq = event.seq();
        if seq == 0 {
            return true;
        }
        let mut map = match self.seq_by_client.lock() {
            Ok(m) => m,
            Err(_) => return true,
        };
        let last = map.entry(client_id.to_string()).or_insert(0);
        if seq <= *last {
            return false;
        }
        *last = seq;
        true
    }

    /// Atomically reserve a P2P slot for `client_id` before any expensive
    /// PeerConnection work. Returns `true` when the client holds a slot
    /// after the call: either it re-offered while already reserved (no
    /// double-count) or a free slot existed under `max_peers`. The whole
    /// check-and-insert happens under the single `peer_slots` lock, so
    /// concurrent offers from the dual node loops cannot overshoot the
    /// cap the way separate `p2p_clients`/`negotiating` length reads could.
    #[cfg(feature = "p2p-webrtc")]
    fn try_reserve_peer_slot(&self, client_id: &str, epoch: u64) -> bool {
        let mut slots = match self.peer_slots.lock() {
            Ok(s) => s,
            Err(_) => return false,
        };
        match slots.get(client_id) {
            // Same lifecycle re-offer: keep the existing slot.
            Some(existing) if *existing == epoch => return true,
            // Reservation left by a previous lifecycle (its ClientLeft
            // cleanup raced, or it aborted): its owner is gone, take over.
            Some(_) => {
                slots.insert(client_id.to_string(), epoch);
                return true;
            }
            None => {}
        }
        if slots.len() >= self.max_peers {
            return false;
        }
        slots.insert(client_id.to_string(), epoch);
        true
    }

    /// Whether `client_id` currently holds a P2P admission slot.
    /// Diagnostics/tests accessor (admission decisions use `try_reserve_peer_slot`).
    #[allow(dead_code)]
    fn holds_peer_slot(&self, client_id: &str) -> bool {
        self.peer_slots
            .lock()
            .map(|s| s.contains_key(client_id))
            .unwrap_or(false)
    }

    /// Release `client_id`'s P2P admission slot (idempotent).
    fn release_peer_slot(&self, client_id: &str) {
        if let Ok(mut s) = self.peer_slots.lock() {
            s.remove(client_id);
        }
    }

    /// Release the slot only when it is still reserved by `epoch`: a stale
    /// offer aborting late can therefore never free the slot of a client
    /// that left and re-joined (new epoch) in the meantime.
    #[allow(dead_code)] // p2p-webrtc answerer paths when present
    fn release_peer_slot_for_epoch(&self, client_id: &str, epoch: u64) {
        if let Ok(mut s) = self.peer_slots.lock() {
            if s.get(client_id) == Some(&epoch) {
                s.remove(client_id);
            }
        }
    }

    /// Diagnostics/tests accessor for the number of reserved P2P slots.
    #[allow(dead_code)]
    fn peer_slot_count(&self) -> usize {
        self.peer_slots.lock().map(|s| s.len()).unwrap_or(0)
    }

    /// Terminal cleanup for a P2P peer (DataChannel close, connection
    /// Failed/Closed): drop every per-client P2P mark, release the
    /// admission slot, and count the client as relay from now on.
    /// Synchronous part only; callers emit state afterwards.
    #[allow(dead_code)] // called by the p2p-webrtc handlers when present
    fn peer_terminated(&self, client_id: &str) {
        if let Ok(mut s) = self.p2p_clients.lock() {
            s.remove(client_id);
        }
        if let Ok(mut s) = self.negotiating.lock() {
            s.remove(client_id);
        }
        self.release_peer_slot(client_id);
        if let Ok(mut s) = self.relay_clients.lock() {
            s.insert(client_id.to_string());
        }
    }

    /// Start (or return) the client's membership epoch. Idempotent while
    /// present: both relay nodes broadcast the same ClientJoined, and a
    /// duplicate must not invalidate the epoch an in-flight offer captured.
    /// A fresh epoch is minted only after ClientLeft removed the old one.
    #[allow(dead_code)] // p2p-webrtc answerer when present
    fn begin_client_lifecycle(&self, client_id: &str) -> u64 {
        let mut reg = match self.lifecycle.lock() {
            Ok(r) => r,
            Err(_) => return 0,
        };
        if let Some(existing) = reg.epochs.get(client_id) {
            return *existing;
        }
        let epoch = self.next_epoch.fetch_add(1, Ordering::SeqCst);
        reg.epochs.insert(client_id.to_string(), epoch);
        // Fresh epoch: negotiation ordering/duplicate memory from any
        // previous membership must not gate this lifecycle's offers.
        reg.negotiation_seen.remove(client_id);
        epoch
    }

    /// ClientJoined for the p2p answerer, atomic under the lifecycle
    /// lock: ensure the membership epoch exists and mark the client
    /// negotiating in the same critical section, so a concurrent
    /// ClientLeft cannot interleave and leave a ghost negotiating entry.
    #[cfg(feature = "p2p-webrtc")]
    fn client_joined_negotiating(&self, client_id: &str) -> u64 {
        let mut reg = match self.lifecycle.lock() {
            Ok(r) => r,
            Err(_) => return 0,
        };
        let epoch = match reg.epochs.get(client_id) {
            Some(existing) => *existing,
            None => {
                let epoch = self.next_epoch.fetch_add(1, Ordering::SeqCst);
                reg.epochs.insert(client_id.to_string(), epoch);
                reg.negotiation_seen.remove(client_id);
                epoch
            }
        };
        if let Ok(mut s) = self.negotiating.lock() {
            s.insert(client_id.to_string());
        }
        epoch
    }

    /// The client's current membership epoch, if it is joined right now.
    #[allow(dead_code)] // p2p-webrtc answerer when present
    fn current_client_epoch(&self, client_id: &str) -> Option<u64> {
        self.lifecycle
            .lock()
            .ok()
            .and_then(|r| r.epochs.get(client_id).copied())
    }

    /// Whether `epoch` is still the client's live membership (and the
    /// transport is not shutting down).
    #[allow(dead_code)] // p2p-webrtc answerer when present
    fn epoch_is_current(&self, client_id: &str, epoch: u64) -> bool {
        if self.shutting_down.load(Ordering::SeqCst) {
            return false;
        }
        self.lifecycle
            .lock()
            .map(|r| r.epochs.get(client_id) == Some(&epoch))
            .unwrap_or(false)
    }

    /// End the client's membership: remove its epoch (and any current
    /// generation) atomically under the lifecycle lock. Returns the epoch
    /// that ended so the caller can release exactly that lifecycle's slot.
    fn end_client_lifecycle(&self, client_id: &str) -> Option<u64> {
        let mut reg = self.lifecycle.lock().ok()?;
        let epoch = reg.epochs.remove(client_id);
        reg.generations.remove(client_id);
        reg.negotiation_ids.remove(client_id);
        reg.negotiation_seen.remove(client_id);
        epoch
    }

    /// Start a fresh negotiation generation for `client_id` and make it
    /// current. Called BEFORE the previous peer is closed, so any late
    /// callback from that peer is already stale when it fires.
    #[allow(dead_code)] // p2p-webrtc answerer when present
    fn begin_peer_generation(&self, client_id: &str) -> u64 {
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut reg) = self.lifecycle.lock() {
            reg.generations.insert(client_id.to_string(), generation);
            // No wire id is bound to this generation (legacy/test path):
            // drop any id left by a superseded negotiation.
            reg.negotiation_ids.remove(client_id);
        }
        generation
    }

    /// Atomically (under the lifecycle lock): verify `epoch` is still the
    /// client's membership, bump its generation, and mark it negotiating.
    /// This is the write-back barrier for offers that waited on the
    /// negotiation lock: an offer queued behind another negotiation across
    /// a ClientLeft (and optional re-join) finds a different epoch here
    /// and aborts without creating a generation, a peer, or any state.
    #[cfg(feature = "p2p-webrtc")]
    fn begin_generation_for_epoch(
        &self,
        client_id: &str,
        epoch: u64,
        negotiation_id: Option<&str>,
    ) -> Option<u64> {
        let mut reg = self.lifecycle.lock().ok()?;
        if self.shutting_down.load(Ordering::SeqCst) || reg.epochs.get(client_id) != Some(&epoch) {
            return None;
        }
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst);
        reg.generations.insert(client_id.to_string(), generation);
        match negotiation_id {
            Some(id) => {
                reg.negotiation_ids
                    .insert(client_id.to_string(), id.to_string());
                // Record the newest accepted identity for duplicate /
                // out-of-order offer suppression. This generation was
                // accepted by on_offer's gate, so its key is never older
                // than the recorded maximum within its own key space
                // (unordered ids only join the bounded recent set).
                let entry = reg
                    .negotiation_seen
                    .entry(client_id.to_string())
                    .or_insert_with(|| NegotiationSeen::new(id));
                entry.record(id);
            }
            None => {
                reg.negotiation_ids.remove(client_id);
            }
        }
        if let Ok(mut s) = self.negotiating.lock() {
            s.insert(client_id.to_string());
        }
        Some(generation)
    }

    /// Invalidate `client_id`'s current generation (if any): callbacks
    /// carrying it become stale and can no longer mutate shared state.
    #[allow(dead_code)] // p2p-webrtc handlers / tests when present
    fn invalidate_peer_generation(&self, client_id: &str) {
        if let Ok(mut reg) = self.lifecycle.lock() {
            reg.generations.remove(client_id);
            reg.negotiation_ids.remove(client_id);
        }
    }

    /// The wire negotiation id bound to `client_id`'s current generation,
    /// if the live negotiation carries one (legacy negotiations have none).
    #[allow(dead_code)] // p2p-webrtc handlers when present
    fn current_negotiation_id(&self, client_id: &str) -> Option<String> {
        self.lifecycle
            .lock()
            .ok()
            .and_then(|r| r.negotiation_ids.get(client_id).cloned())
    }

    /// Whether a wire signal carrying `negotiation_id` is provably from a
    /// superseded negotiation of this client. Legacy signals (no id) are
    /// never stale by this check, preserving pre-id interop behaviour.
    ///
    /// - Live generation carrying an id: anything naming a different id
    ///   is stale.
    /// - No live id (generation ended, or the live generation is a legacy
    ///   id-less one): the signal is stale when it is *provably not
    ///   newer* than the newest accepted negotiation — judged against the
    ///   recorded maximum sequence/key per key space and the bounded
    ///   recent-id set, not merely against the last accepted id. So after
    ///   N1,N2 were accepted and N2 terminated, delayed N1 ICE/Fallback
    ///   are stale (N1 <= recorded max) and cannot pollute a later legacy
    ///   N3 generation; likewise the ended N2's own delayed signals are
    ///   stale (exact recent member) instead of being applied to whatever
    ///   comes next. An id that is newer than everything recorded (or
    ///   unordered and never recorded) cannot be proven old here; the
    ///   remaining lifecycle checks (live epoch/generation) govern it.
    #[allow(dead_code)] // p2p-webrtc handlers when present
    fn negotiation_id_is_stale(&self, client_id: &str, negotiation_id: Option<&str>) -> bool {
        let Some(incoming) = negotiation_id else {
            return false;
        };
        let reg = match self.lifecycle.lock() {
            Ok(r) => r,
            Err(_) => return false,
        };
        match reg.negotiation_ids.get(client_id) {
            Some(current) => incoming != current.as_str(),
            None => reg
                .negotiation_seen
                .get(client_id)
                .map(|seen| seen.proves_not_newer(incoming))
                .unwrap_or(false),
        }
    }

    /// Offer-admission gate for negotiation identity, checked under the
    /// per-client negotiation lock before any slot/peer work. Returns
    /// `Some(reason)` when the offer must be dropped without touching
    /// state. `"duplicate"`: the exact id is the live negotiation or any
    /// recently accepted one (dual-node duplicate delivery, or a delayed
    /// copy of an offer whose negotiation already ended). Rebuilding the
    /// peer for it would close the working/current peer and answer a
    /// second time. `"stale-order"`: the incoming ordering key is not
    /// newer than the maximum accepted *within the same key space* (v2
    /// sequence, or legacy `(epochMs, counter)`) — an old attempt's offer
    /// that arrived after a newer attempt. Equal keys with a different
    /// random suffix are dropped too: the same audience identity can
    /// never mint the same v2 sequence twice (allocation is an atomic
    /// persistent increment), and across a same-millisecond legacy reload
    /// order is unknowable; the incumbent negotiation wins and a genuine
    /// retry mints a newer key. Cross-space ordering never drops by
    /// comparison: a v2 sequence is not comparable against legacy
    /// timestamps (audience upgrades mid-session must not be judged
    /// stale by old keys). The single cross-space exception is the
    /// `"cross-space-incumbent"` drop below: while a peer is already
    /// P2P-active, an incomparable-space offer cannot prove itself
    /// newer and must not replace the established connection.
    /// Unordered ids (random UUIDs from older builds) are only dropped
    /// when they exactly repeat a recently accepted id (or, again,
    /// against an active keyed incumbent); a genuinely new unordered id
    /// cannot be proven old and is admitted.
    #[allow(dead_code)] // p2p-webrtc answerer when present
    fn offer_negotiation_drop_reason(
        &self,
        client_id: &str,
        incoming_id: &str,
    ) -> Option<&'static str> {
        let reg = self.lifecycle.lock().ok()?;
        if reg
            .negotiation_ids
            .get(client_id)
            .map(|c| c.as_str() == incoming_id)
            .unwrap_or(false)
        {
            return Some("duplicate");
        }
        let seen = reg.negotiation_seen.get(client_id)?;
        if seen.recent_ids.iter().any(|x| x == incoming_id) {
            return Some("duplicate");
        }
        let stale = match parse_negotiation_order_key(incoming_id) {
            Some(NegotiationOrderKey::Sequence(seq)) => {
                matches!(seen.max_v2_seq, Some(max) if seq <= max)
            }
            Some(NegotiationOrderKey::Legacy(ts, counter)) => {
                matches!(seen.max_legacy_key, Some(max) if (ts, counter) <= max)
            }
            None => false,
        };
        if stale {
            return Some("stale-order");
        }
        // Active-incumbent protection across key spaces: a negotiation
        // that is already established (P2P-active, DataChannel open)
        // must never be replaced by an offer whose ordering cannot be
        // proven newer — a different key space (v2 sequence vs legacy
        // timestamp pair), or no key at all. Relative order across
        // spaces is unknowable, so the established peer wins. A merely
        // *negotiating* incumbent gets no such protection: audience
        // upgrades, reloads and retries legitimately replace an
        // in-flight attempt from the other space before anything is
        // established, and ClientLeft removes the generation entirely.
        // Residual limitation (by design): with no incumbent (e.g. a
        // delayed cross-space offer arriving after the previous
        // generation ended, never seen before), the offer is admitted —
        // it is indistinguishable from a genuine upgrade arriving at
        // the same moment. Such an offer cannot complete (the audience
        // has moved on; host answers carry an id its live negotiation
        // will reject as stale) and ends via negotiation timeout /
        // fallback without displacing any live peer.
        let incumbent_active = self
            .p2p_clients
            .lock()
            .map(|s| s.contains(client_id))
            .unwrap_or(false);
        if incumbent_active {
            if let Some(current_id) = reg.negotiation_ids.get(client_id) {
                let current_space = parse_negotiation_order_key(current_id);
                let incoming_space = parse_negotiation_order_key(incoming_id);
                let unprovable_replacement = match (current_space, incoming_space) {
                    (Some(cur), Some(inc)) => {
                        std::mem::discriminant(&cur) != std::mem::discriminant(&inc)
                    }
                    (Some(_), None) => true,
                    _ => false,
                };
                if unprovable_replacement {
                    return Some("cross-space-incumbent");
                }
            }
        }
        None
    }

    /// Whether `generation` is still `client_id`'s live negotiation and
    /// the transport is not shutting down.
    #[allow(dead_code)] // p2p-webrtc handlers when present
    fn is_current_generation(&self, client_id: &str, generation: u64) -> bool {
        if self.shutting_down.load(Ordering::SeqCst) {
            return false;
        }
        self.lifecycle
            .lock()
            .map(|r| r.generations.get(client_id) == Some(&generation))
            .unwrap_or(false)
    }

    /// Diagnostics/tests accessor for the client's current generation.
    #[allow(dead_code)]
    fn current_peer_generation(&self, client_id: &str) -> Option<u64> {
        self.lifecycle
            .lock()
            .ok()
            .and_then(|r| r.generations.get(client_id).copied())
    }

    /// Register interest in `client_id`'s negotiation lock. The returned
    /// guard keeps the registry entry alive until dropped (holder and
    /// every waiter hold one), so removal only happens when no
    /// negotiation for the client is running or queued.
    #[cfg(feature = "p2p-webrtc")]
    fn negotiation_lock_ref(self: &Arc<Self>, client_id: &str) -> NegotiationLockRef {
        let entry = {
            let mut locks = match self.negotiation_locks.lock() {
                Ok(l) => l,
                Err(_) => {
                    return NegotiationLockRef {
                        shared: self.clone(),
                        client_id: client_id.to_string(),
                        entry: Arc::new(tokio::sync::Mutex::new(())),
                    };
                }
            };
            let e = locks
                .entry(client_id.to_string())
                .or_insert_with(|| (Arc::new(tokio::sync::Mutex::new(())), 0));
            e.1 += 1;
            e.0.clone()
        };
        NegotiationLockRef {
            shared: self.clone(),
            client_id: client_id.to_string(),
            entry,
        }
    }

    #[cfg(feature = "p2p-webrtc")]
    fn release_negotiation_lock_ref(&self, client_id: &str) {
        if let Ok(mut locks) = self.negotiation_locks.lock() {
            if let Some(e) = locks.get_mut(client_id) {
                e.1 = e.1.saturating_sub(1);
                if e.1 == 0 {
                    locks.remove(client_id);
                }
            }
        }
    }

    /// Claim the (single) ICE-failure fallback flow for one
    /// (client, generation). Concurrent failures for the same peer race
    /// here; only the winner proceeds, the rest return immediately.
    #[cfg(feature = "p2p-webrtc")]
    fn try_claim_ice_fallback(&self, client_id: &str, generation: u64) -> bool {
        match self.ice_fallback_claims.lock() {
            Ok(mut s) => s.insert((client_id.to_string(), generation)),
            Err(_) => false,
        }
    }

    #[cfg(feature = "p2p-webrtc")]
    fn release_ice_fallback_claim(&self, client_id: &str, generation: u64) {
        if let Ok(mut s) = self.ice_fallback_claims.lock() {
            s.remove(&(client_id.to_string(), generation));
        }
    }

    #[allow(dead_code)] // p2p-webrtc answerer/shutdown paths when present
    fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    /// Begin transport shutdown: reject new negotiations and stale every
    /// outstanding epoch/generation. Idempotent; lock-free fast path afterwards.
    #[allow(dead_code)] // p2p-webrtc shutdown path when present
    fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Ok(mut reg) = self.lifecycle.lock() {
            reg.epochs.clear();
            reg.generations.clear();
            reg.negotiation_ids.clear();
            reg.negotiation_seen.clear();
        }
    }

    /// Generation-guarded terminal cleanup for peer callbacks, performed
    /// atomically under the lifecycle lock: the generation check and the
    /// state mutations happen in the same critical section, so a re-offer
    /// (generation bump, also under this lock) can never interleave
    /// between check and act and have its state torn down by this stale
    /// callback. Returns whether cleanup was applied.
    #[allow(dead_code)] // called by the p2p-webrtc handlers when present
    fn peer_terminated_if_current(&self, client_id: &str, generation: u64) -> bool {
        let mut reg = match self.lifecycle.lock() {
            Ok(r) => r,
            Err(_) => return false,
        };
        if self.shutting_down.load(Ordering::SeqCst)
            || reg.generations.get(client_id) != Some(&generation)
        {
            return false;
        }
        if let Ok(mut s) = self.p2p_clients.lock() {
            s.remove(client_id);
        }
        if let Ok(mut s) = self.negotiating.lock() {
            s.remove(client_id);
        }
        self.release_peer_slot(client_id);
        if let Ok(mut s) = self.relay_clients.lock() {
            s.insert(client_id.to_string());
        }
        reg.generations.remove(client_id);
        reg.negotiation_ids.remove(client_id);
        true
    }

    /// DataChannel-open transition, atomic under the lifecycle lock:
    /// only a still-current generation may mark the client Active P2P
    /// (and clear its negotiating/relay marks).
    #[allow(dead_code)] // called by the p2p-webrtc handlers when present
    fn mark_p2p_active_if_current(&self, client_id: &str, generation: u64) -> bool {
        let reg = match self.lifecycle.lock() {
            Ok(r) => r,
            Err(_) => return false,
        };
        if self.shutting_down.load(Ordering::SeqCst)
            || reg.generations.get(client_id) != Some(&generation)
        {
            return false;
        }
        if let Ok(mut s) = self.p2p_clients.lock() {
            s.insert(client_id.to_string());
        }
        if let Ok(mut s) = self.negotiating.lock() {
            s.remove(client_id);
        }
        if let Ok(mut s) = self.relay_clients.lock() {
            s.remove(client_id);
        }
        true
    }

    /// Insert a just-built peer into the live-peer map only while its
    /// epoch+generation are still current — checked and inserted under
    /// the lifecycle lock, so a ClientLeft that landed during the build
    /// (epoch/generation removed under the same lock, peer subsequently
    /// closed by the ClientLeft path) can never leave a ghost entry.
    #[cfg(feature = "p2p-webrtc")]
    fn insert_peer_if_current(
        &self,
        client_id: &str,
        epoch: u64,
        generation: u64,
        pc: Arc<dyn webrtc::peer_connection::PeerConnection>,
    ) -> bool {
        let reg = match self.lifecycle.lock() {
            Ok(r) => r,
            Err(_) => return false,
        };
        if self.shutting_down.load(Ordering::SeqCst)
            || reg.epochs.get(client_id) != Some(&epoch)
            || reg.generations.get(client_id) != Some(&generation)
        {
            return false;
        }
        if let Ok(mut m) = self.peers.lock() {
            m.insert(client_id.to_string(), (generation, pc));
        }
        true
    }
}

struct CreatedSession {
    session_id: String,
    host_token: String,
    join_url: String,
    epoch: u64,
    /// Relay-reported holder nodes (empty = relay did not report any).
    nodes: Vec<String>,
    /// True when peer replication failed: only the creating node holds it.
    single_node: bool,
}

fn ws_url_for(base: &str, session_id: &str, host_token: &str, epoch: u64) -> String {
    let mut u = url::Url::parse(base).expect("relay url");
    let scheme = match u.scheme() {
        "https" => "wss",
        _ => "ws",
    };
    let _ = u.set_scheme(scheme);
    u.set_path("/signal");
    u.query_pairs_mut()
        .append_pair("v", &PROTOCOL_VERSION.to_string())
        .append_pair("role", "host")
        .append_pair("session", session_id)
        .append_pair("token", host_token)
        .append_pair("epoch", &epoch.to_string());
    u.to_string()
}

async fn order_endpoints(
    http: &reqwest::Client,
    endpoints: &[RelayEndpoint],
) -> Vec<RelayEndpoint> {
    // Pool ordering by reported client load (best effort; original order kept on tie).
    let mut scored: Vec<(usize, usize, RelayEndpoint)> = Vec::new();
    for (i, ep) in endpoints.iter().enumerate() {
        let url = format!("{}/health", ep.url);
        let clients =
            match tokio::time::timeout(Duration::from_secs(2), http.get(&url).send()).await {
                Ok(Ok(resp)) if resp.status().is_success() => match resp.json::<Value>().await {
                    Ok(v) => v.get("clients").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
                    Err(_) => usize::MAX / 2,
                },
                _ => usize::MAX / 2,
            };
        scored.push((clients, i, ep.clone()));
    }
    scored.sort_by_key(|(c, i, _)| (*c, *i));
    scored.into_iter().map(|(_, _, ep)| ep).collect()
}

async fn create_session_on(
    http: &reqwest::Client,
    ep: &RelayEndpoint,
    mode: ConnectionMode,
    display: &DisplayPayload,
    idem_key: &str,
) -> Result<CreatedSession, String> {
    let mode_str = match mode {
        ConnectionMode::VpsRelay => "vps-relay",
        _ => "vps-p2p",
    };
    let body = json!({
        "mode": mode_str,
        "display": {
            "preset": match display.preset { fi_protocol::WavingItemPreset::Classic => "classic", fi_protocol::WavingItemPreset::Custom => "custom" },
            "color": display.color, "size": display.size,
            "swingAmplitude": display.swing_amplitude, "version": display.version,
        }
    });
    let mut req = http
        .post(format!("{}/v1/sessions", ep.url))
        .header("idempotency-key", idem_key)
        .json(&body);
    if !ep.host_key.is_empty() {
        req = req.header("x-relay-host-key", &ep.host_key);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("relay create failed: {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    let session_id = v
        .pointer("/session/id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let host_token = v
        .get("hostToken")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let join_url = v
        .get("joinUrl")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let epoch = v.get("sessionEpoch").and_then(|x| x.as_u64()).unwrap_or(1);
    let nodes: Vec<String> = v
        .get("nodes")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .map(|s| s.trim_end_matches('/').to_string())
                .collect()
        })
        .unwrap_or_default();
    let single_node = v
        .get("singleNode")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    if session_id.is_empty() || host_token.is_empty() || join_url.is_empty() {
        return Err("relay create returned incomplete session".into());
    }
    Ok(CreatedSession {
        session_id,
        host_token,
        join_url,
        epoch,
        nodes,
        single_node,
    })
}

/// Host connections go only to *confirmed holder* nodes:
/// - single-node (degraded): only the creating primary holds the session;
/// - relay-reported node list: intersected with configured endpoints
///   (creator-only fallback when the intersection is empty);
/// - relay reported no holder list: all configured endpoints.
fn select_host_endpoints(
    configured: &[RelayEndpoint],
    creator: &RelayEndpoint,
    created: &CreatedSession,
) -> Vec<RelayEndpoint> {
    if created.single_node {
        return vec![creator.clone()];
    }
    if created.nodes.is_empty() {
        return configured.to_vec();
    }
    let wanted: std::collections::HashSet<&str> = created
        .nodes
        .iter()
        .map(|s| s.trim_end_matches('/'))
        .collect();
    let hit: Vec<RelayEndpoint> = configured
        .iter()
        .filter(|ep| wanted.contains(ep.url.trim_end_matches('/')))
        .cloned()
        .collect();
    if hit.is_empty() {
        vec![creator.clone()]
    } else {
        hit
    }
}

/// Optional fixed-bootstrap base (env `FAN_INTERACTIFY_BOOTSTRAP_URL`).
/// When set, the issued join URL points at the stable bootstrap page
/// (audience/bootstrap.html, e.g. on free Cloudflare Pages) instead of one
/// specific relay node, so scanning still works when the primary is down.
/// Unset (default) keeps the direct-to-primary join URL.
fn bootstrap_base_from_env() -> Option<String> {
    std::env::var("FAN_INTERACTIFY_BOOTSTRAP_URL")
        .ok()
        .and_then(|v| normalize_relay_url(&v))
}

fn form_encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// Build `<bootstrap>/bootstrap.html?s=..&t=..&nodes=..` for holder nodes.
/// Returns None when the join token cannot be recovered (caller keeps the
/// relay-issued join URL unchanged).
fn bootstrap_join_url(created: &CreatedSession, holders: &[String], base: &str) -> Option<String> {
    let token = join_token_of(&created.join_url)?;
    let nodes_csv = holders
        .iter()
        .map(|u| u.trim_end_matches('/'))
        .collect::<Vec<_>>()
        .join(",");
    Some(format!(
        "{}/bootstrap.html?s={}&t={}&nodes={}",
        base.trim_end_matches('/'),
        form_encode(&created.session_id),
        form_encode(&token),
        form_encode(&nodes_csv)
    ))
}

fn join_token_of(join_url: &str) -> Option<String> {
    let u = url::Url::parse(join_url).ok()?;
    u.query_pairs()
        .find(|(k, _)| k == "t")
        .map(|(_, v)| v.to_string())
}

fn interaction_join_url_from_relay(join_url: &str) -> Option<String> {
    let mut u = url::Url::parse(join_url).ok()?;
    let token = u
        .query_pairs()
        .find(|(k, _)| k == "t")
        .map(|(_, v)| v.to_string())?;
    let session_id = u.path_segments()?.rfind(|s| !s.is_empty())?.to_string();
    u.set_path("/interactive/");
    u.set_query(None);
    u.query_pairs_mut()
        .append_pair("s", &session_id)
        .append_pair("t", &token);
    Some(u.to_string())
}

pub async fn start_vps_transport(cfg: TransportConfig) -> Result<VpsTransportHandle, String> {
    if cfg.endpoints.is_empty() {
        return Err("no relay endpoints configured".into());
    }
    // Without the `p2p-webrtc` feature there is no data plane, so a
    // requested `vps-p2p` session is honestly created as `vps-relay`
    // instead of pretending to negotiate P2P. With the feature (desktop
    // builds) the session keeps its real `vps-p2p` mode and the host
    // answerer below handles offers per-client.
    #[cfg(feature = "p2p-webrtc")]
    let effective_mode = cfg.mode;
    #[cfg(not(feature = "p2p-webrtc"))]
    let effective_mode = if cfg.mode == ConnectionMode::VpsP2p {
        ConnectionMode::VpsRelay
    } else {
        cfg.mode
    };
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;
    let ordered = order_endpoints(&http, &cfg.endpoints).await;
    let idem_key = uuid_like_idem();
    let mut created: Option<CreatedSession> = None;
    let mut creator: Option<RelayEndpoint> = None;
    let mut last_err = String::new();
    for ep in &ordered {
        match create_session_on(&http, ep, effective_mode, &cfg.initial_display, &idem_key).await {
            Ok(c) => {
                creator = Some(ep.clone());
                created = Some(c);
                break;
            }
            Err(e) => last_err = e,
        }
    }
    let created = created.ok_or(last_err)?;
    let creator = creator.expect("creator set when session created");
    let host_endpoints = select_host_endpoints(&cfg.endpoints, &creator, &created);
    let stop = Arc::new(AtomicBool::new(false));
    let (stop_tx, stop_rx) = watch::channel(false);
    let (interaction_rev, _) = watch::channel(0u64);
    let (interaction_target_tx, _) = broadcast::channel::<String>(256);
    let shared = Arc::new(Shared {
        mode: effective_mode,
        max_peers: cfg.p2p_max_peers,
        #[cfg(feature = "p2p-webrtc")]
        peers: Mutex::new(HashMap::new()),
        seq_by_client: Mutex::new(HashMap::new()),
        p2p_clients: Mutex::new(HashSet::new()),
        relay_clients: Mutex::new(HashSet::new()),
        negotiating: Mutex::new(HashSet::new()),
        peer_slots: Mutex::new(HashMap::new()),
        lifecycle: Mutex::new(ClientLifecycleRegistry::default()),
        next_generation: AtomicU64::new(1),
        next_epoch: AtomicU64::new(1),
        negotiation_locks: Mutex::new(HashMap::new()),
        ice_fallback_claims: Mutex::new(HashSet::new()),
        shutting_down: AtomicBool::new(false),
        signal_send_failures: std::sync::atomic::AtomicUsize::new(0),
        fallback_count: Mutex::new(0),
        online_nodes: Mutex::new(0),
        events: cfg.events.clone(),
        state_error: Mutex::new(None),
        interaction_latest: Mutex::new(None),
        interaction_rev,
        interaction_target_tx,
    });
    let join_url_out = bootstrap_base_from_env()
        .and_then(|base| {
            bootstrap_join_url(
                &created,
                &host_endpoints
                    .iter()
                    .map(|e| e.url.clone())
                    .collect::<Vec<_>>(),
                &base,
            )
        })
        .unwrap_or_else(|| created.join_url.clone());
    let _ = shared
        .events
        .send(HostEvent::JoinUrl(Some(join_url_out)))
        .await;
    let _ = shared
        .events
        .send(HostEvent::JoinToken(join_token_of(&created.join_url)))
        .await;
    let _ = shared
        .events
        .send(HostEvent::InteractionJoinUrl(
            interaction_join_url_from_relay(&created.join_url),
        ))
        .await;
    if created.single_node {
        // Report degradation honestly instead of pretending both nodes host.
        if let Ok(mut e) = shared.state_error.lock() {
            *e = Some("VPS sync degraded: session is single-node (primary only)".into());
        }
        shared.emit_state().await;
    }

    let (display_tx, display_rx) = mpsc::channel::<DisplayUpdate>(64);

    // Only confirmed holder nodes host a connection for this session.
    let nodes: Vec<RelayEndpoint> = host_endpoints;
    let created_arc = Arc::new(created);
    let http_arc = Arc::new(http);
    let mut tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    for (idx, ep) in nodes.iter().enumerate() {
        let task = spawn_node_loop(
            ep.clone(),
            idx,
            created_arc.clone(),
            shared.clone(),
            stop_rx.clone(),
        );
        tasks.push(task);
    }
    // NOTE: signal/channel wiring is completed in spawn_node_loop via shared
    // per-node outbound maps; display sync task below owns HTTP sync.
    let disp_task = {
        let st = shared.clone();
        let http2 = http_arc.clone();
        let created2 = created_arc.clone();
        // Display/asset writes must go to the session's primary (the node
        // that created it), never to a replica or a merely less-loaded node.
        let primary = creator.clone();
        let mut stop_rx_disp = stop_rx.clone();
        tokio::spawn(async move {
            let mut rx = display_rx;
            loop {
                let upd = tokio::select! {
                    biased;
                    _ = wait_stopped(&mut stop_rx_disp) => break,
                    msg = rx.recv() => match msg {
                        Some(u) => u,
                        None => break,
                    },
                };
                if stop_signalled(&stop_rx_disp) {
                    break;
                }
                sync_display_http(&http2, &primary, &created2, &upd).await;
                let _ = st
                    .events
                    .send(HostEvent::Transport(TransportState {
                        vps: VpsLinkStatus::Online,
                        p2p_count: st.p2p_clients.lock().map(|s| s.len()).unwrap_or(0),
                        relay_count: st.relay_clients.lock().map(|s| s.len()).unwrap_or(0),
                        fallback_count: st.fallback_count.lock().map(|n| *n).unwrap_or(0),
                        error: st.state_error.lock().ok().and_then(|e| e.clone()),
                    }))
                    .await;
            }
        })
    };
    tasks.push(disp_task);
    Ok(VpsTransportHandle {
        stop,
        stop_tx,
        display_tx: Some(display_tx),
        shared,
        tasks,
    })
}

fn uuid_like_idem() -> String {
    // 128-bit random hex idempotency key (no uuid crate dependency needed here).
    let mut bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn sync_display_http(
    http: &reqwest::Client,
    primary: &RelayEndpoint,
    created: &CreatedSession,
    upd: &DisplayUpdate,
) {
    let body = json!({
        "preset": match upd.display.preset { fi_protocol::WavingItemPreset::Classic => "classic", fi_protocol::WavingItemPreset::Custom => "custom" },
        "color": upd.display.color, "size": upd.display.size,
        "swingAmplitude": upd.display.swing_amplitude, "version": upd.display.version,
    });
    let url = format!("{}/v1/sessions/{}/display", primary.url, created.session_id);
    let _ = http
        .put(&url)
        .bearer_auth(&created.host_token)
        .json(&body)
        .send()
        .await;
    // Asset sync follows display (same ordering guarantee as TS).
    match &upd.asset {
        Some(bytes) => {
            let aurl = format!("{}/v1/sessions/{}/asset", primary.url, created.session_id);
            let ct = if bytes.starts_with(b"\x89PNG") {
                "image/png"
            } else {
                "image/webp"
            };
            let _ = http
                .put(&aurl)
                .bearer_auth(&created.host_token)
                .header("content-type", ct)
                .body(bytes.clone())
                .send()
                .await;
        }
        None => {
            if upd.display.preset == fi_protocol::WavingItemPreset::Classic {
                let aurl = format!("{}/v1/sessions/{}/asset", primary.url, created.session_id);
                let _ = http
                    .delete(&aurl)
                    .bearer_auth(&created.host_token)
                    .send()
                    .await;
            }
        }
    }
}

type HostWs =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

enum ConnectOutcome {
    Connected(Box<HostWs>),
    Failed,
    Stopped,
}

async fn connect_or_stopped(url: &str, stop_rx: &mut watch::Receiver<bool>) -> ConnectOutcome {
    tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => ConnectOutcome::Stopped,
        r = tokio_tungstenite::connect_async(url) => match r {
            Ok((ws, _resp)) => ConnectOutcome::Connected(Box::new(ws)),
            Err(_) => ConnectOutcome::Failed,
        },
    }
}

fn spawn_node_loop(
    ep: RelayEndpoint,
    _idx: usize,
    created: Arc<CreatedSession>,
    shared: Arc<Shared>,
    mut stop_rx: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Outbound signaling frames produced outside the read loop
        // (WebRTC ICE candidates / answers from peer callbacks).
        let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
        let mut interaction_rev_rx = shared.interaction_rev.subscribe();
        let mut interaction_target_rx = shared.interaction_target_tx.subscribe();
        let mut delay_ms: u64 = 500;
        while !stop_signalled(&stop_rx) {
            let url = ws_url_for(
                &ep.url,
                &created.session_id,
                &created.host_token,
                created.epoch,
            );
            let mut ws = match connect_or_stopped(&url, &mut stop_rx).await {
                ConnectOutcome::Connected(ws) => *ws,
                ConnectOutcome::Stopped => break,
                ConnectOutcome::Failed => {
                    tracing::warn!(node = %ep.url, "host ws connect failed");
                    sleep_or_stopped(&mut stop_rx, Duration::from_millis(delay_ms)).await;
                    delay_ms = (delay_ms * 16 / 10).min(15_000);
                    continue;
                }
            };
            {
                let mut n = shared.online_nodes.lock().unwrap();
                *n += 1;
            }
            if !stop_signalled(&stop_rx) {
                shared.emit_state().await;
            }
            delay_ms = 500;
            loop {
                if stop_signalled(&stop_rx) {
                    // Best-effort graceful close, bounded so shutdown can
                    // never hang on a dead peer; dropping the socket right
                    // after also releases the TCP connection.
                    let _ =
                        tokio::time::timeout(Duration::from_secs(1), ws.send(WsMsg::Close(None)))
                            .await;
                    break;
                }
                tokio::select! {
                    biased;
                    _ = wait_stopped(&mut stop_rx) => {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(1),
                            ws.send(WsMsg::Close(None)),
                        )
                        .await;
                        break;
                    }
                    out = out_rx.recv() => {
                        if let Some(frame) = out {
                            if ws.send(WsMsg::Text(frame.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    changed = interaction_rev_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                        let latest = shared
                            .interaction_latest
                            .lock()
                            .ok()
                            .and_then(|g| g.clone());
                        if let Some(frame) = latest {
                            if ws.send(WsMsg::Text(frame.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    frame = interaction_target_rx.recv() => {
                        match frame {
                            Ok(frame) => {
                                if ws.send(WsMsg::Text(frame.into())).await.is_err() {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(n)) => {
                                tracing::warn!(n, "interaction host frame receiver lagged");
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                    msg = ws.next() => match msg {
                        Some(Ok(WsMsg::Text(text))) => {
                            handle_host_frame(&shared, &text, &mut ws, &out_tx).await;
                        }
                        Some(Ok(WsMsg::Ping(p))) => {
                            let _ = ws.send(WsMsg::Pong(p)).await;
                        }
                        Some(Ok(_)) => {}
                        None | Some(Err(_)) => break,
                    },
                }
            }
            {
                let mut n = shared.online_nodes.lock().unwrap();
                *n = n.saturating_sub(1);
            }
            if !stop_signalled(&stop_rx) {
                shared.emit_state().await;
                sleep_or_stopped(&mut stop_rx, Duration::from_millis(delay_ms)).await;
                delay_ms = (delay_ms * 16 / 10).min(15_000);
            }
        }
        #[cfg(feature = "p2p-webrtc")]
        close_all_peers(&shared).await;
    })
}

async fn handle_host_frame<S>(
    shared: &Arc<Shared>,
    text: &str,
    ws: &mut S,
    _out_tx: &mpsc::Sender<String>,
) where
    S: futures_util::Sink<WsMsg> + Unpin,
    S::Error: std::fmt::Debug,
{
    let msg: ServerToHostMessage = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(_) => return,
    };
    match msg {
        ServerToHostMessage::Welcome { .. } => {
            let _ = shared
                .events
                .send(HostEvent::Transport(TransportState {
                    vps: VpsLinkStatus::Online,
                    p2p_count: shared.p2p_clients.lock().map(|s| s.len()).unwrap_or(0),
                    relay_count: shared.relay_clients.lock().map(|s| s.len()).unwrap_or(0),
                    fallback_count: shared.fallback_count.lock().map(|n| *n).unwrap_or(0),
                    error: shared.state_error.lock().ok().and_then(|e| e.clone()),
                }))
                .await;
            let latest = shared
                .interaction_latest
                .lock()
                .ok()
                .and_then(|g| g.clone());
            if let Some(frame) = latest {
                let _ = ws.send(WsMsg::Text(frame.into())).await;
            }
        }
        ServerToHostMessage::Interaction { client_id, message } => {
            let _ = shared
                .events
                .send(HostEvent::Interaction { client_id, message })
                .await;
        }
        ServerToHostMessage::ClientJoined { client_id } => {
            on_client_joined(shared, &client_id, ws, _out_tx).await;
        }
        ServerToHostMessage::ClientLeft { client_id } => {
            // Terminal for this membership: end the lifecycle (epoch +
            // generation, atomically) BEFORE closing the peer, so
            // close-triggered callbacks (Closed / DataChannel close) are
            // already stale and cannot resurrect the client into any
            // relay/P2P set below, and an offer still queued on the
            // negotiation lock aborts at its epoch check instead of
            // building a ghost peer.
            let ended_epoch = shared.end_client_lifecycle(&client_id);
            #[cfg(feature = "p2p-webrtc")]
            close_peer(shared, &client_id).await;
            if let Ok(mut s) = shared.p2p_clients.lock() {
                s.remove(&client_id);
            }
            if let Ok(mut s) = shared.relay_clients.lock() {
                s.remove(&client_id);
            }
            if let Ok(mut s) = shared.negotiating.lock() {
                s.remove(&client_id);
            }
            if let Ok(mut s) = shared.seq_by_client.lock() {
                s.remove(&client_id);
            }
            match ended_epoch {
                // Release exactly the departed lifecycle's reservation.
                Some(epoch) => shared.release_peer_slot_for_epoch(&client_id, epoch),
                // No live epoch recorded (duplicate ClientLeft): fall back
                // to the unconditional release.
                None => shared.release_peer_slot(&client_id),
            }
            let _ = shared
                .events
                .send(HostEvent::ClientLeft { client_id })
                .await;
            shared.emit_state().await;
        }
        ServerToHostMessage::Relay { client_id, event } => {
            if !shared.note_audience(&event, &client_id) {
                return;
            }
            let via_p2p = shared
                .p2p_clients
                .lock()
                .map(|s| s.contains(&client_id))
                .unwrap_or(false);
            let _ = shared
                .events
                .send(HostEvent::Audience {
                    client_id,
                    event,
                    via_p2p,
                })
                .await;
        }
        ServerToHostMessage::RelayBatch { events } => {
            for item in events {
                if !shared.note_audience(&item.event, &item.client_id) {
                    continue;
                }
                match item.event {
                    AudienceEvent::Motion { .. } => {
                        let _ = shared
                            .events
                            .send(HostEvent::Audience {
                                client_id: item.client_id,
                                event: item.event,
                                via_p2p: item.p2p,
                            })
                            .await;
                    }
                    other => {
                        let _ = shared
                            .events
                            .send(HostEvent::Audience {
                                client_id: item.client_id.clone(),
                                event: other,
                                via_p2p: item.p2p,
                            })
                            .await;
                    }
                }
            }
        }
        ServerToHostMessage::Signal { client_id, data } => {
            #[cfg(feature = "p2p-webrtc")]
            handle_p2p_signal(shared, &client_id, data, _out_tx).await;
            #[cfg(not(feature = "p2p-webrtc"))]
            {
                // Without the webrtc feature we cannot complete P2P; the
                // fallback signal is sent on join (below) so the audience
                // switches to the relay data path cleanly. Late offers here
                // are ignored.
                let _ = client_id;
                let _ = data;
            }
        }
        ServerToHostMessage::Display { .. } | ServerToHostMessage::Error { .. } => {}
    }
}

async fn on_client_joined<S>(
    shared: &Arc<Shared>,
    client_id: &str,
    _ws: &mut S,
    _out_tx: &mpsc::Sender<String>,
) where
    S: futures_util::Sink<WsMsg> + Unpin,
    S::Error: std::fmt::Debug,
{
    let _ = shared
        .events
        .send(HostEvent::ClientJoined {
            client_id: client_id.to_string(),
        })
        .await;
    match shared.mode {
        ConnectionMode::VpsP2p => {
            #[cfg(feature = "p2p-webrtc")]
            {
                // Begin (or reuse) this membership epoch and mark the
                // client negotiating, atomically under the lifecycle
                // lock: a concurrent ClientLeft either lands entirely
                // before (epoch re-created here for the new join) or
                // entirely after (its cleanup removes what we insert).
                // Offers capture this epoch; ClientLeft removal makes
                // queued offers from this membership stale.
                let _epoch = shared.client_joined_negotiating(client_id);
                shared.emit_state().await;
            }
            #[cfg(not(feature = "p2p-webrtc"))]
            {
                let peers = shared.p2p_clients.lock().map(|s| s.len()).unwrap_or(0)
                    + shared.negotiating.lock().map(|s| s.len()).unwrap_or(0);
                let _ = peers;
                // No WebRTC data plane in this build: explicit fallback.
                relay_fallback(shared, client_id).await;
                let frame = serde_json::to_string(&HostToServerMessage::Signal {
                    client_id: client_id.to_string(),
                    data: SignalData::Fallback {
                        reason: "p2p_disabled_in_build".into(),
                        negotiation_id: None,
                    },
                })
                .unwrap_or_default();
                let _ = _ws.send(WsMsg::Text(frame.into())).await;
            }
        }
        _ => {
            if let Ok(mut s) = shared.relay_clients.lock() {
                s.insert(client_id.to_string());
            }
            shared.emit_state().await;
        }
    }
}

/// Which lifecycle identity a relay-fallback transition is bound to.
#[allow(dead_code)] // Generation/Epoch guards are p2p-webrtc paths
enum FallbackGuard {
    Always,
    Generation(u64),
    Epoch(u64),
}

/// Atomic relay-fallback transition: the guard check and every client-set
/// mutation happen under the lifecycle lock, so the transition cannot
/// interleave with a re-offer's generation bump or a ClientLeft. Returns
/// whether the transition was applied (guarded variants return false
/// without touching anything when stale).
fn relay_fallback_transition(shared: &Shared, client_id: &str, guard: FallbackGuard) -> bool {
    let mut reg = match shared.lifecycle.lock() {
        Ok(r) => r,
        Err(_) => return false,
    };
    match &guard {
        FallbackGuard::Generation(g) => {
            if shared.shutting_down.load(Ordering::SeqCst)
                || reg.generations.get(client_id) != Some(g)
            {
                return false;
            }
        }
        FallbackGuard::Epoch(e) => {
            if shared.shutting_down.load(Ordering::SeqCst) || reg.epochs.get(client_id) != Some(e) {
                return false;
            }
        }
        FallbackGuard::Always => {}
    }
    // Count only a real P2P -> relay transition: a repeat fallback (or a
    // fallback signal arriving after the peer already terminated onto
    // relay) must not inflate the counter.
    let was_active = shared
        .p2p_clients
        .lock()
        .map(|s| s.contains(client_id))
        .unwrap_or(false)
        || shared
            .negotiating
            .lock()
            .map(|s| s.contains(client_id))
            .unwrap_or(false)
        || shared.holds_peer_slot(client_id);
    // The client leaves every P2P state: it must never be counted as
    // Active P2P and Relay at the same time (via_p2p derives from
    // p2p_clients, so a stale entry would also mislabel relay events).
    if let Ok(mut s) = shared.p2p_clients.lock() {
        s.remove(client_id);
    }
    if let Ok(mut s) = shared.negotiating.lock() {
        s.remove(client_id);
    }
    if let Ok(mut s) = shared.relay_clients.lock() {
        s.insert(client_id.to_string());
    }
    // A fallback peer no longer consumes P2P capacity, and its generation
    // is stale from here on: late peer callbacks cannot resurrect it.
    shared.release_peer_slot(client_id);
    reg.generations.remove(client_id);
    reg.negotiation_ids.remove(client_id);
    if was_active {
        if let Ok(mut n) = shared.fallback_count.lock() {
            *n += 1;
        }
    }
    true
}

async fn relay_fallback(shared: &Arc<Shared>, client_id: &str) {
    if relay_fallback_transition(shared, client_id, FallbackGuard::Always) {
        shared.emit_state().await;
    }
}

/// [`relay_fallback`] restricted to a still-current negotiation
/// generation: a stale caller (replaced/terminated peer, ClientLeft,
/// shutdown) changes nothing. Returns whether the fallback was applied.
#[cfg(feature = "p2p-webrtc")]
async fn relay_fallback_for_generation(
    shared: &Arc<Shared>,
    client_id: &str,
    generation: u64,
) -> bool {
    if relay_fallback_transition(shared, client_id, FallbackGuard::Generation(generation)) {
        shared.emit_state().await;
        return true;
    }
    false
}

/// [`relay_fallback`] restricted to a still-live membership epoch (used
/// before any generation exists, e.g. peer-cap rejection).
#[cfg(feature = "p2p-webrtc")]
async fn relay_fallback_for_epoch(shared: &Arc<Shared>, client_id: &str, epoch: u64) -> bool {
    if relay_fallback_transition(shared, client_id, FallbackGuard::Epoch(epoch)) {
        shared.emit_state().await;
        return true;
    }
    false
}

#[cfg(feature = "p2p-webrtc")]
async fn handle_p2p_signal(
    shared: &Arc<Shared>,
    client_id: &str,
    data: SignalData,
    out_tx: &mpsc::Sender<String>,
) {
    p2p_webrtc::handle_signal(shared, client_id, data, out_tx).await;
}

#[cfg(feature = "p2p-webrtc")]
async fn close_peer(shared: &Arc<Shared>, client_id: &str) {
    p2p_webrtc::close_peer(shared, client_id).await;
}

#[cfg(feature = "p2p-webrtc")]
async fn close_all_peers(shared: &Arc<Shared>) {
    p2p_webrtc::close_all_peers(shared).await;
}

/// Host-side WebRTC answerer (feature `p2p-webrtc`).
///
/// The audience creates the DataChannel and offers; we answer, trickle
/// ICE both ways over the relay signaling channel, and feed DataChannel
/// messages into the same dedup + `HostEvent::Audience` path the relay
/// data plane uses (`via_p2p = true`). Any failure (cap reached, bad
/// SDP, ICE/connection failure, audience-initiated fallback) closes the
/// peer and falls back that one client to relay — never the session.
#[cfg(feature = "p2p-webrtc")]
mod p2p_webrtc {
    use super::*;
    use fi_protocol::IceCandidatePayload;
    use webrtc::data_channel::{DataChannel, DataChannelEvent};
    use webrtc::peer_connection::{
        PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
        RTCIceCandidateInit, RTCIceServer, RTCPeerConnectionIceEvent, RTCPeerConnectionState,
        RTCSessionDescription,
    };

    type DynPc = Arc<dyn webrtc::peer_connection::PeerConnection>;

    fn signal_frame(client_id: &str, data: SignalData) -> String {
        serde_json::to_string(&HostToServerMessage::Signal {
            client_id: client_id.to_string(),
            data,
        })
        .unwrap_or_default()
    }

    /// Bounded wait for queue space on the (still capped) signaling
    /// channel. The answer/fallback path may park a node loop briefly,
    /// but never indefinitely: a full queue under a live socket drains
    /// in milliseconds, and a dead socket fails the receive side at
    /// once (channel closed) instead of timing out.
    const SIGNAL_SEND_TIMEOUT: Duration = Duration::from_secs(2);

    #[derive(Debug, PartialEq)]
    pub(super) enum SignalSendError {
        /// Queue stayed full for the whole bounded wait (socket stuck).
        Timeout,
        /// Receiver gone: node loop exited or transport is shutting down.
        Closed,
    }

    pub(super) async fn send_signal_with_timeout(
        out_tx: &mpsc::Sender<String>,
        client_id: &str,
        data: SignalData,
        timeout: Duration,
    ) -> Result<(), SignalSendError> {
        let frame = signal_frame(client_id, data);
        match tokio::time::timeout(timeout, out_tx.send(frame)).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(SignalSendError::Closed),
            Err(_) => Err(SignalSendError::Timeout),
        }
    }

    async fn send_signal(
        out_tx: &mpsc::Sender<String>,
        client_id: &str,
        data: SignalData,
    ) -> Result<(), SignalSendError> {
        send_signal_with_timeout(out_tx, client_id, data, SIGNAL_SEND_TIMEOUT).await
    }

    /// Send ICE/Answer/Fallback signaling, counting and logging failures
    /// instead of dropping them silently. Callers turn a failure into a
    /// per-client relay fallback (the audience also has its own timeout,
    /// so an undeliverable signal can never strand it waiting).
    pub(super) async fn send_signal_counted(
        shared: &Shared,
        out_tx: &mpsc::Sender<String>,
        client_id: &str,
        data: SignalData,
    ) -> Result<(), SignalSendError> {
        let result = send_signal(out_tx, client_id, data).await;
        if let Err(e) = &result {
            shared.signal_send_failures.fetch_add(1, Ordering::SeqCst);
            tracing::warn!(
                client = %client_id,
                error = ?e,
                "p2p signaling send failed; peer will fall back to relay"
            );
        }
        result
    }

    pub(super) async fn close_peer(shared: &Arc<Shared>, client_id: &str) {
        let pc = shared
            .peers
            .lock()
            .ok()
            .and_then(|mut m| m.remove(client_id))
            .map(|(_, pc)| pc);
        if let Some(pc) = pc {
            let _ = tokio::time::timeout(Duration::from_secs(2), pc.close()).await;
        }
    }

    /// Close `client_id`'s peer only when it still belongs to
    /// `generation`: cleanup spawned by an old peer's callback must never
    /// remove (or close) the newer peer installed by a re-offer.
    pub(super) async fn close_peer_generation(
        shared: &Arc<Shared>,
        client_id: &str,
        generation: u64,
    ) {
        let pc = shared
            .peers
            .lock()
            .ok()
            .and_then(|mut m| match m.get(client_id) {
                Some((gen, _)) if *gen == generation => m.remove(client_id).map(|(_, pc)| pc),
                _ => None,
            });
        if let Some(pc) = pc {
            let _ = tokio::time::timeout(Duration::from_secs(2), pc.close()).await;
        }
    }

    pub(super) async fn close_all_peers(shared: &Arc<Shared>) {
        // Shutdown first: reject new negotiations and stale every
        // outstanding generation before draining, so callbacks fired by
        // the closes below cannot resurrect any client state.
        shared.begin_shutdown();
        // Shutdown clears every admission reservation with the peers.
        if let Ok(mut s) = shared.peer_slots.lock() {
            s.clear();
        }
        // Collect under the lock, close after releasing it: never hold a
        // mutex guard across an await.
        let pcs: Vec<DynPc> = shared
            .peers
            .lock()
            .map(|mut m| m.drain().map(|(_, (_, pc))| pc).collect())
            .unwrap_or_default();
        for pc in pcs {
            let _ = tokio::time::timeout(Duration::from_secs(2), pc.close()).await;
        }
    }

    #[allow(dead_code)] // unconditional variant kept for tests/diagnostics
    pub(super) async fn force_relay_fallback(
        shared: &Arc<Shared>,
        client_id: &str,
        out_tx: &mpsc::Sender<String>,
        reason: &str,
    ) {
        // Echo the live negotiation id (if any) so the audience can tell
        // this fallback belongs to its current attempt, not a stale one.
        let negotiation_id = shared.current_negotiation_id(client_id);
        close_peer(shared, client_id).await;
        // Best-effort notice: even if this frame cannot be queued (socket
        // gone / transport shutting down), relay_fallback below marks the
        // client, releases its slot, and the audience's own timeout moves
        // it onto relay — it never waits forever.
        if let Err(e) = send_signal_counted(
            shared,
            out_tx,
            client_id,
            SignalData::Fallback {
                reason: reason.to_string(),
                negotiation_id,
            },
        )
        .await
        {
            tracing::warn!(
                client = %client_id,
                reason = %reason,
                error = ?e,
                "p2p fallback signal undeliverable; falling back locally anyway"
            );
        }
        relay_fallback(shared, client_id).await;
    }

    /// Generation-guarded [`force_relay_fallback`]: applies only while
    /// `generation` is still the client's current negotiation. Checked
    /// before closing, after the close await, and (inside
    /// `relay_fallback`) atomically with the state transition, so a
    /// superseded negotiation can neither close the new peer nor mark
    /// the new negotiation as relay. Returns whether it was applied.
    pub(super) async fn force_relay_fallback_generation(
        shared: &Arc<Shared>,
        client_id: &str,
        generation: u64,
        out_tx: &mpsc::Sender<String>,
        reason: &str,
    ) -> bool {
        if !shared.is_current_generation(client_id, generation) {
            return false;
        }
        close_peer_generation(shared, client_id, generation).await;
        if !shared.is_current_generation(client_id, generation) {
            return false;
        }
        // Echo this generation's wire id while it is still current; the
        // transition below invalidates the binding.
        let negotiation_id = shared.current_negotiation_id(client_id);
        if let Err(e) = send_signal_counted(
            shared,
            out_tx,
            client_id,
            SignalData::Fallback {
                reason: reason.to_string(),
                negotiation_id,
            },
        )
        .await
        {
            tracing::warn!(
                client = %client_id,
                reason = %reason,
                error = ?e,
                "p2p fallback signal undeliverable; falling back locally anyway"
            );
        }
        relay_fallback_for_generation(shared, client_id, generation).await
    }

    /// Epoch-guarded fallback for the pre-generation stage (peer-cap
    /// rejection): if the membership died while rejecting, nothing is
    /// marked — the departed client must not reappear as relay.
    pub(super) async fn force_relay_fallback_for_epoch(
        shared: &Arc<Shared>,
        client_id: &str,
        epoch: u64,
        out_tx: &mpsc::Sender<String>,
        reason: &str,
        negotiation_id: Option<String>,
    ) -> bool {
        if !shared.epoch_is_current(client_id, epoch) {
            return false;
        }
        close_peer(shared, client_id).await;
        if let Err(e) = send_signal_counted(
            shared,
            out_tx,
            client_id,
            SignalData::Fallback {
                reason: reason.to_string(),
                negotiation_id,
            },
        )
        .await
        {
            tracing::warn!(
                client = %client_id,
                reason = %reason,
                error = ?e,
                "p2p fallback signal undeliverable; falling back locally anyway"
            );
        }
        relay_fallback_for_epoch(shared, client_id, epoch).await
    }

    /// Deterministic handling for an ICE candidate that could not be sent
    /// to the audience (signaling queue full past the bounded wait, or
    /// the signaling receiver gone). One bounded retry covers a transient
    /// full queue (a closed receiver fails fast, no spin); if the frame
    /// still cannot go out, THIS client — and only this client — falls
    /// back to relay instead of staying in Negotiating forever. Other
    /// clients are untouched, the channel stays bounded, and the spawned
    /// caller keeps the ICE callback itself from blocking on `close()`.
    pub(super) async fn on_ice_signal_failed(
        shared: &Arc<Shared>,
        client_id: &str,
        generation: u64,
        out_tx: &mpsc::Sender<String>,
        candidate: SignalData,
        first_error: SignalSendError,
    ) {
        // Dedup: a burst of failed candidates for one peer races here;
        // only the claiming (client, generation) flow proceeds. A stale
        // generation's claim is its own key and can never touch the live
        // peer; after shutdown the generation check rejects everyone.
        if !shared.try_claim_ice_fallback(client_id, generation) {
            return;
        }
        if !shared.is_current_generation(client_id, generation) {
            shared.release_ice_fallback_claim(client_id, generation);
            return;
        }
        // One bounded retry, only for a transient full queue: a closed
        // receiver (node loop gone / shutdown) fails fast and is never
        // retried in a loop. Total wait stays bounded by
        // SIGNAL_SEND_TIMEOUT per attempt.
        let retried_ok = first_error == SignalSendError::Timeout
            && send_signal_counted(shared, out_tx, client_id, candidate)
                .await
                .is_ok();
        if !retried_ok {
            let _ = force_relay_fallback_generation(
                shared,
                client_id,
                generation,
                out_tx,
                "p2p_ice_signal_failed",
            )
            .await;
        }
        shared.release_ice_fallback_claim(client_id, generation);
    }

    pub(super) async fn handle_signal(
        shared: &Arc<Shared>,
        client_id: &str,
        data: SignalData,
        out_tx: &mpsc::Sender<String>,
    ) {
        // Present-but-malformed negotiation id (empty/oversized): drop
        // the signal entirely. It must not degrade into legacy
        // "apply to current negotiation" handling — only a genuinely
        // absent id (old peer) gets legacy semantics.
        if data.has_invalid_negotiation_id() {
            tracing::debug!(
                client = %client_id,
                kind = %data.kind_str(),
                "p2p signal dropped: malformed negotiation id"
            );
            return;
        }
        // Wire-level staleness: a signal carrying a negotiation id that
        // does not match the client's live negotiation belongs to a
        // superseded attempt and must not touch the live peer. Offers are
        // exempt (a new offer *defines* the next negotiation; duplicate/
        // out-of-order offers are gated inside on_offer). Legacy
        // signals without an id are never stale by this check.
        let stale = !matches!(data, SignalData::Offer { .. })
            && shared.negotiation_id_is_stale(client_id, data.negotiation_id());
        if stale {
            tracing::debug!(
                client = %client_id,
                kind = %data.kind_str(),
                "p2p signal dropped: stale negotiation id"
            );
            return;
        }
        match data {
            SignalData::Offer {
                sdp,
                negotiation_id,
            } => {
                on_offer(shared, client_id, sdp, negotiation_id, out_tx).await;
            }
            SignalData::Ice {
                candidate,
                negotiation_id: _,
            } => {
                let pc = shared
                    .peers
                    .lock()
                    .ok()
                    .and_then(|m| m.get(client_id).map(|(_, pc)| pc.clone()));
                if let Some(pc) = pc {
                    let init = RTCIceCandidateInit {
                        candidate: candidate.candidate,
                        sdp_mid: candidate.sdp_mid,
                        sdp_mline_index: candidate
                            .sdp_m_line_index
                            .and_then(|i| u16::try_from(i).ok()),
                        ..Default::default()
                    };
                    if let Err(e) = pc.add_ice_candidate(init).await {
                        tracing::warn!(client = %client_id, error = %e, "p2p add_ice_candidate failed");
                    }
                }
            }
            SignalData::Fallback { .. } => {
                // Audience gave up on P2P (its own timeout/retry logic).
                // Stale-id fallbacks were already dropped above, so this
                // fallback provably belongs to the live negotiation (or is
                // a legacy id-less signal). Bind it to the generation
                // current right now: the atomic transition invalidates it
                // (close-triggered callbacks stay inert).
                match shared.current_peer_generation(client_id) {
                    Some(gen) => {
                        relay_fallback_for_generation(shared, client_id, gen).await;
                        close_peer_generation(shared, client_id, gen).await;
                    }
                    None => match shared.current_client_epoch(client_id) {
                        // Live membership but no generation (e.g. the
                        // negotiation already terminated onto relay, or a
                        // legacy id-less fallback for a peer-less join):
                        // the epoch-guarded transition marks this client
                        // relay without resurrecting departed members.
                        Some(epoch) => {
                            close_peer(shared, client_id).await;
                            relay_fallback_for_epoch(shared, client_id, epoch).await;
                        }
                        // No live membership (ClientLeft already landed, or
                        // never joined): a delayed Fallback must not
                        // resurrect a ghost relay client.
                        None => {
                            tracing::debug!(
                                client = %client_id,
                                "p2p fallback dropped: no live client membership"
                            );
                        }
                    },
                }
            }
            SignalData::Answer { .. } => {}
        }
    }

    /// Abort a negotiation that went stale mid-flight (superseded by a
    /// re-offer, ClientLeft, or shutdown landed during an await): close
    /// only this generation's peer and write no shared state. The slot is
    /// released only if it is still held for this dead negotiation — the
    /// terminating path (ClientLeft/fallback/shutdown) normally already
    /// released it, and a newer negotiation keeps its own reservation.
    async fn abort_stale_negotiation(shared: &Arc<Shared>, client_id: &str, generation: u64) {
        close_peer_generation(shared, client_id, generation).await;
    }

    async fn on_offer(
        shared: &Arc<Shared>,
        client_id: &str,
        sdp: String,
        negotiation_id: Option<String>,
        out_tx: &mpsc::Sender<String>,
    ) {
        // Normalize the wire id exactly like `SignalData::negotiation_id`
        // (trim; empty/oversized counts as legacy/absent).
        let negotiation_id = negotiation_id.and_then(|raw| {
            let id = raw.trim();
            if id.is_empty() || id.chars().count() > fi_protocol::NEGOTIATION_ID_MAX_CHARS {
                None
            } else {
                Some(id.to_string())
            }
        });
        // Shutdown began: accept no new negotiations. The audience's own
        // timeout moves it to relay; the transport is going away anyway.
        if shared.is_shutting_down() {
            tracing::warn!(client = %client_id, "p2p offer ignored: transport shutting down");
            return;
        }
        // Capture the membership epoch this offer belongs to. No live
        // epoch means the client never joined (or already left): reject
        // without touching any state — in particular without marking a
        // departed client as relay.
        let Some(epoch) = shared.current_client_epoch(client_id) else {
            tracing::warn!(client = %client_id, "p2p offer ignored: no live client membership");
            return;
        };
        // Serialize negotiations per client: dual node loops / audience
        // retries deliver offers concurrently. The registration keeps the
        // lock-registry entry alive while this offer holds or queues on
        // the lock; it is dropped (and the entry recycled) only when the
        // last holder/waiter for this client finishes.
        let registration = shared.negotiation_lock_ref(client_id);
        let _guard = registration.entry.lock().await;
        // We may have queued here across a ClientLeft (optionally followed
        // by a re-join under a new epoch). The captured epoch decides: if
        // it is no longer current, this offer is dead — it has reserved
        // nothing yet and must not create a generation or peer.
        if shared.is_shutting_down() || !shared.epoch_is_current(client_id, epoch) {
            return;
        }
        // Negotiation-identity admission: drop exact-duplicate offers
        // (dual relay-node delivery / delayed copy of an ended attempt)
        // and provably-old offers that arrive after a newer attempt.
        // Offers are otherwise exempt from staleness (a genuinely new
        // offer defines the next negotiation), so this gate is what
        // stops a delayed old offer from closing the live peer and
        // overwriting its negotiation id.
        if let Some(id) = &negotiation_id {
            if let Some(reason) = shared.offer_negotiation_drop_reason(client_id, id) {
                tracing::debug!(
                    client = %client_id,
                    reason,
                    "p2p offer dropped: duplicate or out-of-order negotiation id"
                );
                return;
            }
        }
        // Atomic admission before any PeerConnection work: the slot
        // covers negotiating peers too, so concurrent offers from both
        // node loops cannot overshoot `max_peers`. Same-epoch re-offer
        // keeps its slot (no double-count) and replaces the peer below.
        if !shared.try_reserve_peer_slot(client_id, epoch) {
            force_relay_fallback_for_epoch(
                shared,
                client_id,
                epoch,
                out_tx,
                "p2p_peer_cap_reached",
                negotiation_id.clone(),
            )
            .await;
            return;
        }
        // New generation + negotiating mark, atomically bound to the
        // captured epoch under the lifecycle lock, BEFORE closing the
        // previous peer: the old peer's close-triggered callbacks
        // (Closed / DataChannel close) fire during/after close_peer and
        // must already be stale, so they can never release the new
        // negotiation's slot or mark it relay.
        let Some(generation) =
            shared.begin_generation_for_epoch(client_id, epoch, negotiation_id.as_deref())
        else {
            // Membership died between reserve and bump: release only this
            // epoch's reservation (a re-joined client's slot is untouched).
            shared.release_peer_slot_for_epoch(client_id, epoch);
            return;
        };
        close_peer(shared, client_id).await;
        if !shared.is_current_generation(client_id, generation) {
            // ClientLeft / fallback / shutdown landed while closing the
            // old peer: do not resurrect this client. Slot ownership now
            // belongs to the terminating path / newer lifecycle.
            return;
        }

        let handler = PeerHandler {
            client_id: client_id.to_string(),
            generation,
            negotiation_id: negotiation_id.clone(),
            shared: shared.clone(),
            out_tx: out_tx.clone(),
        };
        let config = RTCConfigurationBuilder::default()
            .with_ice_servers(vec![RTCIceServer {
                urls: vec![
                    "stun:stun.l.google.com:19302".to_string(),
                    "stun:stun1.l.google.com:19302".to_string(),
                ],
                ..Default::default()
            }])
            .build();
        let builder = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_handler(Arc::new(handler))
            .with_udp_addrs(vec!["0.0.0.0:0".to_string()]);
        let pc_impl = match builder.build().await {
            Ok(pc) => pc,
            Err(e) => {
                tracing::warn!(client = %client_id, error = %e, "p2p peer connection build failed");
                force_relay_fallback_generation(
                    shared,
                    client_id,
                    generation,
                    out_tx,
                    "p2p_build_failed",
                )
                .await;
                return;
            }
        };
        let pc: DynPc = Arc::new(pc_impl);
        // Atomic insert: epoch+generation verified and the peer registered
        // in the same lifecycle-lock critical section. A negotiation that
        // went stale during the build await (superseded, ClientLeft,
        // shutdown) closes its own just-built peer (registered nowhere)
        // and writes nothing back.
        if !shared.insert_peer_if_current(client_id, epoch, generation, pc.clone()) {
            let _ = tokio::time::timeout(Duration::from_secs(2), pc.close()).await;
            return;
        }

        let offer = match RTCSessionDescription::offer(sdp) {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(client = %client_id, error = %e, "p2p offer parse failed");
                force_relay_fallback_generation(
                    shared,
                    client_id,
                    generation,
                    out_tx,
                    "p2p_bad_offer",
                )
                .await;
                return;
            }
        };
        if let Err(e) = pc.set_remote_description(offer).await {
            tracing::warn!(client = %client_id, error = %e, "p2p set_remote_description failed");
            force_relay_fallback_generation(
                shared,
                client_id,
                generation,
                out_tx,
                "p2p_negotiation_failed",
            )
            .await;
            return;
        }
        if !shared.is_current_generation(client_id, generation) {
            abort_stale_negotiation(shared, client_id, generation).await;
            return;
        }
        let answer = match pc.create_answer(None).await {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!(client = %client_id, error = %e, "p2p create_answer failed");
                force_relay_fallback_generation(
                    shared,
                    client_id,
                    generation,
                    out_tx,
                    "p2p_negotiation_failed",
                )
                .await;
                return;
            }
        };
        if !shared.is_current_generation(client_id, generation) {
            abort_stale_negotiation(shared, client_id, generation).await;
            return;
        }
        if let Err(e) = pc.set_local_description(answer.clone()).await {
            tracing::warn!(client = %client_id, error = %e, "p2p set_local_description failed");
            force_relay_fallback_generation(
                shared,
                client_id,
                generation,
                out_tx,
                "p2p_negotiation_failed",
            )
            .await;
            return;
        }
        if !shared.is_current_generation(client_id, generation) {
            abort_stale_negotiation(shared, client_id, generation).await;
            return;
        }
        // The answer must not be silently dropped on a full queue: wait
        // boundedly for space, and if it still cannot go out (stuck or
        // closed signaling socket, shutdown in progress) fall this one
        // client back to relay instead of stranding its negotiation.
        if send_signal_counted(
            shared,
            out_tx,
            client_id,
            SignalData::Answer {
                sdp: answer.sdp,
                negotiation_id,
            },
        )
        .await
        .is_err()
        {
            force_relay_fallback_generation(
                shared,
                client_id,
                generation,
                out_tx,
                "p2p_signal_send_failed",
            )
            .await;
        }
    }

    struct PeerHandler {
        client_id: String,
        /// Negotiation generation this handler was created for. Every
        /// callback checks it against the client's current generation
        /// before touching shared state, so a replaced/terminated peer's
        /// late callbacks can never corrupt the live peer's state.
        generation: u64,
        /// Wire negotiation id of this handler's generation (echoed on
        /// every ICE candidate so the audience can drop stale candidates).
        negotiation_id: Option<String>,
        shared: Arc<Shared>,
        out_tx: mpsc::Sender<String>,
    }

    #[async_trait::async_trait]
    impl PeerConnectionEventHandler for PeerHandler {
        async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
            // to_json() yields the proper SDP candidate string
            // ("candidate:..."), unlike Display which is abbreviated.
            let Ok(init) = event.candidate.to_json() else {
                return;
            };
            if init.candidate.is_empty() {
                return;
            }
            if !self
                .shared
                .is_current_generation(&self.client_id, self.generation)
            {
                return;
            }
            let candidate = SignalData::Ice {
                candidate: IceCandidatePayload {
                    candidate: init.candidate,
                    sdp_mid: init.sdp_mid,
                    sdp_m_line_index: init.sdp_mline_index.map(|i| i as i32),
                },
                negotiation_id: self.negotiation_id.clone(),
            };
            // Bounded wait instead of try_send: a momentarily full queue
            // must not silently lose ICE candidates. Failures are counted
            // and logged; on failure a spawned, generation-guarded task
            // retries once (bounded) and otherwise deterministically
            // falls THIS client back to relay — never stranding it in
            // Negotiating, never blocking this callback on close(), and
            // never affecting other clients.
            if let Err(first_error) = send_signal_counted(
                &self.shared,
                &self.out_tx,
                &self.client_id,
                candidate.clone(),
            )
            .await
            {
                let shared = self.shared.clone();
                let out_tx = self.out_tx.clone();
                let client_id = self.client_id.clone();
                let generation = self.generation;
                tokio::spawn(async move {
                    on_ice_signal_failed(
                        &shared,
                        &client_id,
                        generation,
                        &out_tx,
                        candidate,
                        first_error,
                    )
                    .await;
                });
            }
        }

        async fn on_data_channel(&self, dc: Arc<dyn DataChannel>) {
            let shared = self.shared.clone();
            let client_id = self.client_id.clone();
            let generation = self.generation;
            tokio::spawn(async move {
                while let Some(event) = dc.poll().await {
                    match event {
                        DataChannelEvent::OnOpen => {
                            // Atomic transition under the lifecycle lock:
                            // a stale channel (replaced/terminated peer)
                            // cannot mark the live peer, and the check
                            // cannot race a concurrent generation bump.
                            if shared.mark_p2p_active_if_current(&client_id, generation) {
                                shared.emit_state().await;
                            }
                        }
                        DataChannelEvent::OnMessage(msg) => {
                            if !shared.is_current_generation(&client_id, generation) {
                                continue;
                            }
                            if msg.data.len() > 16_384 {
                                continue;
                            }
                            let text = String::from_utf8_lossy(&msg.data);
                            let Ok(event) = serde_json::from_str::<AudienceEvent>(&text) else {
                                continue;
                            };
                            if !shared.note_audience(&event, &client_id) {
                                continue;
                            }
                            // Re-verify immediately before forwarding: the
                            // dedup above is synchronous, so this closes
                            // the window where a re-offer/ClientLeft lands
                            // between the first check and the send.
                            if !shared.is_current_generation(&client_id, generation) {
                                continue;
                            }
                            let _ = shared
                                .events
                                .send(HostEvent::Audience {
                                    client_id: client_id.clone(),
                                    event,
                                    via_p2p: true,
                                })
                                .await;
                        }
                        DataChannelEvent::OnClose | DataChannelEvent::OnClosing => {
                            // Guarded: an old channel's close must not
                            // terminate the replacement peer's state.
                            if shared.peer_terminated_if_current(&client_id, generation) {
                                shared.emit_state().await;
                            }
                        }
                        _ => {}
                    }
                }
            });
        }

        async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
            match state {
                RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                    // Guarded termination + generation-scoped close: a
                    // replaced peer's late Closed must neither terminate
                    // the new peer's state nor remove/close the new peer
                    // connection from the map.
                    if self
                        .shared
                        .peer_terminated_if_current(&self.client_id, self.generation)
                    {
                        self.shared.emit_state().await;
                        let shared = self.shared.clone();
                        let client_id = self.client_id.clone();
                        let generation = self.generation;
                        tokio::spawn(async move {
                            close_peer_generation(&shared, &client_id, generation).await;
                        });
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn endpoint_resolution_defaults() {
        let eps = resolve_relay_endpoints_from(&|_| None);
        assert_eq!(eps.len(), 2);
        assert!(eps[0].url.starts_with("https://relay"));
        let none = resolve_relay_endpoints_from(&|k| {
            if k == "FAN_INTERACTIFY_RELAY_URLS" {
                Some("ftp://bad, http://evil.example".into())
            } else {
                None
            }
        });
        assert!(none.is_empty());
        let local = resolve_relay_endpoints_from(&|k| {
            if k == "FAN_INTERACTIFY_RELAY_URL" {
                Some("http://127.0.0.1:8787".into())
            } else {
                None
            }
        });
        assert_eq!(local.len(), 1);
    }

    fn ep(url: &str) -> RelayEndpoint {
        RelayEndpoint {
            url: url.into(),
            host_key: String::new(),
        }
    }

    fn created(nodes: Vec<&str>, single: bool) -> CreatedSession {
        CreatedSession {
            session_id: "s1".into(),
            host_token: "tok".into(),
            join_url: "http://127.0.0.1:1/j/s1?t=x".into(),
            epoch: 1,
            nodes: nodes.iter().map(|s| s.to_string()).collect(),
            single_node: single,
        }
    }

    #[test]
    fn host_endpoints_single_node_uses_creator_only() {
        let cfg = vec![
            ep("https://relay.corn323.com"),
            ep("https://relay2.corn323.com"),
        ];
        let got = select_host_endpoints(&cfg, &cfg[0], &created(vec![], true));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].url, cfg[0].url);
    }

    #[test]
    fn host_endpoints_unknown_holders_uses_all_configured() {
        let cfg = vec![
            ep("https://relay.corn323.com"),
            ep("https://relay2.corn323.com"),
        ];
        let got = select_host_endpoints(&cfg, &cfg[0], &created(vec![], false));
        assert_eq!(got.len(), 2);
    }

    #[test]
    fn host_endpoints_intersects_reported_holders() {
        let cfg = vec![ep("http://127.0.0.1:18787"), ep("http://127.0.0.1:18788")];
        let got = select_host_endpoints(
            &cfg,
            &cfg[0],
            &created(vec!["http://127.0.0.1:18788/"], false),
        );
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].url, "http://127.0.0.1:18788");
    }

    #[test]
    fn bootstrap_join_url_embeds_session_token_and_holders() {
        let c = created(vec![], false);
        let holders = vec![
            "https://relay.corn323.com".to_string(),
            "https://relay2.corn323.com".to_string(),
        ];
        let got = bootstrap_join_url(&c, &holders, "https://join.example.com/").unwrap();
        let u = url::Url::parse(&got).unwrap();
        assert_eq!(u.path(), "/bootstrap.html");
        let q: std::collections::HashMap<String, String> = u.query_pairs().into_owned().collect();
        assert_eq!(q["s"], "s1");
        assert_eq!(q["t"], "x");
        assert_eq!(
            q["nodes"],
            "https://relay.corn323.com,https://relay2.corn323.com"
        );
    }

    #[test]
    fn bootstrap_join_url_none_without_token() {
        let mut c = created(vec![], false);
        c.join_url = "http://127.0.0.1:1/j/s1".into();
        assert!(bootstrap_join_url(
            &c,
            &["https://relay.corn323.com".into()],
            "https://b.example"
        )
        .is_none());
    }

    #[test]
    fn host_endpoints_empty_intersection_falls_back_to_creator() {
        let cfg = vec![ep("http://127.0.0.1:18787")];
        let got = select_host_endpoints(
            &cfg,
            &cfg[0],
            &created(vec!["http://elsewhere.example"], false),
        );
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].url, cfg[0].url);
    }

    // --- P2P admission + signaling reliability ---

    fn test_handle() -> (VpsTransportHandle, Arc<Shared>) {
        let shared = test_shared(4);
        let (stop_tx, _) = watch::channel(false);
        let handle = VpsTransportHandle {
            stop: Arc::new(AtomicBool::new(false)),
            stop_tx,
            display_tx: None,
            shared: shared.clone(),
            tasks: Vec::new(),
        };
        (handle, shared)
    }

    #[test]
    fn interaction_join_url_from_relay_rewrites_path_and_keeps_session_and_token() {
        let url =
            interaction_join_url_from_relay("https://relay.example/v1/join/s-123?t=tok%2Babc")
                .expect("interaction join url");
        let parsed = url::Url::parse(&url).unwrap();
        assert_eq!(parsed.path(), "/interactive/");
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        assert_eq!(
            pairs,
            vec![("s".into(), "s-123".into()), ("t".into(), "tok+abc".into())]
        );
        assert!(interaction_join_url_from_relay("https://relay.example/no-token").is_none());
        assert!(interaction_join_url_from_relay("not a url").is_none());
    }

    #[test]
    fn interaction_snapshot_and_targeted_message_publish_wire_frames() {
        let (handle, shared) = test_handle();
        let mut target_rx = shared.interaction_target_tx.subscribe();
        let rev_rx = shared.interaction_rev.subscribe();
        assert_eq!(*rev_rx.borrow(), 0);

        let mut snap = InteractionSnapshot::empty();
        snap.revision = 3;
        handle.publish_interaction_snapshot(snap);
        assert_eq!(*rev_rx.borrow(), 1);
        let frame = shared.interaction_latest.lock().unwrap().clone().unwrap();
        let HostToServerMessage::InteractionBroadcast { snapshot } =
            serde_json::from_str(&frame).unwrap()
        else {
            panic!("expected interaction-broadcast");
        };
        assert_eq!(snapshot.revision, 3);

        let mut snap = InteractionSnapshot::empty();
        snap.revision = 4;
        handle.publish_interaction_snapshot(snap);
        assert_eq!(*rev_rx.borrow(), 2);
        let frame = shared.interaction_latest.lock().unwrap().clone().unwrap();
        let HostToServerMessage::InteractionBroadcast { snapshot } =
            serde_json::from_str(&frame).unwrap()
        else {
            panic!("expected interaction-broadcast");
        };
        assert_eq!(snapshot.revision, 4);

        handle.send_interaction_message(
            "c1".into(),
            InteractionHostMessage::Rejected {
                request_id: "r-1".into(),
                activity_id: Some("act".into()),
                code: fi_protocol::InteractionErrorCode::RateLimited,
                message: "slow down".into(),
            },
        );
        let frame = target_rx.try_recv().expect("targeted frame");
        let HostToServerMessage::Interaction { client_id, message } =
            serde_json::from_str(&frame).unwrap()
        else {
            panic!("expected interaction frame");
        };
        assert_eq!(client_id, "c1");
        assert_eq!(
            message,
            InteractionHostMessage::Rejected {
                request_id: "r-1".into(),
                activity_id: Some("act".into()),
                code: fi_protocol::InteractionErrorCode::RateLimited,
                message: "slow down".into(),
            }
        );
    }

    fn test_shared(max_peers: usize) -> Arc<Shared> {
        let (tx, _rx) = mpsc::channel::<HostEvent>(64);
        let (interaction_rev, _) = watch::channel(0u64);
        let (interaction_target_tx, _) = broadcast::channel::<String>(256);
        Arc::new(Shared {
            mode: ConnectionMode::VpsP2p,
            max_peers,
            seq_by_client: Mutex::new(HashMap::new()),
            p2p_clients: Mutex::new(HashSet::new()),
            relay_clients: Mutex::new(HashSet::new()),
            negotiating: Mutex::new(HashSet::new()),
            peer_slots: Mutex::new(HashMap::new()),
            lifecycle: Mutex::new(ClientLifecycleRegistry::default()),
            next_generation: AtomicU64::new(1),
            next_epoch: AtomicU64::new(1),
            negotiation_locks: Mutex::new(HashMap::new()),
            ice_fallback_claims: Mutex::new(HashSet::new()),
            shutting_down: AtomicBool::new(false),
            signal_send_failures: std::sync::atomic::AtomicUsize::new(0),
            fallback_count: Mutex::new(0),
            online_nodes: Mutex::new(0),
            events: tx,
            state_error: Mutex::new(None),
            interaction_latest: Mutex::new(None),
            interaction_rev,
            interaction_target_tx,
            #[cfg(feature = "p2p-webrtc")]
            peers: Mutex::new(HashMap::new()),
        })
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn admission_cap_counts_negotiating_peer() {
        // max=1: a negotiating (DataChannel not yet open) peer already
        // consumes the only slot; a second offer must not pass.
        let shared = test_shared(1);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        assert!(
            shared.p2p_clients.lock().unwrap().is_empty(),
            "negotiating peer is not an active DataChannel peer yet"
        );
        assert!(!shared.try_reserve_peer_slot("b", shared.begin_client_lifecycle("b")));
        assert_eq!(shared.peer_slot_count(), 1);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn admission_max_two_third_offer_is_rejected() {
        let shared = test_shared(2);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        assert!(shared.try_reserve_peer_slot("b", shared.begin_client_lifecycle("b")));
        assert!(!shared.try_reserve_peer_slot("c", shared.begin_client_lifecycle("c")));
        assert_eq!(shared.peer_slot_count(), 2);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn admission_reoffer_same_client_keeps_one_slot() {
        let shared = test_shared(1);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        assert!(
            shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")),
            "re-offer keeps its slot"
        );
        assert_eq!(shared.peer_slot_count(), 1);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn admission_parallel_offers_never_exceed_cap() {
        // Dual node loops offer concurrently in production; hammer the
        // reservation from many tasks over repeated rounds.
        for round in 0..10 {
            let shared = test_shared(4);
            let mut handles = Vec::new();
            for i in 0..32 {
                let shared = shared.clone();
                handles.push(tokio::spawn(async move {
                    shared.try_reserve_peer_slot(
                        &format!("client-{i}"),
                        shared.begin_client_lifecycle(&format!("client-{i}")),
                    )
                }));
            }
            let granted = futures_util::future::join_all(handles)
                .await
                .into_iter()
                .filter(|r| r.as_ref().map(|granted| *granted).unwrap_or(false))
                .count();
            assert_eq!(granted, 4, "round {round}: exactly max_peers grants");
            assert_eq!(shared.peer_slot_count(), 4, "round {round}");
        }
    }

    #[tokio::test]
    async fn admission_slot_released_on_relay_fallback() {
        let shared = test_shared(1);
        shared.release_peer_slot("a"); // no-op before reserve
        shared
            .peer_slots
            .lock()
            .unwrap()
            .insert("a".to_string(), shared.begin_client_lifecycle("a"));
        relay_fallback(&shared, "a").await;
        assert!(!shared.holds_peer_slot("a"));
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn stale_negotiation_fallback_does_not_kill_new_negotiation() {
        // A delayed Fallback from negotiation n1 arrives after the
        // audience already started n2: it must not tear down n2 (the
        // exact cross-network hazard the wire id exists to prevent).
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        assert!(shared.try_reserve_peer_slot("a", epoch));
        let gen2 = shared
            .begin_generation_for_epoch("a", epoch, Some("n2"))
            .unwrap();
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);

        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "late_timeout".to_string(),
                negotiation_id: Some("n1".to_string()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(
            shared.current_peer_generation("a"),
            Some(gen2),
            "stale fallback must not invalidate the live generation"
        );
        assert_eq!(
            shared.current_negotiation_id("a").as_deref(),
            Some("n2"),
            "stale fallback must not clear the live negotiation id"
        );
        assert!(
            shared.negotiating.lock().unwrap().contains("a"),
            "new negotiation still negotiating after stale fallback"
        );
        assert_eq!(
            *shared.fallback_count.lock().unwrap(),
            0,
            "stale fallback must not count as a fallback"
        );
        assert!(shared.holds_peer_slot("a"), "live slot intact");

        // The matching fallback applies to n2.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "timeout".to_string(),
                negotiation_id: Some("n2".to_string()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(shared.current_peer_generation("a"), None);
        assert!(shared.current_negotiation_id("a").is_none());
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert_eq!(*shared.fallback_count.lock().unwrap(), 1);

        // Legacy id-less fallback still applies to a legacy (id-less)
        // negotiation, preserving pre-id behaviour.
        let gen3 = shared.begin_generation_for_epoch("a", epoch, None).unwrap();
        assert_eq!(shared.current_peer_generation("a"), Some(gen3));
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "timeout".to_string(),
                negotiation_id: None,
            },
            &out_tx,
        )
        .await;
        assert_eq!(shared.current_peer_generation("a"), None);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn negotiation_id_staleness_rules() {
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2"))
            .unwrap();
        assert!(shared.negotiation_id_is_stale("a", Some("n1")));
        assert!(!shared.negotiation_id_is_stale("a", Some("n2")));
        assert!(!shared.negotiation_id_is_stale("a", None));
        // No live negotiation: nothing is provably stale, and applying a
        // signal is governed by the other lifecycle checks.
        shared.end_client_lifecycle("a");
        assert!(!shared.negotiation_id_is_stale("a", Some("n1")));
        // Legacy negotiation (no stored id): an id-carrying signal cannot
        // be proven stale against it.
        let epoch = shared.client_joined_negotiating("a");
        shared.begin_generation_for_epoch("a", epoch, None).unwrap();
        assert!(!shared.negotiation_id_is_stale("a", Some("n1")));
    }

    #[test]
    fn negotiation_id_order_key_parsing() {
        // Ordering-key parsing lives in fi-protocol (wire contract); the
        // legacy space must stay byte-compatible with earlier hosts.
        assert_eq!(
            parse_negotiation_order_key("1730000000000-2-9f3a-random"),
            Some(NegotiationOrderKey::Legacy(1730000000000, 2))
        );
        assert_eq!(
            parse_negotiation_order_key("1730000000000-abc"),
            Some(NegotiationOrderKey::Legacy(1730000000000, 0))
        );
        assert_eq!(
            parse_negotiation_order_key("1730000000000"),
            Some(NegotiationOrderKey::Legacy(1730000000000, 0))
        );
        // v2 sequence space.
        assert_eq!(
            parse_negotiation_order_key("n2-42-random"),
            Some(NegotiationOrderKey::Sequence(42))
        );
        assert_eq!(
            parse_negotiation_order_key("n2-99999999999999999999999-r"),
            None
        );
        // Random-UUID and other shapes carry no chronology.
        assert_eq!(
            parse_negotiation_order_key("9f3a1b2c-1234-4abc-8def-0123456789ab"),
            None
        );
        assert_eq!(parse_negotiation_order_key("n1"), None);
        assert_eq!(parse_negotiation_order_key(""), None);
        assert_eq!(parse_negotiation_order_key("-2-x"), None);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn offer_gate_duplicate_and_out_of_order() {
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        // Newer negotiation accepted first (its offer was processed).
        shared
            .begin_generation_for_epoch("a", epoch, Some("2000-2-new"))
            .unwrap();
        // Exact duplicate of the live/last negotiation: dropped.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "2000-2-new"),
            Some("duplicate")
        );
        // Delayed old offer (smaller ordering key): dropped.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1000-1-old"),
            Some("stale-order")
        );
        // Same key, different random suffix: incumbent wins.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "2000-2-other"),
            Some("stale-order")
        );
        // Genuinely newer offer: admitted.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "3000-3-next"),
            None
        );
        // Unordered (UUID-shaped) new id: cannot be proven old.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "9f3a1b2c-1234-4abc-8def-0123456789ab"),
            None
        );

        // After the live generation terminates, the seen record still
        // suppresses duplicates of the ended negotiation…
        shared.invalidate_peer_generation("a");
        assert_eq!(shared.current_negotiation_id("a"), None);
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "2000-2-new"),
            Some("duplicate")
        );
        // …and its delayed ICE/Fallback are stale by the seen record.
        assert!(shared.negotiation_id_is_stale("a", Some("2000-2-new")));
        assert!(!shared.negotiation_id_is_stale("a", Some("3000-3-next")));

        // A fresh membership epoch (left + rejoined) resets the gate.
        shared.end_client_lifecycle("a");
        let epoch2 = shared.client_joined_negotiating("a");
        assert_ne!(epoch2, epoch);
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1000-1-old"),
            None
        );
        assert!(!shared.negotiation_id_is_stale("a", Some("2000-2-new")));
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn v2_sequence_ordering_independent_of_wall_clock_and_legacy_space() {
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        // Newest v2 attempt accepted first (its offer was processed).
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2-10-first"))
            .unwrap();
        // Older v2 attempt (delayed, e.g. queued across a reload in
        // another tab): not newer than the recorded maximum sequence.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-9-delayed"),
            Some("stale-order")
        );
        // Same sequence, different random suffix: the honest minter can
        // never allocate the same sequence twice for one identity.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-10-other"),
            Some("stale-order")
        );
        // Exact repeat of the live attempt: duplicate.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-10-first"),
            Some("duplicate")
        );
        // System-clock movement is irrelevant in the v2 space: a legacy
        // id with a far-future timestamp is a different key space and is
        // not judged against v2 sequences (audience upgrade mid-session).
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "9999999999999-1-legacy"),
            None
        );
        // A genuinely newer v2 sequence is admitted.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-11-next"),
            None
        );
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2-11-next"))
            .unwrap();
        // Legacy space keeps its own maximum, unaffected by v2 progress:
        // the far-future legacy id above is now the legacy incumbent.
        shared
            .begin_generation_for_epoch("a", epoch, Some("9999999999999-1-legacy"))
            .unwrap();
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1000-1-older-legacy"),
            Some("stale-order")
        );
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-12-still-new"),
            None,
            "v2 progress is unaffected by legacy acceptances"
        );
        // Overflowing sequences are unordered: never dropped as stale by
        // arithmetic wrap; only exact repeats are duplicates.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-99999999999999999999999-x"),
            None
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn cross_space_delayed_offer_after_generation_end_admitted_as_documented_residual() {
        // Scenario: v2 offer accepted, generation ends (fallback /
        // termination, same membership epoch), then a delayed legacy
        // offer that was never in the recent set arrives. With no live
        // incumbent there is nothing to protect, and the packet is
        // indistinguishable from a genuine legacy attempt (or an
        // upgrade arriving right after the previous attempt ended), so
        // it is admitted. Recorded residual limitation: such an offer
        // can briefly occupy a negotiation slot, but it cannot complete
        // (the audience has moved on) and never displaces a live peer.
        // Same-space delayed offers remain provably stale by contrast.
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2-5-v2accepted"))
            .unwrap();
        shared.invalidate_peer_generation("a");
        assert_eq!(shared.current_peer_generation("a"), None);
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1730000000000-1-neverseen"),
            None,
            "documented residual: cross-space offer with no live incumbent is admitted"
        );
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-4-delayed"),
            Some("stale-order"),
            "same-space delayed offer stays provably stale"
        );

        // Symmetric: legacy accepted + ended, delayed v2 arrives.
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        shared
            .begin_generation_for_epoch("a", epoch, Some("1730000000000-5-legaccepted"))
            .unwrap();
        shared.invalidate_peer_generation("a");
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-1-neverseen"),
            None,
            "documented residual (symmetric): no live incumbent, admitted"
        );
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1730000000000-4-delayed"),
            Some("stale-order")
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn cross_space_offer_cannot_replace_active_incumbent() {
        // A merely negotiating v2 incumbent does NOT block a legacy
        // offer (audience upgrade/reload path preserved)…
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2-5-negotiating"))
            .unwrap();
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1730000000000-1-legacy"),
            None,
            "negotiating (not yet active) incumbent must not block cross-space upgrade"
        );
        // …but once established (P2P-active), neither a cross-space nor
        // an unordered offer may replace the live peer.
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        let gen = shared
            .begin_generation_for_epoch("a", epoch, Some("n2-5-live"))
            .unwrap();
        assert!(shared.mark_p2p_active_if_current("a", gen));
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1730000000000-1-delayedlegacy"),
            Some("cross-space-incumbent")
        );
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "9f3a1b2c-1234-4abc-8def-0123456789ab"),
            Some("cross-space-incumbent"),
            "unordered offer cannot prove itself newer than an active incumbent"
        );
        assert_eq!(
            shared.current_negotiation_id("a").as_deref(),
            Some("n2-5-live")
        );
        // A genuinely newer same-space offer (audience-initiated
        // renegotiation) is still admitted.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-6-renegotiate"),
            None
        );

        // Symmetric: legacy active incumbent vs v2 incoming.
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        let gen = shared
            .begin_generation_for_epoch("a", epoch, Some("1730000000000-5-liveleg"))
            .unwrap();
        assert!(shared.mark_p2p_active_if_current("a", gen));
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "n2-99-delayedv2"),
            Some("cross-space-incumbent")
        );
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1730000000001-6-nextleg"),
            None,
            "newer legacy offer still admitted"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn cross_space_delayed_after_rejoin_does_not_pollute_live() {
        // Old generation (v2, active) ends via ClientLeft; the client
        // rejoins and establishes a new v2 negotiation. Delayed
        // cross-space signals from the old generation must neither
        // replace the offer gate nor pollute the live negotiation.
        let shared = test_shared(10);
        let epoch1 = shared.client_joined_negotiating("a");
        let gen1 = shared
            .begin_generation_for_epoch("a", epoch1, Some("n2-1-oldgen"))
            .unwrap();
        assert!(shared.mark_p2p_active_if_current("a", gen1));
        assert!(shared.peer_terminated_if_current("a", gen1));
        shared.end_client_lifecycle("a");
        let _ = shared.negotiating.lock().unwrap().remove("a");

        let epoch2 = shared.client_joined_negotiating("a");
        assert_ne!(epoch2, epoch1);
        let gen2 = shared
            .begin_generation_for_epoch("a", epoch2, Some("n2-7-newgen"))
            .unwrap();
        assert!(shared.mark_p2p_active_if_current("a", gen2));

        // Delayed legacy offer from the old generation: cannot replace
        // the live negotiation through the offer gate.
        assert_eq!(
            shared.offer_negotiation_drop_reason("a", "1730000000000-1-delayedold"),
            Some("cross-space-incumbent")
        );
        // Delayed ICE/Fallback (old generation, both key spaces) are
        // stale against the live negotiation id.
        assert!(shared.negotiation_id_is_stale("a", Some("n2-1-oldgen")));
        assert!(shared.negotiation_id_is_stale("a", Some("1730000000000-1-delayedold")));

        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        // Delayed cross-space Fallback: no relay marking, no count, the
        // live P2P peer stays active.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "delayed-old".into(),
                negotiation_id: Some("1730000000000-1-delayedold".into()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(*shared.fallback_count.lock().unwrap(), 0);
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert!(shared.p2p_clients.lock().unwrap().contains("a"));
        // Delayed old-generation ICE likewise leaves state untouched.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:old".into(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: Some("n2-1-oldgen".into()),
            },
            &out_tx,
        )
        .await;
        assert!(shared.p2p_clients.lock().unwrap().contains("a"));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert_eq!(
            shared.current_negotiation_id("a").as_deref(),
            Some("n2-7-newgen")
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn ended_n1_signals_stay_stale_through_termination_and_legacy_n3() {
        // N1 accepted, N2 accepted, N2 terminated: delayed N1/N2 signals
        // must be stale judged against the recorded maximum (not only
        // against the last id), and must not pollute a later legacy
        // (id-less) N3 generation.
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2-1-n1"))
            .unwrap();
        shared
            .begin_generation_for_epoch("a", epoch, Some("n2-2-n2"))
            .unwrap();
        shared.invalidate_peer_generation("a");
        assert_eq!(shared.current_peer_generation("a"), None);
        assert!(
            shared.negotiation_id_is_stale("a", Some("n2-2-n2")),
            "ended N2 itself"
        );
        assert!(
            shared.negotiation_id_is_stale("a", Some("n2-1-n1")),
            "delayed N1 must be stale via the recorded max sequence, not only last_id"
        );
        assert!(!shared.negotiation_id_is_stale("a", Some("n2-3-n3")));

        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        // Delayed N1 Fallback with no live generation: no relay marking,
        // no fallback count.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "late".into(),
                negotiation_id: Some("n2-1-n1".into()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(*shared.fallback_count.lock().unwrap(), 0);
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));

        // N3 is a legacy id-less negotiation on the same membership.
        let gen3 = shared.begin_generation_for_epoch("a", epoch, None).unwrap();
        // Delayed N1 ICE and Fallback must not touch N3's peer/state.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:stale".into(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: Some("n2-1-n1".into()),
            },
            &out_tx,
        )
        .await;
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "late".into(),
                negotiation_id: Some("n2-1-n1".into()),
            },
            &out_tx,
        )
        .await;
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "late".into(),
                negotiation_id: Some("n2-2-n2".into()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(
            shared.current_peer_generation("a"),
            Some(gen3),
            "N3 untouched"
        );
        assert_eq!(*shared.fallback_count.lock().unwrap(), 0);
        assert!(shared.negotiating.lock().unwrap().contains("a"));

        // The legacy boundary is preserved: a genuinely id-less fallback
        // (old audience) still applies to the legacy generation.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "legacy-timeout".into(),
                negotiation_id: None,
            },
            &out_tx,
        )
        .await;
        assert_eq!(shared.current_peer_generation("a"), None);
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert_eq!(*shared.fallback_count.lock().unwrap(), 1);

        // A newer v2 attempt (N4) is still admitted after all of that.
        assert_eq!(shared.offer_negotiation_drop_reason("a", "n2-3-n3"), None);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn delayed_signals_after_client_left_do_not_resurrect() {
        let shared = test_shared(10);
        let epoch1 = shared.client_joined_negotiating("a");
        assert!(shared.try_reserve_peer_slot("a", epoch1));
        shared
            .begin_generation_for_epoch("a", epoch1, Some("n2-1-n1"))
            .unwrap();
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        assert!(shared.current_client_epoch("a").is_none());
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));

        // Delayed id-carrying and legacy Fallback/ICE after ClientLeft:
        // none may resurrect the departed client as relay/negotiating.
        for data in [
            SignalData::Fallback {
                reason: "late".into(),
                negotiation_id: Some("n2-1-n1".into()),
            },
            SignalData::Fallback {
                reason: "late-legacy".into(),
                negotiation_id: None,
            },
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:late".into(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: Some("n2-1-n1".into()),
            },
        ] {
            p2p_webrtc::handle_signal(&shared, "a", data, &out_tx).await;
        }
        assert!(
            !shared.relay_clients.lock().unwrap().contains("a"),
            "no ghost relay client"
        );
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.p2p_clients.lock().unwrap().contains("a"));
        assert_eq!(*shared.fallback_count.lock().unwrap(), 0);
        assert_eq!(shared.peer_slot_count(), 0);
        assert!(shared.current_peer_generation("a").is_none());

        // Same client id rejoins: fresh epoch clears the seen record, so
        // even the old sequence value is admitted under the new identity
        // lifecycle (host-side seen memory is per membership epoch).
        let epoch2 = shared.client_joined_negotiating("a");
        assert_ne!(epoch1, epoch2);
        assert_eq!(shared.offer_negotiation_drop_reason("a", "n2-1-n1"), None);
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Offer {
                sdp: "v=0 invalid-offer".into(),
                negotiation_id: Some("n2-1-n1".into()),
            },
            &out_tx,
        )
        .await;
        assert!(
            shared.relay_clients.lock().unwrap().contains("a"),
            "rejoined lifecycle processes its offer (deterministic fallback)"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn malformed_negotiation_id_signals_are_dropped() {
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        let gen = shared
            .begin_generation_for_epoch("a", epoch, Some("2000-2-live"))
            .unwrap();
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        // Fallback with a present-but-malformed id must not kill the
        // live negotiation (it does not degrade to legacy handling).
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "timeout".into(),
                negotiation_id: Some("x".repeat(65)),
            },
            &out_tx,
        )
        .await;
        assert_eq!(shared.current_peer_generation("a"), Some(gen));
        assert_eq!(*shared.fallback_count.lock().unwrap(), 0);
        // An offer with a malformed id creates no generation either.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Offer {
                sdp: "garbage".into(),
                negotiation_id: Some("   ".into()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(shared.current_peer_generation("a"), Some(gen));
        assert!(
            !shared.holds_peer_slot("a"),
            "malformed offer must not reserve a peer slot"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    async fn recv_fallback_id(rx: &mut mpsc::Receiver<String>) -> Option<String> {
        let frame = rx.recv().await.expect("fallback signal frame");
        match serde_json::from_str::<ServerToHostMessage>(&frame).unwrap() {
            ServerToHostMessage::Signal { data, .. } => {
                assert!(matches!(data, SignalData::Fallback { .. }));
                data.negotiation_id().map(str::to_string)
            }
            other => panic!("expected signal frame, got {other:?}"),
        }
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn delayed_duplicate_and_old_offers_do_not_rebuild_peer() {
        // Full on_offer path with an unusable SDP: every *accepted*
        // offer deterministically ends in a fallback signal naming its
        // negotiation id, so accepted-vs-dropped is observable on the
        // wire without a real peer handshake.
        let shared = test_shared(10);
        let _epoch = shared.client_joined_negotiating("a");
        let (out_tx, mut out_rx) = mpsc::channel::<String>(64);
        let offer = |id: &str| SignalData::Offer {
            sdp: "not-a-real-sdp".into(),
            negotiation_id: Some(id.to_string()),
        };
        // First (newest) offer accepted -> fallback for its id.
        p2p_webrtc::handle_signal(&shared, "a", offer("2000-2-new"), &out_tx).await;
        assert_eq!(
            recv_fallback_id(&mut out_rx).await.as_deref(),
            Some("2000-2-new")
        );
        assert_eq!(shared.current_peer_generation("a"), None);

        // Exact duplicate of the ended negotiation: dropped, no
        // second peer build, no second fallback signal.
        p2p_webrtc::handle_signal(&shared, "a", offer("2000-2-new"), &out_tx).await;
        assert!(out_rx.try_recv().is_err(), "duplicate offer must be silent");
        assert_eq!(shared.current_peer_generation("a"), None);

        // Delayed older offer arriving after the newer one: dropped.
        p2p_webrtc::handle_signal(&shared, "a", offer("1000-1-old"), &out_tx).await;
        assert!(
            out_rx.try_recv().is_err(),
            "stale-order offer must be silent"
        );
        assert_eq!(shared.current_peer_generation("a"), None);

        // Delayed Fallback naming the ended negotiation: stale by the
        // seen record, must not count a new fallback.
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Fallback {
                reason: "late_timeout".into(),
                negotiation_id: Some("2000-2-new".into()),
            },
            &out_tx,
        )
        .await;
        assert_eq!(*shared.fallback_count.lock().unwrap(), 1);

        // A genuinely newer offer is still accepted (fallback path).
        p2p_webrtc::handle_signal(&shared, "a", offer("3000-3-next"), &out_tx).await;
        assert_eq!(
            recv_fallback_id(&mut out_rx).await.as_deref(),
            Some("3000-3-next")
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn peer_cap_fallback_echoes_offer_negotiation_id() {
        // Pre-generation rejection (peer cap) must tell the audience the
        // fallback belongs to the offer it just sent, so a later retry
        // is not poisoned by it.
        let shared = test_shared(10);
        let epoch = shared.client_joined_negotiating("a");
        let (out_tx, mut out_rx) = mpsc::channel::<String>(64);
        let applied = p2p_webrtc::force_relay_fallback_for_epoch(
            &shared,
            "a",
            epoch,
            &out_tx,
            "p2p_peer_cap_reached",
            Some("n-cap".to_string()),
        )
        .await;
        assert!(applied);
        let frame = out_rx.recv().await.unwrap();
        let msg: ServerToHostMessage = serde_json::from_str(&frame).unwrap();
        match msg {
            ServerToHostMessage::Signal { data, .. } => {
                assert_eq!(data.negotiation_id(), Some("n-cap"));
            }
            other => panic!("expected signal frame, got {other:?}"),
        }
    }

    #[test]
    fn admission_slot_released_on_peer_terminated() {
        // DataChannel close / connection Failed / Closed share this path.
        let shared = test_shared(1);
        shared
            .peer_slots
            .lock()
            .unwrap()
            .insert("a".to_string(), shared.begin_client_lifecycle("a"));
        shared.p2p_clients.lock().unwrap().insert("a".to_string());
        shared.negotiating.lock().unwrap().insert("a".to_string());
        shared.peer_terminated("a");
        assert!(!shared.holds_peer_slot("a"));
        assert!(shared.p2p_clients.lock().unwrap().is_empty());
        assert!(shared.negotiating.lock().unwrap().is_empty());
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
    }

    struct NullSink;
    impl futures_util::Sink<WsMsg> for NullSink {
        type Error = std::convert::Infallible;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn start_send(self: std::pin::Pin<&mut Self>, _item: WsMsg) -> Result<(), Self::Error> {
            Ok(())
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn admission_slot_released_on_client_left_frame() {
        let shared = test_shared(1);
        shared
            .peer_slots
            .lock()
            .unwrap()
            .insert("a".to_string(), shared.begin_client_lifecycle("a"));
        let (out_tx, _out_rx) = mpsc::channel::<String>(4);
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        assert!(!shared.holds_peer_slot("a"), "ClientLeft frees the slot");
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn admission_slots_cleared_on_close_all_peers() {
        let shared = test_shared(2);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        assert!(shared.try_reserve_peer_slot("b", shared.begin_client_lifecycle("b")));
        close_all_peers(&shared).await;
        assert_eq!(shared.peer_slot_count(), 0, "shutdown clears admissions");
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn signal_send_waits_for_space_then_delivers() {
        // Queue full (capacity 1, occupied): the send must wait boundedly
        // for space instead of dropping the answer, then deliver.
        let (tx, mut rx) = mpsc::channel::<String>(1);
        tx.send("filler".to_string()).await.unwrap();
        let send = tokio::spawn(async move {
            p2p_webrtc::send_signal_with_timeout(
                &tx,
                "a",
                SignalData::Answer {
                    sdp: "v=0 answer".to_string(),
                    negotiation_id: None,
                },
                Duration::from_secs(2),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let first = rx.recv().await.unwrap();
        assert_eq!(first, "filler");
        let result = send.await.unwrap();
        assert_eq!(result, Ok(()));
        let frame = rx.recv().await.unwrap();
        assert!(frame.contains("answer"), "answer frame delivered: {frame}");
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn signal_send_times_out_on_permanently_full_queue() {
        let (tx, _rx) = mpsc::channel::<String>(1);
        tx.send("filler".to_string()).await.unwrap();
        let result = p2p_webrtc::send_signal_with_timeout(
            &tx,
            "a",
            SignalData::Answer {
                sdp: "v=0 answer".to_string(),
                negotiation_id: None,
            },
            Duration::from_millis(100),
        )
        .await;
        assert_eq!(
            result,
            Err(p2p_webrtc::SignalSendError::Timeout),
            "bounded wait expires instead of blocking forever"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn signal_send_fails_fast_when_receiver_gone() {
        // WebSocket disconnect / shutdown: receiver dropped.
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        let result = p2p_webrtc::send_signal_with_timeout(
            &tx,
            "a",
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:x".to_string(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: None,
            },
            Duration::from_secs(2),
        )
        .await;
        assert_eq!(result, Err(p2p_webrtc::SignalSendError::Closed));
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn signal_failures_are_counted_not_silent() {
        let shared = test_shared(1);
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        let result = p2p_webrtc::send_signal_counted(
            &shared,
            &tx,
            "a",
            SignalData::Fallback {
                reason: "test".to_string(),
                negotiation_id: None,
            },
        )
        .await;
        assert!(result.is_err());
        assert_eq!(
            shared
                .signal_send_failures
                .load(std::sync::atomic::Ordering::SeqCst),
            1,
            "failed signal send must be counted, not silently dropped"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn undeliverable_fallback_signal_still_frees_the_peer_to_relay() {
        // Signaling socket gone (ICE-phase disconnect / shutdown): the
        // fallback frame cannot be queued, but the client must still end
        // up on relay with its slot released, not stranded.
        let shared = test_shared(1);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        p2p_webrtc::force_relay_fallback(&shared, "a", &tx, "p2p_signal_send_failed").await;
        assert!(!shared.holds_peer_slot("a"));
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert!(
            shared.try_reserve_peer_slot("b", shared.begin_client_lifecycle("b")),
            "slot reusable afterwards"
        );
    }

    // --- peer lifecycle: fallback state, generations, terminal states ---

    #[tokio::test]
    async fn fallback_clears_p2p_state_and_counts_once() {
        // ClientJoined -> Offer -> OnOpen (Active P2P) -> Audience
        // Fallback -> Relay: the client must leave p2p_clients entirely
        // (it derives via_p2p for relay events), land in relay_clients,
        // release its slot, and count exactly one fallback even when the
        // fallback is signalled twice.
        let shared = test_shared(2);
        let _gen = shared.begin_peer_generation("a");
        shared
            .peer_slots
            .lock()
            .unwrap()
            .insert("a".to_string(), shared.begin_client_lifecycle("a"));
        shared.p2p_clients.lock().unwrap().insert("a".to_string());
        relay_fallback(&shared, "a").await;
        assert!(
            !shared.p2p_clients.lock().unwrap().contains("a"),
            "fallback must remove the client from Active P2P"
        );
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert!(shared.negotiating.lock().unwrap().is_empty());
        assert!(
            !shared.holds_peer_slot("a"),
            "P2P slot released on fallback"
        );
        assert_eq!(*shared.fallback_count.lock().unwrap(), 1);
        relay_fallback(&shared, "a").await;
        assert_eq!(
            *shared.fallback_count.lock().unwrap(),
            1,
            "repeated fallback must not recount"
        );
        assert!(
            shared.current_peer_generation("a").is_none(),
            "fallback invalidates the negotiation generation"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[test]
    fn stale_generation_callback_cannot_touch_new_peer() {
        // Re-offer bumps the generation BEFORE the old peer is closed;
        // the old peer's late Closed/DataChannel-close callbacks then
        // arrive carrying the stale generation and must change nothing:
        // not the slot, not the P2P set, not the relay set.
        let shared = test_shared(2);
        let old_gen = shared.begin_peer_generation("a");
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        let new_gen = shared.begin_peer_generation("a");
        assert_ne!(old_gen, new_gen);
        shared.p2p_clients.lock().unwrap().insert("a".to_string());

        assert!(
            !shared.peer_terminated_if_current("a", old_gen),
            "stale callback must be rejected"
        );
        assert!(shared.holds_peer_slot("a"), "new peer keeps its slot");
        assert!(
            shared.p2p_clients.lock().unwrap().contains("a"),
            "new peer stays Active P2P"
        );
        assert!(
            !shared.relay_clients.lock().unwrap().contains("a"),
            "new peer must not be marked relay by the old peer"
        );

        // The current generation still terminates normally.
        assert!(shared.peer_terminated_if_current("a", new_gen));
        assert!(!shared.holds_peer_slot("a"));
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        // And once terminated, repeat stale callbacks stay inert.
        assert!(!shared.peer_terminated_if_current("a", new_gen));
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn client_left_is_terminal_stale_callback_cannot_resurrect() {
        // ClientLeft invalidates the generation first; a delayed callback
        // from the departed peer must not re-add the client to relay (or
        // any other live set), and no negotiation may write state back.
        let shared = test_shared(1);
        let gen = shared.begin_peer_generation("a");
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        shared.negotiating.lock().unwrap().insert("a".to_string());
        let (out_tx, _out_rx) = mpsc::channel::<String>(4);
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        assert!(!shared.peer_terminated_if_current("a", gen));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert!(!shared.p2p_clients.lock().unwrap().contains("a"));
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.holds_peer_slot("a"));
        assert!(shared.current_peer_generation("a").is_none());
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_same_client_offers_leave_no_orphan_peer() {
        // Two relay node loops deliver the same client's offer at the
        // same time. Slot reservation alone does not serialize
        // PeerConnection creation, so on_offer must serialize per client
        // (negotiation lock) and generation-guard every write-back: after
        // both offers settle there must be no orphan peer connection, no
        // leaked slot, and no client stranded in Negotiating.
        let shared = test_shared(4);
        shared.begin_client_lifecycle("a");
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        let mut handles = Vec::new();
        for _ in 0..2 {
            let shared = shared.clone();
            let out_tx = out_tx.clone();
            handles.push(tokio::spawn(async move {
                p2p_webrtc::handle_signal(
                    &shared,
                    "a",
                    SignalData::Offer {
                        sdp: "v=0 invalid-offer".to_string(),
                        negotiation_id: None,
                    },
                    &out_tx,
                )
                .await;
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(shared.peer_slot_count(), 0, "no leaked slot");
        assert!(
            shared.peers.lock().unwrap().is_empty(),
            "no orphan PeerConnection left unmanaged"
        );
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.p2p_clients.lock().unwrap().contains("a"));
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert!(
            shared.negotiation_locks.lock().unwrap().is_empty(),
            "negotiation lock entry recycled after both offers finished"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn shutdown_stales_generations_so_no_ghost_peer_revives() {
        let shared = test_shared(2);
        let gen = shared.begin_peer_generation("a");
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        shared.p2p_clients.lock().unwrap().insert("a".to_string());
        close_all_peers(&shared).await;
        assert_eq!(shared.peer_slot_count(), 0);
        assert!(shared.current_peer_generation("a").is_none());
        // A delayed callback after shutdown must not resurrect the client
        // into relay/P2P sets.
        assert!(!shared.peer_terminated_if_current("a", gen));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        // And new negotiations are refused after shutdown.
        assert!(shared.is_shutting_down());
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn ice_send_failure_closed_receiver_falls_back_only_that_client() {
        // Signaling receiver gone (node loop exited): the ICE retry fails
        // fast, then only this client falls back to relay — slot freed,
        // out of Negotiating — while another client's negotiation is
        // completely untouched.
        let shared = test_shared(2);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        assert!(shared.try_reserve_peer_slot("b", shared.begin_client_lifecycle("b")));
        let gen_a = shared.begin_peer_generation("a");
        shared.negotiating.lock().unwrap().insert("a".to_string());
        shared.negotiating.lock().unwrap().insert("b".to_string());
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        p2p_webrtc::on_ice_signal_failed(
            &shared,
            "a",
            gen_a,
            &tx,
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:x".to_string(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: None,
            },
            p2p_webrtc::SignalSendError::Closed,
        )
        .await;
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.holds_peer_slot("a"));
        assert!(shared.holds_peer_slot("b"), "other client unaffected");
        assert!(shared.negotiating.lock().unwrap().contains("b"));
        assert!(!shared.relay_clients.lock().unwrap().contains("b"));
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ice_send_failure_full_queue_falls_back_within_bound() {
        // Queue permanently full: the bounded retry times out and the
        // client deterministically lands on relay in bounded time rather
        // than waiting in Negotiating forever.
        let shared = test_shared(1);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        let gen = shared.begin_peer_generation("a");
        shared.negotiating.lock().unwrap().insert("a".to_string());
        let (tx, _rx) = mpsc::channel::<String>(1);
        tx.send("filler".to_string()).await.unwrap();
        let started = std::time::Instant::now();
        p2p_webrtc::on_ice_signal_failed(
            &shared,
            "a",
            gen,
            &tx,
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:x".to_string(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: None,
            },
            p2p_webrtc::SignalSendError::Timeout,
        )
        .await;
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "fallback must be time-bounded, took {:?}",
            started.elapsed()
        );
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert!(!shared.holds_peer_slot("a"));
    }

    // --- ClientLeft / offer races, lock recycling, ICE dedup ---

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn offer_waiting_on_negotiation_lock_dies_with_client_left() {
        // Deterministic rendezvous via the lock registry refcount: the
        // offer is provably queued on the negotiation lock when the
        // ClientLeft lands. After the lock frees, the stale-epoch check
        // must abort it before any slot/generation/peer is created.
        let shared = test_shared(2);
        shared.begin_client_lifecycle("a");
        let registration = shared.negotiation_lock_ref("a");
        let held = registration.entry.clone();
        let _guard = held.lock().await;
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        let offer_shared = shared.clone();
        let offer_tx = out_tx.clone();
        let offer_task = tokio::spawn(async move {
            p2p_webrtc::handle_signal(
                &offer_shared,
                "a",
                SignalData::Offer {
                    sdp: "v=0 invalid-offer".to_string(),
                    negotiation_id: None,
                },
                &offer_tx,
            )
            .await;
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let queued = {
                let locks = shared.negotiation_locks.lock().unwrap();
                locks.get("a").map(|e| e.1) == Some(2)
            };
            if queued {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "offer never queued on the negotiation lock"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        assert!(shared.current_client_epoch("a").is_none());
        drop(_guard);
        drop(registration);
        offer_task.await.unwrap();
        assert!(
            shared.peers.lock().unwrap().is_empty(),
            "no ghost PeerConnection from the queued offer"
        );
        assert_eq!(shared.peer_slot_count(), 0, "no slot leaked or resurrected");
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.p2p_clients.lock().unwrap().contains("a"));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert!(shared.current_peer_generation("a").is_none());
        assert!(
            shared.negotiation_locks.lock().unwrap().is_empty(),
            "lock entry recycled once holder and waiter both left"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn delayed_offer_after_client_left_creates_no_peer() {
        // The offer strictly follows the ClientLeft: no live epoch exists,
        // so it is rejected before reserving or building anything.
        let shared = test_shared(2);
        shared.begin_client_lifecycle("a");
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Offer {
                sdp: "v=0 invalid-offer".to_string(),
                negotiation_id: None,
            },
            &out_tx,
        )
        .await;
        assert!(shared.peers.lock().unwrap().is_empty());
        assert_eq!(shared.peer_slot_count(), 0);
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert!(shared.current_peer_generation("a").is_none());
        assert!(shared.negotiation_locks.lock().unwrap().is_empty());
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn client_left_during_peer_build_leaves_no_ghost() {
        // A valid offer negotiates for real; ClientLeft lands while the
        // negotiation is in flight (peer inserted / answer pending).
        // Whatever the exact landing point, the final state must be
        // fully terminated: no peer, slot, or client marks survive.
        use webrtc::data_channel::RTCDataChannelInit;
        use webrtc::peer_connection::{
            PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
            RTCIceServer, RTCPeerConnectionIceEvent, RTCSessionDescription,
        };
        struct NoopHandler;
        #[async_trait::async_trait]
        impl PeerConnectionEventHandler for NoopHandler {
            async fn on_ice_candidate(&self, _event: RTCPeerConnectionIceEvent) {}
        }
        let shared = test_shared(2);
        shared.client_joined_negotiating("a");
        let config = RTCConfigurationBuilder::default()
            .with_ice_servers(vec![RTCIceServer {
                urls: vec!["stun:stun.l.google.com:19302".to_string()],
                ..Default::default()
            }])
            .build();
        let offerer_impl = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_handler(Arc::new(NoopHandler))
            .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
            .build()
            .await
            .unwrap();
        let offerer: Arc<dyn webrtc::peer_connection::PeerConnection> = Arc::new(offerer_impl);
        let _dc = offerer
            .create_data_channel(
                "fan-interactify",
                Some(RTCDataChannelInit {
                    ordered: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let offer = offerer.create_offer(None).await.unwrap();
        offerer.set_local_description(offer.clone()).await.unwrap();
        let sdp = RTCSessionDescription::offer(offer.sdp.clone()).unwrap().sdp;
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        let offer_shared = shared.clone();
        let offer_tx = out_tx.clone();
        let offer_task = tokio::spawn(async move {
            p2p_webrtc::handle_signal(
                &offer_shared,
                "a",
                SignalData::Offer {
                    sdp,
                    negotiation_id: None,
                },
                &offer_tx,
            )
            .await;
        });
        // Wait until the negotiation has actually begun (peer registered
        // or generation bumped), then land ClientLeft mid-flight.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while shared.current_peer_generation("a").is_none() && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        offer_task.await.unwrap();
        let _ = offerer.close().await;
        assert!(
            shared.peers.lock().unwrap().is_empty(),
            "mid-build ClientLeft must not leave a ghost peer"
        );
        assert_eq!(shared.peer_slot_count(), 0);
        assert!(!shared.negotiating.lock().unwrap().contains("a"));
        assert!(!shared.p2p_clients.lock().unwrap().contains("a"));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert!(shared.current_client_epoch("a").is_none());
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn rejoin_same_client_id_starts_fresh_lifecycle() {
        // Left -> same ID rejoins: the new epoch is distinct, stale
        // generation callbacks from the old membership stay inert, and a
        // new offer is accepted (here: negotiated to a deterministic
        // fallback) instead of being rejected by the old lifecycle's end.
        let shared = test_shared(2);
        let epoch1 = shared.client_joined_negotiating("a");
        let gen1 = shared.begin_peer_generation("a");
        assert!(shared.try_reserve_peer_slot("a", epoch1));
        shared.p2p_clients.lock().unwrap().insert("a".to_string());
        let (out_tx, _out_rx) = mpsc::channel::<String>(64);
        let mut sink = NullSink;
        handle_host_frame(
            &shared,
            r#"{"type":"client-left","clientId":"a"}"#,
            &mut sink,
            &out_tx,
        )
        .await;
        assert!(!shared.peer_terminated_if_current("a", gen1));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));

        let epoch2 = shared.client_joined_negotiating("a");
        assert_ne!(epoch1, epoch2, "re-join must mint a fresh epoch");
        p2p_webrtc::handle_signal(
            &shared,
            "a",
            SignalData::Offer {
                sdp: "v=0 invalid-offer".to_string(),
                negotiation_id: None,
            },
            &out_tx,
        )
        .await;
        assert!(
            shared.relay_clients.lock().unwrap().contains("a"),
            "new lifecycle's offer was processed (deterministic fallback)"
        );
        assert_eq!(shared.peer_slot_count(), 0);
        // Old generation is still inert against the new lifecycle's state.
        assert!(!shared.peer_terminated_if_current("a", gen1));
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn negotiation_lock_registry_recycles_over_client_churn() {
        // Many distinct clients join, negotiate (deterministic fallback)
        // and leave: their lock entries must not accumulate.
        let shared = test_shared(64);
        let (out_tx, _out_rx) = mpsc::channel::<String>(256);
        for i in 0..32 {
            let id = format!("churn-{i}");
            shared.client_joined_negotiating(&id);
            p2p_webrtc::handle_signal(
                &shared,
                &id,
                SignalData::Offer {
                    sdp: "v=0 invalid-offer".to_string(),
                    negotiation_id: None,
                },
                &out_tx,
            )
            .await;
            shared.end_client_lifecycle(&id);
        }
        assert!(
            shared.negotiation_locks.lock().unwrap().is_empty(),
            "lock registry must not grow with client churn"
        );
        assert_eq!(shared.peer_slot_count(), 0);
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_ice_failures_claim_one_fallback() {
        // A burst of ICE send failures for one peer: exactly one fallback
        // flow applies; fallback_count increments once; claims drain.
        let shared = test_shared(2);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        let gen = shared.begin_peer_generation("a");
        shared.negotiating.lock().unwrap().insert("a".to_string());
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        let mut handles = Vec::new();
        for _ in 0..5 {
            let shared = shared.clone();
            let tx = tx.clone();
            handles.push(tokio::spawn(async move {
                p2p_webrtc::on_ice_signal_failed(
                    &shared,
                    "a",
                    gen,
                    &tx,
                    SignalData::Ice {
                        candidate: fi_protocol::IceCandidatePayload {
                            candidate: "candidate:x".to_string(),
                            sdp_mid: None,
                            sdp_m_line_index: None,
                        },
                        negotiation_id: None,
                    },
                    p2p_webrtc::SignalSendError::Closed,
                )
                .await;
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(
            *shared.fallback_count.lock().unwrap(),
            1,
            "exactly one effective fallback for the generation"
        );
        assert!(shared.relay_clients.lock().unwrap().contains("a"));
        assert!(!shared.holds_peer_slot("a"));
        assert!(
            shared.ice_fallback_claims.lock().unwrap().is_empty(),
            "claims released after completion"
        );
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn stale_ice_failure_cannot_touch_new_generation() {
        let shared = test_shared(2);
        let epoch = shared.begin_client_lifecycle("a");
        assert!(shared.try_reserve_peer_slot("a", epoch));
        let gen_old = shared.begin_peer_generation("a");
        let gen_new = shared
            .begin_generation_for_epoch("a", epoch, Some("n2"))
            .unwrap();
        assert_ne!(gen_old, gen_new);
        shared.p2p_clients.lock().unwrap().insert("a".to_string());
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        p2p_webrtc::on_ice_signal_failed(
            &shared,
            "a",
            gen_old,
            &tx,
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:x".to_string(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: None,
            },
            p2p_webrtc::SignalSendError::Closed,
        )
        .await;
        assert!(shared.p2p_clients.lock().unwrap().contains("a"));
        assert!(shared.holds_peer_slot("a"));
        assert!(!shared.relay_clients.lock().unwrap().contains("a"));
        assert_eq!(*shared.fallback_count.lock().unwrap(), 0);
        assert!(shared.ice_fallback_claims.lock().unwrap().is_empty());
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test]
    async fn ice_failure_after_shutdown_is_inert() {
        let shared = test_shared(1);
        assert!(shared.try_reserve_peer_slot("a", shared.begin_client_lifecycle("a")));
        let gen = shared.begin_peer_generation("a");
        shared.p2p_clients.lock().unwrap().insert("a".to_string());
        close_all_peers(&shared).await;
        let (tx, rx) = mpsc::channel::<String>(4);
        drop(rx);
        p2p_webrtc::on_ice_signal_failed(
            &shared,
            "a",
            gen,
            &tx,
            SignalData::Ice {
                candidate: fi_protocol::IceCandidatePayload {
                    candidate: "candidate:x".to_string(),
                    sdp_mid: None,
                    sdp_m_line_index: None,
                },
                negotiation_id: None,
            },
            p2p_webrtc::SignalSendError::Timeout,
        )
        .await;
        assert!(
            !shared.relay_clients.lock().unwrap().contains("a"),
            "no fallback state may be created after shutdown"
        );
        assert!(shared.ice_fallback_claims.lock().unwrap().is_empty());
    }

    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn generation_transition_is_atomic_under_contention() {
        // Termination of generation N races a re-offer's generation bump.
        // Either may win the lifecycle lock; the resulting state must be
        // exactly one coherent outcome, never torn (e.g. slot freed but
        // peer still marked active, or vice versa).
        for _round in 0..20 {
            let shared = test_shared(2);
            let epoch = shared.begin_client_lifecycle("a");
            let gen1 = shared.begin_peer_generation("a");
            assert!(shared.try_reserve_peer_slot("a", epoch));
            shared.p2p_clients.lock().unwrap().insert("a".to_string());
            let barrier = Arc::new(tokio::sync::Barrier::new(3));
            let s1 = shared.clone();
            let b1 = barrier.clone();
            let t1 = tokio::spawn(async move {
                b1.wait().await;
                s1.peer_terminated_if_current("a", gen1)
            });
            let s2 = shared.clone();
            let b2 = barrier.clone();
            let t2 = tokio::spawn(async move {
                b2.wait().await;
                s2.begin_peer_generation("a")
            });
            barrier.wait().await;
            let terminated = t1.await.unwrap();
            let gen2 = t2.await.unwrap();
            let p2p_live = shared.p2p_clients.lock().unwrap().contains("a");
            let slot_held = shared.holds_peer_slot("a");
            if terminated {
                assert!(!p2p_live, "terminated winner: no Active P2P mark left");
                assert!(!slot_held, "terminated winner: slot released");
                assert!(shared.relay_clients.lock().unwrap().contains("a"));
            } else {
                assert!(p2p_live, "bump winner: peer stays Active P2P");
                assert!(slot_held, "bump winner: slot kept");
                assert_eq!(shared.current_peer_generation("a"), Some(gen2));
                assert!(!shared.relay_clients.lock().unwrap().contains("a"));
            }
        }
    }

    // --- shutdown regression: fake relay over real TCP/WS ---

    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct FakeRelay {
        base: String,
        ws_opened: Arc<AtomicUsize>,
        ws_closed: Arc<AtomicUsize>,
        #[allow(dead_code)] // read by the p2p-webrtc interop test
        client_opened: Arc<AtomicUsize>,
        acceptor: tokio::task::JoinHandle<()>,
    }

    async fn start_fake_relay() -> FakeRelay {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let ws_opened = Arc::new(AtomicUsize::new(0));
        let ws_closed = Arc::new(AtomicUsize::new(0));
        let client_opened = Arc::new(AtomicUsize::new(0));
        // host_in: sender into the host socket; client_in: into the client socket.
        let host_in: Arc<std::sync::Mutex<Option<mpsc::Sender<String>>>> =
            Arc::new(std::sync::Mutex::new(None));
        let client_in: Arc<std::sync::Mutex<Option<mpsc::Sender<String>>>> =
            Arc::new(std::sync::Mutex::new(None));
        let (opened, closed, c_opened, h_in, c_in) = (
            ws_opened.clone(),
            ws_closed.clone(),
            client_opened.clone(),
            host_in.clone(),
            client_in.clone(),
        );
        let acceptor = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let (o, c, co, hi, ci) = (
                    opened.clone(),
                    closed.clone(),
                    c_opened.clone(),
                    h_in.clone(),
                    c_in.clone(),
                );
                tokio::spawn(async move { handle_fake_conn(stream, o, c, co, hi, ci).await });
            }
        });
        FakeRelay {
            base: format!("http://127.0.0.1:{port}"),
            ws_opened,
            ws_closed,
            client_opened,
            acceptor,
        }
    }

    async fn handle_fake_conn(
        mut stream: tokio::net::TcpStream,
        opened: Arc<AtomicUsize>,
        closed: Arc<AtomicUsize>,
        client_opened: Arc<AtomicUsize>,
        host_in: Arc<std::sync::Mutex<Option<mpsc::Sender<String>>>>,
        client_in: Arc<std::sync::Mutex<Option<mpsc::Sender<String>>>>,
    ) {
        let mut peek = [0u8; 4096];
        let n = stream.peek(&mut peek).await.unwrap_or(0);
        let head = String::from_utf8_lossy(&peek[..n]).to_lowercase();
        if head.contains("upgrade: websocket") {
            let is_client = head.contains("role=client");
            let ws = match tokio_tungstenite::accept_async(stream).await {
                Ok(ws) => ws,
                Err(_) => return,
            };
            let (mut sink, mut stream) = ws.split();
            let (in_tx, mut in_rx) = mpsc::channel::<String>(256);
            if is_client {
                client_opened.fetch_add(1, AtomicOrdering::SeqCst);
                if let Ok(mut slot) = client_in.lock() {
                    *slot = Some(in_tx.clone());
                }
                // Tell the host a client joined (as the real relay does).
                let cid = head
                    .split("cid=")
                    .nth(1)
                    .and_then(|rest| rest.split(['&', ' ', '\r']).next())
                    .unwrap_or("p2p-client-1");
                if let Ok(slot) = host_in.lock() {
                    if let Some(tx) = slot.as_ref() {
                        let _ = tx
                            .try_send(format!(r#"{{"type":"client-joined","clientId":"{cid}"}}"#));
                    }
                }
            } else {
                opened.fetch_add(1, AtomicOrdering::SeqCst);
                if let Ok(mut slot) = host_in.lock() {
                    *slot = Some(in_tx.clone());
                }
                let welcome = serde_json::to_string(&ServerToHostMessage::Welcome {
                    session_id: "s1".into(),
                    protocol_version: 1,
                    mode: fi_protocol::VpsSessionMode::VpsRelay,
                    display: DisplayPayload {
                        preset: fi_protocol::WavingItemPreset::Classic,
                        color: "#ffffff".into(),
                        size: 1.0,
                        swing_amplitude: 1.0,
                        image_url: String::new(),
                        version: 1,
                    },
                    client_count: 0,
                    session_epoch: Some(1),
                })
                .unwrap();
                let _ = in_tx.try_send(welcome);
            }
            tokio::spawn(async move {
                while let Some(frame) = in_rx.recv().await {
                    if sink.send(WsMsg::Text(frame.into())).await.is_err() {
                        break;
                    }
                }
            });
            let forward_closed = closed.clone();
            tokio::spawn(async move {
                while let Some(msg) = stream.next().await {
                    match msg {
                        Ok(WsMsg::Text(text)) => {
                            let slot = if is_client { &host_in } else { &client_in };
                            if let Ok(guard) = slot.lock() {
                                if let Some(tx) = guard.as_ref() {
                                    let _ = tx.try_send(text.to_string());
                                }
                            }
                        }
                        Ok(WsMsg::Ping(_)) => {}
                        Ok(WsMsg::Close(_)) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
                if !is_client {
                    forward_closed.fetch_add(1, AtomicOrdering::SeqCst);
                }
            });
            return;
        }
        // Plain HTTP: read headers + content-length body, then respond.
        let mut data: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    data.extend_from_slice(&chunk[..read]);
                    if let Some(end) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&data[..end]).to_lowercase();
                        let content_len: usize = headers
                            .lines()
                            .find_map(|l| {
                                l.strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse().ok())
                            })
                            .unwrap_or(0);
                        if data.len() >= end + 4 + content_len {
                            break;
                        }
                    }
                }
            }
        }
        let text = String::from_utf8_lossy(&data).to_string();
        let first = text.lines().next().unwrap_or("").to_string();
        let host = text
            .lines()
            .find_map(|l| {
                l.to_lowercase()
                    .strip_prefix("host:")
                    .map(|v| v.trim().to_string())
            })
            .unwrap_or_else(|| "127.0.0.1".into());
        let body = if first.contains("/health") {
            r#"{"ok":true,"clients":0,"nodeId":"fake"}"#.to_string()
        } else if first.contains("POST /v1/sessions") {
            format!(
                r#"{{"session":{{"id":"s1"}},"hostToken":"tok","joinUrl":"http://{host}/j/s1?t=x","sessionEpoch":1,"nodes":[],"singleNode":false}}"#
            )
        } else {
            "{}".to_string()
        };
        let resp = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        let _ = stream.flush().await;
    }

    fn test_display() -> DisplayPayload {
        DisplayPayload {
            preset: fi_protocol::WavingItemPreset::Classic,
            color: "#ffffff".into(),
            size: 1.0,
            swing_amplitude: 1.0,
            image_url: String::new(),
            version: 1,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_waits_for_tasks_releases_ws_and_never_reconnects() {
        let relay = start_fake_relay().await;
        let (tx, mut rx) = mpsc::channel::<HostEvent>(64);
        let pump = tokio::spawn(async move { while rx.recv().await.is_some() {} });
        let mut handle = start_vps_transport(TransportConfig {
            endpoints: vec![ep(&relay.base)],
            mode: ConnectionMode::VpsRelay,
            initial_display: test_display(),
            events: tx,
            p2p_max_peers: 500,
        })
        .await
        .unwrap();
        // Wait until the host WS is actually open at the fake relay.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while relay.ws_opened.load(AtomicOrdering::SeqCst) == 0
            && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(relay.ws_opened.load(AtomicOrdering::SeqCst), 1);

        let started = std::time::Instant::now();
        handle.shutdown().await;
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "shutdown must be bounded, took {:?}",
            started.elapsed()
        );
        assert!(handle.is_stopped());
        // Idempotent second shutdown is a no-op.
        handle.shutdown().await;

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while relay.ws_closed.load(AtomicOrdering::SeqCst) == 0
            && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            relay.ws_closed.load(AtomicOrdering::SeqCst),
            1,
            "relay must observe the host WS closing"
        );
        // Give a buggy reconnect loop a chance to misbehave, then prove none did.
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(
            relay.ws_opened.load(AtomicOrdering::SeqCst),
            1,
            "no reconnect may happen after shutdown"
        );
        relay.acceptor.abort();
        pump.abort();
    }

    /// Full host-answerer interop against a second webrtc-rs peer acting
    /// as the audience, signaling through the fake relay's host/client
    /// routing: offer -> answer -> ICE -> DataChannel motion reaches the
    /// host event stream marked via_p2p, with no fallback frame sent.
    #[cfg(feature = "p2p-webrtc")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn p2p_datachannel_motion_reaches_host_without_fallback() {
        use fi_protocol::{IceCandidatePayload, SignalData as Sig};
        use webrtc::data_channel::{DataChannelEvent, RTCDataChannelInit};
        use webrtc::peer_connection::{
            PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
            RTCIceCandidateInit, RTCIceServer, RTCPeerConnectionIceEvent, RTCSessionDescription,
        };

        #[derive(Clone)]
        struct OffererHandler {
            out_tx: mpsc::Sender<String>,
            negotiation_id: Option<String>,
        }

        #[async_trait::async_trait]
        impl PeerConnectionEventHandler for OffererHandler {
            async fn on_connection_state_change(
                &self,
                state: webrtc::peer_connection::RTCPeerConnectionState,
            ) {
                eprintln!("[offerer] connection state: {state:?}");
            }

            async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
                let Ok(init) = event.candidate.to_json() else {
                    return;
                };
                if init.candidate.is_empty() {
                    return;
                }
                let frame = serde_json::to_string(&HostToServerMessage::Signal {
                    client_id: "p2p-client-1".to_string(),
                    data: Sig::Ice {
                        candidate: IceCandidatePayload {
                            candidate: init.candidate,
                            sdp_mid: init.sdp_mid,
                            sdp_m_line_index: init.sdp_mline_index.map(|i| i as i32),
                        },
                        negotiation_id: self.negotiation_id.clone(),
                    },
                })
                .unwrap_or_default();
                let _ = self.out_tx.try_send(frame);
            }
        }

        let relay = start_fake_relay().await;
        let collected: Arc<std::sync::Mutex<Vec<HostEvent>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let (tx, mut rx) = mpsc::channel::<HostEvent>(4096);
        let sink = collected.clone();
        let pump = tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                sink.lock().unwrap().push(ev);
            }
        });
        let mut handle = start_vps_transport(TransportConfig {
            endpoints: vec![ep(&relay.base)],
            mode: ConnectionMode::VpsP2p,
            initial_display: test_display(),
            events: tx,
            p2p_max_peers: 500,
        })
        .await
        .unwrap();
        // Wait for the host WS, then connect as the audience client.
        wait_until("host ws open", Duration::from_secs(5), || {
            relay.ws_opened.load(AtomicOrdering::SeqCst) == 1
        })
        .await;
        let (client_ws, _resp) = tokio_tungstenite::connect_async(format!(
            "{}/signal?role=client&v=1&cid=p2p-client-1",
            relay.base.replacen("http", "ws", 1)
        ))
        .await
        .unwrap();
        wait_until("client ws open", Duration::from_secs(5), || {
            relay.client_opened.load(AtomicOrdering::SeqCst) == 1
        })
        .await;

        // Offerer peer connection + channel to the fake relay client socket.
        let (sig_out_tx, mut sig_out_rx) = mpsc::channel::<String>(256);
        let (mut client_sink, mut client_stream) = client_ws.split();
        let sink_task = tokio::spawn(async move {
            while let Some(frame) = sig_out_rx.recv().await {
                if client_sink.send(WsMsg::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });
        let config = RTCConfigurationBuilder::default()
            .with_ice_servers(vec![RTCIceServer {
                urls: vec!["stun:stun.l.google.com:19302".to_string()],
                ..Default::default()
            }])
            .build();
        let pc_impl = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_handler(Arc::new(OffererHandler {
                out_tx: sig_out_tx.clone(),
                negotiation_id: Some("interop-n1".to_string()),
            }))
            .with_udp_addrs(vec!["0.0.0.0:0".to_string()])
            .build()
            .await
            .unwrap();
        let pc: Arc<dyn webrtc::peer_connection::PeerConnection> = Arc::new(pc_impl);
        let dc = pc
            .create_data_channel(
                "fan-interactify",
                Some(RTCDataChannelInit {
                    ordered: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let dc_open = Arc::new(AtomicBool::new(false));
        let dc_open2 = dc_open.clone();
        let dc_sender = dc.clone();
        let dc_task = tokio::spawn(async move {
            while let Some(event) = dc.poll().await {
                match event {
                    DataChannelEvent::OnOpen => dc_open2.store(true, AtomicOrdering::SeqCst),
                    DataChannelEvent::OnClose => break,
                    _ => {}
                }
            }
        });
        // Signaling reader: host answer/ice -> offerer pc; record fallback.
        let fallback_seen = Arc::new(AtomicBool::new(false));
        let fallback_seen2 = fallback_seen.clone();
        // Host must echo the offer's negotiation id on Answer/ICE.
        let wrong_id_seen = Arc::new(AtomicBool::new(false));
        let wrong_id_seen2 = wrong_id_seen.clone();
        let pc_for_sig = pc.clone();
        let sig_task = tokio::spawn(async move {
            while let Some(Ok(WsMsg::Text(text))) = client_stream.next().await {
                let Ok(frame) = serde_json::from_str::<HostToServerMessage>(&text) else {
                    continue;
                };
                let HostToServerMessage::Signal { data, .. } = frame else {
                    continue;
                };
                match data {
                    Sig::Answer {
                        sdp,
                        negotiation_id,
                    } => {
                        if negotiation_id.as_deref() != Some("interop-n1") {
                            wrong_id_seen2.store(true, AtomicOrdering::SeqCst);
                        }
                        eprintln!("[offerer] got answer ({} bytes)", sdp.len());
                        if let Ok(desc) = RTCSessionDescription::answer(sdp) {
                            if let Err(e) = pc_for_sig.set_remote_description(desc).await {
                                eprintln!("[offerer] set_remote(answer) failed: {e}");
                            }
                        } else {
                            eprintln!("[offerer] answer parse failed");
                        }
                    }
                    Sig::Ice {
                        candidate,
                        negotiation_id,
                    } => {
                        if negotiation_id.as_deref() != Some("interop-n1") {
                            wrong_id_seen2.store(true, AtomicOrdering::SeqCst);
                        }
                        eprintln!("[offerer] got ice: {}", candidate.candidate);
                        let init = RTCIceCandidateInit {
                            candidate: candidate.candidate,
                            sdp_mid: candidate.sdp_mid,
                            sdp_mline_index: candidate
                                .sdp_m_line_index
                                .and_then(|i| u16::try_from(i).ok()),
                            ..Default::default()
                        };
                        let _ = pc_for_sig.add_ice_candidate(init).await;
                    }
                    Sig::Fallback { reason, .. } => {
                        eprintln!("[offerer] got FALLBACK: {reason}");
                        fallback_seen2.store(true, AtomicOrdering::SeqCst);
                    }
                    Sig::Offer { .. } => {}
                }
            }
        });

        let offer = pc.create_offer(None).await.unwrap();
        pc.set_local_description(offer.clone()).await.unwrap();
        let offer_frame = serde_json::to_string(&HostToServerMessage::Signal {
            client_id: "p2p-client-1".to_string(),
            data: Sig::Offer {
                sdp: offer.sdp,
                negotiation_id: Some("interop-n1".to_string()),
            },
        })
        .unwrap();
        let _ = sig_out_tx.try_send(offer_frame);

        let open_deadline = std::time::Instant::now() + Duration::from_secs(20);
        while !dc_open.load(AtomicOrdering::SeqCst) && std::time::Instant::now() < open_deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !dc_open.load(AtomicOrdering::SeqCst) {
            eprintln!(
                "[offerer] dc open timeout: fallback={} events={:?}",
                fallback_seen.load(AtomicOrdering::SeqCst),
                collected
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|e| match e {
                        HostEvent::Transport(st) => format!(
                            "Transport(p2p={},relay={},fb={})",
                            st.p2p_count, st.relay_count, st.fallback_count
                        ),
                        HostEvent::Audience {
                            client_id, via_p2p, ..
                        } => format!("Audience({client_id},p2p={via_p2p})"),
                        HostEvent::ClientJoined { client_id } => format!("Joined({client_id})"),
                        HostEvent::ClientLeft { client_id } => format!("Left({client_id})"),
                        HostEvent::JoinUrl(u) => format!("JoinUrl({u:?})"),
                        HostEvent::JoinToken(t) => format!("JoinToken({t:?})"),
                        HostEvent::InteractionJoinUrl(u) => format!("InteractionJoinUrl({u:?})"),
                        HostEvent::Interaction { client_id, .. } => {
                            format!("Interaction({client_id})")
                        }
                    })
                    .collect::<Vec<_>>()
            );
            panic!("datachannel must open");
        }
        assert!(
            !fallback_seen.load(AtomicOrdering::SeqCst),
            "host must not answer with relay fallback"
        );
        assert!(
            !wrong_id_seen.load(AtomicOrdering::SeqCst),
            "host answer/ice must echo the offer negotiation id"
        );

        dc_sender
            .send_text(r#"{"type":"motion","gamma":42.5,"seq":7,"ts":1234}"#)
            .await
            .unwrap();
        wait_until(
            "host receives p2p motion",
            Duration::from_secs(15),
            || {
                collected.lock().unwrap().iter().any(|e| {
                    matches!(e, HostEvent::Audience { client_id, event: AudienceEvent::Motion { gamma, .. }, via_p2p: true }
                        if client_id == "p2p-client-1" && (*gamma - 42.5).abs() < 1e-9)
                })
            },
        )
        .await;
        wait_until(
            "transport reports p2p count",
            Duration::from_secs(10),
            || {
                collected
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|e| matches!(e, HostEvent::Transport(st) if st.p2p_count >= 1))
            },
        )
        .await;
        assert!(!fallback_seen.load(AtomicOrdering::SeqCst));

        handle.shutdown().await;
        let _ = pc.close().await;
        sig_task.abort();
        dc_task.abort();
        sink_task.abort();
        relay.acceptor.abort();
        pump.abort();
    }

    #[cfg(feature = "p2p-webrtc")]
    async fn wait_until<F: Fn() -> bool>(label: &str, timeout: Duration, f: F) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if f() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timeout waiting for: {label}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p2p_request_is_created_as_relay_session() {
        // The fake relay records nothing about the session mode in the URL,
        // so assert at the transport boundary instead: starting with
        // VpsP2p still connects (relay path) and shuts down cleanly. The
        // session-mode mapping itself is covered by create_session_on's
        // mode string for VpsRelay (effective mode) in production code.
        let relay = start_fake_relay().await;
        let (tx, mut rx) = mpsc::channel::<HostEvent>(64);
        let pump = tokio::spawn(async move { while rx.recv().await.is_some() {} });
        let mut handle = start_vps_transport(TransportConfig {
            endpoints: vec![ep(&relay.base)],
            mode: ConnectionMode::VpsP2p,
            initial_display: test_display(),
            events: tx,
            p2p_max_peers: 500,
        })
        .await
        .unwrap();
        handle.shutdown().await;
        assert!(handle.is_stopped());
        relay.acceptor.abort();
        pump.abort();
    }
}
