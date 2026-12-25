//! In-memory session store + display rules.
use fi_protocol::{
    AudienceEvent, DisplayPayload, InteractionSnapshot, RelayBatchItem, VpsSessionMode,
    WavingItemPreset,
};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq)]
pub struct StoredDisplay {
    pub preset: WavingItemPreset,
    pub color: String,
    pub size: f64,
    pub swing_amplitude: f64,
    pub version: u64,
}

impl Default for StoredDisplay {
    fn default() -> Self {
        Self {
            preset: WavingItemPreset::Classic,
            color: "#7dd3fc".into(),
            size: 1.0,
            swing_amplitude: 1.0,
            version: 1,
        }
    }
}

fn clamp(v: f64, min: f64, max: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v.clamp(min, max)
    } else {
        fallback
    }
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// Normalize and clamp a display payload.
pub fn normalize_display(value: &Value) -> Option<StoredDisplay> {
    let obj = value.as_object()?;
    let preset = if obj.get("preset").and_then(|v| v.as_str()) == Some("custom") {
        WavingItemPreset::Custom
    } else {
        WavingItemPreset::Classic
    };
    let color = obj
        .get("color")
        .and_then(|v| v.as_str())
        .filter(|s| is_hex_color(s))
        .unwrap_or("#7dd3fc")
        .to_string();
    let num = |k: &str, lo: f64, hi: f64, fb: f64| {
        clamp(
            obj.get(k).and_then(|v| v.as_f64()).unwrap_or(f64::NAN),
            lo,
            hi,
            fb,
        )
    };
    let version_raw = num("version", 1.0, f64::MAX, 1.0);
    Some(StoredDisplay {
        preset,
        color,
        size: num("size", 0.5, 1.8, 1.0),
        swing_amplitude: num("swingAmplitude", 0.4, 1.8, 1.0),
        version: (version_raw.floor() as u64).max(1),
    })
}

pub fn public_display(session_id: &str, d: &StoredDisplay, has_asset: bool) -> DisplayPayload {
    DisplayPayload {
        preset: d.preset,
        color: d.color.clone(),
        size: d.size,
        swing_amplitude: d.swing_amplitude,
        image_url: if has_asset {
            format!("/v1/sessions/{session_id}/asset?v={}", d.version)
        } else {
            "/lightStick.png".into()
        },
        version: d.version,
    }
}

#[allow(dead_code)] // id/ip retained for parity with TS RelayClient
pub struct ClientConn {
    pub id: String,
    pub ip: String,
    pub joined_at: u64,
    pub last_seq: i64,
    pub window_start: u64,
    pub window_count: u32,
    pub interaction_window_start: u64,
    pub interaction_window_count: u32,
    pub tx: mpsc::Sender<String>,
}

pub struct Session {
    pub id: String,
    pub mode: VpsSessionMode,
    pub created_at: u64,
    pub expires_at: u64,
    pub last_activity: u64,
    pub creator_ip: String,
    pub host_ever_connected: bool,
    pub host_token_hash: String,
    pub join_token_hash: String,
    pub display: StoredDisplay,
    pub asset: Option<Arc<(Vec<u8>, String)>>,
    pub host_tx: Option<mpsc::Sender<String>>,
    pub host_generation: u64,
    pub epoch: u64,
    pub primary_node: String,
    pub single_node: bool,
    pub clients: HashMap<String, ClientConn>,
    /// Latest motion per client on THIS worker (aggregation buffer).
    pub latest_motion: HashMap<String, (u64, f64, u64)>,
    /// Latest interaction snapshot broadcast by the host (revision monotonic).
    pub interaction_snapshot: Option<InteractionSnapshot>,
    /// Recently delivered targeted interaction frames (hash, ms), used
    /// to dedupe host replies that arrive both directly and via peer
    /// forwarding when the host is connected to both nodes.
    pub recent_targeted_interaction: VecDeque<(u64, u64)>,
}

impl Session {
    pub fn touch(&mut self) {
        self.last_activity = now_ms();
    }
    pub fn touch_at(&mut self, now: u64) {
        self.last_activity = now;
    }
    /// Claim a targeted interaction frame for delivery: true the first
    /// time this exact frame is seen within the dedupe window.
    pub fn claim_targeted_interaction(&mut self, frame_hash: u64, now: u64) -> bool {
        while let Some(&(_, ts)) = self.recent_targeted_interaction.front() {
            if now.saturating_sub(ts) > 10_000 {
                self.recent_targeted_interaction.pop_front();
            } else {
                break;
            }
        }
        if self
            .recent_targeted_interaction
            .iter()
            .any(|(h, _)| *h == frame_hash)
        {
            return false;
        }
        self.recent_targeted_interaction
            .push_back((frame_hash, now));
        while self.recent_targeted_interaction.len() > 512 {
            self.recent_targeted_interaction.pop_front();
        }
        true
    }
    pub fn is_expired(&self, now: u64) -> bool {
        now >= self.expires_at
    }
}

