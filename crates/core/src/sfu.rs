//! Screen-share SFU (Selective Forwarding Unit) built into the host.
//!
//! Without it every viewer pulled its own copy of a stream straight from the
//! streamer (mesh): 5 viewers = 5 × 8 Mbit/s of upload from one PC, usually over
//! Radmin VPN. With the SFU the streamer uploads ONE stream to the host and the
//! host forwards the already-encoded RTP packets to every viewer (no re-encoding,
//! so no extra CPU or quality loss). Lost packets are re-sent per viewer (NACK)
//! and keyframe requests (PLI/FIR) from viewers are passed back to the streamer.
//!
//! Each connection uses its own UDP port from a small range (default 49210–49309).
//! A single muxed port looked tidier, but webrtc-ice 0.13's UDP mux dropped most
//! packets at 1080p60 (measured: ~1/10 delivered); per-connection sockets deliver all.
//!
//! Protocol: rides on the existing `signal` event, so viewers need no changes.
//!   streamer -> "__sfu__": offer / ice-candidate / screen-stop  (channel "screen")
//!   viewer   -> streamer : screen-subscribe / answer / ice-candidate / screen-unsubscribe
//!     are intercepted when that streamer publishes through the SFU; the host
//!     answers *as the streamer* (`from` = streamer id) with an offer that carries
//!     `sfu: true`. Streamers that do not publish to the SFU keep working peer-to-peer.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use webrtc::api::interceptor_registry::{configure_nack, configure_rtcp_reports};
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::{APIBuilder, API};
use webrtc::ice::udp_network::{EphemeralUDP, UDPNetwork};
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_candidate_type::RTCIceCandidateType;
use webrtc::interceptor::registry::Registry;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtcp::payload_feedbacks::receiver_estimated_maximum_bitrate::ReceiverEstimatedMaximumBitrate;
use webrtc::rtp_transceiver::rtp_codec::RTPCodecType;
use webrtc::track::track_local::track_local_static_rtp::TrackLocalStaticRTP;
use webrtc::track::track_local::{TrackLocal, TrackLocalWriter};

pub const SFU_PEER_ID: &str = "__sfu__";
/// First UDP port of the SFU range; every connection gets its own port in
/// `DEFAULT_SFU_PORT ..= DEFAULT_SFU_PORT + SFU_PORT_SPAN - 1`.
pub const DEFAULT_SFU_PORT: u16 = 49210;
pub const SFU_PORT_SPAN: u16 = 100;
/// REMB sent to the streamer when its offer carries no `maxBitrateKbps`.
const DEFAULT_REMB_BPS: f32 = 10_000_000.0;

/// Delivers `signal` events to a client: `(to, from, type, data)`.
pub type SignalOut = Arc<dyn Fn(&str, &str, &str, Value) + Send + Sync>;

struct Forwarded {
    local: Arc<TrackLocalStaticRTP>,
    kind: RTPCodecType,
}

struct Publication {
    session_id: String,
    pc: Arc<RTCPeerConnection>,
    tracks: Vec<Forwarded>,
    video_ssrc: Option<u32>,
    pending_ice: Vec<RTCIceCandidateInit>,
    remote_set: bool,
    last_pli: Option<Instant>,
    /// Bitrate ceiling announced to the streamer (REMB), from the stream settings.
    remb_bps: f32,
}

struct Subscription {
    publisher: String,
    session_id: String,
    pc: Arc<RTCPeerConnection>,
    pending_ice: Vec<RTCIceCandidateInit>,
    remote_set: bool,
    track_count: usize,
}

#[derive(Default)]
struct State {
    pubs: HashMap<String, Publication>,
    /// key: (publisher, viewer)
    subs: HashMap<(String, String), Subscription>,
}

pub struct Sfu {
    api: API,
    out: Mutex<Option<SignalOut>>,
    state: Mutex<State>,
    /// One ordered job queue per connection, so ICE never overtakes its offer/answer.
    queues: Mutex<HashMap<String, UnboundedSender<Job>>>,
    port: u16,
    /// Room voice + camera ("media"): one connection per client, see `media_*`.
    media: Mutex<HashMap<String, MediaConn>>,
}

fn s(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").to_string()
}

fn candidate_init(v: &Value) -> Option<RTCIceCandidateInit> {
    let c = v.get("candidate")?;
    let (candidate, mid, idx) = match c {
        Value::String(t) => (t.clone(), None, None),
        o => (o.get("candidate").and_then(Value::as_str)?.to_string(), o.get("sdpMid").and_then(Value::as_str).map(str::to_string), o.get("sdpMLineIndex").and_then(Value::as_u64).map(|n| n as u16)),
    };
    if candidate.is_empty() {
        return None;
    }
    Some(RTCIceCandidateInit { candidate, sdp_mid: mid, sdp_mline_index: idx, username_fragment: None })
}

impl Sfu {
    /// Prepares the SFU; connections take UDP ports from `first_port ..= first_port + SFU_PORT_SPAN - 1`.
    pub async fn new(first_port: u16, nat_ips: Vec<IpAddr>) -> anyhow::Result<Arc<Self>> {
        let last_port = first_port.saturating_add(SFU_PORT_SPAN - 1);
        // Fail early (and fall back to peer-to-peer streams) if the range is unusable.
        let probe = std::net::UdpSocket::bind(("0.0.0.0", first_port))?;
        drop(probe);
        let port = first_port;

        let mut media = MediaEngine::default();
        media.register_default_codecs()?;
        // NACK (per-viewer retransmission from the host's buffer) + RTCP reports.
        // No transport-cc on purpose: the streamer's browser then sizes its bitrate
        // from the REMB the host sends (see `spawn_remb`), which is stable and fast.
        let mut registry = Registry::new();
        registry = configure_nack(registry, &mut media);
        registry = configure_rtcp_reports(registry);
        let mut se = SettingEngine::default();
        se.set_udp_network(UDPNetwork::Ephemeral(EphemeralUDP::new(first_port, last_port)?));
        se.set_include_loopback_candidate(true);
        se.set_ice_timeouts(Some(Duration::from_secs(6)), Some(Duration::from_secs(15)), Some(Duration::from_secs(2)));
        if !nat_ips.is_empty() {
            se.set_nat_1to1_ips(nat_ips.iter().map(|ip| ip.to_string()).collect(), RTCIceCandidateType::Host);
        }
        let api = APIBuilder::new().with_media_engine(media).with_interceptor_registry(registry).with_setting_engine(se).build();
        Ok(Arc::new(Sfu { api, out: Mutex::new(None), state: Mutex::new(State::default()), queues: Mutex::new(HashMap::new()), port, media: Mutex::new(HashMap::new()) }))
    }

