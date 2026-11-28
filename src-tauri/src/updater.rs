//! Updates.
//!
//! Primary source: GitHub Releases of `GITHUB_REPO`. The latest release must
//! carry a `PulseWire.exe` asset (or `client-update.zip`); its version is the
//! tag (`v3.0.1` -> `3.0.1`) and its SHA-256 comes from the asset `digest`.
//!
//! Fallback (offline / LAN without internet):
//! A host serves `update/manifest.json` (`{version, path, sha256, size}`) and
//! `update/client-update.zip` containing a new `PulseWire.exe`. The client
//! downloads, verifies SHA-256/size, swaps its own executable (Windows allows
//! renaming a running .exe) and relaunches. `scripts/make-update.ps1` builds
//! such a package from a release build.

use pulsewire_core::signalling::DEFAULT_SIGNAL_PORT;
use pulsewire_core::util::compare_versions;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

const MAX_PACKAGE: u64 = 256 * 1024 * 1024;
pub const GITHUB_REPO: &str = "luc1ferSemerninov/PulseWire";

/// Latest GitHub release as a manifest: `{version, path(abs url), sha256, size, source, notes, releaseUrl}`.
pub async fn fetch_github_manifest() -> anyhow::Result<Value> {
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let res = http()
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .timeout(Duration::from_secs(10))
        .send()
        .await?;
    if res.status().as_u16() == 404 {
        anyhow::bail!("на GitHub ещё нет релизов");
    }
    if !res.status().is_success() {
        anyhow::bail!("GitHub ответил HTTP {}", res.status().as_u16());
    }
    let rel: Value = res.json().await?;
    let tag = rel["tag_name"].as_str().unwrap_or("").trim().to_string();
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    if version.is_empty() {
        anyhow::bail!("у релиза GitHub нет тега версии");
    }
    let assets = rel["assets"].as_array().cloned().unwrap_or_default();
    let pick = |name: &str| assets.iter().find(|a| a["name"].as_str().map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false)).cloned();
    let asset = pick("PulseWire.exe").or_else(|| pick("client-update.zip")).ok_or_else(|| anyhow::anyhow!("в релизе {tag} нет файла PulseWire.exe"))?;
    let sha = asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).unwrap_or("").to_string();
    Ok(json!({
        "version": version,
        "path": asset["browser_download_url"].as_str().unwrap_or(""),
        "sha256": sha,
        "size": asset["size"].as_u64().unwrap_or(0),
        "source": "github",
        "notes": rel["body"].as_str().unwrap_or(""),
        "releaseUrl": rel["html_url"].as_str().unwrap_or(""),
    }))
}

fn absolute_path(manifest: &mut Value, base_url: &str) {
    let path = manifest.get("path").and_then(Value::as_str).unwrap_or("/update/client-update.zip").to_string();
    let url = if path.starts_with("http://") || path.starts_with("https://") { path } else { format!("{base_url}{}{path}", if path.starts_with('/') { "" } else { "/" }) };
    manifest["path"] = url.into();
}

/// GitHub first, then the given host's `update/manifest.json`. `path` is always absolute.
pub async fn find_manifest(server_raw: &str) -> Result<(Value, String), String> {
    let gh_err = match fetch_github_manifest().await {
        Ok(m) => return Ok((m, "GitHub".into())),
        Err(e) => e.to_string(),
    };
    let Some(server) = resolve_server(server_raw) else { return Err(format!("GitHub: {gh_err}")) };
    match fetch_manifest(&server).await {
        Ok(mut m) => {
            absolute_path(&mut m, &server.base_url);
            Ok((m, server.endpoint))
        }
        Err(e) => Err(format!("GitHub: {gh_err}; хост {}: {e}", server.endpoint)),
    }
}

fn is_exe_url(url: &str) -> bool {
    reqwest::Url::parse(url).map(|u| u.path().to_ascii_lowercase().ends_with(".exe")).unwrap_or(false)
}

fn stage_exe(downloaded: &Path, dest: &Path) -> anyhow::Result<PathBuf> {
    let bytes = std::fs::read(downloaded)?;
    if bytes.len() < 64 * 1024 || &bytes[..2] != b"MZ" {
        anyhow::bail!("Скачанный PulseWire.exe повреждён");
    }
    std::fs::create_dir_all(dest)?;
    let out = dest.join("PulseWire.exe");
    std::fs::write(&out, bytes)?;
    Ok(out)
}

#[allow(dead_code)]
pub struct UpdateServer {
    pub host: String,
    pub port: u16,
    pub endpoint: String,
    pub base_url: String,
}

