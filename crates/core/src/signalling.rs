//! PulseWire host: HTTP (`/config`, `/health`, `/update/*`) + WebSocket signalling (`/ws`).
//!
//! Protocol-compatible port of `signalling-server.js`: every event name, payload
//! shape, error string and moderation rule is preserved so the existing UI and
//! older clients keep working against a Rust host.

use crate::sfu::{Sfu, SFU_PEER_ID};
use crate::util::{collapse_ws, now_ms, random_bytes, base64url, take_chars};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::extract::{DefaultBodyLimit, Path};
use axum::routing::{get, post};
use crate::media_store::{is_media_ref, MediaStore, MAX_MEDIA_BYTES};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use subtle::ConstantTimeEq;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_util::sync::CancellationToken;

const CHAT_LIMIT: usize = 100;
pub const DEFAULT_SIGNAL_PORT: u16 = 38475;
pub const DEFAULT_OWNER_TAKEOVER_PASSWORD: &str = "Ghbuj;by";

/// Returns `(turn_servers, stun_servers)` for the given requested Host name.
pub type IceProvider = Arc<dyn Fn(&str) -> (Vec<Value>, Vec<Value>) + Send + Sync>;
pub type UpdateDirProvider = Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>;

#[derive(Clone)]
pub struct SignallingConfig {
    pub port: u16,
    pub host: IpAddr,
    pub max_room_size: usize,
    pub default_rooms: Vec<String>,
    pub ice: Option<IceProvider>,
    pub update_dir: Option<UpdateDirProvider>,
    pub update_only: bool,
    pub owner_takeover_password: String,
    /// Screen-share SFU: streams go streamer -> host -> viewers instead of a mesh.
    pub sfu: Option<Arc<Sfu>>,
    /// Route new rooms start with: "relay" (everything through this host),
    /// "auto" (P2P with TURN fallback) or "p2p".
    pub default_media_mode: &'static str,
}

impl Default for SignallingConfig {
    fn default() -> Self {
        Self {
            port: DEFAULT_SIGNAL_PORT,
            host: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            max_room_size: 8,
            default_rooms: vec!["Общая".into(), "Игровая".into(), "AFK".into()],
            ice: None,
            update_dir: None,
            update_only: false,
            owner_takeover_password: std::env::var("PULSEWIRE_OWNER_TAKEOVER_PASSWORD").unwrap_or_else(|_| DEFAULT_OWNER_TAKEOVER_PASSWORD.to_string()),
            sfu: None,
            default_media_mode: "relay",
        }
    }
}

// ---------------------------------------------------------------------------
// Normalisers (same limits as the JS host)
// ---------------------------------------------------------------------------

fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(t)) => t.clone(),
        Some(Value::Null) | None => String::new(),
        Some(Value::Bool(false)) => String::new(),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => String::new(),
        Some(other) => other.to_string(),
    }
}
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(t)) => !t.is_empty(),
        _ => true,
    }
}
fn normalize_room_id(v: &str) -> String {
    take_chars(&v.trim().to_uppercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect::<String>(), 24)
}
fn normalize_room_name(v: &str, fallback: &str) -> String {
    let n = take_chars(&collapse_ws(v.trim()), 42);
    if n.is_empty() {
        fallback.to_string()
    } else {
        n
    }
}
fn normalize_display_name(v: &str) -> String {
    let n = take_chars(&collapse_ws(v.trim()), 28);
    if n.is_empty() {
        "Безымянный пользователь".into()
    } else {
        n
    }
}
fn normalize_avatar_id(v: &str) -> String {
    let raw = if v.is_empty() { "initials" } else { v };
    let id = take_chars(&raw.trim().to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect::<String>(), 32);
    if id.is_empty() {
        "initials".into()
    } else {
        id
    }
}
fn normalize_profile_key(v: &str) -> String {
    take_chars(&v.trim().chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-')).collect::<String>(), 80)
}
pub fn avatar_data_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(?:data:image/(?:webp|png|jpeg);base64,[a-z0-9+/=]+|media:[0-9a-f]{16})$").unwrap())
}
fn normalize_avatar_data(v: &str) -> String {
    if v.is_empty() || v.len() > 96 * 1024 {
        return String::new();
    }
    if avatar_data_regex().is_match(v) {
        v.to_string()
    } else {
        String::new()
    }
}
fn normalize_banner(v: &str) -> String {
    if is_media_ref(v) { v.to_string() } else { String::new() }
}
fn normalize_password(v: &str) -> String {
    take_chars(v, 72)
}
fn normalize_chat_text(v: &str) -> String {
    take_chars(v.replace('\r', "").trim(), 1200)
}
fn normalize_media_mode(v: &str) -> &'static str {
    match v.trim().to_lowercase().as_str() {
        "p2p" => "p2p",
        "relay" => "relay",
        _ => "auto",
    }
}
fn relay_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:^|\s)typ\s+relay(?:\s|$)").unwrap())
}
fn relay_candidate_only(v: Option<&Value>) -> bool {
    let c = match v {
        Some(Value::String(t)) => t.clone(),
        Some(o) => o.get("candidate").and_then(Value::as_str).unwrap_or("").to_string(),
        None => String::new(),
    };
    relay_regex().is_match(&c)
}
fn relay_description_only(desc: &Value) -> Value {
    let Some(sdp) = desc.get("sdp").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return desc.clone() };
    let lines: Vec<&str> = sdp.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).filter(|l| !l.starts_with("a=candidate:") || relay_regex().is_match(l)).collect();
    let mut out = desc.clone();
    out["sdp"] = Value::String(lines.join("\r\n"));
    out
}
fn new_client_id() -> String {
    base64url(&random_bytes(9))
}
fn new_room_id() -> String {
    hex::encode_upper(random_bytes(8))
}
fn new_message_id() -> String {
    base64url(&random_bytes(8))
}
fn password_digest(password: &str, salt: &[u8]) -> [u8; 32] {
    // Node's crypto.scryptSync defaults: N=16384, r=8, p=1.
    let params = scrypt::Params::new(14, 8, 1, 32).expect("scrypt params");
    let mut out = [0u8; 32];
    scrypt::scrypt(password.as_bytes(), salt, &params, &mut out).expect("scrypt");
    out
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

struct Client {
    id: String,
    tx: UnboundedSender<Message>,
    room_id: Option<String>,
    display_name: Option<String>,
    avatar_id: String,
    avatar_data: String,
    /// Profile banner: "" or `media:<id>`.
    banner: String,
    profile_key: String,
    connected_at: i64,
    muted: bool,
    deafened: bool,
    screen_sharing: bool,
    /// Webcam on (video goes peer -> peer through TURN, see the client).
    camera: bool,
    speaking: bool,
    server_muted: bool,
    /// Streamers whose screen this client is watching right now (shown to everyone).
    watching: Vec<String>,
    /// Talks voice through the host (3.7+). Older clients still link peer-to-peer.
    host_media: bool,
}

struct Room {
    id: String,
    name: String,
    owner_id: Option<String>,
    admins: Vec<String>,
    created_at: i64,
    members: Vec<String>,
    locked: bool,
    password: Option<([u8; 16], [u8; 32])>,
    messages: VecDeque<Value>,
    persistent: bool,
    media_mode: &'static str,
}

impl Room {
    fn new(id: String, name: String, persistent: bool) -> Self {
        Room { id, name, owner_id: None, admins: vec![], created_at: now_ms(), members: vec![], locked: false, password: None, messages: VecDeque::new(), persistent, media_mode: "relay" }
    }
    fn role_of(&self, cid: &str) -> &'static str {
        if self.owner_id.as_deref() == Some(cid) {
            "owner"
        } else if self.admins.iter().any(|a| a == cid) {
            "admin"
        } else {
            "member"
        }
    }
    fn can_moderate(&self, cid: &str) -> bool {
        matches!(self.role_of(cid), "owner" | "admin")
    }
    fn has_member(&self, cid: &str) -> bool {
        self.members.iter().any(|m| m == cid)
    }
    fn set_password(&mut self, password: &str) {
        let p = normalize_password(password);
        if p.is_empty() {
            self.password = None;
            return;
        }
        let mut salt = [0u8; 16];
        salt.copy_from_slice(&random_bytes(16));
        self.password = Some((salt, password_digest(&p, &salt)));
    }
    fn password_matches(&self, password: &str) -> bool {
        let Some((salt, hash)) = &self.password else { return true };
        let p = normalize_password(password);
        if p.is_empty() {
            return false;
        }
        password_digest(&p, salt).ct_eq(hash).into()
    }
}