    /// First port of the UDP range.
    pub fn port(&self) -> u16 {
        self.port
    }
    pub fn port_range(&self) -> (u16, u16) {
        (self.port, self.port.saturating_add(SFU_PORT_SPAN - 1))
    }

    pub fn set_output(&self, out: SignalOut) {
        *self.out.lock().unwrap() = Some(out);
    }

    fn send(&self, to: &str, from: &str, kind: &str, data: Value) {
        let out = self.out.lock().unwrap().clone();
        if let Some(out) = out {
            out(to, from, kind, data);
        }
    }

    fn enqueue(self: &Arc<Self>, key: String, job: Job) {
        let mut queues = self.queues.lock().unwrap();
        let tx = queues.entry(key).or_insert_with(|| {
            let (tx, mut rx) = unbounded_channel::<Job>();
            let me = Arc::downgrade(self);
            tokio::spawn(async move {
                while let Some(job) = rx.recv().await {
                    let Some(sfu) = me.upgrade() else { break };
                    // One stuck WebRTC call must never block this connection forever.
                    if tokio::time::timeout(Duration::from_secs(20), sfu.run(job)).await.is_err() {
                        tracing::warn!("SFU: job timed out");
                    }
                }
            });
            tx
        });
        let _ = tx.send(job);
    }

    async fn run(self: &Arc<Self>, job: Job) {
        match job {
            Job::Publisher { publisher, kind, data } => self.from_publisher(&publisher, &kind, &data).await,
            Job::Viewer { publisher, viewer, kind, data } => self.from_viewer(&publisher, &viewer, &kind, &data).await,
            Job::AddTrack { publisher, viewer, track } => self.add_track_to_viewer(&publisher, &viewer, track).await,
            Job::Media { client, room, kind, data } => self.media_job(&client, &room, &kind, &data).await,
            Job::MediaAdd { client, publisher, track } => self.media_add_track(&client, &publisher, track).await,
            Job::MediaRemove { client, publisher } => self.media_remove_tracks(&client, &publisher).await,
        }
    }

    pub fn is_publishing(&self, publisher: &str) -> bool {
        self.state.lock().unwrap().pubs.contains_key(publisher)
    }

    fn has_subscription(&self, publisher: &str, viewer: &str) -> bool {
        self.state.lock().unwrap().subs.contains_key(&(publisher.to_string(), viewer.to_string()))
    }

    /// Called by the signalling hub for every `signal` (synchronously, under the hub
    /// lock). Returns true when the SFU consumed the message; all real work is spawned.
    pub fn route(self: &Arc<Self>, from: &str, target: &str, kind: &str, data: &Value) -> bool {
        if data.get("channel").and_then(Value::as_str) != Some("screen") {
            return false;
        }
        let (from, target, kind, data) = (from.to_string(), target.to_string(), kind.to_string(), data.clone());
        if target == SFU_PEER_ID {
            self.enqueue(format!("pub:{from}"), Job::Publisher { publisher: from, kind, data });
            return true;
        }
        let intercept = match kind.as_str() {
            "screen-subscribe" => self.is_publishing(&target),
            "screen-unsubscribe" | "answer" | "ice-candidate" => self.has_subscription(&target, &from),
            _ => false,
        };
        if intercept {
            self.enqueue(format!("sub:{target}:{from}"), Job::Viewer { publisher: target, viewer: from, kind, data });
        }
        intercept
    }

    /// A client left the room or disconnected.
    pub fn client_left(self: &Arc<Self>, cid: &str) {
        let me = self.clone();
        let cid = cid.to_string();
        self.media_leave(&cid);
        tokio::spawn(async move {
            me.stop_publication(&cid, true).await;
            let mine: Vec<(String, String)> = me.state.lock().unwrap().subs.keys().filter(|(_, v)| v == &cid).cloned().collect();
            for (p, v) in mine {
                me.close_subscription(&p, &v).await;
            }
        });
    }

    // -------------------------------------------------------------------------
    // Publisher side
    // -------------------------------------------------------------------------

    async fn from_publisher(self: &Arc<Self>, publisher: &str, kind: &str, data: &Value) {
        let session_id = s(data.get("sessionId"));
        match kind {
            "offer" => {
                if let Err(e) = self.publisher_offer(publisher, &session_id, data).await {
                    tracing::warn!("SFU publish from {publisher} failed: {e}");
                    self.stop_publication(publisher, true).await;
                    self.send(publisher, SFU_PEER_ID, "screen-stop", json!({"channel": "screen", "sessionId": session_id, "sfuError": e.to_string()}));
                }
            }
            "ice-candidate" => {
                let Some(init) = candidate_init(data) else { return };
                let pc = {
                    let mut st = self.state.lock().unwrap();
                    match st.pubs.get_mut(publisher) {
                        Some(p) if p.session_id == session_id => {
                            if p.remote_set {
                                Some(p.pc.clone())
                            } else {
                                p.pending_ice.push(init.clone());
                                None
                            }
                        }
                        _ => None,
                    }
                };
                if let Some(pc) = pc {
                    let _ = pc.add_ice_candidate(init).await;
                }
            }
            "screen-stop" => self.stop_publication(publisher, true).await,
            _ => {}
        }
    }