pub fn resolve_server(raw: &str) -> Option<UpdateServer> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let lower = raw.to_lowercase();
    let normalized = if lower.starts_with("ws:") {
        format!("http:{}", &raw[3..])
    } else if lower.starts_with("wss:") {
        format!("https:{}", &raw[4..])
    } else {
        raw.to_string()
    };
    let with_scheme = if normalized.to_lowercase().starts_with("http://") || normalized.to_lowercase().starts_with("https://") { normalized } else { format!("http://{normalized}") };
    let url = reqwest::Url::parse(&with_scheme).ok()?;
    let host = url.host_str()?.trim_matches(['[', ']']).to_string();
    if host.is_empty() {
        return None;
    }
    let port = url.port().unwrap_or(DEFAULT_SIGNAL_PORT);
    let scheme = if url.scheme() == "https" { "https" } else { "http" };
    let display = if host.contains(':') { format!("[{host}]") } else { host.clone() };
    Some(UpdateServer { endpoint: if port == DEFAULT_SIGNAL_PORT { host.clone() } else { format!("{host}:{port}") }, base_url: format!("{scheme}://{display}:{port}"), host, port })
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).user_agent(concat!("PulseWire/", env!("CARGO_PKG_VERSION"))).build().unwrap_or_default()
}

pub async fn fetch_manifest(server: &UpdateServer) -> anyhow::Result<Value> {
    let url = format!("{}/update/manifest.json?_pwn={}", server.base_url, pulsewire_core::util::now_ms());
    let res = http().get(url).header("Cache-Control", "no-cache").timeout(Duration::from_secs(7)).send().await?;
    if !res.status().is_success() {
        anyhow::bail!("HTTP {}", res.status().as_u16());
    }
    let manifest: Value = res.json().await?;
    if manifest.get("version").and_then(Value::as_str).map(str::trim).unwrap_or("").is_empty() {
        anyhow::bail!("manifest не содержит version");
    }
    Ok(manifest)
}

pub async fn check(raw: &str) -> Result<Value, String> {
    let (manifest, source) = find_manifest(raw).await?;
    let base = reqwest::Url::parse(manifest["path"].as_str().unwrap_or("")).ok();
    let host = base.as_ref().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let port = base.as_ref().and_then(|u| u.port_or_known_default()).unwrap_or(443);
    Ok(json!({"manifest": manifest, "host": host, "port": port, "endpoint": source, "baseUrl": base.map(|u| u.origin().ascii_serialization()).unwrap_or_default()}))
}

pub fn data_root() -> PathBuf {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("P2P Voice")
}

fn progress(emit: &Emit, stage: &str, message: &str, percent: Option<f64>) {
    emit("update:progress", json!({"stage": stage, "message": message, "percent": percent.map(|p| p.clamp(0.0, 100.0))}));
}

/// Remove `*.exe.old` left behind by a previous self-update.
///
/// Right after a self-update the previous version is still shutting down from
/// that `.exe.old` image. The file cannot be deleted while it runs, so this also
/// waits (up to ~15 s) for it to exit: otherwise the single-instance check would
/// hand off to the dying process, and WebView2 refuses a second browser on the
/// same profile with different arguments (HRESULT 0x8007139F).
pub fn cleanup_previous() {
    if let Ok(exe) = std::env::current_exe() {
        let old = exe.with_extension("exe.old");
        for _ in 0..50 {
            if !old.exists() || std::fs::remove_file(&old).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }
}

fn extract_exe(zip_path: &Path, dest: &Path) -> anyhow::Result<PathBuf> {
    let file = std::fs::File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    let mut best: Option<(usize, usize)> = None;
    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let name = entry.name().replace('\\', "/");
        if name.split('/').any(|p| p == "..") {
            continue;
        }
        if name.rsplit('/').next().map(|n| n.eq_ignore_ascii_case("PulseWire.exe")).unwrap_or(false) {
            let depth = name.matches('/').count();
            if best.map(|(_, d)| depth < d).unwrap_or(true) {
                best = Some((i, depth));
            }
        }
    }
    let (idx, _) = best.ok_or_else(|| anyhow::anyhow!("В архиве обновления нет PulseWire.exe (пакет от старого Electron-клиента?)"))?;
    let mut entry = archive.by_index(idx)?;
    std::fs::create_dir_all(dest)?;
    let out = dest.join("PulseWire.exe");
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut bytes)?;
    if bytes.len() < 64 * 1024 || &bytes[..2] != b"MZ" {
        anyhow::bail!("PulseWire.exe в архиве повреждён");
    }
    std::fs::write(&out, bytes)?;
    Ok(out)
}

