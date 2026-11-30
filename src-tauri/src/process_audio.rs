//! Scoped stream audio via the Windows 10 2004+ process-loopback virtual device.
//!
//! Native Rust replacement for `process-audio-helper.ps1`:
//! * whole screen → everything EXCEPT the PulseWire process tree (no voice feedback);
//! * a window    → ONLY the process tree owning that HWND.
//! Output: 48 kHz, stereo, s16le chunks delivered to a callback.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

pub type PcmSink = Box<dyn FnMut(&[u8]) + Send + 'static>;

pub struct Capture {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Capture {
    /// A capture driven by its own thread that exits once `stop` is set.
    pub fn from_thread(stop: Arc<AtomicBool>, thread: std::thread::JoinHandle<()>) -> Self {
        Capture { stop, thread: Some(thread) }
    }
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

pub enum Target {
    /// Capture this window's owning process tree (strict: refuse shared multi-window processes).
    Window(isize),
    /// Capture everything except this process tree.
    ExcludeProcess(u32),
    /// Capture only this process tree (an app picked from the audio-apps list).
    Process(u32),
}

pub struct Ready {
    pub pid: u32,
    pub include: bool,
}

/// Starts capturing on a dedicated MTA thread; returns once audio is flowing.
/// `on_error` is invoked (once) if the stream dies later.
pub fn start(target: Target, sink: PcmSink, on_error: Box<dyn FnOnce(String) + Send>) -> Result<(Capture, Ready), String> {
    #[cfg(windows)]
    {
        imp::start(target, sink, on_error)
    }
    #[cfg(not(windows))]
    {
        let _ = (target, sink, on_error);
        Err("Изолированный звук трансляции доступен только в Windows-клиенте".into())
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use windows::core::{implement, Interface, Ref, HRESULT};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WAIT_OBJECT_0};
    use windows::Win32::Media::Audio::*;
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, IAgileObject, COINIT_MULTITHREADED};
    use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowTextLengthW, GetWindowThreadProcessId, IsWindowVisible};
    use windows_core::{BOOL, IUnknown};

    #[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
    struct Completion {
        done: windows::Win32::Foundation::HANDLE,
    }
    impl IActivateAudioInterfaceCompletionHandler_Impl for Completion_Impl {
        fn ActivateCompleted(&self, _op: Ref<IActivateAudioInterfaceAsyncOperation>) -> windows::core::Result<()> {
            unsafe { SetEvent(self.done) }
        }
    }

    impl windows::Win32::System::Com::IAgileObject_Impl for Completion_Impl {}

    /// PROPVARIANT holding a VT_BLOB (layout-compatible with the Win32 struct on x64/x86).
    #[repr(C)]
    struct BlobVariant {
        vt: u16,
        r1: u16,
        r2: u16,
        r3: u16,
        size: u32,
        data: *mut core::ffi::c_void,
        _pad: usize,
    }
    const VT_BLOB: u16 = 65;

    fn hr_text(e: &windows::core::Error) -> String {
        format!("HRESULT=0x{:08X}", e.code().0 as u32)
    }

