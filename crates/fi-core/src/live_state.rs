//! In-memory live audience state (gamma -> rotation, TTL, throttled snapshots).
use fi_protocol::{DeviceSnapshot, LiveSnapshot, RotationDirection, RELAY_VIEWER_LIMIT};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

pub const DEAD_ZONE_DEGREES: f64 = 12.0;
pub const MAX_INTENSITY_DEGREES: f64 = 45.0;

pub fn rotation_from_gamma(gamma: f64) -> (RotationDirection, f64) {
    let g = if gamma.is_finite() {
        gamma.clamp(-180.0, 180.0)
    } else {
        0.0
    };
    let rotation: RotationDirection = if g > DEAD_ZONE_DEGREES {
        1
    } else if g < -DEAD_ZONE_DEGREES {
        -1
    } else {
        0
    };
    let intensity = (g.abs() / MAX_INTENSITY_DEGREES).min(1.0);
    (rotation, (intensity * 100.0).round() / 100.0)
}

struct Inner {
    devices: HashMap<String, DeviceSnapshot>,
    order: Vec<String>,
}

#[derive(Clone)]
pub struct LiveState {
    inner: Arc<Mutex<Inner>>,
    ttl_ms: u64,
    max_devices: usize,
    frame_ms: u64,
    dirty: Arc<Mutex<bool>>,
    subs: Arc<Mutex<Vec<mpsc::Sender<LiveSnapshot>>>>,
    /// Public join-URL change notifications for `/live` subscribers (OBS):
    /// pushed whenever the tunnel/VPS join URL appears, changes, or goes
    /// away, so the OBS QR layer never serves a stale URL.
    url_subs: Arc<Mutex<Vec<mpsc::Sender<Option<String>>>>>,
}

impl Default for LiveState {
    fn default() -> Self {
        Self::new(15_000, RELAY_VIEWER_LIMIT, 50)
    }
}

impl LiveState {
    pub fn new(ttl_ms: u64, max_devices: usize, frame_ms: u64) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                devices: HashMap::new(),
                order: Vec::new(),
            })),
            ttl_ms,
            max_devices,
            frame_ms,
            dirty: Arc::new(Mutex::new(false)),
            subs: Arc::new(Mutex::new(Vec::new())),
            url_subs: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    pub fn subscribe(&self) -> mpsc::Receiver<LiveSnapshot> {
        let (tx, rx) = mpsc::channel(8);
        self.subs.lock().unwrap().push(tx);
        rx
    }

    pub fn subscribe_url(&self) -> mpsc::Receiver<Option<String>> {
        let (tx, rx) = mpsc::channel(8);
        self.url_subs.lock().unwrap().push(tx);
        rx
    }

    /// Notify URL subscribers of the new public URL (None = gone).
    /// Dead subscriptions are pruned so the registry cannot grow without
    /// bound across OBS reconnects.
    pub fn publish_url(&self, url: Option<String>) {
        let valid: Vec<_> = {
            let mut subs = self.url_subs.lock().unwrap();
            subs.retain(|tx| !tx.is_closed());
            subs.clone()
        };
        for tx in valid {
            let _ = tx.try_send(url.clone());
        }
    }

    fn schedule_emit(&self) {
        *self.dirty.lock().unwrap() = true;
        if self.frame_ms == 0 {
            self.flush();
            return;
        }
        // Spawn a best-effort delayed flush coalescer: only the first caller
        // in a frame window schedules; simplest correct approach is a
        // detached sleep task guarded by dirty flag consumption in flush().
        // To avoid spawning per event, use a static-ish approach: spawn once
        // per call but flush() no-ops when not dirty — bounded by caller rate
        // (motion already rate-limited upstream). Acceptable and simple.
        let this = self.clone();
        let frame = self.frame_ms;
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(frame)).await;
            this.flush();
        });
    }

    pub fn flush(&self) {
        let dirty = {
            let mut d = self.dirty.lock().unwrap();
            let was = *d;
            *d = false;
            was
        };
        if !dirty {
            return;
        }
        let snap = self.snapshot();
        // Prune disconnected subscribers (OBS reconnect churn) so the
        // registry stays bounded by live sockets, not history.
        let subs = {
            let mut subs = self.subs.lock().unwrap();
            subs.retain(|tx| !tx.is_closed());
            subs.clone()
        };
        for tx in subs {
            let _ = tx.try_send(snap.clone());
        }
    }

    pub fn add_device(&self) -> Option<DeviceSnapshot> {
        self.add_device_with(None)
    }

    pub fn add_device_with(&self, id: Option<String>) -> Option<DeviceSnapshot> {
        let now = Self::now_ms();
        let dev = DeviceSnapshot {
            id: id.unwrap_or_else(uuid_v4),
            rotation: 0,
            intensity: 0.0,
            joined_at: now,
            last_seen: now,
        };
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.devices.len() >= self.max_devices {
                return None;
            }
            if !inner.devices.contains_key(&dev.id) {
                inner.order.push(dev.id.clone());
            }
            inner.devices.insert(dev.id.clone(), dev.clone());
        }
        self.schedule_emit();
        Some(dev)
    }

    pub fn add_device_with_id(&self, id: &str) -> Option<DeviceSnapshot> {
        self.add_device_with(Some(id.to_string()))
    }

    pub fn update_gamma(&self, id: &str, gamma: f64) -> Option<DeviceSnapshot> {
        let (rotation, intensity) = rotation_from_gamma(gamma);
        let now = Self::now_ms();
        let changed;
        let result = {
            let mut inner = self.inner.lock().unwrap();
            let dev = inner.devices.get_mut(id)?;
            changed = dev.rotation != rotation || dev.intensity != intensity;
            dev.rotation = rotation;
            dev.intensity = intensity;
            dev.last_seen = now;
            dev.clone()
        };
        if changed {
            self.schedule_emit();
        }
        Some(result)
    }

    pub fn touch(&self, id: &str) {
        let now = Self::now_ms();
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(d) = inner.devices.get_mut(id) {
                d.last_seen = now;
            }
        }
    }

    pub fn remove(&self, id: &str) -> bool {
        let removed = {
            let mut inner = self.inner.lock().unwrap();
            inner.order.retain(|x| x != id);
            inner.devices.remove(id).is_some()
        };
        if removed {
            self.schedule_emit();
        }
        removed
    }

    pub fn clear(&self) -> usize {
        let (inner, n) = {
            let mut inner = self.inner.lock().unwrap();
            let n = inner.devices.len();
            inner.devices.clear();
            inner.order.clear();
            (inner, n)
        };
        drop(inner);
        if n > 0 {
            self.schedule_emit();
        }
        n
    }

    pub fn cleanup(&self) -> usize {
        let cutoff = Self::now_ms().saturating_sub(self.ttl_ms);
        let removed_ids: Vec<String> = {
            let mut inner = self.inner.lock().unwrap();
            let dead: Vec<String> = inner
                .devices
                .values()
                .filter(|d| d.last_seen < cutoff)
                .map(|d| d.id.clone())
                .collect();
            for id in &dead {
                inner.devices.remove(id);
            }
            inner.order.retain(|x| !dead.contains(x));
            dead
        };
        let n = removed_ids.len();
        if n > 0 {
            self.schedule_emit();
        }
        n
    }

    pub fn count(&self) -> usize {
        self.inner.lock().map(|i| i.devices.len()).unwrap_or(0)
    }

    pub fn has(&self, id: &str) -> bool {
        self.inner
            .lock()
            .map(|i| i.devices.contains_key(id))
            .unwrap_or(false)
    }

    pub fn snapshot(&self) -> LiveSnapshot {
        let inner = self.inner.lock().unwrap();
        let devices: Vec<DeviceSnapshot> = inner
            .order
            .iter()
            .filter_map(|id| inner.devices.get(id).cloned())
            .collect();
        LiveSnapshot {
            updated_at: Self::now_ms(),
            devices,
        }
    }
}