struct Hub {
    rooms: IndexMap<String, Room>,
    clients: HashMap<String, Client>,
}

pub struct SignallingServer {
    cfg: SignallingConfig,
    room_limit: usize,
    persistent_names: Vec<String>,
    hub: Mutex<Hub>,
    shutdown: CancellationToken,
    started: Mutex<bool>,
    /// Profile pictures / banners (`/media`).
    media: MediaStore,
}

fn persistent_room_id(name: &str) -> String {
    let digest = Sha1::digest(name.as_bytes());
    format!("PERM_{}", hex::encode_upper(&digest[..6]))
}

impl SignallingServer {
    pub fn new(cfg: SignallingConfig) -> Arc<Self> {
        let room_limit = cfg.max_room_size.clamp(2, 12);
        let mut persistent_names: Vec<String> = Vec::new();
        for n in &cfg.default_rooms {
            let n = normalize_room_name(n, "");
            if !n.is_empty() && !persistent_names.contains(&n) {
                persistent_names.push(n);
            }
        }
        persistent_names.truncate(12);
        let mut rooms = IndexMap::new();
        for name in &persistent_names {
            let id = persistent_room_id(name);
            let mut room = Room::new(id.clone(), name.clone(), true);
            room.media_mode = cfg.default_media_mode;
            rooms.insert(id, room);
        }
        let sfu = cfg.sfu.clone();
        let server = Arc::new(SignallingServer { cfg, room_limit, persistent_names, hub: Mutex::new(Hub { rooms, clients: HashMap::new() }), shutdown: CancellationToken::new(), started: Mutex::new(false), media: MediaStore::default() });
        if let Some(sfu) = sfu {
            let weak = Arc::downgrade(&server);
            sfu.set_output(Arc::new(move |to: &str, from: &str, kind: &str, data: Value| {
                if let Some(srv) = weak.upgrade() {
                    srv.hub.lock().unwrap().send(to, "signal", json!({"from": from, "type": kind, "data": data}));
                }
            }));
        }
        server
    }

    pub fn port(&self) -> u16 {
        self.cfg.port
    }
    pub fn is_started(&self) -> bool {
        *self.started.lock().unwrap()
    }
    pub fn client_count(&self) -> usize {
        self.hub.lock().unwrap().clients.len()
    }
    pub fn rooms_snapshot(&self) -> Value {
        self.hub.lock().unwrap().public_rooms(self.room_limit)
    }

