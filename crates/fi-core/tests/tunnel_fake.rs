//! TunnelManager lifecycle tests against the fake cloudflared helper.
//! All tests serialise on one lock because the fake's behaviour is steered
//! through inherited env vars.
use fi_core::tunnel::{TunnelManager, TunnelUpdate};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{mpsc, Mutex as TokioMutex};

static SERIAL: std::sync::OnceLock<Arc<TokioMutex<()>>> = std::sync::OnceLock::new();

fn serial() -> Arc<TokioMutex<()>> {
    SERIAL.get_or_init(|| Arc::new(TokioMutex::new(()))).clone()
}

const FAKE_URL: &str = "https://fake-local.trycloudflare.com";

struct Harness {
    dir: PathBuf,
    pid_file: PathBuf,
    done_file: PathBuf,
    updates: Arc<StdMutex<Vec<TunnelUpdate>>>,
    manager: Arc<TunnelManager>,
    _collector: tokio::task::JoinHandle<()>,
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

async fn wait_until<F: Fn() -> bool>(what: &str, timeout: Duration, f: F) {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

impl Harness {
    fn new(name: &str, mode: &str, url_timeout: Duration) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "fi-tunnel-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("pids.txt");
        let done_file = dir.join("done.txt");
        std::env::set_var("FI_FAKE_CLOUDFLARED_MODE", mode);
        std::env::set_var("FI_FAKE_PID_FILE", pid_file.to_string_lossy().as_ref());
        std::env::set_var("FI_FAKE_DONE_FILE", done_file.to_string_lossy().as_ref());
        std::env::set_var("FI_FAKE_DELAY_MS", "1500");

        let (tx, mut rx) = mpsc::channel::<TunnelUpdate>(128);
        let updates = Arc::new(StdMutex::new(Vec::new()));
        let sink = updates.clone();
        let collector = tokio::spawn(async move {
            while let Some(u) = rx.recv().await {
                sink.lock().unwrap().push(u);
            }
        });
        let manager = TunnelManager::new_with_timeout(
            env!("CARGO_BIN_EXE_fake_cloudflared").to_string(),
            3001,
            url_timeout,
            tx,
        );
        Self {
            dir,
            pid_file,
            done_file,
            updates,
            manager,
            _collector: collector,
        }
    }

    fn pids(&self) -> Vec<u32> {
        std::fs::read_to_string(&self.pid_file)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect()
    }

    fn statuses(&self) -> Vec<&'static str> {
        self.updates
            .lock()
            .unwrap()
            .iter()
            .map(|u| u.status)
            .collect()
    }

    fn saw_error_containing(&self, needle: &str) -> bool {
        self.updates
            .lock()
            .unwrap()
            .iter()
            .any(|u| u.error.as_deref().is_some_and(|e| e.contains(needle)))
    }

    async fn wait_first_pid(&self) -> u32 {
        let pid_file = self.pid_file.clone();
        wait_until("first fake pid", Duration::from_secs(5), || {
            std::fs::read_to_string(&pid_file)
                .unwrap_or_default()
                .lines()
                .next()
                .is_some()
        })
        .await;
        self.pids()[0]
    }

    async fn wait_all_pids_dead(&self, timeout: Duration) {
        let pids = self.pids();
        assert!(!pids.is_empty(), "expected at least one fake pid");
        wait_until("all fake pids dead", timeout, || {
            pids.iter().all(|p| !pid_alive(*p))
        })
        .await;
    }