    async fn publisher_offer(self: &Arc<Self>, publisher: &str, session_id: &str, data: &Value) -> anyhow::Result<()> {
        let sdp = data.get("description").and_then(|d| d.get("sdp")).and_then(Value::as_str).unwrap_or("").to_string();
        if sdp.is_empty() || session_id.is_empty() {
            anyhow::bail!("empty offer");
        }
        let existing = {
            let st = self.state.lock().unwrap();
            st.pubs.get(publisher).filter(|p| p.session_id == session_id).map(|p| p.pc.clone())
        };
        let pc = match existing {
            Some(pc) => pc,
            None => {
                self.stop_publication(publisher, true).await;
                let pc = Arc::new(self.api.new_peer_connection(RTCConfiguration::default()).await?);
                self.wire_publisher(publisher, session_id, &pc);
                self.state.lock().unwrap().pubs.insert(
                    publisher.to_string(),
                    Publication { session_id: session_id.to_string(), pc: pc.clone(), tracks: vec![], video_ssrc: None, pending_ice: vec![], remote_set: false, last_pli: None, remb_bps: DEFAULT_REMB_BPS },
                );
                pc
            }
        };
        // The streamer's chosen bitrate (+30 % headroom) becomes the REMB ceiling, so
        // its browser does not flood the host with bandwidth probes.
        if let Some(kbps) = data.get("maxBitrateKbps").and_then(Value::as_f64).filter(|k| *k >= 300.0 && *k <= 60_000.0) {
            if let Some(p) = self.state.lock().unwrap().pubs.get_mut(publisher) {
                p.remb_bps = (kbps * 1000.0 * 1.3) as f32;
            }
        }
        pc.set_remote_description(RTCSessionDescription::offer(sdp)?).await?;
        let pending: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .pubs
            .get_mut(publisher)
            .map(|p| {
                p.remote_set = true;
                std::mem::take(&mut p.pending_ice)
            })
            .unwrap_or_default();
        for c in pending {
            let _ = pc.add_ice_candidate(c).await;
        }
        let answer = pc.create_answer(None).await?;
        pc.set_local_description(answer).await?;
        let local = pc.local_description().await.ok_or_else(|| anyhow::anyhow!("no local description"))?;
        self.send(publisher, SFU_PEER_ID, "answer", json!({"channel": "screen", "sessionId": session_id, "description": {"type": "answer", "sdp": local.sdp}}));
        self.notify_viewers(publisher, 0);
        Ok(())
    }

