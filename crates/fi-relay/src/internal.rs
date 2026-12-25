//! Node-to-node control-plane sync (low frequency only; motion never crosses nodes).
//! Auth: HMAC-SHA256 over raw body with `RELAY_INTERNAL_SECRET`.
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use fi_protocol::{
    InteractionClientMessage, InteractionSnapshot, ServerToClientMessage, ServerToHostMessage,
    VpsSessionMode, INTERACTION_MESSAGE_MAX_BYTES,
};
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::app::AppState;
use crate::interaction::{
    sanitize_snapshot, snapshot_is_newer, validate_client_message, validate_host_message,
    validate_snapshot,
};
use crate::store::{normalize_display, now_ms, Session};
use crate::tokens;

fn sign_headers(st: &AppState, body: &[u8]) -> HeaderMap {
    let mut h = HeaderMap::new();
    if let Ok(v) = st.config.node_id.parse() {
        h.insert("x-fi-node-id", v);
    }
    let sig = tokens::internal_signature(&st.config.internal_secret, body);
    if let Ok(v) = sig.parse() {
        h.insert("x-fi-signature", v);
    }
    h
}

fn verify(st: &AppState, headers: &HeaderMap, body: &[u8]) -> bool {
    if st.config.internal_secret.is_empty() {
        return false;
    }
    let sig = headers
        .get("x-fi-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    tokens::internal_signature_ok(&st.config.internal_secret, body, sig)
}

pub async fn sync_session(st: &AppState, peer_url: &str, record: &Value) -> bool {
    let body = serde_json::to_vec(record).unwrap_or_default();
    let url = format!(
        "{}/internal/v1/sessions/sync",
        peer_url.trim_end_matches('/')
    );
    match st
        .http
        .post(&url)
        .headers(sign_headers(st, &body))
        .body(body)
        .send()
        .await
    {
        Ok(r) => r.status().is_success(),
        Err(e) => {
            tracing::debug!(peer = %peer_url, error = %e, "internal sync failed");
            false
        }
    }
}

pub async fn sync_display(st: &AppState, peer_url: &str, session_id: &str, display: &Value) {
    let body = serde_json::to_vec(display).unwrap_or_default();
    let url = format!(
        "{}/internal/v1/sessions/{session_id}/display",
        peer_url.trim_end_matches('/')
    );
    match st
        .http
        .post(&url)
        .headers(sign_headers(st, &body))
        .body(body)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => {
            tracing::debug!(peer = %peer_url, status = %r.status(), "internal display sync rejected")
        }
        Err(e) => tracing::debug!(peer = %peer_url, error = %e, "internal display sync failed"),
    }
}

pub async fn sync_asset(st: &AppState, peer_url: &str, session_id: &str, bytes: &[u8]) {
    let url = format!(
        "{}/internal/v1/sessions/{session_id}/asset",
        peer_url.trim_end_matches('/')
    );
    match st
        .http
        .post(&url)
        .headers(sign_headers(st, bytes))
        .body(bytes.to_vec())
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => {
            tracing::debug!(peer = %peer_url, status = %r.status(), "internal asset sync rejected")
        }
        Err(e) => tracing::debug!(peer = %peer_url, error = %e, "internal asset sync failed"),
    }
}

/// Push an accepted interaction snapshot to a peer node so both shards
/// converge even while the host's own link to that peer is down. The
/// peer applies the same epoch/revision rules and never re-syncs.
pub async fn sync_interaction_snapshot(
    st: &AppState,
    peer_url: &str,
    session_id: &str,
    epoch: u64,
    snapshot: &InteractionSnapshot,
) {
    let body =
        serde_json::to_vec(&json!({"epoch": epoch, "snapshot": snapshot})).unwrap_or_default();
    let url = format!(
        "{}/internal/v1/sessions/{session_id}/interaction-snapshot",
        peer_url.trim_end_matches('/')
    );
    match st
        .http
        .post(&url)
        .headers(sign_headers(st, &body))
        .body(body)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => tracing::debug!(
            peer = %peer_url,
            status = %r.status(),
            "internal interaction snapshot sync rejected"
        ),
        Err(e) => tracing::debug!(
            peer = %peer_url,
            error = %e,
            "internal interaction snapshot sync failed"
        ),
    }
}

