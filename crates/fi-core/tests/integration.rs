//! Local host integration: servers on ephemeral test ports (production
//! defaults remain 3001/3002), token flow, motion -> snapshot, OBS
//! interactionPage compat routes, and lifecycle race settling.
use futures_util::{SinkExt, StreamExt};
use std::path::PathBuf;
use tokio_tungstenite::tungstenite::Message;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Tests bind ephemeral ports, so they cannot collide with each other or
/// with other test binaries/processes over the fixed production ports.
/// The guard remains because the fake-tunnel tests communicate through
/// process-global env vars (`FI_FAKE_*`, `FAN_INTERACTIFY_RELAY_URLS`),
/// which must not overlap.
static SERIAL: std::sync::OnceLock<std::sync::Arc<tokio::sync::Mutex<()>>> =
    std::sync::OnceLock::new();

fn serial_guard() -> tokio::sync::OwnedMutexGuard<()> {
    let lock = SERIAL
        .get_or_init(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    loop {
        match lock.clone().try_lock_owned() {
            Ok(g) => return g,
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(10)),
        }
    }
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

async fn wait_until<F: Fn() -> bool>(what: &str, timeout: std::time::Duration, f: F) {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if f() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

/// Poll the local `/api/state` snapshot until it holds exactly
/// `expected` devices (bounded, then panic with context).
type TestWs =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn next_interaction_until(
    stream: &mut TestWs,
    mut pred: impl FnMut(&serde_json::Value) -> bool,
) -> serde_json::Value {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for interaction frame"
        );
        let msg = tokio::time::timeout(remaining, stream.next())
            .await
            .expect("timed out waiting for interaction frame")
            .expect("interaction stream ended")
            .expect("interaction stream error");
        let Message::Text(text) = msg else {
            continue;
        };
        let value: serde_json::Value = serde_json::from_str(&text).expect("interaction json");
        if pred(&value) {
            return value;
        }
    }
}

