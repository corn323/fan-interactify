//! Two-node local integration: session created on node1 syncs to node2,
//! audience connects on node2 shard, motion batches to host, display syncs.
use futures_util::{SinkExt, StreamExt};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

struct NodeGuard(Child);
impl NodeGuard {
    fn kill(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
impl Drop for NodeGuard {
    fn drop(&mut self) {
        self.kill();
    }
}

const INTERNAL_SECRET: &str = "test-internal-secret-0123456789";
const CREDENTIAL_SECRET: &str = "test-credential-secret-0123456789";

fn spawn_node(port: u16, node_id: &str, peers: &str, public_url: &str) -> NodeGuard {
    spawn_node_secrets(
        port,
        node_id,
        peers,
        public_url,
        INTERNAL_SECRET,
        CREDENTIAL_SECRET,
    )
}

#[allow(clippy::too_many_arguments)]
fn spawn_node_secrets(
    port: u16,
    node_id: &str,
    peers: &str,
    public_url: &str,
    internal_secret: &str,
    credential_secret: &str,
) -> NodeGuard {
    let bin = env!("CARGO_BIN_EXE_fi-relay");
    let child = Command::new(bin)
        .env("RELAY_HOST", "127.0.0.1")
        .env("RELAY_PORT", port.to_string())
        .env("RELAY_NODE_ID", node_id)
        .env("RELAY_PEERS", peers)
        .env("RELAY_INTERNAL_SECRET", internal_secret)
        .env("RELAY_CREDENTIAL_SECRET", credential_secret)
        .env("RELAY_PUBLIC_URL", public_url)
        .env(
            "RELAY_AUDIENCE_DIR",
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../audience"),
        )
        .env(
            "RELAY_INTERACTIVE_DIR",
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../interactive"),
        )
        .env("RUST_LOG", "warn")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn relay");
    NodeGuard(child)
}

async fn wait_health(port: u16) {
    let client = reqwest::Client::new();
    for _ in 0..60 {
        if let Ok(r) = client
            .get(format!("http://127.0.0.1:{port}/health"))
            .send()
            .await
        {
            if r.status().is_success() {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("relay on {port} did not become healthy");
}

async fn next_json<S>(ws: &mut S, secs: u64) -> serde_json::Value
where
    S: futures_util::StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + Unpin,
{
    loop {
        let item = tokio::time::timeout(Duration::from_secs(secs), ws.next())
            .await
            .expect("ws timeout")
            .expect("ws closed")
            .expect("ws error");
        match item {
            Message::Text(t) => return serde_json::from_str(&t).expect("json"),
            _ => continue,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_node_sharded_session() {
    let _n2 = spawn_node(
        18788,
        "node-2",
        "http://127.0.0.1:18787",
        "http://127.0.0.1:18788",
    );
    let _n1 = spawn_node(
        18787,
        "node-1",
        "http://127.0.0.1:18788",
        "http://127.0.0.1:18787",
    );
    wait_health(18787).await;
    wait_health(18788).await;

    let http = reqwest::Client::new();
    // Create on node1 (v1 shape preserved).
    let created: serde_json::Value = http
        .post("http://127.0.0.1:18787/v1/sessions")
        .header("idempotency-key", "integration-key-1")
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("create")
        .error_for_status()
        .expect("create ok")
        .json()
        .await
        .expect("create json");
    let session_id = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();
    let host_token = created["hostToken"]
        .as_str()
        .expect("host token")
        .to_string();
    let join_url = created["joinUrl"].as_str().expect("join url").to_string();
    let join_token = url::Url::parse(&join_url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "t")
        .unwrap()
        .1
        .to_string();
    assert_eq!(created["sessionEpoch"], 1);

    // Idempotent replay returns same session.
    let replay: serde_json::Value = http
        .post("http://127.0.0.1:18787/v1/sessions")
        .header("idempotency-key", "integration-key-1")
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(replay["session"]["id"], session_id);

    // Host connections on BOTH nodes (shard hosts).
    let (mut host1, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18787/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=1"
    ))
    .await
    .expect("host1 ws");
    let w1 = next_json(&mut host1, 5).await;
    assert_eq!(w1["type"], "welcome");
    let (mut host2, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18788/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=1"
    ))
    .await
    .expect("host2 ws (synced session)");
    let w2 = next_json(&mut host2, 5).await;
    assert_eq!(w2["type"], "welcome");

    // Audience credential via node2 (peer-synced session + shared secret).
    let conn: serde_json::Value = http
        .post(format!(
            "http://127.0.0.1:18788/v1/sessions/{session_id}/connect?t={join_token}"
        ))
        .send()
        .await
        .expect("connect")
        .error_for_status()
        .expect("connect ok")
        .json()
        .await
        .expect("connect json");
    let cid = conn["clientId"].as_str().unwrap().to_string();
    let cred = conn["credential"].as_str().unwrap().to_string();
    let (mut client, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18788/signal?v=1&role=client&session={session_id}&cid={cid}&credential={cred}"
    ))
    .await
    .expect("client ws");
    let welcome = next_json(&mut client, 5).await;
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["clientId"], cid);

    // Host on node2 sees client-joined.
    let joined = next_json(&mut host2, 5).await;
    assert_eq!(joined["type"], "client-joined");

    // Motion is locally aggregated and delivered as relay-batch within ~1s.
    client
        .send(Message::Text(
            serde_json::json!({"type":"relay","event":{"type":"motion","gamma":30.0,"seq":1,"ts":1000}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let mut saw_batch = false;
    for _ in 0..10 {
        let f = next_json(&mut host2, 5).await;
        if f["type"] == "relay-batch" {
            assert_eq!(f["events"][0]["clientId"], cid);
            assert_eq!(f["events"][0]["event"]["gamma"], 30.0);
            saw_batch = true;
            break;
        }
    }
    assert!(saw_batch, "expected relay-batch on node2 host");

    // Heartbeat passes through immediately as relay (not batched).
    client
        .send(Message::Text(
            serde_json::json!({"type":"relay","event":{"type":"heartbeat","seq":2,"ts":1100}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let hb = next_json(&mut host2, 5).await;
    assert_eq!(hb["type"], "relay");
    assert_eq!(hb["event"]["type"], "heartbeat");

    // Duplicate seq dropped: seq 1 again must not produce a batch within 600ms.
    client
        .send(Message::Text(
            serde_json::json!({"type":"relay","event":{"type":"motion","gamma":-30.0,"seq":1,"ts":1200}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let timeout = tokio::time::timeout(Duration::from_millis(700), host2.next()).await;
    assert!(timeout.is_err(), "duplicate seq should be dropped");

    // Display PUT on primary (node1) broadcasts to audience on node2.
    let disp: serde_json::Value = http
        .put(format!("http://127.0.0.1:18787/v1/sessions/{session_id}/display"))
        .bearer_auth(&host_token)
        .json(&serde_json::json!({"preset":"custom","color":"#ff0000","size":1.5,"swingAmplitude":1.2,"version":2}))
        .send()
        .await
        .expect("display put")
        .error_for_status()
        .expect("display ok")
        .json()
        .await
        .expect("display json");
    assert_eq!(disp["display"]["version"], 2);
    let interaction_welcome = next_json(&mut client, 5).await;
    assert_eq!(interaction_welcome["type"], "interaction");
    assert_eq!(interaction_welcome["message"]["type"], "welcome");
    let got = next_json(&mut client, 5).await;
    assert_eq!(got["type"], "display");
    assert_eq!(got["display"]["color"], "#ff0000");

    // Wrong host token rejected.
    let bad = http
        .put(format!("http://127.0.0.1:18787/v1/sessions/{session_id}/display"))
        .bearer_auth("wrong-token")
        .json(&serde_json::json!({"preset":"classic","color":"#00ff00","size":1,"swingAmplitude":1,"version":3}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Delete session with host token.
    let del = http
        .delete(format!("http://127.0.0.1:18787/v1/sessions/{session_id}"))
        .bearer_auth(&host_token)
        .send()
        .await
        .unwrap();
    assert!(del.status().is_success());
    let _ = host1.close(None).await;
    let _ = host2.close(None).await;
    let _ = client.close(None).await;
}

// ---------- single-node degradation (runtime-acceptance phase 2) ----------

async fn create_session(http: &reqwest::Client, port: u16, idem: &str) -> serde_json::Value {
    http.post(format!("http://127.0.0.1:{port}/v1/sessions"))
        .header("idempotency-key", idem)
        .json(&serde_json::json!({"mode": "vps-relay"}))
        .send()
        .await
        .expect("create")
        .error_for_status()
        .expect("create ok")
        .json()
        .await
        .expect("create json")
}

fn join_token_of(join_url: &str) -> String {
    url::Url::parse(join_url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "t")
        .unwrap()
        .1
        .to_string()
}

async fn connect(
    http: &reqwest::Client,
    port: u16,
    session_id: &str,
    join_token: &str,
    cid: Option<&str>,
) -> reqwest::Response {
    let mut url =
        format!("http://127.0.0.1:{port}/v1/sessions/{session_id}/connect?t={join_token}");
    if let Some(c) = cid {
        url.push_str(&format!("&cid={c}"));
    }
    http.post(url).send().await.expect("connect request")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn peer_down_session_degrades_to_primary_only() {
    // Peer port 18792 has nothing listening: replication must fail closed.
    let _n1 = spawn_node(
        18791,
        "node-1",
        "http://127.0.0.1:18792",
        "http://127.0.0.1:18791",
    );
    wait_health(18791).await;
    let http = reqwest::Client::new();
    let created = create_session(&http, 18791, "degraded-down-1").await;
    assert_eq!(created["singleNode"], true, "create resp: {created}");
    let nodes = created["nodes"].as_array().expect("nodes");
    assert_eq!(
        nodes.len(),
        1,
        "degraded session must advertise primary only"
    );
    assert_eq!(nodes[0], "http://127.0.0.1:18791");

    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());
    let conn = connect(&http, 18791, &session_id, &join_token, None)
        .await
        .error_for_status()
        .expect("connect ok")
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(conn["singleNode"], true);
    assert_eq!(conn["shardUrl"], "http://127.0.0.1:18791");
    let failover = conn["failoverUrls"].as_array().unwrap();
    assert_eq!(
        failover.len(),
        1,
        "audience must never shard to missing peer"
    );

    // join-check agrees: this node holds it, degraded.
    let check = http
        .get(format!(
            "http://127.0.0.1:18791/v1/sessions/{session_id}/join-check?t={join_token}"
        ))
        .send()
        .await
        .unwrap();
    assert!(check.status().is_success());
    let body: serde_json::Value = check.json().await.unwrap();
    assert_eq!(body["singleNode"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn peer_401_sync_degrades_and_peer_does_not_hold_session() {
    // Peer has a different internal secret: sync is rejected with 401.
    let _n2 = spawn_node_secrets(
        18794,
        "node-2",
        "http://127.0.0.1:18793",
        "http://127.0.0.1:18794",
        "wrong-internal-secret-9999999999",
        CREDENTIAL_SECRET,
    );
    let _n1 = spawn_node(
        18793,
        "node-1",
        "http://127.0.0.1:18794",
        "http://127.0.0.1:18793",
    );
    wait_health(18793).await;
    wait_health(18794).await;
    let http = reqwest::Client::new();
    let created = create_session(&http, 18793, "degraded-401-1").await;
    assert_eq!(
        created["singleNode"], true,
        "401 sync must degrade: {created}"
    );
    assert_eq!(created["nodes"].as_array().unwrap().len(), 1);

    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());
    // The peer never acked replication, so it must not hand out credentials.
    let peer_conn = connect(&http, 18794, &session_id, &join_token, None).await;
    assert_eq!(peer_conn.status(), reqwest::StatusCode::UNAUTHORIZED);
    // Primary still serves the audience normally.
    let conn = connect(&http, 18793, &session_id, &join_token, None)
        .await
        .error_for_status()
        .expect("primary connect ok");
    assert_eq!(conn.status(), reqwest::StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn peer_timeout_sync_degrades_to_primary_only() {
    // Blackhole peer: accepts TCP, never answers HTTP (sync reqwest timeout 5s).
    let listener = tokio::net::TcpListener::bind("127.0.0.1:18796")
        .await
        .expect("blackhole bind");
    let blackhole = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = listener.accept().await {
            // Hold the connection open without responding.
            held.push(stream);
        }
    });
    let _n1 = spawn_node(
        18795,
        "node-1",
        "http://127.0.0.1:18796",
        "http://127.0.0.1:18795",
    );
    wait_health(18795).await;
    let http = reqwest::Client::new();
    let t0 = std::time::Instant::now();
    let created = create_session(&http, 18795, "degraded-timeout-1").await;
    assert_eq!(
        created["singleNode"], true,
        "timeout sync must degrade: {created}"
    );
    assert!(
        t0.elapsed() < Duration::from_secs(20),
        "sync timeout bounded"
    );
    assert_eq!(created["nodes"].as_array().unwrap().len(), 1);
    blackhole.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn healthy_sync_shards_across_both_and_reuses_client_id() {
    let _n2 = spawn_node(
        18798,
        "node-2",
        "http://127.0.0.1:18797",
        "http://127.0.0.1:18798",
    );
    let _n1 = spawn_node(
        18797,
        "node-1",
        "http://127.0.0.1:18798",
        "http://127.0.0.1:18797",
    );
    wait_health(18797).await;
    wait_health(18798).await;
    let http = reqwest::Client::new();
    let created = create_session(&http, 18797, "healthy-shard-1").await;
    assert_eq!(created["singleNode"], false, "create resp: {created}");
    assert_eq!(created["nodes"].as_array().unwrap().len(), 2);

    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());

    // 40 fresh credentials must spread over both holder nodes.
    let mut shards = std::collections::HashSet::new();
    let mut first_cid = String::new();
    for _ in 0..40 {
        let conn = connect(&http, 18797, &session_id, &join_token, None)
            .await
            .error_for_status()
            .expect("connect ok")
            .json::<serde_json::Value>()
            .await
            .unwrap();
        if first_cid.is_empty() {
            first_cid = conn["clientId"].as_str().unwrap().to_string();
        }
        shards.insert(conn["shardUrl"].as_str().unwrap().to_string());
    }
    assert_eq!(
        shards.len(),
        2,
        "healthy session must shard to both nodes: {shards:?}"
    );

    // Credential refresh with the persisted id keeps the same identity,
    // even when issued by the other node.
    let reused = connect(&http, 18798, &session_id, &join_token, Some(&first_cid))
        .await
        .error_for_status()
        .expect("reuse connect ok")
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(reused["clientId"], first_cid);
    // ... and the reused credential validates on the peer's signaling WS.
    let cred = reused["credential"].as_str().unwrap();
    let (mut client, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18798/signal?v=1&role=client&session={session_id}&cid={first_cid}&credential={cred}"
    ))
    .await
    .expect("client ws on peer with reused credential");
    let welcome = next_json(&mut client, 5).await;
    assert_eq!(welcome["clientId"], first_cid);
    // Welcome on the peer advertises both holder nodes for failover.
    let fo = welcome["failoverUrls"].as_array().expect("failoverUrls");
    assert_eq!(fo.len(), 2);
    let _ = client.close(None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn peer_restart_loses_session_but_primary_keeps_serving() {
    let mut n2 = spawn_node(
        18799,
        "node-2",
        "http://127.0.0.1:18800",
        "http://127.0.0.1:18799",
    );
    let _n1 = spawn_node(
        18800,
        "node-1",
        "http://127.0.0.1:18799",
        "http://127.0.0.1:18800",
    );
    wait_health(18799).await;
    wait_health(18800).await;
    let http = reqwest::Client::new();
    let created = create_session(&http, 18800, "restart-peer-1").await;
    assert_eq!(created["singleNode"], false);
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());

    // Restart the peer: in-memory store is empty afterwards (documented
    // behaviour); the primary copy keeps serving credentials and signaling.
    n2.kill();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let _n2b = spawn_node(
        18799,
        "node-2",
        "http://127.0.0.1:18800",
        "http://127.0.0.1:18799",
    );
    wait_health(18799).await;
    let peer_conn = connect(&http, 18799, &session_id, &join_token, None).await;
    assert_eq!(
        peer_conn.status(),
        reqwest::StatusCode::UNAUTHORIZED,
        "restarted peer no longer holds the session"
    );
    let primary_conn = connect(&http, 18800, &session_id, &join_token, None).await;
    assert_eq!(primary_conn.status(), reqwest::StatusCode::OK);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sync_recovery_new_session_uses_both_nodes_again() {
    // Primary first (peer down -> degraded), then peer comes up and a NEW
    // session replicates + shards normally again.
    let _n1 = spawn_node(
        18801,
        "node-1",
        "http://127.0.0.1:18802",
        "http://127.0.0.1:18801",
    );
    wait_health(18801).await;
    let http = reqwest::Client::new();
    let degraded = create_session(&http, 18801, "recovery-degraded-1").await;
    assert_eq!(degraded["singleNode"], true);

    let _n2 = spawn_node(
        18802,
        "node-2",
        "http://127.0.0.1:18801",
        "http://127.0.0.1:18802",
    );
    wait_health(18802).await;
    let recovered = create_session(&http, 18801, "recovery-healed-1").await;
    assert_eq!(recovered["singleNode"], false, "resp: {recovered}");
    assert_eq!(recovered["nodes"].as_array().unwrap().len(), 2);
    let session_id = recovered["session"]["id"].as_str().unwrap().to_string();
    let join_token = join_token_of(recovered["joinUrl"].as_str().unwrap());
    // Peer now holds the new session and can issue credentials.
    let conn = connect(&http, 18802, &session_id, &join_token, None).await;
    assert_eq!(conn.status(), reqwest::StatusCode::OK);
}

// Browser failover regression (found by audience-failover-e2e.mjs): a page
// loaded from node-1 must be able to open its client WebSocket to node-2
// after node-1 dies. The Origin header therefore names the *peer* origin,
// which differs from this node's Host authority. Peer origins (from
// RELAY_PEERS) are allowed; arbitrary origins still get 403. Non-browser
// clients send no Origin and are unaffected.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ws_upgrade_allows_peer_origin_rejects_unknown_origin() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn raw_handshake_status(port: u16, path: &str, origin: &str) -> u16 {
        let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{port}"))
            .await
            .expect("tcp connect");
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.expect("write");
        let mut buf = [0u8; 512];
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
            .await
            .expect("read timeout")
            .expect("read");
        let text = String::from_utf8_lossy(&buf[..n]);
        text.split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    }

    let _n2 = spawn_node(
        18812,
        "node-2",
        "http://127.0.0.1:18811",
        "http://127.0.0.1:18812",
    );
    let _n1 = spawn_node(
        18811,
        "node-1",
        "http://127.0.0.1:18812",
        "http://127.0.0.1:18811",
    );
    wait_health(18811).await;
    wait_health(18812).await;
    let http = reqwest::Client::new();
    let created = create_session(&http, 18811, "origin-peer-1").await;
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());
    let conn = connect(&http, 18812, &session_id, &join_token, None).await;
    assert_eq!(conn.status(), reqwest::StatusCode::OK);
    let conn_body: serde_json::Value = conn.json().await.expect("connect json");
    let cid = conn_body["clientId"].as_str().unwrap();
    let cred = conn_body["credential"].as_str().unwrap();
    let path = format!("/signal?v=1&role=client&session={session_id}&cid={cid}&credential={cred}");
    // Page origin = peer node (18811), WS target = this node (18812): allowed.
    let peer_origin_status = raw_handshake_status(18812, &path, "http://127.0.0.1:18811").await;
    assert_eq!(peer_origin_status, 101, "peer origin must upgrade");
    // Arbitrary website origin: still forbidden before credential checks.
    let evil_status = raw_handshake_status(18812, &path, "https://evil.example").await;
    assert_eq!(evil_status, 403, "unknown origin must be rejected");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_node_interaction_broadcast_reconnect_and_errors() {
    let _n2 = spawn_node(
        18821,
        "node-interact-2",
        "http://127.0.0.1:18822",
        "http://127.0.0.1:18821",
    );
    let _n1 = spawn_node(
        18822,
        "node-interact-1",
        "http://127.0.0.1:18821",
        "http://127.0.0.1:18822",
    );
    wait_health(18822).await;
    wait_health(18821).await;
    let http = reqwest::Client::new();

    // Relay serves the live-interaction page and its JS asset.
    let page = http
        .get("http://127.0.0.1:18821/interactive/")
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), reqwest::StatusCode::OK);
    assert!(page.text().await.unwrap().contains("interactive.js"));
    let js = http
        .get("http://127.0.0.1:18821/interactive/interactive.js")
        .send()
        .await
        .unwrap();
    assert_eq!(js.status(), reqwest::StatusCode::OK);
    assert!(js.text().await.unwrap().contains("/interaction/ws"));

    let created = create_session(&http, 18822, "interaction-live-1").await;
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let host_token = created["hostToken"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());

    // Host attaches to node 18821; all client traffic in this test uses that shard.
    let (mut host, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18821/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=1"
    ))
    .await
    .expect("host ws");
    assert_eq!(next_json(&mut host, 5).await["type"], "welcome");

    let conn: serde_json::Value = connect(&http, 18821, &session_id, &join_token, None)
        .await
        .json()
        .await
        .unwrap();
    let cid = conn["clientId"].as_str().unwrap().to_string();
    let cred = conn["credential"].as_str().unwrap().to_string();
    let client_url = format!(
        "ws://127.0.0.1:18821/signal?v=1&role=client&session={session_id}&cid={cid}&credential={cred}"
    );
    let (mut client, _) = tokio_tungstenite::connect_async(&client_url)
        .await
        .expect("client ws");
    assert_eq!(next_json(&mut client, 5).await["type"], "welcome");
    let first_interaction = next_json(&mut client, 5).await;
    assert_eq!(first_interaction["type"], "interaction");
    assert_eq!(first_interaction["message"]["type"], "welcome");
    assert_eq!(first_interaction["message"]["snapshot"]["revision"], 0);

    let snapshot = |rev: u64, heart: u64| {
        serde_json::json!({
            "type": "interaction-broadcast",
            "snapshot": {
                "protocolVersion": 1,
                "revision": rev,
                "updatedAt": 1000 + rev,
                "reactions": {"heart": heart, "clap": 0, "fire": 0, "laugh": 0},
                "goal": {"current": 0, "target": 100},
                "participantCount": 1
            }
        })
    };
    host.send(Message::Text(snapshot(1, 2).to_string().into()))
        .await
        .unwrap();
    let accepted = next_json(&mut client, 5).await;
    assert_eq!(accepted["type"], "interaction");
    assert_eq!(accepted["message"]["type"], "snapshot");
    assert_eq!(accepted["message"]["snapshot"]["revision"], 1);
    assert_eq!(accepted["message"]["snapshot"]["reactions"]["heart"], 2);

    // Same/stale revision must not replace the cached snapshot or rebroadcast.
    host.send(Message::Text(snapshot(1, 99).to_string().into()))
        .await
        .unwrap();
    let stale = tokio::time::timeout(Duration::from_millis(400), async {
        loop {
            match client.next().await {
                Some(Ok(Message::Text(t))) => return t.to_string(),
                Some(Ok(_)) => continue,
                _ => return String::new(),
            }
        }
    })
    .await;
    assert!(stale.is_err(), "stale revision must not be rebroadcast");

    host.send(Message::Text(snapshot(2, 3).to_string().into()))
        .await
        .unwrap();
    let newer = next_json(&mut client, 5).await;
    assert_eq!(newer["message"]["snapshot"]["revision"], 2);
    assert_eq!(newer["message"]["snapshot"]["reactions"]["heart"], 3);

    // Reconnect with the same clientId receives the cached latest snapshot.
    let _ = client.close(None).await;
    let (mut client, _) = tokio_tungstenite::connect_async(&client_url)
        .await
        .expect("reconnected client ws");
    assert_eq!(next_json(&mut client, 5).await["type"], "welcome");
    let resumed = next_json(&mut client, 5).await;
    assert_eq!(resumed["message"]["type"], "welcome");
    assert_eq!(resumed["message"]["protocolVersion"], 1);
    assert_eq!(resumed["message"]["snapshot"]["revision"], 2);
    assert_eq!(resumed["message"]["snapshot"]["reactions"]["heart"], 3);

    // Client action is forwarded to the host with its clientId.
    client
        .send(Message::Text(
            serde_json::json!({
                "type":"interaction",
                "message":{
                    "type":"action",
                    "activityId":"global",
                    "requestId":"req-relay-1",
                    "action":{"kind":"reaction","reaction":"heart"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let mut forwarded = serde_json::Value::Null;
    for _ in 0..10 {
        let frame = next_json(&mut host, 5).await;
        if frame["type"] == "interaction" {
            forwarded = frame;
            break;
        }
    }
    assert_eq!(forwarded["type"], "interaction");
    assert_eq!(forwarded["clientId"], cid.as_str());
    assert_eq!(forwarded["message"]["type"], "action");
    assert_eq!(forwarded["message"]["requestId"], "req-relay-1");

    // Targeted host -> client rejection reaches only that client.
    host.send(Message::Text(
        serde_json::json!({
            "type":"interaction",
            "clientId": cid.as_str(),
            "message":{
                "type":"rejected",
                "requestId":"req-relay-1",
                "activityId":"global",
                "code":"rate_limited",
                "message":"slow down"
            }
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let targeted = next_json(&mut client, 5).await;
    assert_eq!(targeted["type"], "interaction");
    assert_eq!(targeted["message"]["type"], "rejected");
    assert_eq!(targeted["message"]["requestId"], "req-relay-1");

    // Interaction budget is independent: 13th message in the window is soft-limited.
    for _ in 0..12 {
        client
            .send(Message::Text(
                serde_json::json!({"type":"interaction","message":{"type":"join"}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
    }
    let limited = loop {
        let frame = next_json(&mut client, 5).await;
        if frame["message"]["type"] == "rejected" {
            break frame;
        }
    };
    assert_eq!(limited["message"]["code"], "rate_limited");

    // With the host disconnected, a fresh client gets host_offline.
    let conn2: serde_json::Value = connect(&http, 18821, &session_id, &join_token, None)
        .await
        .json()
        .await
        .unwrap();
    let cid2 = conn2["clientId"].as_str().unwrap().to_string();
    let cred2 = conn2["credential"].as_str().unwrap().to_string();
    let (mut client2, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18821/signal?v=1&role=client&session={session_id}&cid={cid2}&credential={cred2}"
    ))
    .await
    .expect("client2 ws");
    assert_eq!(next_json(&mut client2, 5).await["type"], "welcome");
    assert_eq!(
        next_json(&mut client2, 5).await["message"]["type"],
        "welcome"
    );

    let _ = host.close(None).await;
    let offline = loop {
        let frame = next_json(&mut client2, 5).await;
        if frame["type"] == "host-status" && frame["online"] == false {
            break frame;
        }
    };
    assert_eq!(offline["type"], "host-status");

    client2
        .send(Message::Text(
            serde_json::json!({
                "type":"interaction",
                "message":{
                    "type":"action",
                    "activityId":"global",
                    "requestId":"req-offline",
                    "action":{"kind":"reaction","reaction":"heart"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let host_offline = loop {
        let frame = next_json(&mut client2, 5).await;
        if frame["type"] == "interaction" && frame["message"]["type"] == "rejected" {
            break frame;
        }
    };
    assert_eq!(host_offline["message"]["code"], "host_offline");
}

// ---------- 2.1.0 phase 2: quiz/vote/prediction transport over two nodes ----------
//
// Host is connected to node 18831 ONLY. Audience B is sharded on node
// 18832. Snapshot broadcast must still reach B (internal snapshot
// sync), B's choice must still reach the host (internal forwarding),
// and the host's targeted reply must still reach B (internal targeted
// forwarding), with host-only fields stripped and epoch fencing intact.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_node_interaction_phase2_quiz_cross_node_and_epoch_fencing() {
    let _n2 = spawn_node(
        18832,
        "node-phase2-2",
        "http://127.0.0.1:18831",
        "http://127.0.0.1:18832",
    );
    let _n1 = spawn_node(
        18831,
        "node-phase2-1",
        "http://127.0.0.1:18832",
        "http://127.0.0.1:18831",
    );
    wait_health(18831).await;
    wait_health(18832).await;
    let http = reqwest::Client::new();

    // Interactive page carries CSP / nosniff on the relay.
    let page = http
        .get("http://127.0.0.1:18832/interactive/")
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), reqwest::StatusCode::OK);
    let csp = page
        .headers()
        .get("content-security-policy")
        .expect("csp header")
        .to_str()
        .unwrap()
        .to_string();
    assert!(csp.contains("script-src 'self'"), "csp: {csp}");
    assert_eq!(
        page.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    // Path traversal outside the interactive dir is refused.
    let traversal = http
        .get("http://127.0.0.1:18832/interactive/../Cargo.toml")
        .send()
        .await
        .unwrap();
    assert_ne!(traversal.status(), reqwest::StatusCode::OK);

    let created = create_session(&http, 18831, "phase2-quiz-1").await;
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let host_token = created["hostToken"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());

    // Host on node 18831 only.
    let (mut host, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18831/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=1"
    ))
    .await
    .expect("host ws");
    assert_eq!(next_json(&mut host, 5).await["type"], "welcome");

    // Audience B sharded on node 18832.
    let conn_b: serde_json::Value = connect(&http, 18832, &session_id, &join_token, None)
        .await
        .json()
        .await
        .unwrap();
    let cid_b = conn_b["clientId"].as_str().unwrap().to_string();
    let cred_b = conn_b["credential"].as_str().unwrap().to_string();
    let (mut client_b, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18832/signal?v=1&role=client&session={session_id}&cid={cid_b}&credential={cred_b}"
    ))
    .await
    .expect("client B ws");
    assert_eq!(next_json(&mut client_b, 5).await["type"], "welcome");
    assert_eq!(
        next_json(&mut client_b, 5).await["message"]["type"],
        "welcome"
    );

    // A second, unrelated session's audience must stay isolated.
    let created2 = create_session(&http, 18831, "phase2-other-1").await;
    let session2_id = created2["session"]["id"].as_str().unwrap().to_string();
    let join2_token = join_token_of(created2["joinUrl"].as_str().unwrap());
    let conn_c: serde_json::Value = connect(&http, 18832, &session2_id, &join2_token, None)
        .await
        .json()
        .await
        .unwrap();
    let cid_c = conn_c["clientId"].as_str().unwrap().to_string();
    let cred_c = conn_c["credential"].as_str().unwrap().to_string();
    let (mut client_c, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18832/signal?v=1&role=client&session={session2_id}&cid={cid_c}&credential={cred_c}"
    ))
    .await
    .expect("client C ws");
    assert_eq!(next_json(&mut client_c, 5).await["type"], "welcome");
    assert_eq!(
        next_json(&mut client_c, 5).await["message"]["type"],
        "welcome"
    );

    let quiz_snapshot = |rev: u64, tally_a: u64| {
        serde_json::json!({
            "type": "interaction-broadcast",
            "snapshot": {
                "protocolVersion": 1,
                "revision": rev,
                "updatedAt": 2000 + rev,
                "primaryActivity": {
                    "id": "quiz-1",
                    "kind": "quiz",
                    "status": "open",
                    "title": "猜歌",
                    "prompt": "這是哪一首？",
                    "options": [
                        {"id": "a", "label": "第一首"},
                        {"id": "b", "label": "第二首"}
                    ],
                    "allowChange": false,
                    "createdAt": 2000,
                    "updatedAt": 2000 + rev,
                    "testCount": 0,
                    "tallies": [{"optionId": "a", "count": tally_a}],
                    "submittedCount": tally_a,
                    "correctOptionId": "a"
                },
                "reactions": {"heart": 0, "clap": 0, "fire": 0, "laugh": 0},
                "goal": {"current": 0, "target": 100},
                "leaderboard": [],
                "participantCount": 1
            }
        })
    };

    // Broadcast from the single host link reaches B on the peer node,
    // with the host-only correct answer stripped by typed forwarding.
    host.send(Message::Text(quiz_snapshot(1, 0).to_string().into()))
        .await
        .unwrap();
    let got_b = next_json(&mut client_b, 5).await;
    assert_eq!(got_b["message"]["type"], "snapshot");
    assert_eq!(got_b["message"]["snapshot"]["revision"], 1);
    assert_eq!(
        got_b["message"]["snapshot"]["primaryActivity"]["kind"],
        "quiz"
    );
    assert!(
        got_b["message"]["snapshot"]["primaryActivity"]
            .get("correctOptionId")
            .is_none(),
        "correct answer must never reach audience: {got_b}"
    );
    // Session isolation: C sees nothing from session 1.
    let isolated = tokio::time::timeout(Duration::from_millis(400), client_c.next()).await;
    assert!(isolated.is_err(), "snapshot leaked across sessions");

    // B's quiz choice is forwarded across nodes to the host, stamped
    // with B's credential-bound clientId.
    client_b
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": "quiz-1",
                    "requestId": "req-quiz-1",
                    "action": {"kind": "choice", "optionId": "a"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let mut forwarded = serde_json::Value::Null;
    for _ in 0..10 {
        let frame = next_json(&mut host, 5).await;
        if frame["type"] == "interaction" {
            forwarded = frame;
            break;
        }
    }
    assert_eq!(forwarded["clientId"], cid_b.as_str());
    assert_eq!(forwarded["message"]["action"]["kind"], "choice");
    assert_eq!(forwarded["message"]["action"]["optionId"], "a");

    // Structurally invalid choice is rejected at the relay and never
    // reaches the host.
    client_b
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": "quiz-1",
                    "requestId": "req-quiz-bad",
                    "action": {"kind": "choice", "optionId": "x".repeat(64)}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let rejected = next_json(&mut client_b, 5).await;
    assert_eq!(rejected["message"]["type"], "rejected");
    assert_eq!(rejected["message"]["code"], "invalid_input");
    assert_eq!(rejected["message"]["requestId"], "req-quiz-bad");

    // Host targeted reply crosses back to B on the peer node.
    host.send(Message::Text(
        serde_json::json!({
            "type": "interaction",
            "clientId": cid_b.as_str(),
            "message": {
                "type": "rejected",
                "requestId": "req-quiz-1",
                "activityId": "quiz-1",
                "code": "already_submitted",
                "message": "已作答"
            }
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let targeted = next_json(&mut client_b, 5).await;
    assert_eq!(targeted["message"]["type"], "rejected");
    assert_eq!(targeted["message"]["code"], "already_submitted");

    // Invalid snapshot (13 options) must not replace cached state.
    let mut invalid = quiz_snapshot(2, 5);
    invalid["snapshot"]["primaryActivity"]["options"] = serde_json::Value::Array(
        (0..13)
            .map(|i| serde_json::json!({"id": format!("o{i}"), "label": "x"}))
            .collect(),
    );
    host.send(Message::Text(invalid.to_string().into()))
        .await
        .unwrap();
    let no_frame = tokio::time::timeout(Duration::from_millis(400), client_b.next()).await;
    assert!(no_frame.is_err(), "invalid snapshot must not broadcast");

    // Epoch advance: a restarted host session counts revisions from
    // low numbers again and must be accepted on both nodes; the old
    // host socket is fenced and cannot overwrite the new state.
    let (mut host2, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18831/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=2"
    ))
    .await
    .expect("host epoch2 ws");
    assert_eq!(next_json(&mut host2, 5).await["type"], "welcome");
    host2
        .send(Message::Text(quiz_snapshot(1, 7).to_string().into()))
        .await
        .unwrap();
    let epoch2 = next_json(&mut client_b, 5).await;
    assert_eq!(epoch2["message"]["snapshot"]["revision"], 1);
    // Pre-reveal tallies are stripped by the relay audience filter;
    // submittedCount is the public progress signal that syncs.
    assert_eq!(
        epoch2["message"]["snapshot"]["primaryActivity"]["tallies"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        epoch2["message"]["snapshot"]["primaryActivity"]["submittedCount"],
        7
    );

    // Old host socket writes are fenced (generation + epoch).
    let _ = host
        .send(Message::Text(quiz_snapshot(99, 99).to_string().into()))
        .await;
    let fenced = tokio::time::timeout(Duration::from_millis(400), client_b.next()).await;
    assert!(fenced.is_err(), "stale host must not overwrite new epoch");

    // Reconnecting audience on the peer gets the current epoch's
    // latest snapshot in its interaction welcome.
    let _ = client_b.close(None).await;
    let (mut client_b2, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18832/signal?v=1&role=client&session={session_id}&cid={cid_b}&credential={cred_b}"
    ))
    .await
    .expect("client B reconnect ws");
    assert_eq!(next_json(&mut client_b2, 5).await["type"], "welcome");
    let resumed = next_json(&mut client_b2, 5).await;
    assert_eq!(resumed["message"]["type"], "welcome");
    assert_eq!(resumed["message"]["snapshot"]["revision"], 1);
    assert_eq!(
        resumed["message"]["snapshot"]["primaryActivity"]["submittedCount"],
        7
    );
}

// ---------- 2.1.0 phase 3: word-cloud/Q&A/raffle over two nodes ----------
//
// Host is connected to node 18841 ONLY; audience B is sharded on node
// 18842. A host snapshot carrying the FULL host view (pending/hidden
// word submissions, blocked ids, another participant's viewer, smuggled
// Q&A/raffle fields) must reach B only in its audience form — via local
// broadcast, internal peer sync, the peer's cache on reconnect, and
// targeted frames — while legitimate phase-3 actions (word_cloud_submit,
// raffle_enter) still cross nodes and oversized actions are rejected at
// the relay before reaching the host.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_node_interaction_phase3_host_data_never_leaks() {
    let _n2 = spawn_node(
        18842,
        "node-phase3-2",
        "http://127.0.0.1:18841",
        "http://127.0.0.1:18842",
    );
    let _n1 = spawn_node(
        18841,
        "node-phase3-1",
        "http://127.0.0.1:18842",
        "http://127.0.0.1:18841",
    );
    wait_health(18841).await;
    wait_health(18842).await;
    let http = reqwest::Client::new();

    let created = create_session(&http, 18841, "phase3-fullview-1").await;
    let session_id = created["session"]["id"].as_str().unwrap().to_string();
    let host_token = created["hostToken"].as_str().unwrap().to_string();
    let join_token = join_token_of(created["joinUrl"].as_str().unwrap());

    let (mut host, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18841/signal?v=1&role=host&session={session_id}&token={host_token}&epoch=1"
    ))
    .await
    .expect("host ws");
    assert_eq!(next_json(&mut host, 5).await["type"], "welcome");

    let conn_b: serde_json::Value = connect(&http, 18842, &session_id, &join_token, None)
        .await
        .json()
        .await
        .unwrap();
    let cid_b = conn_b["clientId"].as_str().unwrap().to_string();
    let cred_b = conn_b["credential"].as_str().unwrap().to_string();
    let (mut client_b, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18842/signal?v=1&role=client&session={session_id}&cid={cid_b}&credential={cred_b}"
    ))
    .await
    .expect("client B ws");
    assert_eq!(next_json(&mut client_b, 5).await["type"], "welcome");
    assert_eq!(
        next_json(&mut client_b, 5).await["message"]["type"],
        "welcome"
    );

    let word_cloud_snapshot = |rev: u64| {
        serde_json::json!({
            "type": "interaction-broadcast",
            "snapshot": {
                "protocolVersion": 1,
                "revision": rev,
                "updatedAt": 3000 + rev,
                "primaryActivity": {
                    "id": "wc-1",
                    "kind": "word-cloud",
                    "status": "open",
                    "title": "文字雲",
                    "options": [],
                    "allowChange": false,
                    "createdAt": 3000,
                    "updatedAt": 3000 + rev,
                    "testCount": 0,
                    "submittedCount": 99,
                    "wordCloudEntries": [{"text": "喜歡", "count": 2}],
                    "wordCloudSubmissions": [
                        {"id": "w1", "text": "PENDINGSECRET", "participantId": "p-author-secret", "nickname": "作者暱稱", "status": "pending", "createdAt": 1},
                        {"id": "w2", "text": "HIDDENSECRET", "participantId": "p-author-secret", "status": "hidden", "createdAt": 2}
                    ],
                    "qaQuestions": [
                        {"id": "q1", "text": "QASECRET", "participantId": "p-author-secret", "status": "pending", "likeCount": 0, "createdAt": 1}
                    ],
                    "raffleEntrants": [
                        {"participantId": "p-entrant-secret"}
                    ],
                    "excludedParticipantIds": ["p-excluded-secret"],
                    "winners": [
                        {"participantId": "p-winner-secret", "displayName": "SMUGGLEDWINNER"}
                    ]
                },
                "reactions": {"heart": 0, "clap": 0, "fire": 0, "laugh": 0},
                "goal": {"current": 0, "target": 100},
                "leaderboard": [],
                "participantCount": 1,
                "blockedParticipantIds": ["p-blocked-secret"],
                "viewer": {"participantId": "someone-else-secret", "submitted": true}
            }
        })
    };
    const SECRETS: [&str; 10] = [
        "PENDINGSECRET",
        "HIDDENSECRET",
        "p-author-secret",
        "作者暱稱",
        "QASECRET",
        "p-entrant-secret",
        "p-excluded-secret",
        "p-winner-secret",
        "p-blocked-secret",
        "someone-else-secret",
    ];

    // Broadcast (and internal peer sync to B's node) carries only the
    // audience view: pending/hidden words, authors, blocked ids,
    // another viewer's state and smuggled fields never reach B.
    host.send(Message::Text(word_cloud_snapshot(1).to_string().into()))
        .await
        .unwrap();
    let got_b = next_json(&mut client_b, 5).await;
    let got_b_wire = got_b.to_string();
    assert_eq!(got_b["message"]["type"], "snapshot");
    assert_eq!(got_b["message"]["snapshot"]["revision"], 1);
    assert_eq!(
        got_b["message"]["snapshot"]["primaryActivity"]["submittedCount"], 2,
        "public count is the approved total: {got_b}"
    );
    assert_eq!(
        got_b["message"]["snapshot"]["primaryActivity"]["wordCloudEntries"][0]["text"],
        "喜歡"
    );
    assert!(
        got_b["message"]["snapshot"].get("viewer").is_none(),
        "broadcast must carry no viewer: {got_b}"
    );
    for secret in SECRETS {
        assert!(
            !got_b_wire.contains(secret),
            "leaked {secret}: {got_b_wire}"
        );
    }

    // A valid phase-3 action crosses nodes to the host, stamped with
    // B's credential-bound clientId.
    client_b
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": "wc-1",
                    "requestId": "req-wc-1",
                    "action": {"kind": "word_cloud_submit", "text": "晴天"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let mut forwarded = serde_json::Value::Null;
    for _ in 0..10 {
        let frame = next_json(&mut host, 5).await;
        if frame["type"] == "interaction" {
            forwarded = frame;
            break;
        }
    }
    assert_eq!(forwarded["clientId"], cid_b.as_str());
    assert_eq!(forwarded["message"]["action"]["kind"], "word_cloud_submit");
    assert_eq!(forwarded["message"]["action"]["text"], "晴天");

    // An oversized Q&A ask is rejected at the relay and never reaches
    // the host; the next valid action (raffle_enter) is what arrives.
    client_b
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": "wc-1",
                    "requestId": "req-qa-bad",
                    "action": {"kind": "qa_ask", "text": "x".repeat(121)}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let rejected = next_json(&mut client_b, 5).await;
    assert_eq!(rejected["message"]["type"], "rejected");
    assert_eq!(rejected["message"]["code"], "invalid_input");
    assert_eq!(rejected["message"]["requestId"], "req-qa-bad");

    client_b
        .send(Message::Text(
            serde_json::json!({
                "type": "interaction",
                "message": {
                    "type": "action",
                    "activityId": "wc-1",
                    "requestId": "req-raffle-1",
                    "action": {"kind": "raffle_enter"}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let mut forwarded = serde_json::Value::Null;
    for _ in 0..10 {
        let frame = next_json(&mut host, 5).await;
        if frame["type"] == "interaction" {
            forwarded = frame;
            break;
        }
    }
    assert_eq!(
        forwarded["message"]["action"]["kind"], "raffle_enter",
        "invalid qa_ask must not reach the host first: {forwarded}"
    );

    // Targeted snapshot to B keeps B's own viewer (incl. own blocked
    // flag) but still strips host-only data and the blocked list.
    let targeted = |viewer_id: &str| {
        serde_json::json!({
            "type": "interaction",
            "clientId": cid_b.as_str(),
            "message": {
                "type": "snapshot",
                "snapshot": {
                    "protocolVersion": 1,
                    "revision": 1,
                    "updatedAt": 3001,
                    "primaryActivity": {
                        "id": "wc-1",
                        "kind": "word-cloud",
                        "status": "open",
                        "title": "文字雲",
                        "options": [],
                        "allowChange": false,
                        "createdAt": 3000,
                        "updatedAt": 3001,
                        "testCount": 0,
                        "submittedCount": 99,
                        "wordCloudEntries": [{"text": "喜歡", "count": 2}],
                        "wordCloudSubmissions": [
                            {"id": "w1", "text": "PENDINGSECRET", "participantId": "p-author-secret", "status": "pending", "createdAt": 1}
                        ]
                    },
                    "reactions": {"heart": 0, "clap": 0, "fire": 0, "laugh": 0},
                    "goal": {"current": 0, "target": 100},
                    "leaderboard": [],
                    "participantCount": 1,
                    "blockedParticipantIds": ["p-blocked-secret"],
                    "viewer": {"participantId": viewer_id, "textSubmissionCount": 1, "blocked": true}
                }
            }
        })
    };
    host.send(Message::Text(targeted(&cid_b).to_string().into()))
        .await
        .unwrap();
    let own = next_json(&mut client_b, 5).await;
    let own_wire = own.to_string();
    assert_eq!(
        own["message"]["snapshot"]["viewer"]["participantId"],
        cid_b.as_str(),
        "own viewer preserved: {own}"
    );
    assert_eq!(
        own["message"]["snapshot"]["viewer"]["textSubmissionCount"],
        1
    );
    assert_eq!(own["message"]["snapshot"]["viewer"]["blocked"], true);
    for secret in ["PENDINGSECRET", "p-author-secret", "p-blocked-secret"] {
        assert!(!own_wire.contains(secret), "leaked {secret}: {own_wire}");
    }

    // A targeted frame whose viewer names someone else is delivered
    // with the viewer stripped, never to the wrong participant.
    host.send(Message::Text(
        targeted("someone-else-secret").to_string().into(),
    ))
    .await
    .unwrap();
    let stripped = next_json(&mut client_b, 5).await;
    assert!(
        stripped["message"]["snapshot"].get("viewer").is_none(),
        "foreign viewer must be stripped: {stripped}"
    );
    assert!(!stripped.to_string().contains("someone-else-secret"));

    // An invalid broadcast (word entry over the 40-char limit) must
    // not replace the peer node's cached valid snapshot.
    let mut invalid = word_cloud_snapshot(2);
    invalid["snapshot"]["primaryActivity"]["wordCloudEntries"][0]["text"] =
        serde_json::Value::String("x".repeat(41));
    host.send(Message::Text(invalid.to_string().into()))
        .await
        .unwrap();
    let no_frame = tokio::time::timeout(Duration::from_millis(400), client_b.next()).await;
    assert!(no_frame.is_err(), "invalid snapshot must not broadcast");

    // Reconnecting on the peer node serves the cached sanitized
    // snapshot (revision 1) with no host-only data.
    let _ = client_b.close(None).await;
    let (mut client_b2, _) = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:18842/signal?v=1&role=client&session={session_id}&cid={cid_b}&credential={cred_b}"
    ))
    .await
    .expect("client B reconnect ws");
    assert_eq!(next_json(&mut client_b2, 5).await["type"], "welcome");
    let resumed = next_json(&mut client_b2, 5).await;
    let resumed_wire = resumed.to_string();
    assert_eq!(resumed["message"]["type"], "welcome");
    assert_eq!(resumed["message"]["snapshot"]["revision"], 1);
    assert_eq!(
        resumed["message"]["snapshot"]["primaryActivity"]["submittedCount"],
        2
    );
    for secret in SECRETS {
        assert!(
            !resumed_wire.contains(secret),
            "reconnect cache leaked {secret}: {resumed_wire}"
        );
    }
}