#[derive(Clone)]
pub struct Store {
    pub sessions: Arc<RwLock<HashMap<String, Session>>>,
}

impl Store {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn with_session<R>(&self, id: &str, f: impl FnOnce(&mut Session) -> R) -> Option<R> {
        let mut map = self.sessions.write().ok()?;
        let now = now_ms();
        let expired = map.get(id).map(|s| s.is_expired(now)).unwrap_or(false);
        if expired {
            if let Some(mut s) = map.remove(id) {
                shutdown_session(&mut s);
            }
            return None;
        }
        map.get_mut(id).map(f)
    }

    pub fn contains(&self, id: &str) -> bool {
        let map = self.sessions.read().ok();
        match map {
            Some(m) => m.get(id).map(|s| !s.is_expired(now_ms())).unwrap_or(false),
            None => false,
        }
    }

    pub fn size(&self) -> usize {
        self.sessions.read().map(|m| m.len()).unwrap_or(0)
    }

    pub fn at_capacity(&self, max: usize) -> bool {
        self.size() >= max
    }

    pub fn active_count_for_ip(&self, ip: &str) -> usize {
        let now = now_ms();
        self.sessions
            .read()
            .map(|m| {
                m.values()
                    .filter(|s| s.creator_ip == ip && now < s.expires_at)
                    .count()
            })
            .unwrap_or(0)
    }

    pub fn client_count(&self) -> usize {
        self.sessions
            .read()
            .map(|m| m.values().map(|s| s.clients.len()).sum())
            .unwrap_or(0)
    }

    pub fn client_count_for(&self, id: &str) -> usize {
        self.sessions
            .read()
            .ok()
            .and_then(|m| m.get(id).map(|s| s.clients.len()))
            .unwrap_or(0)
    }

    /// Snapshot of (session_id -> latest motions) for the aggregation flusher.
    pub fn drain_batches(&self) -> Vec<(String, Vec<RelayBatchItem>)> {
        let mut map = match self.sessions.write() {
            Ok(m) => m,
            Err(_) => return Vec::new(),
        };
        let mut out = Vec::new();
        for (sid, s) in map.iter_mut() {
            if s.host_tx.is_none() || s.latest_motion.is_empty() {
                continue;
            }
            let items: Vec<RelayBatchItem> = s
                .latest_motion
                .drain()
                .map(|(client_id, (seq, gamma, ts))| RelayBatchItem {
                    client_id,
                    event: AudienceEvent::Motion { gamma, seq, ts },
                    p2p: false,
                })
                .collect();
            if !items.is_empty() {
                out.push((sid.clone(), items));
            }
        }
        out
    }

    pub fn host_of(&self, id: &str) -> Option<mpsc::Sender<String>> {
        self.sessions
            .read()
            .ok()
            .and_then(|m| m.get(id).and_then(|s| s.host_tx.clone()))
    }

    pub fn cleanup(&self, idle_ms: u64, unclaimed_ms: u64) -> usize {
        let now = now_ms();
        let mut map = match self.sessions.write() {
            Ok(m) => m,
            Err(_) => return 0,
        };
        let mut removed_sessions: Vec<Session> = Vec::new();
        map.retain(|_, s| {
            let expired = now >= s.expires_at;
            let idle = s.host_tx.is_none()
                && s.clients.is_empty()
                && now.saturating_sub(s.last_activity) > idle_ms;
            let unclaimed = !s.host_ever_connected
                && s.clients.is_empty()
                && now.saturating_sub(s.created_at) > unclaimed_ms;
            if expired || idle || unclaimed {
                removed_sessions.push(Session {
                    id: s.id.clone(),
                    mode: s.mode,
                    created_at: s.created_at,
                    expires_at: s.expires_at,
                    last_activity: s.last_activity,
                    creator_ip: s.creator_ip.clone(),
                    host_ever_connected: s.host_ever_connected,
                    host_token_hash: s.host_token_hash.clone(),
                    join_token_hash: s.join_token_hash.clone(),
                    display: s.display.clone(),
                    asset: None,
                    host_tx: None,
                    host_generation: s.host_generation,
                    epoch: s.epoch,
                    primary_node: s.primary_node.clone(),
                    single_node: s.single_node,
                    clients: std::mem::take(&mut s.clients),
                    latest_motion: std::mem::take(&mut s.latest_motion),
                    interaction_snapshot: s.interaction_snapshot.take(),
                    recent_targeted_interaction: std::mem::take(&mut s.recent_targeted_interaction),
                });
                false
            } else {
                true
            }
        });
        let n = removed_sessions.len();
        drop(map);
        for mut s in removed_sessions {
            shutdown_session(&mut s);
        }
        n
    }
}

pub fn shutdown_session(s: &mut Session) {
    s.host_tx = None;
    for c in s.clients.values() {
        let _ = c.tx.try_send(
            serde_json::json!({"type":"error","code":"session_closed","message":"Session closed."})
                .to_string(),
        );
    }
    s.clients.clear();
    s.asset = None;
    s.latest_motion.clear();
}
