// Generates PulseWire's UI sounds (public/sounds/*.wav) from scratch.
//
//   node scripts/gen-sounds.mjs
//
// Soft mallet/bell tones (marimba-like partials, gentle attack, natural decay),
// a touch of stereo room reverb, 48 kHz / 16-bit stereo. No samples, no
// licenses to track, fully reproducible.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SR = 48000;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sounds');
mkdirSync(OUT, { recursive: true });

const NOTE = name => {
  const m = /^([A-G])(#?)(\d)$/.exec(name);
  const semis = { C: -9, D: -7, E: -5, F: -4, G: -2, A: 0, B: 2 }[m[1]] + (m[2] ? 1 : 0) + (Number(m[3]) - 4) * 12;
  return 440 * 2 ** (semis / 12);
};

// Deterministic noise so the files are byte-identical between runs.
let seed = 0x2f6e2b1;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;

/** One struck note. `timbre`: 'marimba' (warm wood), 'bell' (glassy), 'soft' (round sine). */
function strike(buf, t0, freq, { gain = 0.5, decay = 0.35, timbre = 'marimba', bend = 0 } = {}) {
  const partials = {
    marimba: [[1, 1, 1], [3.93, 0.28, 2.6], [9.2, 0.06, 5.5]],
    bell: [[1, 1, 1], [2.756, 0.32, 1.6], [5.404, 0.12, 2.7], [8.933, 0.04, 4]],
    soft: [[1, 1, 1], [2, 0.12, 1.8], [3, 0.03, 3]],
  }[timbre];
  const start = Math.floor(t0 * SR);
  const len = Math.floor((decay * 7) * SR);
  const attack = 0.004 * SR;
  for (const [ratio, amp, dk] of partials) {
    const f = freq * ratio;
    if (f > SR / 2.2) continue;
    let phase = 0;
    for (let i = 0; i < len && start + i < buf.length; i++) {
      const t = i / SR;
      const env = Math.min(1, i / attack) * Math.exp(-t / (decay / dk));
      const fi = f * (1 + bend * Math.exp(-t / 0.03));
      phase += (2 * Math.PI * fi) / SR;
      buf[start + i] += gain * amp * env * Math.sin(phase);
    }
  }
  // Mallet contact: a few ms of filtered noise for a natural "tok".
  let lp = 0;
  const clickLen = Math.floor(0.006 * SR);
  for (let i = 0; i < clickLen && start + i < buf.length; i++) {
    lp += 0.25 * (rnd() - lp);
    buf[start + i] += gain * 0.12 * lp * (1 - i / clickLen);
  }
}

/** Small stereo room (two Schroeder reverbs with different comb lengths). */
function reverb(mono, mix = 0.16) {
  const make = combs => {
    const out = new Float32Array(mono.length);
    for (const [d, g] of combs) {
      const line = new Float32Array(d);
      let idx = 0, lp = 0;
      for (let i = 0; i < mono.length; i++) {
        const y = line[idx];
        lp = y * 0.7 + lp * 0.3; // damping
        line[idx] = mono[i] + lp * g;
        idx = (idx + 1) % d;
        out[i] += y / combs.length;
      }
    }
    for (const [d, g] of [[556, 0.5], [441, 0.5], [341, 0.5]]) {
      const line = new Float32Array(d);
      let idx = 0;
      for (let i = 0; i < out.length; i++) {
        const b = line[idx];
        const y = -out[i] * g + b;
        line[idx] = out[i] + b * g;
        idx = (idx + 1) % d;
        out[i] = y;
      }
    }
    return out;
  };
  const l = make([[1557, 0.8], [1617, 0.79], [1491, 0.81], [1422, 0.8]]);
  const r = make([[1580, 0.8], [1640, 0.79], [1514, 0.81], [1445, 0.8]]);
  return [mono.map((v, i) => v * (1 - mix) + l[i] * mix), mono.map((v, i) => v * (1 - mix) + r[i] * mix)];
}

function render(name, seconds, compose, { mix = 0.16, peak = 0.5 } = {}) {
  const mono = new Float32Array(Math.floor(seconds * SR));
  compose(mono);
  let [l, r] = reverb(mono, mix);
  // Normalise, gentle fade-out, trim trailing silence.
  let max = 0;
  for (let i = 0; i < l.length; i++) max = Math.max(max, Math.abs(l[i]), Math.abs(r[i]));
  const k = max > 0 ? peak / max : 1;
  let end = l.length;
  while (end > SR * 0.05 && Math.abs(l[end - 1] * k) < 0.0006 && Math.abs(r[end - 1] * k) < 0.0006) end--;
  const fade = Math.floor(0.03 * SR);
  const data = Buffer.alloc(44 + end * 4);
  data.write('RIFF', 0); data.writeUInt32LE(36 + end * 4, 4); data.write('WAVE', 8);
  data.write('fmt ', 12); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22);
  data.writeUInt32LE(SR, 24); data.writeUInt32LE(SR * 4, 28); data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(end * 4, 40);
  for (let i = 0; i < end; i++) {
    const g = k * (i > end - fade ? (end - i) / fade : 1);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, l[i] * g)) * 32767), 44 + i * 4);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, r[i] * g)) * 32767), 46 + i * 4);
  }
  writeFileSync(join(OUT, `${name}.wav`), data);
  console.log(`${name}.wav  ${(end / SR).toFixed(2)} s`);
}

