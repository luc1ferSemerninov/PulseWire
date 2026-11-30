//! Apps that are playing sound right now (an audio session on any output
//! device). Used for "stream only this app's sound", which is the reliable mode
//! when a mixer like Voicemeeter / SteelSeries Sonar re-plays every app's audio
//! (including PulseWire's voices) from its own process.

use serde_json::{json, Value};

/// Names of mixers that re-render other apps' audio; with them "everything
/// except PulseWire" leaks the call into the stream.
pub const MIXERS: [&str; 8] = ["voicemeeter", "voicemeeterpro", "voicemeeter8", "sonar", "steelseriesgg", "nahimic", "fxsound", "equalizerapo"];

#[cfg(windows)]
pub fn list() -> Value {
    use std::collections::BTreeMap;
    use windows::core::Interface;
    use windows::Win32::Media::Audio::{eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows::Win32::Foundation::CloseHandle;

    let own = std::process::id();
    let mut apps: BTreeMap<u32, String> = BTreeMap::new();
    let mut mixers: Vec<String> = Vec::new();
    unsafe {
        let co = CoInitializeEx(None, COINIT_MULTITHREADED);
        let mut run = || -> windows::core::Result<()> {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let devices = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            for i in 0..devices.GetCount()? {
                let Ok(dev) = devices.Item(i) else { continue };
                let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
                let Ok(sessions) = mgr.GetSessionEnumerator() else { continue };
                for j in 0..sessions.GetCount().unwrap_or(0) {
                    let Ok(ctl) = sessions.GetSession(j) else { continue };
                    let Ok(ctl2) = ctl.cast::<IAudioSessionControl2>() else { continue };
                    let Ok(pid) = ctl2.GetProcessId() else { continue };
                    if pid == 0 || pid == own || apps.contains_key(&pid) {
                        continue;
                    }
                    let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { continue };
                    let mut buf = [0u16; 520];
                    let mut len = buf.len() as u32;
                    let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
                    let _ = CloseHandle(h);
                    if !ok {
                        continue;
                    }
                    let path = String::from_utf16_lossy(&buf[..len as usize]);
                    let name = path.rsplit(['\\', '/']).next().unwrap_or(&path).to_string();
                    let stem = name.trim_end_matches(".exe").trim_end_matches(".EXE").to_string();
                    let lower = stem.to_lowercase();
                    if lower == "msedgewebview2" || lower == "pulsewire" || lower == "audiodg" {
                        continue;
                    }
                    if MIXERS.iter().any(|m| lower.contains(m)) {
                        mixers.push(stem.clone());
                    }
                    apps.insert(pid, stem);
                }
            }
            Ok(())
        };
        let _ = run();
        if co.is_ok() {
            CoUninitialize();
        }
    }
    mixers.sort();
    mixers.dedup();
    json!({
        "apps": apps.into_iter().map(|(pid, name)| json!({"pid": pid, "name": name, "id": format!("app:{pid}")})).collect::<Vec<_>>(),
        "mixers": mixers,
    })
}

#[cfg(not(windows))]
pub fn list() -> Value {
    json!({"apps": [], "mixers": []})
}

#[cfg(test)]
mod tests {
    #[test]
    #[ignore]
    fn print_audio_apps() {
        println!("{:#}", super::list());
    }
}
