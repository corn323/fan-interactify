//! Local HTTP/WS servers (3001 public audience + 3002 local control/OBS).
//! Routes and payloads mirror `publicServer.ts` / `localServer.ts`.
use axum::{
    body::Bytes,
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        ConnectInfo, Query, State,
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use fi_protocol::{
    AudienceEvent, ClientToServerMessage, InteractionClientMessage, InteractionErrorCode,
    InteractionHostMessage, ServerToClientMessage, INTERACTION_MESSAGE_LIMIT,
    INTERACTION_MESSAGE_MAX_BYTES, INTERACTION_MESSAGE_WINDOW_MS, INTERACTION_PROTOCOL_VERSION,
};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

use crate::assets::WavingItemStore;
use crate::interaction::{mint_participant_id, InteractionError, InteractionManager};
use crate::live_state::LiveState;
use crate::qr;
use crate::session_token::SessionToken;

pub const PUBLIC_PORT: u16 = 3001;
pub const LOCAL_PORT: u16 = 3002;

pub const SECURITY_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: http://127.0.0.1:3002 http://localhost:3002; connect-src 'self' wss: ws: http://127.0.0.1:3002 http://localhost:3002; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

#[derive(Clone)]
pub struct ServerCtx {
    pub live: LiveState,
    pub waving: Arc<WavingItemStore>,
    pub token: Arc<SessionToken>,
    pub interaction: Arc<InteractionManager>,
    pub public_url: Arc<Mutex<Option<String>>>,
    pub interaction_url: Arc<Mutex<Option<String>>>,
    pub audience_dir: PathBuf,
    pub interaction_dir: PathBuf,
    pub interactive_dir: PathBuf,
    pub interactive_page_dir: PathBuf,
    pub simulator_dir: PathBuf,
    pub dev_mode: bool,
    pub last_snapshot: Arc<Mutex<fi_protocol::LiveSnapshot>>,
    /// Actual bound ports (production: 3001/3002; tests may request
    /// ephemeral ports, in which case AppService publishes the bound
    /// ports here right after binding). Used for dev-session URLs.
    pub public_port: Arc<AtomicU16>,
    pub local_port: Arc<AtomicU16>,
}

impl ServerCtx {
    /// Actual public port (falls back to the production default before
    /// AppService has published the bound port).
    pub fn bound_public_port(&self) -> u16 {
        let p = self.public_port.load(Ordering::SeqCst);
        if p == 0 {
            PUBLIC_PORT
        } else {
            p
        }
    }

    pub fn join_url(&self) -> Option<String> {
        let base = self.public_url.lock().unwrap().clone()?;
        let token = self.token.current()?;
        build_join_url(&base, &token)
    }

    pub fn interaction_join_url(&self) -> Option<String> {
        self.interaction_url.lock().unwrap().clone()
    }
}

pub fn build_quick_interaction_join_url(public_url: &str, token: &str) -> Option<String> {
    let mut u = url::Url::parse(public_url).ok()?;
    u.set_path("/interactive/");
    u.set_query(None);
    u.query_pairs_mut().append_pair("t", token);
    Some(u.to_string())
}

pub fn build_join_url(public_url: &str, token: &str) -> Option<String> {
    let mut u = url::Url::parse(public_url).ok()?;
    u.query_pairs_mut().append_pair("t", token);
    // Match TS URLSearchParams.set semantics: replace existing t.
    let mut pairs: Vec<(String, String)> = u
        .query_pairs()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    pairs.retain(|(k, _)| k != "t");
    pairs.push(("t".into(), token.to_string()));
    u.set_query(None);
    {
        let mut qp = u.query_pairs_mut();
        for (k, v) in &pairs {
            qp.append_pair(k, v);
        }
    }
    Some(u.to_string())
}

pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

pub fn public_origin_allowed(origin: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    match url::Url::parse(origin) {
        Ok(u) => {
            u.scheme() == "https"
                || (u.scheme() == "http" && is_loopback_host(u.host_str().unwrap_or("")))
        }
        Err(_) => false,
    }
}

pub fn loopback_origin_allowed(origin: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    match url::Url::parse(origin) {
        Ok(u) => {
            (u.scheme() == "http" || u.scheme() == "https")
                && is_loopback_host(u.host_str().unwrap_or(""))
        }
        Err(_) => false,
    }
}

async fn security_headers(req: axum::extract::Request, next: middleware::Next) -> Response {
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    let _ = h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    let _ = h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    let _ = h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    let _ = h.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    if let Ok(v) = HeaderValue::from_str(SECURITY_CSP) {
        let _ = h.insert("content-security-policy", v);
    }
    resp
}

fn no_store(mut resp: Response) -> Response {
    resp.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    resp
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------- public (3001) ----------

async fn pub_health(State(ctx): State<ServerCtx>) -> Response {
    no_store(Json(serde_json::json!({"ok": true, "service": "fan-interactify", "devices": ctx.live.count()})).into_response())
}

async fn pub_display(State(ctx): State<ServerCtx>) -> Response {
    no_store(Json(ctx.waving.snapshot()).into_response())
}

async fn pub_asset(State(ctx): State<ServerCtx>) -> Response {
    match ctx.waving.read_current() {
        Some((bytes, ct)) => {
            let mut r = Response::new(axum::body::Body::from(bytes));
            r.headers_mut().insert(
                "content-type",
                ct.parse()
                    .unwrap_or_else(|_| "application/octet-stream".parse().unwrap()),
            );
            r.headers_mut().insert(
                "cache-control",
                HeaderValue::from_static("private, max-age=86400"),
            );
            r
        }
        None => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn pub_root(State(ctx): State<ServerCtx>) -> Response {
    match tokio::fs::read(ctx.audience_dir.join("index.html")).await {
        Ok(bytes) => {
            let mut r = Response::new(axum::body::Body::from(bytes));
            r.headers_mut().insert(
                "content-type",
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            no_store(r)
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn public_ws_upgrade(
    State(ctx): State<ServerCtx>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());
    if !public_origin_allowed(origin) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    if !ctx.token.is_valid(q.get("t").map(|s| s.as_str())) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    let mut display_sub = ctx.waving.subscribe();
    let upgrade = ws.max_message_size(2048);
    upgrade.on_upgrade(move |socket| async move {
        run_public_socket(ctx, socket, &mut display_sub).await;
    })
}

async fn run_public_socket(
    ctx: ServerCtx,
    mut socket: WebSocket,
    display_sub: &mut mpsc::Receiver<fi_protocol::DisplayPayload>,
) {
    let Some(device) = ctx.live.add_device() else {
        let _ = socket
            .send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                code: 1013,
                reason: "device limit reached".into(),
            })))
            .await;
        return;
    };
    let welcome =
        serde_json::json!({"type":"welcome","id":device.id,"heartbeatMs":4000}).to_string();
    let display = serde_json::json!({"type":"display","display":ctx.waving.snapshot()}).to_string();
    if socket.send(WsMessage::Text(welcome.into())).await.is_err() {
        ctx.live.remove(&device.id);
        return;
    }
    let _ = socket.send(WsMessage::Text(display.into())).await;
    let mut window_start = now_ms();
    let mut window_count: u32 = 0;
    let device_id = device.id.clone();
    loop {
        // LiveState membership is authoritative for this socket: once
        // the device is gone (TTL reaper after a heartbeat stall,
        // manual clear, ...), close instead of lingering invisible —
        // the audience rejoins through the normal welcome path.
        // Heartbeating peers refresh last_seen under the same lock the
        // reaper checks, so an active socket is never cut here.
        if !ctx.live.has(&device_id) {
            break;
        }
        tokio::select! {
            biased;
            msg = socket.recv() => {
                match msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        let now = now_ms();
                        if now.saturating_sub(window_start) > 5000 {
                            window_start = now;
                            window_count = 0;
                        }
                        window_count += 1;
                        if window_count > 60 {
                            let _ = socket.send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                                code: 1008, reason: "message rate exceeded".into(),
                            }))).await;
                            break;
                        }
                        let v: serde_json::Value = match serde_json::from_str(&text) {
                            Ok(v) => v,
                            Err(_) => {
                                let _ = socket.send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                                    code: 1003, reason: "invalid payload".into(),
                                }))).await;
                                break;
                            }
                        };
                        let ev: Result<AudienceEvent, _> = serde_json::from_value(v.clone());
                        match ev {
                            Ok(AudienceEvent::Motion { gamma, .. }) if v.get("gamma").is_some() => {
                                if (-180.0..=180.0).contains(&gamma) && gamma.is_finite() {
                                    ctx.live.update_gamma(&device_id, gamma);
                                }
                            }
                            Ok(AudienceEvent::Heartbeat { .. }) => ctx.live.touch(&device_id),
                            Ok(AudienceEvent::Bye { .. }) => {
                                let _ = socket.send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                                    code: 1000, reason: "bye".into(),
                                }))).await;
                                break;
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(WsMessage::Ping(p))) => { let _ = socket.send(WsMessage::Pong(p)).await; }
                    Some(Ok(WsMessage::Pong(_))) => ctx.live.touch(&device_id),
                    Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            Some(d) = display_sub.recv() => {
                let frame = serde_json::json!({"type":"display","display":d}).to_string();
                if socket.send(WsMessage::Text(frame.into())).await.is_err() { break; }
            }
            _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {
                if socket.send(WsMessage::Ping(Bytes::new())).await.is_err() { break; }
            }
        }
    }
    ctx.live.remove(&device_id);
}

