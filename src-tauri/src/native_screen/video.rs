//! Native screen video pipeline (Windows):
//!
//!   Windows.Graphics.Capture (monitor or window, GPU texture)
//!     -> D3D11 video processor: BGRA -> NV12 + scale/letterbox, all on the GPU
//!     -> Media Foundation hardware H.264 encoder (NVENC / AMF / Quick Sync MFT)
//!     -> Annex-B access units to the WebRTC sender
//!
//! Everything runs on one dedicated high-priority thread with a fixed frame clock:
//! when the source has no new frame (static desktop, minimized window) the last
//! frame is encoded again, so viewers always get a steady frame rate. The process
//! raises its own GPU scheduling priority while streaming (see `gpu_priority`),
//! which is what keeps capture + encode alive while a game holds the GPU at 100 %.

use super::{Control, EncodedFrame, VideoConfig, VideoEvent};
use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;
use windows::core::{Interface, GUID};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HMODULE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_HIGHEST};
use windows::Win32::System::Variant::{VARIANT, VT_BOOL, VT_UI4};
use windows::Win32::System::WinRT::Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows_core::BOOL;

/// NV12 surfaces the encoder may still be reading while the next frame is converted.
const RING: usize = 6;
const BGRA: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

fn err(context: &str, e: windows::core::Error) -> String {
    format!("{context}: {} (0x{:08X})", e.message(), e.code().0 as u32)
}

// -----------------------------------------------------------------------------
// Sources
// -----------------------------------------------------------------------------

pub struct Monitor {
    pub handle: HMONITOR,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
    pub name: String,
}

pub fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn cb(h: HMONITOR, _: HDC, _: *mut RECT, lparam: LPARAM) -> BOOL {
        let out = &mut *(lparam.0 as *mut Vec<Monitor>);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(h, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO).as_bool() {
            let r = info.monitorInfo.rcMonitor;
            let len = info.szDevice.iter().position(|c| *c == 0).unwrap_or(info.szDevice.len());
            out.push(Monitor {
                handle: h,
                width: r.right - r.left,
                height: r.bottom - r.top,
                primary: info.monitorInfo.dwFlags & 1 != 0,
                name: String::from_utf16_lossy(&info.szDevice[..len]).trim_start_matches(r"\\.\").to_string(),
            });
        }
        BOOL(1)
    }
    let mut out: Vec<Monitor> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(cb), LPARAM(&mut out as *mut Vec<Monitor> as isize));
    }
    out
}

enum Target {
    Monitor(HMONITOR),
    Window(HWND),
}

fn parse_target(source: &str) -> Result<Target, String> {
    if let Some(rest) = source.strip_prefix("monitor:") {
        let index: usize = rest.split(':').next().unwrap_or("").parse().map_err(|_| "Некорректный номер монитора".to_string())?;
        let list = monitors();
        let m = list.get(index).or_else(|| list.iter().find(|m| m.primary)).ok_or("Монитор не найден")?;
        return Ok(Target::Monitor(m.handle));
    }
    if source.starts_with("window:") {
        let hwnd = crate::sources::hwnd_from_source_id(source).ok_or("Некорректное окно")?;
        return Ok(Target::Window(HWND(hwnd as *mut _)));
    }
    Err(format!("Неизвестный источник: {source}"))
}

// -----------------------------------------------------------------------------
// D3D11
// -----------------------------------------------------------------------------

fn create_device() -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
    let mut device = None;
    let mut ctx = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut ctx),
        )
        .map_err(|e| err("D3D11CreateDevice", e))?;
    }
    let (device, ctx) = (device.ok_or("D3D11: нет устройства")?, ctx.ok_or("D3D11: нет контекста")?);
    unsafe {
        // The encoder MFT uses the same device from its own threads.
        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
            let _ = mt.SetMultithreadProtected(true);
        }
        // Highest GPU thread priority for this device's work (needs no admin rights
        // up to 0, positive values are best effort).
        if let Ok(dxgi) = device.cast::<IDXGIDevice>() {
            if dxgi.SetGPUThreadPriority(7).is_err() {
                let _ = dxgi.SetGPUThreadPriority(0);
            }
        }
    }
    Ok((device, ctx))
}

