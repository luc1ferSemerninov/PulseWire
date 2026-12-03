//! In-game overlay: a transparent, click-through, always-on-top window that
//! shows the voice channel (who is in it, who talks, who is muted / deafened /
//! streaming). It never takes focus, so the game keeps keyboard and mouse.
//!
//! Works over windowed and borderless-fullscreen games. Exclusive fullscreen
//! (old DirectX titles) draws over everything — Discord needs DLL injection
//! for that, which PulseWire does not do.
//!
//! The main window pushes the state (`overlay-state`), the host re-broadcasts
//! it as the `overlay:state` event to every page, the overlay page renders it.

use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};
use tauri::{Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

use crate::Shared;

pub struct Context {
    pub origin: String,
    pub bridge: String,
    pub browser_args: String,
}

/// Set once in `setup`: the overlay webview must use the same browser
/// arguments as the main one, or WebView2 refuses to create it.
pub static CONTEXT: OnceLock<Context> = OnceLock::new();

const LABEL: &str = "overlay";

pub fn apply(shared: &Arc<Shared>, arg: &Value) -> Result<Value, String> {
    let handle = &shared.handle;
    let enabled = arg.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    if !enabled {
        if let Some(w) = handle.get_webview_window(LABEL) {
            let _ = w.close();
        }
        return Ok(json!({"ok": true, "shown": false}));
    }
    let ctx = CONTEXT.get().ok_or("overlay is not ready yet")?;
    let corner = arg.get("corner").and_then(Value::as_str).unwrap_or("top-left");
    let width = arg.get("width").and_then(Value::as_f64).unwrap_or(300.0).clamp(200.0, 520.0);
    let height = 560.0;
    let window = match handle.get_webview_window(LABEL) {
        Some(w) => w,
        None => {
            let url: tauri::Url = format!("{}/overlay.html", ctx.origin).parse().map_err(|e| format!("{e}"))?;
            WebviewWindowBuilder::new(handle, LABEL, WebviewUrl::External(url))
                .title("PulseWire Overlay")
                .transparent(true)
                // after transparent(): it switches focus on, and the game must keep it
                .focused(false)
                .focusable(false)
                .decorations(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .shadow(false)
                .resizable(false)
                .visible(false)
                .inner_size(width, height)
                .background_color(tauri::window::Color(0, 0, 0, 0))
                .initialization_script(&ctx.bridge)
                .additional_browser_args(&ctx.browser_args)
                .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
                .build()
                .map_err(|e| e.to_string())?
        }
    };
    let monitor = window.primary_monitor().ok().flatten().or_else(|| window.current_monitor().ok().flatten()).ok_or("no monitor")?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (w, h) = ((width * scale) as i32, (height * scale) as i32);
    let margin = (16.0 * scale) as i32;
    let x = if corner.ends_with("right") { area.position.x + area.size.width as i32 - w - margin } else { area.position.x + margin };
    let y = if corner.starts_with("bottom") { area.position.y + area.size.height as i32 - h - margin } else { area.position.y + margin };
    let _ = window.set_size(tauri::LogicalSize::new(width, height));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let _ = window.set_ignore_cursor_events(true);
    let _ = window.set_always_on_top(true);
    window.show().map_err(|e| e.to_string())?;
    let _ = window.set_ignore_cursor_events(true);
    // re-send the latest state once the page is up
    shared.emit("overlay:config", arg.clone());
    Ok(json!({"ok": true, "shown": true}))
}