    /// Binds and serves until [`stop`](Self::stop) is called. Returns once listening.
    pub async fn start(self: &Arc<Self>) -> std::io::Result<SocketAddr> {
        let listener = tokio::net::TcpListener::bind(SocketAddr::new(self.cfg.host, self.cfg.port)).await?;
        let addr = listener.local_addr()?;
        let app = Router::new()
            .route("/config", get(config_handler))
            .route("/health", get(health_handler))
            .route("/update/manifest.json", get(manifest_handler))
            .route("/update/client-update.zip", get(package_handler))
            .route("/ws", get(ws_handler))
            .route("/media", post(media_upload_handler).layer(DefaultBodyLimit::max(MAX_MEDIA_BYTES + 1024)))
            .route("/media/:id", get(media_get_handler))
            .fallback(|| async { (StatusCode::NOT_FOUND, "PulseWire Host") })
            .with_state(self.clone());
        let token = self.shutdown.clone();
        *self.started.lock().unwrap() = true;
        let me = self.clone();
        tokio::spawn(async move {
            let result = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(async move { token.cancelled().await }).await;
            if let Err(e) = result {
                tracing::warn!("signalling server stopped: {e}");
            }
            *me.started.lock().unwrap() = false;
        });
        Ok(addr)
    }

    pub fn stop(&self) {
        self.shutdown.cancel();
        let mut hub = self.hub.lock().unwrap();
        hub.clients.clear();
        *self.started.lock().unwrap() = false;
    }

    fn update_file(&self, name: &str) -> Option<PathBuf> {
        let dir = (self.cfg.update_dir.as_ref()?)()?;
        let file = dir.join(name);
        if file.is_file() {
            Some(file)
        } else {
            None
        }
    }
    fn update_version(&self) -> Option<String> {
        let file = self.update_file("manifest.json")?;
        let v: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        v.get("version").and_then(Value::as_str).map(str::to_string)
    }
}

impl Hub {
    fn send(&self, cid: &str, event: &str, payload: Value) {
        if let Some(c) = self.clients.get(cid) {
            let _ = c.tx.send(Message::Text(json!({"event": event, "payload": payload}).to_string()));
        }
    }
    fn broadcast(&self, event: &str, payload: Value) {
        let text = json!({"event": event, "payload": payload}).to_string();
        for c in self.clients.values() {
            let _ = c.tx.send(Message::Text(text.clone()));
        }
    }
    fn members(&self, room_id: &str) -> Vec<String> {
        self.rooms.get(room_id).map(|r| r.members.iter().filter(|m| self.clients.contains_key(*m)).cloned().collect()).unwrap_or_default()
    }
    fn participant(&self, cid: &str, room: Option<&Room>) -> Value {
        let Some(c) = self.clients.get(cid) else { return Value::Null };
        let room = room.or_else(|| c.room_id.as_ref().and_then(|r| self.rooms.get(r)));
        json!({
            "id": c.id, "name": c.display_name.clone().unwrap_or_else(|| "Безымянный пользователь".into()), "avatarId": c.avatar_id,
            "avatarData": if c.avatar_id == "custom" { c.avatar_data.clone() } else { String::new() }, "banner": c.banner, "profileKey": c.profile_key,
            "connectedAt": c.connected_at, "muted": c.muted, "deafened": c.deafened, "screenSharing": c.screen_sharing, "camera": c.camera, "speaking": c.speaking,
            "serverMuted": c.server_muted, "watching": c.watching, "hostMedia": c.host_media, "role": room.map(|r| r.role_of(cid)).unwrap_or("member")
        })
    }
    fn room_snapshot(&self, room_id: &str, limit: usize) -> Value {
        let Some(room) = self.rooms.get(room_id) else { return Value::Null };
        let participants: Vec<Value> = self.members(room_id).iter().map(|m| self.participant(m, Some(room))).collect();
        json!({
            "id": room.id, "name": room.name, "createdAt": room.created_at, "ownerId": room.owner_id, "admins": room.admins, "locked": room.locked,
            "isPrivate": room.password.is_some(), "maxParticipants": limit, "persistent": room.persistent, "mediaMode": room.media_mode,
            "participants": participants
        })
    }
    fn public_rooms(&self, limit: usize) -> Value {
        let mut list: Vec<(bool, String, Value)> = self
            .rooms
            .values()
            .filter_map(|r| {
                let count = self.members(&r.id).len();
                if !(r.persistent || count > 0) {
                    return None;
                }
                Some((r.persistent, r.name.clone(), json!({"id": r.id, "name": r.name, "participants": count, "maxParticipants": limit, "locked": r.locked, "isPrivate": r.password.is_some(), "persistent": r.persistent, "mediaMode": r.media_mode})))
            })
            .collect();
        list.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
        Value::Array(list.into_iter().map(|x| x.2).collect())
    }
    fn display_name(&self, cid: &str) -> String {
        self.clients.get(cid).and_then(|c| c.display_name.clone()).unwrap_or_default()
    }
}

// ---------------------------------------------------------------------------
// Event handling
// ---------------------------------------------------------------------------

impl SignallingServer {
    fn emit_room_state(&self, hub: &Hub, room_id: &str, update_rooms: bool) {
        let snap = hub.room_snapshot(room_id, self.room_limit);
        if !snap.is_null() {
            for m in hub.members(room_id) {
                hub.send(&m, "room-state", snap.clone());
            }
        }
        if update_rooms {
            hub.broadcast("rooms-updated", hub.public_rooms(self.room_limit));
        }
    }
    fn append_chat(&self, hub: &mut Hub, room_id: &str, message: Value) {
        if let Some(room) = hub.rooms.get_mut(room_id) {
            room.messages.push_back(message.clone());
            while room.messages.len() > CHAT_LIMIT {
                room.messages.pop_front();
            }
        }
        for m in hub.members(room_id) {
            hub.send(&m, "room-chat", message.clone());
        }
    }
    fn system_message(&self, hub: &mut Hub, room_id: &str, text: String, kind: &str) {
        let message = json!({"id": new_message_id(), "senderId": null, "senderName": "Система", "text": text, "createdAt": now_ms(), "system": true, "kind": kind});
        self.append_chat(hub, room_id, message);
    }