    fn wire_publisher(self: &Arc<Self>, publisher: &str, session_id: &str, pc: &Arc<RTCPeerConnection>) {
        let me = Arc::downgrade(self);
        let (p, sid) = (publisher.to_string(), session_id.to_string());
        pc.on_ice_candidate(Box::new(move |c| {
            let (me, p, sid) = (me.clone(), p.clone(), sid.clone());
            Box::pin(async move {
                let (Some(me), Some(c)) = (me.upgrade(), c) else { return };
                if let Ok(init) = c.to_json() {
                    me.send(&p, SFU_PEER_ID, "ice-candidate", json!({"channel": "screen", "sessionId": sid, "candidate": {"candidate": init.candidate, "sdpMid": init.sdp_mid, "sdpMLineIndex": init.sdp_mline_index}}));
                }
            })
        }));

        let me = Arc::downgrade(self);
        let p = publisher.to_string();
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let (me, p) = (me.clone(), p.clone());
            Box::pin(async move {
                if state == RTCPeerConnectionState::Failed {
                    if let Some(me) = me.upgrade() {
                        tracing::warn!("SFU: publisher {p} connection failed");
                        let sid = me.state.lock().unwrap().pubs.get(&p).map(|x| x.session_id.clone());
                        tokio::spawn(async move {
                            me.stop_publication(&p, true).await;
                            if let Some(sid) = sid {
                                me.send(&p, SFU_PEER_ID, "screen-stop", json!({"channel": "screen", "sessionId": sid, "sfuError": "соединение с хостом оборвалось"}));
                            }
                        });
                    }
                }
            })
        }));

        let me = Arc::downgrade(self);
        let p = publisher.to_string();
        pc.on_track(Box::new(move |remote, _receiver, _tx| {
            let (me, p) = (me.clone(), p.clone());
            Box::pin(async move {
                let Some(sfu) = me.upgrade() else { return };
                let kind = remote.kind();
                let local = Arc::new(TrackLocalStaticRTP::new(remote.codec().capability.clone(), format!("{}-{}", if kind == RTPCodecType::Video { "video" } else { "audio" }, remote.ssrc()), format!("pw-{p}")));
                {
                    let mut st = sfu.state.lock().unwrap();
                    let Some(publ) = st.pubs.get_mut(&p) else { return };
                    if kind == RTPCodecType::Video {
                        publ.video_ssrc = Some(remote.ssrc());
                    }
                    publ.tracks.push(Forwarded { local: local.clone(), kind });
                }
                tracing::info!("SFU: {p} publishes {} ({})", if kind == RTPCodecType::Video { "video" } else { "audio" }, remote.codec().capability.mime_type);
                if kind == RTPCodecType::Video {
                    sfu.spawn_remb(&p, remote.ssrc());
                }
                // Existing viewers get the new track through renegotiation (in their own queue).
                let viewers: Vec<String> = sfu.state.lock().unwrap().subs.keys().filter(|(pp, _)| pp == &p).map(|(_, v)| v.clone()).collect();
                for v in viewers {
                    sfu.enqueue(format!("sub:{p}:{v}"), Job::AddTrack { publisher: p.clone(), viewer: v, track: local.clone() });
                }
                drop(sfu);
                tokio::spawn(async move {
                // Forward loop: read the publisher's RTP and fan it out unchanged, but
                // only once per sequence number. Browsers probe bandwidth by re-sending
                // old packets / padding; forwarding those multiplied traffic to every
                // viewer and drowned the real video.
                let mut seen = SeqFilter::default();
                let (mut rx, mut fwd, mut dup, mut empty, mut slow) = (0u64, 0u64, 0u64, 0u64, 0u64);
                let mut last_report = Instant::now();
                let mut write_time = Duration::ZERO;
                while let Ok((pkt, _)) = remote.read_rtp().await {
                    rx += 1;
                    if pkt.payload.is_empty() {
                        empty += 1;
                    } else if !seen.accept(pkt.header.sequence_number) {
                        dup += 1;
                    } else {
                        let t = Instant::now();
                        if let Err(e) = local.write_rtp(&pkt).await {
                            if webrtc::Error::ErrClosedPipe == e {
                                break;
                            }
                        }
                        let spent = t.elapsed();
                        write_time += spent;
                        if spent > Duration::from_millis(5) {
                            slow += 1;
                        }
                        fwd += 1;
                    }
                    if last_report.elapsed() > Duration::from_secs(3) {
                        tracing::debug!("SFU {p} {:?}: rx={rx} fwd={fwd} dup={dup} empty={empty} slow_writes={slow} write_ms={}", kind, write_time.as_millis());
                        last_report = Instant::now();
                    }
                }
                });
            })
        }));
    }

    /// Tell the streamer's browser how much it may send (REMB), 4× a second, for as
    /// long as this publication lives.
    fn spawn_remb(self: &Arc<Self>, publisher: &str, ssrc: u32) {
        let me = Arc::downgrade(self);
        let p = publisher.to_string();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(250));
            loop {
                tick.tick().await;
                let Some(sfu) = me.upgrade() else { break };
                let (pc, bitrate) = {
                    let st = sfu.state.lock().unwrap();
                    match st.pubs.get(&p) {
                        Some(publ) if publ.video_ssrc == Some(ssrc) => (publ.pc.clone(), publ.remb_bps),
                        _ => break,
                    }
                };
                let remb = ReceiverEstimatedMaximumBitrate { sender_ssrc: 0, bitrate, ssrcs: vec![ssrc] };
                if pc.write_rtcp(&[Box::new(remb)]).await.is_err() && pc.connection_state() == RTCPeerConnectionState::Closed {
                    break;
                }
            }
        });
    }

    async fn stop_publication(self: &Arc<Self>, publisher: &str, notify_viewers: bool) {
        let publ = self.state.lock().unwrap().pubs.remove(publisher);
        let Some(publ) = publ else { return };
        let viewers: Vec<String> = self.state.lock().unwrap().subs.keys().filter(|(p, _)| p == publisher).map(|(_, v)| v.clone()).collect();
        for v in viewers {
            self.close_subscription(publisher, &v).await;
            if notify_viewers {
                self.send(&v, publisher, "screen-stop", json!({"channel": "screen", "sessionId": publ.session_id}));
            }
        }
        close_detached(publ.pc);
        tracing::info!("SFU: publication of {publisher} closed");
    }

    /// Ask the streamer for a keyframe (rate-limited).
    async fn request_keyframe(&self, publisher: &str) {
        let target = {
            let mut st = self.state.lock().unwrap();
            let Some(p) = st.pubs.get_mut(publisher) else { return };
            let Some(ssrc) = p.video_ssrc else { return };
            if p.last_pli.map(|t| t.elapsed() < Duration::from_millis(400)).unwrap_or(false) {
                return;
            }
            p.last_pli = Some(Instant::now());
            (p.pc.clone(), ssrc)
        };
        let _ = target.0.write_rtcp(&[Box::new(PictureLossIndication { sender_ssrc: 0, media_ssrc: target.1 })]).await;
    }

    // -------------------------------------------------------------------------
    // Viewer side
    // -------------------------------------------------------------------------

    async fn from_viewer(self: &Arc<Self>, publisher: &str, viewer: &str, kind: &str, data: &Value) {
        match kind {
            "screen-subscribe" => {
                if let Err(e) = self.subscribe(publisher, viewer).await {
                    tracing::warn!("SFU subscribe {viewer} -> {publisher} failed: {e}");
                    self.close_subscription(publisher, viewer).await;
                }
            }
            "answer" => {
                let sdp = data.get("description").and_then(|d| d.get("sdp")).and_then(Value::as_str).unwrap_or("").to_string();
                let pc = self.state.lock().unwrap().subs.get(&(publisher.to_string(), viewer.to_string())).map(|s| s.pc.clone());
                let (Some(pc), false) = (pc, sdp.is_empty()) else { return };
                if let Ok(answer) = RTCSessionDescription::answer(sdp) {
                    if let Err(e) = pc.set_remote_description(answer).await {
                        tracing::warn!("SFU: viewer answer rejected: {e}");
                        return;
                    }
                }
                let pending: Vec<_> = self
                    .state
                    .lock()
                    .unwrap()
                    .subs
                    .get_mut(&(publisher.to_string(), viewer.to_string()))
                    .map(|s| {
                        s.remote_set = true;
                        std::mem::take(&mut s.pending_ice)
                    })
                    .unwrap_or_default();
                for c in pending {
                    let _ = pc.add_ice_candidate(c).await;
                }
                self.request_keyframe(publisher).await;
            }
            "ice-candidate" => {
                let Some(init) = candidate_init(data) else { return };
                let pc = {
                    let mut st = self.state.lock().unwrap();
                    match st.subs.get_mut(&(publisher.to_string(), viewer.to_string())) {
                        Some(sub) if sub.remote_set => Some(sub.pc.clone()),
                        Some(sub) => {
                            sub.pending_ice.push(init.clone());
                            None
                        }
                        None => None,
                    }
                };
                if let Some(pc) = pc {
                    let _ = pc.add_ice_candidate(init).await;
                }
            }
            "screen-unsubscribe" => self.close_subscription(publisher, viewer).await,
            _ => {}
        }
    }

    async fn subscribe(self: &Arc<Self>, publisher: &str, viewer: &str) -> anyhow::Result<()> {
        let key = (publisher.to_string(), viewer.to_string());
        if let Some(sub) = self.state.lock().unwrap().subs.get(&key) {
            if !matches!(sub.pc.connection_state(), RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed) {
                return Ok(()); // idempotent: the client retries subscribe a few times
            }
        }
        self.close_subscription(publisher, viewer).await;
        self.notify_viewers(publisher, 1);

        // The streamer's tracks may still be negotiating: wait briefly for video.
        let mut tracks: Vec<Arc<TrackLocalStaticRTP>> = vec![];
        let mut session_id = String::new();
        for _ in 0..40 {
            {
                let st = self.state.lock().unwrap();
                let Some(p) = st.pubs.get(publisher) else { anyhow::bail!("publication gone") };
                session_id = p.session_id.clone();
                if p.tracks.iter().any(|t| t.kind == RTPCodecType::Video) {
                    tracks = p.tracks.iter().map(|t| t.local.clone()).collect();
                }
            }
            if !tracks.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        if tracks.is_empty() {
            anyhow::bail!("streamer has no video yet");
        }

        let pc = Arc::new(self.api.new_peer_connection(RTCConfiguration::default()).await?);
        for t in &tracks {
            let sender = pc.add_track(t.clone() as Arc<dyn TrackLocal + Send + Sync>).await?;
            self.spawn_rtcp_reader(publisher, sender);
        }
        self.wire_viewer(publisher, viewer, &session_id, &pc);
        self.state.lock().unwrap().subs.insert(key, Subscription { publisher: publisher.to_string(), session_id: session_id.clone(), pc: pc.clone(), pending_ice: vec![], remote_set: false, track_count: tracks.len() });
        self.offer_to_viewer(publisher, viewer, &session_id, &pc).await
    }

    async fn offer_to_viewer(&self, publisher: &str, viewer: &str, session_id: &str, pc: &Arc<RTCPeerConnection>) -> anyhow::Result<()> {
        let offer = pc.create_offer(None).await?;
        pc.set_local_description(offer).await?;
        let local = pc.local_description().await.ok_or_else(|| anyhow::anyhow!("no local description"))?;
        self.send(viewer, publisher, "offer", json!({"channel": "screen", "sessionId": session_id, "sfu": true, "description": {"type": "offer", "sdp": local.sdp}}));
        Ok(())
    }

    fn spawn_rtcp_reader(self: &Arc<Self>, publisher: &str, sender: Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>) {
        let me = Arc::downgrade(self);
        let p = publisher.to_string();
        tokio::spawn(async move {
            while let Ok((packets, _)) = sender.read_rtcp().await {
                let wants_keyframe = packets.iter().any(|pkt| {
                    let any = pkt.as_any();
                    any.downcast_ref::<PictureLossIndication>().is_some() || any.downcast_ref::<FullIntraRequest>().is_some()
                });
                if wants_keyframe {
                    let Some(sfu) = me.upgrade() else { break };
                    sfu.request_keyframe(&p).await;
                }
            }
        });
    }

    fn wire_viewer(self: &Arc<Self>, publisher: &str, viewer: &str, session_id: &str, pc: &Arc<RTCPeerConnection>) {
        let me = Arc::downgrade(self);
        let (p, v, sid) = (publisher.to_string(), viewer.to_string(), session_id.to_string());
        pc.on_ice_candidate(Box::new(move |c| {
            let (me, p, v, sid) = (me.clone(), p.clone(), v.clone(), sid.clone());
            Box::pin(async move {
                let (Some(me), Some(c)) = (me.upgrade(), c) else { return };
                if let Ok(init) = c.to_json() {
                    me.send(&v, &p, "ice-candidate", json!({"channel": "screen", "sessionId": sid, "sfu": true, "candidate": {"candidate": init.candidate, "sdpMid": init.sdp_mid, "sdpMLineIndex": init.sdp_mline_index}}));
                }
            })
        }));
        let me = Arc::downgrade(self);
        let (p, v) = (publisher.to_string(), viewer.to_string());
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let (me, p, v) = (me.clone(), p.clone(), v.clone());
            Box::pin(async move {
                let Some(me) = me.upgrade() else { return };
                match state {
                    RTCPeerConnectionState::Connected => me.request_keyframe(&p).await,
                    RTCPeerConnectionState::Failed => {
                        tokio::spawn(async move { me.close_subscription(&p, &v).await });
                    }
                    _ => {}
                }
            })
        }));
    }

    async fn add_track_to_viewer(self: &Arc<Self>, publisher: &str, viewer: &str, track: Arc<TrackLocalStaticRTP>) {
        let key = (publisher.to_string(), viewer.to_string());
        let Some((sid, pc)) = self.state.lock().unwrap().subs.get(&key).map(|s| (s.session_id.clone(), s.pc.clone())) else { return };
        if let Ok(sender) = pc.add_track(track as Arc<dyn TrackLocal + Send + Sync>).await {
            self.spawn_rtcp_reader(publisher, sender);
            if let Some(sub) = self.state.lock().unwrap().subs.get_mut(&key) {
                sub.track_count += 1;
                sub.remote_set = false;
            }
            let _ = self.offer_to_viewer(publisher, viewer, &sid, &pc).await;
        }
    }

    async fn close_subscription(&self, publisher: &str, viewer: &str) {
        let sub = self.state.lock().unwrap().subs.remove(&(publisher.to_string(), viewer.to_string()));
        if let Some(sub) = sub {
            close_detached(sub.pc.clone());
            tracing::debug!("SFU: {viewer} stopped watching {} ({} tracks)", sub.publisher, sub.track_count);
            self.notify_viewers(publisher, 0);
        }
    }

    /// `screen-viewers` -> streamer: how many people watch. With 0 the client stops
    /// encoding/sending video entirely (saves its upload and the host's ingress);
    /// `pending` counts a viewer that is joining right now.
    fn notify_viewers(&self, publisher: &str, pending: usize) {
        let (sid, count) = {
            let st = self.state.lock().unwrap();
            let Some(p) = st.pubs.get(publisher) else { return };
            (p.session_id.clone(), st.subs.keys().filter(|(pp, _)| pp == publisher).count() + pending)
        };
        self.send(publisher, SFU_PEER_ID, "screen-viewers", json!({"channel": "screen", "sessionId": sid, "count": count}));
    }

    pub async fn shutdown(&self) {
        let (pubs, subs): (Vec<_>, Vec<_>) = {
            let mut st = self.state.lock().unwrap();
            (st.pubs.drain().map(|(_, p)| p.pc).collect(), st.subs.drain().map(|(_, s)| s.pc).collect())
        };
        for pc in pubs.into_iter().chain(subs) {
            let _ = tokio::time::timeout(Duration::from_secs(2), pc.close()).await;
        }
    }
}