// ---------- local (3002) ----------

async fn local_health(State(ctx): State<ServerCtx>) -> Response {
    let has_url = ctx.public_url.lock().unwrap().is_some();
    Json(serde_json::json!({"ok": true, "service": "fan-interactify-local", "url": has_url}))
        .into_response()
}

async fn local_state(State(ctx): State<ServerCtx>) -> Response {
    let url = ctx.public_url.lock().unwrap().clone();
    let snap = ctx.last_snapshot.lock().unwrap().clone();
    no_store(Json(serde_json::json!({"publicUrl": url, "snapshot": snap})).into_response())
}

fn is_local_dev(peer_ip: &str, headers: &HeaderMap) -> bool {
    let loopback = matches!(peer_ip, "127.0.0.1" | "::1");
    let forwarded =
        headers.contains_key("cf-connecting-ip") || headers.contains_key("x-forwarded-for");
    loopback && !forwarded
}

async fn dev_session(
    State(ctx): State<ServerCtx>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !is_local_dev(&peer.ip().to_string(), &headers) {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "not_found"})),
        )
            .into_response();
    }
    let Some(token) = ctx.token.current() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "service_not_running"})),
        )
            .into_response();
    };
    no_store(
        Json(serde_json::json!({
            "token": token,
            "joinUrl": ctx.join_url(),
            "localJoinUrl": format!("http://127.0.0.1:{}/?t={}", ctx.bound_public_port(), url_escape(&token)),
            "wsUrl": format!("ws://127.0.0.1:{}/ws", ctx.bound_public_port()),
        }))
        .into_response(),
    )
}