    fn leave_current_room(self: &Arc<Self>, hub: &mut Hub, cid: &str, notify: bool, reason: &str) {
        if let Some(sfu) = &self.cfg.sfu {
            sfu.client_left(cid);
        }
        let Some(c) = hub.clients.get_mut(cid) else { return };
        let Some(room_id) = c.room_id.take() else { return };
        c.server_muted = false;
        let name = c.display_name.clone().unwrap_or_default();
        if !hub.rooms.contains_key(&room_id) {
            return;
        }
        {
            let room = hub.rooms.get_mut(&room_id).unwrap();
            room.members.retain(|m| m != cid);
            room.admins.retain(|m| m != cid);
        }
        for m in hub.members(&room_id) {
            hub.send(&m, "peer-left", json!({"peerId": cid, "reason": reason}));
        }
        if notify {
            let who = if name.is_empty() { "Участник".to_string() } else { name };
            self.system_message(hub, &room_id, format!("{who} вышел из комнаты"), "leave");
        }
        let (was_owner, has_members) = {
            let room = &hub.rooms[&room_id];
            (room.owner_id.as_deref() == Some(cid), !room.members.is_empty())
        };
        if was_owner && has_members {
            let room = hub.rooms.get_mut(&room_id).unwrap();
            let next = room.members[0].clone();
            room.owner_id = Some(next.clone());
            room.admins.retain(|a| a != &next);
            let nn = hub.display_name(&next);
            let who = if nn.is_empty() { "Участник".to_string() } else { nn };
            self.system_message(hub, &room_id, format!("{who} теперь владелец комнаты"), "owner");
        }
        if !has_members {
            let persistent = hub.rooms[&room_id].persistent;
            if persistent {
                let room = hub.rooms.get_mut(&room_id).unwrap();
                room.owner_id = None;
                room.admins.clear();
                room.locked = false;
                room.password = None;
                room.media_mode = self.cfg.default_media_mode;
            } else {
                hub.rooms.shift_remove(&room_id);
            }
            hub.broadcast("rooms-updated", hub.public_rooms(self.room_limit));
        } else {
            self.emit_room_state(hub, &room_id, true);
        }
    }

    fn join_room(self: &Arc<Self>, hub: &mut Hub, cid: &str, payload: &Value, creating: bool) {
        let room_id = if creating { new_room_id() } else { normalize_room_id(&s(payload.get("roomId"))) };
        let display_name = normalize_display_name(&s(payload.get("displayName")));
        let avatar_id = normalize_avatar_id(&s(payload.get("avatarId")));
        let requested_name = normalize_room_name(&s(payload.get("roomName")), "Голосовая комната");
        if room_id.is_empty() {
            return hub.send(cid, "room-error", json!("Некорректный идентификатор комнаты"));
        }
        let current_room = hub.clients.get(cid).and_then(|c| c.room_id.clone());
        if let Some(existing) = hub.rooms.get(&room_id) {
            if !creating && current_room.as_deref() == Some(room_id.as_str()) {
                let msgs: Vec<Value> = existing.messages.iter().cloned().collect();
                hub.send(cid, "room-joined", json!({"room": hub.room_snapshot(&room_id, self.room_limit), "peers": [], "chatHistory": msgs}));
                return;
            }
            if creating {
                return hub.send(cid, "room-error", json!("Не удалось создать комнату, попробуй ещё раз"));
            }
            if existing.locked {
                return hub.send(cid, "room-locked", json!({"roomId": room_id, "roomName": existing.name}));
            }
            if existing.password.is_some() && !existing.password_matches(&s(payload.get("password"))) {
                let ev = if truthy(payload.get("password")) { "room-password-invalid" } else { "room-password-required" };
                return hub.send(cid, ev, json!({"roomId": room_id, "roomName": existing.name}));
            }
            if existing.members.len() >= self.room_limit {
                return hub.send(cid, "room-full", json!({"maxParticipants": self.room_limit}));
            }
        }
        if let Some(cur) = &current_room {
            if cur != &room_id {
                self.leave_current_room(hub, cid, true, "left");
            }
        }
        {
            let Some(c) = hub.clients.get_mut(cid) else { return };
            c.display_name = Some(display_name.clone());
            c.avatar_data = if avatar_id == "custom" { normalize_avatar_data(&s(payload.get("avatarData"))) } else { String::new() };
            c.avatar_id = avatar_id;
            c.banner = normalize_banner(&s(payload.get("banner")));
            let pk = s(payload.get("profileKey"));
            c.profile_key = normalize_profile_key(if pk.is_empty() { &c.profile_key } else { &pk });
            c.muted = false;
            c.deafened = false;
            c.screen_sharing = false;
            c.camera = false;
            c.speaking = false;
            c.server_muted = false;
            c.watching.clear();
        }
        if !hub.rooms.contains_key(&room_id) {
            let mut room = Room::new(room_id.clone(), requested_name, false);
            room.media_mode = self.cfg.default_media_mode;
            room.owner_id = Some(cid.to_string());
            if truthy(payload.get("isPrivate")) || truthy(payload.get("password")) {
                let password = normalize_password(&s(payload.get("password")));
                if password.chars().count() < 4 {
                    return hub.send(cid, "room-error", json!("Пароль закрытой комнаты должен быть минимум 4 символа"));
                }
                room.set_password(&password);
            }
            hub.rooms.insert(room_id.clone(), room);
        }
        {
            let room = hub.rooms.get_mut(&room_id).unwrap();
            if room.persistent && room.owner_id.is_none() {
                room.owner_id = Some(cid.to_string());
            }
        }
        let peers: Vec<Value> = {
            let room = &hub.rooms[&room_id];
            hub.members(&room_id).iter().map(|m| hub.participant(m, Some(room))).collect()
        };
        hub.rooms.get_mut(&room_id).unwrap().members.push(cid.to_string());
        if let Some(c) = hub.clients.get_mut(cid) {
            c.room_id = Some(room_id.clone());
        }
        self.system_message(hub, &room_id, format!("{display_name} вошёл в комнату"), "join");
        let msgs: Vec<Value> = hub.rooms[&room_id].messages.iter().cloned().collect();
        hub.send(cid, "room-joined", json!({"room": hub.room_snapshot(&room_id, self.room_limit), "peers": peers, "chatHistory": msgs}));
        let me_participant = hub.participant(cid, hub.rooms.get(&room_id));
        for m in hub.members(&room_id) {
            if m != cid {
                hub.send(&m, "peer-joined", me_participant.clone());
            }
        }
        self.emit_room_state(hub, &room_id, true);
    }