fn adapter_luid(device: &ID3D11Device) -> Option<u64> {
    unsafe {
        let dxgi: IDXGIDevice = device.cast().ok()?;
        let desc = dxgi.GetAdapter().ok()?.GetDesc().ok()?;
        Some(((desc.AdapterLuid.HighPart as u32 as u64) << 32) | desc.AdapterLuid.LowPart as u64)
    }
}

fn texture(device: &ID3D11Device, w: u32, h: u32, format: DXGI_FORMAT, bind: D3D11_BIND_FLAG) -> windows::core::Result<ID3D11Texture2D> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: w,
        Height: h,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: bind.0 as u32,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    };
    let mut tex = None;
    unsafe { device.CreateTexture2D(&desc, None, Some(&mut tex))? };
    tex.ok_or_else(|| windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL))
}

// -----------------------------------------------------------------------------
// Capture (Windows.Graphics.Capture)
// -----------------------------------------------------------------------------

struct Capture {
    _item: GraphicsCaptureItem,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    winrt_device: IDirect3DDevice,
    size: SizeInt32,
    closed: Arc<AtomicBool>,
}

impl Capture {
    fn new(device: &ID3D11Device, target: &Target) -> Result<Self, String> {
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().map_err(|e| err("WGC недоступен", e))?;
        let item: GraphicsCaptureItem = unsafe {
            match target {
                Target::Monitor(h) => interop.CreateForMonitor(*h),
                Target::Window(w) => interop.CreateForWindow(*w),
            }
        }
        .map_err(|e| err("Не удалось захватить источник", e))?;
        let dxgi: IDXGIDevice = device.cast().map_err(|e| err("IDXGIDevice", e))?;
        let winrt_device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }.and_then(|i| i.cast()).map_err(|e| err("WinRT D3D device", e))?;
        let size = item.Size().map_err(|e| err("Размер источника", e))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err("Источник свёрнут или имеет нулевой размер".into());
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt_device, BGRA, 2, size).map_err(|e| err("Frame pool", e))?;
        let session = pool.CreateCaptureSession(&item).map_err(|e| err("Capture session", e))?;
        let _ = session.SetIsCursorCaptureEnabled(true);
        // Windows 11: no yellow frame around the captured area.
        let _ = session.SetIsBorderRequired(false);
        let closed = Arc::new(AtomicBool::new(false));
        let flag = closed.clone();
        let _ = item.Closed(&TypedEventHandler::new(move |_, _| {
            flag.store(true, Ordering::SeqCst);
            Ok(())
        }));
        session.StartCapture().map_err(|e| err("StartCapture", e))?;
        Ok(Capture { _item: item, pool, session, winrt_device, size, closed })
    }

    /// The newest frame since the last call (older queued frames are dropped).
    fn latest(&mut self) -> Option<Direct3D11CaptureFrame> {
        let mut last: Option<Direct3D11CaptureFrame> = None;
        while let Ok(frame) = self.pool.TryGetNextFrame() {
            if let Some(old) = last.replace(frame) {
                let _ = old.Close();
            }
        }
        last
    }

    fn resize(&mut self, size: SizeInt32) {
        if size.Width > 0 && size.Height > 0 && (size.Width != self.size.Width || size.Height != self.size.Height) && self.pool.Recreate(&self.winrt_device, BGRA, 2, size).is_ok() {
            self.size = size;
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

// -----------------------------------------------------------------------------
// BGRA -> NV12 (D3D11 video processor)
// -----------------------------------------------------------------------------

struct Converter {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    vdev: ID3D11VideoDevice,
    vctx: ID3D11VideoContext,
    out_w: u32,
    out_h: u32,
    /// Copy of the latest captured frame (the WGC buffer goes back to the pool at once).
    src: Option<(ID3D11Texture2D, u32, u32)>,
    proc: Option<(ID3D11VideoProcessorEnumerator, ID3D11VideoProcessor, ID3D11VideoProcessorInputView, Vec<ID3D11VideoProcessorOutputView>)>,
    nv12: Vec<ID3D11Texture2D>,
    next: usize,
}

impl Converter {
    fn new(device: &ID3D11Device, ctx: &ID3D11DeviceContext, out_w: u32, out_h: u32) -> Result<Self, String> {
        let vdev: ID3D11VideoDevice = device.cast().map_err(|e| err("Видеокарта не поддерживает D3D11 video", e))?;
        let vctx: ID3D11VideoContext = ctx.cast().map_err(|e| err("ID3D11VideoContext", e))?;
        let mut nv12 = Vec::with_capacity(RING);
        for _ in 0..RING {
            // VIDEO_ENCODER binding helps some drivers (Intel) take the surface without a copy.
            let t = texture(device, out_w, out_h, DXGI_FORMAT_NV12, D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER)
                .or_else(|_| texture(device, out_w, out_h, DXGI_FORMAT_NV12, D3D11_BIND_RENDER_TARGET))
                .map_err(|e| err("NV12 текстура", e))?;
            nv12.push(t);
        }
        Ok(Converter { device: device.clone(), ctx: ctx.clone(), vdev, vctx, out_w, out_h, src: None, proc: None, nv12, next: 0 })
    }

    /// Copy the captured texture's content area into our own source texture.
    fn ingest(&mut self, frame_tex: &ID3D11Texture2D, cw: u32, ch: u32) -> Result<(), String> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { frame_tex.GetDesc(&mut desc) };
        let (w, h) = (cw.min(desc.Width).max(2), ch.min(desc.Height).max(2));
        if self.src.as_ref().map(|(_, sw, sh)| (*sw, *sh)) != Some((w, h)) {
            let t = texture(&self.device, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE).map_err(|e| err("BGRA текстура", e))?;
            self.src = Some((t, w, h));
            self.proc = None;
        }
        let (src, _, _) = self.src.as_ref().unwrap();
        let region = D3D11_BOX { left: 0, top: 0, front: 0, right: w, bottom: h, back: 1 };
        unsafe { self.ctx.CopySubresourceRegion(src, 0, 0, 0, 0, frame_tex, 0, Some(&region)) };
        Ok(())
    }

    fn ensure_processor(&mut self) -> Result<(), String> {
        if self.proc.is_some() {
            return Ok(());
        }
        let (src, w, h) = self.src.as_ref().ok_or("нет кадра")?;
        let rate = DXGI_RATIONAL { Numerator: 60, Denominator: 1 };
        let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: rate,
            InputWidth: *w,
            InputHeight: *h,
            OutputFrameRate: rate,
            OutputWidth: self.out_w,
            OutputHeight: self.out_h,
            Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
        };
        unsafe {
            let enumr = self.vdev.CreateVideoProcessorEnumerator(&desc).map_err(|e| err("Video processor enumerator", e))?;
            let vp = self.vdev.CreateVideoProcessor(&enumr, 0).map_err(|e| err("Video processor", e))?;
            let in_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC: 0,
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_VPIV { MipSlice: 0, ArraySlice: 0 } },
            };
            let mut input = None;
            self.vdev.CreateVideoProcessorInputView(src, &enumr, &in_desc, Some(&mut input)).map_err(|e| err("Input view", e))?;
            let out_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 } },
            };
            let mut outputs = Vec::with_capacity(RING);
            for t in &self.nv12 {
                let mut view = None;
                self.vdev.CreateVideoProcessorOutputView(t, &enumr, &out_desc, Some(&mut view)).map_err(|e| err("Output view", e))?;
                outputs.push(view.ok_or("Output view")?);
            }
            // Full-range RGB in, BT.709 limited-range YUV out (what the H.264 VUI says).
            if let Ok(v1) = self.vctx.cast::<ID3D11VideoContext1>() {
                v1.VideoProcessorSetStreamColorSpace1(&vp, 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
                v1.VideoProcessorSetOutputColorSpace1(&vp, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
            }
            self.vctx.VideoProcessorSetStreamAutoProcessingMode(&vp, 0, false);
            self.vctx.VideoProcessorSetStreamFrameFormat(&vp, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
            // Fit the source into the output keeping its aspect ratio (black bars).
            let scale = (self.out_w as f64 / *w as f64).min(self.out_h as f64 / *h as f64);
            let (dw, dh) = (((*w as f64 * scale).round() as i32).min(self.out_w as i32), ((*h as f64 * scale).round() as i32).min(self.out_h as i32));
            let (dx, dy) = ((self.out_w as i32 - dw) / 2, (self.out_h as i32 - dh) / 2);
            self.vctx.VideoProcessorSetStreamSourceRect(&vp, 0, true, Some(&RECT { left: 0, top: 0, right: *w as i32, bottom: *h as i32 }));
            self.vctx.VideoProcessorSetStreamDestRect(&vp, 0, true, Some(&RECT { left: dx, top: dy, right: dx + dw, bottom: dy + dh }));
            self.vctx.VideoProcessorSetOutputTargetRect(&vp, true, Some(&RECT { left: 0, top: 0, right: self.out_w as i32, bottom: self.out_h as i32 }));
            let black = D3D11_VIDEO_COLOR { Anonymous: D3D11_VIDEO_COLOR_0 { RGBA: D3D11_VIDEO_COLOR_RGBA { R: 0.0, G: 0.0, B: 0.0, A: 1.0 } } };
            self.vctx.VideoProcessorSetOutputBackgroundColor(&vp, false, &black);
            self.proc = Some((enumr, vp, input.ok_or("Input view")?, outputs));
        }
        Ok(())
    }

    /// Convert the current source into the next NV12 ring slot; returns its index.
    fn convert(&mut self) -> Result<usize, String> {
        self.ensure_processor()?;
        let idx = self.next;
        self.next = (self.next + 1) % RING;
        let (_, vp, input, outputs) = self.proc.as_ref().unwrap();
        let stream = D3D11_VIDEO_PROCESSOR_STREAM { Enable: BOOL(1), pInputSurface: ManuallyDrop::new(Some(input.clone())), ..Default::default() };
        let streams = [stream];
        let r = unsafe { self.vctx.VideoProcessorBlt(vp, &outputs[idx], 0, &streams) };
        let [mut stream] = streams;
        unsafe { ManuallyDrop::drop(&mut stream.pInputSurface) };
        r.map_err(|e| err("VideoProcessorBlt", e))?;
        Ok(idx)
    }
}

