//! Node-to-node control-plane sync (low frequency only; motion never crosses nodes).
//! Auth: HMAC-SHA256 over raw body with `RELAY_INTERNAL_SECRET`.
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use fi_protocol::VpsSessionMode;
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::app::AppState;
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
                true
            } else {
                epoch == s.epoch
            }
        })
        .unwrap_or(false);
    Json(json!({"ok": true, "accepted": accepted, "epoch": epoch})).into_response()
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
