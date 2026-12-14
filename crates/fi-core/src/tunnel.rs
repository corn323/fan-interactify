//! Cloudflared Quick Tunnel manager.
//! The binary is supplied by the Tauri bundle (SHA256-verified at build
//! time); this module only spawns/monitors/kills it. On Windows both the
//! child and the `taskkill` helper are spawned with `CREATE_NO_WINDOW` so
//! the GUI-subsystem desktop app never flashes a console window, while
//! stdout/stderr stay piped for URL parsing and diagnostics.
//!
//! Lifecycle guarantees (runtime-acceptance phase 1):
//! - URL acquisition is bounded by a real deadline (`tokio::time::timeout_at`),
//!   independent of whether the child produces any further output.
//! - Line pumps keep draining stdout/stderr for the whole life of the child,
//!   even after the URL was found, so the pipes can never fill up and wedge
//!   cloudflared. Only a bounded ring of recent diagnostic lines is retained.
//! - Every exit path (spawn failure, URL timeout, early child exit, stop
//!   requested while starting/online, app shutdown) kills and reaps the child
//!   (Windows: `taskkill /T /F` tree first; Unix: process-group SIGTERM, then
//!   SIGKILL) and clears `running` / public URL state.
//! - A generation counter invalidates superseded supervisor loops so a
//!   stop->start sequence can never leave two supervisors (or two
//!   cloudflared processes) fighting over the child slot, and a stale loop
//!   can never kill the new loop's child.
use fi_protocol::ConnectionMode;
use std::collections::VecDeque;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

/// How long to wait for a trycloudflare URL before declaring timeout.
pub const URL_TIMEOUT: Duration = Duration::from_secs(60);
/// Bounded diagnostic ring size (lines) retained from child output.
const MAX_LOG_LINES: usize = 64;
const MAX_LOG_LINE_CHARS: usize = 512;
/// Poll cadence for child-exit / desired-state checks while waiting.
const TICK_MS: u64 = 200;
/// Windows process-creation flag: suppress the console window for child
/// processes spawned from the GUI-subsystem desktop app. Stdio piping is
/// unaffected, so URL detection and diagnostics keep working.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq)]
pub struct TunnelUpdate {
    pub status: &'static str, // disabled|starting|online|reconnecting|error
    pub public_url: Option<String>,
    pub started_at: Option<u64>,
    pub error: Option<String>,
    pub mode: ConnectionMode,
}

pub fn build_cloudflared_args(port: u16) -> Vec<String> {
    vec![
        "tunnel".into(),
        "--url".into(),
        format!("http://127.0.0.1:{port}"),
        "--no-autoupdate".into(),
    ]
}

