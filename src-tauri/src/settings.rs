//! Durable settings file (same location and schema as the Electron build, so
//! profiles, devices, hotkeys and per-user volumes survive the migration).

use pulsewire_core::signalling::avatar_data_regex;
use regex::Regex;
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::OnceLock;

pub struct SettingsStore {
    path: PathBuf,
    lock: tokio::sync::Mutex<()>,
}

fn num(v: &Value) -> Option<f64> {
    let n = match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }?;
    n.is_finite().then_some(n)
}
fn clampv(v: f64, min: f64, max: f64) -> Value {
    serde_json::json!(v.max(min).min(max))
}
fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

pub fn sanitize(patch: &Value) -> Map<String, Value> {
    let mut clean = Map::new();
    let Some(p) = patch.as_object() else { return clean };
    let str_of = |k: &str| p.get(k).and_then(Value::as_str);
    if let Some(profile) = p.get("profile").and_then(Value::as_object) {
        let g = |k: &str| profile.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let avatar = g("avatarData");
        let avatar_id = g("avatarId");
        clean.insert(
            "profile".into(),
            serde_json::json!({
                "displayName": take(g("displayName").trim(), 28),
                "avatarId": take(if avatar_id.trim().is_empty() { "initials" } else { avatar_id.trim() }, 40),
                "avatarData": if avatar.len() <= 96 * 1024 && avatar_data_regex().is_match(&avatar) { avatar } else { String::new() },
                "profileKey": take(g("profileKey").trim(), 80),
                "banner": if pulsewire_core::media_store::is_media_ref(&g("banner")) { g("banner") } else { String::new() }
            }),
        );
    }
    static ACCENT: OnceLock<Regex> = OnceLock::new();
    let accent_re = ACCENT.get_or_init(|| Regex::new(r"(?i)^#[0-9a-f]{6}$").unwrap());
    if let Some(t) = str_of("theme") {
        clean.insert("theme".into(), take(t.trim(), 32).into());
    }
    if let Some(t) = str_of("themeAccent") {
        let t = t.trim();
        clean.insert("themeAccent".into(), if accent_re.is_match(t) { t.to_lowercase() } else { String::new() }.into());
    }
    let ranges: [(&str, f64, f64); 10] = [
        ("themeSoundPercent", 0.0, 100.0),
        ("uiScalePercent", 80.0, 140.0),
        ("chatScalePercent", 80.0, 180.0),
        ("noiseStrengthPercent", 0.0, 100.0),
        ("micGainPercent", 0.0, 100.0),
        ("audioScaleVersion", 0.0, 9999.0),
        ("masterOutputPercent", 0.0, 100.0),
        ("screenFps", 30.0, 120.0),
        ("screenBitrateMbps", 2.0, 40.0),
        ("streamBufferMs", 0.0, 1000.0),
    ];
    for (k, min, max) in ranges {
        if let Some(v) = p.get(k).and_then(num) {
            clean.insert(k.into(), clampv(v, min, max));
        }
    }
    if let Some(t) = str_of("lastServer") {
        clean.insert("lastServer".into(), take(t.trim(), 255).into());
    }
    if let Some(list) = p.get("favoriteServers").and_then(Value::as_array) {
        let mut out: Vec<String> = Vec::new();
        for v in list {
            let s = match v {
                Value::String(s) => s.trim().to_string(),
                Value::Null => String::new(),
                other => other.to_string(),
            };
            if !s.is_empty() && !out.contains(&s) {
                out.push(s);
            }
        }
        out.truncate(20);
        clean.insert("favoriteServers".into(), out.into());
    }
    for (k, n) in [("settingsActiveTab", 32usize)] {
        if let Some(t) = str_of(k) {
            clean.insert(k.into(), take(t.trim(), n).into());
        }
    }
    for (k, n) in [("micDeviceId", 512usize), ("micDeviceLabel", 256), ("audioMode", 32), ("outputDeviceId", 512), ("screenResolution", 32), ("screenPriority", 16), ("screenCodec", 16), ("screenAudioApp", 64)] {
        if let Some(t) = str_of(k) {
            clean.insert(k.into(), take(t, n).into());
        }
    }
    for k in ["ownStreamPreview", "screenSystemAudio", "echoCancellation", "autoGain", "controlSoundsEnabled"] {
        if let Some(b) = p.get(k).and_then(Value::as_bool) {
            clean.insert(k.into(), b.into());
        }
    }
    if let Some(h) = p.get("hotkeys").and_then(Value::as_object) {
        let mut out = Map::new();
        for action in ["mute", "deafen", "screen", "games"] {
            let v = h.get(action).and_then(Value::as_str).unwrap_or("").trim().to_string();
            if !v.is_empty() && v.chars().count() <= 64 {
                out.insert(action.into(), v.into());
            }
        }
        clean.insert("hotkeys".into(), Value::Object(out));
    }
    for (k, max) in [("peerVolumes", 300.0), ("streamVolumes", 100.0)] {
        if let Some(m) = p.get(k).and_then(Value::as_object) {
            let mut out = Map::new();
            for (key, raw) in m.iter().take(256) {
                if let Some(n) = num(raw) {
                    out.insert(take(key, 160), clampv(n, 0.0, max));
                }
            }
            clean.insert(k.into(), Value::Object(out));
        }
    }
    clean
}

impl SettingsStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, lock: tokio::sync::Mutex::new(()) }
    }

    async fn read_unlocked(&self) -> Map<String, Value> {
        match tokio::fs::read(&self.path).await {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                let text = text.trim_start_matches('\u{feff}');
                match serde_json::from_str::<Value>(text) {
                    Ok(Value::Object(m)) => m,
                    _ => Map::new(),
                }
            }
            Err(_) => Map::new(),
        }
    }

    pub async fn read(&self) -> Map<String, Value> {
        let _g = self.lock.lock().await;
        self.read_unlocked().await
    }

    /// Serialized read-merge-write, exactly like the Electron `settingsWriteChain`.
    pub async fn write(&self, patch: &Value) -> anyhow::Result<Map<String, Value>> {
        let clean = sanitize(patch);
        let _g = self.lock.lock().await;
        let mut current = self.read_unlocked().await;
        for (k, v) in clean {
            current.insert(k, v);
        }
        current.insert("updatedAt".into(), Value::String(iso_now()));
        if let Some(dir) = self.path.parent() {
            tokio::fs::create_dir_all(dir).await?;
        }
        let tmp = self.path.with_extension("json.tmp");
        tokio::fs::write(&tmp, format!("{}\n", serde_json::to_string_pretty(&Value::Object(current.clone()))?)).await?;
        tokio::fs::rename(&tmp, &self.path).await?;
        Ok(current)
    }
}

pub fn iso_now() -> String {
    // Minimal RFC3339 (UTC) without pulling in chrono.
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let (h, m, s) = (rem / 3600, rem % 3600 / 60, rem % 60);
    // Civil-from-days (Howard Hinnant).
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}