// Microphone: quick two-note mallet, up = on, down = off.
render('mic-on', 0.9, b => { strike(b, 0, NOTE('E5'), { decay: 0.16 }); strike(b, 0.075, NOTE('B5'), { decay: 0.2 }); }, { peak: 0.45 });
render('mic-off', 0.9, b => { strike(b, 0, NOTE('B5'), { decay: 0.16 }); strike(b, 0.075, NOTE('E5'), { decay: 0.2 }); }, { peak: 0.45 });
// Headphones: same gesture, an octave lower and rounder.
render('deafen-off', 1.0, b => { strike(b, 0, NOTE('G4'), { decay: 0.2, timbre: 'soft' }); strike(b, 0.08, NOTE('D5'), { decay: 0.24, timbre: 'soft' }); }, { peak: 0.5 });
render('deafen-on', 1.0, b => { strike(b, 0, NOTE('D5'), { decay: 0.2, timbre: 'soft' }); strike(b, 0.08, NOTE('G4'), { decay: 0.24, timbre: 'soft' }); }, { peak: 0.5 });
// Someone joins / leaves: a light three-note arpeggio.
render('join', 1.4, b => {
  strike(b, 0, NOTE('C5'), { decay: 0.22, timbre: 'bell', gain: 0.4 });
  strike(b, 0.09, NOTE('E5'), { decay: 0.24, timbre: 'bell', gain: 0.4 });
  strike(b, 0.18, NOTE('G5'), { decay: 0.36, timbre: 'bell', gain: 0.45 });
}, { mix: 0.2, peak: 0.42 });
render('leave', 1.4, b => {
  strike(b, 0, NOTE('G5'), { decay: 0.22, timbre: 'bell', gain: 0.4 });
  strike(b, 0.09, NOTE('E5'), { decay: 0.24, timbre: 'bell', gain: 0.4 });
  strike(b, 0.18, NOTE('C5'), { decay: 0.36, timbre: 'bell', gain: 0.42 });
}, { mix: 0.2, peak: 0.4 });
// New chat message: a single soft glass "ding" with a tiny pitch drop.
render('message', 1.2, b => {
  strike(b, 0, NOTE('A5'), { decay: 0.3, timbre: 'bell', gain: 0.5, bend: 0.012 });
  strike(b, 0.05, NOTE('E6'), { decay: 0.22, timbre: 'soft', gain: 0.18 });
}, { mix: 0.22, peak: 0.36 });
// Screen share on / off: open fifth that rises / settles.
render('stream-start', 1.6, b => {
  strike(b, 0, NOTE('C5'), { decay: 0.3, timbre: 'soft', gain: 0.35 });
  strike(b, 0, NOTE('G5'), { decay: 0.3, timbre: 'soft', gain: 0.25 });
  strike(b, 0.12, NOTE('C6'), { decay: 0.42, timbre: 'bell', gain: 0.35 });
}, { mix: 0.24, peak: 0.42 });
render('stream-stop', 1.4, b => {
  strike(b, 0, NOTE('C6'), { decay: 0.2, timbre: 'bell', gain: 0.3 });
  strike(b, 0.1, NOTE('G5'), { decay: 0.24, timbre: 'soft', gain: 0.3 });
  strike(b, 0.2, NOTE('C5'), { decay: 0.36, timbre: 'soft', gain: 0.35 });
}, { mix: 0.22, peak: 0.4 });
// Someone starts / stops watching your stream: a short two-note "pop" (eye open / close).
render('viewer-join', 1.0, b => {
  strike(b, 0, NOTE('A5'), { decay: 0.14, timbre: 'bell', gain: 0.38 });
  strike(b, 0.07, NOTE('D6'), { decay: 0.22, timbre: 'bell', gain: 0.34 });
}, { mix: 0.18, peak: 0.36 });
render('viewer-leave', 1.0, b => {
  strike(b, 0, NOTE('D6'), { decay: 0.14, timbre: 'soft', gain: 0.3 });
  strike(b, 0.07, NOTE('A5'), { decay: 0.2, timbre: 'soft', gain: 0.3 });
}, { mix: 0.18, peak: 0.32 });