/// Forward one audience interaction message to a peer node holding the
/// host connection. Returns true only when a peer confirms delivery
/// into its bounded host queue. Peers never re-forward, so this cannot
/// loop; the caller reports `host_offline` when every peer declines.
pub async fn forward_interaction(
    st: &AppState,
    session_id: &str,
    epoch: u64,
    client_id: &str,
    message: &InteractionClientMessage,
) -> bool {
    let body = serde_json::to_vec(&json!({
        "epoch": epoch,
        "clientId": client_id,
        "message": message,
    }))
    .unwrap_or_default();
    for peer_url in &st.config.peers {
        let url = format!(
            "{}/internal/v1/sessions/{session_id}/interaction",
            peer_url.trim_end_matches('/')
        );
        let Ok(resp) = st
            .http
            .post(&url)
            .headers(sign_headers(st, &body))
            .body(body.clone())
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        if let Ok(v) = resp.json::<Value>().await {
            if v.get("delivered").and_then(|x| x.as_bool()) == Some(true) {
                return true;
            }
        }
    }
    false
}

/// Forward one targeted host -> audience interaction message to a peer
/// node where that client is sharded. The peer dedupes against direct
/// delivery and never re-forwards.
pub async fn forward_interaction_to_client(
    st: &AppState,
    session_id: &str,
    epoch: u64,
    client_id: &str,
    message: &fi_protocol::InteractionHostMessage,
) -> bool {
    let body = serde_json::to_vec(&json!({
        "epoch": epoch,
        "clientId": client_id,
        "message": message,
    }))
    .unwrap_or_default();
    for peer_url in &st.config.peers {
        let url = format!(
            "{}/internal/v1/sessions/{session_id}/interaction-client",
            peer_url.trim_end_matches('/')
        );
        let Ok(resp) = st
            .http
            .post(&url)
            .headers(sign_headers(st, &body))
            .body(body.clone())
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        if let Ok(v) = resp.json::<Value>().await {
            if v.get("delivered").and_then(|x| x.as_bool()) == Some(true) {
                return true;
            }
        }
    }
    false
}

pub async fn fetch_asset(st: &AppState, peer_url: &str, session_id: &str) -> Option<Vec<u8>> {
    let url = format!(
        "{}/internal/v1/sessions/{session_id}/asset",
        peer_url.trim_end_matches('/')
    );
    let resp = st
        .http
        .get(&url)
        .headers(sign_headers(st, b""))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp
        .content_length()
        .map(|n| n > st.config.max_asset_bytes as u64)
        .unwrap_or(false)
    {
        return None;
    }
    resp.bytes().await.ok().map(|b| b.to_vec())
}

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, Json(json!({"ok": false, "error": {"code": "unauthorized", "message": "Invalid internal signature."}}))).into_response()
}

pub async fn sync_session_handler(
    State(st): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response(),
    };
    let id = v
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if id.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response();
    }
    let mode = if v.get("mode").and_then(|x| x.as_str()) == Some("vps-relay") {
        VpsSessionMode::VpsRelay
    } else {
        VpsSessionMode::VpsP2p
    };
    let display = v
        .get("display")
        .and_then(normalize_display)
        .unwrap_or_default();
    let now = now_ms();
    let session = Session {
        id: id.clone(),
        mode,
        created_at: v.get("createdAt").and_then(|x| x.as_u64()).unwrap_or(now),
        expires_at: v
            .get("expiresAt")
            .and_then(|x| x.as_u64())
            .unwrap_or(now + st.config.session_ttl_ms),
        last_activity: now,
        creator_ip: v
            .get("creatorIp")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        host_ever_connected: false,
        host_token_hash: v
            .get("hostTokenHash")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        join_token_hash: v
            .get("joinTokenHash")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        display,
        asset: None,
        host_tx: None,
        host_generation: 0,
        epoch: v.get("epoch").and_then(|x| x.as_u64()).unwrap_or(1),
        primary_node: v
            .get("primaryNode")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        single_node: false,
        clients: HashMap::new(),
        latest_motion: HashMap::new(),
        interaction_snapshot: None,
        recent_targeted_interaction: std::collections::VecDeque::new(),
    };
    {
        let mut map = match st.store.sessions.write() {
            Ok(m) => m,
            Err(_) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"ok": false})),
                )
                    .into_response()
            }
        };
        // Never overwrite a live session that already has clients/host state.
        // A token-hash mismatch means this node already holds a *different*
        // session under the same id (split-brain symptom): refuse honestly
        // instead of acking a replication that did not happen, so the
        // primary degrades to single-node rather than assuming two holders.
        match map.get(&id) {
            Some(existing)
                if existing.join_token_hash != session.join_token_hash
                    || existing.host_token_hash != session.host_token_hash =>
            {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({"ok": false, "error": {"code": "session_conflict", "message": "Conflicting session already held."}})),
                )
                    .into_response();
            }
            _ => {}
        }
        let replace = match map.get(&id) {
            None => true,
            Some(existing) => existing.clients.is_empty() && existing.host_tx.is_none(),
        };
        // Same capacity bound as locally created sessions: a peer must
        // not be able to grow this node's session map without limit.
        if replace && !map.contains_key(&id) && map.len() >= st.config.max_sessions {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"ok": false, "error": {"code": "capacity", "message": "Session capacity reached."}})),
            )
                .into_response();
        }
        if replace {
            map.insert(id.clone(), session);
        }
    }
    Json(json!({"ok": true, "sessionId": id})).into_response()
}