    fn owner_takeover_matches(&self, value: &str) -> bool {
        let expected = self.cfg.owner_takeover_password.as_bytes();
        !expected.is_empty() && value.len() == expected.len() && bool::from(value.as_bytes().ct_eq(expected))
    }

    fn room_command(self: &Arc<Self>, hub: &mut Hub, cid: &str, payload: &Value) {
        let Some(room_id) = hub.clients.get(cid).and_then(|c| c.room_id.clone()) else { return };
        if !hub.rooms.contains_key(&room_id) {
            return;
        }
        let action = s(payload.get("action"));
        let target_id = s(payload.get("targetId"));
        let me_name = hub.display_name(cid);
        let mod_err = |hub: &Hub, t: &str| hub.send(cid, "moderation-error", json!(t));
        let (actor_role, persistent) = {
            let r = &hub.rooms[&room_id];
            (r.role_of(cid), r.persistent)
        };

        match action.as_str() {
            "take-owner" => {
                let room = &hub.rooms[&room_id];
                if !room.has_member(cid) {
                    return mod_err(hub, "Ты больше не находишься в этой комнате");
                }
                let rid = s(payload.get("roomId"));
                if !rid.is_empty() && rid != room.id {
                    return mod_err(hub, "Комната изменилась, повтори захват OWNER");
                }
                if room.owner_id.as_deref() == Some(cid) {
                    return hub.send(cid, "owner-takeover-result", json!({"ok": true, "alreadyOwner": true, "room": hub.room_snapshot(&room_id, self.room_limit)}));
                }
                if !self.owner_takeover_matches(&s(payload.get("password"))) {
                    return mod_err(hub, "Неверный пароль для захвата OWNER");
                }
                let room = hub.rooms.get_mut(&room_id).unwrap();
                let previous = room.owner_id.clone();
                if let Some(prev) = &previous {
                    if prev != cid && room.has_member(prev) && !room.admins.contains(prev) {
                        room.admins.push(prev.clone());
                    }
                }
                room.admins.retain(|a| a != cid);
                room.owner_id = Some(cid.to_string());
                self.system_message(hub, &room_id, format!("{me_name} забрал роль владельца комнаты"), "owner");
                let snap = hub.room_snapshot(&room_id, self.room_limit);
                hub.send(cid, "owner-takeover-result", json!({"ok": true, "previousOwnerId": previous, "room": snap}));
                return self.emit_room_state(hub, &room_id, true);
            }
            "rename" => {
                if persistent {
                    return mod_err(hub, "Постоянную комнату нельзя переименовать");
                }
                if !hub.rooms[&room_id].can_moderate(cid) {
                    return mod_err(hub, "Недостаточно прав");
                }
                let room = hub.rooms.get_mut(&room_id).unwrap();
                let old = room.name.clone();
                room.name = normalize_room_name(&s(payload.get("name")), &old);
                let new_name = room.name.clone();
                if new_name != old {
                    self.system_message(hub, &room_id, format!("{me_name} переименовал комнату в «{new_name}»"), "room");
                }
                return self.emit_room_state(hub, &room_id, true);
            }
            "set-locked" => {
                if !hub.rooms[&room_id].can_moderate(cid) {
                    return mod_err(hub, "Недостаточно прав");
                }
                let next = truthy(payload.get("locked"));
                let room = hub.rooms.get_mut(&room_id).unwrap();
                if room.locked == next {
                    return;
                }
                room.locked = next;
                self.system_message(hub, &room_id, format!("{me_name} {}", if next { "закрыл вход в комнату" } else { "открыл вход в комнату" }), "lock");
                return self.emit_room_state(hub, &room_id, true);
            }
            "set-password" => {
                if persistent {
                    return mod_err(hub, "Для постоянной комнаты пароль отключён");
                }
                if actor_role != "owner" {
                    return mod_err(hub, "Только владелец может менять пароль");
                }
                let password = normalize_password(&s(payload.get("password")));
                if !password.is_empty() && password.chars().count() < 4 {
                    return mod_err(hub, "Пароль должен быть минимум 4 символа");
                }
                hub.rooms.get_mut(&room_id).unwrap().set_password(&password);
                self.system_message(hub, &room_id, format!("{me_name} {}", if password.is_empty() { "убрал пароль комнаты" } else { "включил пароль для комнаты" }), "privacy");
                return self.emit_room_state(hub, &room_id, true);
            }
            "set-media-mode" => {
                if !hub.rooms[&room_id].can_moderate(cid) {
                    return mod_err(hub, "Недостаточно прав");
                }
                let next = normalize_media_mode(&s(payload.get("mediaMode")));
                // Since 3.7.1 every room goes through the host (voice SFU); no P2P / AUTO.
                if next != "relay" {
                    return mod_err(hub, "Комнаты всегда работают через сервер");
                }
                let room = hub.rooms.get_mut(&room_id).unwrap();
                if room.media_mode == next {
                    return;
                }
                room.media_mode = next;
                let label = match next {
                    "auto" => "AUTO (P2P + TURN fallback)",
                    "p2p" => "прямое P2P",
                    _ => "серверный TURN relay",
                };
                self.system_message(hub, &room_id, format!("{me_name} переключил медиа-маршрут на {label}"), "route");
                return self.emit_room_state(hub, &room_id, true);
            }
            "close-room" => {
                if persistent {
                    return mod_err(hub, "Постоянную комнату нельзя закрыть");
                }
                if actor_role != "owner" {
                    return mod_err(hub, "Только владелец может закрыть комнату");
                }
                let members = hub.members(&room_id);
                let name = hub.rooms[&room_id].name.clone();
                for m in &members {
                    hub.send(m, "room-closed", json!({"roomId": room_id, "roomName": name, "by": me_name}));
                }
                for m in &members {
                    if let Some(c) = hub.clients.get_mut(m) {
                        c.room_id = None;
                        c.server_muted = false;
                    }
                }
                hub.rooms.shift_remove(&room_id);
                return hub.broadcast("rooms-updated", hub.public_rooms(self.room_limit));
            }
            _ => {}
        }

        let room = &hub.rooms[&room_id];
        if target_id.is_empty() || !hub.clients.contains_key(&target_id) || !room.has_member(&target_id) || target_id == cid {
            return mod_err(hub, "Участник недоступен");
        }
        if !room.can_moderate(cid) {
            return mod_err(hub, "Недостаточно прав");
        }
        let target_role = room.role_of(&target_id);
        if actor_role != "owner" && target_role != "member" {
            return mod_err(hub, "Админ не может модерировать владельца или другого админа");
        }
        let target_name = hub.display_name(&target_id);
        match action.as_str() {
            "kick" => {
                let room_name = room.name.clone();
                hub.send(&target_id, "kicked", json!({"roomId": room_id, "roomName": room_name, "by": me_name}));
                self.leave_current_room(hub, &target_id, false, "kicked");
                if hub.rooms.contains_key(&room_id) {
                    self.system_message(hub, &room_id, format!("{target_name} был исключён из комнаты ({me_name})"), "kick");
                    self.emit_room_state(hub, &room_id, true);
                }
            }
            "server-mute" => {
                let enabled = truthy(payload.get("enabled"));
                if let Some(t) = hub.clients.get_mut(&target_id) {
                    t.server_muted = enabled;
                    if enabled {
                        t.speaking = false;
                    }
                }
                hub.send(&target_id, "moderation", json!({"action": "server-mute", "enabled": enabled, "by": me_name}));
                self.system_message(hub, &room_id, format!("{me_name} {} {target_name}", if enabled { "выключил микрофон" } else { "разрешил микрофон" }), "moderation");
                self.emit_room_state(hub, &room_id, false);
            }
            "grant-admin" => {
                if actor_role != "owner" {
                    return mod_err(hub, "Только владелец назначает админов");
                }
                let room = hub.rooms.get_mut(&room_id).unwrap();
                if !room.admins.contains(&target_id) {
                    room.admins.push(target_id.clone());
                }
                self.system_message(hub, &room_id, format!("{target_name} назначен администратором"), "role");
                self.emit_room_state(hub, &room_id, true);
            }
            "revoke-admin" => {
                if actor_role != "owner" {
                    return mod_err(hub, "Только владелец снимает админов");
                }
                hub.rooms.get_mut(&room_id).unwrap().admins.retain(|a| a != &target_id);
                self.system_message(hub, &room_id, format!("{target_name} больше не администратор"), "role");
                self.emit_room_state(hub, &room_id, true);
            }
            "transfer-owner" => {
                if actor_role != "owner" {
                    return mod_err(hub, "Только владелец может передать комнату");
                }
                let room = hub.rooms.get_mut(&room_id).unwrap();
                room.admins.retain(|a| a != &target_id);
                if !room.admins.iter().any(|a| a == cid) {
                    room.admins.push(cid.to_string());
                }
                room.owner_id = Some(target_id.clone());
                self.system_message(hub, &room_id, format!("{me_name} передал владение комнатой пользователю {target_name}"), "owner");
                self.emit_room_state(hub, &room_id, true);
            }
            _ => {}
        }
    }

