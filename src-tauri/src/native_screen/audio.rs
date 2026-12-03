//! Stream audio for the native publisher: the s16le stereo 48 kHz PCM that the
//! WASAPI capture already produces for the WebView, re-encoded here to Opus.
//! `unsafe-libopus` is libopus 1.3.1 transpiled to Rust, so no C toolchain is needed.

use std::time::Duration;
use unsafe_libopus::{
    opus_encode, opus_encoder_create, opus_encoder_ctl, opus_encoder_destroy, OpusEncoder, OPUS_APPLICATION_AUDIO, OPUS_OK, OPUS_SET_BITRATE_REQUEST, OPUS_SET_COMPLEXITY_REQUEST,
    OPUS_SET_INBAND_FEC_REQUEST, OPUS_SET_PACKET_LOSS_PERC_REQUEST, OPUS_SET_SIGNAL_REQUEST, OPUS_SET_VBR_REQUEST, OPUS_SIGNAL_MUSIC,
};

pub const SAMPLE_RATE: usize = 48_000;
pub const CHANNELS: usize = 2;
/// 20 ms frames.
pub const FRAME_SAMPLES: usize = SAMPLE_RATE / 50;
pub const FRAME_DURATION: Duration = Duration::from_millis(20);
/// Do not let a stalled network task make the PCM queue grow without bound.
const MAX_BUFFERED_SAMPLES: usize = FRAME_SAMPLES * CHANNELS * 25;

pub struct Opus {
    enc: *mut OpusEncoder,
    pcm: Vec<i16>,
    out: Vec<u8>,
}

// The encoder is only ever touched by the one thread that owns `Opus`.
unsafe impl Send for Opus {}

impl Opus {
    pub fn new(bitrate: i32) -> Result<Self, String> {
        let mut err = 0;
        let enc = unsafe { opus_encoder_create(SAMPLE_RATE as i32, CHANNELS as i32, OPUS_APPLICATION_AUDIO, &mut err) };
        if enc.is_null() || err != OPUS_OK {
            return Err(format!("Opus encoder: error {err}"));
        }
        unsafe {
            opus_encoder_ctl!(enc, OPUS_SET_BITRATE_REQUEST, bitrate);
            opus_encoder_ctl!(enc, OPUS_SET_VBR_REQUEST, 1);
            opus_encoder_ctl!(enc, OPUS_SET_COMPLEXITY_REQUEST, 8);
            opus_encoder_ctl!(enc, OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_MUSIC);
            opus_encoder_ctl!(enc, OPUS_SET_INBAND_FEC_REQUEST, 1);
            opus_encoder_ctl!(enc, OPUS_SET_PACKET_LOSS_PERC_REQUEST, 3);
        }
        Ok(Opus { enc, pcm: Vec::with_capacity(FRAME_SAMPLES * CHANNELS * 4), out: vec![0u8; 4000] })
    }

    /// Queue raw s16le interleaved stereo bytes. `muted` replaces them with silence
    /// (like a disabled browser track) so the receiver's timeline keeps running.
    pub fn push(&mut self, bytes: &[u8], muted: bool) {
        let usable = bytes.len() - bytes.len() % 2;
        if muted {
            self.pcm.extend(std::iter::repeat_n(0i16, usable / 2));
        } else {
            self.pcm.extend(bytes[..usable].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])));
        }
        if self.pcm.len() > MAX_BUFFERED_SAMPLES {
            let excess = self.pcm.len() - MAX_BUFFERED_SAMPLES;
            let excess = excess - excess % CHANNELS;
            self.pcm.drain(..excess);
        }
    }

    /// Encode the next complete 20 ms frame, if one is buffered.
    pub fn next_packet(&mut self) -> Option<Vec<u8>> {
        let need = FRAME_SAMPLES * CHANNELS;
        if self.pcm.len() < need {
            return None;
        }
        let n = unsafe { opus_encode(self.enc, self.pcm.as_ptr(), FRAME_SAMPLES as i32, self.out.as_mut_ptr(), self.out.len() as i32) };
        self.pcm.drain(..need);
        (n > 0).then(|| self.out[..n as usize].to_vec())
    }
}

impl Drop for Opus {
    fn drop(&mut self) {
        unsafe { opus_encoder_destroy(self.enc) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_twenty_ms_frames() {
        let mut opus = Opus::new(128_000).unwrap();
        let tone: Vec<u8> = (0..FRAME_SAMPLES * 3)
            .flat_map(|i| {
                let v = ((i as f32 * 440.0 * std::f32::consts::TAU / SAMPLE_RATE as f32).sin() * 8000.0) as i16;
                let b = v.to_le_bytes();
                [b[0], b[1], b[0], b[1]]
            })
            .collect();
        opus.push(&tone, false);
        let mut packets = 0;
        while let Some(p) = opus.next_packet() {
            assert!(!p.is_empty());
            packets += 1;
        }
        assert_eq!(packets, 3);
        opus.push(&[0u8; 100], true);
        assert!(opus.next_packet().is_none());
    }
}
