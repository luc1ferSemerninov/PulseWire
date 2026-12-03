//! Native screen streaming: capture + hardware encode in PulseWire itself instead
//! of WebView2's getDisplayMedia, published straight to the host SFU over WebRTC
//! (webrtc-rs, the same stack the host uses). Viewers see an ordinary SFU stream.
//!
//! The page still owns signalling: `start` returns an SDP offer, the page sends it
//! to `__sfu__` over the existing socket and hands the answer / ICE back here.
//!
//! Why: in the WebView the capture and encode run in msedgewebview2's GPU process at
//! normal GPU priority, so a game that loads the GPU to 100 % starves them (the stream
//! fell to ~10 FPS). Here the work runs in our process on a fixed frame clock, with
//! raised GPU scheduling priority while streaming.

pub mod audio;
#[cfg(windows)]
mod gpu_priority;
#[cfg(windows)]
pub mod video;

use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};
use webrtc::api::interceptor_registry::{configure_nack, configure_rtcp_reports};
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264, MIME_TYPE_OPUS};
use webrtc::api::APIBuilder;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::interceptor::registry::Registry;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::policy::bundle_policy::RTCBundlePolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType};
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::rtp_transceiver::{RTCPFeedback, RTCRtpTransceiverInit};
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

/// Shared between the session and the capture thread.
pub struct Control {
    pub bitrate: AtomicU32,
    pub force_keyframe: AtomicBool,
    pub paused: AtomicBool,
    pub frames_out: AtomicU64,
    pub bytes_out: AtomicU64,
    pub captured: AtomicU64,
    pub dropped: AtomicU64,
}

#[derive(Clone, Debug)]
pub struct VideoConfig {
    pub source: String,
    pub max_width: u32,
    pub max_height: u32,
    pub fps: u32,
}

pub struct EncodedFrame {
    pub data: Vec<u8>,
    pub keyframe: bool,
    /// Presentation time, 100 ns units, restarts with every pipeline `generation`.
    pub pts: i64,
    pub generation: u32,
    pub nominal_100ns: i64,
}

pub enum VideoEvent {
    Frame(EncodedFrame),
    /// The captured window was closed.
    Ended,
    Error(String),
}

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct Session {
    id: String,
    pc: Arc<RTCPeerConnection>,
    ctrl: Arc<Control>,
    cfg: VideoConfig,
    generation: u32,
    #[cfg(windows)]
    video: Option<video::VideoHandle>,
    video_tx: UnboundedSender<VideoEvent>,
    audio_muted: Arc<AtomicBool>,
    encoder: String,
    width: u32,
    height: u32,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    last: (Instant, u64, u64, u64, u64),
}

fn sessions() -> &'static tokio::sync::Mutex<Option<Session>> {
    static S: OnceLock<tokio::sync::Mutex<Option<Session>>> = OnceLock::new();
    S.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// The process-audio capture whose PCM feeds the stream: (its session id, sink).
struct AudioTap {
    capture_id: String,
    tx: std::sync::mpsc::Sender<Vec<u8>>,
}

fn audio_tap() -> &'static Mutex<Option<AudioTap>> {
    static T: OnceLock<Mutex<Option<AudioTap>>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(None))
}

/// Called with every PCM chunk of every process-audio capture.
pub fn tap_pcm(capture_id: &str, pcm: &[u8]) {
    let guard = audio_tap().lock().unwrap();
    if let Some(tap) = guard.as_ref().filter(|t| t.capture_id == capture_id) {
        let _ = tap.tx.send(pcm.to_vec());
    }
}

fn set_audio_capture(id: &str) {
    if let Some(tap) = audio_tap().lock().unwrap().as_mut() {
        tap.capture_id = id.to_string();
    }
}

pub fn supported() -> Value {
    if cfg!(windows) {
        json!({"supported": true})
    } else {
        json!({"supported": false, "reason": "только Windows"})
    }
}

/// Monitors and windows for the in-app picker.
pub fn sources() -> Vec<Value> {
    #[allow(unused_mut)]
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        for (i, m) in video::monitors().iter().enumerate() {
            let title = format!("Монитор {}{}", i + 1, if m.primary { " (основной)" } else { "" });
            out.push(json!({"id": format!("monitor:{i}"), "name": title, "detail": format!("{}×{} · {}", m.width, m.height, m.name), "sourceType": "screen", "primary": m.primary}));
        }
        for (hwnd, title) in crate::sources::imp::windows() {
            out.push(json!({"id": format!("window:{hwnd}:0"), "name": title, "detail": "окно", "sourceType": "window"}));
        }
    }
    out
}