    fn handle_event(self: &Arc<Self>, cid: &str, message: Value) {
        let event = s(message.get("event"));
        let payload = message.get("payload").cloned().unwrap_or(Value::Null);
        let mut guard = self.hub.lock().unwrap();
        let hub = &mut *guard;
        let room_id = hub.clients.get(cid).and_then(|c| c.room_id.clone()).filter(|r| hub.rooms.contains_key(r));
        match event.as_str() {
            "list-rooms" => hub.send(cid, "rooms-updated", hub.public_rooms(self.room_limit)),
            "ping" => hub.send(cid, "pong", payload.clone()),
            "create-room" => self.join_room(hub, cid, &payload, true),
            "join-room" => self.join_room(hub, cid, &payload, false),
            "leave-room" => self.leave_current_room(hub, cid, true, "left"),
            "signal" => {
                let Some(rid) = room_id else { return };
                let target = s(payload.get("target"));
                let kind = s(payload.get("type"));
                let room = &hub.rooms[&rid];
                if !["offer", "answer", "ice-candidate", "screen-stop", "screen-subscribe", "screen-unsubscribe", "media-join", "media-leave"].contains(&kind.as_str()) {
                    return;
                }
                let mut data = payload.get("data").cloned().unwrap_or(Value::Null);
                if let Some(sfu) = &self.cfg.sfu {
                    // Room voice / camera through the host (one connection per client).
                    if target == SFU_PEER_ID && sfu.route_media(cid, &rid, &kind, &data) {
                        if kind == "media-join" {
                            let first = hub.clients.get_mut(cid).map(|c| !std::mem::replace(&mut c.host_media, true)).unwrap_or(false);
                            if first {
                                self.emit_room_state(hub, &rid, false);
                            }
                        }
                        return;
                    }
                    if (target == SFU_PEER_ID || room.has_member(&target)) && sfu.route(cid, &target, &kind, &data) {
                        return;
                    }
                }
                if !room.has_member(&target) {
                    return;
                }
                if room.media_mode == "relay" {
                    if kind == "ice-candidate" && !relay_candidate_only(data.get("candidate")) {
                        return;
                    }
                    if (kind == "offer" || kind == "answer") && data.get("description").map(|d| !d.is_null()).unwrap_or(false) {
                        let d = relay_description_only(&data["description"]);
                        data["description"] = d;
                    }
                }
                hub.send(&target, "signal", json!({"from": cid, "type": kind, "data": data}));
            }
            "presence-update" => {
                let Some(rid) = room_id else { return };
                if let Some(c) = hub.clients.get_mut(cid) {
                    if let Some(b) = payload.get("muted").and_then(Value::as_bool) {
                        c.muted = b;
                    }
                    if let Some(b) = payload.get("deafened").and_then(Value::as_bool) {
                        c.deafened = b;
                    }
                    if let Some(b) = payload.get("screenSharing").and_then(Value::as_bool) {
                        c.screen_sharing = b;
                    }
                    if let Some(b) = payload.get("camera").and_then(Value::as_bool) {
                        c.camera = b;
                    }
                    if let Some(b) = payload.get("speaking").and_then(Value::as_bool) {
                        c.speaking = b;
                    }
                    if let Some(list) = payload.get("watching").and_then(Value::as_array) {
                        let mut ids: Vec<String> = list.iter().filter_map(Value::as_str).map(|v| take_chars(v.trim(), 32)).filter(|v| !v.is_empty()).collect();
                        ids.sort();
                        ids.dedup();
                        ids.truncate(12);
                        c.watching = ids;
                    }
                    if c.server_muted {
                        c.speaking = false;
                    }
                }
                self.emit_room_state(hub, &rid, false);
            }
            "profile-update" => {
                if let Some(c) = hub.clients.get_mut(cid) {
                    let dn = s(payload.get("displayName"));
                    c.display_name = Some(normalize_display_name(if dn.is_empty() { c.display_name.as_deref().unwrap_or("") } else { &dn }));
                    let av = s(payload.get("avatarId"));
                    c.avatar_id = normalize_avatar_id(if av.is_empty() { &c.avatar_id } else { &av });
                    let ad = s(payload.get("avatarData"));
                    c.avatar_data = if c.avatar_id == "custom" { normalize_avatar_data(if ad.is_empty() { &c.avatar_data } else { &ad }) } else { String::new() };
                    let pk = s(payload.get("profileKey"));
                    c.profile_key = normalize_profile_key(if pk.is_empty() { &c.profile_key } else { &pk });
                    if let Some(b) = payload.get("banner").and_then(Value::as_str) {
                        c.banner = normalize_banner(b);
                    }
                }
                if let Some(rid) = room_id {
                    self.emit_room_state(hub, &rid, false);
                }
            }
            "rename-room" => self.room_command(hub, cid, &json!({"action": "rename", "name": payload.get("name")})),
            "room-command" => self.room_command(hub, cid, &payload),
            "chat-message" => {
                let Some(rid) = room_id else { return };
                let text = normalize_chat_text(&s(payload.get("text")));
                if text.is_empty() {
                    return;
                }
                let c = &hub.clients[cid];
                let entry = json!({"id": new_message_id(), "senderId": cid, "senderName": c.display_name, "senderAvatar": c.avatar_id, "text": text, "createdAt": now_ms(), "system": false, "kind": "message"});
                self.append_chat(hub, &rid, entry);
            }
            "chat-typing" => {
                let Some(rid) = room_id else { return };
                let typing = truthy(payload.get("typing"));
                let name = hub.clients[cid].display_name.clone();
                for m in hub.members(&rid) {
                    if m != cid {
                        hub.send(&m, "chat-typing", json!({"peerId": cid, "name": name, "typing": typing}));
                    }
                }
            }
            _ => {}
        }
    }

