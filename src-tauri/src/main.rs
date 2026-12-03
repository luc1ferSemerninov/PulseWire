//! PulseWire desktop (Tauri v2). Replaces the Electron main process.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_mix;
mod audio_apps;
mod native_screen;
mod process_audio;
mod settings;
mod sources;
mod ui;
mod updater;

use pulsewire_core::host::{HostOptions, LocalHost};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::broadcast;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Set when the app really quits (tray "Выйти", updater restart). Otherwise the
/// window close button only hides PulseWire to the tray.
static QUITTING: AtomicBool = AtomicBool::new(false);
static TRAY_HINT_SHOWN: AtomicBool = AtomicBool::new(false);

pub fn quit_app(handle: &AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    handle.exit(0);
}

fn show_main_window(handle: &AppHandle) {
    if let Some(w) = handle.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    if let Some(shared) = handle.try_state::<Arc<Shared>>() {
        shared.emit("window:visibility-changed", json!(false));
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let show = MenuItem::with_id(app, "show", "Открыть PulseWire", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Выйти", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &sep, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("PulseWire")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[derive(Clone)]
pub enum DesktopEvent {
    Text(Arc<str>),
    Binary(Arc<[u8]>),
}

pub struct Shared {
    pub handle: AppHandle,
    pub token: String,
    pub events: broadcast::Sender<DesktopEvent>,
    pub host: Arc<LocalHost>,
    pub settings: settings::SettingsStore,
    audio: Mutex<HashMap<String, process_audio::Capture>>,
    pending_source: Mutex<Option<String>>,
    auto_state: Mutex<Value>,
    auto_running: AtomicBool,
    install_lock: tokio::sync::Mutex<()>,
}

impl Shared {
    pub fn emit(&self, channel: &str, payload: Value) {
        let text = json!({"channel": channel, "payload": payload}).to_string();
        let _ = self.events.send(DesktopEvent::Text(text.into()));
    }
    fn emitter(self: &Arc<Self>) -> updater::Emit {
        let me = self.clone();
        Arc::new(move |c: &str, p: Value| me.emit(c, p))
    }
    fn set_auto_state(&self, patch: Value) -> Value {
        let mut st = self.auto_state.lock().unwrap();
        if let (Some(obj), Some(p)) = (st.as_object_mut(), patch.as_object()) {
            for (k, v) in p {
                obj.insert(k.clone(), v.clone());
            }
            obj.insert("currentVersion".into(), VERSION.into());
            obj.insert("checkedAt".into(), settings::iso_now().into());
        }
        let snapshot = st.clone();
        drop(st);
        self.emit("update:auto-state", snapshot.clone());
        snapshot
    }
    fn window(&self) -> Option<tauri::WebviewWindow> {
        self.handle.get_webview_window("main")
    }
}

fn roaming_dir() -> PathBuf {
    std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("P2P Voice")
}

fn update_dir_candidates() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Ok(explicit) = std::env::var("PULSEWIRE_LOCAL_UPDATE_DIR") {
        if !explicit.trim().is_empty() {
            v.push(PathBuf::from(explicit.trim()));
        }
    }
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) {
        v.push(dir.join("update"));
        v.push(dir.join("server-update"));
    }
    v.push(roaming_dir().join("host-update"));
    v
}

fn local_update_dir() -> Option<PathBuf> {
    let c = update_dir_candidates();
    c.iter().find(|d| d.join("manifest.json").is_file() && d.join("client-update.zip").is_file()).cloned().or_else(|| c.first().cloned())
}

fn register_shortcuts(shared: &Arc<Shared>, shortcuts: &Value) -> Value {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let gs = shared.handle.global_shortcut();
    let _ = gs.unregister_all();
    let mut registered = serde_json::Map::new();
    for action in ["mute", "deafen", "screen", "games"] {
        let accel = shortcuts.get(action).and_then(Value::as_str).unwrap_or("").trim().to_string();
        if accel.is_empty() {
            registered.insert(action.into(), false.into());
            continue;
        }
        let me = shared.clone();
        let ok = gs
            .on_shortcut(accel.as_str(), move |_app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    me.emit("shortcut:action", json!(action));
                }
            })
            .map_err(|e| tracing::warn!("Shortcut {action} ({accel}) failed: {e}"))
            .is_ok();
        registered.insert(action.into(), ok.into());
    }
    let all = registered.values().all(|v| v.as_bool() == Some(true));
    json!({"ok": all, "registered": registered})
}