    unsafe fn activate(pid: u32, include: bool) -> Result<IAudioClient, String> {
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS { ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, ..Default::default() };
        params.Anonymous.ProcessLoopbackParams = AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
            TargetProcessId: pid,
            ProcessLoopbackMode: if include { PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE } else { PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE },
        };
        let blob = BlobVariant { vt: VT_BLOB, r1: 0, r2: 0, r3: 0, size: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32, data: &mut params as *mut _ as *mut _, _pad: 0 };
        let done = CreateEventW(None, true, false, None).map_err(|e| format!("CreateEvent failed: {}", hr_text(&e)))?;
        let handler: IActivateAudioInterfaceCompletionHandler = Completion { done }.into();
        let result = (|| {
            let op = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&blob as *const BlobVariant as *const PROPVARIANT), &handler)
                .map_err(|e| format!("ActivateAudioInterfaceAsync call failed: {}", hr_text(&e)))?;
            if WaitForSingleObject(done, 7000) != WAIT_OBJECT_0 {
                return Err("Windows timed out opening process audio loopback.".to_string());
            }
            let mut hr = HRESULT(0);
            let mut unknown: Option<IUnknown> = None;
            op.GetActivateResult(&mut hr, &mut unknown).map_err(|e| format!("ActivateAudioInterfaceAsync completion failed: {}", hr_text(&e)))?;
            if hr.is_err() {
                return Err(format!("ActivateAudioInterfaceAsync completion failed: HRESULT=0x{:08X}", hr.0 as u32));
            }
            unknown.ok_or_else(|| "Windows did not return an IAudioClient.".to_string())?.cast::<IAudioClient>().map_err(|e| format!("IAudioClient cast failed: {}", hr_text(&e)))
        })();
        let _ = CloseHandle(done);
        result
    }

    fn count_visible_windows(pid: u32) -> usize {
        struct Ctx {
            pid: u32,
            count: usize,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam.0 as *mut Ctx);
            if IsWindowVisible(hwnd).as_bool() && GetWindowTextLengthW(hwnd) > 0 {
                let mut owner = 0u32;
                if GetWindowThreadProcessId(hwnd, Some(&mut owner)) != 0 && owner == ctx.pid {
                    ctx.count += 1;
                }
            }
            BOOL(1)
        }
        let mut ctx = Ctx { pid, count: 0 };
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx as isize));
        }
        ctx.count
    }

    pub fn start(target: Target, mut sink: PcmSink, on_error: Box<dyn FnOnce(String) + Send>) -> Result<(Capture, Ready), String> {
        let (pid, include) = match target {
            Target::ExcludeProcess(pid) => (pid, false),
            Target::Process(pid) => (pid, true),
            Target::Window(hwnd) => {
                let mut pid = 0u32;
                let ok = unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut pid)) };
                if ok == 0 || pid == 0 {
                    return Err("Could not resolve PID from selected window HWND.".into());
                }
                let visible = count_visible_windows(pid);
                if visible > 1 {
                    return Err(format!("PW_SHARED_PROCESS_WINDOWS pid={pid} count={visible}. Windows process loopback cannot isolate audio between windows owned by the same process."));
                }
                (pid, true)
            }
        };
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let started_flag = Arc::new(AtomicBool::new(false));
        let thread = std::thread::Builder::new()
            .name("pulsewire-process-audio".into())
            .spawn(move || unsafe {
                let co = CoInitializeEx(None, COINIT_MULTITHREADED);
                let mut run = || -> Result<(), String> {
                    let client = activate(pid, include)?;
                    let format = WAVEFORMATEX { wFormatTag: 1, nChannels: 2, nSamplesPerSec: 48000, nAvgBytesPerSec: 48000 * 4, nBlockAlign: 4, wBitsPerSample: 16, cbSize: 0 };
                    let flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                    client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &format, None).map_err(|e| format!("IAudioClient.Initialize failed: {}", hr_text(&e)))?;
                    let capture: IAudioCaptureClient = client.GetService().map_err(|e| format!("IAudioClient.GetService failed: {}", hr_text(&e)))?;
                    let event = CreateEventW(None, false, false, None).map_err(|e| format!("CreateEvent failed: {}", hr_text(&e)))?;
                    client.SetEventHandle(event).map_err(|e| format!("IAudioClient.SetEventHandle failed: {}", hr_text(&e)))?;
                    client.Start().map_err(|e| format!("IAudioClient.Start failed: {}", hr_text(&e)))?;
                    started_flag.store(true, Ordering::SeqCst);
                    let _ = ready_tx.send(Ok(()));
                    let mut silence: Vec<u8> = Vec::new();
                    let result = loop {
                        if stop_thread.load(Ordering::SeqCst) {
                            break Ok(());
                        }
                        WaitForSingleObject(event, 200);
                        loop {
                            let next = match capture.GetNextPacketSize() {
                                Ok(n) => n,
                                Err(e) => return Err(format!("GetNextPacketSize failed: {}", hr_text(&e))),
                            };
                            if next == 0 {
                                break;
                            }
                            let mut data: *mut u8 = std::ptr::null_mut();
                            let mut frames = 0u32;
                            let mut bflags = 0u32;
                            if let Err(e) = capture.GetBuffer(&mut data, &mut frames, &mut bflags, None, None) {
                                return Err(format!("IAudioCaptureClient.GetBuffer failed: {}", hr_text(&e)));
                            }
                            let bytes = frames as usize * 4;
                            if bytes > 0 {
                                if (bflags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null() {
                                    if silence.len() < bytes {
                                        silence.resize(bytes, 0);
                                    }
                                    sink(&silence[..bytes]);
                                } else {
                                    sink(std::slice::from_raw_parts(data, bytes));
                                }
                            }
                            let _ = capture.ReleaseBuffer(frames);
                        }
                    };
                    let _ = client.Stop();
                    let _ = CloseHandle(event);
                    result
                };
                let outcome = run();
                if let Err(e) = &outcome {
                    if started_flag.load(Ordering::SeqCst) {
                        // The stream died after READY.
                        if !stop_thread.load(Ordering::SeqCst) {
                            on_error(e.clone());
                        }
                    } else {
                        let _ = ready_tx.send(Err(e.clone()));
                    }
                }
                if co.is_ok() {
                    CoUninitialize();
                }
            })
            .map_err(|e| e.to_string())?;
        match ready_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(Ok(())) => Ok((Capture { stop, thread: Some(thread) }, Ready { pid, include })),
            Ok(Err(e)) => {
                stop.store(true, Ordering::SeqCst);
                Err(e)
            }
            Err(_) => {
                stop.store(true, Ordering::SeqCst);
                Err("Windows не запустила захват звука за 15 секунд".into())
            }
        }
    }
}
