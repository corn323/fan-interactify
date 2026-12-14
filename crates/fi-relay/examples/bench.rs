//! Relay load/bench harness (Phase G).
//!
//! Usage:
//!   cargo run --example bench -p fi-relay -- \
//!     --url http://127.0.0.1:8787 [--url http://127.0.0.1:8788] \
//!     --clients 200 --duration-secs 10 --motion-per-sec 10
//!
//! Creates ONE session on the first URL (synced in cluster mode), connects a
//! host per URL, then N audience clients distributed round-robin across URLs.
//! Each client sends motion at the configured rate (seq-monotonic). The hosts
//! count relay/relay-batch events and per-event end-to-end latency is sampled
//! for motion events (client send ts -> host receive time, 1-in-16 sampling).
//! Prints JSON summary to stdout. Exit code 0 iff all clients connected.
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

struct Args {
    urls: Vec<String>,
    clients: usize,
    duration_secs: u64,
    motion_per_sec: u64,
}

fn parse_args() -> Args {
    let mut urls = Vec::new();
    let mut clients = 100usize;
    let mut duration_secs = 10u64;
    let mut motion_per_sec = 10u64;
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < argv.len() {
        match argv[i].as_str() {
            "--url" => {
                i += 1;
                urls.push(
                    argv.get(i)
                        .cloned()
                        .unwrap_or_default()
                        .trim_end_matches('/')
                        .to_string(),
                );
            }
            "--clients" => {
                i += 1;
                clients = argv.get(i).and_then(|s| s.parse().ok()).unwrap_or(clients);
            }
            "--duration-secs" => {
                i += 1;
                duration_secs = argv
                    .get(i)
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(duration_secs);
            }
            "--motion-per-sec" => {
                i += 1;
                motion_per_sec = argv
                    .get(i)
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(motion_per_sec);
            }
            other => eprintln!("unknown arg: {other}"),
        }
        i += 1;
    }
    if urls.is_empty() {
        urls.push("http://127.0.0.1:8787".into());
    }
    Args {
        urls,
        clients,
        duration_secs,
        motion_per_sec,
    }
}