pub fn uuid_v4() -> String {
    let mut b = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn gamma_mapping() {
        assert_eq!(rotation_from_gamma(0.0), (0, 0.0));
        assert_eq!(rotation_from_gamma(12.0), (0, 0.27));
        assert_eq!(rotation_from_gamma(-12.0), (0, 0.27));
        assert_eq!(rotation_from_gamma(45.0), (1, 1.0));
        assert_eq!(rotation_from_gamma(-90.0), (-1, 1.0));
        assert_eq!(rotation_from_gamma(f64::NAN), (0, 0.0));
    }
    #[test]
    fn url_publish_reaches_subscriber_and_prunes_dead_ones() {
        let ls = LiveState::new(60_000, 2, 0);
        let mut rx = ls.subscribe_url();
        ls.publish_url(Some("https://one.example".into()));
        assert_eq!(
            rx.try_recv().ok(),
            Some(Some("https://one.example".to_string()))
        );
        drop(rx);
        ls.publish_url(None);
        assert_eq!(
            ls.url_subs.lock().unwrap().len(),
            0,
            "dead url subscribers are pruned on publish"
        );
        // Snapshot subscribers prune the same way on flush.
        let rx2 = ls.subscribe();
        drop(rx2);
        ls.add_device_with_id("a").unwrap();
        ls.flush();
        assert_eq!(
            ls.subs.lock().unwrap().len(),
            0,
            "dead snapshot subscribers are pruned on flush"
        );
    }

    #[test]
    fn lifecycle() {
        let ls = LiveState::new(60_000, 2, 0);
        let a = ls.add_device_with_id("a").unwrap();
        assert_eq!(a.rotation, 0);
        ls.update_gamma("a", 30.0);
        let snap = ls.snapshot();
        assert_eq!(snap.devices.len(), 1);
        assert_eq!(snap.devices[0].rotation, 1);
        assert!(ls.remove("a"));
        assert_eq!(ls.count(), 0);
    }
}