    fn connect(&self, tx: UnboundedSender<Message>) -> String {
        let id = new_client_id();
        let mut hub = self.hub.lock().unwrap();
        hub.clients.insert(
            id.clone(),
            Client { id: id.clone(), tx, room_id: None, display_name: None, avatar_id: "initials".into(), avatar_data: String::new(), banner: String::new(), profile_key: String::new(), connected_at: now_ms(), muted: false, deafened: false, screen_sharing: false, camera: false, speaking: false, server_muted: false, watching: vec![], host_media: false },
        );
        hub.send(&id, "hello", json!({"id": id}));
        hub.send(&id, "rooms-updated", hub.public_rooms(self.room_limit));
        id
    }

    fn disconnect(self: &Arc<Self>, cid: &str) {
        let mut hub = self.hub.lock().unwrap();
        if !hub.clients.contains_key(cid) {
            return;
        }
        self.leave_current_room(&mut hub, cid, false, "left");
        hub.clients.remove(cid);
        hub.broadcast("rooms-updated", hub.public_rooms(self.room_limit));
    }
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

fn json_response(status: StatusCode, body: Value) -> Response {
    let mut res = (status, body.to_string()).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    res
}

fn requested_host(headers: &HeaderMap) -> String {
    let h = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    if let Some(rest) = h.strip_prefix('[') {
        rest.split(']').next().unwrap_or("").to_string()
    } else {
        h.split(':').next().unwrap_or("").to_string()
    }
}

async fn config_handler(State(srv): State<Arc<SignallingServer>>, headers: HeaderMap) -> Response {
    let host = requested_host(&headers);
    let (turn, stun) = srv.cfg.ice.as_ref().map(|f| f(&host)).unwrap_or_default();
    let turn_available = turn.iter().any(|s| {
        let urls = match s.get("urls") {
            Some(Value::Array(a)) => a.clone(),
            Some(v) => vec![v.clone()],
            None => vec![],
        };
        urls.iter().any(|u| u.as_str().map(|u| u.to_lowercase().starts_with("turn:") || u.to_lowercase().starts_with("turns:")).unwrap_or(false))
    });
    let updates = srv.update_file("manifest.json").is_some() && srv.update_file("client-update.zip").is_some();
    json_response(
        StatusCode::OK,
        json!({
            "iceServers": turn, "p2pIceServers": stun, "iceTransportPolicy": "all", "relayRequired": false, "turnAvailable": turn_available,
            "mediaRoute": if turn.is_empty() { "p2p" } else { "hybrid" }, "updateOnly": srv.cfg.update_only, "legacyUpdateCompatible": true,
            "roomMediaModeSwitch": false, "defaultRoomMediaMode": srv.cfg.default_media_mode, "turnCredentialExpiresAt": null, "maxRoomSize": srv.room_limit,
            "signalPort": srv.cfg.port, "updatesAvailable": updates, "updateVersion": srv.update_version(), "updateManifest": "/update/manifest.json",
            "defaultRooms": srv.persistent_names, "server": "pulsewire-rust",
            "sfu": srv.cfg.sfu.is_some(), "mediaSfu": srv.cfg.sfu.is_some(), "mediaStore": true, "sfuPorts": srv.cfg.sfu.as_ref().map(|s| { let (a, b) = s.port_range(); format!("{a}-{b}") })
        }),
    )
}

/// `POST /media`: raw image bytes (sent as text/plain so browsers skip the
/// CORS preflight) -> `{"id": "<16 hex>"}`.
async fn media_upload_handler(State(srv): State<Arc<SignallingServer>>, body: axum::body::Bytes) -> Response {
    match srv.media.put(body.to_vec()) {
        Ok(id) => json_response(StatusCode::OK, json!({"ok": true, "id": id})),
        Err(e) => json_response(StatusCode::BAD_REQUEST, json!({"ok": false, "error": e})),
    }
}

async fn media_get_handler(State(srv): State<Arc<SignallingServer>>, Path(id): Path<String>) -> Response {
    let Some((mime, bytes)) = srv.media.get(&id) else {
        let mut res = (StatusCode::NOT_FOUND, "no such media").into_response();
        res.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return res;
    };
    let mut res = bytes.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    res
}

async fn health_handler(State(srv): State<Arc<SignallingServer>>) -> Response {
    let hybrid = srv.cfg.ice.as_ref().map(|f| !f("").0.is_empty()).unwrap_or(false);
    let (clients, rooms) = {
        let hub = srv.hub.lock().unwrap();
        (hub.clients.len(), hub.rooms.len())
    };
    json_response(
        StatusCode::OK,
        json!({"ok": true, "service": "pulsewire-host", "implementation": "rust", "version": env!("CARGO_PKG_VERSION"), "mediaRoute": if hybrid { "hybrid" } else { "p2p" }, "relayRequired": false, "clients": clients, "rooms": rooms,
               "updatesAvailable": srv.update_file("manifest.json").is_some() && srv.update_file("client-update.zip").is_some(), "updateVersion": srv.update_version()}),
    )
}

async fn manifest_handler(State(srv): State<Arc<SignallingServer>>) -> Response {
    match srv.update_file("manifest.json").and_then(|f| std::fs::read(f).ok()) {
        Some(bytes) => {
            let mut res = bytes.into_response();
            let h = res.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
            res
        }
        None => json_response(StatusCode::NOT_FOUND, json!({"available": false})),
    }
}

async fn package_handler(State(srv): State<Arc<SignallingServer>>) -> Response {
    let Some(file) = srv.update_file("client-update.zip") else { return (StatusCode::NOT_FOUND, "Update not found").into_response() };
    let Ok(f) = tokio::fs::File::open(&file).await else { return (StatusCode::NOT_FOUND, "Update not found").into_response() };
    let len = f.metadata().await.map(|m| m.len()).unwrap_or(0);
    let body = axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(f));
    let mut res = body.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    res
}

