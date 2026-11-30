//! "Стать хостом": signalling + embedded TURN started together, with the same
//! status object the Electron main process returned to the UI.

use crate::net::local_ipv4_addresses;
use crate::sfu::{Sfu, DEFAULT_SFU_PORT};
use crate::signalling::{IceProvider, SignallingConfig, SignallingServer, UpdateDirProvider};
use crate::turn::{EmbeddedTurn, TurnOptions};
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Clone)]
pub struct HostOptions {
    pub bind: IpAddr,
    pub signal_port: u16,
    pub max_room_size: usize,
    pub default_rooms: Vec<String>,
    pub enable_turn: bool,
    pub turn: TurnOptions,
    /// Explicit TURN bind addresses; empty = all active IPv4 interfaces.
    pub turn_bind: Vec<Ipv4Addr>,
    pub update_dir: Option<UpdateDirProvider>,
    pub owner_takeover_password: Option<String>,
    /// Screen-share SFU on one UDP port (0 = disabled).
    pub sfu_port: u16,
    /// Route new rooms start with: "relay" | "auto" | "p2p".
    pub default_media_mode: &'static str,
}

impl Default for HostOptions {
    fn default() -> Self {
        let d = SignallingConfig::default();
        Self {
            bind: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            signal_port: d.port,
            max_room_size: d.max_room_size,
            default_rooms: d.default_rooms,
            enable_turn: true,
            turn: TurnOptions::default(),
            turn_bind: vec![],
            update_dir: None,
            owner_takeover_password: None,
            sfu_port: DEFAULT_SFU_PORT,
            default_media_mode: "relay",
        }
    }
}

pub struct LocalHost {
    opts: HostOptions,
    turn: Arc<EmbeddedTurn>,
    server: Mutex<Option<Arc<SignallingServer>>>,
    sfu: Mutex<Option<Arc<Sfu>>>,
    start_lock: tokio::sync::Mutex<()>,
}

/// Is a PulseWire host (any implementation) already answering on 127.0.0.1:port?
pub async fn probe_existing_host(port: u16) -> bool {
    let attempt = async {
        let mut stream = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.ok()?;
        stream.write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await.ok()?;
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.ok()?;
        let text = String::from_utf8_lossy(&buf);
        let body = text.split("\r\n\r\n").nth(1)?;
        let v: Value = serde_json::from_str(body).ok()?;
        Some(v.get("ok") == Some(&Value::Bool(true)) && v.get("service").and_then(Value::as_str) == Some("pulsewire-host"))
    };
    tokio::time::timeout(Duration::from_millis(900), attempt).await.ok().flatten().unwrap_or(false)
}

impl LocalHost {
    pub fn new(opts: HostOptions) -> Arc<Self> {
        let turn = EmbeddedTurn::new(opts.turn.clone());
        Arc::new(Self { opts, turn, server: Mutex::new(None), sfu: Mutex::new(None), start_lock: tokio::sync::Mutex::new(()) })
    }

    pub fn managed_running(&self) -> bool {
        self.server.lock().unwrap().as_ref().map(|s| s.is_started()).unwrap_or(false)
    }
    pub fn turn_running(&self) -> bool {
        self.turn.state().running
    }
    pub fn signal_port(&self) -> u16 {
        self.opts.signal_port
    }
    pub fn turn_port(&self) -> u16 {
        self.opts.turn.port
    }