// =============================================================================
// Room media (voice + camera) through the host, Discord-style.
//
// Every client keeps ONE peer connection to the host. The host always offers:
//   client -> "__sfu__": media-join {sessionId}            (channel "media")
//   host   -> client   : offer {sessionId, description, uploadMids, tracks}
//   client -> host     : answer / ice-candidate
//   host   -> client   : ice-candidate, media-failed
// Two recvonly slots (audio + video) take the client's microphone and camera; every
// other member's mic/camera is added as a send track. `tracks` maps each m-line
// (mid) to whose audio/video it carries, so the client needs no msid guessing.
// No TURN and no per-pair links: only client <-> host has to work.
// =============================================================================

/// Camera bitrate ceiling announced to the sender (REMB).
const MEDIA_CAMERA_BPS: f32 = 1_800_000.0;

struct MediaConn {
    room: String,
    session_id: String,
    pc: Arc<RTCPeerConnection>,
    upload: Vec<Arc<webrtc::rtp_transceiver::RTCRtpTransceiver>>,
    /// This client's mic / camera, forwarded to the others.
    published: Vec<Forwarded>,
    video_ssrc: Option<u32>,
    last_pli: Option<Instant>,
    /// Senders carrying other members' tracks: publisher -> senders.
    senders: HashMap<String, Vec<Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>>>,
    awaiting_answer: bool,
    renegotiate: bool,
    remote_set: bool,
    pending_ice: Vec<RTCIceCandidateInit>,
}