pub async fn sync_display_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response(),
    };
    let Some(display) = normalize_display(&v) else {
        return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response();
    };
    let applied = st
        .store
        .with_session(&id, |s| {
            if display.version >= s.display.version {
                s.display = display.clone();
                true
            } else {
                false
            }
        })
        .unwrap_or(false);
    if applied {
        let payload = st.store.with_session(&id, |s| {
            crate::store::public_display(&s.id, &s.display.clone(), s.asset.is_some())
        });
        if let Some(p) = payload {
            crate::app::broadcast_display(&st, &id, &p);
        }
    }
    Json(json!({"ok": true, "applied": applied})).into_response()
}

pub async fn sync_asset_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    if body.len() > st.config.max_asset_bytes {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(
                json!({"ok": false, "error": {"code": "too_large", "message": "Asset too large."}}),
            ),
        )
            .into_response();
    }
    let kind = if body.starts_with(b"\x89PNG") {
        "image/png"
    } else if body.len() >= 12 && &body[0..4] == b"RIFF" && &body[8..12] == b"WEBP" {
        "image/webp"
    } else {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Json(json!({"ok": false})),
        )
            .into_response();
    };
    let stored = std::sync::Arc::new((body.to_vec(), kind.to_string()));
    let _ = st.store.with_session(&id, |s| s.asset = Some(stored));
    Json(json!({"ok": true})).into_response()
}

pub async fn fetch_asset_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    // Fetch uses empty-body signature.
    if !verify(&st, &headers, b"") {
        return unauthorized();
    }
    let asset = st.store.with_session(&id, |s| s.asset.clone()).flatten();
    match asset {
        Some(a) => {
            let mut r = Response::new(axum::body::Body::from(a.0.clone()));
            r.headers_mut().insert("content-type", a.1.parse().unwrap());
            r
        }
        None => (StatusCode::NOT_FOUND, Json(json!({"ok": false}))).into_response(),
    }
}

pub async fn sync_epoch_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response(),
    };
    let epoch = v.get("epoch").and_then(|x| x.as_u64()).unwrap_or(0);
    let accepted = st
        .store
        .with_session(&id, |s| {
            if epoch > s.epoch {
                s.epoch = epoch;
                // New host session: revision counting restarts and the
                // old activity state must not be served to new clients.
                s.interaction_snapshot = None;
                true
            } else {
                epoch == s.epoch
            }
        })
        .unwrap_or(false);
    Json(json!({"ok": true, "accepted": accepted, "epoch": epoch})).into_response()
}

