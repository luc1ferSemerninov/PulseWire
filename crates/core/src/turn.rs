//! Embedded TURN relay (replaces the `turn-server` npm runtime).
//!
//! One UDP listener per active IPv4 interface on port 3478, relay ports
//! 49160-49200, long-term credentials generated randomly on every start and
//! handed to clients through the host's `/config`. Each listener must pass a
//! real Allocate self-test before it is advertised.

use crate::util::{base64url, random_bytes};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::UdpSocket;
use turn::auth::{generate_auth_key, AuthHandler};
use turn::client::{Client, ClientConfig};
use turn::relay::relay_range::RelayAddressGeneratorRanges;
use turn::server::config::{ConnConfig, ServerConfig};
use turn::server::Server;
use webrtc_util::vnet::net::Net;

#[derive(Clone, Debug)]
pub struct TurnOptions {
    pub port: u16,
    pub relay_min_port: u16,
    pub relay_max_port: u16,
    pub realm: String,
    /// Optional public address to advertise instead of the bind address (e.g. behind NAT on a VPS).
    pub external_ip: Option<IpAddr>,
}

impl Default for TurnOptions {
    fn default() -> Self {
        Self { port: 3478, relay_min_port: 49160, relay_max_port: 49200, realm: "pulsewire.local".into(), external_ip: None }
    }
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnState {
    pub running: bool,
    pub username: String,
    pub credential: String,
    pub addresses: Vec<String>,
    pub error: String,
    pub verified: bool,
}

struct StaticAuth {
    keys: HashMap<String, Vec<u8>>,
}
impl AuthHandler for StaticAuth {
    fn auth_handle(&self, username: &str, _realm: &str, _src: SocketAddr) -> Result<Vec<u8>, turn::Error> {
        self.keys.get(username).cloned().ok_or(turn::Error::ErrNoSuchUser)
    }
}

struct Instance {
    server: Server,
    advertised: IpAddr,
}

#[derive(Default)]
pub struct EmbeddedTurn {
    opts: TurnOptions,
    instances: tokio::sync::Mutex<Vec<Instance>>,
    state: Mutex<TurnState>,
}

impl EmbeddedTurn {
    pub fn new(opts: TurnOptions) -> Arc<Self> {
        Arc::new(Self { opts, instances: Default::default(), state: Default::default() })
    }

    pub fn state(&self) -> TurnState {
        self.state.lock().unwrap().clone()
    }

    pub async fn stop(&self) -> TurnState {
        let old: Vec<Instance> = std::mem::take(&mut *self.instances.lock().await);
        for inst in old {
            let _ = tokio::time::timeout(Duration::from_millis(1500), inst.server.close()).await;
        }
        *self.state.lock().unwrap() = TurnState::default();
        TurnState::default()
    }

    async fn start_one(&self, bind: Ipv4Addr, username: &str, credential: &str) -> anyhow::Result<Instance> {
        let advertised = self.opts.external_ip.unwrap_or(IpAddr::V4(bind));
        let conn = Arc::new(crate::net::media_udp_socket(SocketAddr::new(IpAddr::V4(bind), self.opts.port))?);
        let mut keys = HashMap::new();
        keys.insert(username.to_string(), generate_auth_key(username, &self.opts.realm, credential));
        let server = Server::new(ServerConfig {
            conn_configs: vec![ConnConfig {
                conn,
                relay_addr_generator: Box::new(RelayAddressGeneratorRanges {
                    relay_address: advertised,
                    min_port: self.opts.relay_min_port,
                    max_port: self.opts.relay_max_port,
                    max_retries: 40,
                    address: bind.to_string(),
                    net: Arc::new(Net::new(None)),
                }),
            }],
            realm: self.opts.realm.clone(),
            auth_handler: Arc::new(StaticAuth { keys }),
            channel_bind_timeout: Duration::from_secs(0),
            alloc_close_notify: None,
        })
        .await?;
        if let Err(e) = probe_allocation(bind, self.opts.port, username, credential, &self.opts.realm).await {
            let _ = server.close().await;
            anyhow::bail!("TURN {bind}:{} слушает порт, но не проходит Allocate self-test: {e}", self.opts.port);
        }
        Ok(Instance { server, advertised })
    }