    fn cleanup(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn immediate_online_then_stop_cleans_child() {
    let _guard = futures_lite_lock();
    let h = Harness::new("immediate", "immediate", Duration::from_secs(10));
    h.manager.start().await;
    wait_until("online update", Duration::from_secs(5), || {
        h.statuses().contains(&"online")
    })
    .await;
    assert_eq!(h.manager.current_url().as_deref(), Some(FAKE_URL));
    assert!(h.manager.is_running());
    let pid = h.wait_first_pid().await;
    assert!(pid_alive(pid));
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    assert_eq!(h.manager.current_url(), None);
    assert!(!h.manager.is_running());
    h.cleanup();
}

/// Helper so tests can serialise without holding a std mutex across await.
fn futures_lite_lock() -> tokio::sync::OwnedMutexGuard<()> {
    // try_lock_owned only fails under contention with a live guard; spin via
    // blocking_lock is unavailable off-runtime, so panic-free path: use
    // std::thread park loop (tests are multi_thread; contenders are brief).
    loop {
        match serial().try_lock_owned() {
            Ok(g) => return g,
            Err(_) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delayed_url_still_online() {
    let _guard = futures_lite_lock();
    let h = Harness::new("delayed", "delayed", Duration::from_secs(10));
    h.manager.start().await;
    wait_until("online after delay", Duration::from_secs(6), || {
        h.statuses().contains(&"online")
    })
    .await;
    assert_eq!(h.manager.current_url().as_deref(), Some(FAKE_URL));
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn silent_child_times_out_and_is_killed() {
    let _guard = futures_lite_lock();
    let h = Harness::new("silent", "silent", Duration::from_millis(800));
    h.manager.start().await;
    wait_until("timeout error", Duration::from_secs(6), || {
        h.saw_error_containing("逾時")
    })
    .await;
    h.wait_first_pid().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.manager.stop().await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn early_exit_is_reported_not_timeout() {
    let _guard = futures_lite_lock();
    let h = Harness::new("exit-early", "exit-early", Duration::from_secs(30));
    h.manager.start().await;
    wait_until("early-exit error", Duration::from_secs(6), || {
        h.saw_error_containing("已退出")
    })
    .await;
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn url_then_exit_reconnects_and_stop_leaves_nothing() {
    let _guard = futures_lite_lock();
    let h = Harness::new("url-exit", "url-then-exit", Duration::from_secs(10));
    h.manager.start().await;
    wait_until("online", Duration::from_secs(5), || {
        h.statuses().contains(&"online")
    })
    .await;
    wait_until(
        "reconnecting or error after exit",
        Duration::from_secs(8),
        || {
            let s = h.statuses();
            s.contains(&"reconnecting") || s.contains(&"error")
        },
    )
    .await;
    h.manager.stop().await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    assert_eq!(h.manager.current_url(), None);
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_during_startup_leaves_no_child() {
    let _guard = futures_lite_lock();
    let h = Harness::new("stop-startup", "silent", Duration::from_secs(30));
    h.manager.start().await;
    h.wait_first_pid().await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    assert!(!h.statuses().contains(&"online"));
    assert_eq!(h.manager.current_url(), None);
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn noisy_flood_never_blocks_pipes() {
    let _guard = futures_lite_lock();
    let h = Harness::new("noisy", "noisy", Duration::from_secs(15));
    h.manager.start().await;
    wait_until("online", Duration::from_secs(8), || {
        h.statuses().contains(&"online")
    })
    .await;
    // Done-file is written by the fake only after its full flood flushed,
    // which requires the manager to keep draining both pipes.
    wait_until("flood fully drained", Duration::from_secs(10), || {
        Path::new(&h.done_file).exists()
    })
    .await;
    assert!(h.manager.recent_logs().len() <= 64);
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flood_after_url_keeps_draining() {
    let _guard = futures_lite_lock();
    let h = Harness::new("flood-after", "flood-after-url", Duration::from_secs(15));
    h.manager.start().await;
    wait_until("flood fully drained", Duration::from_secs(10), || {
        Path::new(&h.done_file).exists()
    })
    .await;
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn duplicate_start_spawns_once_and_restart_works() {
    let _guard = futures_lite_lock();
    let h = Harness::new("dup-restart", "immediate", Duration::from_secs(10));
    h.manager.start().await;
    h.manager.start().await;
    wait_until("online", Duration::from_secs(5), || {
        h.statuses().contains(&"online")
    })
    .await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(h.pids().len(), 1, "duplicate start must not spawn twice");
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    // Restart after stop: a fresh child must come online.
    h.updates.lock().unwrap().clear();
    h.manager.start().await;
    wait_until("online after restart", Duration::from_secs(5), || {
        h.statuses().contains(&"online")
    })
    .await;
    assert_eq!(h.pids().len(), 2, "restart must spawn a new child");
    assert_ne!(h.pids()[0], h.pids()[1]);
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_start_race_leaves_at_most_one_child() {
    let _guard = futures_lite_lock();
    let h = Harness::new("stop-start-race", "immediate", Duration::from_secs(10));
    h.manager.start().await;
    wait_until("online", Duration::from_secs(5), || {
        h.statuses().contains(&"online")
    })
    .await;
    // Race stop against start. Either serialized outcome is acceptable
    // (stopped, or restarted with a fresh child), but there must never be
    // two live children or an orphaned first child.
    let mgr = h.manager.clone();
    tokio::join!(h.manager.stop(), mgr.start());
    tokio::time::sleep(Duration::from_millis(700)).await;
    let alive: Vec<u32> = h.pids().into_iter().filter(|p| pid_alive(*p)).collect();
    assert!(
        alive.len() <= 1,
        "at most one live child after race, got {alive:?}"
    );
    if let Some(first) = h.pids().first() {
        if Some(first) != alive.first() {
            assert!(!pid_alive(*first), "superseded first child must be dead");
        }
    }
    h.manager.stop().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shutdown_is_terminal_and_idempotent() {
    let _guard = futures_lite_lock();
    let h = Harness::new("terminal", "immediate", Duration::from_secs(10));
    h.manager.start().await;
    wait_until("online", Duration::from_secs(5), || {
        h.statuses().contains(&"online")
    })
    .await;
    h.manager.shutdown().await;
    // Terminal shutdown waits for the child itself: dead on return.
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    assert!(!h.manager.is_running());
    assert_eq!(h.manager.current_url(), None);
    // A late start (e.g. racing quit) must not revive cloudflared.
    let before = h.pids().len();
    h.manager.start().await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(h.pids().len(), before, "no spawn after terminal shutdown");
    h.manager.shutdown().await;
    h.wait_all_pids_dead(Duration::from_secs(5)).await;
    h.cleanup();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn spawn_failure_is_reported_and_stop_is_clean() {
    let _guard = futures_lite_lock();
    // Binary that cannot be spawned at all: the manager must surface a
    // comprehensible error update (never panic, never hang) and stop
    // cleanly with no URL.
    let (tx, mut rx) = mpsc::channel::<TunnelUpdate>(64);
    let manager = TunnelManager::new_with_timeout(
        "fi-nonexistent-cloudflared-binary-xyz".into(),
        3001,
        Duration::from_secs(2),
        tx,
    );
    manager.start().await;
    let mut saw_spawn_error = false;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while std::time::Instant::now() < deadline && !saw_spawn_error {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Some(u)) => {
                if let Some(e) = &u.error {
                    if e.contains("無法啟動") {
                        saw_spawn_error = true;
                    }
                }
            }
            Ok(None) => break,
            Err(_) => {}
        }
    }
    assert!(saw_spawn_error, "spawn failure must be reported");
    manager.stop().await;
    assert_eq!(manager.current_url(), None);
    assert!(!manager.is_running());
}

#[test]
fn windows_create_no_window_code_path_is_preserved() {
    // Static guard for the supervised-process spawn paths: the cloudflared
    // child AND the Windows taskkill helper must both use CREATE_NO_WINDOW,
    // while stdout/stderr stay piped (URL parsing + diagnostics depend on
    // the pipes; Stdio::null there would silently break tunnel startup).
    let src = include_str!("../src/tunnel.rs");
    assert!(
        src.matches("creation_flags(CREATE_NO_WINDOW)").count() >= 2,
        "cloudflared child and taskkill must both set CREATE_NO_WINDOW"
    );
    assert!(
        src.contains(".stdout(Stdio::piped())"),
        "stdout must stay piped"
    );
    assert!(
        src.contains(".stderr(Stdio::piped())"),
        "stderr must stay piped"
    );
    assert!(
        src.contains("kill_on_drop(true)"),
        "kill_on_drop backstop retained"
    );
}