fn schedule_auto_update(shared: &Arc<Shared>, explicit: String, delay: Duration, install_now: bool) {
    let me = shared.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        if me.auto_running.swap(true, Ordering::SeqCst) {
            return;
        }
        let server = if explicit.trim().is_empty() { me.settings.read().await.get("lastServer").and_then(Value::as_str).unwrap_or("").to_string() } else { explicit };
        let _guard = me.install_lock.lock().await;
        let st = me.clone();
        let restarting = updater::auto_update(server, VERSION, install_now, me.emitter(), move |p| {
            st.set_auto_state(p);
        })
        .await;
        drop(_guard);
        me.auto_running.store(false, Ordering::SeqCst);
        if restarting {
            tokio::time::sleep(Duration::from_millis(500)).await;
            quit_app(&me.handle);
        }
    });
}

fn start_process_audio(shared: &Arc<Shared>, source_id: &str) -> Result<Value, String> {
    let source_type = if source_id.starts_with("apps:") {
        "apps"
    } else if source_id.starts_with("screen:") {
        "screen"
    } else if source_id.starts_with("app:") {
        "app"
    } else if source_id.starts_with("window:") {
        "window"
    } else {
        return Err("Неизвестный тип источника для audio capture".into());
    };
    let target = if source_type == "apps" {
        None
    } else if source_type == "app" {
        Some(process_audio::Target::Process(source_id[4..].parse::<u32>().map_err(|_| "Некорректный PID приложения".to_string())?))
    } else if source_type == "window" {
        Some(process_audio::Target::Window(sources::hwnd_from_source_id(source_id).ok_or("Не удалось определить HWND выбранного окна")?))
    } else {
        // Whole screen, "all system sound": everything EXCEPT PulseWire's own process tree.
        Some(process_audio::Target::ExcludeProcess(std::process::id()))
    };
    let session_id = uuid::Uuid::new_v4().to_string();
    let id_bytes = session_id.as_bytes().to_vec();
    let events = shared.events.clone();
    let tap_id = session_id.clone();
    let sink: process_audio::PcmSink = Box::new(move |pcm: &[u8]| {
        // The native stream publisher encodes the same PCM itself.
        native_screen::tap_pcm(&tap_id, pcm);
        if events.receiver_count() == 0 {
            return;
        }
        let mut frame = Vec::with_capacity(1 + id_bytes.len() + pcm.len());
        frame.push(id_bytes.len() as u8);
        frame.extend_from_slice(&id_bytes);
        frame.extend_from_slice(pcm);
        let _ = events.send(DesktopEvent::Binary(frame.into()));
    });
    let me = shared.clone();
    let sid = session_id.clone();
    let on_error: Box<dyn FnOnce(String) + Send> = Box::new(move |err: String| {
        me.audio.lock().unwrap().remove(&sid);
        me.emit("desktop:process-audio-state", json!({"sessionId": sid, "phase": "error", "error": err}));
    });
    let (capture, ready) = match target {
        Some(target) => process_audio::start(target, sink, on_error)?,
        None => {
            drop(on_error);
            (app_mix::start(sink)?, process_audio::Ready { pid: 0, include: true })
        }
    };
    shared.audio.lock().unwrap().insert(session_id.clone(), capture);
    let message = format!("pid={} mode={} rate=48000 channels=2 format=s16le", ready.pid, if ready.include { "include" } else { "exclude" });
    shared.emit("desktop:process-audio-state", json!({"sessionId": session_id, "phase": "ready", "message": message}));
    Ok(json!({"ok": true, "sessionId": session_id, "sampleRate": 48000, "channels": 2, "format": "s16le", "sourceType": source_type,
              "mode": if ready.include { "Include" } else { "Exclude" }, "message": message, "warning": ""}))
}