async fn download(url: &str, version: &str, sha256: &str, size: u64, emit: &Emit) -> anyhow::Result<PathBuf> {
    let root = data_root().join("updates");
    tokio::fs::create_dir_all(&root).await?;
    let safe: String = version.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
    let ext = if is_exe_url(url) { "exe" } else { "zip" };
    let zip_path = root.join(format!("client-{safe}.{ext}"));
    let github = reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h.ends_with("github.com"))).unwrap_or(false);
    let mut last_err = anyhow::anyhow!("Не удалось скачать обновление после трёх попыток");
    for attempt in 1..=3u32 {
        progress(emit, "download", &if attempt == 1 { "Скачиваю обновление…".to_string() } else { format!("Повтор скачивания {attempt}/3…") }, Some(0.0));
        let run = async {
            let mut req_url = reqwest::Url::parse(url)?;
            if !github {
                req_url.query_pairs_mut().append_pair("_pwv", version).append_pair("_pwn", &format!("{}-{attempt}", pulsewire_core::util::now_ms()));
            }
            let res = http().get(req_url).header("Cache-Control", "no-cache").timeout(Duration::from_secs(300)).send().await?;
            if !res.status().is_success() {
                anyhow::bail!("Сервер обновлений ответил HTTP {}", res.status().as_u16());
            }
            let expected = if size > 0 { size } else { res.content_length().unwrap_or(0) };
            if expected > MAX_PACKAGE {
                anyhow::bail!("Пакет обновления слишком большой");
            }
            let mut bytes: Vec<u8> = Vec::with_capacity(expected as usize);
            let mut stream = res.bytes_stream();
            use futures_util::StreamExt;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk?;
                bytes.extend_from_slice(&chunk);
                if bytes.len() as u64 > MAX_PACKAGE {
                    anyhow::bail!("Пакет обновления слишком большой");
                }
                if expected > 0 {
                    let p = (bytes.len() as f64 * 100.0 / expected as f64).min(100.0).round();
                    progress(emit, "download", &format!("Скачиваю обновление… {p}%"), Some(p));
                } else {
                    progress(emit, "download", &format!("Скачано {:.1} МБ", bytes.len() as f64 / 1048576.0), None);
                }
            }
            if bytes.is_empty() {
                anyhow::bail!("Скачан пустой пакет обновления");
            }
            if size > 0 && bytes.len() as u64 != size {
                anyhow::bail!("Размер пакета не совпал: ожидалось {size}, получено {}", bytes.len());
            }
            progress(emit, "verify", "Проверяю SHA-256…", None);
            if !sha256.is_empty() {
                let actual = hex::encode(Sha256::digest(&bytes));
                if !actual.eq_ignore_ascii_case(sha256) {
                    anyhow::bail!("SHA-256 обновления не совпал (попытка {attempt}/3)");
                }
            }
            tokio::fs::write(&zip_path, &bytes).await?;
            Ok::<_, anyhow::Error>(())
        };
        match run.await {
            Ok(()) => return Ok(zip_path),
            Err(e) => {
                last_err = e;
                if attempt < 3 {
                    tokio::time::sleep(Duration::from_millis(attempt as u64 * 1500)).await;
                }
            }
        }
    }
    Err(last_err)
}