async fn wait_for_devices(http: &reqwest::Client, local_port: u16, expected: usize) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let api: serde_json::Value = http
            .get(format!("http://127.0.0.1:{local_port}/api/state"))
            .send()
            .await
            .expect("state request")
            .json()
            .await
            .expect("state json");
        let n = api["snapshot"]["devices"]
            .as_array()
            .map(|a| a.len())
            .unwrap_or(usize::MAX);
        if n == expected {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for {expected} device(s) in snapshot (last seen {n})"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

async fn port_listening(port: u16) -> bool {
    tokio::time::timeout(
        std::time::Duration::from_millis(300),
        tokio::net::TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

/// Best-effort OS-level view of who (if anyone) still listens on `port`,
/// for failure diagnostics only (`ss -ltnp` on Unix, `netstat -ano` on
/// Windows). Never fatal: empty string when unavailable.
fn port_owner_hint(port: u16) -> String {
    #[cfg(unix)]
    {
        let out = std::process::Command::new("ss").args(["-ltnp"]).output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter(|l| l.contains(&format!(":{port} ")))
                .collect::<Vec<_>>()
                .join("\n"),
            Err(_) => String::new(),
        }
    }
    #[cfg(windows)]
    {
        let needle = format!(":{port} ");
        let out = std::process::Command::new("netstat")
            .args(["-ano"])
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter(|l| l.contains(&needle) && l.contains("LISTENING"))
                .collect::<Vec<_>>()
                .join("\n"),
            Err(_) => String::new(),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = port;
        String::new()
    }
}

/// Assert both ephemeral ports are really released *now* (this helper
/// never waits or retries — a still-bound port means stop/shutdown
/// returned early, which is exactly the bug class these tests guard).
/// On failure the message names the offending port, the service state
/// and the OS-level listener owner.
async fn assert_ports_released(
    svc: &std::sync::Arc<fi_core::app_service::AppService>,
    public_port: u16,
    local_port: u16,
    context: &str,
) {
    let pub_listening = port_listening(public_port).await;
    let local_listening = port_listening(local_port).await;
    assert!(
        !pub_listening,
        "{context}: public port {public_port} still listening after stop/shutdown \
         (service state: {:?}); listener: {}",
        svc.get_state(),
        port_owner_hint(public_port)
    );
    assert!(
        !local_listening,
        "{context}: local port {local_port} still listening after stop/shutdown \
         (service state: {:?}); listener: {}",
        svc.get_state(),
        port_owner_hint(local_port)
    );
}

fn unique_tmpdir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir =
        std::env::temp_dir().join(format!("fi-core-test-{tag}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_servers_and_ws_flow() {
    let _guard = serial_guard();
    let root = repo_root();
    let user_data = unique_tmpdir("svc");
    // Pre-seed an old-format setting to verify migration reads it.
    let (tx, _rx) = tokio::sync::mpsc::channel(16);
    let svc = fi_core::app_service::AppService::new(
        fi_core::app_service::AppPaths {
            user_data_dir: user_data.clone(),
            audience_dir: root.join("audience"),
            interaction_dir: root.join("interactionPage"),
            interactive_dir: root.join("interactive"),
            interactive_page_dir: root.join("interactivePage"),
            simulator_dir: root.join("tools/simulator"),
            classic_dir: root.join("audience"),
            cloudflared_binary: "nonexistent-cloudflared".into(),
            legacy_db_candidates: vec![],
            dev_mode: true,
            public_port: 0,
            local_port: 0,
        },
        tx,
    );
    // Settings defaults + persistence file created.
    let settings = svc.get_settings();
    assert_eq!(settings.tunnel_mode.as_str(), "quick");
    assert!(user_data.join("fan-interactify.db").exists());

    let state = svc.start_service().await;
    assert_eq!(state.service.status, "running");
    let public_port = state.service.public_port;
    let local_port = state.service.local_port;
    assert_ne!(public_port, 0, "ephemeral public port must be published");
    assert_ne!(local_port, 0, "ephemeral local port must be published");
    assert_ne!(public_port, local_port);

    let http = reqwest::Client::new();
    // Public health + local health.
    let h1: serde_json::Value = http
        .get(format!("http://127.0.0.1:{public_port}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(h1["ok"], true);
    let h2: serde_json::Value = http
        .get(format!("http://127.0.0.1:{local_port}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(h2["service"], "fan-interactify-local");

    // Dev session token (loopback, no forwarded headers).
    let dev: serde_json::Value = http
        .get(format!("http://127.0.0.1:{local_port}/api/dev/session"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = dev["token"].as_str().unwrap().to_string();
    assert!(dev["joinUrl"].is_null() || dev["joinUrl"].as_str().is_some());

    // OBS compat: merged + layered pages served on 3001.
    for url in [
        format!("http://127.0.0.1:{public_port}/interactionPage/"),
        format!("http://127.0.0.1:{public_port}/interactionPage/?layer=sticks"),
        format!("http://127.0.0.1:{public_port}/interactionPage/?layer=qr"),
    ] {
        let url = url.as_str();
        let r = http.get(url).send().await.unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK, "{url}");
        let body = r.text().await.unwrap();
        assert!(
            body.contains("obs") || body.contains("<html") || body.contains("layer"),
            "{url} body unexpected"
        );
    }
    // Audience root served.
    let aud = http
        .get(format!("http://127.0.0.1:{public_port}/"))
        .send()
        .await
        .unwrap();
    assert_eq!(aud.status(), reqwest::StatusCode::OK);

    // Live-interaction static pages are served with script-src 'self' CSP.
    for (path, marker) in [
        ("/interactive/", "interactive.js"),
        ("/interactive/interactive.js", "/interaction/ws"),
        ("/interactivePage/", "obs.js"),
        ("/interactivePage/obs.js", "/interaction/live"),
    ] {
        let url = format!("http://127.0.0.1:{public_port}{path}");
        let r = http.get(&url).send().await.unwrap();
        assert_eq!(r.status(), reqwest::StatusCode::OK, "{url}");
        let csp = r
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        assert!(
            csp.contains("script-src 'self'") && !csp.contains("'unsafe-inline'; script-src"),
            "{url} CSP: {csp}"
        );
        let body = r.text().await.unwrap();
        assert!(body.contains(marker), "{url} missing {marker}");
    }
    let redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
        .get(format!("http://127.0.0.1:{public_port}/interactive"))
        .send()
        .await
        .unwrap();
    assert_eq!(redirect.status(), reqwest::StatusCode::PERMANENT_REDIRECT);

    // OBS interaction layer WS gets initial snapshot without a token.
    let (mut obs_ws, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{local_port}/interaction/live"))
            .await
            .expect("obs interaction live ws");
    let obs_init =
        next_interaction_until(&mut obs_ws, |v| v["message"]["type"] == "snapshot").await;
    assert_eq!(obs_init["type"], "interaction");
    assert_eq!(obs_init["message"]["snapshot"]["revision"], 0);

    // Interaction WS requires the session token.
    let bad_interaction =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{public_port}/interaction/ws"))
            .await;
    assert!(
        bad_interaction.is_err(),
        "interaction ws without token must fail"
    );

    // Host creates + starts a Test activity through the service API.
    let created = svc
        .interaction_create_activity(fi_protocol::InteractionActivityInput {
            kind: fi_protocol::InteractionActivityKind::Test,
            title: "整合測試".into(),
            prompt: Some("送出測試".into()),
            options: Vec::new(),
            allow_change: false,
            correct_option_id: None,
            questions: Vec::new(),
            selection_mode: Default::default(),
            show_live_results: false,
            duration_secs: 0,
            winner_count: 0,
            excluded_participant_ids: Vec::new(),
        })
        .expect("create interaction activity");
    assert_eq!(
        created.status,
        fi_protocol::InteractionActivityStatus::Draft
    );
    let started = svc
        .interaction_start_activity(Some(&created.id))
        .expect("start interaction activity");
    assert_eq!(started.status, fi_protocol::InteractionActivityStatus::Open);

    let (mut interaction_ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{public_port}/interaction/ws?t={token}"
    ))
    .await
    .expect("interaction ws");
    let welcome =
        next_interaction_until(&mut interaction_ws, |v| v["message"]["type"] == "welcome").await;
    assert_eq!(welcome["type"], "interaction");
    assert_eq!(welcome["message"]["protocolVersion"], 1);
    assert!(!welcome["message"]["participantId"]
        .as_str()
        .unwrap_or("")
        .is_empty());
    assert_eq!(
        welcome["message"]["snapshot"]["primaryActivity"]["id"],
        created.id.as_str()
    );
    assert_eq!(
        welcome["message"]["snapshot"]["primaryActivity"]["status"],
        "open"
    );

    interaction_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {"type": "join", "nickname": "測試觀眾"}
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let joined = next_interaction_until(&mut interaction_ws, |v| {
        v["message"]["type"] == "snapshot" && v["message"]["snapshot"]["participantCount"] == 1
    })
    .await;
    assert_eq!(joined["message"]["snapshot"]["participantCount"], 1);

    interaction_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": created.id.as_str(),
                    "requestId": "req-1",
                    "action": {"kind": "test", "note": "hello"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let acted = next_interaction_until(&mut interaction_ws, |v| {
        v["message"]["type"] == "snapshot"
            && v["message"]["snapshot"]["primaryActivity"]["testCount"] == 1
    })
    .await;
    assert_eq!(acted["message"]["snapshot"]["participantCount"], 1);
    assert!(acted["message"]["snapshot"]["leaderboard"].is_array());
    let obs_snap = next_interaction_until(&mut obs_ws, |v| {
        v["message"]["type"] == "snapshot"
            && v["message"]["snapshot"]["primaryActivity"]["testCount"] == 1
    })
    .await;
    assert_eq!(obs_snap["message"]["snapshot"]["reactions"]["heart"], 0);

    // Unsupported action is rejected with its requestId, not silently counted.
    interaction_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": created.id.as_str(),
                    "requestId": "req-choice",
                    "action": {"kind": "choice", "optionId": "a"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let rejected = next_interaction_until(&mut interaction_ws, |v| {
        v["message"]["type"] == "rejected" && v["message"]["requestId"] == "req-choice"
    })
    .await;
    // Choice is a real action now; on a Test activity it is the wrong action.
    assert_eq!(rejected["message"]["code"], "wrong_action");
    assert_eq!(
        svc.interaction_snapshot()
            .primary_activity
            .unwrap()
            .test_count,
        1
    );
    // Ending the activity leaves the snapshot ended.
    let ended = svc.interaction_end_activity().expect("end activity");
    assert_eq!(ended.status, fi_protocol::InteractionActivityStatus::Ended);
    let _ = interaction_ws.close(None).await;
    let _ = obs_ws.close(None).await;

    // Unauthorized WS rejected (no token).
    let bad = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{public_port}/ws")).await;
    assert!(bad.is_err(), "ws without token must fail");

    // Authorized audience WS -> welcome + display; motion updates snapshot.
    let (mut ws, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{public_port}/ws?t={token}"))
            .await
            .expect("audience ws");
    let first = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    match first {
        Message::Text(t) => {
            let v: serde_json::Value = serde_json::from_str(&t).unwrap();
            assert_eq!(v["type"], "welcome");
        }
        other => panic!("expected welcome text, got {other:?}"),
    }
    ws.send(Message::Text(
        serde_json::json!({"type":"motion","gamma":40.0,"seq":1,"ts":1000})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let api: serde_json::Value = http
        .get(format!("http://127.0.0.1:{local_port}/api/state"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        api["snapshot"]["devices"].as_array().map(|a| a.len()),
        Some(1)
    );
    assert_eq!(api["snapshot"]["devices"][0]["rotation"], 1);

    // Local /live receives init frame.
    let (mut live, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{local_port}/live"))
            .await
            .expect("live ws");
    let init = tokio::time::timeout(std::time::Duration::from_secs(5), live.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    match init {
        Message::Text(t) => {
            let v: serde_json::Value = serde_json::from_str(&t).unwrap();
            assert_eq!(v["type"], "init");
        }
        other => panic!("expected init, got {other:?}"),
    }

    // Bye removes the audience immediately (no TTL wait).
    ws.send(Message::Text(
        serde_json::json!({"type":"bye","seq":2,"ts":2000})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    wait_for_devices(&http, local_port, 0).await;

    // Abrupt disconnect (drop without Bye) is also cleaned up promptly
    // by the socket-close path.
    let (mut ws2, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{public_port}/ws?t={token}"))
            .await
            .expect("second audience ws");
    let welcome2 = tokio::time::timeout(std::time::Duration::from_secs(5), ws2.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(welcome2, Message::Text(_)));
    wait_for_devices(&http, local_port, 1).await;
    drop(ws2);
    wait_for_devices(&http, local_port, 0).await;

    let _ = ws.close(None).await;
    let _ = live.close(None).await;
    let stopped = svc.stop_service().await;
    assert_eq!(stopped.service.status, "stopped");
    // After stop returns, both ports must actually be released (server
    // tasks were awaited to completion, not merely aborted-and-forgotten).
    assert_ports_released(&svc, public_port, local_port, "after stop").await;
    let _ = std::fs::remove_dir_all(&user_data);
}

/// Phase 3 over the Quick path: word-cloud moderation gating (pending
/// words invisible to audience + OBS until approved, blocked submits
/// rejected) and a raffle enter → lock → draw cycle with personal
/// winner state, all through the real service and WebSockets.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn phase3_word_cloud_and_raffle_over_quick_ws() {
    let _guard = serial_guard();
    let root = repo_root();
    let user_data = unique_tmpdir("phase3");
    let (tx, _rx) = tokio::sync::mpsc::channel(16);
    let svc = fi_core::app_service::AppService::new(
        fi_core::app_service::AppPaths {
            user_data_dir: user_data.clone(),
            audience_dir: root.join("audience"),
            interaction_dir: root.join("interactionPage"),
            interactive_dir: root.join("interactive"),
            interactive_page_dir: root.join("interactivePage"),
            simulator_dir: root.join("tools/simulator"),
            classic_dir: root.join("audience"),
            cloudflared_binary: "nonexistent-cloudflared".into(),
            legacy_db_candidates: vec![],
            dev_mode: true,
            public_port: 0,
            local_port: 0,
        },
        tx,
    );
    let state = svc.start_service().await;
    assert_eq!(state.service.status, "running");
    let public_port = state.service.public_port;
    let local_port = state.service.local_port;
    let http = reqwest::Client::new();
    let dev: serde_json::Value = http
        .get(format!("http://127.0.0.1:{local_port}/api/dev/session"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = dev["token"].as_str().unwrap().to_string();

    let base_input = |kind: fi_protocol::InteractionActivityKind, title: &str| {
        fi_protocol::InteractionActivityInput {
            kind,
            title: title.into(),
            prompt: None,
            options: Vec::new(),
            allow_change: false,
            correct_option_id: None,
            questions: Vec::new(),
            selection_mode: Default::default(),
            show_live_results: false,
            duration_secs: 0,
            winner_count: 0,
            excluded_participant_ids: Vec::new(),
        }
    };

    // Word cloud: submit while pending, approve from the host side.
    let created = svc
        .interaction_create_activity(base_input(
            fi_protocol::InteractionActivityKind::WordCloud,
            "文字雲",
        ))
        .expect("create word cloud");
    svc.interaction_start_activity(Some(&created.id))
        .expect("start word cloud");
    let (mut obs_ws, _) =
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{local_port}/interaction/live"))
            .await
            .expect("obs live ws");
    let _ = next_interaction_until(&mut obs_ws, |v| v["message"]["type"] == "snapshot").await;
    let (mut audience_ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{public_port}/interaction/ws?t={token}"
    ))
    .await
    .expect("audience interaction ws");
    let welcome =
        next_interaction_until(&mut audience_ws, |v| v["message"]["type"] == "welcome").await;
    let participant_id = welcome["message"]["participantId"]
        .as_str()
        .unwrap()
        .to_string();
    audience_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {"type": "join", "nickname": "整合測試"}
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    audience_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": created.id.as_str(),
                    "requestId": "w-1",
                    "action": {"kind": "word_cloud_submit", "text": "晴天"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    // Personal snapshot confirms the submission; the public aggregate
    // must still be empty everywhere (pending moderation).
    let pending = next_interaction_until(&mut audience_ws, |v| {
        v["message"]["snapshot"]["viewer"]["textSubmissionCount"] == 1
    })
    .await;
    let pending_activity = &pending["message"]["snapshot"]["primaryActivity"];
    assert!(
        pending_activity["wordCloudEntries"].is_null()
            || pending_activity["wordCloudEntries"]
                .as_array()
                .map(|a| a.is_empty())
                .unwrap_or(true),
        "pending word must not appear in audience snapshot: {pending_activity}"
    );
    let host_snapshot = svc.interaction_snapshot();
    let submissions = host_snapshot
        .primary_activity
        .as_ref()
        .unwrap()
        .word_cloud_submissions
        .clone();
    assert_eq!(submissions.len(), 1);
    assert_eq!(submissions[0].text, "晴天");
    svc.interaction_moderate_word_cloud(&submissions[0].id, "approve")
        .expect("approve word");
    let approved = next_interaction_until(&mut audience_ws, |v| {
        v["message"]["snapshot"]["primaryActivity"]["wordCloudEntries"][0]["text"] == "晴天"
    })
    .await;
    assert_eq!(
        approved["message"]["snapshot"]["primaryActivity"]["wordCloudEntries"][0]["count"],
        1
    );
    let obs_snap = next_interaction_until(&mut obs_ws, |v| {
        v["message"]["snapshot"]["primaryActivity"]["wordCloudEntries"][0]["text"] == "晴天"
    })
    .await;
    assert!(
        obs_snap["message"]["snapshot"]["primaryActivity"]["wordCloudSubmissions"].is_null()
            || obs_snap["message"]["snapshot"]["primaryActivity"]["wordCloudSubmissions"]
                .as_array()
                .map(|a| a.is_empty())
                .unwrap_or(true)
    );
    // Blocking this participant rejects the next word submit live.
    svc.interaction_set_participant_blocked(&participant_id, true)
        .expect("block participant");
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    audience_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": created.id.as_str(),
                    "requestId": "w-2",
                    "action": {"kind": "word_cloud_submit", "text": "被封鎖"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let rejected = next_interaction_until(&mut audience_ws, |v| {
        v["message"]["type"] == "rejected" && v["message"]["requestId"] == "w-2"
    })
    .await;
    assert_eq!(rejected["message"]["code"], "participant_blocked");
    svc.interaction_end_activity().expect("end word cloud");

    // Raffle: enter, close, draw; the sole entrant must win and see it.
    let mut raffle = base_input(fi_protocol::InteractionActivityKind::Raffle, "抽獎");
    raffle.winner_count = 1;
    let raffle_created = svc
        .interaction_create_activity(raffle)
        .expect("create raffle");
    svc.interaction_start_activity(Some(&raffle_created.id))
        .expect("start raffle");
    audience_ws
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": raffle_created.id.as_str(),
                    "requestId": "r-1",
                    "action": {"kind": "raffle_enter"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let entered = next_interaction_until(&mut audience_ws, |v| {
        v["message"]["snapshot"]["viewer"]["raffleEntered"] == true
    })
    .await;
    assert_eq!(
        entered["message"]["snapshot"]["primaryActivity"]["entrantCount"],
        1
    );
    svc.interaction_lock_activity()
        .expect("close raffle entries");
    let view = svc.interaction_draw_raffle().expect("draw raffle");
    assert_eq!(view.winners.len(), 1);
    let won = next_interaction_until(&mut audience_ws, |v| {
        v["message"]["snapshot"]["viewer"]["raffleWon"] == true
    })
    .await;
    let winner = &won["message"]["snapshot"]["primaryActivity"]["winners"][0];
    assert_eq!(winner["displayName"], "整合測試");
    assert!(
        winner.get("participantId").is_none(),
        "audience winners carry no participant id"
    );
    let _ = audience_ws.close(None).await;
    let _ = obs_ws.close(None).await;
    let stopped = svc.stop_service().await;
    assert_eq!(stopped.service.status, "stopped");
    assert_ports_released(&svc, public_port, local_port, "phase3 test cleanup").await;
    let _ = std::fs::remove_dir_all(&user_data);
}

/// Lifecycle races: concurrent start/stop, duplicate stop/start, a failing
/// mode switch (rollback), P2P rejection, and quit shutdown. Uses the fake
/// cloudflared binary so no external tunnel is involved, and a dead loopback
/// relay URL so the VPS attempt fails locally.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lifecycle_races_settle_release_ports_and_kill_tunnel() {
    let _guard = serial_guard();
    let root = repo_root();
    let user_data = unique_tmpdir("race");
    let pid_file = user_data.join("pids.txt");
    std::env::set_var("FI_FAKE_CLOUDFLARED_MODE", "immediate");
    std::env::set_var("FI_FAKE_PID_FILE", pid_file.to_string_lossy().as_ref());
    std::env::set_var(
        "FI_FAKE_DONE_FILE",
        user_data.join("done.txt").to_string_lossy().as_ref(),
    );
    std::env::set_var("FAN_INTERACTIFY_RELAY_URLS", "http://127.0.0.1:1");
    let (tx, mut rx) = tokio::sync::mpsc::channel(256);
    let collector = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    let svc = fi_core::app_service::AppService::new(
        fi_core::app_service::AppPaths {
            user_data_dir: user_data.clone(),
            audience_dir: root.join("audience"),
            interaction_dir: root.join("interactionPage"),
            interactive_dir: root.join("interactive"),
            interactive_page_dir: root.join("interactivePage"),
            simulator_dir: root.join("tools/simulator"),
            classic_dir: root.join("audience"),
            cloudflared_binary: env!("CARGO_BIN_EXE_fake_cloudflared").to_string(),
            legacy_db_candidates: vec![],
            dev_mode: true,
            public_port: 0,
            local_port: 0,
        },
        tx,
    );
    let pids = |pid_file: &PathBuf| -> Vec<u32> {
        std::fs::read_to_string(pid_file)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect()
    };

    // Start, then concurrent duplicate starts: still one tunnel child.
    let state = svc.start_service().await;
    assert_eq!(state.service.status, "running");
    let mut public_port = state.service.public_port;
    let mut local_port = state.service.local_port;
    assert_ne!(public_port, 0);
    assert_ne!(local_port, 0);
    assert!(
        port_listening(public_port).await && port_listening(local_port).await,
        "both ephemeral ports must listen after start (pub={public_port} local={local_port})"
    );
    wait_until("fake tunnel pid", std::time::Duration::from_secs(5), || {
        !pids(&pid_file).is_empty()
    })
    .await;
    let (a, b) = tokio::join!(svc.start_service(), svc.start_service());
    assert_eq!(a.service.status, "running");
    assert_eq!(b.service.status, "running");
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(
        pids(&pid_file).len(),
        1,
        "duplicate starts spawn one tunnel"
    );

    // Concurrent duplicate stops: both settle stopped, ports + child gone.
    let (a, b) = tokio::join!(svc.stop_service(), svc.stop_service());
    assert_eq!(a.service.status, "stopped");
    assert_eq!(b.service.status, "stopped");
    assert_ports_released(&svc, public_port, local_port, "after concurrent stops").await;
    wait_until(
        "fake tunnel dead",
        std::time::Duration::from_secs(5),
        || pids(&pid_file).iter().all(|p| !pid_alive(*p)),
    )
    .await;

    // Concurrent start+stop: outcome may be either serialized result, but a
    // final stop must always settle with no listeners and no tunnel child.
    let _ = tokio::join!(svc.start_service(), svc.stop_service());
    let settled = svc.stop_service().await;
    assert_eq!(settled.service.status, "stopped");
    // The join may have created a fresh ephemeral generation; its ports
    // are the ones that must be released now.
    public_port = settled.service.public_port;
    local_port = settled.service.local_port;
    assert_ports_released(
        &svc,
        public_port,
        local_port,
        "after start+stop race settles",
    )
    .await;
    wait_until(
        "all fake tunnels dead",
        std::time::Duration::from_secs(5),
        || pids(&pid_file).iter().all(|p| !pid_alive(*p)),
    )
    .await;

    // Restart cleanly (start -> stop -> start), then exercise mode guards:
    let state = svc.start_service().await;
    assert_eq!(state.service.status, "running");
    public_port = state.service.public_port;
    local_port = state.service.local_port;

    // Tunnel restart while running must keep the service up on the same
    // ports and spawn a fresh tunnel child (pid appended by the fake).
    let pids_before_restart = pids(&pid_file).len();
    let restarted = svc.restart_tunnel().await;
    assert_eq!(restarted.service.status, "running");
    assert!(
        port_listening(public_port).await && port_listening(local_port).await,
        "service must stay up across tunnel restart"
    );
    wait_until(
        "tunnel child after restart",
        std::time::Duration::from_secs(5),
        || pids(&pid_file).len() > pids_before_restart,
    )
    .await;
    let p2p_err = svc
        .set_tunnel_mode(fi_protocol::ConnectionMode::VpsP2p)
        .await;
    // This test binary builds fi-transport without p2p-webrtc, so a
    // vps-p2p switch is created as a relay session; against the dead
    // loopback relay it fails and must roll back like any VPS switch.
    assert!(
        p2p_err.is_err(),
        "vps-p2p switch to dead relay must fail and roll back"
    );
    assert_eq!(
        svc.get_settings().tunnel_mode,
        fi_protocol::ConnectionMode::Quick
    );
    // VPS switch against the dead loopback relay fails and rolls back to
    // the previous (quick) mode instead of leaving a half-switched state.
    let relay_err = svc
        .set_tunnel_mode(fi_protocol::ConnectionMode::VpsRelay)
        .await;
    assert!(
        relay_err.is_err(),
        "dead relay switch must fail: {relay_err:?}"
    );
    assert_eq!(
        svc.get_settings().tunnel_mode,
        fi_protocol::ConnectionMode::Quick,
        "failed switch must not persist the new mode"
    );
    assert_eq!(svc.get_state().service.status, "running");
    assert!(
        port_listening(public_port).await,
        "service still up after rollback"
    );

    // Quit shutdown: idempotent, terminal, releases everything.
    svc.shutdown().await.expect("graceful shutdown");
    svc.shutdown().await.expect("second shutdown is a no-op");
    assert_ports_released(&svc, public_port, local_port, "after shutdown").await;
    wait_until(
        "tunnel dead after shutdown",
        std::time::Duration::from_secs(5),
        || pids(&pid_file).iter().all(|p| !pid_alive(*p)),
    )
    .await;
    let after = svc.start_service().await;
    assert_eq!(after.service.status, "stopped", "no starts after shutdown");
    assert!(
        !port_listening(public_port).await,
        "no listener may appear after post-shutdown start attempt"
    );

    collector.abort();
    std::env::remove_var("FAN_INTERACTIFY_RELAY_URLS");
    let _ = std::fs::remove_dir_all(&user_data);
}

/// Start racing quit-shutdown: whichever lifecycle operation wins the
/// lock, shutdown is terminal — after both futures settle, no listener
/// may remain (on whichever ephemeral ports the start may have bound),
/// no fake tunnel child may live, and a later start must stay stopped.
/// Also covers repeated shutdown concurrent with start.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn start_racing_shutdown_settles_with_no_listeners() {
    let _guard = serial_guard();
    let root = repo_root();
    let user_data = unique_tmpdir("shutdownrace");
    let pid_file = user_data.join("pids.txt");
    std::env::set_var("FI_FAKE_CLOUDFLARED_MODE", "immediate");
    std::env::set_var("FI_FAKE_PID_FILE", pid_file.to_string_lossy().as_ref());
    std::env::set_var(
        "FI_FAKE_DONE_FILE",
        user_data.join("done.txt").to_string_lossy().as_ref(),
    );
    let (tx, mut rx) = tokio::sync::mpsc::channel(256);
    let collector = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    let svc = fi_core::app_service::AppService::new(
        fi_core::app_service::AppPaths {
            user_data_dir: user_data.clone(),
            audience_dir: root.join("audience"),
            interaction_dir: root.join("interactionPage"),
            interactive_dir: root.join("interactive"),
            interactive_page_dir: root.join("interactivePage"),
            simulator_dir: root.join("tools/simulator"),
            classic_dir: root.join("audience"),
            cloudflared_binary: env!("CARGO_BIN_EXE_fake_cloudflared").to_string(),
            legacy_db_candidates: vec![],
            dev_mode: true,
            public_port: 0,
            local_port: 0,
        },
        tx,
    );
    let pids = |pid_file: &PathBuf| -> Vec<u32> {
        std::fs::read_to_string(pid_file)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect()
    };

    // Race start against shutdown (and a duplicate shutdown): the start
    // either completes and is then stopped by shutdown, or observes the
    // shutdown flag and refuses to bind anything.
    let (start_state, _shutdown_res, _shutdown2_res) =
        tokio::join!(svc.start_service(), svc.shutdown(), svc.shutdown());
    let public_port = start_state.service.public_port;
    let local_port = start_state.service.local_port;
    assert_eq!(svc.get_state().service.status, "stopped");
    if public_port != 0 && local_port != 0 {
        assert_ports_released(&svc, public_port, local_port, "after start/shutdown race").await;
    }
    // Whichever ports the (possibly refused) start published, a further
    // start attempt must remain stopped and bind nothing.
    let after = svc.start_service().await;
    assert_eq!(after.service.status, "stopped", "no starts after shutdown");
    assert_eq!(svc.shutdown().await, Ok(()), "shutdown stays idempotent");
    wait_until(
        "all fake tunnels dead after shutdown race",
        std::time::Duration::from_secs(5),
        || pids(&pid_file).iter().all(|p| !pid_alive(*p)),
    )
    .await;

    collector.abort();
    let _ = std::fs::remove_dir_all(&user_data);
}
