//! Apps that are playing sound right now (an audio session on any output
//! device). Used for stream audio:
//! * "only this app" — the user picks one;
//! * "apps" mode (default for a whole-screen share) — every app with an audio
//!   session is captured on its own and mixed, EXCEPT PulseWire, mixers
//!   (Voicemeeter, Sonar, …) and audiodg ("Listen to this device", which is how
//!   VB-Cable users hear their mic / the call). Those re-play the microphone and
//!   the call, which is why viewers heard themselves with "all system sound".

use serde_json::{json, Value};

/// Names of mixers that re-render other apps' audio; with them "everything
/// except PulseWire" leaks the call into the stream.
pub const MIXERS: [&str; 9] = ["voicemeeter", "voicemeeterpro", "voicemeeter8", "sonar", "steelseriesgg", "nahimic", "fxsound", "equalizerapo", "vbaudio"];

/// Never part of a stream: our own WebView2, the Windows audio graph
/// (Listen-to-this-device / effects) and system hosts.
const SKIP: [&str; 5] = ["msedgewebview2", "pulsewire", "audiodg", "svchost", "system"];

/// Calls and mic tools: they play the other people's voices or the user's own
/// microphone, so in "apps" mode they would bring the echo right back.
const VOICE_APPS: [&str; 22] = ["discord", "telegram", "teamspeak", "ts3client", "skype", "zoom", "teams", "ms-teams", "slack", "whatsapp", "viber", "mumble", "element", "signal", "mictuner", "nvidia broadcast", "broadcast", "krisp", "voicemod", "clownfish", "obs64", "obs"];

pub struct Session {
    pub pid: u32,
    pub name: String,
    pub mixer: bool,
}

#[cfg(windows)]
pub fn sessions() -> Vec<Session> {
    use std::collections::BTreeMap;
    use windows::core::Interface;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::{eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

    let own = std::process::id();
    let mut apps: BTreeMap<u32, Session> = BTreeMap::new();
    unsafe {
        let co = CoInitializeEx(None, COINIT_MULTITHREADED);
        let mut run = || -> windows::core::Result<()> {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let devices = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
            for i in 0..devices.GetCount()? {
                let Ok(dev) = devices.Item(i) else { continue };
                let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
                let Ok(list) = mgr.GetSessionEnumerator() else { continue };
                for j in 0..list.GetCount().unwrap_or(0) {
                    let Ok(ctl) = list.GetSession(j) else { continue };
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
                    let file = path.rsplit(['\\', '/']).next().unwrap_or(&path).to_string();
                    let name = file.strip_suffix(".exe").or_else(|| file.strip_suffix(".EXE")).unwrap_or(&file).to_string();
                    let lower = name.to_lowercase();
                    if SKIP.contains(&lower.as_str()) {
                        continue;
                    }
                    let mixer = MIXERS.iter().any(|m| lower.contains(m));
                    apps.insert(pid, Session { pid, name, mixer });
                }
            }
            Ok(())
        };
        let _ = run();
        if co.is_ok() {
            CoUninitialize();
        }
    }
    apps.into_values().collect()
}

#[cfg(not(windows))]
pub fn sessions() -> Vec<Session> {
    vec![]
}

/// pid -> parent pid for every running process.
#[cfg(windows)]
fn parents() -> std::collections::HashMap<u32, u32> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let mut map = std::collections::HashMap::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return map };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap, &mut e).is_ok() {
            loop {
                map.insert(e.th32ProcessID, e.th32ParentProcessID);
                if Process32NextW(snap, &mut e).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    map
}

#[cfg(not(windows))]
fn parents() -> std::collections::HashMap<u32, u32> {
    Default::default()
}

/// Processes to capture in "apps" mode: every non-mixer session, minus our own
/// process tree, minus processes whose ancestor is already captured (a process
/// tree capture includes its children, so both would double the sound).
pub fn capture_candidates() -> Vec<(u32, String)> {
    let list: Vec<Session> = sessions()
        .into_iter()
        .filter(|s| {
            let lower = s.name.to_lowercase();
            !s.mixer && !VOICE_APPS.iter().any(|v| lower == *v || lower.starts_with(v))
        })
        .collect();
    let parent = parents();
    let own = std::process::id();
    let pids: std::collections::HashSet<u32> = list.iter().map(|s| s.pid).collect();
    let ancestors = |pid: u32| {
        let mut out = vec![];
        let mut cur = pid;
        for _ in 0..32 {
            match parent.get(&cur) {
                Some(&p) if p != 0 && p != cur => {
                    out.push(p);
                    cur = p;
                }
                _ => break,
            }
        }
        out
    };
    list.into_iter()
        .filter(|s| {
            let up = ancestors(s.pid);
            !up.contains(&own) && !up.iter().any(|p| pids.contains(p))
        })
        .map(|s| (s.pid, s.name))
        .collect()
}

pub fn list() -> Value {
    let all = sessions();
    let mut mixers: Vec<String> = all.iter().filter(|s| s.mixer).map(|s| s.name.clone()).collect();
    mixers.sort();
    mixers.dedup();
    json!({
        "apps": all.iter().map(|s| json!({"pid": s.pid, "name": s.name, "id": format!("app:{}", s.pid)})).collect::<Vec<_>>(),
        "mixers": mixers,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    #[ignore]
    fn print_audio_apps() {
        println!("{}", super::list());
        println!("{:?}", super::capture_candidates());
    }
}
