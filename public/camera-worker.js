// PulseWire camera effects worker.
// Frames come in as VideoFrames (MediaStreamTrackProcessor), get filters and a
// background (blur / picture / color) and go out through MediaStreamTrackGenerator.
// Running off the main thread keeps the camera smooth even when PulseWire is
// minimised or behind a game (the page's timers and rAF are throttled then).
'use strict';

const FILTERS = {
  none: '',
  soft: 'brightness(1.07) contrast(0.93) saturate(1.05) blur(0.35px)',
  warm: 'sepia(0.22) saturate(1.25) hue-rotate(-6deg) brightness(1.03)',
  cold: 'saturate(1.08) hue-rotate(10deg) brightness(1.03) contrast(1.03)',
  vivid: 'saturate(1.55) contrast(1.08)',
  dramatic: 'contrast(1.35) saturate(1.15) brightness(0.96)',
  vintage: 'sepia(0.5) contrast(0.92) brightness(1.06) saturate(0.85)',
  bw: 'grayscale(1) contrast(1.08)',
  noir: 'grayscale(1) contrast(1.55) brightness(0.9)'
};

let settings = { filter: 'none', brightness: 100, background: 'none' };
let bgImage = null; // ImageBitmap of a custom picture
let segmenter = null;
let segLoading = null;
let segFailed = false;
let stopped = false;

let out = null, octx = null;          // composed output
let person = null, pctx = null;       // camera with the mask applied
let mask = null, mctx = null, maskData = null, prevAlpha = null;
const bgCache = new Map();            // preset backgrounds per size

function needsMask() {
  return settings.background && settings.background !== 'none' && !segFailed;
}

function filterCss() {
  const parts = [FILTERS[settings.filter] || ''];
  const b = Number(settings.brightness) || 100;
  if (b !== 100) parts.push(`brightness(${(b / 100).toFixed(2)})`);
  return parts.filter(Boolean).join(' ') || 'none';
}

function ensureSegmenter() {
  if (segmenter || segLoading || segFailed) return segLoading;
  segLoading = (async () => {
    self.exports = self.exports || {};
    self.module = { exports: self.exports };
    importScripts('/vendor/mediapipe/vision_bundle.cjs');
    const { ImageSegmenter } = self.exports;
    const fileset = { wasmLoaderPath: '/vendor/mediapipe/vision_wasm_internal.js', wasmBinaryPath: '/vendor/mediapipe/vision_wasm_internal.wasm' };
    segmenter = await ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: '/vendor/mediapipe/selfie_segmenter.tflite', delegate: 'CPU' },
      runningMode: 'VIDEO',
      outputCategoryMask: false,
      outputConfidenceMasks: true
    });
    postMessage({ type: 'segmenter-ready' });
  })().catch(error => {
    segFailed = true;
    segLoading = null;
    postMessage({ type: 'error', message: `Фон недоступен: ${error?.message || error}` });
  });
  return segLoading;
}

function sizeCanvases(w, h) {
  if (out && out.width === w && out.height === h) return;
  out = new OffscreenCanvas(w, h); octx = out.getContext('2d');
  person = new OffscreenCanvas(w, h); pctx = person.getContext('2d');
  bgCache.clear();
}

