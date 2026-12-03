//! Loopback UI server: serves the embedded frontend, `/api/config`, and the
//! token-protected desktop bridge (`/__desktop/<command>` + `/__desktop/events`).

use crate::{dispatch, DesktopEvent, Shared};
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;

pub const PREFERRED_PORT: u16 = 38476;

pub async fn start(shared: Arc<Shared>) -> anyhow::Result<SocketAddr> {
    let listener = match tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, PREFERRED_PORT)).await {
        Ok(l) => l,
        Err(_) => tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?,
    };
    let addr = listener.local_addr()?;
    let app = Router::new()
        .route("/api/config", get(config))
        .route("/__desktop/events", get(events))
        .route("/__desktop/:command", post(command))
        .fallback(get(asset))
        .with_state(shared);
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("UI server stopped: {e}");
        }
    });
    Ok(addr)
}

async fn config(State(s): State<Arc<Shared>>) -> Response {
    let body = json!({
        "iceServers": [], "p2pIceServers": [], "maxRoomSize": 8, "signalPort": s.host.signal_port(), "desktop": true,
        "iceTransportPolicy": "all", "relayRequired": false, "mediaRoute": "p2p", "defaultRoomMediaMode": "p2p", "roomMediaModeSwitch": true
    });
    let mut res = body.to_string().into_response();
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn authorized(s: &Shared, token: Option<&str>) -> bool {
    token.map(|t| t.len() == s.token.len() && t.as_bytes().iter().zip(s.token.as_bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0).unwrap_or(false)
}

async fn command(State(s): State<Arc<Shared>>, Path(command): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    let token = headers.get("x-pulsewire-token").and_then(|v| v.to_str().ok());
    if !authorized(&s, token) {
        return (StatusCode::FORBIDDEN, Json(json!({"ok": false, "error": "forbidden"}))).into_response();
    }
    let arg: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    match dispatch(s.clone(), &command, arg).await {
        Ok(result) => Json(json!({"ok": true, "result": result})).into_response(),
        Err(error) => Json(json!({"ok": false, "error": error})).into_response(),
    }
}

struct Json(Value);
impl IntoResponse for Json {
    fn into_response(self) -> Response {
        let mut res = self.0.to_string().into_response();
        res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        res
    }
}

async fn events(State(s): State<Arc<Shared>>, Query(q): Query<HashMap<String, String>>, ws: WebSocketUpgrade) -> Response {
    if !authorized(&s, q.get("token").map(String::as_str)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut rx = s.events.subscribe();
    // The overlay asks for text events only (no stream-audio PCM).
    let text_only = q.contains_key("text");
    ws.on_upgrade(move |socket| async move {
        let (mut sink, mut stream) = socket.split();
        let reader = tokio::spawn(async move { while let Some(Ok(_)) = stream.next().await {} });
        loop {
            match rx.recv().await {
                Ok(DesktopEvent::Text(t)) => {
                    if sink.send(Message::Text(t.to_string())).await.is_err() {
                        break;
                    }
                }
                Ok(DesktopEvent::Binary(_)) if text_only => {}
                Ok(DesktopEvent::Binary(b)) => {
                    if sink.send(Message::Binary(b.to_vec())).await.is_err() {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
            if reader.is_finished() {
                break;
            }
        }
        reader.abort();
    })
}

fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "wav" => "audio/wav",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "json" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

async fn asset(State(s): State<Arc<Shared>>, uri: Uri) -> Response {
    let path = uri.path();
    let rel = if path == "/" { "/index.html".to_string() } else { path.to_string() };
    if rel.contains("..") {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(asset) = s.handle.asset_resolver().get(rel.clone()) else { return (StatusCode::NOT_FOUND, "Not found").into_response() };
    let mut res = asset.bytes().to_vec().into_response();
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(mime_for(&rel)));
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}
