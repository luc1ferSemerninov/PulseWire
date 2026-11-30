//! `pulsewire-host` — run a PulseWire host without the desktop UI (VPS, home server, Radmin box).

use clap::Parser;
use pulsewire_core::host::{HostOptions, LocalHost};
use pulsewire_core::turn::TurnOptions;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Parser, Debug)]
#[command(name = "pulsewire-host", version, about = "PulseWire host: signalling, rooms, chat, screen-share SFU and embedded TURN")]
struct Args {
    /// Address to bind the signalling server to.
    #[arg(long, default_value = "0.0.0.0", env = "PULSEWIRE_BIND")]
    bind: IpAddr,
    /// Signalling (HTTP + WebSocket) port.
    #[arg(long, default_value_t = 38475, env = "PULSEWIRE_PORT")]
    port: u16,
    /// Maximum participants per room (2..12).
    #[arg(long, default_value_t = 8)]
    max_room_size: usize,
    /// Persistent rooms, separated by `|`.
    #[arg(long, default_value = "Общая|Игровая|AFK")]
    rooms: String,
    /// Disable the embedded TURN relay (pure P2P host).
    #[arg(long)]
    no_turn: bool,
    /// TURN listening port (UDP).
    #[arg(long, default_value_t = 3478)]
    turn_port: u16,
    #[arg(long, default_value_t = 49160)]
    relay_min_port: u16,
    #[arg(long, default_value_t = 49200)]
    relay_max_port: u16,
    /// IPv4 addresses to bind TURN on (comma separated). Default: every active interface.
    #[arg(long, value_delimiter = ',')]
    turn_bind: Vec<Ipv4Addr>,
    /// Public IP to advertise in relay candidates (when the host sits behind NAT).
    #[arg(long, env = "PULSEWIRE_EXTERNAL_IP")]
    external_ip: Option<IpAddr>,
    /// Directory with `manifest.json` + `client-update.zip` to distribute client updates.
    #[arg(long, env = "PULSEWIRE_UPDATE_DIR")]
    update_dir: Option<PathBuf>,
    /// Password for the OWNER takeover command.
    #[arg(long, env = "PULSEWIRE_OWNER_TAKEOVER_PASSWORD")]
    owner_password: Option<String>,
    /// First UDP port of the screen-share SFU range (100 ports; streamer -> host -> viewers). 0 disables it.
    #[arg(long, default_value_t = pulsewire_core::sfu::DEFAULT_SFU_PORT)]
    sfu_port: u16,
    /// Route of new rooms: relay (all voice and video through this host), auto (P2P + TURN fallback) or p2p.
    #[arg(long, default_value = "relay", value_parser = ["relay", "auto", "p2p"])]
    media_mode: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,turn=warn,webrtc_util=warn".into())).init();
    let args = Args::parse();
    let update_dir = args.update_dir.clone().or_else(|| {
        let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
        ["update", "server-update"].iter().map(|d| exe_dir.join(d)).find(|d| d.join("manifest.json").is_file())
    });
    let opts = HostOptions {
        bind: args.bind,
        signal_port: args.port,
        max_room_size: args.max_room_size,
        default_rooms: args.rooms.split('|').map(str::to_string).collect(),
        enable_turn: !args.no_turn,
        turn: TurnOptions { port: args.turn_port, relay_min_port: args.relay_min_port, relay_max_port: args.relay_max_port, external_ip: args.external_ip, ..Default::default() },
        turn_bind: args.turn_bind,
        update_dir: update_dir.map(|d| Arc::new(move || Some(d.clone())) as _),
        owner_takeover_password: args.owner_password,
        sfu_port: args.sfu_port,
        default_media_mode: match args.media_mode.as_str() { "auto" => "auto", "p2p" => "p2p", _ => "relay" },
    };
    let host = LocalHost::new(opts);
    let status = host.start().await.map_err(anyhow::Error::msg)?;
    println!("PulseWire host {} is up", pulsewire_core::VERSION);
    if let Some(list) = status["shareAddresses"].as_array() {
        for a in list {
            println!("  connect: {}", a.as_str().unwrap_or_default());
        }
    }
    println!("  mode: {}  turn: {}", status["mode"].as_str().unwrap_or("?"), status["turnAddresses"]);
    if !status["turnError"].as_str().unwrap_or("").is_empty() {
        println!("  turn error: {}", status["turnError"].as_str().unwrap_or(""));
    }
    tokio::signal::ctrl_c().await?;
    println!("stopping…");
    host.stop().await;
    Ok(())
}