// -----------------------------------------------------------------------------
// Encoder (Media Foundation hardware H.264 MFT, async)
// -----------------------------------------------------------------------------

fn variant_u32(v: u32) -> VARIANT {
    let mut var = VARIANT::default();
    unsafe {
        let inner = &mut *var.Anonymous.Anonymous;
        inner.vt = VT_UI4;
        inner.Anonymous.ulVal = v;
    }
    var
}

fn variant_bool(v: bool) -> VARIANT {
    let mut var = VARIANT::default();
    unsafe {
        let inner = &mut *var.Anonymous.Anonymous;
        inner.vt = VT_BOOL;
        inner.Anonymous.boolVal = windows::Win32::Foundation::VARIANT_BOOL(if v { -1 } else { 0 });
    }
    var
}

fn pack(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

struct Encoder {
    activate: IMFActivate,
    mft: IMFTransform,
    codec: Option<ICodecAPI>,
    events: IMFMediaEventGenerator,
    _manager: IMFDXGIDeviceManager,
    in_id: u32,
    out_id: u32,
    pub name: String,
    need_input: u32,
    seq_header: Vec<u8>,
}

impl Encoder {
    fn new(device: &ID3D11Device, w: u32, h: u32, fps: u32, bitrate: u32) -> Result<Self, String> {
        let input = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
        let output = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
        let mut list: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count = 0u32;
        unsafe {
            MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, Some(&input), Some(&output), &mut list, &mut count).map_err(|e| err("Поиск аппаратного кодера", e))?;
        }
        let mut activates: Vec<IMFActivate> = Vec::new();
        if !list.is_null() {
            unsafe {
                for i in 0..count as usize {
                    if let Some(a) = (*list.add(i)).take() {
                        activates.push(a);
                    }
                }
                CoTaskMemFree(Some(list as *const _));
            }
        }
        if activates.is_empty() {
            return Err("Аппаратный H.264-кодер не найден (обнови драйвер видеокарты)".into());
        }
        // The encoder on the same GPU as our D3D device first.
        let luid = adapter_luid(device);
        activates.sort_by_key(|a| unsafe { a.GetUINT64(&MFT_ENUM_ADAPTER_LUID).ok() } != luid);
        let mut errors = Vec::new();
        for activate in activates {
            let name = unsafe { friendly_name(&activate) };
            match unsafe { Self::configure(activate.clone(), device, w, h, fps, bitrate, name.clone()) } {
                Ok(enc) => return Ok(enc),
                Err(e) => {
                    tracing::warn!("Native screen: encoder {name} rejected: {e}");
                    errors.push(format!("{name}: {e}"));
                    unsafe {
                        let _ = activate.ShutdownObject();
                    }
                }
            }
        }
        Err(format!("Аппаратный кодер не запустился ({})", errors.join("; ")))
    }

    unsafe fn configure(activate: IMFActivate, device: &ID3D11Device, w: u32, h: u32, fps: u32, bitrate: u32, name: String) -> Result<Self, String> {
        let mft: IMFTransform = activate.ActivateObject().map_err(|e| err("ActivateObject", e))?;
        let attrs = mft.GetAttributes().map_err(|e| err("GetAttributes", e))?;
        if attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) == 0 {
            return Err("не асинхронный MFT".into());
        }
        attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1).map_err(|e| err("ASYNC_UNLOCK", e))?;
        let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);

        let mut token = 0u32;
        let mut manager = None;
        MFCreateDXGIDeviceManager(&mut token, &mut manager).map_err(|e| err("DXGI device manager", e))?;
        let manager = manager.ok_or("DXGI device manager")?;
        manager.ResetDevice(device, token).map_err(|e| err("ResetDevice", e))?;
        mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize).map_err(|e| err("SET_D3D_MANAGER", e))?;

        let (mut ins, mut outs) = ([0u32], [0u32]);
        let (in_id, out_id) = if mft.GetStreamIDs(&mut ins, &mut outs).is_ok() { (ins[0], outs[0]) } else { (0, 0) };

        let codec: Option<ICodecAPI> = mft.cast().ok();
        if let Some(c) = &codec {
            // Low-latency CBR, no B-frames: what real-time game streaming needs.
            let _ = c.SetValue(&CODECAPI_AVEncCommonRateControlMode, &variant_u32(eAVEncCommonRateControlMode_CBR.0 as u32));
            let _ = c.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &variant_u32(bitrate));
            let _ = c.SetValue(&CODECAPI_AVLowLatencyMode, &variant_bool(true));
            let _ = c.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &variant_u32(0));
            let _ = c.SetValue(&CODECAPI_AVEncMPVGOPSize, &variant_u32(fps * 4));
            // Prefer speed: the GPU is shared with a game.
            let _ = c.SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &variant_u32(33));
            // ~half a second of VBV keeps quality up without long bursts.
            let _ = c.SetValue(&CODECAPI_AVEncCommonBufferSize, &variant_u32(bitrate / 2));
        }

        let out_type = MFCreateMediaType().map_err(|e| err("MFCreateMediaType", e))?;
        out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| err("type", e))?;
        out_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(|e| err("type", e))?;
        out_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate).map_err(|e| err("type", e))?;
        out_type.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(|e| err("type", e))?;
        out_type.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).map_err(|e| err("type", e))?;
        out_type.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(|e| err("type", e))?;
        out_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(|e| err("type", e))?;
        let _ = out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32);
        let _ = out_type.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
        let _ = out_type.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
        let _ = out_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
        let _ = out_type.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32);
        mft.SetOutputType(out_id, &out_type, 0).map_err(|e| err("SetOutputType", e))?;

        let mut in_type = None;
        for k in 0..64 {
            let Ok(t) = mft.GetInputAvailableType(in_id, k) else { break };
            if t.GetGUID(&MF_MT_SUBTYPE).ok() == Some(MFVideoFormat_NV12) {
                in_type = Some(t);
                break;
            }
        }
        let in_type = match in_type {
            Some(t) => t,
            None => {
                let t = MFCreateMediaType().map_err(|e| err("MFCreateMediaType", e))?;
                t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(|e| err("type", e))?;
                t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(|e| err("type", e))?;
                t
            }
        };
        in_type.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(|e| err("type", e))?;
        in_type.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).map_err(|e| err("type", e))?;
        let _ = in_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32);
        mft.SetInputType(in_id, &in_type, 0).map_err(|e| err("SetInputType", e))?;

        let events: IMFMediaEventGenerator = mft.cast().map_err(|e| err("IMFMediaEventGenerator", e))?;
        let _ = mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0).map_err(|e| err("BEGIN_STREAMING", e))?;
        mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0).map_err(|e| err("START_OF_STREAM", e))?;
        let mut enc = Encoder { activate, mft, codec, events, _manager: manager, in_id, out_id, name, need_input: 0, seq_header: vec![] };
        enc.refresh_seq_header();
        Ok(enc)
    }

    fn refresh_seq_header(&mut self) {
        unsafe {
            if let Ok(t) = self.mft.GetOutputCurrentType(self.out_id) {
                if let Ok(size) = t.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER) {
                    let mut buf = vec![0u8; size as usize];
                    if t.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut buf, None).is_ok() {
                        self.seq_header = buf;
                    }
                }
            }
        }
    }

    fn set_u32(&self, key: &GUID, v: u32) {
        if let Some(c) = &self.codec {
            unsafe {
                let _ = c.SetValue(key, &variant_u32(v));
            }
        }
    }

    /// Handle every queued MFT event; encoded frames go to `sink`.
    fn pump(&mut self, sink: &mut dyn FnMut(Vec<u8>, bool, i64)) -> Result<(), String> {
        loop {
            let event = match unsafe { self.events.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(e) => e,
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => return Ok(()),
                Err(e) => return Err(err("Кодер", e)),
            };
            let kind = unsafe { event.GetType() }.unwrap_or(0);
            if kind == METransformNeedInput.0 as u32 {
                self.need_input += 1;
            } else if kind == METransformHaveOutput.0 as u32 {
                self.output(sink)?;
            }
        }
    }

    fn output(&mut self, sink: &mut dyn FnMut(Vec<u8>, bool, i64)) -> Result<(), String> {
        let mut buffers = [MFT_OUTPUT_DATA_BUFFER { dwStreamID: self.out_id, pSample: ManuallyDrop::new(None), dwStatus: 0, pEvents: ManuallyDrop::new(None) }];
        let mut status = 0u32;
        let r = unsafe { self.mft.ProcessOutput(0, &mut buffers, &mut status) };
        let sample = unsafe { ManuallyDrop::take(&mut buffers[0].pSample) };
        drop(unsafe { ManuallyDrop::take(&mut buffers[0].pEvents) });
        match r {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                unsafe {
                    if let Ok(t) = self.mft.GetOutputAvailableType(self.out_id, 0) {
                        let _ = self.mft.SetOutputType(self.out_id, &t, 0);
                    }
                }
                self.refresh_seq_header();
                return Ok(());
            }
            Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
            Err(e) => return Err(err("ProcessOutput", e)),
        }
        let Some(sample) = sample else { return Ok(()) };
        unsafe {
            let pts = sample.GetSampleTime().unwrap_or(0);
            let clean = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
            let buffer = sample.ConvertToContiguousBuffer().map_err(|e| err("ConvertToContiguousBuffer", e))?;
            let mut ptr: *mut u8 = std::ptr::null_mut();
            let mut len = 0u32;
            buffer.Lock(&mut ptr, None, Some(&mut len)).map_err(|e| err("Lock", e))?;
            let mut data = std::slice::from_raw_parts(ptr, len as usize).to_vec();
            let _ = buffer.Unlock();
            let key = clean || has_nal(&data, 5);
            // Some encoders keep SPS/PPS only in the media type: viewers need them inline.
            if key && !has_nal(&data, 7) && !self.seq_header.is_empty() {
                let mut with = self.seq_header.clone();
                with.extend_from_slice(&data);
                data = with;
            }
            if !data.is_empty() {
                sink(data, key, pts);
            }
        }
        Ok(())
    }

    fn submit(&mut self, tex: &ID3D11Texture2D, pts: i64, duration: i64, keyframe: bool) -> Result<bool, String> {
        if self.need_input == 0 {
            return Ok(false);
        }
        if keyframe {
            self.set_u32(&CODECAPI_AVEncVideoForceKeyFrame, 1);
        }
        unsafe {
            let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, tex, 0, false).map_err(|e| err("DXGI surface buffer", e))?;
            if let Ok(b2) = buffer.cast::<IMF2DBuffer>() {
                if let Ok(len) = b2.GetContiguousLength() {
                    let _ = buffer.SetCurrentLength(len);
                }
            }
            let sample = MFCreateSample().map_err(|e| err("MFCreateSample", e))?;
            sample.AddBuffer(&buffer).map_err(|e| err("AddBuffer", e))?;
            sample.SetSampleTime(pts).map_err(|e| err("SetSampleTime", e))?;
            sample.SetSampleDuration(duration).map_err(|e| err("SetSampleDuration", e))?;
            self.mft.ProcessInput(self.in_id, &sample, 0).map_err(|e| err("ProcessInput", e))?;
        }
        self.need_input -= 1;
        Ok(true)
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            let _ = self.activate.ShutdownObject();
        }
    }
}