pub fn parse_cloudflared_url(text: &str) -> Option<String> {
    // Find last https://<label>.trycloudflare.com occurrence (case-insensitive host).
    let lower = text.to_ascii_lowercase();
    let needle = "https://";
    let mut last: Option<String> = None;
    let mut search_from = 0usize;
    while let Some(pos) = lower[search_from..].find(needle) {
        let start = search_from + pos;
        let rest = &lower[start..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '/' | ':')))
            .unwrap_or(rest.len());
        let candidate = rest[..end].trim_end_matches('/');
        if candidate.contains(".trycloudflare.com") {
            last = Some(candidate.to_string());
        }
        search_from = start + needle.len();
        if search_from >= lower.len() {
            break;
        }
    }
    last
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct TunnelManager {
    binary_path: String,
    /// Local port cloudflared forwards to. Atomic because AppService
    /// binds listeners (possibly ephemeral in tests) before the first
    /// tunnel start and then publishes the actual port here.
    port: AtomicU16,
    url_timeout: Duration,
    updates: mpsc::Sender<TunnelUpdate>,
    child: Mutex<Option<Child>>,
    /// Generation that owns the current child slot (0 = none ever spawned).
    child_generation: AtomicU64,
    /// Monotonic supervisor generation; stop/start invalidates older loops.
    generation: AtomicU64,
    desired: Arc<AtomicBool>,
    /// Terminal: once set by `shutdown()`, `start()` is a permanent no-op for
    /// this manager instance, closing the race where a late start (after the
    /// quit path already killed the child) spawns a fresh cloudflared.
    terminal: AtomicBool,
    running: Arc<AtomicBool>,
    started_at: Mutex<Option<u64>>,
    current_url: Mutex<Option<String>>,
    logs: Arc<Mutex<VecDeque<String>>>,
    pumps: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// Every supervisor task ever spawned that has not been awaited yet.
    /// `stop()`/`shutdown()` drain and await these (bounded, abort as
    /// fallback) so no detached supervisor can outlive the call that
    /// stopped the tunnel — the previous fire-and-forget `tokio::spawn`
    /// left supervisor exit to its 200-250ms polling ticks, which made
    /// shutdown return while background tasks were still finishing.
    supervisors: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl TunnelManager {
    pub fn new(binary_path: String, port: u16, updates: mpsc::Sender<TunnelUpdate>) -> Arc<Self> {
        Self::new_with_timeout(binary_path, port, URL_TIMEOUT, updates)
    }

    pub fn new_with_timeout(
        binary_path: String,
        port: u16,
        url_timeout: Duration,
        updates: mpsc::Sender<TunnelUpdate>,
    ) -> Arc<Self> {
        Arc::new(Self {
            binary_path,
            port: AtomicU16::new(port),
            url_timeout,
            updates,
            child: Mutex::new(None),
            child_generation: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            desired: Arc::new(AtomicBool::new(false)),
            terminal: AtomicBool::new(false),
            running: Arc::new(AtomicBool::new(false)),
            started_at: Mutex::new(None),
            current_url: Mutex::new(None),
            logs: Arc::new(Mutex::new(VecDeque::new())),
            pumps: Mutex::new(Vec::new()),
            supervisors: Mutex::new(Vec::new()),
        })
    }

    async fn emit(&self, status: &'static str, url: Option<String>, error: Option<String>) {
        let started_at = { *self.started_at.lock().unwrap() };
        let _ = self
            .updates
            .send(TunnelUpdate {
                status,
                public_url: url,
                started_at,
                error,
                mode: ConnectionMode::Quick,
            })
            .await;
    }

    /// Update the local port cloudflared should forward to (called by
    /// AppService once the public listener's actual port is known).
    pub fn set_port(&self, port: u16) {
        self.port.store(port, Ordering::SeqCst);
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }

    /// Drain every tracked supervisor handle and wait (bounded) for each
    /// to actually finish; abort as fallback so a supervisor stuck in a
    /// channel send or tick sleep can never block stop/shutdown forever.
    /// Callers invalidate the supervisors first (`desired=false` and/or
    /// generation bump / terminal), so a healthy supervisor exits on its
    /// next tick.
    async fn await_supervisors(&self) {
        let handles = {
            let mut guard = self.supervisors.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        for mut h in handles {
            match tokio::time::timeout(Duration::from_secs(2), &mut h).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) if e.is_cancelled() => {}
                Ok(Err(e)) => {
                    tracing::warn!("tunnel supervisor task failed: {e}");
                }
                Err(_) => {
                    tracing::warn!("tunnel supervisor did not exit within 2s; aborting");
                    h.abort();
                    let _ = h.await;
                }
            }
        }
    }

    fn is_current(&self, gen: u64) -> bool {
        self.generation.load(Ordering::SeqCst) == gen
    }

    fn wants_run(&self, gen: u64) -> bool {
        self.is_current(gen)
            && self.desired.load(Ordering::SeqCst)
            && !self.terminal.load(Ordering::SeqCst)
    }

    pub async fn start(self: &Arc<Self>) {
        if self.terminal.load(Ordering::SeqCst) {
            return; // terminal shutdown: never spawn again
        }
        if self.desired.swap(true, Ordering::SeqCst) {
            return; // already desired: never spawn duplicates
        }
        let gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let this = self.clone();
        let handle = tokio::spawn(async move {
            this.run_loop(gen).await;
        });
        self.supervisors.lock().unwrap().push(handle);
    }

    async fn run_loop(self: &Arc<Self>, gen: u64) {
        let mut backoff_ms: u64 = 1_000;
        while self.wants_run(gen) {
            *self.started_at.lock().unwrap() = Some(now_ms());
            self.emit("starting", None, None).await;
            match self.spawn_once(gen).await {
                Ok(url) => {
                    if !self.is_current(gen) {
                        break;
                    }
                    *self.current_url.lock().unwrap() = Some(url.clone());
                    self.emit("online", Some(url), None).await;
                    backoff_ms = 1_000;
                    // Wait until child exits or stop requested.
                    loop {
                        if !self.wants_run(gen) {
                            break;
                        }
                        let exited = {
                            let mut guard = self.child.lock().unwrap();
                            match guard.as_mut() {
                                Some(child) => match child.try_wait() {
                                    Ok(Some(_)) => {
                                        *guard = None;
                                        true
                                    }
                                    Ok(None) => false,
                                    Err(_) => true,
                                },
                                None => true,
                            }
                        };
                        if exited {
                            self.running.store(false, Ordering::SeqCst);
                            self.stop_pumps().await;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                }
                Err(msg) => {
                    if !self.wants_run(gen) {
                        break;
                    }
                    self.emit("error", None, Some(msg)).await;
                }
            }
            if !self.wants_run(gen) {
                break;
            }
            *self.current_url.lock().unwrap() = None;
            self.emit("reconnecting", None, None).await;
            // Interruptible backoff: stop/start must take effect promptly.
            let mut slept = 0u64;
            while slept < backoff_ms && self.wants_run(gen) {
                tokio::time::sleep(Duration::from_millis(100)).await;
                slept += 100;
            }
            backoff_ms = (backoff_ms * 2).min(30_000);
        }
        self.kill_child_if(gen).await;
        if self.is_current(gen) {
            self.running.store(false, Ordering::SeqCst);
            *self.current_url.lock().unwrap() = None;
            *self.started_at.lock().unwrap() = None;
            self.emit("disabled", None, None).await;
        }
    }

    async fn spawn_once(self: &Arc<Self>, gen: u64) -> Result<String, String> {
        let args = build_cloudflared_args(self.port());
        let mut cmd = Command::new(&self.binary_path);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            // Each cloudflared gets its own process group so cleanup can
            // signal the whole group, not just the leader.
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            // Tauri release builds use the GUI subsystem (no console of
            // their own); without this flag Windows allocates a visible
            // console window for cloudflared. Stdio stays piped.
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("無法啟動 cloudflared（{}）", e))?;
        let stdout = child
            .stdout
            .take()
            .ok_or("cloudflared stdout unavailable")?;
        let stderr = child
            .stderr
            .take()
            .ok_or("cloudflared stderr unavailable")?;
        self.child_generation.store(gen, Ordering::SeqCst);
        *self.child.lock().unwrap() = Some(child);
        self.running.store(true, Ordering::SeqCst);

        // Pumps own URL detection (first URL wins) and keep draining forever;
        // after the URL is taken the oneshot sender simply fails silently.
        let (url_tx, mut url_rx) = oneshot::channel::<String>();
        let url_tx = Arc::new(Mutex::new(Some(url_tx)));
        let h1 = spawn_line_pump(stdout, url_tx.clone(), self.logs.clone());
        let h2 = spawn_line_pump(stderr, url_tx.clone(), self.logs.clone());
        // Never drop previous pump handles silently: a superseded child's
        // pumps must be finished before the registry tracks the new ones.
        self.stop_pumps().await;
        *self.pumps.lock().unwrap() = vec![h1, h2];

        let deadline = tokio::time::Instant::now() + self.url_timeout;
        loop {
            // Bail out promptly when stopped/superseded, even mid-startup.
            if !self.wants_run(gen) {
                self.kill_child_if(gen).await;
                return Err("Quick Tunnel 已停止。".into());
            }
            // Detect early exit without waiting for more output.
            let exit_status = {
                let mut guard = self.child.lock().unwrap();
                match guard.as_mut() {
                    Some(child) => match child.try_wait() {
                        Ok(Some(status)) => Some(status.to_string()),
                        Ok(None) => None,
                        Err(e) => Some(format!("status check failed: {e}")),
                    },
                    None => Some("missing".to_string()),
                }
            };
            if let Some(status) = exit_status {
                self.kill_child_if(gen).await;
                // The URL may have raced with the exit; prefer a real URL
                // only if it arrived strictly before we reaped the child.
                if let Ok(url) = url_rx.try_recv() {
                    return Ok(url);
                }
                return Err(format!("cloudflared 在取得公開網址前已退出（{status}）。"));
            }
            // Wait in short ticks against the real deadline so child exit and
            // stop requests are observed promptly even with zero output.
            let tick = std::cmp::min(
                deadline,
                tokio::time::Instant::now() + Duration::from_millis(TICK_MS),
            );
            match tokio::time::timeout_at(tick, &mut url_rx).await {
                Ok(Ok(url)) => return Ok(url),
                Ok(Err(_)) => {
                    // Both pumps ended: pipes closed => child is going away.
                    self.kill_child_if(gen).await;
                    return Err("cloudflared 已結束，未提供公開網址。".into());
                }
                Err(_) => {
                    if tokio::time::Instant::now() >= deadline {
                        self.kill_child_if(gen).await;
                        return Err(format!(
                            "等待公開網址逾時（{} 秒未取得 trycloudflare URL），已終止 cloudflared。",
                            self.url_timeout.as_secs()
                        ));
                    }
                    // Tick elapsed: loop re-checks exit/desired state.
                }
            }
        }
    }

    pub async fn stop(self: &Arc<Self>) {
        self.desired.store(false, Ordering::SeqCst);
        // Invalidate supervisors first, then kill whoever owned the child
        // at stop time. kill_child_if is generation-gated, so a start()
        // racing this stop can never lose its own child to this call.
        let owner = self.child_generation.load(Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.kill_child_if(owner).await;
        // Wait until every supervisor loop has actually exited (they see
        // the invalidated generation on their next tick) so stop() never
        // returns with detached background tasks still finishing.
        self.await_supervisors().await;
        self.running.store(false, Ordering::SeqCst);
        *self.current_url.lock().unwrap() = None;
        *self.started_at.lock().unwrap() = None;
        self.emit("disabled", None, None).await;
    }

    /// Terminal shutdown for app quit: like `stop()`, but this manager can
    /// never start again afterwards. The terminal flag is set first, so a
    /// `start()` racing this call either spawned before it (and its child is
    /// the one killed here) or observes the flag / a dead supervisor loop
    /// and spawns nothing. Idempotent.
    pub async fn shutdown(self: &Arc<Self>) {
        self.terminal.store(true, Ordering::SeqCst);
        self.desired.store(false, Ordering::SeqCst);
        let owner = self.child_generation.load(Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.kill_child_if(owner).await;
        // Second pass: catch a child whose spawn raced the first pass (its
        // supervisor loop also self-kills via wants_run, this just bounds it
        // to this call).
        let owner = self.child_generation.load(Ordering::SeqCst);
        self.kill_child_if(owner).await;
        self.await_supervisors().await;
        self.running.store(false, Ordering::SeqCst);
        *self.current_url.lock().unwrap() = None;
        *self.started_at.lock().unwrap() = None;
        self.emit("disabled", None, None).await;
    }

    /// Abort the stdout/stderr line pumps and wait for them to actually end,
    /// so no detached task outlives the child it was draining.
    async fn stop_pumps(&self) {
        let handles = {
            let mut guard = self.pumps.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        for h in &handles {
            h.abort();
        }
        for h in handles {
            let _ = h.await;
        }
    }

    /// Kill (tree-aware) and reap the child slot iff it belongs to `gen`.
    async fn kill_child_if(&self, gen: u64) {
        let mut taken = {
            let mut guard = self.child.lock().unwrap();
            if self.child_generation.load(Ordering::SeqCst) == gen {
                guard.take()
            } else {
                None
            }
        };
        if let Some(child) = taken.as_mut() {
            let pid = child.id();
            if let Some(pid) = pid {
                kill_tree(pid).await;
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            self.running.store(false, Ordering::SeqCst);
        }
        self.stop_pumps().await;
    }

    pub fn current_url(&self) -> Option<String> {
        self.current_url.lock().unwrap().clone()
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    /// Bounded recent diagnostic lines from the child (oldest first).
    pub fn recent_logs(&self) -> Vec<String> {
        self.logs.lock().unwrap().iter().cloned().collect()
    }
}

/// Drain one child stream until EOF. Never stops early: after the URL
/// oneshot reports, lines only feed the bounded diagnostic ring.
fn spawn_line_pump<S>(
    stream: S,
    url_tx: Arc<Mutex<Option<oneshot::Sender<String>>>>,
    ring: Arc<Mutex<VecDeque<String>>>,
) -> tokio::task::JoinHandle<()>
where
    S: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(url) = parse_cloudflared_url(&line) {
                let mut slot = url_tx.lock().unwrap();
                if let Some(tx) = slot.take() {
                    let _ = tx.send(url);
                }
            }
            let clipped: String = line.chars().take(MAX_LOG_LINE_CHARS).collect();
            let mut ring = ring.lock().unwrap();
            ring.push_back(clipped);
            while ring.len() > MAX_LOG_LINES {
                ring.pop_front();
            }
        }
        // EOF on this stream: sender stays in the shared slot until the
        // sibling pump also ends (Arc drop) so a URL on the other stream
        // can still be delivered.
    })
}

async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status().await;
    }
    #[cfg(unix)]
    {
        // Child was spawned in its own process group (pgid == pid):
        // TERM the whole group, then callers SIGKILL the leader directly.
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = pid;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_url_last_match() {
        let text = "INF https://abc-def.trycloudflare.com ready https://xyz.trycloudflare.com/path";
        assert_eq!(
            parse_cloudflared_url(text).unwrap(),
            "https://xyz.trycloudflare.com/path"
        );
        assert!(parse_cloudflared_url("no url here").is_none());
        assert_eq!(
            build_cloudflared_args(3001).join(" "),
            "tunnel --url http://127.0.0.1:3001 --no-autoupdate"
        );
    }
}