pub async fn dispatch(shared: Arc<Shared>, command: &str, arg: Value) -> Result<Value, String> {
    let arg_str = || match &arg {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    };
    match command {
        "get-info" => Ok(json!({"version": VERSION, "signalPort": shared.host.signal_port(), "hostRunning": shared.host.managed_running(), "turnRunning": shared.host.turn_running(),
                                "turnPort": shared.host.turn_port(), "platform": if cfg!(windows) { "win32" } else { std::env::consts::OS }, "runtime": "tauri"})),
        "host-status" => Ok(shared.host.get_status().await),
        "host-start" => shared.host.start().await,
        "settings-get" => Ok(Value::Object(shared.settings.read().await)),
        "settings-set" => shared.settings.write(&arg).await.map(Value::Object).map_err(|e| e.to_string()),
        "audio-apps" => Ok(tauri::async_runtime::spawn_blocking(audio_apps::list).await.map_err(|e| e.to_string())?),
        "get-sources" => Ok(Value::Array(tauri::async_runtime::spawn_blocking(sources::list).await.map_err(|e| e.to_string())?)),
        "select-source" => {
            let id = arg.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if id.is_empty() {
                return Ok(false.into());
            }
            *shared.pending_source.lock().unwrap() = Some(id);
            Ok(true.into())
        }
        "process-audio-start" => {
            let source_id = arg.get("sourceId").and_then(Value::as_str).unwrap_or("").to_string();
            if !source_id.starts_with("window:") && !source_id.starts_with("screen:") && !source_id.starts_with("app:") && !source_id.starts_with("apps:") {
                return Err("Некорректный источник audio capture".into());
            }
            let me = shared.clone();
            tauri::async_runtime::spawn_blocking(move || start_process_audio(&me, &source_id)).await.map_err(|e| e.to_string())?
        }
        "process-audio-stop" => {
            let id = arg_str();
            let capture = shared.audio.lock().unwrap().remove(&id);
            let ok = capture.is_some();
            if let Some(c) = capture {
                tauri::async_runtime::spawn_blocking(move || c.stop());
                shared.emit("desktop:process-audio-state", json!({"sessionId": id, "phase": "stopped"}));
            }
            Ok(json!({"ok": ok}))
        }
        "native-screen-supported" => Ok(native_screen::supported()),
        "native-screen-sources" => Ok(Value::Array(tauri::async_runtime::spawn_blocking(native_screen::sources).await.map_err(|e| e.to_string())?)),
        "native-screen-start" => {
            let me = shared.clone();
            native_screen::start(Arc::new(move |c: &str, p: Value| me.emit(c, p)), arg).await
        }
        "native-screen-answer" => native_screen::answer(arg).await,
        "native-screen-ice" => native_screen::ice(arg).await,
        "native-screen-update" => native_screen::update(arg).await,
        "native-screen-stats" => native_screen::stats().await,
        "native-screen-stop" => Ok(native_screen::stop_session(&arg_str()).await),
        "notify" => {
            use tauri_plugin_notification::NotificationExt;
            let title: String = arg.get("title").and_then(Value::as_str).unwrap_or("PulseWire").trim().chars().take(80).collect();
            let body: String = arg.get("body").and_then(Value::as_str).unwrap_or("").trim().chars().take(240).collect();
            if body.is_empty() {
                return Ok(json!({"ok": false}));
            }
            let title = if title.is_empty() { "PulseWire".to_string() } else { title };
            match shared.handle.notification().builder().title(title).body(body).show() {
                Ok(()) => Ok(json!({"ok": true})),
                Err(e) => Ok(json!({"ok": false, "error": e.to_string()})),
            }
        }
        "set-fullscreen" => {
            let Some(w) = shared.window() else { return Ok(json!({"ok": false})) };
            let enabled = arg.as_bool().unwrap_or(false);
            w.set_fullscreen(enabled).map_err(|e| e.to_string())?;
            let fs = w.is_fullscreen().unwrap_or(enabled);
            shared.emit("window:fullscreen-changed", json!(fs));
            Ok(json!({"ok": true, "fullscreen": fs}))
        }
        "set-zoom" => {
            let Some(w) = shared.window() else { return Ok(json!({"ok": false})) };
            let p = arg.as_f64().filter(|v| v.is_finite() && *v != 0.0).unwrap_or(100.0).clamp(80.0, 140.0);
            w.set_zoom(p / 100.0).map_err(|e| e.to_string())?;
            Ok(json!({"ok": true, "percent": p}))
        }
        "shortcuts-set" => Ok(register_shortcuts(&shared, &arg)),
        "update-check" => updater::check(&arg_str()).await,
        "update-install" => {
            let _guard = shared.install_lock.lock().await;
            let result = updater::install(&arg, shared.emitter()).await?;
            let handle = shared.handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(600)).await;
                quit_app(&handle);
            });
            Ok(result)
        }
        "update-auto" => {
            let explicit = arg_str().trim().to_string();
            if !explicit.is_empty() {
                let _ = shared.settings.write(&json!({"lastServer": explicit})).await;
            }
            schedule_auto_update(&shared, explicit, Duration::from_millis(100), true);
            let mut st = shared.auto_state.lock().unwrap().clone();
            st["scheduled"] = true.into();
            Ok(st)
        }
        "update-auto-status" => Ok(shared.auto_state.lock().unwrap().clone()),
        _ => Err(format!("Неизвестная команда desktopApi: {command}")),
    }
}

