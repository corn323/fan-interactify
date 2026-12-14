//! Fixed-window rate limiter.
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

pub struct RateLimiter {
    buckets: Mutex<HashMap<String, (Instant, u64)>>,
    /// Last full-map sweep instant. The stale-retain sweep is O(keys);
    /// running it on every consume while the map sits at capacity
    /// would turn an IP-churn flood into a lock-holding CPU amplifier.
    /// Sweeps are throttled to at most one per second; between sweeps a
    /// full map simply denies new keys (existing keys keep working).
    last_sweep: Mutex<Instant>,
    limit: u64,
    window: Duration,
    max_keys: usize,
}

const SWEEP_INTERVAL: Duration = Duration::from_secs(1);

impl RateLimiter {
    pub fn new(limit: usize, window_ms: u64) -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
            last_sweep: Mutex::new(Instant::now() - SWEEP_INTERVAL),
            limit: limit as u64,
            window: Duration::from_millis(window_ms),
            max_keys: 50_000,
        }
    }

    pub async fn consume(&self, key: &str) -> bool {
        let now = Instant::now();
        let mut map = self.buckets.lock().await;
        if let Some((start, count)) = map.get_mut(key) {
            if now.duration_since(*start) >= self.window {
                *start = now;
                *count = 1;
                return true;
            }
            *count += 1;
            return *count <= self.limit;
        }
        if map.len() >= self.max_keys {
            // Throttled sweep (lock order: buckets -> last_sweep, only
            // here). New keys are denied while full rather than paying
            // an O(n) retain per attempt.
            let mut sweep = self.last_sweep.lock().await;
            if now.duration_since(*sweep) >= SWEEP_INTERVAL {
                map.retain(|_, (start, _)| now.duration_since(*start) < self.window);
                *sweep = now;
            }
            if map.len() >= self.max_keys {
                return false;
            }
        }
        map.insert(key.to_string(), (now, 1));
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn small(limit: usize, window_ms: u64, max_keys: usize) -> RateLimiter {
        RateLimiter {
            buckets: Mutex::new(HashMap::new()),
            last_sweep: Mutex::new(Instant::now() - SWEEP_INTERVAL),
            limit: limit as u64,
            window: Duration::from_millis(window_ms),
            max_keys,
        }
    }

    #[tokio::test]
    async fn fixed_window_limit_and_reset() {
        let rl = small(2, 60_000, 50_000);
        assert!(rl.consume("a").await);
        assert!(rl.consume("a").await);
        assert!(!rl.consume("a").await, "third hit exceeds limit 2");
        assert!(rl.consume("b").await, "other keys unaffected");
    }

    #[tokio::test]
    async fn window_expiry_resets_count() {
        let rl = small(1, 30, 50_000);
        assert!(rl.consume("a").await);
        assert!(!rl.consume("a").await);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(rl.consume("a").await, "count resets after window");
    }

    #[tokio::test]
    async fn full_map_denies_new_keys_but_keeps_existing() {
        let rl = small(5, 60_000, 2);
        assert!(rl.consume("a").await);
        assert!(rl.consume("b").await);
        assert!(!rl.consume("c").await, "new key denied at capacity");
        assert!(rl.consume("a").await, "existing key still works");
    }

    #[tokio::test]
    async fn sweep_recovers_capacity_after_windows_expire() {
        let rl = small(5, 30, 2);
        assert!(rl.consume("a").await);
        assert!(rl.consume("b").await);
        assert!(!rl.consume("c").await);
        tokio::time::sleep(SWEEP_INTERVAL + Duration::from_millis(50)).await;
        assert!(
            rl.consume("c").await,
            "stale entries swept after window + sweep interval"
        );
    }
}
