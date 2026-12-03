//! Raise PulseWire's GPU scheduling priority while it streams.
//!
//! Windows schedules GPU work per process. A game at 100 % GPU wins against a
//! normal-priority process, so capture + encode got a few slots per second. OBS
//! fixes this the same way: `D3DKMTSetProcessSchedulingPriorityClass`. REALTIME
//! needs administrator rights; HIGH works for a normal user.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::Win32::System::Threading::{GetCurrentProcess, SetPriorityClass, ABOVE_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS};

const NORMAL: i32 = 2;
const HIGH: i32 = 4;
const REALTIME: i32 = 5;

#[link(name = "gdi32", kind = "raw-dylib")]
unsafe extern "system" {
    fn D3DKMTSetProcessSchedulingPriorityClass(process: *mut c_void, class: i32) -> i32;
}

static RAISED: AtomicBool = AtomicBool::new(false);

pub fn raise() {
    unsafe {
        let me = GetCurrentProcess();
        let level = if D3DKMTSetProcessSchedulingPriorityClass(me.0, REALTIME) == 0 {
            "realtime"
        } else if D3DKMTSetProcessSchedulingPriorityClass(me.0, HIGH) == 0 {
            "high"
        } else {
            "normal (не удалось поднять)"
        };
        let _ = SetPriorityClass(me, ABOVE_NORMAL_PRIORITY_CLASS);
        RAISED.store(true, Ordering::SeqCst);
        tracing::info!("Native screen: GPU priority {level}");
    }
}

pub fn restore() {
    if !RAISED.swap(false, Ordering::SeqCst) {
        return;
    }
    unsafe {
        let me = GetCurrentProcess();
        let _ = D3DKMTSetProcessSchedulingPriorityClass(me.0, NORMAL);
        let _ = SetPriorityClass(me, NORMAL_PRIORITY_CLASS);
    }
}