/// Download, verify, swap the executable and relaunch. Returns once the new
/// process has been spawned; the caller must exit shortly after.
pub async fn install(payload: &Value, emit: Emit) -> Result<Value, String> {
    if cfg!(debug_assertions) {
        return Err("Автообновление доступно только в release-сборке PulseWire".into());
    }
    let url = payload.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let version = payload.get("version").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let sha = payload.get("sha256").and_then(Value::as_str).unwrap_or("").to_string();
    let size = payload.get("size").and_then(Value::as_u64).unwrap_or(0);
    let parsed = reqwest::Url::parse(&url).map_err(|_| "Некорректный URL обновления".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Некорректный URL обновления".into());
    }
    let fail = |e: String, emit: &Emit| {
        progress(emit, "error", &format!("Ошибка обновления: {e}"), None);
        e
    };
    let zip_path = download(&url, &version, &sha, size, &emit).await.map_err(|e| fail(e.to_string(), &emit))?;
    let stage = data_root().join("updates").join(format!("stage-{}", version.replace(|c: char| !c.is_ascii_alphanumeric() && c != '.', "_")));
    let raw_exe = is_exe_url(&url);
    if !raw_exe {
        progress(&emit, "extract", "Распаковываю обновление во временную папку…", None);
    }
    let staged = tokio::task::spawn_blocking(move || if raw_exe { stage_exe(&zip_path, &stage) } else { extract_exe(&zip_path, &stage) })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| fail(e.to_string(), &emit))?;
    progress(&emit, "ready", &format!("Версия {version} скачана и проверена."), Some(100.0));

    let current = std::env::current_exe().map_err(|e| e.to_string())?;
    let old = current.with_extension("exe.old");
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&current, &old).map_err(|e| fail(format!("Не удалось освободить исполняемый файл: {e}"), &emit))?;
    if let Err(e) = std::fs::copy(&staged, &current) {
        let _ = std::fs::rename(&old, &current);
        return Err(fail(format!("Не удалось установить новую версию: {e}"), &emit));
    }
    progress(&emit, "restart", "Перезапускаю PulseWire…", Some(100.0));
    if let Err(e) = std::process::Command::new(&current).spawn() {
        let _ = std::fs::remove_file(&current);
        let _ = std::fs::rename(&old, &current);
        return Err(fail(format!("Новая версия не запустилась: {e}"), &emit));
    }
    Ok(json!({"ok": true, "restarting": true, "version": version, "installDir": current.parent().map(|p| p.display().to_string())}))
}

/// Background check: GitHub Releases first, then the last used host.
/// With `install_now == false` it only announces `phase: "available"`.
pub async fn auto_update(server_raw: String, current_version: &str, install_now: bool, emit: Emit, set_state: impl Fn(Value)) -> bool {
    if cfg!(debug_assertions) {
        set_state(json!({"phase": "skipped", "message": "Автообновление отключено в dev-режиме."}));
        return false;
    }
    set_state(json!({"phase": "checking", "server": "GitHub", "latestVersion": "", "message": "Проверяю обновления…", "error": ""}));
    let (manifest, source) = match find_manifest(&server_raw).await {
        Ok(v) => v,
        Err(msg) => {
            set_state(json!({"phase": "error", "message": format!("Автообновление: {msg}"), "error": msg}));
            return false;
        }
    };
    let latest = manifest["version"].as_str().unwrap_or("").trim().to_string();
    if compare_versions(&latest, current_version) != Ordering::Greater {
        set_state(json!({"phase": "current", "server": source, "latestVersion": latest, "message": format!("Версия {current_version} актуальна."), "error": ""}));
        return false;
    }
    if !install_now {
        set_state(json!({"phase": "available", "server": source, "latestVersion": latest, "manifest": manifest, "message": format!("Доступна версия {latest}. Нажми «Обновить и перезапустить»."), "error": ""}));
        return false;
    }
    set_state(json!({"phase": "installing", "server": source, "latestVersion": latest, "message": format!("Найдена {latest}. Скачиваю и устанавливаю автоматически…"), "error": ""}));
    let payload = json!({"url": manifest["path"], "version": latest, "sha256": manifest.get("sha256").and_then(Value::as_str).unwrap_or(""), "size": manifest.get("size").and_then(Value::as_u64).unwrap_or(0)});
    match install(&payload, emit).await {
        Ok(_) => {
            set_state(json!({"phase": "restarting", "message": format!("PulseWire {latest} установлен. Перезапускаю…"), "error": ""}));
            true
        }
        Err(e) => {
            set_state(json!({"phase": "error", "message": format!("Автообновление: {e}"), "error": e}));
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resolves_servers() {
        let s = resolve_server("26.1.2.3").unwrap();
        assert_eq!(s.base_url, "http://26.1.2.3:38475");
        assert_eq!(s.endpoint, "26.1.2.3");
        let s = resolve_server("ws://example.com:9000").unwrap();
        assert_eq!(s.base_url, "http://example.com:9000");
        assert_eq!(s.endpoint, "example.com:9000");
        assert!(resolve_server("").is_none());
    }
}

#[cfg(test)]
mod github_tests {
    /// Network test: `cargo test -p pulsewire -- --ignored github_latest --nocapture`
    #[tokio::test]
    #[ignore]
    async fn github_latest() {
        let m = super::fetch_github_manifest().await.expect("github manifest");
        println!("{m:#}");
        assert!(m["path"].as_str().unwrap().starts_with("https://"));
        assert_eq!(m["sha256"].as_str().unwrap().len(), 64);
    }
}
