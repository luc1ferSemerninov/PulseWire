//! Screen-share source list for the in-app picker.
//!
//! WebView2 always shows its own system picker for the actual video capture, so
//! the in-app list decides the *audio scope*: the first entry is "whole system
//! except PulseWire", the rest are top-level windows whose process audio is
//! captured in isolation (pick the same window in the system dialog).

use base64::Engine;
use serde_json::{json, Value};

fn svg_thumb(title: &str, subtitle: &str, accent: &str) -> String {
    let esc = |s: &str| s.chars().take(46).collect::<String>().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;");
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="360" height="203" viewBox="0 0 360 203"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#151a2c"/><stop offset="1" stop-color="#0a0d18"/></linearGradient></defs><rect width="360" height="203" rx="14" fill="url(#g)"/><rect x="18" y="18" width="324" height="132" rx="10" fill="none" stroke="{accent}" stroke-opacity=".55" stroke-width="2"/><text x="180" y="92" text-anchor="middle" font-family="Segoe UI,Arial" font-size="18" fill="#e8ebff">{}</text><text x="180" y="180" text-anchor="middle" font-family="Segoe UI,Arial" font-size="13" fill="{accent}">{}</text></svg>"##,
        esc(title),
        esc(subtitle)
    );
    format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(svg))
}

pub fn list() -> Vec<Value> {
    let mut out = vec![json!({
        "id": "screen:0:0", "name": "Экран или окно · звук системы без PulseWire", "displayId": "0", "sourceType": "screen",
        "thumbnail": svg_thumb("Системный выбор экрана/окна", "звук: всё, кроме PulseWire", "#6d5dfc"), "appIcon": ""
    })];
    #[cfg(windows)]
    for (hwnd, title) in imp::windows() {
        out.push(json!({
            "id": format!("window:{hwnd}:0"), "name": format!("{title} · звук только этого окна"), "displayId": "", "sourceType": "window",
            "thumbnail": svg_thumb(&title, "выбери это же окно в системном диалоге", "#35d59a"), "appIcon": ""
        }));
    }
    out
}

/// `window:<hwnd>:...` → hwnd.
pub fn hwnd_from_source_id(id: &str) -> Option<isize> {
    let raw = id.strip_prefix("window:")?.split(':').next()?.trim();
    if let Some(hex) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        i64::from_str_radix(hex, 16).ok().map(|v| v as isize)
    } else {
        raw.parse::<i64>().ok().map(|v| v as isize)
    }
}

#[cfg(windows)]
pub mod imp {
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::UI::WindowsAndMessaging::*;
    use windows_core::BOOL;

    pub fn windows() -> Vec<(isize, String)> {
        struct Ctx {
            me: u32,
            out: Vec<(isize, String)>,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam.0 as *mut Ctx);
            if !IsWindowVisible(hwnd).as_bool() {
                return BOOL(1);
            }
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            if ex & WS_EX_TOOLWINDOW.0 != 0 {
                return BOOL(1);
            }
            if GetWindow(hwnd, GW_OWNER).map(|o| !o.0.is_null()).unwrap_or(false) {
                return BOOL(1);
            }
            let mut cloaked = 0u32;
            if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, 4).is_ok() && cloaked != 0 {
                return BOOL(1);
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_ok() && (rect.right - rect.left < 80 || rect.bottom - rect.top < 60) {
                return BOOL(1);
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == ctx.me {
                return BOOL(1);
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return BOOL(1);
            }
            let mut buf = vec![0u16; len as usize + 1];
            let n = GetWindowTextW(hwnd, &mut buf);
            let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]).trim().to_string();
            if title.is_empty() || title == "Program Manager" {
                return BOOL(1);
            }
            ctx.out.push((hwnd.0 as isize, title));
            BOOL(1)
        }
        let mut ctx = Ctx { me: std::process::id(), out: vec![] };
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx as isize));
        }
        ctx.out.truncate(40);
        ctx.out
    }
}