pub async fn sync_interaction_snapshot_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    if body.len() > 64 * 1024 {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"ok": false, "error": {"code": "too_large", "message": "Snapshot too large."}})),
        )
            .into_response();
    }
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response(),
    };
    let epoch = v.get("epoch").and_then(|x| x.as_u64()).unwrap_or(0);
    let Some(mut snapshot) = v
        .get("snapshot")
        .cloned()
        .and_then(|x| serde_json::from_value::<InteractionSnapshot>(x).ok())
    else {
        return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response();
    };
    if !validate_snapshot(&snapshot) {
        return (StatusCode::BAD_REQUEST, Json(json!({"ok": false}))).into_response();
    }
    sanitize_snapshot(&mut snapshot, None);
    // Epoch fencing: a snapshot from an older host session never lands;
    // a newer epoch advances this node and clears the old cache first.
    let applied = st
        .store
        .with_session(&id, |s| {
            if epoch < s.epoch {
                return false;
            }
            if epoch > s.epoch {
                s.epoch = epoch;
                s.interaction_snapshot = None;
            }
            if snapshot_is_newer(s.interaction_snapshot.as_ref(), &snapshot) {
                s.interaction_snapshot = Some(snapshot.clone());
                s.touch();
                true
            } else {
                false
            }
        })
        .unwrap_or(false);
    if applied {
        let frame = serde_json::to_string(&ServerToClientMessage::Interaction {
            message: fi_protocol::InteractionHostMessage::Snapshot { snapshot },
        })
        .unwrap_or_default();
        crate::app::send_to_session_clients(&st, &id, &frame);
    }
    Json(json!({"ok": true, "applied": applied})).into_response()
}

pub async fn forward_interaction_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    if body.len() > INTERACTION_MESSAGE_MAX_BYTES + 1024 {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"ok": false, "delivered": false})),
        )
            .into_response();
    }
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"ok": false, "delivered": false})),
            )
                .into_response()
        }
    };
    let epoch = v.get("epoch").and_then(|x| x.as_u64()).unwrap_or(0);
    let client_id = v
        .get("clientId")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let Some(message) = v
        .get("message")
        .cloned()
        .and_then(|x| serde_json::from_value::<InteractionClientMessage>(x).ok())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "delivered": false})),
        )
            .into_response();
    };
    if client_id.is_empty()
        || client_id.chars().count() > fi_protocol::INTERACTION_ACTIVITY_ID_MAX_CHARS
        || !validate_client_message(&message)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "delivered": false})),
        )
            .into_response();
    }
    // Only the current epoch may write to the host; a forwarded message
    // from a previous host session is dropped, never re-forwarded.
    let delivered = st
        .store
        .with_session(&id, |s| {
            if s.epoch != epoch {
                return false;
            }
            match &s.host_tx {
                Some(host_tx) => {
                    let frame = serde_json::to_string(&ServerToHostMessage::Interaction {
                        client_id: client_id.clone(),
                        message: message.clone(),
                    })
                    .unwrap_or_default();
                    host_tx.try_send(frame).is_ok()
                }
                None => false,
            }
        })
        .unwrap_or(false);
    Json(json!({"ok": true, "delivered": delivered})).into_response()
}

pub async fn forward_interaction_to_client_handler(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify(&st, &headers, &body) {
        return unauthorized();
    }
    if body.len() > 64 * 1024 {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"ok": false, "delivered": false})),
        )
            .into_response();
    }
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"ok": false, "delivered": false})),
            )
                .into_response()
        }
    };
    let epoch = v.get("epoch").and_then(|x| x.as_u64()).unwrap_or(0);
    let client_id = v
        .get("clientId")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let Some(mut message) = v
        .get("message")
        .cloned()
        .and_then(|x| serde_json::from_value::<fi_protocol::InteractionHostMessage>(x).ok())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "delivered": false})),
        )
            .into_response();
    };
    if client_id.is_empty() || !validate_host_message(&message, &client_id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "delivered": false})),
        )
            .into_response();
    }
    let epoch_ok = st
        .store
        .with_session(&id, |s| s.epoch == epoch)
        .unwrap_or(false);
    if !epoch_ok {
        return Json(json!({"ok": true, "delivered": false})).into_response();
    }
    match &mut message {
        fi_protocol::InteractionHostMessage::Welcome { snapshot, .. }
        | fi_protocol::InteractionHostMessage::Snapshot { snapshot } => {
            sanitize_snapshot(snapshot, Some(&client_id));
        }
        fi_protocol::InteractionHostMessage::Rejected { .. } => {}
    }
    let frame =
        serde_json::to_string(&ServerToClientMessage::Interaction { message }).unwrap_or_default();
    let delivered = crate::ws::deliver_targeted_interaction(&st, &id, &client_id, &frame);
    Json(json!({"ok": true, "delivered": delivered})).into_response()
}

pub async fn health_handler(State(st): State<AppState>) -> Response {
    Json(json!({
        "ok": true,
        "nodeId": st.config.node_id,
        "clients": st.store.client_count(),
        "sessions": st.store.size(),
    }))
    .into_response()
}