unsafe fn friendly_name(a: &IMFActivate) -> String {
    let mut ptr = windows::core::PWSTR::null();
    let mut len = 0u32;
    if a.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut ptr, &mut len).is_ok() && !ptr.is_null() {
        let s = ptr.to_string().unwrap_or_default();
        CoTaskMemFree(Some(ptr.0 as *const _));
        s
    } else {
        "H.264 encoder".into()
    }
}

/// Annex-B: is there a NAL unit of `kind` (5 = IDR, 7 = SPS)?
pub fn has_nal(data: &[u8], kind: u8) -> bool {
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0 && data[i + 1] == 0 && (data[i + 2] == 1 || (data[i + 2] == 0 && data[i + 3] == 1)) {
            let start = if data[i + 2] == 1 { i + 3 } else { i + 4 };
            if start < data.len() && data[start] & 0x1f == kind {
                return true;
            }
            i = start;
        } else {
            i += 1;
        }
    }
    false
}

// -----------------------------------------------------------------------------
// Pipeline thread
// -----------------------------------------------------------------------------

pub struct Started {
    pub encoder: String,
    pub width: u32,
    pub height: u32,
}

pub struct VideoHandle {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl VideoHandle {
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Output size: the source fitted into the chosen box (never upscaled), even numbers.
fn output_size(src_w: i32, src_h: i32, max_w: u32, max_h: u32) -> (u32, u32) {
    let (sw, sh) = (src_w.max(2) as f64, src_h.max(2) as f64);
    let scale = if max_w == 0 || max_h == 0 { 1.0 } else { (max_w as f64 / sw).min(max_h as f64 / sh).min(1.0) };
    let even = |v: f64| ((v.round() as u32) & !1).max(64);
    (even(sw * scale), even(sh * scale))
}

pub fn start(cfg: VideoConfig, ctrl: Arc<Control>, generation: u32, out: UnboundedSender<VideoEvent>) -> Result<(VideoHandle, Started), String> {
    let stop = Arc::new(AtomicBool::new(false));
    let (init_tx, init_rx) = std::sync::mpsc::channel::<Result<Started, String>>();
    let stop_flag = stop.clone();
    let thread = std::thread::Builder::new()
        .name("pw-native-video".into())
        .spawn(move || unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
            let mf = MFStartup(MF_VERSION, MFSTARTUP_LITE).is_ok();
            let _ = windows::Win32::Media::timeBeginPeriod(1);
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
            run(&cfg, &ctrl, generation, &stop_flag, &out, init_tx);
            let _ = windows::Win32::Media::timeEndPeriod(1);
            if mf {
                let _ = MFShutdown();
            }
            RoUninitialize();
        })
        .map_err(|e| e.to_string())?;
    match init_rx.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok(started)) => Ok((VideoHandle { stop, thread: Some(thread) }, started)),
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => {
            stop.store(true, Ordering::SeqCst);
            Err("Захват не ответил вовремя".into())
        }
    }
}