fn ws_base(http_url: &str) -> String {
    if let Some(rest) = http_url.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = http_url.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        http_url.to_string()
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let args = parse_args();
    let http = reqwest::Client::new();
    let started = Instant::now();

    // Create session on first URL.
    let primary = &args.urls[0];
    let created: serde_json::Value = http
        .post(format!("{primary}/v1/sessions"))
        .header("idempotency-key", format!("bench-{}", now_ms()))
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("create session")
        .error_for_status()
        .expect("create ok")
        .json()
        .await
        .expect("create json");
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let host_token = created["hostToken"].as_str().unwrap().to_string();
    let join_url = created["joinUrl"].as_str().unwrap().to_string();
    let join_token = url::Url::parse(&join_url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "t")
        .unwrap()
        .1
        .to_string();

    let received_events = Arc::new(AtomicU64::new(0));
    let received_batches = Arc::new(AtomicU64::new(0));
    let joined_count = Arc::new(AtomicU64::new(0));
    let latencies: Arc<std::sync::Mutex<Vec<u64>>> = Arc::new(std::sync::Mutex::new(Vec::new()));

    // Host per URL.
    let mut host_tasks = Vec::new();
    for url in &args.urls {
        let ws_url = format!(
            "{}/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=1",
            ws_base(url)
        );
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .expect("host ws");
        let ev = received_events.clone();
        let bat = received_batches.clone();
        let joi = joined_count.clone();
        let lat = latencies.clone();
        host_tasks.push(tokio::spawn(async move {
            let mut seq_seen: HashMap<String, u64> = HashMap::new();
            let mut sample_counter: u64 = 0;
            while let Some(Ok(msg)) = ws.next().await {
                if let Message::Text(t) = msg {
                    let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) else {
                        continue;
                    };
                    match v.get("type").and_then(|x| x.as_str()) {
                        Some("client-joined") => {
                            joi.fetch_add(1, Ordering::Relaxed);
                        }
                        Some("relay-batch") => {
                            bat.fetch_add(1, Ordering::Relaxed);
                            if let Some(events) = v.get("events").and_then(|x| x.as_array()) {
                                for e in events {
                                    ev.fetch_add(1, Ordering::Relaxed);
                                    sample_counter += 1;
                                    if sample_counter.is_multiple_of(16) {
                                        if let Some(ts) =
                                            e.pointer("/event/ts").and_then(|x| x.as_u64())
                                        {
                                            let _ = seq_seen
                                                .entry(
                                                    e["clientId"]
                                                        .as_str()
                                                        .unwrap_or("")
                                                        .to_string(),
                                                )
                                                .or_insert(0);
                                            lat.lock().unwrap().push(now_ms().saturating_sub(ts));
                                        }
                                    }
                                }
                            }
                        }
                        Some("relay") => {
                            ev.fetch_add(1, Ordering::Relaxed);
                        }
                        _ => {}
                    }
                }
            }
        }));
    }

    // Clients round-robin across URLs.
    let sent_total = Arc::new(AtomicU64::new(0));
    let connected = Arc::new(AtomicU64::new(0));
    let mut client_tasks = Vec::new();
    let interval_ms = if args.motion_per_sec == 0 {
        u64::MAX
    } else {
        1000 / args.motion_per_sec.max(1)
    };
    for idx in 0..args.clients {
        let url = args.urls[idx % args.urls.len()].clone();
        let http2 = http.clone();
        let conn2 = connected.clone();
        let sent2 = sent_total.clone();
        let duration = Duration::from_secs(args.duration_secs);
        let session_id = session_id.clone();
        let join_token = join_token.clone();
        client_tasks.push(tokio::spawn(async move {
            let conn: serde_json::Value = match http2
                .post(format!(
                    "{url}/v1/sessions/{session_id}/connect?t={join_token}"
                ))
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => match r.json().await {
                    Ok(v) => v,
                    Err(_) => return,
                },
                _ => return,
            };
            let cid = conn["clientId"].as_str().unwrap_or("").to_string();
            let cred = conn["credential"].as_str().unwrap_or("").to_string();
            // Prefer server-assigned shard URL when present.
            let target = conn["shardUrl"]
                .as_str()
                .map(|s| s.to_string())
                .unwrap_or_else(|| url.clone());
            let ws_url = format!(
                "{}/signal?v=1&role=client&session={session_id}&cid={cid}&credential={cred}",
                ws_base(&target)
            );
            let (mut ws, _) = match tokio_tungstenite::connect_async(&ws_url).await {
                Ok(x) => x,
                Err(e) => {
                    eprintln!("client connect failed: {e}");
                    return;
                }
            };
            conn2.fetch_add(1, Ordering::Relaxed);
            let deadline = Instant::now() + duration;
            let mut seq: u64 = 0;
            loop {
                if Instant::now() >= deadline {
                    break;
                }
                seq += 1;
                let gamma = ((seq % 60) as f64) - 30.0;
                let frame = serde_json::json!({
                    "type": "relay",
                    "event": {"type": "motion", "gamma": gamma, "seq": seq, "ts": now_ms()}
                })
                .to_string();
                if ws.send(Message::Text(frame.into())).await.is_ok() {
                    sent2.fetch_add(1, Ordering::Relaxed);
                } else {
                    break;
                }
                if interval_ms == u64::MAX {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(interval_ms)).await;
            }
            let _ = ws.send(Message::Text(
                serde_json::json!({"type":"relay","event":{"type":"bye","seq":seq+1,"ts":now_ms()}})
                    .to_string()
                    .into(),
            )).await;
            let _ = ws.close(None).await;
        }));
    }

    for t in client_tasks {
        let _ = t.await;
    }
    // Drain window for final batches.
    tokio::time::sleep(Duration::from_millis(600)).await;
    for t in host_tasks {
        t.abort();
    }

    let mut samples = latencies.lock().unwrap().clone();
    samples.sort_unstable();
    let pct = |p: f64| -> u64 {
        if samples.is_empty() {
            return 0;
        }
        let idx = ((samples.len() as f64 * p).ceil() as usize)
            .saturating_sub(1)
            .min(samples.len() - 1);
        samples[idx]
    };
    let elapsed = started.elapsed().as_secs_f64();
    let summary = serde_json::json!({
        "urls": args.urls,
        "clientsRequested": args.clients,
        "clientsConnected": connected.load(Ordering::Relaxed),
        "clientsJoinedAtHost": joined_count.load(Ordering::Relaxed),
        "durationSecsConfigured": args.duration_secs,
        "motionPerSecPerClient": args.motion_per_sec,
        "motionsSent": sent_total.load(Ordering::Relaxed),
        "eventsReceivedAtHosts": received_events.load(Ordering::Relaxed),
        "batchesReceived": received_batches.load(Ordering::Relaxed),
        "latencyMsSampled": {
            "count": samples.len(),
            "p50": pct(0.50),
            "p95": pct(0.95),
            "p99": pct(0.99),
            "max": samples.last().copied().unwrap_or(0),
        },
        "elapsedSecs": (elapsed * 1000.0).round() / 1000.0,
        "note": "motion delivered latest-per-client in 50ms relay-batch envelopes; sent>received is expected under aggregation",
    });
    println!("{}", serde_json::to_string_pretty(&summary).unwrap());
    if connected.load(Ordering::Relaxed) as usize != args.clients {
        std::process::exit(2);
    }
}