#[cfg(windows)]
fn grant_webview_permissions(window: &tauri::WebviewWindow, origin: String) {
    let _ = window.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use webview2_com::PermissionRequestedEventHandler;
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let origin = origin.clone();
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_sender, args: Option<ICoreWebView2PermissionRequestedEventArgs>| {
            if let Some(args) = args {
                let mut uri = windows::core::PWSTR::null();
                let trusted = args.Uri(&mut uri).is_ok() && {
                    let s = uri.to_string().unwrap_or_default();
                    windows::Win32::System::Com::CoTaskMemFree(Some(uri.0 as _));
                    s.starts_with(&origin)
                };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                let _ = args.PermissionKind(&mut kind);
                let allowed = trusted && (kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA || kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS || kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ || kind == COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY);
                if allowed {
                    let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                }
            }
            Ok(())
        }));
        let mut token = Default::default();
        let _ = core.add_PermissionRequested(&handler, &mut token);
    });
}

fn main() {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,turn=warn,webrtc_util=warn".into())).init();
    updater::cleanup_previous();

    let mut builder = tauri::Builder::default();
    // PULSEWIRE_MULTI_INSTANCE=1 lets a second copy run next to the installed one (testing).
    if std::env::var_os("PULSEWIRE_MULTI_INSTANCE").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main_window(app)));
    }
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let token = pulsewire_core::util::base64url(&pulsewire_core::util::random_bytes(24));
            let (events, _) = broadcast::channel(512);
            let host = LocalHost::new(HostOptions { update_dir: Some(Arc::new(local_update_dir)), ..Default::default() });
            let shared = Arc::new(Shared {
                handle: app.handle().clone(),
                token: token.clone(),
                events,
                host,
                settings: settings::SettingsStore::new(roaming_dir().join("p2p-voice-settings.json")),
                audio: Mutex::new(HashMap::new()),
                pending_source: Mutex::new(None),
                auto_state: Mutex::new(json!({"phase": "idle", "currentVersion": VERSION, "latestVersion": "", "server": "", "message": "", "error": "", "checkedAt": ""})),
                auto_running: AtomicBool::new(false),
                install_lock: tokio::sync::Mutex::new(()),
            });
            app.manage(shared.clone());
            let addr = tauri::async_runtime::block_on(ui::start(shared.clone()))?;
            let origin = format!("http://127.0.0.1:{}", addr.port());
            let bridge = include_str!("bridge.js").replace("__PW_ORIGIN__", &origin).replace("__PW_TOKEN__", &token);
            // Diagnostics: PULSEWIRE_TEST_URL=http://127.0.0.1:<port>/... opens a local test
            // page in the real PulseWire WebView2 (codec/encoder checks). Loopback only.
            let test_url = std::env::var("PULSEWIRE_TEST_URL").ok().filter(|u| u.starts_with("http://127.0.0.1:"));
            let url: tauri::Url = test_url.as_deref().unwrap_or(&origin).parse()?;
            let mut browser_args = String::from("--autoplay-policy=no-user-gesture-required --disable-features=WebRtcWgcRequireBorder,msWebOOUI,msPdfOOUI,msSmartScreenProtection");
            if let Ok(extra) = std::env::var("PULSEWIRE_EXTRA_BROWSER_ARGS") {
                browser_args.push(' ');
                browser_args.push_str(&extra);
            }
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("PulseWire")
                .inner_size(1440.0, 900.0)
                .min_inner_size(1080.0, 680.0)
                .background_color(tauri::window::Color(8, 11, 20, 255))
                .initialization_script(&bridge)
                .zoom_hotkeys_enabled(false)
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
                .additional_browser_args(&browser_args);
            let window = builder.build()?;
            #[cfg(windows)]
            grant_webview_permissions(&window, test_url.as_deref().map(|u| u.split('/').take(3).collect::<Vec<_>>().join("/")).unwrap_or_else(|| origin.clone()));
            if let Err(e) = build_tray(app) {
                tracing::warn!("Tray icon unavailable: {e}");
            }
            let me = shared.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Resized(_) => {
                    if let Some(w) = me.window() {
                        me.emit("window:visibility-changed", json!(w.is_minimized().unwrap_or(false)));
                    }
                }
                WindowEvent::Focused(true) => me.emit("window:visibility-changed", json!(false)),
                WindowEvent::CloseRequested { api, .. } if !QUITTING.load(Ordering::SeqCst) => {
                    api.prevent_close();
                    if let Some(w) = me.window() {
                        let _ = w.hide();
                    }
                    me.emit("window:visibility-changed", json!(true));
                    if !TRAY_HINT_SHOWN.swap(true, Ordering::SeqCst) {
                        use tauri_plugin_notification::NotificationExt;
                        let _ = me.handle.notification().builder().title("PulseWire работает в трее").body("Звонок продолжается. Открыть или выйти — через иконку в трее.").show();
                    }
                }
                _ => {}
            });
            // On start: install silently. While running: re-check GitHub every 20 min and
            // only announce new versions (never restart in the middle of a call).
            schedule_auto_update(&shared, String::new(), Duration::from_millis(900), true);
            let periodic = shared.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(20 * 60)).await;
                    schedule_auto_update(&periodic, String::new(), Duration::ZERO, false);
                }
            });
            tracing::info!("[PulseWire] {VERSION} (Rust/Tauri) ready at {origin}");
            #[cfg(debug_assertions)]
            tracing::debug!("[PulseWire] dev bridge token: {token}");
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build PulseWire")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(shared) = app.try_state::<Arc<Shared>>() {
                    let captures: Vec<_> = shared.audio.lock().unwrap().drain().map(|(_, c)| c).collect();
                    for c in captures {
                        c.stop();
                    }
                    let host = shared.host.clone();
                    tauri::async_runtime::block_on(async move {
                        tokio::time::timeout(Duration::from_secs(2), native_screen::stop()).await.ok();
                        tokio::time::timeout(Duration::from_secs(2), host.stop()).await.ok()
                    });
                }
            }
        });
}