    pub async fn start(&self, bind_addresses: &[Ipv4Addr]) -> TurnState {
        if self.state.lock().unwrap().running && !self.instances.lock().await.is_empty() {
            return self.state();
        }
        self.stop().await;
        let mut binds: Vec<Ipv4Addr> = Vec::new();
        for a in bind_addresses {
            if !binds.contains(a) {
                binds.push(*a);
            }
        }
        binds.truncate(8);
        if binds.is_empty() {
            binds.push(Ipv4Addr::LOCALHOST);
        }
        let username = format!("pw-{}", hex::encode(random_bytes(6)));
        let credential = base64url(&random_bytes(24));
        let mut failures = Vec::new();
        let mut started = Vec::new();
        for bind in binds {
            match self.start_one(bind, &username, &credential).await {
                Ok(inst) => {
                    tracing::info!("[PulseWire] TURN {bind}:{} verified (udp){}", self.opts.port, if inst.advertised != IpAddr::V4(bind) { format!(" -> advertises {}", inst.advertised) } else { String::new() });
                    started.push(inst);
                }
                Err(e) => failures.push(format!("{bind}: {e}")),
            }
        }
        let state = if started.is_empty() {
            TurnState { error: if failures.is_empty() { "TURN self-test failed".into() } else { failures.join("; ") }, ..Default::default() }
        } else {
            let mut addresses: Vec<String> = Vec::new();
            for i in &started {
                let a = i.advertised.to_string();
                if !addresses.contains(&a) {
                    addresses.push(a);
                }
            }
            TurnState { running: true, username, credential, addresses, error: failures.join("; "), verified: true }
        };
        *self.instances.lock().await = started;
        *self.state.lock().unwrap() = state.clone();
        state
    }

    fn ordered_addresses(&self, requested_host: &str) -> (TurnState, Vec<String>) {
        let st = self.state();
        let mut list = st.addresses.clone();
        list.sort_by_key(|a| a != requested_host);
        (st, list)
    }

    /// `iceServers` (TURN) entries for a client that reached us via `requested_host`.
    pub fn ice_servers(&self, requested_host: &str) -> Vec<Value> {
        let (st, list) = self.ordered_addresses(requested_host);
        if !st.running {
            return vec![];
        }
        list.iter().map(|a| json!({"urls": [format!("turn:{a}:{}?transport=udp", self.opts.port)], "username": st.username, "credential": st.credential})).collect()
    }

    /// Private STUN entries (no public STUN/DNS dependency).
    pub fn stun_servers(&self, requested_host: &str) -> Vec<Value> {
        let (st, list) = self.ordered_addresses(requested_host);
        if !st.running || list.is_empty() {
            return vec![];
        }
        vec![json!({"urls": list.iter().map(|a| format!("stun:{a}:{}", self.opts.port)).collect::<Vec<_>>()})]
    }

    pub fn port(&self) -> u16 {
        self.opts.port
    }
    pub fn options(&self) -> &TurnOptions {
        &self.opts
    }
}

async fn probe_allocation(bind: Ipv4Addr, port: u16, username: &str, credential: &str, realm: &str) -> anyhow::Result<()> {
    let conn = UdpSocket::bind(SocketAddr::new(IpAddr::V4(bind), 0)).await.or_else(|_| std::net::UdpSocket::bind("0.0.0.0:0").and_then(UdpSocket::from_std))?;
    let target = SocketAddr::new(IpAddr::V4(bind), port).to_string();
    let client = Client::new(ClientConfig {
        stun_serv_addr: target.clone(),
        turn_serv_addr: target,
        username: username.into(),
        password: credential.into(),
        realm: realm.into(),
        software: String::new(),
        rto_in_ms: 350,
        conn: Arc::new(conn),
        vnet: None,
    })
    .await?;
    client.listen().await?;
    let result = tokio::time::timeout(Duration::from_millis(4500), client.allocate()).await;
    let _ = client.close().await;
    match result {
        Ok(Ok(_relay)) => Ok(()),
        Ok(Err(e)) => Err(anyhow::anyhow!("allocate failed: {e}")),
        Err(_) => Err(anyhow::anyhow!("UDP allocation timeout")),
    }
}