    pub fn status(&self, existing: bool) -> Value {
        let managed = self.managed_running();
        let addresses: Vec<String> = local_ipv4_addresses().iter().map(|a| a.to_string()).collect();
        let ts = self.turn.state();
        let managed_turn = managed && ts.running && ts.verified;
        let port = self.opts.signal_port;
        json!({
            "ok": true, "running": managed || existing, "managed": managed, "existing": existing && !managed, "port": port,
            "endpoint": format!("127.0.0.1:{port}"), "addresses": addresses,
            "shareAddresses": addresses.iter().map(|a| format!("{a}:{port}")).collect::<Vec<_>>(),
            "mode": if managed_turn { "hybrid" } else { "p2p" }, "turnRunning": managed_turn, "turnPort": self.opts.turn.port,
            "turnRelayMinPort": self.opts.turn.relay_min_port, "turnRelayMaxPort": self.opts.turn.relay_max_port,
            "turnAddresses": if managed_turn { ts.addresses.iter().map(|a| format!("{a}:{}", self.opts.turn.port)).collect::<Vec<_>>() } else { vec![] },
            "turnError": if managed && !managed_turn { ts.error } else { String::new() },
            "sfu": self.sfu.lock().unwrap().as_ref().map(|s| s.port()),
            "implementation": "rust"
        })
    }

    pub async fn get_status(&self) -> Value {
        if self.managed_running() {
            return self.status(false);
        }
        let existing = probe_existing_host(self.opts.signal_port).await;
        self.status(existing)
    }

    pub async fn start(&self) -> Result<Value, String> {
        let _guard = self.start_lock.lock().await;
        if self.managed_running() {
            return Ok(self.status(false));
        }
        if probe_existing_host(self.opts.signal_port).await {
            return Ok(self.status(true));
        }
        let relay_ready = if self.opts.enable_turn {
            let binds = if self.opts.turn_bind.is_empty() { local_ipv4_addresses() } else { self.opts.turn_bind.clone() };
            let st = self.turn.start(&binds).await;
            if !st.running {
                tracing::warn!("[PulseWire] TURN unavailable, host stays in P2P mode: {}", st.error);
            }
            st.running
        } else {
            false
        };
        let ice: Option<IceProvider> = if relay_ready {
            let t = self.turn.clone();
            Some(Arc::new(move |host: &str| (t.ice_servers(host), t.stun_servers(host))))
        } else {
            None
        };
        let mut cfg = SignallingConfig { port: self.opts.signal_port, host: self.opts.bind, max_room_size: self.opts.max_room_size, default_rooms: self.opts.default_rooms.clone(), ice, update_dir: self.opts.update_dir.clone(), ..Default::default() };
        if let Some(p) = &self.opts.owner_takeover_password {
            cfg.owner_takeover_password = p.clone();
        }
        cfg.default_media_mode = self.opts.default_media_mode;
        if self.opts.sfu_port != 0 {
            let nat: Vec<IpAddr> = self.opts.turn.external_ip.into_iter().collect();
            match Sfu::new(self.opts.sfu_port, nat).await {
                Ok(sfu) => {
                    let (a, b) = sfu.port_range();
                    tracing::info!("[PulseWire] screen-share SFU on UDP {a}-{b}");
                    *self.sfu.lock().unwrap() = Some(sfu.clone());
                    cfg.sfu = Some(sfu);
                }
                Err(e) => tracing::warn!("[PulseWire] SFU unavailable, streams stay peer-to-peer: {e}"),
            }
        }
        let server = SignallingServer::new(cfg);
        match server.start().await {
            Ok(addr) => {
                tracing::info!("[PulseWire] host started on {addr} ({})", if relay_ready { "AUTO hybrid: P2P + TURN fallback" } else { "P2P fallback" });
                *self.server.lock().unwrap() = Some(server);
                Ok(self.status(false))
            }
            Err(e) => {
                self.turn.stop().await;
                if e.kind() == std::io::ErrorKind::AddrInUse {
                    if probe_existing_host(self.opts.signal_port).await {
                        return Ok(self.status(true));
                    }
                    return Err(format!("Не удалось запустить локальный Host: Порт {} уже занят другим приложением", self.opts.signal_port));
                }
                Err(format!("Не удалось запустить локальный Host: {e}"))
            }
        }
    }

    pub async fn stop(&self) {
        let server = self.server.lock().unwrap().take();
        if let Some(s) = server {
            s.stop();
        }
        let sfu = self.sfu.lock().unwrap().take();
        if let Some(sfu) = sfu {
            sfu.shutdown().await;
        }
        self.turn.stop().await;
    }
}