impl Sfu {
    /// `signal` with channel "media" addressed to the host. Returns true if consumed.
    pub fn route_media(self: &Arc<Self>, from: &str, room: &str, kind: &str, data: &Value) -> bool {
        if data.get("channel").and_then(Value::as_str) != Some("media") {
            return false;
        }
        if kind == "media-leave" {
            self.media_leave(from);
            return true;
        }
        self.enqueue(format!("media:{from}"), Job::Media { client: from.to_string(), room: room.to_string(), kind: kind.to_string(), data: data.clone() });
        true
    }

    async fn media_job(self: &Arc<Self>, client: &str, room: &str, kind: &str, data: &Value) {
        let session_id = s(data.get("sessionId"));
        match kind {
            "media-join" => {
                if let Err(e) = self.media_join(client, room, &session_id).await {
                    tracing::warn!("media: join of {client} failed: {e}");
                    self.media_leave(client);
                    self.send(client, SFU_PEER_ID, "screen-stop", json!({"channel": "media", "sessionId": session_id, "error": e.to_string()}));
                }
            }
            "answer" => {
                let sdp = data.get("description").and_then(|d| d.get("sdp")).and_then(Value::as_str).unwrap_or("").to_string();
                let pc = {
                    let st = self.media.lock().unwrap();
                    st.get(client).filter(|c| c.session_id == session_id && c.awaiting_answer).map(|c| c.pc.clone())
                };
                let Some(pc) = pc else { return };
                let Ok(answer) = RTCSessionDescription::answer(sdp) else { return };
                if let Err(e) = pc.set_remote_description(answer).await {
                    tracing::warn!("media: answer from {client} rejected: {e}");
                    return;
                }
                let (pending, again) = {
                    let mut st = self.media.lock().unwrap();
                    let Some(c) = st.get_mut(client) else { return };
                    c.awaiting_answer = false;
                    c.remote_set = true;
                    let again = std::mem::take(&mut c.renegotiate);
                    (std::mem::take(&mut c.pending_ice), again)
                };
                for c in pending {
                    let _ = pc.add_ice_candidate(c).await;
                }
                // New viewers of a camera need a keyframe right away.
                let publishers: Vec<String> = self.media.lock().unwrap().get(client).map(|c| c.senders.keys().cloned().collect()).unwrap_or_default();
                for p in publishers {
                    self.media_keyframe(&p).await;
                }
                if again {
                    self.media_negotiate(client).await;
                }
            }
            "ice-candidate" => {
                let Some(init) = candidate_init(data) else { return };
                let pc = {
                    let mut st = self.media.lock().unwrap();
                    match st.get_mut(client) {
                        Some(c) if c.session_id == session_id => {
                            if c.remote_set {
                                Some(c.pc.clone())
                            } else {
                                c.pending_ice.push(init.clone());
                                None
                            }
                        }
                        _ => None,
                    }
                };
                if let Some(pc) = pc {
                    let _ = pc.add_ice_candidate(init).await;
                }
            }
            _ => {}
        }
    }

    async fn media_join(self: &Arc<Self>, client: &str, room: &str, session_id: &str) -> anyhow::Result<()> {
        if session_id.is_empty() || room.is_empty() {
            anyhow::bail!("bad join");
        }
        self.media_leave(client);
        use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
        use webrtc::rtp_transceiver::RTCRtpTransceiverInit;
        let pc = Arc::new(self.api.new_peer_connection(RTCConfiguration::default()).await?);
        let recv = || Some(RTCRtpTransceiverInit { direction: RTCRtpTransceiverDirection::Recvonly, send_encodings: vec![] });
        let up_audio = pc.add_transceiver_from_kind(RTPCodecType::Audio, recv()).await?;
        let up_video = pc.add_transceiver_from_kind(RTPCodecType::Video, recv()).await?;
        self.media_wire(client, session_id, &pc);

        // Everyone already in the room: their mic / camera go into this connection.
        let others: Vec<(String, Vec<Arc<TrackLocalStaticRTP>>)> = {
            let st = self.media.lock().unwrap();
            st.iter().filter(|(id, c)| c.room == room && id.as_str() != client).map(|(id, c)| (id.clone(), c.published.iter().map(|f| f.local.clone()).collect())).collect()
        };
        let mut senders: HashMap<String, Vec<_>> = HashMap::new();
        for (publisher, tracks) in others {
            for t in tracks {
                let sender = pc.add_track(t as Arc<dyn TrackLocal + Send + Sync>).await?;
                self.media_rtcp_reader(&publisher, sender.clone());
                senders.entry(publisher.clone()).or_default().push(sender);
            }
        }
        self.media.lock().unwrap().insert(
            client.to_string(),
            MediaConn {
                room: room.to_string(),
                session_id: session_id.to_string(),
                pc,
                upload: vec![up_audio, up_video],
                published: vec![],
                video_ssrc: None,
                last_pli: None,
                senders,
                awaiting_answer: false,
                renegotiate: false,
                remote_set: false,
                pending_ice: vec![],
            },
        );
        tracing::info!("media: {client} joined voice in {room}");
        self.media_negotiate(client).await;
        Ok(())
    }