function presetBackground(id, w, h) {
  const key = `${id}:${w}x${h}`;
  if (bgCache.has(key)) return bgCache.get(key);
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d');
  const lin = (stops, x1 = 0, y1 = 0, x2 = w, y2 = h) => { const gr = g.createLinearGradient(x1, y1, x2, y2); stops.forEach(([o, col]) => gr.addColorStop(o, col)); return gr; };
  const rad = (x, y, r, inner, outer) => { const gr = g.createRadialGradient(x, y, 0, x, y, r); gr.addColorStop(0, inner); gr.addColorStop(1, outer); return gr; };
  if (id === 'aurora') {
    g.fillStyle = lin([[0, '#0b1026'], [1, '#1c0b2e']]); g.fillRect(0, 0, w, h);
    g.fillStyle = rad(w * 0.25, h * 0.2, w * 0.6, 'rgba(46,230,190,.55)', 'rgba(46,230,190,0)'); g.fillRect(0, 0, w, h);
    g.fillStyle = rad(w * 0.8, h * 0.35, w * 0.55, 'rgba(140,90,255,.55)', 'rgba(140,90,255,0)'); g.fillRect(0, 0, w, h);
  } else if (id === 'sunset') {
    g.fillStyle = lin([[0, '#ff9a5a'], [0.55, '#ff5e7e'], [1, '#5b2a86']], 0, 0, 0, h); g.fillRect(0, 0, w, h);
    g.fillStyle = rad(w * 0.5, h * 0.62, h * 0.35, 'rgba(255,230,150,.9)', 'rgba(255,230,150,0)'); g.fillRect(0, 0, w, h);
  } else if (id === 'ocean') {
    g.fillStyle = lin([[0, '#0a3d62'], [1, '#0fb9b1']], 0, 0, w, h); g.fillRect(0, 0, w, h);
    g.fillStyle = rad(w * 0.7, h * 0.1, w * 0.6, 'rgba(255,255,255,.25)', 'rgba(255,255,255,0)'); g.fillRect(0, 0, w, h);
  } else if (id === 'bokeh') {
    g.fillStyle = lin([[0, '#1d1a2b'], [1, '#2b2118']]); g.fillRect(0, 0, w, h);
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const colors = ['255,200,120', '255,150,90', '200,170,255', '255,240,200'];
    for (let i = 0; i < 38; i++) {
      const r = (0.03 + rnd() * 0.08) * w;
      const x = rnd() * w, y = rnd() * h;
      g.fillStyle = rad(x, y, r, `rgba(${colors[i % 4]},${0.25 + rnd() * 0.35})`, `rgba(${colors[i % 4]},0)`);
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
  } else if (id === 'studio') {
    g.fillStyle = rad(w * 0.5, h * 0.45, w * 0.75, '#5a5f6b', '#14161b'); g.fillRect(0, 0, w, h);
  } else if (id === 'mint') {
    g.fillStyle = lin([[0, '#d7fff4'], [1, '#7fe3c8']]); g.fillRect(0, 0, w, h);
  } else {
    g.fillStyle = '#16181d'; g.fillRect(0, 0, w, h);
  }
  bgCache.set(key, c);
  return c;
}

function drawCover(ctx, img, w, h) {
  const iw = img.width, ih = img.height;
  const s = Math.max(w / iw, h / ih);
  const dw = iw * s, dh = ih * s;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

function updateMask(frame, w, h) {
  let result;
  try {
    result = segmenter.segmentForVideo(frame, performance.now());
  } catch (error) {
    return false;
  }
  const m = result?.confidenceMasks?.[0];
  if (!m) { result?.close?.(); return false; }
  const mw = m.width, mh = m.height;
  const conf = m.getAsFloat32Array();
  if (!mask || mask.width !== mw || mask.height !== mh) {
    mask = new OffscreenCanvas(mw, mh); mctx = mask.getContext('2d');
    maskData = mctx.createImageData(mw, mh);
    prevAlpha = new Float32Array(mw * mh);
  }
  const px = maskData.data;
  for (let i = 0; i < conf.length; i++) {
    // soft edge + a little temporal smoothing against flicker
    const target = Math.min(1, Math.max(0, (conf[i] - 0.25) / 0.5));
    const a = prevAlpha[i] = prevAlpha[i] * 0.35 + target * 0.65;
    const o = i * 4;
    px[o] = px[o + 1] = px[o + 2] = 255;
    px[o + 3] = a * 255;
  }
  mctx.putImageData(maskData, 0, 0);
  result.close();
  return true;
}

function compose(frame) {
  const w = frame.displayWidth, h = frame.displayHeight;
  sizeCanvases(w, h);
  const filter = filterCss();
  const bg = settings.background || 'none';
  if (!needsMask() || !segmenter || !updateMask(frame, w, h)) {
    if (needsMask()) ensureSegmenter();
    octx.filter = filter;
    octx.drawImage(frame, 0, 0, w, h);
    octx.filter = 'none';
    return;
  }
  // person layer = filtered camera, cut out by the (feathered) mask
  pctx.globalCompositeOperation = 'source-over';
  pctx.clearRect(0, 0, w, h);
  pctx.filter = filter;
  pctx.drawImage(frame, 0, 0, w, h);
  pctx.filter = `blur(${Math.max(1, Math.round(w / 480))}px)`;
  pctx.globalCompositeOperation = 'destination-in';
  pctx.drawImage(mask, 0, 0, w, h);
  pctx.globalCompositeOperation = 'source-over';
  pctx.filter = 'none';
  // background
  octx.globalCompositeOperation = 'source-over';
  if (bg === 'blur-light' || bg === 'blur') {
    const px = Math.round((bg === 'blur' ? 22 : 9) * w / 1280);
    octx.filter = `blur(${px}px) ${filter === 'none' ? '' : filter}`.trim();
    octx.drawImage(frame, -px, -px, w + px * 2, h + px * 2);
    octx.filter = 'none';
  } else if (bg === 'custom' && bgImage) {
    drawCover(octx, bgImage, w, h);
  } else {
    octx.drawImage(presetBackground(bg, w, h), 0, 0);
  }
  octx.drawImage(person, 0, 0);
}

async function run(readable, writable) {
  const reader = readable.getReader();
  const writer = writable.getWriter();
  while (!stopped) {
    const { value: frame, done } = await reader.read();
    if (done || !frame) break;
    try {
      compose(frame);
      const next = new VideoFrame(out, { timestamp: frame.timestamp, duration: frame.duration ?? undefined });
      frame.close();
      await writer.write(next);
    } catch (error) {
      try { frame.close(); } catch {}
      postMessage({ type: 'error', message: String(error?.message || error) });
    }
  }
  try { reader.releaseLock(); } catch {}
  try { await writer.close(); } catch {}
}

self.onmessage = ({ data }) => {
  if (data.type === 'start') {
    stopped = false;
    run(data.readable, data.writable);
  } else if (data.type === 'settings') {
    settings = { ...settings, ...data.settings };
    if ('bgImage' in data) bgImage = data.bgImage || null;
    if (needsMask()) ensureSegmenter();
  } else if (data.type === 'stop') {
    stopped = true;
  }
};