fn box_for(v: &Value) -> (u32, u32) {
    let w = v.get("maxWidth").and_then(Value::as_u64).unwrap_or(0) as u32;
    let h = v.get("maxHeight").and_then(Value::as_u64).unwrap_or(0) as u32;
    (w.min(7680), h.min(4320))
}

fn bitrate_for(v: &Value) -> Option<u32> {
    v.get("bitrateKbps").and_then(Value::as_f64).filter(|k| k.is_finite()).map(|k| (k.clamp(500.0, 60_000.0) * 1000.0) as u32)
}

fn h264_codec() -> RTCRtpCodecCapability {
    let fb = |t: &str, p: &str| RTCPFeedback { typ: t.into(), parameter: p.into() };
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_H264.into(),
        clock_rate: 90_000,
        channels: 0,
        // High profile; the host's media engine registers exactly this one.
        sdp_fmtp_line: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032".into(),
        rtcp_feedback: vec![fb("goog-remb", ""), fb("ccm", "fir"), fb("nack", ""), fb("nack", "pli")],
    }
}

fn opus_codec() -> RTCRtpCodecCapability {
    RTCRtpCodecCapability { mime_type: MIME_TYPE_OPUS.into(), clock_rate: 48_000, channels: 2, sdp_fmtp_line: "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1".into(), rtcp_feedback: vec![] }
}

async fn new_peer_connection() -> anyhow::Result<Arc<RTCPeerConnection>> {
    let mut media = MediaEngine::default();
    media.register_codec(RTCRtpCodecParameters { capability: h264_codec(), payload_type: 112, ..Default::default() }, RTPCodecType::Video)?;
    media.register_codec(RTCRtpCodecParameters { capability: opus_codec(), payload_type: 111, ..Default::default() }, RTPCodecType::Audio)?;
    // NACK: resend lost packets for the host; RTCP sender reports: A/V sync at viewers.
    let mut registry = Registry::new();
    registry = configure_nack(registry, &mut media);
    registry = configure_rtcp_reports(registry);
    let api = APIBuilder::new().with_media_engine(media).with_interceptor_registry(registry).build();
    // The SFU runs on the host we are connected to: host candidates only, like the page does.
    let cfg = RTCConfiguration { ice_servers: vec![], bundle_policy: RTCBundlePolicy::MaxBundle, ..Default::default() };
    Ok(Arc::new(api.new_peer_connection(cfg).await?))
}

async fn add_send_track(pc: &RTCPeerConnection, track: Arc<TrackLocalStaticSample>) -> anyhow::Result<Arc<RTCRtpSender>> {
    let t = pc.add_transceiver_from_track(track as Arc<dyn TrackLocal + Send + Sync>, Some(RTCRtpTransceiverInit { direction: RTCRtpTransceiverDirection::Sendonly, send_encodings: vec![] })).await?;
    Ok(t.sender().await)
}

