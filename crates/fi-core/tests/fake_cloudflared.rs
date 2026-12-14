//! Test-only fake `cloudflared` for TunnelManager lifecycle tests.
//! Behaviour is selected by env vars inherited from the test process:
//!   FI_FAKE_CLOUDFLARED_MODE  immediate|delayed|noisy|silent|exit-early|
//!                             url-then-exit|flood-after-url
//!   FI_FAKE_DELAY_MS          delay for `delayed` mode
//!   FI_FAKE_PID_FILE          append own pid (one line per spawn) at startup
//!   FI_FAKE_DONE_FILE         written once a flood of lines has been flushed
//!                             (only reachable if the reader keeps draining)
use std::io::Write;
use std::time::Duration;

const URL: &str = "https://fake-local.trycloudflare.com";

fn pid_note() {
    if let Ok(path) = std::env::var("FI_FAKE_PID_FILE") {
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            let _ = writeln!(f, "{}", std::process::id());
            let _ = f.flush();
        }
    }
}

fn done_note() {
    if let Ok(path) = std::env::var("FI_FAKE_DONE_FILE") {
        let _ = std::fs::write(&path, "flooded\n");
    }
}

fn flood(lines: usize) {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let filler = "x".repeat(100);
    for i in 0..lines {
        let _ = writeln!(out, "INF fake log line {i} {filler}");
    }
    let _ = out.flush();
}

fn park() -> ! {
    loop {
        std::thread::sleep(Duration::from_secs(60));
    }
}

fn main() {
    pid_note();
    let mode = std::env::var("FI_FAKE_CLOUDFLARED_MODE").unwrap_or_else(|_| "immediate".into());
    match mode.as_str() {
        "delayed" => {
            let ms: u64 = std::env::var("FI_FAKE_DELAY_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1_500);
            std::thread::sleep(Duration::from_millis(ms));
            println!("INF {URL}");
            let _ = std::io::stdout().flush();
            park();
        }
        "noisy" => {
            flood(3_000);
            println!("INF {URL}");
            let _ = std::io::stdout().flush();
            flood(3_000);
            done_note();
            park();
        }
        "flood-after-url" => {
            println!("INF {URL}");
            let _ = std::io::stdout().flush();
            flood(5_000);
            done_note();
            park();
        }
        "silent" => {
            park();
        }
        "exit-early" => {
            std::process::exit(3);
        }
        "url-then-exit" => {
            println!("INF {URL}");
            let _ = std::io::stdout().flush();
            std::thread::sleep(Duration::from_millis(300));
            std::process::exit(7);
        }
        _ => {
            // immediate
            println!("INF {URL}");
            let _ = std::io::stdout().flush();
            park();
        }
    }
}