fn url_escape(s: &str) -> String {
    s.replace('%', "%25")
        .replace('+', "%2B")
        .replace('/', "%2F")
        .replace('=', "%3D")
        .replace('&', "%26")
}

async fn local_asset(State(ctx): State<ServerCtx>) -> Response {
    pub_asset(State(ctx)).await
}

async fn local_display(State(ctx): State<ServerCtx>) -> Response {
    pub_display(State(ctx)).await
}

async fn local_lightstick(State(ctx): State<ServerCtx>) -> Response {
    match tokio::fs::read(ctx.audience_dir.join("lightStick.png")).await {
        Ok(bytes) => {
            let mut r = Response::new(axum::body::Body::from(bytes));
            r.headers_mut()
                .insert("content-type", HeaderValue::from_static("image/png"));
            r
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn local_qr(State(ctx): State<ServerCtx>) -> Response {
    // OBS QR browser source: prefer the interaction entry URL (the page
    // viewers scan in the desktop UI; it includes the light-stick) and
    // fall back to the stick join URL only until it is known.
    let Some(target) = ctx.interaction_join_url().or_else(|| ctx.join_url()) else {
        return (StatusCode::NOT_FOUND, "No public URL").into_response();
    };
    match qr::qr_svg(&target) {
        Ok(svg) => {
            let mut r = Response::new(axum::body::Body::from(svg));
            r.headers_mut()
                .insert("content-type", HeaderValue::from_static("image/svg+xml"));
            r.headers_mut().insert(
                "cache-control",
                HeaderValue::from_static("no-store, max-age=0"),
            );
            r
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "QR error").into_response(),
    }
}

async fn interaction_ws_upgrade(
    State(ctx): State<ServerCtx>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());
    if !public_origin_allowed(origin) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    if !ctx.token.is_valid(q.get("t").map(|s| s.as_str())) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    // Stable-participant resume (Quick parity with VPS, where the Relay
    // clientId is stable across reconnects): the audience page stores the
    // server-minted participantId (24 lowercase hex) in sessionStorage and
    // offers it back as `pid` on reconnect, so scores/submissions survive
    // a dropped socket within the same browser session. Anything else is
    // ignored and a fresh id is minted.
    let resumed_pid = q.get("pid").filter(|pid| is_resumable_participant_id(pid));
    let participant_id = resumed_pid
        .map(|pid| pid.to_string())
        .unwrap_or_else(mint_participant_id);
    ws.max_message_size(INTERACTION_MESSAGE_MAX_BYTES)
        .on_upgrade(move |socket| run_interaction_socket(ctx, socket, participant_id))
}

/// A resumable Quick participant id is exactly a previously minted one:
/// 24 lowercase hex characters (96 bits). Accepting only this shape means
/// a client can only resume an identity the server itself issued.
fn is_resumable_participant_id(id: &str) -> bool {
    id.len() == 24
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn interaction_frame(message: InteractionHostMessage) -> String {
    serde_json::to_string(&ServerToClientMessage::Interaction { message }).unwrap_or_default()
}

async fn send_interaction_message(socket: &mut WebSocket, message: InteractionHostMessage) -> bool {
    let frame = interaction_frame(message);
    socket.send(WsMessage::Text(frame.into())).await.is_ok()
}

async fn send_interaction_error(
    socket: &mut WebSocket,
    request_id: &str,
    activity_id: Option<&str>,
    err: InteractionError,
) -> bool {
    send_interaction_message(
        socket,
        InteractionHostMessage::Rejected {
            request_id: request_id.to_string(),
            activity_id: err.activity_id.or_else(|| activity_id.map(str::to_string)),
            code: err.code,
            message: err.message,
        },
    )
    .await
}

async fn run_interaction_socket(ctx: ServerCtx, mut socket: WebSocket, participant_id: String) {
    let mut updates = ctx.interaction.subscribe();
    let welcome = InteractionHostMessage::Welcome {
        participant_id: participant_id.clone(),
        protocol_version: INTERACTION_PROTOCOL_VERSION,
        snapshot: ctx.interaction.snapshot_for_participant(&participant_id),
    };
    if !send_interaction_message(&mut socket, welcome).await {
        return;
    }
    let mut window_start = now_ms();
    let mut window_count: u32 = 0;
    loop {
        tokio::select! {
            biased;
            msg = socket.recv() => {
                match msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        if text.len() > INTERACTION_MESSAGE_MAX_BYTES {
                            let _ = socket.send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                                code: 1009, reason: "message too large".into(),
                            }))).await;
                            break;
                        }
                        let envelope: ClientToServerMessage = match serde_json::from_str(&text) {
                            Ok(v) => v,
                            Err(_) => {
                                if !send_interaction_error(
                                    &mut socket,
                                    "",
                                    None,
                                    InteractionError {
                                        code: InteractionErrorCode::InvalidMessage,
                                        message: "訊息格式不正確。".into(),
                                        activity_id: None,
                                    },
                                ).await { break; }
                                continue;
                            }
                        };
                        let ClientToServerMessage::Interaction { message } = envelope else {
                            if !send_interaction_error(
                                &mut socket,
                                "",
                                None,
                                InteractionError {
                                    code: InteractionErrorCode::InvalidMessage,
                                    message: "此連線只接受直播互動訊息。".into(),
                                    activity_id: None,
                                },
                            ).await { break; }
                            continue;
                        };
                        let (request_id, activity_id) = match &message {
                            InteractionClientMessage::Action { activity_id, request_id, .. } => {
                                (request_id.clone(), Some(activity_id.clone()))
                            }
                            InteractionClientMessage::Join { .. } => (String::new(), None),
                        };
                        let now = now_ms();
                        if now.saturating_sub(window_start) > INTERACTION_MESSAGE_WINDOW_MS {
                            window_start = now;
                            window_count = 0;
                        }
                        window_count += 1;
                        if window_count > INTERACTION_MESSAGE_LIMIT * 4 {
                            let _ = socket.send(WsMessage::Close(Some(axum::extract::ws::CloseFrame {
                                code: 1008, reason: "message rate exceeded".into(),
                            }))).await;
                            break;
                        }
                        if window_count > INTERACTION_MESSAGE_LIMIT {
                            if !send_interaction_error(
                                &mut socket,
                                &request_id,
                                activity_id.as_deref(),
                                InteractionError {
                                    code: InteractionErrorCode::RateLimited,
                                    message: "操作太頻繁，請稍後再試。".into(),
                                    activity_id: None,
                                },
                            ).await { break; }
                            continue;
                        }
                        match ctx
                            .interaction
                            .handle_message_tracked(&participant_id, &message)
                        {
                            Ok((_, duplicate)) => {
                                if duplicate {
                                    // Lost-response retry: the broadcast for
                                    // the original apply already happened (or
                                    // its frame was lost). Re-send this
                                    // client's current personal snapshot so
                                    // the retry is answered idempotently.
                                    let snapshot = ctx
                                        .interaction
                                        .snapshot_for_participant(&participant_id);
                                    if !send_interaction_message(
                                        &mut socket,
                                        InteractionHostMessage::Snapshot { snapshot },
                                    )
                                    .await
                                    {
                                        break;
                                    }
                                }
                            }
                            Err(err) => {
                                if !send_interaction_error(
                                    &mut socket,
                                    &request_id,
                                    activity_id.as_deref(),
                                    err,
                                )
                                .await
                                {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(WsMessage::Ping(p))) => { let _ = socket.send(WsMessage::Pong(p)).await; }
                    Some(Ok(WsMessage::Pong(_))) => {}
                    Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            update = updates.recv() => {
                // The broadcast payload is the full HOST snapshot; never
                // forward it. Re-derive this client's audience+personal
                // view from the manager instead.
                match update {
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let snapshot = ctx
                            .interaction
                            .snapshot_for_participant(&participant_id);
                        if !send_interaction_message(
                            &mut socket,
                            InteractionHostMessage::Snapshot { snapshot },
                        )
                        .await
                        {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {
                if socket.send(WsMessage::Ping(Bytes::new())).await.is_err() { break; }
            }
        }
    }
    ctx.interaction.leave(&participant_id);
}

fn interactive_content_type(rel: &str) -> &'static str {
    if rel.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if rel.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if rel.ends_with(".svg") {
        "image/svg+xml"
    } else if rel.ends_with(".png") {
        "image/png"
    } else if rel.ends_with(".json") {
        "application/json"
    } else {
        "text/html; charset=utf-8"
    }
}

async fn serve_interactive_dir(dir: &Path, prefix: &str, uri: &axum::http::Uri) -> Response {
    if uri.path() == prefix {
        let mut r = Response::new(axum::body::Body::empty());
        *r.status_mut() = StatusCode::PERMANENT_REDIRECT;
        r.headers_mut().insert(
            "location",
            HeaderValue::from_str(&format!("{prefix}/")).unwrap(),
        );
        return r;
    }
    let rel = uri
        .path()
        .strip_prefix(prefix)
        .unwrap_or("")
        .trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.contains("..") || rel.contains('\\') {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    match tokio::fs::read(dir.join(rel)).await {
        Ok(bytes) => {
            let mut r = Response::new(axum::body::Body::from(bytes));
            r.headers_mut().insert(
                "content-type",
                HeaderValue::from_static(interactive_content_type(rel)),
            );
            if rel.ends_with(".html") {
                r.headers_mut()
                    .insert("cache-control", HeaderValue::from_static("no-store"));
            } else {
                r.headers_mut().insert(
                    "cache-control",
                    HeaderValue::from_static("public, max-age=3600"),
                );
            }
            r
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn interactive_page(State(ctx): State<ServerCtx>, uri: axum::http::Uri) -> Response {
    serve_interactive_dir(&ctx.interactive_dir, "/interactive", &uri).await
}

async fn interactive_obs_page(State(ctx): State<ServerCtx>, uri: axum::http::Uri) -> Response {
    serve_interactive_dir(&ctx.interactive_page_dir, "/interactivePage", &uri).await
}

async fn interaction_redirect() -> Response {
    let mut r = Response::new(axum::body::Body::empty());
    *r.status_mut() = StatusCode::PERMANENT_REDIRECT;
    r.headers_mut()
        .insert("location", HeaderValue::from_static("/interactionPage/"));
    r
}

async fn interaction_page(State(ctx): State<ServerCtx>, uri: axum::http::Uri) -> Response {
    if uri.path() == "/interactionPage" {
        return interaction_redirect().await;
    }
    let rel = uri
        .path()
        .trim_start_matches("/interactionPage/")
        .trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.contains("..") {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    match tokio::fs::read(ctx.interaction_dir.join(rel)).await {
        Ok(bytes) => {
            let ct = if rel.ends_with(".css") {
                "text/css; charset=utf-8"
            } else if rel.ends_with(".js") {
                "text/javascript; charset=utf-8"
            } else {
                "text/html; charset=utf-8"
            };
            let mut r = Response::new(axum::body::Body::from(bytes));
            r.headers_mut()
                .insert("content-type", HeaderValue::from_str(ct).unwrap());
            r.headers_mut().insert(
                "cache-control",
                HeaderValue::from_static("public, max-age=3600"),
            );
            r
        }
        Err(_) => (StatusCode::NOT_FOUND, "Not found").into_response(),
    }
}

async fn interaction_live_upgrade(
    State(ctx): State<ServerCtx>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());
    if !loopback_origin_allowed(origin) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    ws.on_upgrade(move |socket| run_interaction_live_socket(ctx, socket))
}

async fn run_interaction_live_socket(ctx: ServerCtx, mut socket: WebSocket) {
    let mut updates = ctx.interaction.subscribe();
    // OBS receives the audience view: hidden vote tallies and
    // pre-reveal answers must never appear on the stream overlay.
    if !send_interaction_message(
        &mut socket,
        InteractionHostMessage::Snapshot {
            snapshot: ctx.interaction.snapshot_for_audience(),
        },
    )
    .await
    {
        return;
    }
    loop {
        tokio::select! {
            biased;
            msg = socket.recv() => {
                match msg {
                    Some(Ok(WsMessage::Ping(p))) => { let _ = socket.send(WsMessage::Pong(p)).await; }
                    Some(Ok(WsMessage::Pong(_))) => {}
                    Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            update = updates.recv() => {
                let snapshot = match update {
                    Ok(_) => ctx.interaction.snapshot_for_audience(),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        ctx.interaction.snapshot_for_audience()
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                if !send_interaction_message(&mut socket, InteractionHostMessage::Snapshot { snapshot }).await {
                    break;
                }
            }
            _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {
                if socket.send(WsMessage::Ping(Bytes::new())).await.is_err() { break; }
            }
        }
    }
}

async fn live_upgrade(
    State(ctx): State<ServerCtx>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());
    if !loopback_origin_allowed(origin) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    let mut live_sub = ctx.live.subscribe();
    let mut display_sub = ctx.waving.subscribe();
    let mut url_sub = ctx.live.subscribe_url();
    ws.max_message_size(1024)
        .on_upgrade(move |socket| async move {
            run_live_socket(ctx, socket, &mut live_sub, &mut display_sub, &mut url_sub).await;
        })
}

async fn run_live_socket(
    ctx: ServerCtx,
    mut socket: WebSocket,
    live_sub: &mut mpsc::Receiver<fi_protocol::LiveSnapshot>,
    display_sub: &mut mpsc::Receiver<fi_protocol::DisplayPayload>,
    url_sub: &mut mpsc::Receiver<Option<String>>,
) {
    let init = serde_json::json!({
        "type": "init",
        "url": ctx.public_url.lock().unwrap().clone(),
        "snapshot": ctx.last_snapshot.lock().unwrap().clone(),
        "display": ctx.waving.snapshot(),
        "qrVersion": now_ms(),
    })
    .to_string();
    if socket.send(WsMessage::Text(init.into())).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            biased;
            msg = socket.recv() => {
                match msg {
                    Some(Ok(WsMessage::Ping(p))) => { let _ = socket.send(WsMessage::Pong(p)).await; }
                    Some(Ok(_)) => {}
                    None | Some(Err(_)) => break,
                }
            }
            Some(snap) = live_sub.recv() => {
                *ctx.last_snapshot.lock().unwrap() = snap.clone();
                let frame = serde_json::json!({"type":"devices","snapshot":snap}).to_string();
                if socket.send(WsMessage::Text(frame.into())).await.is_err() { break; }
            }
            Some(d) = display_sub.recv() => {
                let frame = serde_json::json!({"type":"display","display":d}).to_string();
                if socket.send(WsMessage::Text(frame.into())).await.is_err() { break; }
            }
            Some(u) = url_sub.recv() => {
                // OBS QR layer reloads /qr.svg on url frames; pushing the
                // change keeps OBS, settings QR and join URL in lockstep
                // without waiting for a socket reconnect.
                let frame = serde_json::json!({"type":"url","url":u}).to_string();
                if socket.send(WsMessage::Text(frame.into())).await.is_err() { break; }
            }
        }
    }
}

pub fn public_router(ctx: ServerCtx) -> Router {
    let audience_service = tower_http::services::ServeDir::new(ctx.audience_dir.clone())
        .append_index_html_on_directories(false);
    Router::new()
        .route("/health", get(pub_health))
        .route("/", get(pub_root))
        .route("/api/display-settings", get(pub_display))
        .route("/assets/waving-item", get(pub_asset))
        .route("/interactionPage", get(interaction_page))
        .route("/interactionPage/", get(interaction_page))
        .route("/interactionPage/{*rest}", get(interaction_page))
        .route("/interactive", get(interactive_page))
        .route("/interactive/", get(interactive_page))
        .route("/interactive/{*rest}", get(interactive_page))
        .route("/interactivePage", get(interactive_obs_page))
        .route("/interactivePage/", get(interactive_obs_page))
        .route("/interactivePage/{*rest}", get(interactive_obs_page))
        .route("/interaction/ws", get(interaction_ws_upgrade))
        .route("/ws", get(public_ws_upgrade))
        .fallback_service(audience_service)
        .layer(middleware::from_fn(security_headers))
        .with_state(ctx)
}

pub fn local_router(ctx: ServerCtx) -> Router {
    let mut router = Router::new()
        .route("/health", get(local_health))
        .route("/api/state", get(local_state))
        .route("/lightStick.png", get(local_lightstick))
        .route("/api/display-settings", get(local_display))
        .route("/assets/waving-item", get(local_asset))
        .route("/qr.svg", get(local_qr))
        .route("/interactionPage", get(interaction_page))
        .route("/interactionPage/", get(interaction_page))
        .route("/interactionPage/{*rest}", get(interaction_page))
        .route("/interactivePage", get(interactive_obs_page))
        .route("/interactivePage/", get(interactive_obs_page))
        .route("/interactivePage/{*rest}", get(interactive_obs_page))
        .route("/interaction/live", get(interaction_live_upgrade))
        .route("/live", get(live_upgrade));
    if ctx.dev_mode {
        let sim = tower_http::services::ServeDir::new(ctx.simulator_dir.clone())
            .append_index_html_on_directories(true);
        router = router
            .route("/api/dev/session", get(dev_session))
            .nest_service("/simulator", sim);
    }
    router
        .layer(middleware::from_fn(security_headers))
        .with_state(ctx)
    // Note: no-store applied per-handler where the original set it.
}

pub async fn serve_public(ctx: ServerCtx) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", PUBLIC_PORT)).await?;
    axum::serve(
        listener,
        public_router(ctx).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

pub async fn serve_local(ctx: ServerCtx) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", LOCAL_PORT)).await?;
    axum::serve(
        listener,
        local_router(ctx).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}