/// Start capture + encode and return the SDP offer for the SFU.
pub async fn start(emit: Emit, arg: Value) -> Result<Value, String> {
    let source = arg.get("sourceId").and_then(Value::as_str).unwrap_or("").to_string();
    if !source.starts_with("monitor:") && !source.starts_with("window:") {
        return Err("Некорректный источник".into());
    }
    stop().await;
    let (max_width, max_height) = box_for(&arg);
    let fps = arg.get("fps").and_then(Value::as_u64).unwrap_or(60).clamp(10, 144) as u32;
    let cfg = VideoConfig { source, max_width, max_height, fps };
    let ctrl = Arc::new(Control {
        bitrate: AtomicU32::new(bitrate_for(&arg).unwrap_or(12_000_000)),
        force_keyframe: AtomicBool::new(true),
        paused: AtomicBool::new(false),
        frames_out: AtomicU64::new(0),
        bytes_out: AtomicU64::new(0),
        captured: AtomicU64::new(0),
        dropped: AtomicU64::new(0),
    });
    let (video_tx, video_rx) = unbounded_channel::<VideoEvent>();

    #[cfg(windows)]
    let (handle, started) = {
        let (c, x, t) = (cfg.clone(), ctrl.clone(), video_tx.clone());
        tauri::async_runtime::spawn_blocking(move || video::start(c, x, 1, t)).await.map_err(|e| e.to_string())??
    };
    #[cfg(not(windows))]
    return Err("Нативный захват доступен только в Windows".into());

    #[cfg(windows)]
    {
        gpu_priority::raise();
        match publish(emit, cfg, ctrl, video_tx, video_rx, &arg, handle, started).await {
            Ok(v) => Ok(v),
            Err(e) => {
                gpu_priority::restore();
                Err(e)
            }
        }
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
async fn publish(
    emit: Emit,
    cfg: VideoConfig,
    ctrl: Arc<Control>,
    video_tx: UnboundedSender<VideoEvent>,
    video_rx: UnboundedReceiver<VideoEvent>,
    arg: &Value,
    handle: video::VideoHandle,
    started: video::Started,
) -> Result<Value, String> {
    let setup = async {
        let pc = new_peer_connection().await?;
        let video_track = Arc::new(TrackLocalStaticSample::new(h264_codec(), "native-video".into(), "pulsewire-native".into()));
        let audio_track = Arc::new(TrackLocalStaticSample::new(opus_codec(), "native-audio".into(), "pulsewire-native".into()));
        let video_sender = add_send_track(&pc, video_track.clone()).await?;
        let audio_sender = add_send_track(&pc, audio_track.clone()).await?;
        anyhow::Ok((pc, video_track, audio_track, video_sender, audio_sender))
    };
    let (pc, video_track, audio_track, video_sender, audio_sender) = match setup.await {
        Ok(v) => v,
        Err(e) => {
            handle.stop();
            return Err(format!("WebRTC: {e}"));
        }
    };
    let id = uuid::Uuid::new_v4().to_string();
    let mut tasks = Vec::new();

    // Keyframe requests from the host (a viewer joined or lost packets).
    {
        let ctrl = ctrl.clone();
        tasks.push(tokio::spawn(async move {
            while let Ok((packets, _)) = video_sender.read_rtcp().await {
                for p in packets {
                    let any = p.as_any();
                    if any.downcast_ref::<PictureLossIndication>().is_some() || any.downcast_ref::<FullIntraRequest>().is_some() {
                        ctrl.force_keyframe.store(true, Ordering::SeqCst);
                    }
                }
            }
        }));
    }
    tasks.push(tokio::spawn(async move { while audio_sender.read_rtcp().await.is_ok() {} }));

    // Encoded video -> RTP.
    {
        let (emit, sid) = (emit.clone(), id.clone());
        let mut rx = video_rx;
        tasks.push(tokio::spawn(async move {
            let mut prev: Option<(u32, i64)> = None;
            while let Some(event) = rx.recv().await {
                match event {
                    VideoEvent::Frame(f) => {
                        // RTP time follows real capture time, so skipped frames keep A/V in sync.
                        let delta = match prev {
                            Some((g, p)) if g == f.generation && f.pts > p => (f.pts - p).min(f.nominal_100ns * 30),
                            _ => f.nominal_100ns,
                        };
                        prev = Some((f.generation, f.pts));
                        let sample = webrtc::media::Sample { data: bytes::Bytes::from(f.data), duration: Duration::from_nanos(delta as u64 * 100), ..Default::default() };
                        let _ = f.keyframe;
                        if video_track.write_sample(&sample).await.is_err() {
                            break;
                        }
                    }
                    VideoEvent::Ended => emit("native-screen:state", json!({"sessionId": sid, "phase": "ended"})),
                    VideoEvent::Error(e) => emit("native-screen:state", json!({"sessionId": sid, "phase": "error", "error": e})),
                }
            }
        }));
    }

    // Stream audio: process-audio PCM -> Opus -> RTP.
    let audio_muted = Arc::new(AtomicBool::new(!arg.get("audioEnabled").and_then(Value::as_bool).unwrap_or(true)));
    {
        let (pcm_tx, pcm_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        *audio_tap().lock().unwrap() = Some(AudioTap { capture_id: arg.get("audioSessionId").and_then(Value::as_str).unwrap_or("").to_string(), tx: pcm_tx });
        let (pkt_tx, mut pkt_rx) = unbounded_channel::<Vec<u8>>();
        let muted = audio_muted.clone();
        std::thread::Builder::new()
            .name("pw-native-audio".into())
            .spawn(move || {
                let Ok(mut opus) = audio::Opus::new(192_000) else { return };
                while let Ok(chunk) = pcm_rx.recv() {
                    opus.push(&chunk, muted.load(Ordering::Relaxed));
                    while let Some(p) = opus.next_packet() {
                        if pkt_tx.send(p).is_err() {
                            return;
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        tasks.push(tokio::spawn(async move {
            while let Some(p) = pkt_rx.recv().await {
                let sample = webrtc::media::Sample { data: bytes::Bytes::from(p), duration: audio::FRAME_DURATION, ..Default::default() };
                if audio_track.write_sample(&sample).await.is_err() {
                    break;
                }
            }
        }));
    }

    {
        let (emit, sid) = (emit.clone(), id.clone());
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let phase = match state {
                RTCPeerConnectionState::Connected => "connected",
                RTCPeerConnectionState::Failed => "failed",
                RTCPeerConnectionState::Disconnected => "disconnected",
                RTCPeerConnectionState::Closed => "closed",
                _ => "connecting",
            };
            emit("native-screen:state", json!({"sessionId": sid, "phase": phase}));
            Box::pin(async {})
        }));
    }

    let offer = async {
        let offer = pc.create_offer(None).await?;
        let mut gathered = pc.gathering_complete_promise().await;
        pc.set_local_description(offer).await?;
        // Host candidates only: gathering takes milliseconds, send one complete offer.
        let _ = tokio::time::timeout(Duration::from_secs(3), gathered.recv()).await;
        anyhow::Ok(pc.local_description().await.map(|d| d.sdp).unwrap_or_default())
    };
    let sdp = match offer.await {
        Ok(s) if !s.is_empty() => s,
        other => {
            for t in &tasks {
                t.abort();
            }
            *audio_tap().lock().unwrap() = None;
            handle.stop();
            let _ = pc.close().await;
            return Err(format!("WebRTC offer: {}", other.err().map(|e| e.to_string()).unwrap_or_else(|| "пустой SDP".into())));
        }
    };

    let result = json!({"ok": true, "sessionId": id, "offer": sdp, "encoder": started.encoder, "width": started.width, "height": started.height, "fps": cfg.fps});
    *sessions().lock().await = Some(Session {
        id,
        pc,
        ctrl,
        cfg,
        generation: 1,
        video: Some(handle),
        video_tx,
        audio_muted,
        encoder: started.encoder,
        width: started.width,
        height: started.height,
        tasks,
        last: (Instant::now(), 0, 0, 0, 0),
    });
    Ok(result)
}

pub async fn answer(arg: Value) -> Result<Value, String> {
    let sdp = arg.get("sdp").and_then(Value::as_str).unwrap_or("").to_string();
    let pc = sessions().lock().await.as_ref().map(|s| s.pc.clone()).ok_or("Нативная трансляция не запущена")?;
    let desc = RTCSessionDescription::answer(sdp).map_err(|e| e.to_string())?;
    pc.set_remote_description(desc).await.map_err(|e| e.to_string())?;
    Ok(json!({"ok": true}))
}

pub async fn ice(arg: Value) -> Result<Value, String> {
    let (candidate, mid, index) = match &arg {
        Value::String(c) => (c.clone(), None, None),
        o => (
            o.get("candidate").and_then(Value::as_str).unwrap_or("").to_string(),
            o.get("sdpMid").and_then(Value::as_str).map(str::to_string),
            o.get("sdpMLineIndex").and_then(Value::as_u64).map(|n| n as u16),
        ),
    };
    if candidate.is_empty() {
        return Ok(json!({"ok": false}));
    }
    let pc = sessions().lock().await.as_ref().map(|s| s.pc.clone()).ok_or("Нативная трансляция не запущена")?;
    pc.add_ice_candidate(RTCIceCandidateInit { candidate, sdp_mid: mid, sdp_mline_index: index, username_fragment: None }).await.map_err(|e| e.to_string())?;
    Ok(json!({"ok": true}))
}

/// Live changes. Bitrate / pause / audio apply at once; source, FPS or size restart
/// only the capture + encoder (the WebRTC connection and viewers stay).
pub async fn update(arg: Value) -> Result<Value, String> {
    let mut guard = sessions().lock().await;
    let s = guard.as_mut().ok_or("Нативная трансляция не запущена")?;
    if let Some(b) = bitrate_for(&arg) {
        s.ctrl.bitrate.store(b, Ordering::Relaxed);
    }
    if let Some(active) = arg.get("videoActive").and_then(Value::as_bool) {
        let was_paused = s.ctrl.paused.swap(!active, Ordering::SeqCst);
        if active && was_paused {
            s.ctrl.force_keyframe.store(true, Ordering::SeqCst);
        }
    }
    if let Some(enabled) = arg.get("audioEnabled").and_then(Value::as_bool) {
        s.audio_muted.store(!enabled, Ordering::Relaxed);
    }
    if let Some(id) = arg.get("audioSessionId").and_then(Value::as_str) {
        set_audio_capture(id);
    }
    let mut next = s.cfg.clone();
    if let Some(src) = arg.get("sourceId").and_then(Value::as_str).filter(|v| v.starts_with("monitor:") || v.starts_with("window:")) {
        next.source = src.to_string();
    }
    if let Some(fps) = arg.get("fps").and_then(Value::as_u64) {
        next.fps = fps.clamp(10, 144) as u32;
    }
    if arg.get("maxWidth").is_some() || arg.get("maxHeight").is_some() {
        (next.max_width, next.max_height) = box_for(&arg);
    }
    #[cfg(windows)]
    if next.source != s.cfg.source || next.fps != s.cfg.fps || next.max_width != s.cfg.max_width || next.max_height != s.cfg.max_height {
        let (c, x, t, g) = (next.clone(), s.ctrl.clone(), s.video_tx.clone(), s.generation + 1);
        let (handle, started) = tauri::async_runtime::spawn_blocking(move || video::start(c, x, g, t)).await.map_err(|e| e.to_string())??;
        if let Some(old) = s.video.replace(handle) {
            tauri::async_runtime::spawn_blocking(move || old.stop());
        }
        s.generation += 1;
        s.cfg = next;
        s.encoder = started.encoder;
        s.width = started.width;
        s.height = started.height;
    }
    Ok(json!({"ok": true, "width": s.width, "height": s.height, "fps": s.cfg.fps, "encoder": s.encoder}))
}

pub async fn stats() -> Result<Value, String> {
    let mut guard = sessions().lock().await;
    let Some(s) = guard.as_mut() else { return Ok(json!({"active": false})) };
    let now = Instant::now();
    let (frames, bytes, captured, dropped) =
        (s.ctrl.frames_out.load(Ordering::Relaxed), s.ctrl.bytes_out.load(Ordering::Relaxed), s.ctrl.captured.load(Ordering::Relaxed), s.ctrl.dropped.load(Ordering::Relaxed));
    let (t0, f0, b0, c0, d0) = s.last;
    let secs = now.duration_since(t0).as_secs_f64().max(0.001);
    // Rates over the last ~2 s at least, so a 1 s poll does not jitter.
    if secs >= 1.0 {
        s.last = (now, frames, bytes, captured, dropped);
    }
    Ok(json!({
        "active": true,
        "sessionId": s.id,
        "connection": s.pc.connection_state().to_string(),
        "encoder": s.encoder,
        "width": s.width,
        "height": s.height,
        "targetFps": s.cfg.fps,
        "fps": ((frames - f0) as f64 / secs * 10.0).round() / 10.0,
        "captureFps": ((captured - c0) as f64 / secs * 10.0).round() / 10.0,
        "droppedPerSec": ((dropped - d0) as f64 / secs * 10.0).round() / 10.0,
        "bitrateKbps": ((bytes - b0) as f64 * 8.0 / 1000.0 / secs).round(),
        "paused": s.ctrl.paused.load(Ordering::Relaxed),
    }))
}

/// Stop the given session only (a late stop from the page must not kill a newer one).
pub async fn stop_session(id: &str) -> Value {
    if !id.is_empty() && sessions().lock().await.as_ref().map(|s| s.id != id).unwrap_or(true) {
        return json!({"ok": false});
    }
    stop().await
}

pub async fn stop() -> Value {
    let session = sessions().lock().await.take();
    let Some(s) = session else { return json!({"ok": false}) };
    *audio_tap().lock().unwrap() = None;
    for t in &s.tasks {
        t.abort();
    }
    #[cfg(windows)]
    {
        if let Some(v) = s.video {
            let _ = tauri::async_runtime::spawn_blocking(move || v.stop()).await;
        }
        gpu_priority::restore();
    }
    let _ = s.pc.close().await;
    tracing::info!("Native screen: session {} stopped", s.id);
    json!({"ok": true})
}
