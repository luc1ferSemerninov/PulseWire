//! "Apps" stream audio: each app that plays sound is captured on its own
//! (process loopback, INCLUDE tree) and the streams are mixed into one
//! 48 kHz stereo s16le feed. Unlike "everything except PulseWire", this never
//! picks up the microphone / call re-played by VB-Cable "Listen", Voicemeeter or
//! Sonar, so viewers no longer hear themselves. New apps are picked up every
//! few seconds while the stream runs.

use crate::audio_apps;
use crate::process_audio::{self, Capture, PcmSink, Target};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const RATE: u64 = 48_000;
/// Samples (stereo, so 2 per frame) a source must hold before it is mixed in.
const PRIME: usize = 2 * 960; // 20 ms
/// Latency cap: drop the backlog of a source above this.
const MAX_BACKLOG: usize = 2 * 7200; // 150 ms
const TRIM_TO: usize = 2 * 1920; // 40 ms

#[derive(Default)]
struct Fifo {
    buf: VecDeque<i16>,
    primed: bool,
    dead: bool,
}

type Fifos = Arc<Mutex<HashMap<u32, Fifo>>>;

pub fn start(mut sink: PcmSink) -> Result<Capture, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let fifos: Fifos = Arc::new(Mutex::new(HashMap::new()));

    // Scanner: starts / stops per-app captures. Starting a capture can block for
    // a while, so it never runs on the mixing thread.
    let scan_stop = stop.clone();
    let scan_fifos = fifos.clone();
    let scanner = std::thread::Builder::new()
        .name("pulsewire-app-scan".into())
        .spawn(move || {
            let mut caps: HashMap<u32, (Capture, u8)> = HashMap::new();
            while !scan_stop.load(Ordering::SeqCst) {
                let wanted = audio_apps::capture_candidates();
                // Forget dead captures so they can be retried.
                let dead: Vec<u32> = scan_fifos.lock().unwrap().iter().filter(|(_, f)| f.dead).map(|(p, _)| *p).collect();
                for pid in dead {
                    scan_fifos.lock().unwrap().remove(&pid);
                    if let Some((c, _)) = caps.remove(&pid) {
                        c.stop();
                    }
                }
                for (pid, name) in &wanted {
                    if caps.contains_key(pid) || scan_stop.load(Ordering::SeqCst) {
                        continue;
                    }
                    scan_fifos.lock().unwrap().insert(*pid, Fifo::default());
                    let f = scan_fifos.clone();
                    let pid_in = *pid;
                    let sink: PcmSink = Box::new(move |pcm: &[u8]| {
                        let mut all = f.lock().unwrap();
                        if let Some(fifo) = all.get_mut(&pid_in) {
                            fifo.buf.extend(pcm.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])));
                            if fifo.buf.len() > MAX_BACKLOG {
                                let drop = fifo.buf.len() - TRIM_TO;
                                fifo.buf.drain(..drop);
                            }
                        }
                    });
                    let f2 = scan_fifos.clone();
                    let on_error: Box<dyn FnOnce(String) + Send> = Box::new(move |_e| {
                        if let Some(fifo) = f2.lock().unwrap().get_mut(&pid_in) {
                            fifo.dead = true;
                        }
                    });
                    match process_audio::start(Target::Process(*pid), sink, on_error) {
                        Ok((cap, _)) => {
                            tracing::info!("stream audio: + {name} ({pid})");
                            caps.insert(*pid, (cap, 0));
                        }
                        Err(e) => {
                            tracing::warn!("stream audio: {name} ({pid}) not captured: {e}");
                            scan_fifos.lock().unwrap().remove(pid);
                        }
                    }
                }
                // Apps whose session vanished (closed) for two scans in a row.
                let gone: Vec<u32> = caps
                    .iter_mut()
                    .filter_map(|(pid, (_, misses))| {
                        if wanted.iter().any(|(p, _)| p == pid) {
                            *misses = 0;
                            None
                        } else {
                            *misses += 1;
                            (*misses >= 2).then_some(*pid)
                        }
                    })
                    .collect();
                for pid in gone {
                    scan_fifos.lock().unwrap().remove(&pid);
                    if let Some((c, _)) = caps.remove(&pid) {
                        c.stop();
                    }
                }
                for _ in 0..30 {
                    if scan_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            for (_, (c, _)) in caps {
                c.stop();
            }
        })
        .map_err(|e| e.to_string())?;

    // Mixer: clock-driven so the output keeps a steady 48 kHz even when no app
    // plays anything (silence) or apps deliver in bursts.
    let mix_stop = stop.clone();
    let mixer = std::thread::Builder::new()
        .name("pulsewire-app-mix".into())
        .spawn(move || {
            let started = Instant::now();
            let mut produced: u64 = 0;
            let mut acc: Vec<i32> = Vec::new();
            let mut out: Vec<u8> = Vec::new();
            while !mix_stop.load(Ordering::SeqCst) {
                let due = started.elapsed().as_micros() as u64 * RATE / 1_000_000;
                if due > produced + RATE / 2 {
                    produced = due - 480; // fell far behind (system sleep): resync
                }
                let frames = due.saturating_sub(produced) as usize;
                if frames >= 480 {
                    let samples = frames * 2;
                    acc.clear();
                    acc.resize(samples, 0);
                    {
                        let mut all = fifos.lock().unwrap();
                        for fifo in all.values_mut() {
                            if !fifo.primed {
                                if fifo.buf.len() >= PRIME {
                                    fifo.primed = true;
                                } else {
                                    continue;
                                }
                            }
                            let n = samples.min(fifo.buf.len());
                            for (a, s) in acc.iter_mut().zip(fifo.buf.drain(..n)) {
                                *a += s as i32;
                            }
                            if n < samples {
                                fifo.primed = false; // underrun: re-buffer
                            }
                        }
                    }
                    out.clear();
                    out.reserve(samples * 2);
                    for a in &acc {
                        out.extend_from_slice(&((*a).clamp(i16::MIN as i32, i16::MAX as i32) as i16).to_le_bytes());
                    }
                    sink(&out);
                    produced += frames as u64;
                }
                std::thread::sleep(Duration::from_millis(4));
            }
            let _ = scanner.join();
        })
        .map_err(|e| e.to_string())?;

    Ok(Capture::from_thread(stop, mixer))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Runs the real capture for ~3 s: the mixer must deliver a steady 48 kHz
    /// stereo s16 stream (192 000 bytes/s) whether or not anything plays.
    #[test]
    #[ignore]
    fn app_mix_delivers_steady_pcm() {
        let bytes = Arc::new(AtomicUsize::new(0));
        let b = bytes.clone();
        let cap = super::start(Box::new(move |pcm: &[u8]| {
            b.fetch_add(pcm.len(), Ordering::SeqCst);
        }))
        .expect("start");
        std::thread::sleep(std::time::Duration::from_millis(3000));
        cap.stop();
        let got = bytes.load(Ordering::SeqCst);
        println!("bytes in 3 s: {got}");
        assert!((500_000..=640_000).contains(&got), "unexpected byte count {got}");
    }
}