fn run(cfg: &VideoConfig, ctrl: &Control, generation: u32, stop: &AtomicBool, out: &UnboundedSender<VideoEvent>, init: std::sync::mpsc::Sender<Result<Started, String>>) {
    let setup = (|| -> Result<_, String> {
        let target = parse_target(&cfg.source)?;
        let (device, ctx) = create_device()?;
        let capture = Capture::new(&device, &target)?;
        let (w, h) = output_size(capture.size.Width, capture.size.Height, cfg.max_width, cfg.max_height);
        let converter = Converter::new(&device, &ctx, w, h)?;
        let encoder = Encoder::new(&device, w, h, cfg.fps, ctrl.bitrate.load(Ordering::Relaxed))?;
        Ok((device, capture, converter, encoder, w, h))
    })();
    let (_device, mut capture, mut converter, mut encoder, w, h) = match setup {
        Ok(v) => v,
        Err(e) => {
            let _ = init.send(Err(e));
            return;
        }
    };
    tracing::info!("Native screen: {} {}x{}@{} via {}", cfg.source, w, h, cfg.fps, encoder.name);
    let _ = init.send(Ok(Started { encoder: encoder.name.clone(), width: w, height: h }));

    let fps = cfg.fps.clamp(10, 240);
    let interval = Duration::from_nanos(1_000_000_000 / fps as u64);
    let duration_100ns = 10_000_000 / fps as i64;
    let started = Instant::now();
    let mut next_tick = Instant::now();
    let mut last_slot: Option<usize> = None;
    let mut bitrate = ctrl.bitrate.load(Ordering::Relaxed);
    let mut first = true;
    let mut sink = |data: Vec<u8>, keyframe: bool, pts: i64| {
        ctrl.frames_out.fetch_add(1, Ordering::Relaxed);
        ctrl.bytes_out.fetch_add(data.len() as u64, Ordering::Relaxed);
        let _ = out.send(VideoEvent::Frame(EncodedFrame { data, keyframe, pts, generation, nominal_100ns: duration_100ns }));
    };

    let fail = |e: String| {
        tracing::warn!("Native screen pipeline stopped: {e}");
        let _ = out.send(VideoEvent::Error(e));
    };

    while !stop.load(Ordering::Relaxed) {
        if capture.closed.load(Ordering::Relaxed) {
            let _ = out.send(VideoEvent::Ended);
            break;
        }
        if let Err(e) = encoder.pump(&mut sink) {
            fail(e);
            break;
        }
        let want = ctrl.bitrate.load(Ordering::Relaxed);
        if want != bitrate {
            bitrate = want;
            encoder.set_u32(&CODECAPI_AVEncCommonMeanBitRate, want);
            encoder.set_u32(&CODECAPI_AVEncCommonBufferSize, want / 2);
        }

        let now = Instant::now();
        if now >= next_tick {
            // Fell far behind (system stall): restart the clock instead of bursting.
            if now.duration_since(next_tick) > interval * 3 {
                next_tick = now;
            }
            next_tick += interval;
            if let Some(frame) = capture.latest() {
                let processed = (|| -> Result<(), String> {
                    let content = frame.ContentSize().map_err(|e| err("ContentSize", e))?;
                    let surface = frame.Surface().map_err(|e| err("Surface", e))?;
                    let access: IDirect3DDxgiInterfaceAccess = surface.cast().map_err(|e| err("DXGI access", e))?;
                    let tex: ID3D11Texture2D = unsafe { access.GetInterface() }.map_err(|e| err("Texture", e))?;
                    converter.ingest(&tex, content.Width.max(2) as u32, content.Height.max(2) as u32)?;
                    capture.resize(content);
                    Ok(())
                })();
                let _ = frame.Close();
                match processed.and_then(|_| converter.convert()) {
                    Ok(slot) => {
                        last_slot = Some(slot);
                        ctrl.captured.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(e) => {
                        fail(e);
                        break;
                    }
                }
            }
            if let (Some(slot), false) = (last_slot, ctrl.paused.load(Ordering::Relaxed)) {
                let keyframe = first || ctrl.force_keyframe.swap(false, Ordering::SeqCst);
                let pts = started.elapsed().as_nanos() as i64 / 100;
                match encoder.submit(&converter.nv12[slot], pts, duration_100ns, keyframe) {
                    Ok(true) => first = false,
                    Ok(false) => {
                        // Encoder still busy with the previous frame: skip this tick.
                        ctrl.dropped.fetch_add(1, Ordering::Relaxed);
                        if keyframe {
                            ctrl.force_keyframe.store(true, Ordering::SeqCst);
                        }
                    }
                    Err(e) => {
                        fail(e);
                        break;
                    }
                }
            }
        }
        let wait = next_tick.saturating_duration_since(Instant::now()).min(Duration::from_millis(1));
        if !wait.is_zero() {
            std::thread::sleep(wait);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nal_scan() {
        assert!(has_nal(&[0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x65, 9], 5));
        assert!(has_nal(&[0, 0, 0, 1, 0x67, 1, 2], 7));
        assert!(!has_nal(&[0, 0, 0, 1, 0x41, 1, 2], 5));
    }

    #[test]
    fn fits_box_without_upscaling() {
        assert_eq!(output_size(2560, 1440, 1920, 1080), (1920, 1080));
        assert_eq!(output_size(1280, 720, 1920, 1080), (1280, 720));
        assert_eq!(output_size(3440, 1440, 1920, 1080), (1920, 804));
        assert_eq!(output_size(1001, 601, 0, 0), (1000, 600));
    }
}