async fn ws_handler(State(srv): State<Arc<SignallingServer>>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(1 << 20).max_frame_size(1 << 20).on_upgrade(move |socket| client_loop(srv, socket))
}

async fn client_loop(srv: Arc<SignallingServer>, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = unbounded_channel::<Message>();
    let cid = srv.connect(tx);
    let shutdown = srv.shutdown.clone();
    let writer = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            if sink.send(m).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&text) {
                        srv.handle_event(&cid, v);
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            }
        }
    }
    srv.disconnect(&cid);
    writer.abort();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalisers() {
        assert_eq!(normalize_room_id(" ab-c!d_1 "), "AB-CD_1");
        assert_eq!(normalize_display_name("   "), "Безымянный пользователь");
        assert_eq!(normalize_display_name(" a   b "), "a b");
        assert_eq!(normalize_avatar_id(""), "initials");
        assert_eq!(normalize_media_mode("RELAY"), "relay");
        assert_eq!(persistent_room_id("Общая").len(), 17);
    }

    #[test]
    fn relay_filtering() {
        assert!(relay_candidate_only(Some(&json!({"candidate": "candidate:1 1 udp 1 1.2.3.4 5 typ relay raddr 0"}))));
        assert!(!relay_candidate_only(Some(&json!("candidate:1 1 udp 1 1.2.3.4 5 typ host"))));
        let d = relay_description_only(&json!({"type": "offer", "sdp": "v=0\r\na=candidate:1 typ host\r\na=candidate:2 typ relay\r\n"}));
        assert_eq!(d["sdp"], "v=0\r\na=candidate:2 typ relay\r\n");
    }

    #[test]
    fn password_roundtrip() {
        let mut r = Room::new("X".into(), "X".into(), false);
        r.set_password("secret");
        assert!(r.password_matches("secret"));
        assert!(!r.password_matches("nope"));
    }
}
