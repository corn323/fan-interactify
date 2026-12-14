//! Security regression tests against a spawned real relay binary:
//! - rejected (unauthenticated) handshakes must not leak connection budget
//! - per-IP handshake rate limiting engages before auth
//! - half-open peers (never ponging) are closed by the pong deadline
use futures_util::{SinkExt, StreamExt};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

struct NodeGuard(Child);
impl Drop for NodeGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").expect("bind probe");
    l.local_addr().unwrap().port()
}

fn spawn_relay(port: u16, extra_env: &[(&str, &str)]) -> NodeGuard {
    let bin = env!("CARGO_BIN_EXE_fi-relay");
    let mut cmd = Command::new(bin);
    cmd.env("RELAY_HOST", "127.0.0.1")
        .env("RELAY_PORT", port.to_string())
        .env("RELAY_NODE_ID", "sec-test")
        .env("RELAY_INTERNAL_SECRET", "sec-internal-0123456789abcdef")
        .env("RELAY_CREDENTIAL_SECRET", "sec-credential-0123456789ab")
        .env(
            "RELAY_AUDIENCE_DIR",
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../audience"),
        )
        .env("RUST_LOG", "warn")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    NodeGuard(cmd.spawn().expect("spawn relay"))
}

async fn wait_health(port: u16) {
    let client = reqwest::Client::new();
    for _ in 0..80 {
        if let Ok(r) = client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await
        {
            if r.status().is_success() {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    panic!("relay on {port} did not become healthy");
}

async fn health_json(port: u16) -> serde_json::Value {
    reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/health"))
        .send()
        .await
        .expect("health")
        .error_for_status()
        .expect("health ok")
        .json()
        .await
        .expect("health json")
}

async fn connections(port: u16) -> u64 {
    health_json(port).await["connections"]
        .as_u64()
        .expect("connections field")
}

async fn create_session(port: u16) -> (String, String) {
    let created: serde_json::Value = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/v1/sessions"))
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("create")
        .error_for_status()
        .expect("create ok")
        .json()
        .await
        .expect("create json");
    (
        created["session"]["id"].as_str().unwrap().to_string(),
        created["hostToken"].as_str().unwrap().to_string(),
    )
}

async fn create_session_full(port: u16) -> (String, String, String) {
    let created: serde_json::Value = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/v1/sessions"))
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("create")
        .error_for_status()
        .expect("create ok")
        .json()
        .await
        .expect("create json");
    let join_url = created["joinUrl"].as_str().unwrap().to_string();
    let join_token = join_url
        .split("?t=")
        .nth(1)
        .expect("join token in joinUrl")
        .to_string();
    (
        created["session"]["id"].as_str().unwrap().to_string(),
        created["hostToken"].as_str().unwrap().to_string(),
        join_token,
    )
}

async fn issue_credential(port: u16, session_id: &str, join_token: &str) -> (String, String) {
    let resp = reqwest::Client::new()
        .post(format!(
            "http://127.0.0.1:{port}/v1/sessions/{session_id}/connect?t={join_token}"
        ))
        .send()
        .await
        .expect("connect endpoint");
    assert!(
        resp.status().is_success(),
        "connect status: {}",
        resp.status()
    );
    let v: serde_json::Value = resp.json().await.expect("connect json");
    (
        v["clientId"].as_str().unwrap().to_string(),
        v["credential"].as_str().unwrap().to_string(),
    )
}

async fn connect_client(
    port: u16,
    session_id: &str,
    cid: &str,
    credential: &str,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    tokio_tungstenite::tungstenite::Error,
> {
    tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{port}/signal?role=client&v=1&session={session_id}&cid={cid}&credential={credential}"
    ))
    .await
    .map(|(ws, _)| ws)
}

async fn wait_connections(port: u16, want: u64, secs: u64) -> bool {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < deadline {
        if connections(port).await == want {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    false
}

fn ws_status(err: &tokio_tungstenite::tungstenite::Error) -> Option<u16> {
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => Some(resp.status().as_u16()),
        _ => None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rejected_handshakes_do_not_leak_connection_budget() {
    let port = free_port();
    // Generous handshake limit: this test isolates the accounting leak.
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_HANDSHAKE_LIMIT", "100000"),
            ("RELAY_HANDSHAKE_WINDOW_MS", "60000"),
        ],
    );
    wait_health(port).await;
    let (session_id, host_token) = create_session(port).await;

    // Unauthenticated client attempts (bad credential) and host attempts
    // (bad token) are all rejected; none may consume connection budget.
    for _ in 0..12 {
        let url = format!(
            "ws://127.0.0.1:{port}/signal?role=client&v=1&session={session_id}&cid=0123456789abcdef01234567&credential=forged"
        );
        match tokio_tungstenite::connect_async(&url).await {
            Ok(_) => panic!("forged credential must be rejected"),
            Err(e) => assert_eq!(ws_status(&e), Some(401), "client reject status: {e}"),
        }
    }
    for _ in 0..6 {
        let url = format!(
            "ws://127.0.0.1:{port}/signal?role=host&v=1&session={session_id}&token=wrong-token"
        );
        match tokio_tungstenite::connect_async(&url).await {
            Ok(_) => panic!("wrong host token must be rejected"),
            Err(e) => assert_eq!(ws_status(&e), Some(401), "host reject status: {e}"),
        }
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        connections(port).await,
        0,
        "rejected handshakes leaked connection budget"
    );

    // A valid host connection still works and releases its slot on close.
    let url = format!(
        "ws://127.0.0.1:{port}/signal?role=host&v=1&session={session_id}&token={host_token}"
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(&url)
        .await
        .expect("valid host connects");
    assert_eq!(connections(port).await, 1);
    let _ = ws.close(None).await;
    drop(ws);
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if connections(port).await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert_eq!(connections(port).await, 0, "slot released after host close");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handshake_rate_limit_blocks_flood_before_auth() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_HANDSHAKE_LIMIT", "4"),
            ("RELAY_HANDSHAKE_WINDOW_MS", "60000"),
        ],
    );
    wait_health(port).await;
    let (session_id, _token) = create_session(port).await;

    let mut saw_401 = 0;
    let mut saw_429 = 0;
    for _ in 0..12 {
        let url = format!(
            "ws://127.0.0.1:{port}/signal?role=client&v=1&session={session_id}&cid=0123456789abcdef01234567&credential=forged"
        );
        match tokio_tungstenite::connect_async(&url).await {
            Ok(_) => panic!("forged credential must be rejected"),
            Err(e) => match ws_status(&e) {
                Some(401) => saw_401 += 1,
                Some(429) => saw_429 += 1,
                other => panic!("unexpected reject status {other:?}: {e}"),
            },
        }
    }
    assert!(
        saw_401 >= 1,
        "early attempts reach auth (401), got {saw_401}"
    );
    assert!(
        saw_429 >= 1,
        "flood must hit handshake limit (429), got {saw_429}"
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(connections(port).await, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn half_open_peer_is_closed_by_pong_deadline() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_SIGNAL_PING_MS", "200"),
            ("RELAY_SIGNAL_PONG_TIMEOUT_MS", "700"),
            ("RELAY_HANDSHAKE_LIMIT", "100000"),
        ],
    );
    wait_health(port).await;
    let (session_id, host_token) = create_session(port).await;

    // Raw TCP WebSocket handshake as host; afterwards never pong. The
    // server must close the half-open socket itself.
    let mut stream = TcpStream::connect(format!("127.0.0.1:{port}")).expect("tcp connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(8)))
        .expect("read timeout");
    let key = "dGhlIHNhbXBsZSBub25jZQ==";
    write!(
        stream,
        "GET /signal?role=host&v=1&session={session_id}&token={host_token} HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {key}\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    )
    .expect("write handshake");
    let mut buf = [0u8; 4096];
    let mut response = Vec::new();
    loop {
        let n = stream.read(&mut buf).expect("read handshake response");
        assert!(n > 0, "connection closed during handshake");
        response.extend_from_slice(&buf[..n]);
        if response.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&response);
    assert!(text.contains("101"), "expected 101 upgrade, got: {text}");

    // Never pong: drain until the server closes (read returns 0 / error)
    // well inside the read timeout.
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut closed = false;
    while Instant::now() < deadline {
        match stream.read(&mut buf) {
            Ok(0) => {
                closed = true;
                break;
            }
            Ok(_) => continue,
            Err(_) => {
                closed = true;
                break;
            }
        }
    }
    assert!(
        closed,
        "half-open host socket must be closed by pong deadline"
    );

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if connections(port).await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert_eq!(
        connections(port).await,
        0,
        "half-open connection slot must be recycled"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn per_ip_connection_limit_rejects_and_accounts() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_MAX_CONNECTIONS_PER_IP", "2"),
            ("RELAY_HANDSHAKE_LIMIT", "100000"),
            ("RELAY_HANDSHAKE_WINDOW_MS", "60000"),
        ],
    );
    wait_health(port).await;
    let (session_id, _host_token, join_token) = create_session_full(port).await;

    let mut clients = Vec::new();
    let mut creds = Vec::new();
    for _ in 0..2 {
        let (cid, cred) = issue_credential(port, &session_id, &join_token).await;
        let ws = connect_client(port, &session_id, &cid, &cred)
            .await
            .expect("client within per-ip limit connects");
        clients.push(ws);
        creds.push((cid, cred));
    }
    assert!(wait_connections(port, 2, 5).await, "two clients counted");

    // Third connection from the same IP is rejected (503) and must not
    // consume budget: count stays 2, and after one client leaves a new
    // connection from the same IP succeeds again.
    let (cid3, cred3) = issue_credential(port, &session_id, &join_token).await;
    match connect_client(port, &session_id, &cid3, &cred3).await {
        Ok(_) => panic!("third client from same IP must be rejected"),
        Err(e) => assert_eq!(ws_status(&e), Some(503), "per-ip reject status: {e}"),
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        connections(port).await,
        2,
        "rejected per-ip attempt must not leak budget"
    );

    let mut first = clients.remove(0);
    let _ = first.close(None).await;
    drop(first);
    assert!(wait_connections(port, 1, 5).await, "slot freed on close");
    let ws3 = connect_client(port, &session_id, &cid3, &cred3)
        .await
        .expect("same IP can reconnect after a slot frees");
    clients.push(ws3);
    assert!(wait_connections(port, 2, 5).await);
    for mut ws in clients {
        let _ = ws.close(None).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn session_client_capacity_is_enforced() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_MAX_CLIENTS_PER_SESSION", "2"),
            ("RELAY_HANDSHAKE_LIMIT", "100000"),
        ],
    );
    wait_health(port).await;
    let (session_id, _host_token, join_token) = create_session_full(port).await;

    let mut clients = Vec::new();
    for _ in 0..2 {
        let (cid, cred) = issue_credential(port, &session_id, &join_token).await;
        let ws = connect_client(port, &session_id, &cid, &cred)
            .await
            .expect("client within session capacity connects");
        clients.push(ws);
    }
    assert!(wait_connections(port, 2, 5).await);
    assert_eq!(health_json(port).await["clients"].as_u64(), Some(2));

    // Credential issuance for a third viewer is refused at capacity.
    let resp = reqwest::Client::new()
        .post(format!(
            "http://127.0.0.1:{port}/v1/sessions/{session_id}/connect?t={join_token}"
        ))
        .send()
        .await
        .expect("third connect attempt");
    assert_eq!(
        resp.status().as_u16(),
        429,
        "third viewer must hit session capacity"
    );

    for mut ws in clients {
        let _ = ws.close(None).await;
    }
    assert!(wait_connections(port, 0, 5).await, "all slots released");
    assert_eq!(health_json(port).await["clients"].as_u64(), Some(0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn malformed_frames_do_not_wedge_relay() {
    let port = free_port();
    let _node = spawn_relay(port, &[("RELAY_HANDSHAKE_LIMIT", "100000")]);
    wait_health(port).await;
    let (session_id, host_token, join_token) = create_session_full(port).await;

    let host_url = format!(
        "ws://127.0.0.1:{port}/signal?role=host&v=1&session={session_id}&token={host_token}"
    );
    let (mut host, _) = tokio_tungstenite::connect_async(&host_url)
        .await
        .expect("host connects");
    let (cid, cred) = issue_credential(port, &session_id, &join_token).await;
    let mut client = connect_client(port, &session_id, &cid, &cred)
        .await
        .expect("client connects");

    // Garbage that must be ignored (connection stays usable): invalid
    // JSON, unknown types, malformed signal payloads.
    for garbage in [
        "not json at all {{{",
        r#"{"type":"signal","data":{"kind":"bogus"}}"#,
        r#"{"type":"relay","event":{"type":"motion","gamma":"NaN-string"}}"#,
        r#"{"type":"relay","event":{"type":"motion","gamma":99999,"seq":1,"ts":1}}"#,
    ] {
        client
            .send(Message::Text(garbage.to_string().into()))
            .await
            .expect("send garbage");
    }
    tokio::time::sleep(Duration::from_millis(300)).await;

    // The relay is still healthy and a second client joins normally;
    // the host observes the join (its socket was not wedged either).
    let (cid2, cred2) = issue_credential(port, &session_id, &join_token).await;
    let mut client2 = connect_client(port, &session_id, &cid2, &cred2)
        .await
        .expect("second client still connects after garbage");
    let _ = client2
        .send(Message::Text(
            r#"{"type":"relay","event":{"type":"heartbeat","seq":1,"ts":1}}"#
                .to_string()
                .into(),
        ))
        .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_join = false;
    while Instant::now() < deadline && !saw_join {
        match tokio::time::timeout(Duration::from_secs(1), host.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => {
                if t.contains("clientJoined") || t.contains(cid2.as_str()) {
                    saw_join = true;
                }
            }
            Ok(Some(Ok(_))) => continue,
            Ok(None) | Ok(Some(Err(_))) | Err(_) => continue,
        }
    }
    assert!(saw_join, "host must observe second client after garbage");
    assert!(health_json(port).await["ok"].as_bool().unwrap_or(false));

    let _ = client.close(None).await;
    let _ = client2.close(None).await;
    let _ = host.close(None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deleted_session_closes_live_sockets() {
    let port = free_port();
    let _node = spawn_relay(port, &[("RELAY_HANDSHAKE_LIMIT", "100000")]);
    wait_health(port).await;
    let (session_id, host_token, join_token) = create_session_full(port).await;

    let host_url = format!(
        "ws://127.0.0.1:{port}/signal?role=host&v=1&session={session_id}&token={host_token}"
    );
    let (mut host, _) = tokio_tungstenite::connect_async(&host_url)
        .await
        .expect("host connects");
    let (cid, cred) = issue_credential(port, &session_id, &join_token).await;
    let mut client = connect_client(port, &session_id, &cid, &cred)
        .await
        .expect("client connects");
    assert!(wait_connections(port, 2, 5).await);

    // Host deletes the session while both sockets are live.
    let resp = reqwest::Client::new()
        .delete(format!("http://127.0.0.1:{port}/v1/sessions/{session_id}"))
        .bearer_auth(&host_token)
        .send()
        .await
        .expect("delete session");
    assert!(
        resp.status().is_success(),
        "delete status: {}",
        resp.status()
    );

    // Next inbound frame on each socket must terminate it (no ghost
    // tasks/slots lingering after session teardown).
    let _ = client
        .send(Message::Text(
            r#"{"type":"relay","event":{"type":"heartbeat","seq":1,"ts":1}}"#
                .to_string()
                .into(),
        ))
        .await;
    let _ = host.send(Message::Text("{}".to_string().into())).await;

    async fn stream_ends<S>(ws: &mut S) -> bool
    where
        S: futures_util::StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
            + Unpin,
    {
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(500), ws.next()).await {
                Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => return true,
                Ok(Some(Ok(_))) => continue,
                Err(_) => continue,
            }
        }
        false
    }
    assert!(
        stream_ends(&mut client).await,
        "client socket must close after session deletion"
    );
    assert!(
        stream_ends(&mut host).await,
        "host socket must close after session deletion"
    );
    assert!(
        wait_connections(port, 0, 5).await,
        "connection budget fully released after session deletion"
    );
    assert_eq!(health_json(port).await["sessions"].as_u64(), Some(0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn global_connection_limit_rejects_and_recovers() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_MAX_CONNECTIONS", "2"),
            ("RELAY_HANDSHAKE_LIMIT", "100000"),
            ("RELAY_HANDSHAKE_WINDOW_MS", "60000"),
        ],
    );
    wait_health(port).await;
    let (session_id, _host_token, join_token) = create_session_full(port).await;

    let mut clients = Vec::new();
    for _ in 0..2 {
        let (cid, cred) = issue_credential(port, &session_id, &join_token).await;
        clients.push(
            connect_client(port, &session_id, &cid, &cred)
                .await
                .expect("client within global limit connects"),
        );
    }
    assert!(wait_connections(port, 2, 5).await);

    // Global cap: the third connection is rejected 503 and leaks nothing.
    let (cid3, cred3) = issue_credential(port, &session_id, &join_token).await;
    match connect_client(port, &session_id, &cid3, &cred3).await {
        Ok(_) => panic!("third client over the global cap must be rejected"),
        Err(e) => assert_eq!(ws_status(&e), Some(503), "global reject status: {e}"),
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        connections(port).await,
        2,
        "global reject must not leak budget"
    );

    // After one slot frees, the same IP/identity connects again.
    let mut first = clients.remove(0);
    let _ = first.close(None).await;
    drop(first);
    assert!(wait_connections(port, 1, 5).await, "slot freed on close");
    clients.push(
        connect_client(port, &session_id, &cid3, &cred3)
            .await
            .expect("reconnect succeeds after a global slot frees"),
    );
    assert!(wait_connections(port, 2, 5).await);
    for mut ws in clients {
        let _ = ws.close(None).await;
    }
    assert!(
        wait_connections(port, 0, 5).await,
        "all global slots released"
    );
    assert_eq!(health_json(port).await["clients"].as_u64(), Some(0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_per_ip_limit_rejects_and_releases_on_close() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_MAX_HOST_CONNECTIONS_PER_IP", "1"),
            ("RELAY_HANDSHAKE_LIMIT", "100000"),
            ("RELAY_HANDSHAKE_WINDOW_MS", "60000"),
        ],
    );
    wait_health(port).await;
    let (session_id, host_token) = create_session(port).await;
    let host_url = format!(
        "ws://127.0.0.1:{port}/signal?role=host&v=1&session={session_id}&token={host_token}"
    );
    let (mut host1, _) = tokio_tungstenite::connect_async(&host_url)
        .await
        .expect("first host connects");
    assert!(wait_connections(port, 1, 5).await);

    // Second host connection from the same IP is rejected; the first
    // host's accounting (and its host-IP slot) is untouched.
    match tokio_tungstenite::connect_async(&host_url).await {
        Ok(_) => panic!("second host from same IP must be rejected"),
        Err(e) => assert_eq!(ws_status(&e), Some(503), "host per-ip reject status: {e}"),
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        connections(port).await,
        1,
        "host reject must not leak budget"
    );

    // Closing the first host must return its host-IP slot: a new host
    // connection from the same IP succeeds again.
    let _ = host1.close(None).await;
    drop(host1);
    assert!(
        wait_connections(port, 0, 5).await,
        "host slot released on close"
    );
    let (mut host2, _) = tokio_tungstenite::connect_async(&host_url)
        .await
        .expect("host reconnects after previous host closed");
    assert!(wait_connections(port, 1, 5).await);
    let _ = host2.close(None).await;
    drop(host2);
    assert!(wait_connections(port, 0, 5).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn abrupt_disconnect_releases_accounting() {
    let port = free_port();
    let _node = spawn_relay(port, &[("RELAY_HANDSHAKE_LIMIT", "100000")]);
    wait_health(port).await;
    let (session_id, host_token, join_token) = create_session_full(port).await;
    let host_url = format!(
        "ws://127.0.0.1:{port}/signal?role=host&v=1&session={session_id}&token={host_token}"
    );
    let (host, _) = tokio_tungstenite::connect_async(&host_url)
        .await
        .expect("host connects");
    let (cid, cred) = issue_credential(port, &session_id, &join_token).await;
    let client = connect_client(port, &session_id, &cid, &cred)
        .await
        .expect("client connects");
    assert!(wait_connections(port, 2, 5).await);
    assert_eq!(health_json(port).await["clients"].as_u64(), Some(1));

    // Drop the underlying sockets without a WS close handshake (TCP
    // reset/abnormal close): server-side loops must still return every
    // counter and remove the session client entry.
    drop(client);
    drop(host);
    assert!(
        wait_connections(port, 0, 5).await,
        "all connection slots released after abrupt disconnect"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if health_json(port).await["clients"].as_u64() == Some(0) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert_eq!(
        health_json(port).await["clients"].as_u64(),
        Some(0),
        "session client entry removed after abrupt disconnect"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_idempotent_creates_make_one_session() {
    let port = free_port();
    let _node = spawn_relay(
        port,
        &[
            ("RELAY_CREATE_LIMIT", "100000"),
            ("RELAY_CREATE_WINDOW_MS", "60000"),
            ("RELAY_MAX_ACTIVE_SESSIONS_PER_IP", "100"),
            ("RELAY_MAX_SESSIONS", "30"),
        ],
    );
    wait_health(port).await;

    // 20 concurrent creates with the same Idempotency-Key from the same
    // IP: exactly one session, identical responses for every winner.
    let client = reqwest::Client::new();
    let mut handles = Vec::new();
    for _ in 0..20 {
        let client = client.clone();
        let url = format!("http://127.0.0.1:{port}/v1/sessions");
        handles.push(tokio::spawn(async move {
            client
                .post(&url)
                .header("idempotency-key", "concurrent-key-1")
                .json(&serde_json::json!({"mode": "vps-relay"}))
                .send()
                .await
                .expect("create request")
        }));
    }
    let mut session_ids = std::collections::HashSet::new();
    let mut host_tokens = std::collections::HashSet::new();
    let mut join_urls = std::collections::HashSet::new();
    for h in handles {
        let resp = h.await.expect("create task");
        assert_eq!(
            resp.status().as_u16(),
            201,
            "every concurrent create succeeds"
        );
        let v: serde_json::Value = resp.json().await.expect("create json");
        session_ids.insert(v["session"]["id"].as_str().unwrap().to_string());
        host_tokens.insert(v["hostToken"].as_str().unwrap().to_string());
        join_urls.insert(v["joinUrl"].as_str().unwrap().to_string());
    }
    assert_eq!(
        session_ids.len(),
        1,
        "one session id for all concurrent creates"
    );
    assert_eq!(
        host_tokens.len(),
        1,
        "one host token for all concurrent creates"
    );
    assert_eq!(
        join_urls.len(),
        1,
        "one join URL for all concurrent creates"
    );
    assert_eq!(
        health_json(port).await["sessions"].as_u64(),
        Some(1),
        "exactly one session stored (no orphan duplicates)"
    );

    // A different key creates a distinct session; replaying the first
    // key afterwards still returns the original session.
    let other: serde_json::Value = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/v1/sessions"))
        .header("idempotency-key", "concurrent-key-2")
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("second key create")
        .error_for_status()
        .expect("second key ok")
        .json()
        .await
        .expect("second key json");
    assert!(
        !session_ids.contains(other["session"]["id"].as_str().unwrap()),
        "different idempotency key must create a new session"
    );
    assert_eq!(health_json(port).await["sessions"].as_u64(), Some(2));

    let replay: serde_json::Value = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/v1/sessions"))
        .header("idempotency-key", "concurrent-key-1")
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("replay create")
        .error_for_status()
        .expect("replay ok")
        .json()
        .await
        .expect("replay json");
    assert_eq!(
        replay["session"]["id"].as_str().unwrap(),
        session_ids.iter().next().unwrap().as_str(),
        "sequential replay returns the original session"
    );
    assert_eq!(health_json(port).await["sessions"].as_u64(), Some(2));
}