    /// Host offer (initial or after tracks changed). If the previous offer is
    /// still unanswered, it is redone once the answer arrives.
    async fn media_negotiate(self: &Arc<Self>, client: &str) {
        let (pc, sid, upload) = {
            let mut st = self.media.lock().unwrap();
            let Some(c) = st.get_mut(client) else { return };
            if c.awaiting_answer {
                c.renegotiate = true;
                return;
            }
            c.awaiting_answer = true;
            (c.pc.clone(), c.session_id.clone(), c.upload.clone())
        };
        let result: anyhow::Result<()> = async {
            let offer = pc.create_offer(None).await?;
            pc.set_local_description(offer).await?;
            let local = pc.local_description().await.ok_or_else(|| anyhow::anyhow!("no local description"))?;
            let mut tracks = serde_json::Map::new();
            for t in pc.get_transceivers().await {
                let (Some(mid), Some(track)) = (t.mid(), t.sender().await.track().await) else { continue };
                let id = track.id().to_string();
                if let Some((kind, rest)) = id.split_once('-') {
                    let peer = rest.rsplit_once('-').map(|(p, _)| p).unwrap_or(rest);
                    tracks.insert(mid.to_string(), json!({"peer": peer, "kind": kind}));
                }
            }
            let mids: Vec<Option<String>> = upload.iter().map(|t| t.mid().map(|m| m.to_string())).collect();
            self.send(client, SFU_PEER_ID, "offer", json!({
                "channel": "media", "sessionId": sid, "description": {"type": "offer", "sdp": local.sdp},
                "uploadMids": {"audio": mids.first().cloned().flatten(), "video": mids.get(1).cloned().flatten()},
                "tracks": tracks,
            }));
            Ok(())
        }
        .await;
        if let Err(e) = result {
            tracing::warn!("media: offer to {client} failed: {e}");
            if let Some(c) = self.media.lock().unwrap().get_mut(client) {
                c.awaiting_answer = false;
            }
        }
    }

    fn media_wire(self: &Arc<Self>, client: &str, session_id: &str, pc: &Arc<RTCPeerConnection>) {
        let me = Arc::downgrade(self);
        let (cid, sid) = (client.to_string(), session_id.to_string());
        pc.on_ice_candidate(Box::new(move |c| {
            let (me, cid, sid) = (me.clone(), cid.clone(), sid.clone());
            Box::pin(async move {
                let (Some(me), Some(c)) = (me.upgrade(), c) else { return };
                if let Ok(init) = c.to_json() {
                    me.send(&cid, SFU_PEER_ID, "ice-candidate", json!({"channel": "media", "sessionId": sid, "candidate": {"candidate": init.candidate, "sdpMid": init.sdp_mid, "sdpMLineIndex": init.sdp_mline_index}}));
                }
            })
        }));

        let me = Arc::downgrade(self);
        let (cid, sid) = (client.to_string(), session_id.to_string());
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let (me, cid, sid) = (me.clone(), cid.clone(), sid.clone());
            Box::pin(async move {
                if state != RTCPeerConnectionState::Failed {
                    return;
                }
                let Some(me) = me.upgrade() else { return };
                let current = me.media.lock().unwrap().get(&cid).map(|c| c.session_id == sid).unwrap_or(false);
                if current {
                    tracing::warn!("media: connection of {cid} failed");
                    me.media_leave(&cid);
                    me.send(&cid, SFU_PEER_ID, "screen-stop", json!({"channel": "media", "sessionId": sid, "error": "соединение с сервером оборвалось"}));
                }
            })
        }));

        let me = Arc::downgrade(self);
        let cid = client.to_string();
        // Track ids must be new for every session: when someone re-joins, webrtc-rs
        // would otherwise "reuse" the old m-line of the same id, fail with
        // "new track must have the same envelope" and the others hear nothing.
        let tag: String = session_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
        pc.on_track(Box::new(move |remote, _receiver, _tx| {
            let (me, cid, tag) = (me.clone(), cid.clone(), tag.clone());
            Box::pin(async move {
                let Some(sfu) = me.upgrade() else { return };
                let kind = remote.kind();
                let is_video = kind == RTPCodecType::Video;
                let local = Arc::new(TrackLocalStaticRTP::new(remote.codec().capability.clone(), format!("{}-{cid}-{tag}", if is_video { "video" } else { "audio" }), format!("pw-{cid}")));
                let room = {
                    let mut st = sfu.media.lock().unwrap();
                    let Some(c) = st.get_mut(&cid) else { return };
                    c.published.retain(|f| f.kind != kind);
                    c.published.push(Forwarded { local: local.clone(), kind });
                    if is_video {
                        c.video_ssrc = Some(remote.ssrc());
                    }
                    c.room.clone()
                };
                tracing::info!("media: {cid} sends {}", if is_video { "camera" } else { "voice" });
                let others: Vec<String> = sfu.media.lock().unwrap().iter().filter(|(id, c)| c.room == room && id.as_str() != cid).map(|(id, _)| id.clone()).collect();
                for o in others {
                    sfu.enqueue(format!("media:{o}"), Job::MediaAdd { client: o, publisher: cid.clone(), track: local.clone() });
                }
                if is_video {
                    sfu.media_remb(&cid, remote.ssrc());
                }
                drop(sfu);
                tokio::spawn(async move {
                    let mut seen = SeqFilter::default();
                    while let Ok((pkt, _)) = remote.read_rtp().await {
                        if pkt.payload.is_empty() || !seen.accept(pkt.header.sequence_number) {
                            continue;
                        }
                        if let Err(webrtc::Error::ErrClosedPipe) = local.write_rtp(&pkt).await {
                            break;
                        }
                    }
                });
            })
        }));
    }

    async fn media_add_track(self: &Arc<Self>, client: &str, publisher: &str, track: Arc<TrackLocalStaticRTP>) {
        let pc = self.media.lock().unwrap().get(client).map(|c| c.pc.clone());
        let Some(pc) = pc else { return };
        // Same publisher re-sending a kind: drop the old sender first.
        let stale: Vec<_> = {
            let st = self.media.lock().unwrap();
            st.get(client).and_then(|c| c.senders.get(publisher)).cloned().unwrap_or_default()
        };
        let kind_prefix = format!("{}-{publisher}-", track.id().split('-').next().unwrap_or(""));
        for sender in stale {
            if let Some(t) = sender.track().await {
                if t.id().starts_with(&kind_prefix) {
                    let _ = pc.remove_track(&sender).await;
                    if let Some(list) = self.media.lock().unwrap().get_mut(client).and_then(|c| c.senders.get_mut(publisher)) {
                        list.retain(|s| !Arc::ptr_eq(s, &sender));
                    }
                }
            }
        }
        match pc.add_track(track as Arc<dyn TrackLocal + Send + Sync>).await {
            Ok(sender) => {
                self.media_rtcp_reader(publisher, sender.clone());
                if let Some(c) = self.media.lock().unwrap().get_mut(client) {
                    c.senders.entry(publisher.to_string()).or_default().push(sender);
                }
                self.media_negotiate(client).await;
            }
            Err(e) => tracing::warn!("media: add track to {client} failed: {e}"),
        }
    }

    async fn media_remove_tracks(self: &Arc<Self>, client: &str, publisher: &str) {
        let (pc, senders) = {
            let mut st = self.media.lock().unwrap();
            let Some(c) = st.get_mut(client) else { return };
            (c.pc.clone(), c.senders.remove(publisher).unwrap_or_default())
        };
        if senders.is_empty() {
            return;
        }
        for sender in senders {
            let _ = pc.remove_track(&sender).await;
        }
        self.media_negotiate(client).await;
    }

    /// Client left the room / disconnected / failed: drop its connection and
    /// take its tracks out of everyone else's.
    pub fn media_leave(self: &Arc<Self>, client: &str) {
        let conn = self.media.lock().unwrap().remove(client);
        let Some(conn) = conn else { return };
        close_detached(conn.pc);
        let others: Vec<String> = self.media.lock().unwrap().iter().filter(|(_, c)| c.room == conn.room).map(|(id, _)| id.clone()).collect();
        for o in others {
            self.enqueue(format!("media:{o}"), Job::MediaRemove { client: o, publisher: client.to_string() });
        }
        tracing::info!("media: {client} left voice");
    }

    fn media_rtcp_reader(self: &Arc<Self>, publisher: &str, sender: Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>) {
        let me = Arc::downgrade(self);
        let p = publisher.to_string();
        tokio::spawn(async move {
            while let Ok((packets, _)) = sender.read_rtcp().await {
                let wants_keyframe = packets.iter().any(|pkt| {
                    let any = pkt.as_any();
                    any.downcast_ref::<PictureLossIndication>().is_some() || any.downcast_ref::<FullIntraRequest>().is_some()
                });
                if wants_keyframe {
                    let Some(sfu) = me.upgrade() else { break };
                    sfu.media_keyframe(&p).await;
                }
            }
        });
    }

    async fn media_keyframe(&self, publisher: &str) {
        let target = {
            let mut st = self.media.lock().unwrap();
            let Some(c) = st.get_mut(publisher) else { return };
            let Some(ssrc) = c.video_ssrc else { return };
            if c.last_pli.map(|t| t.elapsed() < Duration::from_millis(400)).unwrap_or(false) {
                return;
            }
            c.last_pli = Some(Instant::now());
            (c.pc.clone(), ssrc)
        };
        let _ = target.0.write_rtcp(&[Box::new(PictureLossIndication { sender_ssrc: 0, media_ssrc: target.1 })]).await;
    }

    fn media_remb(self: &Arc<Self>, client: &str, ssrc: u32) {
        let me = Arc::downgrade(self);
        let cid = client.to_string();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(500));
            loop {
                tick.tick().await;
                let Some(sfu) = me.upgrade() else { break };
                let pc = match sfu.media.lock().unwrap().get(&cid) {
                    Some(c) if c.video_ssrc == Some(ssrc) => c.pc.clone(),
                    _ => break,
                };
                let remb = ReceiverEstimatedMaximumBitrate { sender_ssrc: 0, bitrate: MEDIA_CAMERA_BPS, ssrcs: vec![ssrc] };
                if pc.write_rtcp(&[Box::new(remb)]).await.is_err() && pc.connection_state() == RTCPeerConnectionState::Closed {
                    break;
                }
            }
        });
    }
}

/// Remembers which RTP sequence numbers were already forwarded (wrap-aware).
struct SeqFilter {
    bits: Vec<u64>,
    highest: Option<u16>,
}

impl Default for SeqFilter {
    fn default() -> Self {
        SeqFilter { bits: vec![0; 1024], highest: None }
    }
}

impl SeqFilter {
    fn get(&self, seq: u16) -> bool {
        self.bits[(seq >> 6) as usize] & (1 << (seq & 63)) != 0
    }
    fn set(&mut self, seq: u16, on: bool) {
        let (i, b) = ((seq >> 6) as usize, 1u64 << (seq & 63));
        if on {
            self.bits[i] |= b;
        } else {
            self.bits[i] &= !b;
        }
    }
    /// True if `seq` has not been forwarded yet (and marks it).
    fn accept(&mut self, seq: u16) -> bool {
        let Some(h) = self.highest else {
            self.highest = Some(seq);
            self.set(seq, true);
            return true;
        };
        let d = seq.wrapping_sub(h) as i16;
        if d > 0 {
            if d > 3000 {
                self.bits.iter_mut().for_each(|w| *w = 0);
            } else {
                let mut x = h;
                for _ in 0..d {
                    x = x.wrapping_add(1);
                    self.set(x, false);
                }
            }
            self.highest = Some(seq);
            self.set(seq, true);
            true
        } else if d > -3000 {
            if self.get(seq) {
                false
            } else {
                self.set(seq, true); // a retransmission filling a real gap
                true
            }
        } else {
            false
        }
    }
}

fn close_detached(pc: Arc<RTCPeerConnection>) {
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(3), pc.close()).await;
    });
}

enum Job {
    Publisher { publisher: String, kind: String, data: Value },
    Viewer { publisher: String, viewer: String, kind: String, data: Value },
    AddTrack { publisher: String, viewer: String, track: Arc<TrackLocalStaticRTP> },
    Media { client: String, room: String, kind: String, data: Value },
    MediaAdd { client: String, publisher: String, track: Arc<TrackLocalStaticRTP> },
    MediaRemove { client: String, publisher: String },
}

#[cfg(test)]
mod tests {
    use super::SeqFilter;
    #[test]
    fn seq_filter_drops_duplicates_and_handles_wrap() {
        let mut f = SeqFilter::default();
        assert!(f.accept(65530));
        assert!(f.accept(65533)); // gap 65531..65532
        assert!(!f.accept(65530)); // duplicate (probe re-send)
        assert!(f.accept(65531)); // late retransmission fills the gap
        assert!(!f.accept(65531));
        assert!(f.accept(2)); // wrapped
        assert!(f.accept(65532));
        assert!(!f.accept(2));
    }
}
