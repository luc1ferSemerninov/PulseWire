class SignalSocket {
  constructor(host, port) {
    this.host = host; this.port = port; this.ws = null; this.id = ''; this.connected = false; this.manualClose = false;
    this.handlers = new Map(); this.reconnectTimer = null; this.connectTimer = null;
  }
  on(event, fn) { if (!this.handlers.has(event)) this.handlers.set(event, new Set()); this.handlers.get(event).add(fn); return this; }
  once(event, fn) { const wrap = (...args) => { this.off(event, wrap); fn(...args); }; return this.on(event, wrap); }
  off(event, fn) { this.handlers.get(event)?.delete(fn); return this; }
  removeAllListeners() { this.handlers.clear(); }
  dispatch(event, payload) { for (const fn of [...(this.handlers.get(event) || [])]) { try { fn(payload); } catch (e) { console.error(e); } } }
  emit(event, payload = null) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ event, payload })); }
  connect() {
    this.manualClose = false; clearTimeout(this.reconnectTimer); clearTimeout(this.connectTimer);
    const ws = new WebSocket(`ws://${this.host}:${this.port}/ws`); this.ws = ws; let opened = false;
    this.connectTimer = setTimeout(() => { if (!this.connected && this.ws === ws) { this.dispatch('connect_error', new Error('таймаут соединения')); ws.close(); } }, 5000);
    ws.addEventListener('open', () => { opened = true; });
    ws.addEventListener('message', event => {
      let message; try { message = JSON.parse(event.data); } catch { return; }
      if (message.event === 'hello') {
        clearTimeout(this.connectTimer); this.id = message.payload?.id || ''; this.connected = true; this.dispatch('connect'); return;
      }
      this.dispatch(message.event, message.payload);
    });
    ws.addEventListener('error', () => { if (!this.connected) this.dispatch('connect_error', new Error('ошибка WebSocket')); });
    ws.addEventListener('close', () => {
      clearTimeout(this.connectTimer); const wasConnected = this.connected; this.connected = false; this.id = '';
      if (wasConnected) this.dispatch('disconnect', 'соединение закрыто');
      else if (opened) this.dispatch('connect_error', new Error('сервер закрыл соединение'));
      if (!this.manualClose) this.reconnectTimer = setTimeout(() => this.connect(), 1200);
    });
  }
  disconnect() { this.manualClose = true; clearTimeout(this.reconnectTimer); clearTimeout(this.connectTimer); this.ws?.close(); this.ws = null; this.connected = false; }
}

function migrateV081Defaults() {
  const marker = 'p2p-defaults-schema';
  const schema = Number(localStorage.getItem(marker) || '0');
  if (schema >= 4) return;

  if (schema < 2) {
    // Older builds treated a missing localStorage value as 0 because Number(null) === 0.
    // Repair those accidental initial zeros once, but never overwrite intentional zero
    // volumes from users who already passed the v0.8.1 migration.
    for (const key of ['p2p-mic-gain', 'p2p-master-output']) {
      const value = localStorage.getItem(key);
      if (value === null || value === '0') localStorage.setItem(key, '100');
    }

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      if ((key.startsWith('p2p-peer-volume:') || key.startsWith('p2p-stream-volume:')) && localStorage.getItem(key) === '0') {
        localStorage.setItem(key, '100');
      }
    }
  }

  if (localStorage.getItem('p2p-screen-fps') === null) localStorage.setItem('p2p-screen-fps', '60');
  if (localStorage.getItem('p2p-screen-resolution') === null) localStorage.setItem('p2p-screen-resolution', '1080p');
  if (localStorage.getItem('p2p-screen-bitrate') === null) localStorage.setItem('p2p-screen-bitrate', '8');

  if (schema < 4) {
    // v1.5 changes the old 20 Mbit/source default. Only migrate the exact legacy
    // defaults; custom stream settings are left alone. 1080p60/8 Mbit keeps the
    // picture sharp while avoiding 9 GB/hour per viewer nonsense.
    const oldResolution = localStorage.getItem('p2p-screen-resolution');
    const oldFps = localStorage.getItem('p2p-screen-fps');
    const oldBitrate = localStorage.getItem('p2p-screen-bitrate');
    if (oldResolution === 'source' && oldFps === '60' && oldBitrate === '20') {
      localStorage.setItem('p2p-screen-resolution', '1080p');
      localStorage.setItem('p2p-screen-bitrate', '8');
    }
  }

  localStorage.setItem(marker, '4');
}

migrateV081Defaults();

function migrateV141OutputRouting() {
  const marker = 'p2p-output-routing-v141';
  if (localStorage.getItem(marker)) return;
  // Previous builds always selected a concrete endpoint. Reset once to the system default
  // so Windows can own output routing instead of PulseWire pinning a physical endpoint.
  localStorage.setItem('p2p-output-device', '');
  localStorage.setItem(marker, '1');
}
migrateV141OutputRouting();

const MIC_GAIN_MAX_PERCENT = 200;
const MIC_GAIN_CENTER_PERCENT = 100; // 100 % == x1 since 3.5 (was 50 % == x1)
const NOISE_STRENGTH_MAX_PERCENT = 100;
const DEFAULT_HOTKEYS = Object.freeze({ mute:'CommandOrControl+Shift+M', deafen:'CommandOrControl+Shift+D', screen:'CommandOrControl+Shift+S' });

const THEMES = [
  // swatches: accent, background, surface, text — used by the preview card
  { id: 'default', name: 'Графит', note: 'спокойная тёмная · мятный акцент', swatches: ['#5fe0c3', '#0e0f12', '#1a1c21', '#eceef2'] },
  { id: 'fulldark', name: 'Полночь', note: 'чистый чёрный для OLED', swatches: ['#e6e6e6', '#000000', '#111111', '#f2f2f2'] },
  { id: 'arctic', name: 'Лёд', note: 'светлая тема', swatches: ['#2f6bff', '#eef1f6', '#ffffff', '#151a24'] },
  { id: 'neon', name: 'Неон', note: 'глубокий синий · фиолет и циан', swatches: ['#8b7bff', '#0a0b1a', '#15172c', '#e9e8ff'] },
  { id: 'plyush', name: 'Плющеская', note: 'ночная фиолетовая', swatches: ['#b57cff', '#110b1a', '#1d1429', '#f1e9ff'] },
  { id: 'nastina', name: 'Настина', note: 'розовая · мяу при входе', swatches: ['#ff7eb6', '#1a0f16', '#2a1823', '#ffe9f3'] },
  { id: 'redline', name: 'Redline', note: 'чёрная с красным', swatches: ['#ff3b4a', '#0c0c0e', '#18181b', '#f2f2f3'] },
  { id: 'hacker', name: 'Терминал', note: 'зелёный моноширинный', swatches: ['#3dff8b', '#050a07', '#0c160f', '#c9ffdc'] }
];


// Line icons (24px grid, stroke = currentColor) shared by the templates below.
const ICON = {
  micOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V5a3 3 0 0 0-5.7-1.3"/><path d="M19 10a7 7 0 0 1-1.2 4M5 10a7 7 0 0 0 11.3 5.5M12 17v4"/></svg>',
  headOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M4 15v-3a8 8 0 0 1 12.6-6.5M20 12v3"/><rect x="3" y="14" width="4" height="6" rx="2"/><path d="M17 14h2a2 2 0 0 1 2 2v2"/></svg>',
  eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.6 3.4M6.6 6.6C3.8 8.3 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4.4-1"/></svg>',
  vol: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
  volOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/></svg>',
  volNone: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M4 4l16 16"/></svg>',
  zoomIn: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M11 8v6M8 11h6"/></svg>',
  zoomOut: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6"/></svg>',
  focus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>',
  pip: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="15" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1.2"/></svg>',
  gear: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
  full: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
  screen: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  crown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8l4 4 5-7 5 7 4-4-2 11H5z"/></svg>',
  shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>'
};

// =================================================================== camera
// Webcam with filters and backgrounds. The effects run in camera-worker.js
// (TrackProcessor -> OffscreenCanvas -> TrackGenerator). Video goes to every
// participant on its own peer connection (channel "camera") with the room's ICE
// policy, so in a relay room it travels through the server's TURN like voice.
const CAMERA_FILTERS = [['none', 'Без фильтра'], ['soft', 'Мягкий'], ['warm', 'Тёплый'], ['cold', 'Холодный'], ['vivid', 'Яркий'], ['dramatic', 'Контраст'], ['vintage', 'Винтаж'], ['bw', 'Ч/Б'], ['noir', 'Нуар']];
const CAMERA_BACKGROUNDS = [['none', 'Нет'], ['blur-light', 'Лёгкое размытие'], ['blur', 'Размытие'], ['aurora', 'Аврора'], ['sunset', 'Закат'], ['ocean', 'Океан'], ['bokeh', 'Огоньки'], ['studio', 'Студия'], ['mint', 'Мята'], ['custom', 'Своя картинка']];
const CAMERA_QUALITY = { '480p': { width: 854, height: 480, kbps: 700 }, '720p': { width: 1280, height: 720, kbps: 1400 }, '1080p': { width: 1920, height: 1080, kbps: 2500 } };
let cameraSettings = (() => {
  const base = { deviceId: '', quality: '720p', filter: 'none', brightness: 100, background: 'none', mirror: true };
  try { return { ...base, ...JSON.parse(localStorage.getItem('p2p-camera-settings') || '{}') }; } catch { return base; }
})();
let cameraOn = false;               // sending to the room
let cameraPipeline = null;          // { raw, track, stream, worker }
let cameraPipelineStarting = null;
const cameraOut = new Map();        // peerId -> { pc, sender }
const cameraIn = new Map();         // peerId -> { pc, stream }
const cameraVideoEls = new Map();   // peerId -> <video> reused across renders

function saveCameraSettings() {
  try { localStorage.setItem('p2p-camera-settings', JSON.stringify(cameraSettings)); } catch {}
}

function cameraFxSupported() {
  return typeof MediaStreamTrackProcessor === 'function' && typeof MediaStreamTrackGenerator === 'function' && typeof Worker === 'function';
}

async function loadCameraBackgroundBitmap() {
  if (cameraSettings.background !== 'custom') return null;
  const data = localStorage.getItem('p2p-camera-bg');
  if (!data) return null;
  try { return await createImageBitmap(await (await fetch(data)).blob()); } catch { return null; }
}

async function pushCameraSettings() {
  saveCameraSettings();
  if (!cameraPipeline?.worker) return;
  const bgImage = await loadCameraBackgroundBitmap();
  cameraPipeline.worker.postMessage({ type: 'settings', settings: { filter: cameraSettings.filter, brightness: cameraSettings.brightness, background: cameraSettings.background }, bgImage }, bgImage ? [bgImage] : []);
}

async function ensureCameraPipeline() {
  if (cameraPipeline) return cameraPipeline;
  if (cameraPipelineStarting) return cameraPipelineStarting;
  cameraPipelineStarting = (async () => {
    const q = CAMERA_QUALITY[cameraSettings.quality] || CAMERA_QUALITY['720p'];
    const video = { width: { ideal: q.width }, height: { ideal: q.height }, frameRate: { ideal: 30, max: 30 } };
    if (cameraSettings.deviceId) video.deviceId = { exact: cameraSettings.deviceId };
    let raw;
    try {
      raw = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    } catch (error) {
      if (cameraSettings.deviceId && error?.name === 'OverconstrainedError') {
        cameraSettings.deviceId = ''; saveCameraSettings();
        delete video.deviceId;
        raw = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      } else throw error;
    }
    const rawTrack = raw.getVideoTracks()[0];
    rawTrack.contentHint = 'motion';
    let track = rawTrack, worker = null;
    if (cameraFxSupported()) {
      const processor = new MediaStreamTrackProcessor({ track: rawTrack });
      const generator = new MediaStreamTrackGenerator({ kind: 'video' });
      worker = new Worker('/camera-worker.js');
      worker.onmessage = ({ data }) => {
        if (data?.type === 'error') { console.warn('Camera fx:', data.message); if (/Фон/.test(data.message)) toast(data.message, 'error'); }
      };
      worker.postMessage({ type: 'start', readable: processor.readable, writable: generator.writable }, [processor.readable, generator.writable]);
      track = generator;
    }
    rawTrack.addEventListener('ended', () => { if (cameraPipeline?.raw === raw) { toast('Камера отключилась', 'error'); stopCamera(); } });
    cameraPipeline = { raw, track, stream: new MediaStream([track]), worker };
    await pushCameraSettings();
    return cameraPipeline;
  })();
  try { return await cameraPipelineStarting; } finally { cameraPipelineStarting = null; }
}

function releaseCameraPipeline() {
  const p = cameraPipeline;
  cameraPipeline = null;
  if (!p) return;
  try { p.worker?.postMessage({ type: 'stop' }); } catch {}
  setTimeout(() => { try { p.worker?.terminate(); } catch {} }, 300);
  p.raw.getTracks().forEach(track => track.stop());
  try { p.track.stop(); } catch {}
  cameraVideoEls.get(socket?.id)?.remove();
  cameraVideoEls.delete(socket?.id);
}

async function toggleCamera() {
  if (cameraOn) return stopCamera();
  if (!currentRoom) return toast('Сначала войди в комнату', 'muted');
  try {
    await ensureCameraPipeline();
  } catch (error) {
    const name = String(error?.name || '');
    toast(name === 'NotAllowedError' ? 'Нет доступа к камере' : name === 'NotFoundError' ? 'Камера не найдена' : name === 'NotReadableError' ? 'Камера занята другой программой' : `Камера не включилась: ${error?.message || error}`, 'error');
    return;
  }
  cameraOn = true;
  playControlSound?.('stream-start');
  emitPresence({ camera: true });
  if (useMediaSfu()) setMediaSfuCamera(cameraPipeline.track);
  syncCameraOutgoing();
  renderRoom();
}

function stopCamera() {
  const wasOn = cameraOn;
  cameraOn = false;
  setMediaSfuCamera(null);
  for (const peerId of [...cameraOut.keys()]) {
    sendSignal(peerId, 'screen-stop', { channel: 'camera' });
    closeCameraOut(peerId);
  }
  if (!settingsCameraPreviewActive()) releaseCameraPipeline();
  if (wasOn) { emitPresence({ camera: false }); playControlSound?.('stream-stop'); }
  renderRoom();
}

function settingsCameraPreviewActive() {
  return Boolean(els.settingsModal?.classList.contains('visible') && settingsActiveTab === 'camera');
}

function cameraEncoding(sender) {
  const q = CAMERA_QUALITY[cameraSettings.quality] || CAMERA_QUALITY['720p'];
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = q.kbps * 1000;
    params.encodings[0].maxFramerate = 30;
    params.degradationPreference = 'balanced';
    sender.setParameters(params).catch(() => {});
  } catch {}
}

// Every other participant gets our camera; called from renderRoom, so joins,
// leaves and transport rebuilds all converge here.
function syncCameraOutgoing() {
  if (!currentRoom) { if (cameraOn) stopCamera(); return; }
  if (!cameraOn || !cameraPipeline || useMediaSfu()) return;
  for (const p of participants) {
    if (p.id === socket?.id || cameraOut.has(p.id)) continue;
    startCameraOut(p.id).catch(error => console.warn('Camera offer failed', error));
  }
  for (const peerId of [...cameraOut.keys()]) if (!participants.some(p => p.id === peerId)) closeCameraOut(peerId);
}

async function startCameraOut(peerId) {
  const pc = new RTCPeerConnection(rtcRoomConfig());
  const entry = { pc, sender: null };
  cameraOut.set(peerId, entry);
  const tx = pc.addTransceiver(cameraPipeline.track, { direction: 'sendonly', streams: [cameraPipeline.stream] });
  entry.sender = tx.sender;
  pc.onicecandidate = event => sendRoomCandidate(peerId, 'camera', 'cam-pub', event.candidate);
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') cameraEncoding(entry.sender);
    if (pc.connectionState === 'failed' && cameraOut.get(peerId) === entry) {
      closeCameraOut(peerId);
      setTimeout(() => syncCameraOutgoing(), 2500); // retry once things settle
    }
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendSignal(peerId, 'offer', { channel: 'camera', sessionId: 'cam-pub', description: pc.localDescription });
}

function closeCameraOut(peerId) {
  const entry = cameraOut.get(peerId);
  if (!entry) return;
  cameraOut.delete(peerId);
  entry.pc.onicecandidate = entry.pc.onconnectionstatechange = null;
  try { entry.pc.close(); } catch {}
}

function closeCameraIn(peerId) {
  const entry = cameraIn.get(peerId);
  if (!entry) return;
  cameraIn.delete(peerId);
  entry.pc.ontrack = entry.pc.onicecandidate = null;
  try { entry.pc.close(); } catch {}
  cameraVideoEls.get(peerId)?.remove();
  cameraVideoEls.delete(peerId);
}

async function handleCameraSignal(from, type, data) {
  const role = data.sessionId;
  if (type === 'screen-stop') { closeCameraIn(from); renderRoom(); return; }
  if (type === 'offer') {
    closeCameraIn(from);
    const pc = new RTCPeerConnection(rtcRoomConfig());
    const entry = { pc, stream: new MediaStream() };
    cameraIn.set(from, entry);
    pc.ontrack = event => {
      entry.stream = event.streams?.[0] || new MediaStream([event.track]);
      event.track.addEventListener('unmute', () => renderVoiceGrid());
      renderVoiceGrid();
    };
    pc.onicecandidate = event => sendRoomCandidate(from, 'camera', 'cam-sub', event.candidate);
    await pc.setRemoteDescription(data.description);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendSignal(from, 'answer', { channel: 'camera', sessionId: 'cam-sub', description: pc.localDescription });
    return;
  }
  if (type === 'answer') {
    const entry = cameraOut.get(from);
    if (entry && entry.pc.signalingState === 'have-local-offer') await entry.pc.setRemoteDescription(data.description);
    return;
  }
  if (type === 'ice-candidate' && data.candidate) {
    const entry = role === 'cam-pub' ? cameraIn.get(from) : cameraOut.get(from);
    if (entry) await entry.pc.addIceCandidate(data.candidate).catch(() => {});
  }
}

function cameraStreamFor(participant) {
  if (participant.id === socket?.id) return cameraOn && cameraPipeline ? cameraPipeline.stream : null;
  if (!participant.camera) return null;
  const stream = cameraIn.get(participant.id)?.stream;
  return stream?.getVideoTracks().some(track => track.readyState === 'live') ? stream : null;
}

function cameraVideoElement(peerId, stream) {
  let video = cameraVideoEls.get(peerId);
  if (!video) {
    video = document.createElement('video');
    video.autoplay = true; video.playsInline = true; video.muted = true;
    video.className = 'voice-card-camera';
    cameraVideoEls.set(peerId, video);
  }
  if (video.srcObject !== stream) video.srcObject = stream;
  video.classList.toggle('mirror', peerId === socket?.id && cameraSettings.mirror);
  return video;
}

function mountCameraVideos() {
  els.voiceGrid.querySelectorAll('[data-cam-slot]').forEach(slot => {
    const peerId = slot.dataset.camSlot;
    const participant = participants.find(p => p.id === peerId);
    const stream = participant && cameraStreamFor(participant);
    if (!stream) return;
    const video = cameraVideoElement(peerId, stream);
    slot.replaceWith(video);
    video.play?.().catch(() => {});
  });
}

// ---------------------------------------------------------------- settings UI
function renderCameraSettings() {
  if (!els.cameraFilterGrid) return;
  els.cameraFilterGrid.innerHTML = CAMERA_FILTERS.map(([id, label]) => `<button type="button" class="fx-chip ${cameraSettings.filter === id ? 'active' : ''}" data-camera-filter="${id}"><span class="fx-swatch fx-${id}"></span><small>${label}</small></button>`).join('');
  const custom = localStorage.getItem('p2p-camera-bg');
  els.cameraBackgroundGrid.innerHTML = CAMERA_BACKGROUNDS.map(([id, label]) => `<button type="button" class="fx-chip ${cameraSettings.background === id ? 'active' : ''}" data-camera-bg="${id}"><span class="fx-bg fx-bg-${id}"${id === 'custom' && custom ? ` style="background-image:url(${custom})"` : ''}>${id === 'custom' && !custom ? '+' : ''}</span><small>${label}</small></button>`).join('');
  if (els.cameraQualitySelect) els.cameraQualitySelect.value = cameraSettings.quality;
  if (els.cameraMirrorToggle) els.cameraMirrorToggle.checked = Boolean(cameraSettings.mirror);
  if (els.cameraBrightnessSlider) { els.cameraBrightnessSlider.value = String(cameraSettings.brightness); els.cameraBrightnessValue.textContent = `${cameraSettings.brightness}%`; }
  if (els.cameraToggleButton) {
    els.cameraToggleButton.textContent = cameraOn ? 'Выключить камеру' : 'Включить камеру в комнате';
    els.cameraToggleButton.disabled = !currentRoom && !cameraOn;
  }
}

async function populateCameraDevices() {
  if (!els.cameraDeviceSelect) return;
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    els.cameraDeviceSelect.innerHTML = devices.length
      ? devices.map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || `Камера ${i + 1}`)}</option>`).join('')
      : '<option value="">Камера не найдена</option>';
    if (cameraSettings.deviceId && devices.some(d => d.deviceId === cameraSettings.deviceId)) els.cameraDeviceSelect.value = cameraSettings.deviceId;
  } catch {}
}

async function startCameraPreview() {
  renderCameraSettings();
  if (!els.cameraPreview) return;
  try {
    const p = await ensureCameraPipeline();
    await populateCameraDevices();
    els.cameraPreview.srcObject = p.stream;
    els.cameraPreview.classList.toggle('mirror', Boolean(cameraSettings.mirror));
    els.cameraPreview.play?.().catch(() => {});
    els.cameraPreviewEmpty.hidden = true;
  } catch (error) {
    els.cameraPreviewEmpty.hidden = false;
    els.cameraPreviewEmpty.textContent = error?.name === 'NotFoundError' ? 'Камера не найдена' : error?.name === 'NotReadableError' ? 'Камера занята другой программой' : 'Не удалось открыть камеру';
  }
}

function stopCameraPreview() {
  if (els.cameraPreview) els.cameraPreview.srcObject = null;
  if (!cameraOn) releaseCameraPipeline();
}

async function restartCameraPipeline() {
  const wasOn = cameraOn;
  const peers = [...cameraOut.keys()];
  peers.forEach(closeCameraOut);
  releaseCameraPipeline();
  try { await ensureCameraPipeline(); } catch (error) { toast(`Камера не перезапустилась: ${error?.message || error}`, 'error'); if (wasOn) stopCamera(); return; }
  if (settingsCameraPreviewActive()) await startCameraPreview();
  if (wasOn) { if (useMediaSfu()) setMediaSfuCamera(cameraPipeline?.track); else syncCameraOutgoing(); }
  renderVoiceGrid();
}

function bindCameraUi() {
  els.cameraButton?.addEventListener('click', toggleCamera);
  els.cameraToggleButton?.addEventListener('click', async () => { await toggleCamera(); renderCameraSettings(); });
  els.cameraFilterGrid?.addEventListener('click', event => {
    const chip = event.target.closest('[data-camera-filter]'); if (!chip) return;
    cameraSettings.filter = chip.dataset.cameraFilter; renderCameraSettings(); pushCameraSettings();
  });
  els.cameraBackgroundGrid?.addEventListener('click', event => {
    const chip = event.target.closest('[data-camera-bg]'); if (!chip) return;
    const id = chip.dataset.cameraBg;
    if (id === 'custom' && (!localStorage.getItem('p2p-camera-bg') || event.altKey || cameraSettings.background === 'custom')) { els.cameraBackgroundInput?.click(); return; }
    cameraSettings.background = id; renderCameraSettings(); pushCameraSettings();
  });
  els.cameraBackgroundInput?.addEventListener('change', async () => {
    const file = els.cameraBackgroundInput.files?.[0];
    els.cameraBackgroundInput.value = '';
    if (!file) return;
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1280 / bitmap.width, 720 / bitmap.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      localStorage.setItem('p2p-camera-bg', canvas.toDataURL('image/jpeg', 0.85));
      cameraSettings.background = 'custom';
      renderCameraSettings(); pushCameraSettings();
      toast('Фон обновлён', 'muted');
    } catch (error) { toast(`Картинка не подошла: ${error?.message || error}`, 'error'); }
  });
  els.cameraBrightnessSlider?.addEventListener('input', () => {
    cameraSettings.brightness = clampNumber(els.cameraBrightnessSlider.value, 100, 50, 150);
    els.cameraBrightnessValue.textContent = `${cameraSettings.brightness}%`;
    pushCameraSettings();
  });
  els.cameraMirrorToggle?.addEventListener('change', () => {
    cameraSettings.mirror = Boolean(els.cameraMirrorToggle.checked); saveCameraSettings();
    els.cameraPreview?.classList.toggle('mirror', cameraSettings.mirror);
    renderVoiceGrid();
  });
  els.cameraQualitySelect?.addEventListener('change', () => {
    cameraSettings.quality = CAMERA_QUALITY[els.cameraQualitySelect.value] ? els.cameraQualitySelect.value : '720p';
    saveCameraSettings(); restartCameraPipeline();
  });
  els.cameraDeviceSelect?.addEventListener('change', () => {
    cameraSettings.deviceId = els.cameraDeviceSelect.value || ''; saveCameraSettings(); restartCameraPipeline();
  });
}

// ============================================================ media via host
// "Через сервер" rooms on a 3.7+ host: ONE connection to the host carries my
// mic + camera up and everyone else's down (like Discord). No TURN and no
// per-pair links, so it works wherever the host itself is reachable.
let mediaSfu = null;          // { pc, sessionId, micSender, videoSender, pendingIce, connected, attempts, timer }
let mediaSfuAttempts = 0;

function useMediaSfu() {
  return Boolean(config.mediaSfu && currentRoom && currentRoomMediaMode() === 'relay');
}

function startMediaSfu() {
  stopMediaSfu(false);
  if (!useMediaSfu() || !socket?.connected) return;
  const sessionId = newScreenSessionId();
  const pc = new RTCPeerConnection(sfuRtcConfig());
  const state = { pc, sessionId, micSender: null, videoSender: null, pendingIce: [], connected: false, timer: null };
  mediaSfu = state;
  pc.onicecandidate = event => {
    if (event.candidate && mediaSfu === state) sendSignal(SFU_PEER_ID, 'ice-candidate', { channel: 'media', sessionId, candidate: event.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (mediaSfu !== state) return;
    if (pc.connectionState === 'connected') {
      state.connected = true;
      mediaSfuAttempts = 0;
      if (state.timer) { clearTimeout(state.timer); state.timer = null; }
      startStats();
      resumeMediaPlayback();
      if (state.videoSender && cameraOn) cameraEncoding(state.videoSender);
    }
    if (pc.connectionState === 'failed') retryMediaSfu('соединение с сервером оборвалось');
    renderRoom();
  };
  // ontrack only resumes playback; the mid -> person map from the host's offer
  // decides whose audio / camera each track is.
  pc.ontrack = () => applyMediaMap();
  state.timer = setTimeout(() => { if (mediaSfu === state && !state.connected) retryMediaSfu('сервер не ответил'); }, 15000);
  sendSignal(SFU_PEER_ID, 'media-join', { channel: 'media', sessionId });
}

const legacySeenAt = new Map();
const legacyOffered = new Set();
let legacyToastShown = new Set();
function linkLegacyPeers() {
  if (!useMediaSfu() || !mediaSfu?.connected) return;
  const now = Date.now();
  for (const p of participants) {
    if (p.id === socket?.id || p.hostMedia || peers.has(p.id) || legacyOffered.has(p.id)) continue;
    if (!legacySeenAt.has(p.id)) { legacySeenAt.set(p.id, now); setTimeout(linkLegacyPeers, 8500); continue; }
    if (now - legacySeenAt.get(p.id) < 8000) continue;
    legacyOffered.add(p.id);
    if (!legacyToastShown.has(p.id)) { legacyToastShown.add(p.id); toast(`У ${p.name} старая версия PulseWire — пусть обновится. Пока соединяю по запасной схеме.`, 'error'); }
    makeVoiceOffer(p.id).catch(error => console.warn('Legacy voice offer failed', error));
  }
  for (const id of [...legacySeenAt.keys()]) if (!participants.some(p => p.id === id)) { legacySeenAt.delete(id); legacyOffered.delete(id); }
}

function retryMediaSfu(reason) {
  if (!currentRoom || !useMediaSfu()) return;
  mediaSfuAttempts += 1;
  const delay = Math.min(10000, 1000 * mediaSfuAttempts);
  if (mediaSfuAttempts === 2) toast(`Голос: ${reason}. Переподключаюсь…`, 'error');
  stopMediaSfu(false);
  setTimeout(() => { if (currentRoom && useMediaSfu() && !mediaSfu) startMediaSfu(); }, delay);
}

function stopMediaSfu(notify = true) {
  const state = mediaSfu;
  mediaSfu = null;
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  if (notify && socket?.connected) sendSignal(SFU_PEER_ID, 'media-leave', { channel: 'media', sessionId: state.sessionId });
  state.pc.onicecandidate = state.pc.onconnectionstatechange = state.pc.ontrack = null;
  try { state.pc.close(); } catch {}
  for (const [peerId, peer] of [...peers.entries()]) if (peer.sfu) closePeer(peerId);
  for (const [peerId, entry] of [...cameraIn.entries()]) if (!entry.pc) closeCameraIn(peerId);
}

async function handleMediaSignal(type, data) {
  const state = mediaSfu;
  if (!state || data.sessionId !== state.sessionId) return;
  const pc = state.pc;
  if (type === 'offer') {
    state.map = data.tracks || {};
    await pc.setRemoteDescription(data.description);
    const up = data.uploadMids || {};
    for (const t of pc.getTransceivers()) {
      if (t.mid && t.mid === up.audio) {
        t.direction = 'sendonly';
        state.micSender = t.sender;
        const mic = localMicStream?.getAudioTracks()[0] || null;
        if (t.sender.track !== (serverMuted ? null : mic)) await t.sender.replaceTrack(serverMuted ? null : mic);
      } else if (t.mid && t.mid === up.video) {
        t.direction = 'sendonly';
        state.videoSender = t.sender;
        const cam = cameraOn && cameraPipeline ? cameraPipeline.track : null;
        if (t.sender.track !== cam) await t.sender.replaceTrack(cam);
      } else if (t.mid && t.direction !== 'recvonly' && t.direction !== 'inactive') {
        t.direction = 'recvonly';
      }
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendSignal(SFU_PEER_ID, 'answer', { channel: 'media', sessionId: state.sessionId, description: pc.localDescription });
    for (const c of state.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    applyMediaMap();
    return;
  }
  if (type === 'ice-candidate' && data.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else state.pendingIce.push(data.candidate);
    return;
  }
  if (type === 'screen-stop') retryMediaSfu(data.error || 'сервер закрыл соединение');
}

// Host's mid -> { peer, kind } map: route each received track to that person.
function applyMediaMap() {
  const state = mediaSfu;
  if (!state?.map) return;
  const audio = new Map(), video = new Map();
  for (const t of state.pc.getTransceivers()) {
    const info = t.mid && state.map[t.mid];
    if (!info || !t.receiver?.track) continue;
    (info.kind === 'video' ? video : audio).set(info.peer, t.receiver.track);
  }
  for (const [peerId, track] of audio) {
    let peer = peers.get(peerId);
    if (peer && !peer.sfu) continue; // an old client still talking peer-to-peer
    if (!peer) {
      peer = { id: peerId, sfu: true, pc: state.pc, micSender: null, remoteMicStream: new MediaStream([track]), pendingIce: [], audioElement: null, volumePercent: null, rtt: null, relay: true, audioBytesReceived: 0, audioBytesSent: 0 };
      peers.set(peerId, peer);
    } else if (peer.remoteMicStream.getAudioTracks()[0] !== track) {
      peer.remoteMicStream = new MediaStream([track]);
      if (peer.audioElement) peer.audioElement.srcObject = peer.remoteMicStream;
      destroyPeerBoostPipeline(peer);
    }
    peer.pc = state.pc;
    const el = ensureRemoteAudio(peer);
    el.muted = deafened || participantIsServerMuted(peerId);
    applyPeerVolume(peerId);
    resumeMediaElement(el);
  }
  for (const [peerId, peer] of [...peers.entries()]) if (peer.sfu && !audio.has(peerId)) closePeer(peerId);
  for (const [peerId, track] of video) {
    const entry = cameraIn.get(peerId);
    if (entry && entry.pc) continue;
    if (!entry || entry.stream.getVideoTracks()[0] !== track) {
      cameraVideoEls.get(peerId)?.remove();
      cameraVideoEls.delete(peerId);
      cameraIn.set(peerId, { pc: null, stream: new MediaStream([track]) });
      track.addEventListener('unmute', () => renderVoiceGrid());
    }
  }
  for (const [peerId, entry] of [...cameraIn.entries()]) if (!entry.pc && !video.has(peerId)) closeCameraIn(peerId);
  renderRoom();
}

async function setMediaSfuCamera(track) {
  const sender = mediaSfu?.videoSender;
  if (!sender) return;
  try {
    await sender.replaceTrack(track || null);
    if (track) cameraEncoding(sender);
  } catch (error) { console.warn('Camera to host failed', error); }
}

// ============================================== profile media & wallpaper
// Animated avatars and profile banners live on the host (`/media`): the profile
// carries only `media:<id>`. The original files stay in IndexedDB so they can
// be re-uploaded after a host restart. The wallpaper never leaves this PC.
const MEDIA_MAX_BYTES = 4 * 1024 * 1024;
let profileBanner = (() => { const v = localStorage.getItem('p2p-profile-banner') || ''; return /^media:[0-9a-f]{16}$/.test(v) ? v : ''; })();
let pendingProfileBanner = profileBanner;
let wallpaperUrl = '';
let wallpaperDim = clampNumber(localStorage.getItem('p2p-wallpaper-dim'), 45, 0, 90);

function isMediaRef(value) {
  return /^media:[0-9a-f]{16}$/.test(String(value || ''));
}
function hostHttpBase() {
  const parsed = parseServerEndpoint(connectedSignalHost);
  return parsed ? `http://${parsed.host}:${parsed.port}` : '';
}
function mediaUrl(ref) {
  const base = hostHttpBase();
  return isMediaRef(ref) && base ? `${base}/media/${ref.slice(6)}` : '';
}
async function uploadMedia(blob) {
  const base = hostHttpBase();
  if (!base) throw new Error('сначала подключись к серверу');
  if (blob.size > MEDIA_MAX_BYTES) throw new Error('файл больше 4 МБ');
  // text/plain keeps it a "simple" request: no CORS preflight to the host.
  const response = await fetch(`${base}/media`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: blob });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.id) throw new Error(result.error || `сервер ответил ${response.status}`);
  return `media:${result.id}`;
}

function mediaDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pulsewire-media', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function mediaDbPut(key, blob) {
  const db = await mediaDb();
  await new Promise((resolve, reject) => { const tx = db.transaction('files', 'readwrite'); blob ? tx.objectStore('files').put(blob, key) : tx.objectStore('files').delete(key); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
  db.close();
}
async function mediaDbGet(key) {
  const db = await mediaDb();
  const value = await new Promise(resolve => { const req = db.transaction('files').objectStore('files').get(key); req.onsuccess = () => resolve(req.result || null); req.onerror = () => resolve(null); });
  db.close();
  return value;
}

// After (re)connecting: put our avatar / banner back if the host lost them.
async function ensureProfileMediaOnHost() {
  for (const [ref, key] of [[customAvatarData, 'avatar'], [profileBanner, 'banner']]) {
    if (!isMediaRef(ref)) continue;
    try {
      const head = await fetch(mediaUrl(ref), { method: 'HEAD', cache: 'no-store' });
      if (head.ok) continue;
      const blob = await mediaDbGet(key);
      if (blob) await uploadMedia(blob);
    } catch (error) { console.warn('Profile media re-upload failed', key, error); }
  }
}

async function isAnimatedImage(file) {
  if (/gif/i.test(file.type)) return true;
  if (!/webp/i.test(file.type)) return false;
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  for (let i = 12; i < head.length - 4; i++) if (head[i] === 0x41 && head[i + 1] === 0x4E && head[i + 2] === 0x49 && head[i + 3] === 0x4D) return true; // "ANIM"
  return false;
}

async function scaleImageToBlob(file, maxW, maxH, type = 'image/jpeg', quality = 0.86) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxW / bitmap.width, maxH / bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return await new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

// ---------------------------------------------------------------- banner
function bannerStyle(ref) {
  const url = mediaUrl(ref);
  return url ? `background-image:url('${url}')` : '';
}

function renderProfileBannerEditor() {
  if (els.profileBannerPreview) {
    els.profileBannerPreview.style.cssText = bannerStyle(pendingProfileBanner);
    els.profileBannerPreview.classList.toggle('has-image', Boolean(pendingProfileBanner));
  }
  if (els.removeProfileBannerButton) els.removeProfileBannerButton.disabled = !pendingProfileBanner;
  const heroBanner = document.querySelector('.profile-hero-banner');
  if (heroBanner) {
    heroBanner.style.cssText = bannerStyle(pendingProfileBanner);
    heroBanner.classList.toggle('has-image', Boolean(pendingProfileBanner));
  }
}

async function handleProfileBannerFile() {
  const file = els.profileBannerInput?.files?.[0];
  if (els.profileBannerInput) els.profileBannerInput.value = '';
  if (!file) return;
  try {
    const isVideo = /^video\//i.test(file.type || '');
    if (!isVideo && !/^image\/(?:png|jpeg|webp|gif)$/i.test(file.type || '')) throw new Error('нужен GIF, MP4, PNG, JPG или WebP');
    if (isVideo) toast('Делаю анимированный фон из видео…', 'muted');
    const animated = isVideo || await isAnimatedImage(file);
    let blob = isVideo ? await videoToGif(file, { width: 480, height: 192, fps: 10, maxSeconds: 6 }) : animated ? file : await scaleImageToBlob(file, 1200, 480);
    if (isVideo && blob.size > MEDIA_MAX_BYTES) blob = await videoToGif(file, { width: 360, height: 144, fps: 8, maxSeconds: 5 });
    if (blob.size > MEDIA_MAX_BYTES) throw new Error('анимированный фон до 4 МБ');
    toast('Загружаю фон профиля…', 'muted');
    pendingProfileBanner = await uploadMedia(blob);
    await mediaDbPut('banner', blob).catch(() => {});
    renderProfileBannerEditor();
    toast(animated ? 'Анимированный фон готов — нажми «Сохранить»' : 'Фон готов — нажми «Сохранить»');
  } catch (error) {
    toast(`Фон не принят: ${error.message}`, 'error');
  }
}

// ---------------------------------------------------------------- wallpaper
function applyWallpaper() {
  const root = document.documentElement;
  root.classList.toggle('has-wallpaper', Boolean(wallpaperUrl));
  if (wallpaperUrl) root.style.setProperty('--wallpaper', `url("${wallpaperUrl}")`);
  else root.style.removeProperty('--wallpaper');
  root.style.setProperty('--wallpaper-dim', String(wallpaperDim / 100));
  if (els.wallpaperPreview) {
    const isVideo = document.documentElement.classList.contains('wallpaper-video');
    els.wallpaperPreview.style.backgroundImage = wallpaperUrl && !isVideo ? `url("${wallpaperUrl}")` : '';
    els.wallpaperPreview.querySelector('span').textContent = isVideo ? '▶ Видео-обои' : '+ Выбрать картинку';
    els.wallpaperPreview.classList.toggle('is-video', isVideo);
    els.wallpaperPreview.classList.toggle('has-image', Boolean(wallpaperUrl));
  }
  if (els.removeWallpaperButton) els.removeWallpaperButton.disabled = !wallpaperUrl;
  if (els.wallpaperDimSlider) { els.wallpaperDimSlider.value = String(wallpaperDim); els.wallpaperDimValue.textContent = `${wallpaperDim}%`; }
  if (els.wallpaperDimRow) els.wallpaperDimRow.hidden = !wallpaperUrl;
}

async function loadWallpaper() {
  let isVideo = false;
  try {
    const blob = await mediaDbGet('wallpaper');
    if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
    wallpaperUrl = blob ? URL.createObjectURL(blob) : '';
    isVideo = Boolean(blob && /^video\//i.test(blob.type || ''));
  } catch { wallpaperUrl = ''; }
  // Video wallpaper: a muted looping <video> behind the interface.
  let video = document.getElementById('wallpaperVideo');
  if (isVideo && wallpaperUrl) {
    if (!video) { video = document.createElement('video'); video.id = 'wallpaperVideo'; video.muted = true; video.loop = true; video.autoplay = true; video.playsInline = true; document.body.prepend(video); }
    video.src = wallpaperUrl;
    video.play().catch(() => {});
  } else video?.remove();
  document.documentElement.classList.toggle('wallpaper-video', isVideo && Boolean(wallpaperUrl));
  applyWallpaper();
}

async function handleWallpaperFile() {
  const file = els.wallpaperInput?.files?.[0];
  if (els.wallpaperInput) els.wallpaperInput.value = '';
  if (!file) return;
  try {
    const isVideo = /^video\//i.test(file.type || '');
    if (!isVideo && !/^image\/(?:png|jpeg|webp|gif)$/i.test(file.type || '')) throw new Error('нужен MP4, GIF, PNG, JPG или WebP');
    const animated = isVideo || await isAnimatedImage(file);
    const blob = animated ? file : await scaleImageToBlob(file, 2560, 1440, 'image/jpeg', 0.88);
    if (blob.size > 200 * 1024 * 1024) throw new Error('файл больше 200 МБ');
    await mediaDbPut('wallpaper', blob);
    await loadWallpaper();
    toast('Обои поставлены');
  } catch (error) {
    toast(`Обои не поставились: ${error.message}`, 'error');
  }
}

function bindProfileMediaUi() {
  els.chooseProfileBannerButton?.addEventListener('click', () => els.profileBannerInput?.click());
  els.profileBannerPreview?.addEventListener('click', () => els.profileBannerInput?.click());
  els.profileBannerInput?.addEventListener('change', handleProfileBannerFile);
  els.removeProfileBannerButton?.addEventListener('click', () => { pendingProfileBanner = ''; renderProfileBannerEditor(); });
  els.chooseWallpaperButton?.addEventListener('click', () => els.wallpaperInput?.click());
  els.wallpaperPreview?.addEventListener('click', () => els.wallpaperInput?.click());
  els.wallpaperInput?.addEventListener('change', handleWallpaperFile);
  els.removeWallpaperButton?.addEventListener('click', async () => { await mediaDbPut('wallpaper', null).catch(() => {}); await loadWallpaper(); toast('Обои убраны', 'muted'); });
  els.wallpaperDimSlider?.addEventListener('input', () => {
    wallpaperDim = clampNumber(els.wallpaperDimSlider.value, 45, 0, 90);
    localStorage.setItem('p2p-wallpaper-dim', String(wallpaperDim));
    applyWallpaper();
  });
  loadWallpaper();
}

// ---------------------------------------------------------------- video -> GIF
// MP4 / WebM avatars and banners: CSS backgrounds cannot play video, so the
// clip is turned into an animated GIF here (frames grabbed while it plays,
// one 256-colour palette, LZW) and then handled like any animated picture.
function gifLzw(pixels, minCodeSize = 8) {
  const clear = 1 << minCodeSize, eoi = clear + 1;
  let codeSize = minCodeSize + 1, next = eoi + 1;
  const dict = new Map();
  const out = [];
  let cur = 0, bits = 0;
  const write = code => { cur |= code << bits; bits += codeSize; while (bits >= 8) { out.push(cur & 255); cur >>>= 8; bits -= 8; } };
  write(clear);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const k = pixels[i];
    const key = prefix * 256 + k;
    const found = dict.get(key);
    if (found !== undefined) { prefix = found; continue; }
    write(prefix);
    if (next < 4096) {
      if (next >= (1 << codeSize) && codeSize < 12) codeSize++;
      dict.set(key, next++);
    } else {
      write(clear);
      dict.clear();
      codeSize = minCodeSize + 1;
      next = eoi + 1;
    }
    prefix = k;
  }
  write(prefix);
  if (next >= (1 << codeSize) && codeSize < 12) codeSize++;
  write(eoi);
  if (bits > 0) out.push(cur & 255);
  const blocks = [minCodeSize];
  for (let i = 0; i < out.length; i += 255) {
    const chunk = out.slice(i, i + 255);
    blocks.push(chunk.length, ...chunk);
  }
  blocks.push(0);
  return blocks;
}

function encodeGif(frames, width, height, delayCs) {
  // palette: most common 15-bit colours over all frames (sampled)
  const hist = new Uint32Array(32768);
  for (const data of frames) for (let i = 0; i < data.length; i += 8) hist[((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3)]++;
  const keys = [...hist.keys()].filter(k => hist[k]).sort((a, b) => hist[b] - hist[a]).slice(0, 256);
  while (keys.length < 256) keys.push(0);
  const pal = keys.map(k => [((k >> 10) << 3) | 4, (((k >> 5) & 31) << 3) | 4, ((k & 31) << 3) | 4]);
  const cache = new Int16Array(32768).fill(-1);
  const nearest = key => {
    if (cache[key] >= 0) return cache[key];
    const r = ((key >> 10) << 3) | 4, g = (((key >> 5) & 31) << 3) | 4, b = ((key & 31) << 3) | 4;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < 256; i++) { const p = pal[i]; const d = (p[0] - r) ** 2 * 3 + (p[1] - g) ** 2 * 4 + (p[2] - b) ** 2 * 2; if (d < bestD) { bestD = d; best = i; } }
    cache[key] = best;
    return best;
  };
  const bytes = [];
  const push = (...v) => bytes.push(...v);
  const u16 = v => [v & 255, (v >> 8) & 255];
  push(...[...'GIF89a'].map(c => c.charCodeAt(0)), ...u16(width), ...u16(height), 0xF7, 0, 0);
  for (const p of pal) push(p[0], p[1], p[2]);
  push(0x21, 0xFF, 0x0B, ...[...'NETSCAPE2.0'].map(c => c.charCodeAt(0)), 0x03, 0x01, 0, 0, 0);
  const indices = new Uint8Array(width * height);
  for (const data of frames) {
    for (let i = 0, j = 0; i < data.length; i += 4, j++) indices[j] = nearest(((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3));
    push(0x21, 0xF9, 0x04, 0x04, ...u16(delayCs), 0, 0);
    push(0x2C, 0, 0, 0, 0, ...u16(width), ...u16(height), 0);
    const lzw = gifLzw(indices);
    for (let i = 0; i < lzw.length; i += 65536) bytes.push(...lzw.slice(i, i + 65536));
  }
  push(0x3B);
  return new Blob([new Uint8Array(bytes)], { type: 'image/gif' });
}

async function videoToGif(file, { size = 160, fps = 12, maxSeconds = 6, width = size, height = size } = {}) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = url;
  try {
    await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(new Error('видео не открылось (нужен MP4 или WebM)')); setTimeout(() => reject(new Error('видео не загрузилось')), 15000); });
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.max(width / vw, height / vh);
    const dw = vw * s, dh = vh * s;
    const frames = [];
    const step = 1 / fps;
    let nextAt = 0;
    await video.play();
    await new Promise(resolve => {
      const grab = () => {
        const t = video.currentTime;
        if (t >= nextAt || frames.length === 0) {
          ctx.drawImage(video, (width - dw) / 2, (height - dh) / 2, dw, dh);
          frames.push(ctx.getImageData(0, 0, width, height).data);
          nextAt += step;
        }
        if (video.ended || t >= maxSeconds || frames.length >= fps * maxSeconds) return resolve();
        if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(grab); else setTimeout(grab, 1000 / (fps * 2));
      };
      video.onended = () => resolve();
      grab();
    });
    video.pause();
    if (frames.length < 2) throw new Error('слишком короткое видео');
    return encodeGif(frames, width, height, Math.max(2, Math.round(100 / fps)));
  } finally {
    URL.revokeObjectURL(url);
    video.removeAttribute('src');
  }
}

// ================================================================== overlay
// Transparent always-on-top window over games (see src-tauri/src/overlay.rs):
// this window sends it the voice channel state; settings live in Settings ->
// Overlay and stay on this PC.
let overlayConfig = (() => {
  const base = { enabled: false, corner: 'top-left', mode: 'all', scale: 100, opacity: 70, showHeader: true };
  try { return { ...base, ...JSON.parse(localStorage.getItem('p2p-overlay') || '{}') }; } catch { return base; }
})();
let overlayPushTimer = null;

function overlayAvailable() {
  return Boolean(window.desktopApi?.setOverlay);
}

function saveOverlayConfig() {
  try { localStorage.setItem('p2p-overlay', JSON.stringify(overlayConfig)); } catch {}
}

function overlayState() {
  if (!currentRoom) return { room: null, config: overlayConfig };
  const members = participants.map(p => {
    const self = p.id === socket?.id;
    return {
      id: p.id,
      name: p.name || 'Участник',
      self,
      speaking: Boolean(self ? speaking && !muted && !serverMuted : p.speaking && !p.muted),
      muted: Boolean(self ? muted : p.muted),
      serverMuted: Boolean(self ? serverMuted : p.serverMuted),
      deafened: Boolean(self ? deafened : p.deafened),
      streaming: Boolean(p.screenSharing),
      camera: Boolean(self ? cameraOn : p.camera),
      avatarClass: avatarExtraClass(p.avatarId),
      avatarStyle: avatarInlineStyle(p.avatarId, p.name, p.avatarData),
      avatarHtml: avatarContent(p.avatarId, p.name)
    };
  });
  return { room: currentRoom.name, ping: Number.isFinite(serverRttMs) ? serverRttMs : null, members, config: overlayConfig };
}

function queueOverlayPush() {
  if (!overlayConfig.enabled || !overlayAvailable() || overlayPushTimer) return;
  overlayPushTimer = setTimeout(() => {
    overlayPushTimer = null;
    window.desktopApi.pushOverlayState(overlayState()).catch(() => {});
  }, 60);
}

async function applyOverlay() {
  if (!overlayAvailable()) return;
  try {
    await window.desktopApi.setOverlay(overlayConfig);
    if (overlayConfig.enabled) setTimeout(queueOverlayPush, 400);
  } catch (error) {
    toast(`Оверлей не открылся: ${error.message}`, 'error');
  }
}

function renderOverlaySettings() {
  if (!els.overlayEnabledToggle) return;
  els.overlayEnabledToggle.checked = Boolean(overlayConfig.enabled);
  els.overlayModeSelect.value = overlayConfig.mode;
  els.overlayHeaderToggle.checked = overlayConfig.showHeader !== false;
  els.overlayScaleSlider.value = String(overlayConfig.scale); els.overlayScaleValue.textContent = `${overlayConfig.scale}%`;
  els.overlayOpacitySlider.value = String(overlayConfig.opacity); els.overlayOpacityValue.textContent = `${overlayConfig.opacity}%`;
  document.querySelectorAll('[data-overlay-corner]').forEach(b => b.classList.toggle('active', b.dataset.overlayCorner === overlayConfig.corner));
  els.overlaySettingsBody?.classList.toggle('disabled', !overlayConfig.enabled);
  if (!overlayAvailable()) els.overlayUnavailable.hidden = false;
}

function bindOverlayUi() {
  const changed = (reposition = false) => { saveOverlayConfig(); renderOverlaySettings(); if (reposition) applyOverlay(); else queueOverlayPush(); };
  els.overlayEnabledToggle?.addEventListener('change', () => { overlayConfig.enabled = els.overlayEnabledToggle.checked; changed(true); toast(overlayConfig.enabled ? 'Оверлей включён' : 'Оверлей выключен', 'muted'); });
  els.overlayModeSelect?.addEventListener('change', () => { overlayConfig.mode = els.overlayModeSelect.value === 'speaking' ? 'speaking' : 'all'; changed(); });
  els.overlayHeaderToggle?.addEventListener('change', () => { overlayConfig.showHeader = els.overlayHeaderToggle.checked; changed(); });
  els.overlayScaleSlider?.addEventListener('input', () => { overlayConfig.scale = clampNumber(els.overlayScaleSlider.value, 100, 70, 160); changed(); });
  els.overlayOpacitySlider?.addEventListener('input', () => { overlayConfig.opacity = clampNumber(els.overlayOpacitySlider.value, 70, 0, 100); changed(); });
  document.querySelectorAll('[data-overlay-corner]').forEach(b => b.addEventListener('click', () => { overlayConfig.corner = b.dataset.overlayCorner; changed(true); }));
  // the overlay page asks for the state when it (re)loads
  window.desktopApi?.onOverlayState?.(payload => { if (payload?.request && overlayConfig.enabled) { overlayPushTimer = null; window.desktopApi.pushOverlayState(overlayState()).catch(() => {}); } });
  renderOverlaySettings();
  if (overlayConfig.enabled) setTimeout(applyOverlay, 1500);
}

const AVATAR_PACK = [
  { id: 'initials', label: 'Инициалы', kind: null },
  { id: 'ghost', label: 'Ghost', kind: 'ghost', a: '#8d72ff', b: '#4936a8' },
  { id: 'goose', label: 'Goose', kind: 'goose', a: '#45d3cb', b: '#176b7b' },
  { id: 'cat-pink', label: 'Cat', kind: 'cat', a: '#ff79ba', b: '#993d78' },
  { id: 'orbit', label: 'Orbit', kind: 'orbit', a: '#6d5dfc', b: '#273a8f' },
  { id: 'pulse', label: 'Pulse', kind: 'pulse', a: '#35d59a', b: '#116a58' },
  { id: 'bolt', label: 'Bolt', kind: 'bolt', a: '#ffd45b', b: '#bd6c22' },
  { id: 'prism', label: 'Prism', kind: 'prism', a: '#f17cff', b: '#6447c6' },
  { id: 'moon', label: 'Moon', kind: 'moon', a: '#a6b8d8', b: '#3f4b68' },
  { id: 'signal', label: 'Signal', kind: 'signal', a: '#58c8ff', b: '#245a99' },
  { id: 'pixel', label: 'Pixel', kind: 'pixel', a: '#ff7c6e', b: '#8f2f49' },
  { id: 'void', label: 'Void', kind: 'void', a: '#4f5563', b: '#12151c' },
  { id: 'robot', label: 'Bot', kind: 'robot', a: '#62d8dc', b: '#335786' },
  { id: 'shark', label: 'Shark', kind: 'shark', a: '#55baff', b: '#315586' },
  { id: 'ice', label: 'Ice', kind: 'ice', a: '#75ddff', b: '#3d68b0' },
  { id: 'planet', label: 'Planet', kind: 'planet', a: '#bb68ff', b: '#41479c' }
];

const LEGACY_AVATAR_ALIASES = {
  'cat-black':'void', frog:'pulse', fox:'bolt', panda:'pixel', raccoon:'signal', owl:'moon',
  skull:'void', alien:'orbit', ninja:'void', wizard:'prism', coffee:'pulse', fire:'bolt'
};
const MAX_CUSTOM_AVATAR_DATA = 96 * 1024;

function normalizeThemeId(value) {
  const id = String(value || 'default');
  return THEMES.some(theme => theme.id === id) ? id : 'default';
}
function normalizeAvatarId(value) {
  const raw = String(value || 'initials');
  if (raw === 'custom') return 'custom';
  const id = LEGACY_AVATAR_ALIASES[raw] || raw;
  return AVATAR_PACK.some(avatar => avatar.id === id) ? id : 'initials';
}
function normalizeAvatarData(value) {
  const data = String(value || '');
  if (!data || data.length > MAX_CUSTOM_AVATAR_DATA) return '';
  if (/^media:[0-9a-f]{16}$/.test(data)) return data; // animated avatar on the host
  return /^data:image\/(?:webp|png|jpeg);base64,[a-z0-9+/=]+$/i.test(data) ? data : '';
}
function getAvatarSpec(id) {
  const normalized = normalizeAvatarId(id);
  if (normalized === 'custom') return { id:'custom', label:'Своя', kind:'custom' };
  return AVATAR_PACK.find(avatar => avatar.id === normalized) || AVATAR_PACK[0];
}
function avatarInlineStyle(id, name, avatarData = '') {
  const normalized = normalizeAvatarId(id);
  if (normalized === 'custom') {
    const safeData = normalizeAvatarData(avatarData);
    const src = isMediaRef(safeData) ? mediaUrl(safeData) : safeData;
    // Single quotes: this string goes into style="..." attributes of templates.
    if (src) return `background-image:url('${src}');background-size:cover;background-position:center;background-repeat:no-repeat;`;
    return `--avatar-hue:${avatarHue(name)}`;
  }
  const spec = getAvatarSpec(normalized);
  if (!spec.kind) return `--avatar-hue:${avatarHue(name)}`;
  return `--avatar-a:${spec.a};--avatar-b:${spec.b};--avatar-fg:#fff`;
}
function avatarSvg(kind) {
  const common = 'class="avatar-icon-svg" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"';
  switch (kind) {
    case 'orbit': return `<svg ${common}><circle cx="32" cy="32" r="7" fill="currentColor"/><ellipse cx="32" cy="32" rx="22" ry="10" transform="rotate(-22 32 32)" fill="none" stroke="currentColor" stroke-width="4"/><circle cx="49" cy="23" r="3" fill="currentColor"/></svg>`;
    case 'pulse': return `<svg ${common}><path d="M10 34h10l5-14 8 27 7-20 5 7h9" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'bolt': return `<svg ${common}><path d="M36 8 16 36h14l-3 20 21-30H34z" fill="currentColor"/></svg>`;
    case 'prism': return `<svg ${common}><path d="M32 10 52 48H12z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/><path d="m21 31 11 17 11-17" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linejoin="round" opacity=".8"/></svg>`;
    case 'moon': return `<svg ${common}><path d="M43 13c-13 2-20 14-16 25 3 9 12 14 22 11-5 5-12 8-19 7-13-2-22-14-20-27 2-12 13-20 25-20 3 0 6 1 8 4Z" fill="currentColor"/></svg>`;
    case 'signal': return `<svg ${common}><circle cx="32" cy="42" r="4" fill="currentColor"/><path d="M22 33c6-6 14-6 20 0M15 25c10-10 24-10 34 0M9 17c14-14 32-14 46 0" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'pixel': return `<svg ${common}><path d="M14 14h14v14H14zm22 0h14v14H36zM14 36h14v14H14zm22 0h14v14H36z" fill="currentColor"/><path d="M28 28h8v8h-8z" fill="currentColor" opacity=".55"/></svg>`;
    case 'void': return `<svg ${common}><circle cx="32" cy="32" r="21" fill="none" stroke="currentColor" stroke-width="4"/><circle cx="32" cy="32" r="10" fill="currentColor"/><path d="M32 5v8M32 51v8M5 32h8M51 32h8" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;
    case 'cat': return `<svg ${common}><path d="M18 24 22 12 31 19 41 12 46 24" fill="currentColor" opacity=".18"/><path d="M18 24 22 12 31 19 41 12 46 24" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/><path d="M18 25c0-8 6-14 14-14s14 6 14 14v6c0 10-8 18-18 18s-18-8-18-18v-6c0 0 8 3 22 3s14-3 14-3" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M25 35h0M39 35h0" stroke="currentColor" stroke-width="4.5" stroke-linecap="round"/><path d="M29 40c2 2 4 2 6 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M24 40 16 38M24 44 16 45M40 40 48 38M40 44 48 45" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>`;
    case 'catMask': return `<svg ${common}><path d="M18 24 22 12 31 19 41 12 46 24" fill="currentColor" opacity=".15"/><path d="M18 24 22 12 31 19 41 12 46 24" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/><path d="M16 30c0-9 7-16 16-16s16 7 16 16v4c0 9-7 16-16 16s-16-7-16-16z" stroke="currentColor" stroke-width="4" fill="none"/><path d="M14 29c5 5 12 7 18 7s13-2 18-7" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M24 39h0M40 39h0" stroke="currentColor" stroke-width="4.5" stroke-linecap="round"/><path d="M28 45c3 1 5 1 8 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'goose': return `<svg ${common}><path d="M26 16c0-4 3-7 7-7 4 0 7 3 7 7 0 3-1 6-4 8v12c0 8-6 14-14 14-6 0-11-3-14-8 5 2 11 2 15-1 3-2 5-5 5-9v-4c-2-2-4-5-4-8 0-2 1-4 3-4 2 0 3 1 4 2" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M39 16h8l-5 4h-4" fill="currentColor"/><circle cx="34" cy="15" r="2.4" fill="currentColor"/></svg>`;
    case 'frog': return `<svg ${common}><circle cx="22" cy="18" r="7" stroke="currentColor" stroke-width="4" fill="none"/><circle cx="42" cy="18" r="7" stroke="currentColor" stroke-width="4" fill="none"/><path d="M13 28c0-8 8-13 19-13s19 5 19 13v4c0 11-8 18-19 18s-19-7-19-18z" stroke="currentColor" stroke-width="4" fill="none"/><circle cx="22" cy="19" r="2" fill="currentColor"/><circle cx="42" cy="19" r="2" fill="currentColor"/><path d="M23 39c3 3 15 3 18 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'shark': return `<svg ${common}><path d="M12 35c7-2 14-10 17-17 5 4 10 6 17 7-2 2-3 5-3 8 0 3 1 5 3 7-8 1-14 3-20 9 0-5-1-8-6-11-3-1-5-2-8-3z" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/><path d="M29 18 34 10 37 19" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/><circle cx="39" cy="27" r="2.2" fill="currentColor"/><path d="M41 33c-3 2-7 2-10 0" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/></svg>`;
    case 'fox': return `<svg ${common}><path d="M18 26 22 12l10 9 10-9 4 14" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/><path d="M18 26c0 14 7 24 14 24s14-10 14-24c-3 4-8 6-14 6s-11-2-14-6Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/><path d="M24 37 18 44M40 37l6 7" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/><circle cx="26" cy="35" r="2.1" fill="currentColor"/><circle cx="38" cy="35" r="2.1" fill="currentColor"/><path d="M29 42c2 1 4 1 6 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'panda': return `<svg ${common}><circle cx="20" cy="17" r="6" fill="currentColor" opacity=".28"/><circle cx="44" cy="17" r="6" fill="currentColor" opacity=".28"/><circle cx="32" cy="33" r="18" stroke="currentColor" stroke-width="4" fill="none"/><ellipse cx="25" cy="31" rx="6" ry="8" fill="currentColor" opacity=".23"/><ellipse cx="39" cy="31" rx="6" ry="8" fill="currentColor" opacity=".23"/><circle cx="25" cy="31" r="2.2" fill="currentColor"/><circle cx="39" cy="31" r="2.2" fill="currentColor"/><path d="M29 39c2 3 4 3 6 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'raccoon': return `<svg ${common}><path d="M15 31c0-10 8-17 17-17s17 7 17 17v3c0 9-8 16-17 16s-17-7-17-16z" stroke="currentColor" stroke-width="4" fill="none"/><path d="M16 28c5-4 10-6 16-6s11 2 16 6c-2 4-5 6-9 7l-14 1c-4-1-7-3-9-8Z" fill="currentColor" opacity=".22"/><circle cx="25" cy="30" r="2.2" fill="currentColor"/><circle cx="39" cy="30" r="2.2" fill="currentColor"/><path d="M29 39c2 2 4 2 6 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M20 17 24 13M44 17 40 13" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'owl': return `<svg ${common}><path d="M20 20 17 14M44 20 47 14" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M18 27c0-9 6-15 14-15s14 6 14 15v7c0 9-6 16-14 16s-14-7-14-16z" stroke="currentColor" stroke-width="4" fill="none"/><circle cx="25" cy="30" r="5.5" stroke="currentColor" stroke-width="3" fill="none"/><circle cx="39" cy="30" r="5.5" stroke="currentColor" stroke-width="3" fill="none"/><circle cx="25" cy="30" r="1.8" fill="currentColor"/><circle cx="39" cy="30" r="1.8" fill="currentColor"/><path d="M32 36 29 41h6z" fill="currentColor"/></svg>`;
    case 'robot': return `<svg ${common}><rect x="16" y="16" width="32" height="32" rx="8" stroke="currentColor" stroke-width="4" fill="none"/><path d="M32 10v6" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><circle cx="32" cy="8" r="2.5" fill="currentColor"/><circle cx="25" cy="28" r="3" fill="currentColor"/><circle cx="39" cy="28" r="3" fill="currentColor"/><path d="M24 39h16" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M13 30h4M47 30h4" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'ghost': return `<svg ${common}><path d="M18 47V29c0-9 6-15 14-15s14 6 14 15v18l-6-4-4 4-4-4-4 4-4-4Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/><circle cx="27" cy="30" r="2.2" fill="currentColor"/><circle cx="37" cy="30" r="2.2" fill="currentColor"/><path d="M28 38c2 1 6 1 8 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'skull': return `<svg ${common}><path d="M20 30c0-8 5-14 12-14s12 6 12 14c0 5-2 8-5 10v6H25v-6c-3-2-5-5-5-10Z" stroke="currentColor" stroke-width="4" fill="none"/><circle cx="26" cy="30" r="4" stroke="currentColor" stroke-width="3" fill="none"/><circle cx="38" cy="30" r="4" stroke="currentColor" stroke-width="3" fill="none"/><path d="M32 34v4M28 44v5M32 44v5M36 44v5" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;
    case 'alien': return `<svg ${common}><path d="M32 12c11 0 18 9 18 17 0 13-8 23-18 23S14 42 14 29c0-8 7-17 18-17Z" stroke="currentColor" stroke-width="4" fill="none"/><ellipse cx="24" cy="30" rx="4.5" ry="7" transform="rotate(-20 24 30)" fill="currentColor" opacity=".88"/><ellipse cx="40" cy="30" rx="4.5" ry="7" transform="rotate(20 40 30)" fill="currentColor" opacity=".88"/><path d="M26 41c4 2 8 2 12 0" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/></svg>`;
    case 'ninja': return `<svg ${common}><circle cx="32" cy="32" r="17" stroke="currentColor" stroke-width="4" fill="none"/><path d="M18 28c4-5 8-7 14-7s10 2 14 7c-2 5-7 8-14 8s-12-3-14-8Z" fill="currentColor" opacity=".24"/><circle cx="26" cy="29" r="2.1" fill="currentColor"/><circle cx="38" cy="29" r="2.1" fill="currentColor"/><path d="M18 21c4-4 9-6 14-6s10 2 14 6" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M22 41c6 3 14 3 20 0" stroke="currentColor" stroke-width="4" stroke-linecap="round"/></svg>`;
    case 'wizard': return `<svg ${common}><path d="M33 11 20 28h10l-5 12 19-22H33Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/><path d="M21 42c2 5 7 8 11 8s9-3 11-8" stroke="currentColor" stroke-width="4" stroke-linecap="round"/><path d="M27 45c2 1 8 1 10 0" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>`;
    case 'coffee': return `<svg ${common}><path d="M20 22h20v11c0 7-4 12-10 12s-10-5-10-12Z" stroke="currentColor" stroke-width="4" fill="none"/><path d="M40 25h5c4 0 6 2 6 5s-2 5-6 5h-5" stroke="currentColor" stroke-width="4" fill="none"/><path d="M24 16c-2 2-2 5 0 7M32 14c-2 2-2 5 0 7" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/></svg>`;
    case 'fire': return `<svg ${common}><path d="M36 14c1 7-5 8-5 14 0 3 2 5 5 6-1-5 4-7 6-11 3 3 5 8 5 13 0 9-6 16-15 16S17 45 17 36c0-7 4-12 10-17 0 5 3 8 6 10-1-5 1-10 3-15Z" stroke="currentColor" stroke-width="4" stroke-linejoin="round" fill="none"/></svg>`;
    case 'ice': return `<svg ${common}><path d="M21 21h22v22H21Z" stroke="currentColor" stroke-width="4" fill="none"/><path d="M21 29h22M29 21v22M25 25l14 14" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>`;
    case 'planet': return `<svg ${common}><circle cx="32" cy="30" r="10" stroke="currentColor" stroke-width="4" fill="none"/><path d="M14 34c5-5 14-8 24-8s14 3 16 6c2 4-3 8-12 10-12 3-29 1-32-4-1-1 1-3 4-4Z" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M39 20c2 2 4 5 4 8" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>`;
    default: return '';
  }
}
function avatarContent(id, name) {
  const normalized = normalizeAvatarId(id);
  if (normalized === 'custom') return '';
  const spec = getAvatarSpec(normalized);
  return spec.kind ? avatarSvg(spec.kind) : escapeHtml(initials(name));
}
function avatarExtraClass(id) {
  const normalized = normalizeAvatarId(id);
  if (normalized === 'custom') return 'custom-avatar';
  return getAvatarSpec(normalized).kind ? 'pack-avatar svg-avatar' : '';
}


let socket = null;
let connectedSignalHost = localStorage.getItem('p2p-signal-host') || '';
let favoriteServers = [];
let desktopInfo = null;
let localHostState = { running:false, managed:false, existing:false, endpoint:'127.0.0.1:38475', shareAddresses:[], mode:'p2p', turnRunning:false, turnAddresses:[], turnPort:3478, turnRelayMinPort:49160, turnRelayMaxPort:49200, turnError:'' };
let uiScalePercent = clampNumber(localStorage.getItem('p2p-ui-scale'), 100, 80, 140);
let chatScalePercent = clampNumber(localStorage.getItem('p2p-chat-scale'), 125, 80, 180);
let ownStreamPreviewEnabled = localStorage.getItem('p2p-own-stream-preview') === '1';
let windowBackgrounded = false;
let settingsActiveTab = localStorage.getItem('p2p-settings-tab') || 'appearance';
let pendingUpdateManifest = null;
let announcedUpdateVersion = '';
let autoUpdateInFlight = false;
let autoUpdateAttemptedVersion = '';
let selectedMicDeviceId = localStorage.getItem('p2p-mic-device-id') || '';
let selectedMicDeviceLabel = localStorage.getItem('p2p-mic-device-label') || '';
let screenPickerMode = 'start';
let currentScreenSourceId = '';
let currentScreenSourceType = '';
const processAudioRendererSessions = new Map();
const screenCaptureCleanup = new WeakMap();
const screenCaptureAudioMeta = new WeakMap();
let processAudioIpcBound = false;
let screenSystemAudioEnabled = localStorage.getItem('p2p-screen-system-audio') !== '0';
let ownerTakeoverPending = false;
let ownerTakeoverTimer = null;
let micRepairInFlight = null;
let primedMicAudioContext = null;

const els = Object.fromEntries([
  'createRoomButton', 'refreshRoomsButton', 'roomList',
  'socketState', 'socketHint', 'roomBadge', 'roomTitle', 'roomSubtitle', 'connectionSummary', 'roomTransportButton',
  'takeOwnerButton', 'roomManageButton', 'settingsButton', 'stage', 'emptyStage', 'emptyCreateButton', 'screenGrid',
  'voiceGrid', 'selfAvatar', 'selfName', 'selfState', 'muteButton', 'deafenButton', 'screenButton',
  'leaveButton', 'peerCount', 'averageRtt', 'routeType', 'memberCount', 'memberList',
  'profileModal', 'profileButton', 'participantProfileModal', 'participantProfileAvatar', 'participantProfileName', 'participantProfileRole', 'participantProfileStatus', 'participantProfileId', 'participantProfileActions', 'participantProfileVolumeWrap', 'participantProfileVolume', 'participantProfileVolumeValue', 'participantProfileMuteButton', 'participantProfileWatchButton', 'participantProfileCopyIdButton', 'displayNameInput', 'avatarPack', 'customAvatarInput', 'chooseCustomAvatarButton', 'removeCustomAvatarButton', 'customAvatarPreview', 'customAvatarState', 'saveProfileButton', 'memberContextMenu', 'createRoomModal', 'roomNameInput',
  'createPrivateToggle', 'createPasswordWrap', 'roomPasswordInput', 'confirmCreateRoomButton',
  'roomPasswordModal', 'roomPasswordTitle', 'roomJoinPasswordInput', 'confirmRoomPasswordButton',
  'roomManageModal', 'manageRoomNameInput', 'manageRoomLockedToggle', 'manageRoomPasswordInput', 'ownerPasswordSettings', 'removeRoomPasswordButton', 'applyRoomManageButton', 'closeRoomButton',
  'membersTabButton', 'chatTabButton', 'overlayEnabledToggle', 'overlayModeSelect', 'overlayHeaderToggle', 'overlayScaleSlider', 'overlayScaleValue', 'overlayOpacitySlider', 'overlayOpacityValue', 'overlaySettingsBody', 'overlayUnavailable', 'profileBannerPreview', 'profileBannerInput', 'chooseProfileBannerButton', 'removeProfileBannerButton', 'wallpaperPreview', 'wallpaperInput', 'chooseWallpaperButton', 'removeWallpaperButton', 'wallpaperDimSlider', 'wallpaperDimValue', 'wallpaperDimRow', 'cameraButton', 'cameraToggleButton', 'cameraFilterGrid', 'cameraBackgroundGrid', 'cameraBackgroundInput', 'cameraBrightnessSlider', 'cameraBrightnessValue', 'cameraMirrorToggle', 'cameraQualitySelect', 'cameraDeviceSelect', 'cameraPreview', 'cameraPreviewEmpty', 'streamContextMenu', 'voiceDock', 'voiceDockState', 'voiceDockRoom', 'voiceDockSignal', 'profileHeroAvatar', 'profileHeroName', 'chatUnreadBadge', 'membersPane', 'chatPane', 'chatMessages', 'chatTyping', 'chatInput', 'chatSendButton',
  'settingsModal', 'settingsPageTitle', 'settingsProfileButton', 'themeGrid', 'themeSoundSetting', 'themeSoundSlider', 'themeSoundValue',
  'uiScaleSlider', 'uiScaleValue', 'chatScaleSlider', 'chatScaleValue', 'themeAccentInput', 'themeAccentPresets', 'resetThemeAccentButton',
  'micSelect', 'speakerSelect', 'micLevelText', 'micLevelBar', 'noiseSuppressionMode', 'noiseGateSetting', 'noiseGateSlider', 'noiseGateValue', 'denoiseStatus',
  'echoCancellationToggle', 'autoGainToggle', 'applyAudioSettingsButton', 'toastContainer',
  'micGainSlider', 'micGainValue', 'masterOutputSlider', 'masterOutputValue', 'controlSoundsToggle',
  'hotkeyMuteInput', 'hotkeyDeafenInput', 'hotkeyScreenInput', 'hotkeyGamesInput', 'hotkeyStatus', 'resetHotkeysButton',
  'connectionModal', 'signalHostInput', 'networkStatusText', 'favoriteServersList', 'toggleFavoriteServerButton',
  'connectHostButton', 'becomeHostButton', 'localHostHint', 'networkButton', 'screenPickerModal', 'screenPickerTitle', 'screenPickerSubtitle', 'screenSourceGrid',
  'shareSystemAudioToggle', 'screenResolutionSelect', 'screenFpsSelect', 'screenBitrateSlider', 'screenBitrateValue',
  'streamSettingsModal', 'liveScreenResolutionSelect', 'liveScreenFpsSelect', 'liveScreenBitrateSlider', 'liveScreenBitrateValue',
  'actualScreenQuality', 'applyLiveStreamSettingsButton', 'liveChangeScreenSourceButton', 'liveShareSystemAudioToggle', 'liveScreenAudioHint',
  'settingsScreenResolutionSelect', 'settingsScreenFpsSelect', 'settingsScreenBitrateSlider', 'settingsScreenBitrateValue', 'ownStreamPreviewToggle', 'streamBufferSlider', 'streamBufferValue', 'settingsScreenPrioritySelect', 'liveScreenPrioritySelect', 'settingsScreenCodecSelect', 'screenAudioAppSelect', 'refreshAudioAppsButton', 'screenAudioAppHint',
  'updateCurrentVersion', 'updateLatestVersion', 'updateServerLabel', 'updateStatus', 'checkUpdateButton', 'installUpdateButton',
  'micTestButton', 'micTestState', 'speakerTestButton', 'speakerTestState', 'ownerTakeoverModal', 'ownerTakeoverPasswordInput', 'confirmOwnerTakeoverButton', 'bootSplash', 'bootSplashText', 'bootSplashProgress'
].map(id => [id, document.getElementById(id)]));

let config = { iceServers: [], p2pIceServers: [], maxRoomSize: 8, signalPort: 38475, iceTransportPolicy: 'all', relayRequired: false, mediaRoute: 'hybrid', defaultRoomMediaMode: 'auto', roomMediaModeSwitch: true, turnCredentialExpiresAt: null, updatesAvailable: true };
let relayProbe = { ok: false, protocol: '', checkedAt: 0 };
let relayMediaReady = false;
let compatibilityUpdateOnly = false;
let displayName = localStorage.getItem('p2p-display-name') || '';
let profileKey = String(localStorage.getItem('pulsewire-profile-key') || '').trim();
if (!profileKey) {
  profileKey = globalThis.crypto?.randomUUID?.() || `pw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  localStorage.setItem('pulsewire-profile-key', profileKey);
}
let peerVolumePreferences = {};
let streamVolumePreferences = {};
let avatarId = normalizeAvatarId(localStorage.getItem('p2p-avatar-id'));
let pendingAvatarId = avatarId;
let customAvatarData = '';
let pendingCustomAvatarData = '';
let currentTheme = normalizeThemeId(localStorage.getItem('p2p-theme'));
let themeAccent = normalizeAccentColor(localStorage.getItem('p2p-theme-accent') || '');
let lastMeowAt = 0;
let nastinaMeowAudios = [];
let nastinaMeowCursor = 0;
let themeSoundPercent = clampNumber(localStorage.getItem('p2p-theme-sound'), 18, 0, 100);
let currentRoom = null;
let participants = [];
let publicRooms = [];
let rawMicStream = null;
let localMicStream = null;
let micPipeline = null;
let screenStream = null;
let muted = false;
let deafened = false;
let speaking = false;
let serverMuted = false;
let pendingPrivateRoom = null;
let sideTab = 'members';
let controlSoundsEnabled = localStorage.getItem('pulsewire-control-sounds') !== '0';
let hotkeys = (() => { try { return { ...DEFAULT_HOTKEYS, ...JSON.parse(localStorage.getItem('pulsewire-hotkeys') || '{}') }; } catch { return { ...DEFAULT_HOTKEYS }; } })();

let roomChatMessages = [];
let chatUnread = 0;
const typingPeers = new Map();
let typingStopTimer = null;
let outputDeviceId = localStorage.getItem('p2p-output-device') || '';
let statsTimer = null;
let vadTimer = null;
const MIC_SCALE_V270_MARKER = 'pulsewire-mic-scale-v270';
const MIC_SCALE_V2719_MARKER = 'pulsewire-mic-scale-v2719';
const MIC_SCALE_WAS_V270 = localStorage.getItem(MIC_SCALE_V270_MARKER) === '1';
const MIC_SCALE_IS_V2719 = localStorage.getItem(MIC_SCALE_V2719_MARKER) === '1';
function migrateMicGainToV2719(value, scaleVersion = 0, v270Hint = false) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return MIC_GAIN_CENTER_PERCENT;
  if (Number(scaleVersion) >= 2719) return clampNumber(raw, MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT);
  // 2.7.18 used 0..500 with 250 == x1.00 and 500 == x2.00.
  // The v270 marker is the reliable hint for values below 200, where guessing
  // from the number itself would confuse them with the much older scale.
  if (Number(scaleVersion) >= 270 || v270Hint || raw > 200) return Math.max(0, Math.min(100, Math.round(raw / 5)));
  // Very old UI used roughly 100 == x1.00.
  return Math.max(0, Math.min(100, Math.round(raw / 2)));
}
// 3.5: 0..200 % with 100 % == x1 (before: 0..100 with 50 % == x1).
let micGainPercent = (() => {
  const raw = localStorage.getItem('p2p-mic-gain');
  if (localStorage.getItem('p2p-mic-scale-v3500') === '1') return clampNumber(raw, MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT);
  const old = raw === null ? 50 : (MIC_SCALE_IS_V2719 ? clampNumber(raw, 50, 0, 100) : migrateMicGainToV2719(raw, MIC_SCALE_WAS_V270 ? 270 : 0, MIC_SCALE_WAS_V270));
  const next = clampNumber(old * 2, MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT);
  try { localStorage.setItem('p2p-mic-gain', String(next)); localStorage.setItem('p2p-mic-scale-v3500', '1'); } catch {}
  return next;
})();
let masterOutputPercent = clampNumber(localStorage.getItem('p2p-master-output'), 100, 0, 100);
let echoCancellationEnabled = localStorage.getItem('p2p-echo-cancellation') !== '0';
let autoGainEnabled = localStorage.getItem('p2p-auto-gain') === '1';
let noiseSuppressionMode = normalizeNoiseMode(localStorage.getItem('p2p-noise-mode') || 'standard');
let noiseStrengthPercent = clampNumber(localStorage.getItem('p2p-noise-strength'), 60, 0, NOISE_STRENGTH_MAX_PERCENT);
if (localStorage.getItem(MIC_SCALE_V2719_MARKER) !== '1') {
  localStorage.setItem(MIC_SCALE_V2719_MARKER, '1');
  localStorage.setItem('p2p-mic-gain', String(micGainPercent));
}
if (!localStorage.getItem('pulsewire-mic-v3-migrated')) {
  const oldNoiseMode = String(localStorage.getItem('p2p-noise-mode') || '').toLowerCase();
  noiseSuppressionMode = ['raw','off'].includes(oldNoiseMode) ? 'raw' : ['strong','ai-nuclear','enhanced','deep'].includes(oldNoiseMode) ? 'deep' : 'standard';
  noiseStrengthPercent = oldNoiseMode === 'ai-nuclear' ? 80 : clampNumber(localStorage.getItem('p2p-noise-strength'), 60, 0, 100);
  localStorage.setItem('pulsewire-mic-v3-migrated', '1');
  localStorage.setItem('p2p-noise-mode', noiseSuppressionMode);
  localStorage.setItem('p2p-noise-strength', String(noiseStrengthPercent));
  localStorage.setItem('p2p-echo-cancellation', echoCancellationEnabled ? '1' : '0');
  localStorage.setItem('p2p-auto-gain', autoGainEnabled ? '1' : '0');
}
const peers = new Map(); // one voice-only RTCPeerConnection per participant
const outgoingScreens = new Map(); // peerId -> screen sender session ('__sfu__' = host SFU)
const SFU_PEER_ID = '__sfu__';
let sfuFallbackSession = null; // session id for which the SFU failed -> peer-to-peer mesh
const incomingScreens = new Map(); // `${peerId}:${sessionId}` -> screen receiver session
const screenSubscribeRetries = new Map(); // peerId -> retry timers while viewer explicitly waits
let localScreenSessionId = null;
let micMonitorElement = null;
let speakerTestAudio = null;
let screenResolution = normalizeScreenResolution(localStorage.getItem('p2p-screen-resolution'));
let screenFps = clampNumber(localStorage.getItem('p2p-screen-fps'), 60, 30, 60);
let screenBitrateMbps = clampNumber(localStorage.getItem('p2p-screen-bitrate'), 12, 2, 40);
// Viewer-side playout buffer for incoming streams (ms). Trades latency for smoothness.
// What the encoder keeps when the network is short: 'fps' (games, default) or 'resolution' (text).
let screenPriority = localStorage.getItem('p2p-screen-priority') === 'resolution' ? 'resolution' : 'fps';
// 'h264' = GPU encoder (default); 'av1' = ~30-40 % less traffic, CPU encoder (libaom).
let screenCodec = localStorage.getItem('p2p-screen-codec') === 'av1' ? 'av1' : 'h264';
// Whole-screen shares: '' = all system sound except PulseWire, else only this app's sound (by exe name).
let screenAudioApp = String(localStorage.getItem('p2p-screen-audio-app') || '');
let sfuViewerCount = null; // viewers reported by the host for my current stream
let lastWatchingKey = '';
let serverRttMs = null; // ping to the host, measured over the signalling socket
setInterval(() => { if (socket?.connected) socket.emit('ping', { t: performance.now() }); }, 4000);
let streamBufferMs = clampNumber(localStorage.getItem('p2p-stream-buffer-ms'), 150, 0, 500);
let focusedScreenPeerId = null;
let fullscreenScreenPeerId = null;
const mutedScreenPeers = new Set();
const ignoredScreenPeers = new Set();
const watchedScreenPeers = new Set(); // viewers keep watching across a streamer's restarts
const locallyMutedProfilePeers = new Set();
let participantProfilePeerId = '';
let profileCacheDbPromise = null;

const bootStartedAt = performance.now();

init().catch(error => {
  console.error('PulseWire init failed', error);
  if (els.bootSplashText) els.bootSplashText.textContent = `Ошибка запуска: ${error?.message || error}`;
  setTimeout(() => finishBootSplash(), 1200);
});

function setBootSplashText(text, progress = null) {
  if (els.bootSplashText) els.bootSplashText.textContent = String(text || 'Загрузка…');
  if (els.bootSplashProgress && Number.isFinite(Number(progress))) {
    els.bootSplashProgress.style.width = `${Math.max(3, Math.min(100, Number(progress)))}%`;
  }
}

function finishBootSplash() {
  if (!els.bootSplash) return;
  const remaining = Math.max(0, 650 - (performance.now() - bootStartedAt));
  setTimeout(() => {
    if (!els.bootSplash) return;
    els.bootSplash.classList.add('done');
    setTimeout(() => els.bootSplash?.remove(), 260);
  }, remaining);
}

async function init() {
  setBootSplashText('Загружаю профиль и настройки…', 18);
  await hydratePersistentSettings();
  setBootSplashText(displayName ? `Профиль ${displayName} загружен` : 'Профиль ещё не настроен', 46);
  // rAF never fires while the window is hidden (started minimized / to tray):
  // fall back to a timer so startup can't hang on the splash screen.
  await new Promise(resolve => { requestAnimationFrame(() => resolve()); setTimeout(resolve, 100); });
  setBootSplashText('Готовлю интерфейс…', 62);
  applyTheme(currentTheme, false);
  bindUi();
  renderAvatarPack();
  renderThemeGrid();

  setBootSplashText('Получаю сетевые настройки…', 78);
  try {
    config = await fetch('/api/config').then(response => response.json());
  } catch (error) {
    console.warn('Config load failed', error);
    toast('Не удалось загрузить ICE-настройки', 'error');
  }

  hideModal('profileModal');
  if (displayName) updateSelfIdentity();
  else els.displayNameInput.value = '';

  desktopInfo = window.desktopApi ? await window.desktopApi.getInfo() : null;
  if (window.desktopApi?.getLocalHostStatus) {
    try { renderLocalHostState(await window.desktopApi.getLocalHostStatus()); } catch { renderLocalHostState(); }
  }
  window.desktopApi?.onAutoUpdateState?.(state => {
    const message = String(state?.message || '').trim();
    if (message && els.updateStatus) els.updateStatus.textContent = message;
    const latest = String(state?.latestVersion || '').trim();
    if (latest && els.updateLatestVersion) els.updateLatestVersion.textContent = latest;
    if (state?.server && els.updateServerLabel) els.updateServerLabel.textContent = String(state.server);
    if (state?.phase === 'available' && state?.manifest) {
      pendingUpdateManifest = { ...state.manifest };
      if (els.installUpdateButton) els.installUpdateButton.disabled = false;
      if (announcedUpdateVersion !== latest) {
        announcedUpdateVersion = latest;
        toast(`Доступно обновление PulseWire ${latest} — Настройки → Обновления`);
      }
    }
  });
  window.desktopApi?.getAutoUpdateStatus?.().then(state => {
    const message = String(state?.message || '').trim();
    if (message && els.updateStatus) els.updateStatus.textContent = message;
  }).catch(() => {});
  if (els.controlSoundsToggle) els.controlSoundsToggle.checked = controlSoundsEnabled;
  renderHotkeyInputs();
  await applyGlobalHotkeys();
  applyUiScale();
  applyChatScale();
  if (els.updateCurrentVersion) els.updateCurrentVersion.textContent = desktopInfo?.version || '—';
  els.signalHostInput.value = connectedSignalHost || '';
  renderFavoriteServers();
  updateFavoriteServerButton();

  if (els.themeSoundSlider) els.themeSoundSlider.value = String(themeSoundPercent);
  if (els.themeSoundValue) els.themeSoundValue.textContent = `${themeSoundPercent}%`;
  updateThemeSoundUi();

  els.micGainSlider.value = String(micGainPercent);
  updateMicGainValueUi();
  els.masterOutputSlider.value = String(masterOutputPercent);
  els.masterOutputValue.textContent = `${masterOutputPercent}%`;
  els.noiseSuppressionMode.value = noiseSuppressionMode;
  if (els.shareSystemAudioToggle) els.shareSystemAudioToggle.checked = screenSystemAudioEnabled;
  els.noiseGateSlider.value = String(noiseStrengthPercent);
  els.noiseGateValue.textContent = `${noiseStrengthPercent}%`;
  if (els.echoCancellationToggle) els.echoCancellationToggle.checked = echoCancellationEnabled;
  if (els.autoGainToggle) els.autoGainToggle.checked = autoGainEnabled;
  updateNoiseUi();
  syncScreenQualityControls();
  syncSettingsHubControls();

  setBootSplashText('Проверяю аудиоустройства…', 88);
  await populateDevices();
  // Windows audio endpoints can finish enumerating slightly after Electron boot.
  // Refresh once more in the background so the first room join does not depend on opening Settings.
  setTimeout(() => populateDevices().catch(() => {}), 650);

  renderRooms();
  renderRoom();
  showModal('connectionModal');
  setBootSplashText('Готово', 100);
  requestAnimationFrame(() => requestAnimationFrame(finishBootSplash));
}

function bindUi() {
  // Native form controls must be left completely alone. Chromium/Electron's native
  // select popup is surprisingly easy to break when a capture-phase handler consumes
  // the same pointer gesture for media playback or global desktop shortcuts.
  const isEditableTarget = target => Boolean(target?.closest?.('input, textarea, select, option, button, label, [contenteditable="true"], [role="button"], [role="combobox"]'));
  const isInteractiveTarget = isEditableTarget;
  document.addEventListener('selectstart', event => {
    const node = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
    if (node?.closest?.('.selectable, .chat-message-text, .chat-message-head, code')) return;
    if (!isEditableTarget(event.target)) event.preventDefault();
  }, true);
  document.addEventListener('keydown', event => {
    const ctrl = event.ctrlKey || event.metaKey;
    const key = String(event.key || '').toLowerCase();
    if (ctrl && key === 'a' && !isEditableTarget(event.target)) event.preventDefault();
    if (ctrl && ['-', '+', '=', '0'].includes(key)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  window.addEventListener('wheel', event => {
    if (event.ctrlKey) event.preventDefault();
  }, { passive: false, capture: true });

  els.createRoomButton.addEventListener('click', openCreateRoomModal);
  els.emptyCreateButton.addEventListener('click', openCreateRoomModal);
  els.confirmCreateRoomButton.addEventListener('click', createRoom);
  els.createPrivateToggle.addEventListener('change', () => {
    els.createPasswordWrap.hidden = !els.createPrivateToggle.checked;
    if (els.createPrivateToggle.checked) setTimeout(() => els.roomPasswordInput.focus(), 20);
  });
  els.confirmRoomPasswordButton.addEventListener('click', confirmPrivateRoomJoin);
  els.roomJoinPasswordInput.addEventListener('keydown', event => { if (event.key === 'Enter') confirmPrivateRoomJoin(); });
  els.roomManageButton.addEventListener('click', openRoomManage);
  els.roomTransportButton?.addEventListener('click', toggleRoomMediaMode);
  els.takeOwnerButton?.addEventListener('click', takeRoomOwner);
  els.confirmOwnerTakeoverButton?.addEventListener('click', confirmOwnerTakeover);
  els.ownerTakeoverPasswordInput?.addEventListener('keydown', event => { if (event.key === 'Enter') confirmOwnerTakeover(); });
  els.applyRoomManageButton.addEventListener('click', applyRoomManage);
  els.closeRoomButton.addEventListener('click', closeCurrentRoom);
  els.removeRoomPasswordButton.addEventListener('click', removeRoomPassword);
  els.membersTabButton.addEventListener('click', () => switchSideTab('members'));
  els.chatTabButton.addEventListener('click', () => switchSideTab('chat'));
  els.chatSendButton.addEventListener('click', sendChatMessage);
  els.chatInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendChatMessage(); }
  });
  els.chatInput.addEventListener('input', handleChatTypingInput);
  els.chatMessages.addEventListener('click', event => {
    const button = event.target.closest('[data-copy-message]');
    if (!button) return;
    const text = String(roomChatMessages[Number(button.dataset.copyMessage)]?.text || '');
    navigator.clipboard?.writeText(text).then(() => toast('Скопировано', 'muted')).catch(() => toast('Не удалось скопировать', 'error'));
  });
  els.memberList.addEventListener('contextmenu', handleMemberContextMenu);
  els.memberContextMenu?.addEventListener('click', handleMemberContextAction);
  els.refreshRoomsButton.addEventListener('click', () => socket?.connected && socket.emit('list-rooms'));
  els.connectHostButton.addEventListener('click', () => connectToHost(els.signalHostInput.value));
  els.becomeHostButton?.addEventListener('click', becomeLocalHost);
  els.signalHostInput.addEventListener('keydown', event => { if (event.key === 'Enter') connectToHost(els.signalHostInput.value); });
  els.signalHostInput.addEventListener('input', updateFavoriteServerButton);
  els.toggleFavoriteServerButton?.addEventListener('click', toggleFavoriteCurrentServer);
  els.favoriteServersList?.addEventListener('click', handleFavoriteServersClick);
  els.networkButton.addEventListener('click', () => showModal('connectionModal'));
  els.settingsButton.addEventListener('click', openSettings);
  document.querySelector('.settings-hub-nav')?.addEventListener('click', handleSettingsNavClick);
  els.settingsProfileButton?.addEventListener('click', () => { hideModal('settingsModal'); openProfile(); });
  els.profileButton?.addEventListener('click', openProfile);
  els.participantProfileVolume?.addEventListener('input', handleParticipantProfileVolume);
  els.participantProfileMuteButton?.addEventListener('click', toggleParticipantProfileLocalMute);
  els.participantProfileWatchButton?.addEventListener('click', watchParticipantProfileStream);
  els.participantProfileCopyIdButton?.addEventListener('click', copyParticipantProfileId);
  els.memberList?.addEventListener('click', handleParticipantProfileOpen);
  els.voiceGrid?.addEventListener('click', handleParticipantProfileOpen);
  els.chatMessages?.addEventListener('click', handleParticipantProfileOpen);
  els.avatarPack?.addEventListener('click', handleAvatarPackClick);
  els.chooseCustomAvatarButton?.addEventListener('click', () => els.customAvatarInput?.click());
  els.customAvatarInput?.addEventListener('change', handleCustomAvatarFile);
  els.removeCustomAvatarButton?.addEventListener('click', clearCustomAvatar);
  els.customAvatarPreview?.addEventListener('click', () => { if (pendingCustomAvatarData) { pendingAvatarId = 'custom'; renderAvatarPack(); renderCustomAvatarState(); } });
  els.themeGrid?.addEventListener('click', handleThemeGridClick);
  els.themeAccentInput?.addEventListener('input', () => setThemeAccent(els.themeAccentInput.value, true));
  els.themeAccentPresets?.addEventListener('click', event => { const button = event.target.closest('[data-accent]'); if (button) setThemeAccent(button.dataset.accent, true); });
  els.resetThemeAccentButton?.addEventListener('click', () => setThemeAccent('', true));
  els.themeSoundSlider?.addEventListener('input', () => {
    themeSoundPercent = clampNumber(els.themeSoundSlider.value, 18, 0, 100);
    if (els.themeSoundValue) els.themeSoundValue.textContent = `${themeSoundPercent}%`;
    localStorage.setItem('p2p-theme-sound', String(themeSoundPercent));
    persistClientSettings({ themeSoundPercent });
  });
  // Zooming while dragging re-lays out the whole window under the cursor (the
  // slider ran away from the mouse). Show the number live, apply on release.
  els.uiScaleSlider?.addEventListener('input', () => { if (els.uiScaleValue) els.uiScaleValue.textContent = `${clampNumber(els.uiScaleSlider.value, 100, 80, 140)}%`; });
  els.uiScaleSlider?.addEventListener('change', () => { uiScalePercent = clampNumber(els.uiScaleSlider.value, 100, 80, 140); applyUiScale(); persistScaleSettings(); });
  els.chatScaleSlider?.addEventListener('input', () => { chatScalePercent = clampNumber(els.chatScaleSlider.value, 125, 80, 180); applyChatScale(); persistScaleSettings(); });
  els.settingsScreenResolutionSelect?.addEventListener('change', persistSettingsStreamDefaults);
  els.settingsScreenFpsSelect?.addEventListener('change', persistSettingsStreamDefaults);
  els.settingsScreenBitrateSlider?.addEventListener('input', persistSettingsStreamDefaults);
  els.settingsScreenPrioritySelect?.addEventListener('change', () => setScreenPriority(els.settingsScreenPrioritySelect.value));
  els.refreshAudioAppsButton?.addEventListener('click', () => refreshAudioApps(true));
  els.screenAudioAppSelect?.addEventListener('change', () => {
    screenAudioApp = String(els.screenAudioAppSelect.value || '');
    localStorage.setItem('p2p-screen-audio-app', screenAudioApp);
    queuePersistClientSettings({ screenAudioApp });
    toast(screenAudioApp === '__system__' ? 'Звук трансляции: весь звук системы, кроме PulseWire' : screenAudioApp ? `Звук трансляции: только ${screenAudioApp}` : 'Звук трансляции: звук приложений', 'muted');
  });
  els.settingsScreenCodecSelect?.addEventListener('change', () => {
    screenCodec = els.settingsScreenCodecSelect.value === 'av1' ? 'av1' : 'h264';
    localStorage.setItem('p2p-screen-codec', screenCodec);
    queuePersistClientSettings({ screenCodec });
    toast(screenCodec === 'av1' ? 'Сильное сжатие (AV1) включится со следующего запуска трансляции' : 'Обычное сжатие (H.264) включится со следующего запуска трансляции', 'muted');
  });
  els.liveScreenPrioritySelect?.addEventListener('change', () => setScreenPriority(els.liveScreenPrioritySelect.value));
  els.streamBufferSlider?.addEventListener('input', () => {
    streamBufferMs = clampNumber(els.streamBufferSlider.value, 150, 0, 500);
    if (els.streamBufferValue) els.streamBufferValue.textContent = streamBufferLabel();
    localStorage.setItem('p2p-stream-buffer-ms', String(streamBufferMs));
    queuePersistClientSettings({ streamBufferMs });
    applyStreamBufferToAll();
  });
  document.addEventListener('click', event => {
    const button = event.target?.closest?.('[data-stream-preset]');
    if (button) applyStreamPreset(button.dataset.streamPreset);
  });
  els.ownStreamPreviewToggle?.addEventListener('change', () => { ownStreamPreviewEnabled = Boolean(els.ownStreamPreviewToggle.checked); localStorage.setItem('p2p-own-stream-preview', ownStreamPreviewEnabled ? '1' : '0'); persistClientSettings({ ownStreamPreview: ownStreamPreviewEnabled }); renderScreenGrid(); renderVoiceGrid(); });
  els.checkUpdateButton?.addEventListener('click', () => checkForUpdates(false));
  els.installUpdateButton?.addEventListener('click', () => installAvailableUpdate());
  els.muteButton.addEventListener('click', toggleMute);
  els.deafenButton.addEventListener('click', toggleDeafen);
  els.screenButton.addEventListener('click', toggleScreenShare);
  els.screenGrid.addEventListener('click', handleScreenGridClick);
  els.screenGrid.addEventListener('input', handleScreenGridInput);
  els.screenGrid.addEventListener('dblclick', handleScreenGridDoubleClick);
  els.screenGrid.addEventListener('contextmenu', handleScreenGridContextMenu);
  els.screenGrid.addEventListener('wheel', handleStreamZoomWheel, { passive: false });
  els.screenGrid.addEventListener('pointerdown', handleStreamPanStart);
  bindCameraUi();
  bindProfileMediaUi();
  bindOverlayUi();
  els.streamContextMenu?.addEventListener('click', handleStreamMenuClick);
  els.streamContextMenu?.addEventListener('input', handleStreamMenuInput);
  document.addEventListener('pointerdown', event => { if (!event.target.closest?.('#streamContextMenu')) hideStreamMenu(); }, { capture:true });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') hideStreamMenu(); });
  window.addEventListener('blur', hideStreamMenu);
  window.addEventListener('resize', hideStreamMenu);
  els.leaveButton.addEventListener('click', leaveRoom);
  els.saveProfileButton.addEventListener('click', saveProfile);
  els.displayNameInput.addEventListener('input', () => renderProfileHero());
  els.displayNameInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') saveProfile();
  });
  els.displayNameInput.addEventListener('input', renderAvatarPack);
  els.applyAudioSettingsButton.addEventListener('click', applyAudioSettings);
  els.noiseSuppressionMode.addEventListener('change', () => {
    noiseSuppressionMode = normalizeNoiseMode(els.noiseSuppressionMode.value);
    const patch = { audioMode: noiseSuppressionMode };
    if (noiseSuppressionMode === 'deep') {
      // Wind close to a capsule is exactly the sort of input AGC loves to amplify.
      // WIND KILL therefore forces AGC off and starts in the aggressive end of the scale.
      if (autoGainEnabled) {
        autoGainEnabled = false;
        localStorage.setItem('p2p-auto-gain', '0');
        patch.autoGain = false;
      }
    }
    localStorage.setItem('p2p-noise-mode', noiseSuppressionMode);
    queuePersistClientSettings(patch);
    updateNoiseUi();
    scheduleLiveMicReconfigure(`Режим микрофона: ${els.noiseSuppressionMode.selectedOptions?.[0]?.textContent || noiseSuppressionMode}`);
  });
  els.echoCancellationToggle?.addEventListener('change', () => {
    echoCancellationEnabled = Boolean(els.echoCancellationToggle.checked);
    localStorage.setItem('p2p-echo-cancellation', echoCancellationEnabled ? '1' : '0');
    queuePersistClientSettings({ echoCancellation: echoCancellationEnabled });
    scheduleLiveMicReconfigure(echoCancellationEnabled ? 'Эхоподавление включено' : 'Эхоподавление выключено');
  });
  els.autoGainToggle?.addEventListener('change', () => {
    autoGainEnabled = Boolean(els.autoGainToggle.checked);
    localStorage.setItem('p2p-auto-gain', autoGainEnabled ? '1' : '0');
    queuePersistClientSettings({ autoGain: autoGainEnabled });
    scheduleLiveMicReconfigure(autoGainEnabled ? 'Автоусиление включено' : 'Автоусиление выключено');
  });
  els.micSelect?.addEventListener('change', handleMicDeviceSelection);
  els.speakerSelect?.addEventListener('change', async () => {
    outputDeviceId = els.speakerSelect.value || '';
    localStorage.setItem('p2p-output-device', outputDeviceId);
    queuePersistClientSettings({ outputDeviceId });
    await applyOutputDevice();
    toast('Устройство вывода переключено', 'muted');
  });
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    populateDevices().catch(() => {});
    if (currentRoom) setTimeout(() => ensureMicHealthy('изменение аудиоустройств').catch(() => {}), 250);
  });
  els.noiseGateSlider.addEventListener('input', () => {
    noiseStrengthPercent = clampNumber(els.noiseGateSlider.value, 60, 0, NOISE_STRENGTH_MAX_PERCENT);
    els.noiseGateValue.textContent = `${noiseStrengthPercent}%`;
    const param = micPipeline?.cleanupNode?.parameters?.get('strength');
    if (param && micPipeline?.context) param.setValueAtTime(cleanupStrengthValue(), micPipeline.context.currentTime);
    const depth = micPipeline?.cleanupNode?.parameters?.get('depth');
    if (depth && micPipeline?.context) depth.setValueAtTime(noiseSuppressionMode === 'deep' ? 1 : 0.45, micPipeline.context.currentTime);
    const wind = micPipeline?.cleanupNode?.parameters?.get('wind');
    if (wind && micPipeline?.context) wind.setValueAtTime(noiseSuppressionMode === 'deep' ? 1 : 0, micPipeline.context.currentTime);
    applyVoiceGateParams();
    updateNoiseUi();
    localStorage.setItem('p2p-noise-strength', String(noiseStrengthPercent));
    queuePersistClientSettings({ noiseStrengthPercent });
  });
  els.micTestButton?.addEventListener('click', toggleMicMonitor);
  els.speakerTestButton?.addEventListener('click', testSpeakerOutput);
  els.micGainSlider.addEventListener('input', () => {
    micGainPercent = clampNumber(els.micGainSlider.value, MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT);
    updateMicGainValueUi();
    if (micPipeline?.gainNode) micPipeline.gainNode.gain.value = micGainMultiplier();
    localStorage.setItem('p2p-mic-gain', String(micGainPercent));
    queuePersistClientSettings({ micGainPercent });
  });
  els.masterOutputSlider.addEventListener('input', () => {
    masterOutputPercent = clampNumber(els.masterOutputSlider.value, 100, 0, 100);
    els.masterOutputValue.textContent = `${masterOutputPercent}%`;
    localStorage.setItem('p2p-master-output', String(masterOutputPercent));
    queuePersistClientSettings({ masterOutputPercent });
    applyOutputLevels();
  });
  els.controlSoundsToggle?.addEventListener('change', () => {
    controlSoundsEnabled = Boolean(els.controlSoundsToggle.checked);
    localStorage.setItem('pulsewire-control-sounds', controlSoundsEnabled ? '1' : '0');
    queuePersistClientSettings({ controlSoundsEnabled });
    if (controlSoundsEnabled) playControlSound('mic-on');
  });
  document.querySelector('.hotkeys-card')?.addEventListener('keydown', handleHotkeyCapture, true);
  document.querySelector('.hotkeys-card')?.addEventListener('focusin', event => event.target.closest?.('.hotkey-input')?.classList.add('capturing'));
  document.querySelector('.hotkeys-card')?.addEventListener('focusout', event => event.target.closest?.('.hotkey-input')?.classList.remove('capturing'));
  els.resetHotkeysButton?.addEventListener('click', resetHotkeys);
  window.desktopApi?.onShortcutAction?.(handleGlobalShortcutAction);

  els.screenResolutionSelect?.addEventListener('change', persistPickerScreenQuality);
  els.screenFpsSelect?.addEventListener('change', persistPickerScreenQuality);
  els.screenBitrateSlider?.addEventListener('input', () => {
    els.screenBitrateValue.textContent = `${clampNumber(els.screenBitrateSlider.value, 8, 2, 40)} Мбит/с`;
    persistPickerScreenQuality();
  });
  els.liveScreenBitrateSlider?.addEventListener('input', () => {
    els.liveScreenBitrateValue.textContent = `${clampNumber(els.liveScreenBitrateSlider.value, screenBitrateMbps, 2, 40)} Мбит/с`;
  });
  els.applyLiveStreamSettingsButton?.addEventListener('click', applyLiveScreenSettings);
  els.liveChangeScreenSourceButton?.addEventListener('click', async () => {
    if (!screenStream) return toast('Трансляция уже остановлена', 'muted');
    hideModal('streamSettingsModal');
    await openScreenPicker('switch');
  });
  els.liveShareSystemAudioToggle?.addEventListener('change', () => updateLiveScreenAudioHint());
  els.shareSystemAudioToggle?.addEventListener('change', () => {
    screenSystemAudioEnabled = Boolean(els.shareSystemAudioToggle.checked);
    localStorage.setItem('p2p-screen-system-audio', screenSystemAudioEnabled ? '1' : '0');
    queuePersistClientSettings({ screenSystemAudio: screenSystemAudioEnabled });
  });

  window.desktopApi?.onWindowVisibilityChanged?.(hidden => {
    windowBackgrounded = Boolean(hidden);
    renderScreenGrid();
    if (!hidden && currentRoom) ensureMicHealthy('возврат окна').catch(() => {});
  });
  document.addEventListener('visibilitychange', () => {
    windowBackgrounded = document.hidden;
    renderScreenGrid();
    if (!document.hidden && currentRoom) ensureMicHealthy('возврат вкладки').catch(() => {});
  });
  window.desktopApi?.onWindowFullscreenChanged?.(enabled => {
    if (!enabled && fullscreenScreenPeerId) {
      fullscreenScreenPeerId = null;
      document.body.classList.remove('stream-fullscreen-mode');
      renderScreenGrid();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && fullscreenScreenPeerId) {
      event.preventDefault();
      exitStreamFullscreen().catch(() => {});
    }
  });
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && !window.desktopApi?.setWindowFullscreen && fullscreenScreenPeerId) {
      fullscreenScreenPeerId = null;
      document.body.classList.remove('stream-fullscreen-mode');
      renderScreenGrid();
    }
  });

  document.addEventListener('pointerdown', event => { if (!event.target.closest?.('#memberContextMenu')) hideMemberContextMenu(); }, { capture:true });
  window.addEventListener('blur', hideMemberContextMenu);
  window.addEventListener('resize', hideMemberContextMenu);
  document.addEventListener('scroll', hideMemberContextMenu, true);
  document.addEventListener('pointerdown', event => {
    // Do not touch native controls in capture phase. In Electron, calling media.play()
    // before a <select> sees the gesture can make the popup fail to open or instantly
    // close. Media is resumed only from non-interactive surfaces.
    if (isInteractiveTarget(event.target) || event.target?.closest?.('#settingsModal, #profileModal, #screenPickerModal, #streamSettingsModal')) return;
    resumeMediaPlayback();
  }, { capture: true });

  document.querySelectorAll('.close-modal').forEach(button => {
    button.addEventListener('click', () => hideModal(button.dataset.close));
  });
  document.querySelectorAll('[data-close-modal]').forEach(button => {
    button.addEventListener('click', () => {
      hideModal(button.dataset.closeModal);
      if (button.dataset.closeModal === 'ownerTakeoverModal') finishOwnerTakeoverUi(false);
    });
  });

  document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop && backdrop.id !== 'profileModal') { hideModal(backdrop.id); if (backdrop.id === 'ownerTakeoverModal') finishOwnerTakeoverUi(false); }
    });
  });

  document.addEventListener('click', event => {
    if (currentTheme === 'nastina' && event.target.closest('button')) playNastinaMeow();
  });
}


async function hydratePersistentSettings() {
  let durable = {};
  try {
    durable = await window.desktopApi?.getSettings?.() || {};
  } catch (error) {
    console.warn('Persistent settings load failed', error);
  }

  const durableProfile = durable.profile && typeof durable.profile === 'object' ? durable.profile : {};
  const savedName = String(durableProfile.displayName || '').trim();
  if (savedName) displayName = savedName.slice(0, 28);
  if (durableProfile.profileKey) profileKey = String(durableProfile.profileKey).trim().slice(0, 80) || profileKey;
  localStorage.setItem('pulsewire-profile-key', profileKey);
  if (durableProfile.avatarId) avatarId = normalizeAvatarId(durableProfile.avatarId);
  customAvatarData = normalizeAvatarData(durableProfile.avatarData);
  if (avatarId === 'custom' && !customAvatarData) avatarId = 'initials';
  if (typeof durableProfile.banner === 'string') profileBanner = isMediaRef(durableProfile.banner) ? durableProfile.banner : '';
  if (durable.theme) currentTheme = normalizeThemeId(durable.theme);
  if (durable.themeAccent !== undefined) themeAccent = normalizeAccentColor(durable.themeAccent);
  if (Number.isFinite(Number(durable.themeSoundPercent))) themeSoundPercent = clampNumber(durable.themeSoundPercent, 18, 0, 100);
  if (durable.lastServer) connectedSignalHost = normalizeServerEndpoint(durable.lastServer) || connectedSignalHost;
  if (Number.isFinite(Number(durable.uiScalePercent))) uiScalePercent = clampNumber(durable.uiScalePercent, 100, 80, 140);
  if (Number.isFinite(Number(durable.chatScalePercent))) chatScalePercent = clampNumber(durable.chatScalePercent, 125, 80, 180);
  if (typeof durable.settingsActiveTab === 'string') settingsActiveTab = durable.settingsActiveTab;
  if (typeof durable.ownStreamPreview === 'boolean') ownStreamPreviewEnabled = durable.ownStreamPreview;
  if (typeof durable.screenSystemAudio === 'boolean') screenSystemAudioEnabled = durable.screenSystemAudio;
  if (durable.micDeviceId) selectedMicDeviceId = String(durable.micDeviceId);
  if (durable.micDeviceLabel) selectedMicDeviceLabel = String(durable.micDeviceLabel);
  if (durable.audioMode) noiseSuppressionMode = normalizeNoiseMode(durable.audioMode);
  if (Number.isFinite(Number(durable.noiseStrengthPercent))) noiseStrengthPercent = clampNumber(durable.noiseStrengthPercent, 70, 0, NOISE_STRENGTH_MAX_PERCENT);
  if (Number.isFinite(Number(durable.micGainPercent))) {
    const scaleVersion = Number(durable.audioScaleVersion) || 0;
    micGainPercent = scaleVersion >= 3500
      ? clampNumber(durable.micGainPercent, MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT)
      : clampNumber(2 * (scaleVersion >= 2719 ? Number(durable.micGainPercent) : migrateMicGainToV2719(durable.micGainPercent, scaleVersion, MIC_SCALE_WAS_V270)), MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT);
  }
  if (Number.isFinite(Number(durable.masterOutputPercent))) masterOutputPercent = clampNumber(durable.masterOutputPercent, 100, 0, 100);
  if (typeof durable.echoCancellation === 'boolean') echoCancellationEnabled = durable.echoCancellation;
  if (typeof durable.autoGain === 'boolean') autoGainEnabled = durable.autoGain;
  if (typeof durable.controlSoundsEnabled === 'boolean') controlSoundsEnabled = durable.controlSoundsEnabled;
  if (durable.hotkeys && typeof durable.hotkeys === 'object' && !Array.isArray(durable.hotkeys)) hotkeys = { ...DEFAULT_HOTKEYS, ...durable.hotkeys };
  if (typeof durable.outputDeviceId === 'string') outputDeviceId = durable.outputDeviceId;
  if (durable.screenResolution) screenResolution = normalizeScreenResolution(durable.screenResolution);
  if (Number.isFinite(Number(durable.screenFps))) screenFps = clampNumber(durable.screenFps, 60, 30, 60);
  if (durable.screenPriority === 'fps' || durable.screenPriority === 'resolution') screenPriority = durable.screenPriority;
  if (durable.screenCodec === 'h264' || durable.screenCodec === 'av1') screenCodec = durable.screenCodec;
  if (typeof durable.screenAudioApp === 'string') screenAudioApp = durable.screenAudioApp.slice(0, 64);
  if (Number.isFinite(Number(durable.streamBufferMs))) streamBufferMs = clampNumber(durable.streamBufferMs, 150, 0, 500);
  if (Number.isFinite(Number(durable.screenBitrateMbps))) screenBitrateMbps = clampNumber(durable.screenBitrateMbps, 12, 2, 40);
  if (screenBitrateMbps === 8 && localStorage.getItem('p2p-screen-bitrate-v32') !== '1') { screenBitrateMbps = 12; localStorage.setItem('p2p-screen-bitrate-v32', '1'); localStorage.setItem('p2p-screen-bitrate', '12'); queuePersistClientSettings({ screenBitrateMbps: 12 }); }
  if (durable.peerVolumes && typeof durable.peerVolumes === 'object' && !Array.isArray(durable.peerVolumes)) peerVolumePreferences = { ...durable.peerVolumes };
  if (durable.streamVolumes && typeof durable.streamVolumes === 'object' && !Array.isArray(durable.streamVolumes)) streamVolumePreferences = { ...durable.streamVolumes };
  if (noiseSuppressionMode === 'deep') {
    // Existing users who already had the old Deep mode should receive the new
    // WIND KILL behavior immediately after upgrade, not only after toggling it once.
    autoGainEnabled = false;
  }
  const localFavoriteServers = (() => { try { return JSON.parse(localStorage.getItem('p2p-favorite-servers') || '[]'); } catch { return []; } })();
  const durableFavorites = Array.isArray(durable.favoriteServers) ? durable.favoriteServers : localFavoriteServers;
  favoriteServers = [...new Set(durableFavorites.map(normalizeServerEndpoint).filter(Boolean))].slice(0, 20);

  // Migrate the older localStorage values into the durable Electron settings file.
  if (!displayName) displayName = String(localStorage.getItem('p2p-display-name') || '').trim().slice(0, 28);
  avatarId = normalizeAvatarId(avatarId || localStorage.getItem('p2p-avatar-id'));
  if (!connectedSignalHost) connectedSignalHost = normalizeServerEndpoint(localStorage.getItem('p2p-signal-host'));

  if (displayName) localStorage.setItem('p2p-display-name', displayName);
  localStorage.setItem('p2p-avatar-id', avatarId);
  if (connectedSignalHost) localStorage.setItem('p2p-signal-host', connectedSignalHost);
  localStorage.setItem('p2p-favorite-servers', JSON.stringify(favoriteServers));
  localStorage.setItem('p2p-theme', currentTheme);
  localStorage.setItem('p2p-theme-accent', themeAccent);
  localStorage.setItem('p2p-theme-sound', String(themeSoundPercent));
  localStorage.setItem('p2p-ui-scale', String(uiScalePercent));
  localStorage.setItem('p2p-chat-scale', String(chatScalePercent));
  localStorage.setItem('p2p-own-stream-preview', ownStreamPreviewEnabled ? '1' : '0');
  localStorage.setItem('p2p-mic-device-id', selectedMicDeviceId || '');
  localStorage.setItem('p2p-mic-device-label', selectedMicDeviceLabel || '');
  localStorage.setItem('p2p-noise-mode', noiseSuppressionMode);
  localStorage.setItem('p2p-noise-strength', String(noiseStrengthPercent));
  localStorage.setItem('p2p-mic-gain', String(micGainPercent));
  localStorage.setItem('p2p-master-output', String(masterOutputPercent));
  localStorage.setItem('p2p-echo-cancellation', echoCancellationEnabled ? '1' : '0');
  localStorage.setItem('p2p-auto-gain', autoGainEnabled ? '1' : '0');
  localStorage.setItem('pulsewire-control-sounds', controlSoundsEnabled ? '1' : '0');
  localStorage.setItem('pulsewire-hotkeys', JSON.stringify(hotkeys));
  localStorage.setItem('p2p-output-device', outputDeviceId);
  localStorage.setItem('p2p-screen-resolution', screenResolution);
  localStorage.setItem('p2p-screen-fps', String(screenFps));
  localStorage.setItem('p2p-screen-bitrate', String(screenBitrateMbps));
  localStorage.setItem('p2p-screen-system-audio', screenSystemAudioEnabled ? '1' : '0');
  localStorage.setItem('p2p-settings-tab', settingsActiveTab);

  if (window.desktopApi?.setSettings) {
    persistClientSettings({
      profile: { displayName, avatarId, avatarData: customAvatarData, profileKey },
      theme: currentTheme,
      themeSoundPercent,
      lastServer: connectedSignalHost,
      favoriteServers,
      uiScalePercent, chatScalePercent, settingsActiveTab, ownStreamPreview: ownStreamPreviewEnabled, screenSystemAudio: screenSystemAudioEnabled, themeAccent, audioScaleVersion:3500, micDeviceId: selectedMicDeviceId, micDeviceLabel: selectedMicDeviceLabel, audioMode: noiseSuppressionMode, noiseStrengthPercent,
      micGainPercent, masterOutputPercent, echoCancellation: echoCancellationEnabled, autoGain: autoGainEnabled, controlSoundsEnabled, hotkeys, outputDeviceId,
      screenResolution, screenFps, screenBitrateMbps, peerVolumes: peerVolumePreferences, streamVolumes: streamVolumePreferences
    });
  }
}

function persistClientSettings(patch) {
  if (!window.desktopApi?.setSettings) return;
  window.desktopApi.setSettings(patch).catch(error => console.warn('Persistent settings save failed', error));
}

let queuedSettingsPatch = {};
let queuedSettingsTimer = null;
function queuePersistClientSettings(patch, delay = 180) {
  queuedSettingsPatch = { ...queuedSettingsPatch, ...(patch || {}) };
  clearTimeout(queuedSettingsTimer);
  queuedSettingsTimer = setTimeout(() => {
    const next = queuedSettingsPatch;
    queuedSettingsPatch = {};
    queuedSettingsTimer = null;
    persistClientSettings(next);
  }, delay);
}


function persistScaleSettings() {
  localStorage.setItem('p2p-ui-scale', String(uiScalePercent));
  localStorage.setItem('p2p-chat-scale', String(chatScalePercent));
  persistClientSettings({ uiScalePercent, chatScalePercent });
}

function applyUiScale() {
  if (els.uiScaleSlider) els.uiScaleSlider.value = String(uiScalePercent);
  if (els.uiScaleValue) els.uiScaleValue.textContent = `${uiScalePercent}%`;
  window.desktopApi?.setZoomPercent?.(uiScalePercent).catch?.(() => {});
}

function applyChatScale() {
  document.documentElement.style.setProperty('--chat-scale', String(chatScalePercent / 100));
  if (els.chatScaleSlider) els.chatScaleSlider.value = String(chatScalePercent);
  if (els.chatScaleValue) els.chatScaleValue.textContent = `${chatScalePercent}%`;
}

function switchSettingsTab(tab) {
  const allowed = ['appearance','voice','camera','overlay','chat','stream','hotkeys','updates'];
  const previous = settingsActiveTab;
  settingsActiveTab = allowed.includes(tab) ? tab : 'appearance';
  if (settingsActiveTab === 'camera') startCameraPreview();
  else if (previous === 'camera') stopCameraPreview();
  if (settingsActiveTab === 'stream') refreshAudioApps().catch(() => {});
  localStorage.setItem('p2p-settings-tab', settingsActiveTab);
  queuePersistClientSettings({ settingsActiveTab });
  document.querySelectorAll('[data-settings-tab]').forEach(button => button.classList.toggle('active', button.dataset.settingsTab === settingsActiveTab));
  document.querySelectorAll('[data-settings-pane]').forEach(pane => pane.classList.toggle('active', pane.dataset.settingsPane === settingsActiveTab));
  const titles = { appearance:'Оформление', voice:'Голос и звук', camera:'Камера', overlay:'Оверлей', chat:'Чат', stream:'Трансляция', hotkeys:'Хоткеи', updates:'Обновления' };
  if (els.settingsPageTitle) els.settingsPageTitle.textContent = titles[settingsActiveTab] || 'Настройки';
  if (settingsActiveTab === 'updates') checkForUpdates(true).catch(() => {});
}

function handleSettingsNavClick(event) {
  const button = event.target.closest('[data-settings-tab]');
  if (!button) return;
  switchSettingsTab(button.dataset.settingsTab);
}

function syncSettingsHubControls() {
  applyUiScale();
  applyChatScale();
  if (els.ownStreamPreviewToggle) els.ownStreamPreviewToggle.checked = ownStreamPreviewEnabled;
  if (els.settingsScreenResolutionSelect) els.settingsScreenResolutionSelect.value = screenResolution;
  if (els.settingsScreenFpsSelect) els.settingsScreenFpsSelect.value = String(screenFps);
  if (els.settingsScreenBitrateSlider) els.settingsScreenBitrateSlider.value = String(screenBitrateMbps);
  if (els.settingsScreenBitrateValue) els.settingsScreenBitrateValue.textContent = `${screenBitrateMbps} Мбит/с`;
  if (els.streamBufferSlider) els.streamBufferSlider.value = String(streamBufferMs);
  if (els.settingsScreenPrioritySelect) els.settingsScreenPrioritySelect.value = screenPriority;
  if (els.settingsScreenCodecSelect) els.settingsScreenCodecSelect.value = screenCodec;
  if (els.streamBufferValue) els.streamBufferValue.textContent = streamBufferLabel();
  if (els.updateCurrentVersion) els.updateCurrentVersion.textContent = desktopInfo?.version || '—';
  if (els.updateServerLabel) els.updateServerLabel.textContent = connectedSignalHost || 'не подключён';
  if (els.controlSoundsToggle) els.controlSoundsToggle.checked = controlSoundsEnabled;
  renderHotkeyInputs();
  switchSettingsTab(settingsActiveTab);
}

function persistSettingsStreamDefaults() {
  if (els.settingsScreenResolutionSelect) screenResolution = normalizeScreenResolution(els.settingsScreenResolutionSelect.value);
  if (els.settingsScreenFpsSelect) screenFps = clampNumber(els.settingsScreenFpsSelect.value, 60, 30, 60);
  if (els.settingsScreenBitrateSlider) screenBitrateMbps = clampNumber(els.settingsScreenBitrateSlider.value, 12, 2, 40);
  localStorage.setItem('p2p-screen-resolution', screenResolution);
  localStorage.setItem('p2p-screen-fps', String(screenFps));
  localStorage.setItem('p2p-screen-bitrate', String(screenBitrateMbps));
  if (els.settingsScreenBitrateValue) els.settingsScreenBitrateValue.textContent = `${screenBitrateMbps} Мбит/с`;
  queuePersistClientSettings({ screenResolution, screenFps, screenBitrateMbps });
  syncScreenQualityControls();
}


function selectedMicLabel() {
  const option = els.micSelect?.selectedOptions?.[0] || null;
  const label = String(option?.textContent || '').trim();
  if (!label || label === 'Микрофоны не найдены') return '';
  return label;
}

function handleMicDeviceSelection() {
  selectedMicDeviceId = els.micSelect?.value || '';
  selectedMicDeviceLabel = selectedMicLabel();
  localStorage.setItem('p2p-mic-device-id', selectedMicDeviceId);
  localStorage.setItem('p2p-mic-device-label', selectedMicDeviceLabel);
  persistClientSettings({ micDeviceId: selectedMicDeviceId, micDeviceLabel: selectedMicDeviceLabel });
  scheduleLiveMicReconfigure(`Микрофон: ${selectedMicDeviceLabel || 'системный'}`);
}

function compareVersions(a, b) {
  const pa = String(a || '').split(/[.-]/).map(v => Number(v) || 0);
  const pb = String(b || '').split(/[.-]/).map(v => Number(v) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function checkForUpdates(silent = false) {
  // Desktop: GitHub Releases first, the connected host's update/ folder as a fallback.
  const hasDesktopCheck = Boolean(window.desktopApi?.checkUpdate);
  if (!connectedSignalHost && !hasDesktopCheck) {
    if (els.updateStatus) els.updateStatus.textContent = 'Сначала подключись к хосту.';
    if (!silent) toast('Нет подключённого хоста', 'error');
    return null;
  }
  const parsed = parseServerEndpoint(connectedSignalHost) || { endpoint:'', host:'', port:0, baseUrl:'' };
  if (!hasDesktopCheck && !parsed.endpoint) return null;
  if (els.updateServerLabel) els.updateServerLabel.textContent = hasDesktopCheck ? 'GitHub' : parsed.endpoint;
  if (els.updateStatus) els.updateStatus.textContent = 'Проверяю обновления…';
  try {
    let manifest = null;
    let updateHost = parsed;
    if (window.desktopApi?.checkUpdate) {
      const result = await window.desktopApi.checkUpdate(parsed.endpoint);
      manifest = result?.manifest || null;
      updateHost = { host:result?.host || parsed.host, port:Number(result?.port || parsed.port), baseUrl:result?.baseUrl || parsed.baseUrl };
      if (result?.endpoint && els.updateServerLabel) els.updateServerLabel.textContent = String(result.endpoint);
    } else {
      // Browser fallback is kept for non-Electron/dev UI, but packaged clients use main-process networking.
      const response = await fetch(`${parsed.baseUrl}/update/manifest.json?_pwn=${Date.now()}`, { cache:'no-store', headers:{ 'Cache-Control':'no-cache' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      manifest = await response.json();
    }
    const current = desktopInfo?.version || '0.0.0';
    const latest = String(manifest?.version || '');
    if (!latest) throw new Error('Источник обновлений не отдал версию');
    pendingUpdateManifest = { ...manifest, host:updateHost.host, port:updateHost.port, baseUrl:updateHost.baseUrl };
    if (els.updateLatestVersion) els.updateLatestVersion.textContent = latest;
    const newer = compareVersions(latest, current) > 0;
    if (els.installUpdateButton) els.installUpdateButton.disabled = !newer;
    if (els.updateStatus) els.updateStatus.textContent = newer ? `Доступна версия ${latest}. Нажми «Обновить и перезапустить».` : `Версия ${current} актуальна.`;
    if (newer && !silent) toast(`Доступно обновление ${latest}`);
    return pendingUpdateManifest;
  } catch (error) {
    pendingUpdateManifest = null;
    if (els.installUpdateButton) els.installUpdateButton.disabled = true;
    if (els.updateLatestVersion) els.updateLatestVersion.textContent = '—';
    if (els.updateStatus) els.updateStatus.textContent = `Не удалось проверить обновления: ${error.message}`;
    if (!silent) toast('Обновление не найдено', 'muted');
    return null;
  }
}

async function installAvailableUpdate(manifestOverride = null, { automatic = false } = {}) {
  const manifest = manifestOverride || pendingUpdateManifest || await checkForUpdates(false);
  if (!manifest || !window.desktopApi?.installUpdate) return false;
  const current = desktopInfo?.version || '0.0.0';
  const latest = String(manifest.version || '');
  if (!latest || compareVersions(latest, current) <= 0) return false;

  const pathName = String(manifest.path || '/update/client-update.zip');
  const baseUrl = String(manifest.baseUrl || `http://${manifest.host}:${manifest.port}`);
  const url = /^https?:\/\//i.test(pathName) ? pathName : `${baseUrl}${pathName.startsWith('/') ? '' : '/'}${pathName}`;
  if (els.installUpdateButton) els.installUpdateButton.disabled = true;
  if (els.checkUpdateButton) els.checkUpdateButton.disabled = true;
  if (els.updateStatus) els.updateStatus.textContent = automatic ? `Автообновление до ${latest}…` : 'Подготавливаю обновление…';

  const unsubscribeProgress = window.desktopApi.onUpdateProgress?.(progress => {
    const message = String(progress?.message || '').trim();
    if (message && els.updateStatus) els.updateStatus.textContent = message;
    const percent = Number(progress?.percent);
    if (!els.installUpdateButton) return;
    if (Number.isFinite(percent) && progress?.stage === 'download') {
      els.installUpdateButton.textContent = `Скачивание ${Math.round(percent)}%`;
    } else if (progress?.stage === 'extract') {
      els.installUpdateButton.textContent = 'Распаковка…';
    } else if (progress?.stage === 'verify') {
      els.installUpdateButton.textContent = 'Проверка…';
    } else if (progress?.stage === 'restart') {
      els.installUpdateButton.textContent = 'Перезапуск…';
    }
  });

  try {
    const result = await window.desktopApi.installUpdate({ url, version:latest, sha256:manifest.sha256 || '', size:manifest.size || 0 });
    if (result?.restarting && els.updateStatus) {
      els.updateStatus.textContent = `Версия ${latest} скачана и проверена. Перезапускаю приложение…`;
    }
    return Boolean(result?.restarting);
  } catch (error) {
    unsubscribeProgress?.();
    if (els.installUpdateButton) {
      els.installUpdateButton.disabled = false;
      els.installUpdateButton.textContent = 'Обновить и перезапустить';
    }
    if (els.checkUpdateButton) els.checkUpdateButton.disabled = false;
    if (els.updateStatus) els.updateStatus.textContent = `Обновление не установлено: ${error.message}`;
    toast(`Ошибка обновления: ${error.message}`, 'error');
    return false;
  }
}

// Updates install by themselves, but never in the middle of a call: found while
// in a room -> one notice, installed right after leaving it.
let updateWaitingForLeave = '';
async function maybeAutoUpdate() {
  if (!window.desktopApi?.installUpdate || autoUpdateInFlight) return;
  if (currentRoom) {
    const manifest = await checkForUpdates(true).catch(() => null);
    const latest = String(manifest?.version || '');
    if (latest && compareVersions(latest, desktopInfo?.version || '0.0.0') > 0 && updateWaitingForLeave !== latest) {
      updateWaitingForLeave = latest;
      toast(`Вышла PulseWire ${latest} — обновится сама, когда выйдешь из комнаты`, 'muted');
    }
    return;
  }
  await autoUpdateFromHost().catch(() => {});
}
setInterval(() => maybeAutoUpdate(), 15 * 60 * 1000);

async function autoUpdateFromHost() {
  if (autoUpdateInFlight || !connectedSignalHost || !window.desktopApi?.installUpdate) return false;
  const manifest = await checkForUpdates(true);
  if (!manifest) return false;
  const current = desktopInfo?.version || '0.0.0';
  const latest = String(manifest.version || '');
  if (!latest || compareVersions(latest, current) <= 0) return false;
  // Never hammer the same broken update repeatedly during reconnects in one run.
  if (autoUpdateAttemptedVersion === latest) return false;
  autoUpdateAttemptedVersion = latest;
  autoUpdateInFlight = true;
  setNetworkStatus(`Найдена версия ${latest} · обновляюсь автоматически…`, false, true);
  toast(`PulseWire ${latest}: скачиваю обновление…`, 'muted');
  try {
    return await installAvailableUpdate(manifest, { automatic:true });
  } finally {
    autoUpdateInFlight = false;
  }
}

function parseServerEndpoint(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return null;
  try {
    const normalized = raw.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
    const url = new URL(/^https?:\/\//i.test(normalized) ? normalized : `http://${normalized}`);
    const host = String(url.hostname || '').trim();
    if (!host) return null;
    const port = Number(url.port || config.signalPort || 38475);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const defaultPort = Number(config.signalPort || 38475);
    const endpoint = port === defaultPort ? host : `${host}:${port}`;
    const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
    const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return { host, port, endpoint, protocol, baseUrl:`${protocol}//${displayHost}:${port}` };
  } catch {
    return null;
  }
}

function normalizeServerEndpoint(value) {
  return parseServerEndpoint(value)?.endpoint || '';
}

function renderFavoriteServers() {
  if (!els.favoriteServersList) return;
  if (!favoriteServers.length) {
    els.favoriteServersList.innerHTML = '<div class="favorite-servers-empty">Пока пусто. Введи адрес и нажми ☆.</div>';
    return;
  }
  els.favoriteServersList.innerHTML = favoriteServers.map(endpoint => `<div class="favorite-server-row">
    <button type="button" class="favorite-server-connect" data-server-connect="${escapeHtml(endpoint)}"><span class="favorite-star">★</span><code>${escapeHtml(endpoint)}</code></button>
    <button type="button" class="favorite-server-remove" data-server-remove="${escapeHtml(endpoint)}" title="Удалить из избранного">×</button>
  </div>`).join('');
}

function updateFavoriteServerButton() {
  if (!els.toggleFavoriteServerButton) return;
  const endpoint = normalizeServerEndpoint(els.signalHostInput?.value);
  const active = Boolean(endpoint && favoriteServers.includes(endpoint));
  els.toggleFavoriteServerButton.classList.toggle('active', active);
  els.toggleFavoriteServerButton.textContent = active ? '★' : '☆';
  els.toggleFavoriteServerButton.title = active ? 'Убрать сервер из избранного' : 'Добавить сервер в избранное';
  els.toggleFavoriteServerButton.setAttribute('aria-label', els.toggleFavoriteServerButton.title);
}

function toggleFavoriteCurrentServer() {
  const endpoint = normalizeServerEndpoint(els.signalHostInput?.value);
  if (!endpoint) return toast('Сначала введи нормальный адрес сервера', 'error');
  if (favoriteServers.includes(endpoint)) {
    favoriteServers = favoriteServers.filter(item => item !== endpoint);
    toast(`${endpoint} убран из избранного`, 'muted');
  } else {
    favoriteServers = [endpoint, ...favoriteServers.filter(item => item !== endpoint)].slice(0, 20);
    toast(`${endpoint} сохранён в избранное`);
  }
  renderFavoriteServers();
  updateFavoriteServerButton();
  localStorage.setItem('p2p-favorite-servers', JSON.stringify(favoriteServers));
  persistClientSettings({ favoriteServers });
}

function handleFavoriteServersClick(event) {
  const removeButton = event.target.closest('[data-server-remove]');
  if (removeButton) {
    const endpoint = normalizeServerEndpoint(removeButton.dataset.serverRemove);
    favoriteServers = favoriteServers.filter(item => item !== endpoint);
    renderFavoriteServers();
    updateFavoriteServerButton();
    localStorage.setItem('p2p-favorite-servers', JSON.stringify(favoriteServers));
    persistClientSettings({ favoriteServers });
    return;
  }
  const connectButton = event.target.closest('[data-server-connect]');
  if (!connectButton) return;
  const endpoint = normalizeServerEndpoint(connectButton.dataset.serverConnect);
  if (!endpoint) return;
  els.signalHostInput.value = endpoint;
  updateFavoriteServerButton();
  connectToHost(endpoint);
}

function attachSocketHandlers(activeSocket) {
  activeSocket.on('connect', () => {
    setTimeout(() => maybeAutoUpdate(), 2500);
    ensureProfileMediaOnHost();
    refreshHostFeatures();
    els.socketState.textContent = 'В сети';
    els.socketHint.textContent = connectedSignalHost || 'сервер';
    document.querySelector('.network-dot')?.classList.add('online');
  });

  activeSocket.on('disconnect', reason => {
    els.socketState.textContent = 'Нет связи';
    els.socketHint.textContent = 'Переподключение…';
    document.querySelector('.network-dot')?.classList.remove('online');
    if (currentRoom) {
      closeAllPeers();
      stopScreenShare().catch(() => {});
      stopLocalMic();
      currentRoom = null; participants = []; muted = false; deafened = false; speaking = false; serverMuted = false;
      roomChatMessages = []; chatUnread = 0; typingPeers.clear();
      renderRoom(); renderChat();
      toast(`Связь с сервером потеряна: ${reason}`, 'error');
    }
  });

  activeSocket.on('rooms-updated', rooms => {
    publicRooms = Array.isArray(rooms) ? rooms : [];
    renderRooms();
  });

  activeSocket.on('room-joined', async ({ room, peers: existingPeers, chatHistory }) => {
    if (currentRoom && currentRoom.id !== room.id) closeAllPeers();
    currentRoom = { ...room, mediaMode: normalizeRoomMediaMode(room?.mediaMode) };
    participants = room.participants || [];
    ignoredScreenPeers.clear();
    for (const participant of participants) if (participant.id !== socket?.id && participant.screenSharing) ignoredScreenPeers.add(participant.id);
    cacheParticipantProfiles(participants);
    hydrateParticipantProfilesFromCache(participants).catch(()=>{});
    roomChatMessages = Array.isArray(chatHistory) ? chatHistory.slice(-100) : [];
    chatUnread = 0;
    typingPeers.clear();
    serverMuted = Boolean(participants.find(p => p.id === socket?.id)?.serverMuted);
    hideModal('createRoomModal');
    hideModal('roomPasswordModal');
    pendingPrivateRoom = null;
    renderRoom();
    renderChat();
    ensureMicHealthy('вход в комнату').catch(error => console.warn('Microphone post-join repair failed', error));

    if (useMediaSfu()) {
      startMediaSfu();
    } else {
      for (const peer of existingPeers || []) {
        try {
          await makeVoiceOffer(peer.id);
        } catch (error) {
          console.error('Offer failed', peer.id, error);
        }
      }
    }

    toast(`Вошли в «${room.name}»`);
  });

  activeSocket.on('peer-joined', participant => {
    if (!participant) return;
    toast(`${participant.name} подключился`, 'join');
    playPresenceSound(true);
    notifyPresenceEvent(participant.name, true);
  });

  activeSocket.on('peer-left', ({ peerId }) => {
    const participant = participants.find(item => item.id === peerId);
    clearScreenSubscribeRetry(peerId);
    ignoredScreenPeers.delete(peerId);
    mutedScreenPeers.delete(peerId);
    closePeer(peerId);
    if (participant) {
      toast(`${participant.name} вышел`, 'leave');
      playPresenceSound(false);
      notifyPresenceEvent(participant.name, false);
    }
  });

  // Round trip to the host itself (the server every packet goes through).
  activeSocket.on('pong', payload => {
    const sent = Number(payload?.t);
    if (!Number.isFinite(sent)) return;
    serverRttMs = Math.max(0, Math.round(performance.now() - sent));
    renderQuality();
    updateSelfIdentity();
  });
  activeSocket.on('room-state', room => {
    if (!currentRoom || room.id !== currentRoom.id) return;
    const previousMediaMode = normalizeRoomMediaMode(currentRoom.mediaMode);
    const previousParticipants = new Map(participants.map(participant => [participant.id, participant]));
    const wasSelfOwner = selfRoomRole() === 'owner';
    currentRoom = room;
    participants = room.participants || [];
    const isSelfOwnerNow = currentRoom?.ownerId === socket?.id || participants.find(item => item.id === socket?.id)?.role === 'owner';
    if (isSelfOwnerNow && (!wasSelfOwner || ownerTakeoverPending)) finishOwnerTakeoverUi(true);
    for (const participant of participants) {
      const before = previousParticipants.get(participant.id);
      if (participant.id !== socket?.id && participant.screenSharing && !before?.screenSharing) {
        if (watchedScreenPeers.has(participant.id)) queueMicrotask(() => scheduleScreenSubscribeRetry(participant.id));
        else ignoredScreenPeers.add(participant.id);
      }
    }
    cacheParticipantProfiles(participants);
    hydrateParticipantProfilesFromCache(participants).catch(()=>{});
    if (participantProfilePeerId) renderParticipantProfile();
    const nextMediaMode = normalizeRoomMediaMode(currentRoom.mediaMode);
    const selfParticipant = participants.find(item => item.id === socket?.id);
    serverMuted = Boolean(selfParticipant?.serverMuted);
    applyServerMuteEnforcement().catch(error => console.warn('Server mute enforcement failed', error));
    ensureMicHealthy('room-state').catch(error => console.warn('Microphone health check failed', error));
    for (const peerId of [...ignoredScreenPeers]) {
      const participant = participants.find(item => item.id === peerId);
      if (!participant?.screenSharing) {
        clearScreenSubscribeRetry(peerId);
        ignoredScreenPeers.delete(peerId);
      }
    }
    for (const peerId of [...screenSubscribeRetries.keys()]) {
      const participant = participants.find(item => item.id === peerId);
      if (!participant?.screenSharing) clearScreenSubscribeRetry(peerId);
    }
    renderRoom();
    if (previousMediaMode !== nextMediaMode) {
      rebuildRoomMediaTransport(previousMediaMode, nextMediaMode).catch(error => {
        console.error('Media transport rebuild failed', error);
        toast(`Не удалось переключить маршрут: ${error?.message || error}`, 'error');
      });
    }
  });

  activeSocket.on('room-error', message => toast(message || 'Ошибка комнаты', 'error'));
  activeSocket.on('room-full', ({ maxParticipants } = {}) => toast(`Комната заполнена (${maxParticipants || config.maxRoomSize} человек)`, 'error'));
  activeSocket.on('room-password-required', room => requestRoomPassword(room, false));
  activeSocket.on('room-password-invalid', room => requestRoomPassword(room, true));
  activeSocket.on('room-locked', room => toast(`«${room?.roomName || 'Комната'}» сейчас закрыта для входа`, 'error'));
  activeSocket.on('moderation-error', message => { finishOwnerTakeoverUi(false); toast(message || 'Недостаточно прав', 'error'); });
  activeSocket.on('owner-takeover-result', result => {
    finishOwnerTakeoverUi(Boolean(result?.ok));
    if (result?.ok && result?.room?.id === currentRoom?.id) {
      currentRoom = result.room;
      participants = result.room.participants || participants;
      renderRoom();
    }
    if (result?.ok) toast(result?.alreadyOwner ? 'Ты уже OWNER этой комнаты' : 'OWNER комнаты теперь у тебя', 'join');
  });
  activeSocket.on('moderation', ({ action, enabled, by } = {}) => {
    if (action === 'server-mute') {
      serverMuted = Boolean(enabled);
      applyServerMuteEnforcement().catch(error => console.warn('Server mute enforcement failed', error));
      if (serverMuted && speaking) setSpeaking(false);
      toast(serverMuted ? `${by || 'Администратор'} выключил твой микрофон` : `${by || 'Администратор'} разрешил микрофон`, serverMuted ? 'error' : 'default');
      renderRoom();
    }
  });
  activeSocket.on('kicked', ({ roomName, by } = {}) => resetAfterForcedLeave(`Тебя исключили из «${roomName || 'комнаты'}»${by ? ` · ${by}` : ''}`));
  activeSocket.on('room-closed', ({ roomName, by } = {}) => resetAfterForcedLeave(`Комната «${roomName || ''}» закрыта${by ? ` · ${by}` : ''}`));
  activeSocket.on('room-chat', message => {
    if (!currentRoom || !message) return;
    roomChatMessages.push(message);
    if (roomChatMessages.length > 100) roomChatMessages.splice(0, roomChatMessages.length - 100);
    if (sideTab !== 'chat' && message.senderId !== socket?.id) chatUnread += 1;
    if (!message.system && message.senderId !== socket?.id && !deafened && (sideTab !== 'chat' || windowBackgrounded || document.hidden || !document.hasFocus())) playControlSound('message');
    renderChat();
    renderSideTabs();
  });
  activeSocket.on('chat-typing', ({ peerId, name, typing } = {}) => {
    if (!peerId) return;
    if (typing) typingPeers.set(peerId, { name: name || 'Кто-то', expires: Date.now() + 1800 });
    else typingPeers.delete(peerId);
    renderChatTyping();
  });

  activeSocket.on('signal', async message => {
    try {
      await handleSignalMessage(message || {});
    } catch (error) {
      console.error('Signal handling failed', message, error);
    }
  });

}


function isTurnUrl(value) {
  return /^turns?:/i.test(String(value || '').trim());
}

function relayIceServers(servers = config.iceServers) {
  return (Array.isArray(servers) ? servers : []).filter(server => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return urls.some(isTurnUrl);
  });
}

function normalizeRoomMediaMode() {
  // Since 3.7.1 everything goes through the server: no direct P2P / AUTO rooms.
  return 'relay';
}

function currentRoomMediaMode() {
  return normalizeRoomMediaMode(currentRoom?.mediaMode);
}

function p2pIceServers(servers = config.p2pIceServers) {
  return (Array.isArray(servers) ? servers : []).filter(server => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return urls.some(url => /^stun:/i.test(String(url || '').trim()));
  });
}

function dedupeIceServers(...groups) {
  const out = [];
  const seen = new Set();
  for (const group of groups) {
    for (const server of Array.isArray(group) ? group : []) {
      const urls = (Array.isArray(server?.urls) ? server.urls : [server?.urls]).map(url => String(url || '').trim()).filter(Boolean);
      if (!urls.length) continue;
      const key = JSON.stringify([urls.slice().sort(), String(server?.username || ''), String(server?.credential || '')]);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...server, urls: Array.isArray(server?.urls) ? urls : urls[0] });
    }
  }
  return out;
}

function rtcHybridConfig(extra = {}) {
  // ICE policy `all` is the important bit: Chromium gathers direct host/srflx
  // candidates and TURN relay candidates in the SAME PeerConnection. ICE then
  // picks the best working pair. Direct P2P usually wins; TURN is a fallback.
  return { iceServers: dedupeIceServers(p2pIceServers(), config.iceServers), iceTransportPolicy: 'all', ...extra };
}

function rtcRelayConfig(extra = {}) {
  const servers = relayIceServers();
  if (!servers.length) throw new Error('PulseWire Host не выдал TURN relay');
  return { iceServers: servers, iceTransportPolicy: 'relay', ...extra };
}

function rtcRoomConfig(extra = {}) {
  const mode = currentRoomMediaMode();
  if (mode === 'p2p') return { iceServers: p2pIceServers(), iceTransportPolicy: 'all', ...extra };
  if (mode === 'relay') return rtcRelayConfig(extra);
  return rtcHybridConfig(extra);
}

function candidateIsRelay(candidate) {
  if (!candidate) return false;
  if (String(candidate.type || '').toLowerCase() === 'relay') return true;
  return /(?:^|\\s)typ\\s+relay(?:\\s|$)/i.test(String(candidate.candidate || candidate || ''));
}

function sendRoomCandidate(peerId, channel, sessionId, candidate, { sfu = false } = {}) {
  if (!candidate) return;
  if (sfu || peerId === SFU_PEER_ID) {
    const payload = { channel, candidate, sfu: true };
    if (sessionId) payload.sessionId = sessionId;
    return sendSignal(peerId, 'ice-candidate', payload);
  }
  const mode = currentRoomMediaMode();
  // AUTO intentionally sends BOTH direct and relay candidates. Never filter the
  // TURN candidate away just because P2P exists, and never filter P2P away just
  // because TURN exists. That is exactly what ICE was designed to arbitrate.
  if (mode === 'relay' && !candidateIsRelay(candidate)) return;
  if (mode === 'p2p' && candidateIsRelay(candidate)) return;
  const payload = { channel, candidate };
  if (sessionId) payload.sessionId = sessionId;
  sendSignal(peerId, 'ice-candidate', payload);
}

async function verifyTurnRelay(servers, timeoutMs = 5500) {
  const turn = relayIceServers(servers);
  if (!turn.length) throw new Error('В конфиге Host нет TURN relay; AUTO продолжит работать через P2P.');
  const pc = new RTCPeerConnection({ iceServers: turn, iceTransportPolicy: 'relay' });
  try {
    pc.createDataChannel('pulsewire-relay-probe', { ordered: false, maxRetransmits: 0 });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TURN не выдал relay candidate за 5.5 секунд')), timeoutMs);
      pc.onicecandidate = event => {
        if (!event.candidate) return;
        if (!candidateIsRelay(event.candidate)) return;
        clearTimeout(timer);
        resolve({ protocol: event.candidate.protocol || 'relay' });
      };
      pc.onicecandidateerror = event => {
        console.warn('TURN probe candidate error', event?.errorCode, event?.errorText, event?.url);
      };
    });
    relayProbe = { ok: true, protocol: result.protocol || 'relay', checkedAt: Date.now() };
    return relayProbe;
  } finally {
    try { pc.close(); } catch {}
  }
}

async function selectedPairUsesRelay(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    for (const report of stats.values()) if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId);
    if (!pair) for (const report of stats.values()) if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') { pair = report; break; }
    if (!pair) return null;
    const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
    return local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  } catch { return null; }
}

async function enforceSelectedRelay(pc, label = 'WebRTC') {
  if (pc.connectionState !== 'connected') return;
  await new Promise(resolve => setTimeout(resolve, 120));
  const relay = await selectedPairUsesRelay(pc);
  if (relay === false) {
    console.error(`${label}: non-relay candidate pair rejected`);
    try { pc.close(); } catch {}
    toast(`${label}: прямое P2P-соединение заблокировано`, 'error');
  }
}

function renderLocalHostState(state = localHostState) {
  localHostState = { ...localHostState, ...(state || {}) };
  if (els.becomeHostButton) {
    els.becomeHostButton.disabled = false;
    els.becomeHostButton.textContent = localHostState.running
      ? (localHostState.managed
        ? (localHostState.turnRunning ? 'Хост + TURN запущены' : 'Хост запущен')
        : 'Подключиться к локальному хосту')
      : 'Стать хостом';
  }
  if (els.localHostHint) {
    const shares = Array.isArray(localHostState.shareAddresses) ? localHostState.shareAddresses : [];
    els.localHostHint.hidden = !localHostState.running;
    if (localHostState.running) {
      const addressText = shares.length ? shares.join(' · ') : `127.0.0.1:${localHostState.port || 38475}`;
      if (localHostState.managed && localHostState.turnRunning) {
        const turnAddresses = Array.isArray(localHostState.turnAddresses) && localHostState.turnAddresses.length
          ? localHostState.turnAddresses.join(' · ')
          : `:${localHostState.turnPort || 3478}`;
        els.localHostHint.innerHTML = `Встроенные Host + TURN работают до закрытия PulseWire.<br>` +
          `Подключение: <strong>${escapeHtml(addressText)}</strong><br>` +
          `TURN: <strong>${escapeHtml(turnAddresses)}</strong> UDP/TCP · relay UDP ${Number(localHostState.turnRelayMinPort || 49160)}–${Number(localHostState.turnRelayMaxPort || 49200)} · режим AUTO (P2P + TURN fallback)`;
      } else if (localHostState.managed) {
        const turnError = String(localHostState.turnError || '').trim();
        els.localHostHint.innerHTML = `Встроенный Host работает до закрытия PulseWire.<br>` +
          `Адреса: <strong>${escapeHtml(addressText)}</strong> · режим P2P` +
          (turnError ? `<br>TURN не поднялся: ${escapeHtml(turnError)}` : '');
      } else {
        els.localHostHint.innerHTML = `На этом ПК уже работает PulseWire Host.<br>Адреса: <strong>${escapeHtml(addressText)}</strong>`;
      }
    } else {
      els.localHostHint.textContent = '';
    }
  }
}

async function becomeLocalHost() {
  if (!window.desktopApi?.startLocalHost) return toast('Эта сборка не умеет запускать встроенный Host', 'error');
  const button = els.becomeHostButton;
  if (button) { button.disabled = true; button.textContent = 'Запускаю хост…'; }
  setNetworkStatus('Запускаю локальный PulseWire Host…');
  try {
    const state = await window.desktopApi.startLocalHost();
    renderLocalHostState(state);
    const endpoint = String(state?.endpoint || '127.0.0.1:38475');
    els.signalHostInput.value = endpoint;
    const shares = Array.isArray(state?.shareAddresses) ? state.shareAddresses : [];
    const modeText = state?.turnRunning ? 'Host + TURN готовы · AUTO hybrid' : 'Host готов в P2P';
    setNetworkStatus(shares.length ? `${modeText} · для других: ${shares.join(' · ')}` : `${modeText} · подключаюсь локально…`, false, true);
    if (state?.managed && !state?.turnRunning && state?.turnError) toast(`TURN не поднялся, оставил P2P: ${state.turnError}`, 'muted');
    await connectToHost(endpoint);
  } catch (error) {
    renderLocalHostState({ running:false, managed:false, existing:false });
    setNetworkStatus(error?.message || 'Не удалось запустить локальный Host', true);
    toast(error?.message || 'Не удалось стать хостом', 'error');
  } finally {
    if (button && !localHostState.running) { button.disabled = false; button.textContent = 'Стать хостом'; }
  }
}

// The host may have been updated while we stayed connected: re-read what it
// supports on every (re)connect, otherwise a client keeps the old host's
// features until restarted (3.7: voice stayed peer-to-peer for those people).
async function refreshHostFeatures() {
  const parsed = parseServerEndpoint(connectedSignalHost);
  if (!parsed) return;
  try {
    const remote = await fetch(`http://${parsed.host}:${parsed.port}/config`, { cache: 'no-store' }).then(r => r.json());
    const before = config.mediaSfu;
    config.sfu = remote.sfu === true;
    config.mediaSfu = remote.mediaSfu === true;
    if (!before && config.mediaSfu && currentRoom && useMediaSfu() && !mediaSfu) {
      closeAllPeers();
      startMediaSfu();
    }
  } catch {}
}

async function connectToHost(rawHost) {
  const parsed = parseServerEndpoint(rawHost);
  if (!parsed) return setNetworkStatus('Введи нормальный адрес сервера', true);
  const { host, port, endpoint } = parsed;
  setNetworkStatus(`Подключаюсь к ${endpoint}…`);

  relayMediaReady = false;
  compatibilityUpdateOnly = false;
  relayProbe = { ok: false, protocol: '', checkedAt: 0 };

  try {
    const remoteConfig = await fetch(`http://${host}:${port}/config`, { cache: 'no-store' }).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
    config.iceServers = Array.isArray(remoteConfig.iceServers) ? remoteConfig.iceServers : [];
    config.p2pIceServers = Array.isArray(remoteConfig.p2pIceServers) ? remoteConfig.p2pIceServers : [];
    config.roomMediaModeSwitch = remoteConfig.roomMediaModeSwitch === true;
    if (remoteConfig.maxRoomSize) config.maxRoomSize = remoteConfig.maxRoomSize;
    config.relayRequired = remoteConfig.relayRequired === true;
    config.iceTransportPolicy = String(remoteConfig.iceTransportPolicy || '').toLowerCase() === 'relay' ? 'relay' : 'all';
    config.mediaRoute = String(remoteConfig.mediaRoute || (relayIceServers(config.iceServers).length ? 'hybrid' : 'p2p'));
    config.defaultRoomMediaMode = normalizeRoomMediaMode(remoteConfig.defaultRoomMediaMode || 'auto');
    config.turnCredentialExpiresAt = Number(remoteConfig.turnCredentialExpiresAt || 0) || null;
    config.updatesAvailable = remoteConfig.updatesAvailable !== false;
    config.sfu = remoteConfig.sfu === true;
    config.mediaSfu = remoteConfig.mediaSfu === true;

    const hasTurn = relayIceServers(config.iceServers).length > 0;
    if (hasTurn) {
      try {
        setNetworkStatus('Проверяю TURN relay…');
        const probe = await verifyTurnRelay(config.iceServers);
        relayMediaReady = true;
        compatibilityUpdateOnly = false;
        setNetworkStatus(config.relayRequired
          ? `TURN relay доступен · ${String(probe.protocol || 'relay').toUpperCase()}`
          : `P2P доступен · TURN также доступен (${String(probe.protocol || 'relay').toUpperCase()})`);
      } catch (relayError) {
        relayMediaReady = false;
        compatibilityUpdateOnly = config.relayRequired;
        console.warn('TURN relay unavailable', relayError);
        setNetworkStatus(config.relayRequired
          ? 'TURN недоступен · медиа relay временно заблокировано'
          : 'Подключаюсь в P2P · TURN недоступен');
      }
    } else {
      relayMediaReady = false;
      compatibilityUpdateOnly = config.relayRequired;
      setNetworkStatus(config.relayRequired
        ? 'Сервер требует TURN, но TURN не настроен'
        : 'P2P режим · TURN не требуется');
    }
  } catch (configError) {
    // Legacy/local hosts may not expose /config. Fall back to ordinary P2P instead
    // of turning a missing optional config endpoint into a media lockout.
    config.iceServers = [];
    config.p2pIceServers = [];
    config.roomMediaModeSwitch = false;
    config.iceTransportPolicy = 'all';
    config.relayRequired = false;
    config.mediaRoute = 'p2p-legacy';
    config.defaultRoomMediaMode = 'p2p';
    config.updatesAvailable = true;
    compatibilityUpdateOnly = false;
    relayMediaReady = false;
    console.warn('Remote config unavailable; using P2P compatibility mode', configError);
    setNetworkStatus('Host без /config · P2P режим');
  }

  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
  }
  closeAllPeers();
  currentRoom = null; participants = []; publicRooms = []; roomChatMessages = []; chatUnread = 0; typingPeers.clear(); serverMuted = false; renderRoom(); renderRooms(); renderChat();

  socket = new SignalSocket(host, port);
  attachSocketHandlers(socket);
  socket.connect();
  socket.once('connect', () => {
    connectedSignalHost = endpoint;
    localStorage.setItem('p2p-signal-host', endpoint);
    els.signalHostInput.value = endpoint;
    updateFavoriteServerButton();
    persistClientSettings({ lastServer: endpoint, favoriteServers });
    if (compatibilityUpdateOnly) {
      setNetworkStatus(`Подключено: ${endpoint} · legacy relay Host`, false, true);
    } else if (relayIceServers(config.iceServers).length && relayMediaReady) {
      setNetworkStatus(`Подключено: ${endpoint} · AUTO P2P + TURN fallback`, false, true);
    } else {
      setNetworkStatus(`Подключено: ${endpoint} · P2P`, false, true);
    }
    hideModal('connectionModal');
    if (!displayName) openProfile();
    socket.emit('list-rooms');
    // 2.7.3: the Electron main process owns automatic updates. The renderer only
    // tells it which host just connected; a broken room UI can no longer block
    // delivery of its own repair update.
    if (config.updatesAvailable !== false) window.desktopApi?.triggerAutoUpdate?.(endpoint).catch(error => console.warn('Auto-update trigger failed', error));
  });
  socket.once('connect_error', error => {
    setNetworkStatus(`Сервер недоступен: ${error?.message || 'ошибка соединения'}`, true);
  });
}

function setNetworkStatus(text, error = false, ok = false) {
  els.networkStatusText.textContent = text;
  els.networkStatusText.classList.toggle('error', error);
  els.networkStatusText.classList.toggle('ok', ok);
}

function openProfile() {
  els.displayNameInput.value = displayName || '';
  pendingAvatarId = avatarId;
  pendingCustomAvatarData = customAvatarData;
  pendingProfileBanner = profileBanner;
  renderAvatarPack();
  renderCustomAvatarState();
  renderProfileBannerEditor();
  showModal('profileModal');
  setTimeout(() => els.displayNameInput.focus(), 30);
}

function saveProfile() {
  const value = els.displayNameInput.value.trim().replace(/\s+/g, ' ').slice(0, 28);
  if (!value) {
    els.displayNameInput.focus();
    return;
  }

  displayName = value;
  avatarId = normalizeAvatarId(pendingAvatarId);
  customAvatarData = normalizeAvatarData(pendingCustomAvatarData);
  if (avatarId === 'custom' && !customAvatarData) avatarId = 'initials';
  localStorage.setItem('p2p-display-name', displayName);
  localStorage.setItem('p2p-avatar-id', avatarId);
  profileBanner = isMediaRef(pendingProfileBanner) ? pendingProfileBanner : '';
  localStorage.setItem('p2p-profile-banner', profileBanner);
  persistClientSettings({ profile: { displayName, avatarId, avatarData: customAvatarData, profileKey, banner: profileBanner } });
  hideModal('profileModal');
  updateSelfIdentity();
  if (socket?.connected) socket.emit('profile-update', { displayName, avatarId, avatarData: avatarId === 'custom' ? customAvatarData : '', profileKey, banner: profileBanner });
  toast('Профиль сохранён');
}

function updateSelfIdentity() {
  els.selfName.textContent = displayName || 'Гость';
  const spec = getAvatarSpec(avatarId);
  els.selfAvatar.classList.toggle('pack-avatar', Boolean(spec.kind && spec.kind !== 'custom'));
  els.selfAvatar.classList.toggle('svg-avatar', Boolean(spec.kind && spec.kind !== 'custom'));
  els.selfAvatar.classList.toggle('custom-avatar', avatarId === 'custom' && Boolean(customAvatarData));
  els.selfAvatar.dataset.avatarId = avatarId;
  els.selfAvatar.innerHTML = avatarContent(avatarId, displayName || '?');
  els.selfAvatar.style.cssText = avatarInlineStyle(avatarId, displayName, customAvatarData);
}

function renderAvatarPack() {
  if (!els.avatarPack) return;
  const previewName = displayName || els.displayNameInput?.value || 'P2P';
  els.avatarPack.innerHTML = AVATAR_PACK.map(item => `<button type="button" class="avatar-choice ${item.id === pendingAvatarId ? 'active' : ''}" data-avatar-choice="${escapeHtml(item.id)}" title="${escapeHtml(item.label)}">
    <span class="avatar-choice-visual ${avatarExtraClass(item.id)}" style="${avatarInlineStyle(item.id, previewName)}">${avatarContent(item.id, previewName)}</span>
    <small>${escapeHtml(item.label)}</small>
  </button>`).join('');
  renderProfileHero();
}

function renderProfileHero() {
  if (!els.profileHeroAvatar) return;
  const name = String(els.displayNameInput?.value || '').trim() || displayName || 'Гость';
  const id = pendingAvatarId === 'custom' && !pendingCustomAvatarData ? 'initials' : pendingAvatarId;
  els.profileHeroAvatar.className = `avatar profile-hero-avatar ${avatarExtraClass(id)}`;
  els.profileHeroAvatar.dataset.avatarId = normalizeAvatarId(id);
  els.profileHeroAvatar.style.cssText = avatarInlineStyle(id, name, id === 'custom' ? pendingCustomAvatarData : '');
  els.profileHeroAvatar.innerHTML = avatarContent(id, name);
  if (els.profileHeroName) els.profileHeroName.textContent = name;
}

function handleAvatarPackClick(event) {
  const button = event.target.closest('[data-avatar-choice]');
  if (!button) return;
  pendingAvatarId = normalizeAvatarId(button.dataset.avatarChoice);
  renderAvatarPack();
  renderCustomAvatarState();
}


async function handleCustomAvatarFile() {
  const file = els.customAvatarInput?.files?.[0];
  if (!file) return;
  try {
    if (/^video\//i.test(file.type || '')) {
      toast('Делаю анимированную аватарку из видео…', 'muted');
      let gif = await videoToGif(file, { size: 160, fps: 12, maxSeconds: 6 });
      if (gif.size > MEDIA_MAX_BYTES) gif = await videoToGif(file, { size: 120, fps: 10, maxSeconds: 5 });
      if (gif.size > MEDIA_MAX_BYTES) throw new Error('видео слишком пёстрое, возьми покороче');
      pendingCustomAvatarData = await uploadMedia(gif);
      await mediaDbPut('avatar', gif).catch(() => {});
    } else if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(file.type || '')) {
      throw new Error('Нужен GIF, MP4, PNG, JPG или WebP');
    } else if (await isAnimatedImage(file)) {
      // Animated: kept as is (GIF / animated WebP) and stored on the host.
      if (file.size > MEDIA_MAX_BYTES) throw new Error('Анимированная аватарка до 4 МБ');
      toast('Загружаю анимированную аватарку…', 'muted');
      pendingCustomAvatarData = await uploadMedia(file);
      await mediaDbPut('avatar', file).catch(() => {});
    } else {
      if (file.size > 8 * 1024 * 1024) throw new Error('Исходная картинка больше 8 МБ');
      pendingCustomAvatarData = await compressCustomAvatar(file);
    }
    pendingAvatarId = 'custom';
    renderAvatarPack();
    renderCustomAvatarState();
    toast('Своя аватарка подготовлена');
  } catch (error) {
    toast(`Аватарка не принята: ${error.message}`, 'error');
  } finally {
    if (els.customAvatarInput) els.customAvatarInput.value = '';
  }
}

async function compressCustomAvatar(file) {
  const bitmap = await createImageBitmap(file);
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d', { alpha:false });
  ctx.fillStyle = '#111'; ctx.fillRect(0,0,size,size);
  const scale = Math.max(size / bitmap.width, size / bitmap.height);
  const drawW = bitmap.width * scale;
  const drawH = bitmap.height * scale;
  ctx.drawImage(bitmap, (size-drawW)/2, (size-drawH)/2, drawW, drawH);
  bitmap.close?.();
  let quality = .82;
  let data = canvas.toDataURL('image/webp', quality);
  while (data.length > 28 * 1024 && quality > .42) {
    quality -= .08;
    data = canvas.toDataURL('image/webp', quality);
  }
  if (data.length > 32 * 1024) throw new Error('Не удалось ужать картинку достаточно сильно');
  return normalizeAvatarData(data);
}

function renderCustomAvatarState() {
  if (!els.customAvatarPreview) return;
  const hasCustom = Boolean(pendingCustomAvatarData);
  els.customAvatarPreview.classList.toggle('active', pendingAvatarId === 'custom' && hasCustom);
  els.customAvatarPreview.classList.toggle('has-image', hasCustom);
  els.customAvatarPreview.innerHTML = hasCustom ? '' : '<span>+</span>';
  els.customAvatarPreview.style.cssText = hasCustom ? avatarInlineStyle('custom', displayName || 'P2P', pendingCustomAvatarData) : '';
  if (els.customAvatarState) els.customAvatarState.textContent = hasCustom ? (isMediaRef(pendingCustomAvatarData) ? 'Анимированная аватарка готова' : 'Своя картинка готова · 256×256 WebP') : 'GIF и MP4 анимируются · PNG / JPG / WebP';
  if (els.removeCustomAvatarButton) els.removeCustomAvatarButton.disabled = !hasCustom;
  renderProfileHero();
}

function clearCustomAvatar() {
  pendingCustomAvatarData = '';
  if (pendingAvatarId === 'custom') pendingAvatarId = 'initials';
  renderAvatarPack();
  renderCustomAvatarState();
}

function renderThemeGrid() {
  if (!els.themeGrid) return;
  els.themeGrid.innerHTML = THEMES.map(theme => `<button type="button" class="theme-choice ${theme.id === currentTheme ? 'active' : ''}" data-theme-choice="${theme.id}">
    <span class="theme-preview" style="--p-accent:${theme.swatches[0]};--p-bg:${theme.swatches[1]};--p-surface:${theme.swatches[2]};--p-text:${theme.swatches[3]}"><i class="tp-side"></i><i class="tp-main"><b></b><b></b><b class="tp-accent"></b></i></span>
    <span class="theme-choice-text"><strong>${escapeHtml(theme.name)}</strong><small>${escapeHtml(theme.note)}</small></span>
  </button>`).join('');
}

function handleThemeGridClick(event) {
  const button = event.target.closest('[data-theme-choice]');
  if (!button) return;
  applyTheme(button.dataset.themeChoice, true);
}

function applyTheme(themeId, persist = true) {
  currentTheme = normalizeThemeId(themeId);
  document.body.dataset.theme = currentTheme;
  document.documentElement.dataset.theme = currentTheme;
  if (persist) {
    localStorage.setItem('p2p-theme', currentTheme);
  localStorage.setItem('p2p-theme-accent', themeAccent);
    persistClientSettings({ theme: currentTheme });
  }
  if (currentTheme === 'nastina') preloadNastinaMeows();
  updateThemeSoundUi();
  const meta = document.querySelector('meta[name="theme-color"]');
  const colors = Object.fromEntries(THEMES.map(theme => [theme.id, theme.swatches[1]]));
  if (meta) meta.content = colors[currentTheme] || colors.default;
  renderThemeGrid();
  applyThemeAccent();
}

function normalizeAccentColor(value) {
  const color = String(value || '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(color) ? color : '';
}
function accentLighten(hex, amount=28) {
  const value = normalizeAccentColor(hex); if (!value) return '';
  const n = parseInt(value.slice(1),16);
  const r = Math.min(255, (n>>16)+amount), g = Math.min(255, ((n>>8)&255)+amount), b = Math.min(255, (n&255)+amount);
  return `#${[r,g,b].map(x=>x.toString(16).padStart(2,'0')).join('')}`;
}
function setThemeAccent(value, persist=true) {
  themeAccent = normalizeAccentColor(value);
  if (persist) { localStorage.setItem('p2p-theme-accent', themeAccent); queuePersistClientSettings({ themeAccent }); }
  applyThemeAccent();
}
function applyThemeAccent() {
  const root = document.documentElement;
  const targets = [root, document.body].filter(Boolean);
  if (themeAccent) {
    const n = parseInt(normalizeAccentColor(themeAccent).slice(1), 16);
    const luma = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    for (const target of targets) { target.style.setProperty('--accent', themeAccent); target.style.setProperty('--accent-2', accentLighten(themeAccent)); target.style.setProperty('--on-accent', luma > 0.6 ? '#111' : '#fff'); }
    root.dataset.customAccent='1'; document.body.dataset.customAccent='1';
  } else {
    for (const target of targets) { target.style.removeProperty('--accent'); target.style.removeProperty('--accent-2'); target.style.removeProperty('--on-accent'); }
    delete root.dataset.customAccent; delete document.body.dataset.customAccent;
  }
  if (els.themeAccentInput) els.themeAccentInput.value = themeAccent || (THEMES.find(t=>t.id===currentTheme)?.swatches?.[0] || '#6d5dfc');
}

function updateThemeSoundUi() {
  if (!els.themeSoundSetting) return;
  els.themeSoundSetting.hidden = currentTheme !== 'nastina';
  if (els.themeSoundSlider) els.themeSoundSlider.value = String(themeSoundPercent);
  if (els.themeSoundValue) els.themeSoundValue.textContent = `${themeSoundPercent}%`;
}

const NASTINA_MEOW_SOURCES = [
  '/sounds/nastina-meow-1.wav',
  '/sounds/nastina-meow-2.wav',
  '/sounds/nastina-meow-3.wav',
  '/sounds/nastina-meow-4.wav',
  '/sounds/nastina-meow-5.wav'
];

function preloadNastinaMeows() {
  if (nastinaMeowAudios.length) return;
  nastinaMeowAudios = NASTINA_MEOW_SOURCES.map(source => {
    const audio = new Audio(source);
    audio.preload = 'auto';
    audio.volume = Math.max(0, Math.min(1, themeSoundPercent / 100));
    try { audio.load(); } catch {}
    return audio;
  });
}

function playNastinaMeow() {
  const now = Date.now();
  // Real recordings are ~1 s long: one meow at a time, a random one each time.
  if (now - lastMeowAt < 450) return;
  lastMeowAt = now;
  preloadNastinaMeows();
  const count = Math.max(1, nastinaMeowAudios.length);
  nastinaMeowCursor = (nastinaMeowCursor + 1 + Math.floor(Math.random() * (count - 1))) % count;
  const audio = nastinaMeowAudios[nastinaMeowCursor];
  if (!audio) return;
  nastinaMeowAudios.forEach(other => { if (other !== audio && !other.paused) other.pause(); });
  try {
    audio.pause();
    audio.currentTime = 0;
    audio.volume = Math.max(0, Math.min(1, themeSoundPercent / 100));
    const playback = audio.play();
    if (playback?.catch) playback.catch(() => {});
  } catch {}
}


function openCreateRoomModal() {
  if (!displayName) return openProfile();
  els.roomNameInput.value = '';
  els.createPrivateToggle.checked = false;
  els.createPasswordWrap.hidden = true;
  els.roomPasswordInput.value = '';
  showModal('createRoomModal');
  setTimeout(() => els.roomNameInput.focus(), 50);
}

function requireRelayMedia() {
  if (relayMediaReady) return true;
  toast('Для серверного режима нужен рабочий TURN relay. В P2P-комнату можно войти без TURN.', 'error');
  return false;
}

function roomCanStartMedia(roomInfo) {
  const mode = normalizeRoomMediaMode(roomInfo?.mediaMode);
  // Host-routed media needs no TURN: only the host itself has to be reachable.
  if (mode === 'relay' && config.mediaSfu) return true;
  if (mode === 'relay') return requireRelayMedia();
  // P2P and AUTO can always start. In AUTO, TURN is an optional fallback.
  return true;
}

function primeMicrophoneAudioContext() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!primedMicAudioContext || primedMicAudioContext.state === 'closed') {
      primedMicAudioContext = new Ctx({ latencyHint: 'interactive', sampleRate: 48000 });
    }
    // Called synchronously from the room/create click, before any await. This keeps
    // Chromium from leaving the real microphone processing context suspended.
    if (primedMicAudioContext.state === 'suspended') primedMicAudioContext.resume().catch(() => {});
    return primedMicAudioContext;
  } catch (error) {
    console.debug('Microphone AudioContext prime failed', error);
    primedMicAudioContext = null;
    return null;
  }
}

async function prepareMicrophoneForRoomEntry() {
  // Device lists on Windows can be temporarily incomplete immediately after Electron starts.
  // Refresh immediately before opening the device and retry transient startup failures.
  await populateDevices().catch(() => {});
  let ok = await ensureLocalMic(false, false);
  if (ok) return true;
  await new Promise(resolve => setTimeout(resolve, 320));
  await populateDevices().catch(() => {});
  ok = await ensureLocalMic(true);
  return ok;
}

async function createRoom() {
  primeMicrophoneAudioContext();
  if (!displayName) return openProfile();
  const roomName = els.roomNameInput.value.trim().replace(/\s+/g, ' ').slice(0, 42) || 'Голосовая комната';
  const isPrivate = Boolean(els.createPrivateToggle.checked);
  const password = isPrivate ? els.roomPasswordInput.value : '';
  if (isPrivate && password.length < 4) return toast('Пароль должен быть минимум 4 символа', 'error');
  if (!(await prepareMicrophoneForRoomEntry())) return;
  if (!socket?.connected) return toast('Сначала подключись к серверу', 'error');
  socket.emit('create-room', { roomName, displayName, avatarId, avatarData: avatarId === 'custom' ? customAvatarData : '', profileKey, banner: profileBanner, isPrivate, password });
}

async function joinRoomById(rawRoomId, password = null, bypassPrivatePrompt = false) {
  primeMicrophoneAudioContext();
  if (!displayName) return openProfile();
  const roomId = normalizeRoomId(rawRoomId);
  if (!roomId) return toast('Комната больше недоступна', 'error');
  if (currentRoom?.id === roomId) return toast('Ты уже в этой комнате', 'muted');
  const roomInfo = publicRooms.find(room => room.id === roomId);
  if (!roomCanStartMedia(roomInfo)) return;
  if (roomInfo?.locked) return toast(`«${roomInfo.name}» сейчас закрыта для входа`, 'error');
  if (roomInfo?.isPrivate && !bypassPrivatePrompt && password === null) {
    pendingPrivateRoom = roomInfo;
    els.roomPasswordTitle.textContent = `🔒 ${roomInfo.name}`;
    els.roomJoinPasswordInput.value = '';
    showModal('roomPasswordModal');
    setTimeout(() => els.roomJoinPasswordInput.focus(), 50);
    return;
  }
  if (!(await prepareMicrophoneForRoomEntry())) return;
  if (!socket?.connected) return toast('Сначала подключись к серверу', 'error');
  socket.emit('join-room', { roomId, displayName, avatarId, avatarData: avatarId === 'custom' ? customAvatarData : '', profileKey, banner: profileBanner, password: password || '' });
}

function requestRoomPassword(room, invalid = false) {
  pendingPrivateRoom = { id: room?.roomId || '', name: room?.roomName || 'Закрытая комната', isPrivate: true };
  els.roomPasswordTitle.textContent = `🔒 ${pendingPrivateRoom.name}`;
  if (invalid) { els.roomJoinPasswordInput.value = ''; toast('Неверный пароль комнаты', 'error'); }
  showModal('roomPasswordModal');
  setTimeout(() => els.roomJoinPasswordInput.focus(), 30);
}

function confirmPrivateRoomJoin() {
  if (!pendingPrivateRoom?.id) return hideModal('roomPasswordModal');
  const password = els.roomJoinPasswordInput.value;
  if (!password) return toast('Введи пароль', 'error');
  joinRoomById(pendingPrivateRoom.id, password, true);
}



function takeRoomOwner() {
  if (!currentRoom || !socket?.connected) return;
  if (selfRoomRole() === 'owner') return toast('Ты уже OWNER этой комнаты');
  if (!els.ownerTakeoverModal || !els.ownerTakeoverPasswordInput) return toast('Окно OWNER не загрузилось', 'error');
  els.ownerTakeoverPasswordInput.value = '';
  showModal('ownerTakeoverModal');
  setTimeout(() => els.ownerTakeoverPasswordInput?.focus(), 30);
}
function finishOwnerTakeoverUi(success = false) {
  ownerTakeoverPending = false;
  clearTimeout(ownerTakeoverTimer);
  ownerTakeoverTimer = null;
  if (els.confirmOwnerTakeoverButton) els.confirmOwnerTakeoverButton.disabled = false;
  if (success) {
    if (els.ownerTakeoverPasswordInput) { els.ownerTakeoverPasswordInput.value = ''; els.ownerTakeoverPasswordInput.blur(); }
    hideModal('ownerTakeoverModal');
    if (currentRoom && sideTab === 'chat') setTimeout(() => els.chatInput?.focus(), 10);
  }
}

function confirmOwnerTakeover() {
  if (!currentRoom || !socket?.connected) return;
  const password = String(els.ownerTakeoverPasswordInput?.value || '');
  if (!password) return toast('Введи пароль OWNER', 'error');
  ownerTakeoverPending = true;
  if (els.confirmOwnerTakeoverButton) els.confirmOwnerTakeoverButton.disabled = true;
  clearTimeout(ownerTakeoverTimer);
  ownerTakeoverTimer = setTimeout(() => {
    if (!ownerTakeoverPending) return;
    ownerTakeoverPending = false;
    if (els.confirmOwnerTakeoverButton) els.confirmOwnerTakeoverButton.disabled = false;
    toast('Сервер не подтвердил OWNER. Интерфейс разблокирован, можно повторить.', 'error');
  }, 4500);
  socket.emit('room-command', { action:'take-owner', password, roomId: currentRoom.id });
}

function toggleRoomMediaMode() {
  if (!currentRoom || !socket?.connected) return;
  if (!canManageRoom()) return toast('Менять маршрут может владелец или администратор комнаты', 'error');
  if (!config.roomMediaModeSwitch) return toast('Этот Host не умеет менять транспорт комнаты', 'error');
  const current = currentRoomMediaMode();
  const order = relayMediaReady ? ['auto', 'p2p', 'relay'] : ['auto', 'p2p'];
  const next = order[(Math.max(0, order.indexOf(current)) + 1) % order.length];
  const labels = { auto:'AUTO: P2P + TURN fallback', p2p:'только DIRECT P2P', relay:'только SERVER TURN relay' };
  if (!window.confirm(`Переключить транспорт комнаты на ${labels[next]}?\n\nAUTO рекомендуется: прямое соединение используется, когда оно работает, а TURN остаётся запасным маршрутом.`)) return;
  socket.emit('room-command', { action:'set-media-mode', mediaMode:next });
}

let mediaTransportRebuild = Promise.resolve();
function rebuildRoomMediaTransport(previousMode, nextMode) {
  mediaTransportRebuild = mediaTransportRebuild.then(async () => {
    if (!currentRoom || normalizeRoomMediaMode(currentRoom.mediaMode) !== nextMode) return;
    if (normalizeRoomMediaMode(nextMode) === 'relay' && config.mediaSfu) {
      closeAllPeers();
      await new Promise(resolve => setTimeout(resolve, 180));
      startMediaSfu();
      if (cameraOn) setTimeout(() => setMediaSfuCamera(cameraPipeline?.track), 1500);
      renderRoom();
      toast('Комната переключена: всё через сервер');
      return;
    }
    if (normalizeRoomMediaMode(nextMode) === 'relay' && !relayMediaReady) {
      closeAllPeers();
      renderRoom();
      throw new Error('TURN relay недоступен на этом клиенте');
    }
    const peerIds = participants.map(p => p.id).filter(id => id && id !== socket?.id);
    closeAllPeers();
    await new Promise(resolve => setTimeout(resolve, 180));
    // Only one side creates each offer. This avoids WebRTC glare when every
    // participant rebuilds the room at the same time after a route switch.
    const initiators = peerIds.filter(peerId => String(socket?.id || '').localeCompare(String(peerId)) < 0);
    for (const peerId of initiators) {
      try { await makeVoiceOffer(peerId); }
      catch (error) { console.error('Transport-switch offer failed', peerId, error); }
    }
    renderRoom();
    toast(nextMode === 'auto' ? 'AUTO: P2P с автоматическим TURN fallback' : nextMode === 'p2p' ? 'Комната переключена на прямое P2P' : 'Комната переключена на принудительный TURN relay');
  });
  return mediaTransportRebuild;
}

function selfRoomRole() {
  if (!currentRoom || !socket?.id) return 'member';
  if (currentRoom.ownerId === socket.id) return 'owner';
  if ((currentRoom.admins || []).includes(socket.id)) return 'admin';
  return participants.find(p => p.id === socket.id)?.role || 'member';
}

function canManageRoom() { return ['owner', 'admin'].includes(selfRoomRole()); }

function openRoomManage() {
  if (!currentRoom || !canManageRoom()) return toast('У тебя нет прав на управление комнатой', 'error');
  els.manageRoomNameInput.value = currentRoom.name || '';
  els.manageRoomLockedToggle.checked = Boolean(currentRoom.locked);
  els.manageRoomPasswordInput.value = '';
  const owner = selfRoomRole() === 'owner';
  const persistent = Boolean(currentRoom.persistent);
  els.manageRoomNameInput.disabled = persistent;
  els.manageRoomNameInput.title = persistent ? 'Название постоянной комнаты задаётся на хосте' : '';
  els.ownerPasswordSettings.hidden = !owner || persistent;
  els.closeRoomButton.hidden = !owner || persistent;
  els.removeRoomPasswordButton.hidden = persistent || !currentRoom.isPrivate;
  showModal('roomManageModal');
}

function applyRoomManage() {
  if (!currentRoom || !canManageRoom()) return;
  const name = els.manageRoomNameInput.value.trim().replace(/\s+/g, ' ').slice(0, 42) || currentRoom.name;
  if (!currentRoom.persistent) socket.emit('room-command', { action: 'rename', name });
  socket.emit('room-command', { action: 'set-locked', locked: Boolean(els.manageRoomLockedToggle.checked) });
  if (selfRoomRole() === 'owner' && !currentRoom.persistent) {
    const password = els.manageRoomPasswordInput.value;
    if (password) {
      if (password.length < 4) return toast('Новый пароль должен быть минимум 4 символа', 'error');
      socket.emit('room-command', { action: 'set-password', password });
    }
  }
  hideModal('roomManageModal');
  toast('Настройки комнаты отправлены');
}

function removeRoomPassword() {
  if (!currentRoom || selfRoomRole() !== 'owner') return;
  if (!currentRoom.isPrivate) return toast('У комнаты и так нет пароля', 'muted');
  if (!window.confirm('Убрать пароль? Комната станет доступна без пароля.')) return;
  socket.emit('room-command', { action: 'set-password', password: '' });
  hideModal('roomManageModal');
}

function closeCurrentRoom() {
  if (!currentRoom || selfRoomRole() !== 'owner') return;
  if (!window.confirm(`Закрыть комнату «${currentRoom.name}» для всех участников?`)) return;
  socket.emit('room-command', { action: 'close-room' });
  hideModal('roomManageModal');
}

function memberRole(participant) {
  return participant?.role || (participant?.id === currentRoom?.ownerId ? 'owner' : (currentRoom?.admins || []).includes(participant?.id) ? 'admin' : 'member');
}

function availableModerationActions(target) {
  if (!target || !currentRoom || target.id === socket?.id) return [];
  const myRole = selfRoomRole();
  const targetRole = memberRole(target);
  if (!['owner','admin'].includes(myRole)) return [];
  if (myRole !== 'owner' && targetRole !== 'member') return [];
  const actions = [
    { action:'server-mute', icon:target.serverMuted ? '🎙' : '🔇', label:target.serverMuted ? 'Разрешить микрофон' : 'Выключить микрофон' }
  ];
  if (myRole === 'owner') {
    actions.push(targetRole === 'admin'
      ? { action:'revoke-admin', icon:'A−', label:'Снять администратора' }
      : { action:'grant-admin', icon:'A+', label:'Сделать администратором' });
    actions.push({ action:'transfer-owner', icon:'♛', label:'Передать OWNER' });
  }
  actions.push({ action:'kick', icon:'×', label:'Исключить из комнаты', danger:true });
  return actions;
}

function handleMemberContextMenu(event) {
  const row = event.target.closest('.member-row[data-member-id]');
  if (!row || !currentRoom) return hideMemberContextMenu();
  event.preventDefault();
  const target = participants.find(p => p.id === row.dataset.memberId);
  const actions = availableModerationActions(target);
  if (!actions.length) return hideMemberContextMenu();
  const menu = els.memberContextMenu;
  if (!menu) return;
  menu.innerHTML = `<div class="member-context-head"><strong>${escapeHtml(target.name)}</strong><span>${escapeHtml(memberRole(target) === 'owner' ? 'Владелец' : memberRole(target) === 'admin' ? 'Администратор' : 'Участник')}</span></div>${actions.map(item => `<button type="button" class="member-context-action ${item.danger ? 'danger' : ''}" data-context-action="${item.action}" data-context-member="${escapeHtml(target.id)}"><span>${item.icon}</span><strong>${item.label}</strong></button>`).join('')}`;
  menu.hidden = false;
  menu.style.visibility = 'hidden';
  const rect = menu.getBoundingClientRect();
  const x = Math.min(event.clientX, window.innerWidth - rect.width - 10);
  const y = Math.min(event.clientY, window.innerHeight - rect.height - 10);
  menu.style.left = `${Math.max(8,x)}px`;
  menu.style.top = `${Math.max(8,y)}px`;
  menu.style.visibility = 'visible';
}

function handleMemberContextAction(event) {
  const button = event.target.closest('[data-context-action]');
  if (!button) return;
  const action = button.dataset.contextAction;
  const targetId = button.dataset.contextMember;
  hideMemberContextMenu();
  executeMemberModerationAction(action, targetId);
}

function executeMemberModerationAction(action, targetId) {
  if (!currentRoom) return;
  const target = participants.find(p => p.id === targetId);
  if (!target || !availableModerationActions(target).some(item => item.action === action)) return;
  const labels = {
    kick: `Исключить ${target.name} из комнаты?`,
    'grant-admin': `Назначить ${target.name} администратором?`,
    'revoke-admin': `Снять права администратора у ${target.name}?`,
    'transfer-owner': `Передать ${target.name} владение комнатой? Ты станешь администратором.`
  };
  if (labels[action] && !window.confirm(labels[action])) return;
  if (action === 'server-mute') socket.emit('room-command', { action, targetId, enabled: !target.serverMuted });
  else socket.emit('room-command', { action, targetId });
}

function hideMemberContextMenu() {
  if (!els.memberContextMenu) return;
  els.memberContextMenu.hidden = true;
  els.memberContextMenu.style.visibility = '';
}

function switchSideTab(tab) {
  sideTab = tab === 'chat' ? 'chat' : 'members';
  if (sideTab === 'chat') chatUnread = 0;
  renderSideTabs();
  if (sideTab === 'chat') { renderChat(); setTimeout(() => els.chatInput?.focus(), 20); }
}

function renderSideTabs() {
  els.membersTabButton.classList.toggle('active', sideTab === 'members');
  els.chatTabButton.classList.toggle('active', sideTab === 'chat');
  els.membersPane.classList.toggle('active', sideTab === 'members');
  els.chatPane.classList.toggle('active', sideTab === 'chat');
  const hasUnread = chatUnread > 0;
  els.chatUnreadBadge.hidden = !hasUnread;
  els.chatUnreadBadge.textContent = hasUnread ? (chatUnread > 99 ? '99+' : String(chatUnread)) : '';
}

function sendChatMessage() {
  if (!currentRoom || !socket?.connected) return;
  const text = els.chatInput.value.trim();
  if (!text) return;
  socket.emit('chat-message', { text });
  els.chatInput.value = '';
  socket.emit('chat-typing', { typing: false });
  clearTimeout(typingStopTimer);
}

function handleChatTypingInput() {
  if (!currentRoom || !socket?.connected) return;
  socket.emit('chat-typing', { typing: Boolean(els.chatInput.value.trim()) });
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(() => socket?.emit('chat-typing', { typing: false }), 1200);
}

function renderChat() {
  const enabled = Boolean(currentRoom);
  els.chatInput.disabled = !enabled;
  els.chatSendButton.disabled = !enabled;
  if (!enabled) {
    els.chatMessages.innerHTML = '<div class="panel-empty">Войди в комнату, чтобы писать.</div>';
    els.chatTyping.textContent = '';
    return;
  }
  if (!roomChatMessages.length) {
    els.chatMessages.innerHTML = '<div class="panel-empty">Сообщений пока нет. Исправить это человечество обычно умеет быстро.</div>';
  } else {
    let prev = null;
    els.chatMessages.innerHTML = roomChatMessages.map((message, index) => {
      if (message.system) { prev = null; return `<div class="chat-message system"><span>${escapeHtml(message.text)}</span></div>`; }
      const mine = message.senderId === socket?.id;
      const grouped = Boolean(prev && prev.senderId === message.senderId && Math.abs((Number(message.createdAt) || 0) - (Number(prev.createdAt) || 0)) < 5 * 60 * 1000);
      prev = message;
      const person = participants.find(p => p.id === message.senderId);
      const avatar = person?.avatarId || message.senderAvatar;
      const head = grouped
        ? `<time class="chat-side-time">${formatChatTime(message.createdAt)}</time>`
        : `<div class="chat-avatar ${avatarExtraClass(avatar)}" data-profile-peer="${escapeHtml(message.senderId)}" data-avatar-id="${escapeHtml(normalizeAvatarId(avatar))}" style="${avatarInlineStyle(avatar, message.senderName, person?.avatarData || '')}">${avatarContent(avatar, message.senderName)}</div>`;
      return `<div class="chat-message ${mine ? 'mine' : ''} ${grouped ? 'grouped' : ''}">
        ${head}
        <div class="chat-message-main">${grouped ? '' : `<div class="chat-message-head"><strong>${escapeHtml(message.senderName)}</strong>${mine ? '<span class="you-label">вы</span>' : ''}<time>${formatChatTime(message.createdAt)}</time></div>`}<div class="chat-message-text">${escapeHtml(message.text)}</div></div>
        <button type="button" class="chat-copy" data-copy-message="${index}" title="Копировать текст" aria-label="Копировать текст">${ICON.copy}</button>
      </div>`;
    }).join('');
  }
  renderChatTyping();
  requestAnimationFrame(() => { els.chatMessages.scrollTop = els.chatMessages.scrollHeight; });
}

function formatChatTime(timestamp) {
  const date = new Date(Number(timestamp) || Date.now());
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function renderChatTyping() {
  const now = Date.now();
  for (const [peerId, info] of typingPeers) if (info.expires <= now) typingPeers.delete(peerId);
  const names = [...typingPeers.values()].map(info => info.name).slice(0, 3);
  els.chatTyping.textContent = names.length ? `${names.join(', ')} ${names.length === 1 ? 'печатает…' : 'печатают…'}` : '';
  if (typingPeers.size) setTimeout(renderChatTyping, 700);
}

async function resetAfterForcedLeave(message) {
  closeAllPeers();
  await stopScreenShare().catch(() => {});
  stopLocalMic();
  currentRoom = null; participants = []; roomChatMessages = []; chatUnread = 0; typingPeers.clear();
  muted = false; deafened = false; speaking = false; serverMuted = false; focusedScreenPeerId = null;
  for (const peerId of [...screenSubscribeRetries.keys()]) clearScreenSubscribeRetry(peerId);
  ignoredScreenPeers.clear(); mutedScreenPeers.clear(); stopStats();
  renderRoom(); renderChat(); renderRooms();
  toast(message, 'error');
}

function microphonePipelineHealthy() {
  const outputTrack = localMicStream?.getAudioTracks?.()[0] || null;
  const inputTrack = rawMicStream?.getAudioTracks?.()[0] || null;
  const contextState = micPipeline?.context?.state || 'closed';
  return Boolean(outputTrack && inputTrack && outputTrack.readyState === 'live' && inputTrack.readyState === 'live' && contextState !== 'closed');
}

async function ensureMicHealthy(reason = 'проверка') {
  if (!currentRoom) return false;
  if (micRepairInFlight) return micRepairInFlight;
  micRepairInFlight = (async () => {
    const outputTrack = localMicStream?.getAudioTracks?.()[0] || null;
    if (microphonePipelineHealthy()) {
      try {
        if (micPipeline?.context?.state === 'suspended') await micPipeline.context.resume();
      } catch (error) { console.warn('Microphone AudioContext resume failed', error); }
      if (outputTrack) outputTrack.enabled = !muted && !serverMuted;
      await applyServerMuteEnforcement();
      return true;
    }
    console.warn(`Microphone pipeline is stale (${reason}); rebuilding`);
    const ok = await ensureLocalMic(true);
    if (ok) {
      emitPresence({ muted, speaking:false });
      renderRoom();
    }
    return ok;
  })().finally(() => { micRepairInFlight = null; });
  return micRepairInFlight;
}

async function ensureLocalMic(forceNew = false, showErrorToast = true) {
  if (localMicStream && !forceNew) {
    if (microphonePipelineHealthy()) {
      try { if (micPipeline?.context?.state === 'suspended') await micPipeline.context.resume(); } catch {}
      const liveTrack = localMicStream.getAudioTracks()[0];
      if (liveTrack) liveTrack.enabled = !muted && !serverMuted;
      return true;
    }
    forceNew = true;
  }

  noiseSuppressionMode = normalizeNoiseMode(noiseSuppressionMode);
  const rawMode = noiseSuppressionMode === 'raw';
  // Hardware/virtual audio devices change their capabilities and deviceId more often than
  // sane software would like. Keep quality preferences soft, and never let a stale saved
  // deviceId brick microphone startup with OverconstrainedError.
  const audioBase = rawMode ? {
    echoCancellation: echoCancellationEnabled,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
    sampleSize: { ideal: 16 }
  } : {
    echoCancellation: echoCancellationEnabled,
    // RNNoise does the heavy lifting; WebRTC NS is stacked on top only in the max mode.
    noiseSuppression: noiseSuppressionMode === 'deep',
    autoGainControl: noiseSuppressionMode === 'deep' ? false : autoGainEnabled,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
    sampleSize: { ideal: 16 }
  };

  let requestedDeviceId = els.micSelect.value || selectedMicDeviceId;

  // Before requesting the stream, repair a stale persisted deviceId. This is exactly what
  // opening Settings used to do accidentally, which is why opening/closing it fixed startup.
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const microphones = devices.filter(device => device.kind === 'audioinput');
    if (requestedDeviceId && microphones.length && !microphones.some(device => device.deviceId === requestedDeviceId)) {
      const byLabel = selectedMicDeviceLabel
        ? microphones.find(device => device.label && device.label === selectedMicDeviceLabel)
        : null;
      requestedDeviceId = byLabel?.deviceId || '';
      selectedMicDeviceId = requestedDeviceId;
      if (!requestedDeviceId) selectedMicDeviceLabel = '';
      localStorage.setItem('p2p-mic-device-id', selectedMicDeviceId);
      localStorage.setItem('p2p-mic-device-label', selectedMicDeviceLabel);
      queuePersistClientSettings({ micDeviceId:selectedMicDeviceId, micDeviceLabel:selectedMicDeviceLabel });
      console.warn('Saved microphone deviceId is no longer available; falling back automatically');
    }
  } catch (error) {
    console.debug('Preflight microphone enumeration failed', error);
  }

  const strictAudio = { ...audioBase };
  if (requestedDeviceId) strictAudio.deviceId = { exact: requestedDeviceId };

  const relaxedAudio = { ...audioBase };
  if (requestedDeviceId) relaxedAudio.deviceId = { ideal: requestedDeviceId };

  const compatibilityAudio = {
    echoCancellation: echoCancellationEnabled,
    noiseSuppression: rawMode ? false : noiseSuppressionMode === 'deep',
    autoGainControl: rawMode ? false : (noiseSuppressionMode === 'deep' ? false : autoGainEnabled),
    ...(requestedDeviceId ? { deviceId: { ideal: requestedDeviceId } } : {})
  };

  try {
    let rawStream = null;
    let firstError = null;
    const attempts = [strictAudio, relaxedAudio, compatibilityAudio, true];
    for (let index = 0; index < attempts.length; index += 1) {
      try {
        rawStream = await navigator.mediaDevices.getUserMedia({ audio: attempts[index], video: false });
        if (index > 0) console.warn(`Microphone started with fallback constraints #${index + 1}`);
        break;
      } catch (error) {
        firstError ||= error;
        const name = String(error?.name || '');
        const retryable = ['OverconstrainedError', 'ConstraintNotSatisfiedError', 'NotFoundError', 'DevicesNotFoundError', 'AbortError', 'NotReadableError', 'TrackStartError', 'AudioCaptureError'].includes(name);
        console.warn(`Microphone constraints attempt #${index + 1} failed`, error);
        if (!retryable || index === attempts.length - 1) throw (error || firstError);
        // Windows can report a microphone as present before the audio endpoint is actually ready.
        // Give transient device-start errors a moment instead of requiring a Settings detour.
        await new Promise(resolve => setTimeout(resolve, ['NotReadableError', 'TrackStartError', 'AudioCaptureError'].includes(name) ? 220 : 60));
      }
    }
    if (!rawStream) throw firstError || new Error('Не удалось открыть микрофон');

    const newPipeline = await createMicPipeline(rawStream);
    const newStream = newPipeline.outputStream;
    const newTrack = newStream.getAudioTracks()[0];
    if (!newTrack) throw new Error('Обработанный трек микрофона не создан');
    newTrack.enabled = !muted && !serverMuted;
    newTrack.contentHint = 'speech';

    const oldPipeline = micPipeline;
    const oldStream = localMicStream;
    const oldRawStream = rawMicStream;

    micPipeline = newPipeline;
    rawMicStream = rawStream;
    localMicStream = newStream;
    const watchedRawTrack = rawMicStream.getAudioTracks()[0] || null;
    watchedRawTrack?.addEventListener('ended', () => {
      if (rawMicStream?.getAudioTracks?.()[0] !== watchedRawTrack || !currentRoom) return;
      setTimeout(() => ensureMicHealthy('микрофонный трек завершился').catch(() => {}), 150);
    }, { once:true });

    for (const peer of peers.values()) {
      if (!peer.micSender) continue;
      await peer.micSender.replaceTrack(serverMuted ? null : newTrack);
      try { if (peer.micSender.setStreams) peer.micSender.setStreams(newStream); } catch {}
    }
    if (mediaSfu?.micSender) await mediaSfu.micSender.replaceTrack(serverMuted ? null : newTrack).catch(() => {});

    oldStream?.getTracks().forEach(track => track.stop());
    oldRawStream?.getTracks().forEach(track => track.stop());
    if (oldPipeline?.context && oldPipeline.context.state !== 'closed') oldPipeline.context.close().catch(() => {});

    await setupVoiceActivity();
    try {
      await populateDevices();
      const actualDeviceId = rawMicStream?.getAudioTracks?.()[0]?.getSettings?.()?.deviceId || els.micSelect?.value || selectedMicDeviceId;
      if (actualDeviceId) selectedMicDeviceId = actualDeviceId;
      selectedMicDeviceLabel = selectedMicLabel() || selectedMicDeviceLabel;
      localStorage.setItem('p2p-mic-device-id', selectedMicDeviceId || '');
      localStorage.setItem('p2p-mic-device-label', selectedMicDeviceLabel || '');
      queuePersistClientSettings({ micDeviceId:selectedMicDeviceId, micDeviceLabel:selectedMicDeviceLabel });
    } catch (metadataError) {
      // Device-label persistence is cosmetic. A live microphone must never be rejected
      // because Windows/Electron failed to refresh its friendly name.
      console.warn('Microphone started, but device metadata refresh failed', metadataError);
    }
    return true;
  } catch (error) {
    console.error('Microphone access failed', error);
    if (showErrorToast) toast(`Микрофон не запустился: ${error?.message || error}`, 'error');
    return false;
  }
}

let audioReconfigureTimer = null;
let audioReconfigureSerial = 0;

function cleanupStrengthValue() {
  const base = Math.max(0, Math.min(1, noiseStrengthPercent / 100));
  return noiseSuppressionMode === 'deep' ? Math.min(1, 0.72 + base * 0.38) : Math.min(0.9, base * 0.85);
}

function micGainMultiplier() { return micGainPercent <= 0 ? 0 : micGainPercent / MIC_GAIN_CENTER_PERCENT; }
function updateMicGainValueUi() {
  if (!els.micGainValue) return;
  els.micGainValue.textContent = `${micGainPercent}% · ×${micGainMultiplier().toFixed(2)}`;
}

function scheduleLiveMicReconfigure(reason = 'Аудионастройки применены') {
  if (!localMicStream) return;
  const serial = ++audioReconfigureSerial;
  clearTimeout(audioReconfigureTimer);
  audioReconfigureTimer = setTimeout(async () => {
    audioReconfigureTimer = null;
    const modeControl = els.noiseSuppressionMode;
    if (modeControl) modeControl.disabled = true;
    if (els.applyAudioSettingsButton) els.applyAudioSettingsButton.disabled = true;
    try {
      const ok = await ensureLocalMic(true);
      if (serial !== audioReconfigureSerial) return;
      if (ok) toast(reason, 'muted');
    } finally {
      if (serial === audioReconfigureSerial) {
        if (modeControl) modeControl.disabled = false;
        if (els.applyAudioSettingsButton) els.applyAudioSettingsButton.disabled = false;
      }
    }
  }, 90);
}

function updateNoiseUi() {
  if (!els.noiseGateSetting) return;
  noiseSuppressionMode = normalizeNoiseMode(noiseSuppressionMode);
  const raw = noiseSuppressionMode === 'raw';
  els.noiseGateSetting.style.display = raw ? 'none' : '';
  if (els.echoCancellationToggle) els.echoCancellationToggle.disabled = false;
  if (els.autoGainToggle) {
    els.autoGainToggle.disabled = raw || noiseSuppressionMode === 'deep';
    els.autoGainToggle.checked = autoGainEnabled;
  }
  if (els.denoiseStatus) {
    els.denoiseStatus.style.display = raw ? 'none' : '';
    const label = els.denoiseStatus.querySelector('span:last-child');
    const engine = micDenoiseEngine === 'pulsedenoise' ? 'PulseDenoise (запасной)' : micDenoiseEngine === 'webrtc' ? 'только WebRTC' : 'RNNoise';
    if (label) label.textContent = noiseSuppressionMode === 'deep'
      ? `${engine} + WebRTC NS + жёсткий гейт · ${noiseStrengthPercent}%`
      : `${engine} + мягкий гейт · ${noiseStrengthPercent}%`;
    els.denoiseStatus.dataset.state = micDenoiseEngine && micDenoiseEngine !== 'rnnoise' ? 'fallback' : 'active';
  }
}

var rnnoiseWasmPromise = null;
var micDenoiseEngine = '';
function loadRnnoiseBinary() {
  if (!rnnoiseWasmPromise) {
    const simd = WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11]));
    rnnoiseWasmPromise = fetch(simd ? '/vendor/rnnoise/rnnoise_simd.wasm' : '/vendor/rnnoise/rnnoise.wasm')
      .then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.arrayBuffer(); })
      .catch(error => { rnnoiseWasmPromise = null; throw error; });
  }
  return rnnoiseWasmPromise;
}

function voiceGateParams() {
  const pct = Math.max(0, Math.min(100, Number(noiseStrengthPercent) || 0));
  // Standard: gentle gate with a -24 dB floor. Max: tighter threshold, full silence between phrases.
  return noiseSuppressionMode === 'deep'
    ? { threshold: -64 + pct * 0.2, margin: 9 + pct * 0.11, floor: 0 }
    : { threshold: -70 + pct * 0.2, margin: 6 + pct * 0.1, floor: 0.06 };
}

function applyVoiceGateParams() {
  const node = micPipeline?.gateNode;
  const ctx = micPipeline?.context;
  if (!node || !ctx) return;
  const params = voiceGateParams();
  node.parameters.get('threshold')?.setValueAtTime(params.threshold, ctx.currentTime);
  node.parameters.get('floor')?.setValueAtTime(params.floor, ctx.currentTime);
  node.parameters.get('margin')?.setValueAtTime(params.margin, ctx.currentTime);
}

async function createMicPipeline(rawStream) {
  const PrimedCtx = primedMicAudioContext && primedMicAudioContext.state !== 'closed' ? primedMicAudioContext : null;
  const context = PrimedCtx || new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
  if (PrimedCtx) primedMicAudioContext = null;
  await context.resume().catch(() => {});
  if (context.state === 'suspended') {
    await new Promise(resolve => setTimeout(resolve, 40));
    await context.resume().catch(() => {});
  }
  const sourceNode = context.createMediaStreamSource(rawStream);
  const analyserNode = context.createAnalyser();
  analyserNode.fftSize = 512;
  analyserNode.smoothingTimeConstant = 0.68;

  const gainNode = context.createGain();
  gainNode.gain.value = micGainMultiplier();
  const destinationNode = context.createMediaStreamDestination();

  // Raw mode keeps PulseWire DSP out of the way, while the user-facing
  // 0..100 gain control still maps 50% -> ×1 and 100% -> ×2. A transparent peak limiter prevents that extra
  // headroom from turning a laugh or keyboard hit into hard digital clipping.
  if (noiseSuppressionMode === 'raw') {
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.0015;
    limiter.release.value = 0.07;

    sourceNode.connect(gainNode);
    gainNode.connect(limiter);
    limiter.connect(destinationNode);
    limiter.connect(analyserNode);
    const outputTrack = destinationNode.stream.getAudioTracks()[0];
    if (outputTrack) outputTrack.contentHint = 'speech';
    return {
      context, sourceNode, gainNode, analyserNode, destinationNode,
      outputStream: destinationNode.stream, passthrough: true,
      externalDsp: false, cleanupNode: null, limiter
    };
  }

  // 3.1 chain: high-pass -> RNNoise (neural, 48 kHz) -> smooth voice gate.
  // The old spectral PulseDenoise stays only as a fallback when RNNoise cannot load.
  const highpass = context.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = noiseSuppressionMode === 'deep' ? 120 : 80;
  highpass.Q.value = 0.7;
  sourceNode.connect(highpass);
  let tail = highpass;
  const windHighpass = null;
  const windLowpass = null;
  let cleanupNode = null;
  let rnnoiseNode = null;
  let gateNode = null;

  if (context.sampleRate === 48000) {
    try {
      const wasmBinary = await loadRnnoiseBinary();
      await context.audioWorklet.addModule('/vendor/rnnoise/rnnoise-worklet.js');
      rnnoiseNode = new AudioWorkletNode(context, '@sapphi-red/web-noise-suppressor/rnnoise', {
        processorOptions: { maxChannels: 1, wasmBinary },
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
        outputChannelCount: [1]
      });
      tail.connect(rnnoiseNode);
      tail = rnnoiseNode;
    } catch (error) {
      console.warn('RNNoise unavailable, falling back to PulseDenoise', error);
      rnnoiseNode = null;
    }
  }

  if (!rnnoiseNode) {
    try {
      await context.audioWorklet.addModule('/pulse-denoise-worklet.js');
      cleanupNode = new AudioWorkletNode(context, 'pulsewire-pulse-denoise', {
        parameterData: { strength: cleanupStrengthValue(), depth: noiseSuppressionMode === 'deep' ? 1 : 0.45, wind: noiseSuppressionMode === 'deep' ? 1 : 0 }
      });
      tail.connect(cleanupNode);
      tail = cleanupNode;
    } catch (error) {
      console.warn('PulseDenoise worklet unavailable, continuing with WebRTC suppression only', error);
      toast('Шумодав не загрузился. Работает только встроенное подавление WebRTC.', 'error');
    }
  }

  try {
    await context.audioWorklet.addModule('/voice-gate-worklet.js');
    gateNode = new AudioWorkletNode(context, 'pulsewire-voice-gate', {
      parameterData: voiceGateParams(),
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1]
    });
    tail.connect(gateNode);
    tail = gateNode;
  } catch (error) {
    console.warn('Voice gate unavailable', error);
  }
  micDenoiseEngine = rnnoiseNode ? 'rnnoise' : cleanupNode ? 'pulsedenoise' : 'webrtc';
  updateNoiseUi();

  // Peak limiter only. This is not the old voice compressor and does not try
  // to make every whisper as loud as speech, so background does not get raised.
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -1.5;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.0015;
  limiter.release.value = 0.07;

  tail.connect(gainNode);
  gainNode.connect(limiter);
  limiter.connect(destinationNode);
  limiter.connect(analyserNode);

  const outputTrack = destinationNode.stream.getAudioTracks()[0];
  if (outputTrack) outputTrack.contentHint = 'speech';
  return {
    context, sourceNode, gainNode, analyserNode, destinationNode,
    highpass, windHighpass, windLowpass, cleanupNode, rnnoiseNode, gateNode, limiter, outputStream: destinationNode.stream,
    passthrough: false
  };
}

async function ensureVoicePeer(peerId) {
  if (peers.has(peerId)) return peers.get(peerId);
  if (!localMicStream) throw new Error('Local microphone is not ready');

  const pc = new RTCPeerConnection(rtcRoomConfig());

  // Максимально тупая и надёжная голосовая схема: один PeerConnection = один mic track.
  // addTrack сам создаёт корректный sendrecv transceiver и не оставляет Chromium гадать,
  // какой sender мы потом подменили через replaceTrack до SDP negotiation.
  const micTrack = localMicStream.getAudioTracks()[0] || null;
  if (!micTrack) throw new Error('Microphone track is missing');
  const micSender = pc.addTrack(micTrack, localMicStream);
  if (serverMuted) await micSender.replaceTrack(null);

  const peer = {
    id: peerId,
    pc,
    micSender,
    remoteMicStream: new MediaStream(),
    pendingIce: [],
    audioElement: null,
    volumePercent: null,
    playbackContext: null,
    playbackSourceNode: null,
    playbackGainNode: null,
    playbackDestinationNode: null,
    playbackStream: null,
    playbackSourceStream: null,
    rtt: null,
    relay: false,
    audioBytesReceived: 0,
    audioBytesSent: 0
  };

  peers.set(peerId, peer);

  pc.onicecandidate = event => {
    sendRoomCandidate(peerId, 'voice', null, event.candidate);
  };

  pc.ontrack = event => {
    if (event.track.kind !== 'audio') return;
    const inboundStream = event.streams?.[0] || new MediaStream([event.track]);
    peer.remoteMicStream = inboundStream;

    // Самый прямой и надёжный тракт Chromium для WebRTC-аудио:
    // remote MediaStreamTrack -> HTMLAudioElement -> Windows output.
    // Никакого AudioContext между входящим RTP и динамиками.
    const audio = ensureRemoteAudio(peer);
    audio.muted = deafened || participantIsServerMuted(peer.id);
    audio.defaultMuted = false;
    applyPeerVolume(peer.id);
    applyOutputDevice();
    resumeMediaElement(audio);

    const wake = () => {
      audio.muted = deafened || participantIsServerMuted(peer.id);
      applyPeerVolume(peer.id);
      resumeMediaElement(audio);
      renderRoom();
    };
    event.track.addEventListener('unmute', wake);
    event.track.addEventListener('ended', renderRoom);
    audio.addEventListener('loadedmetadata', wake, { once: true });
    audio.addEventListener('canplay', wake);
    audio.addEventListener('pause', () => {
      if (!deafened && event.track.readyState === 'live') resumeMediaElement(audio);
    });
    renderRoom();
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === 'connected') {
      startStats();
      const audio = ensureRemoteAudio(peer);
      audio.muted = deafened || participantIsServerMuted(peer.id);
      applyPeerVolume(peer.id);
      resumeMediaElement(audio);
      resumeMediaPlayback();
    }
    if (state === 'connected' && currentRoomMediaMode() === 'relay') enforceSelectedRelay(pc, `Голос · ${participantName(peerId)}`).catch(() => {});
    if (state === 'failed') toast(`Голосовая связь с ${participantName(peerId)} не установилась`, 'error');
    renderRoom();
  };

  return peer;
}

async function makeVoiceOffer(peerId) {
  const peer = await ensureVoicePeer(peerId);
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  sendSignal(peerId, 'offer', { channel: 'voice', description: peer.pc.localDescription });
}

async function handleSignalMessage({ from, type, data }) {
  if (!from || !type) return;
  const channel = data?.channel || 'voice';
  if (channel === 'screen') return handleScreenSignal(from, type, data || {});
  if (channel === 'camera') return handleCameraSignal(from, type, data || {});
  if (channel === 'media') return from === SFU_PEER_ID ? handleMediaSignal(type, data || {}) : undefined;
  return handleVoiceSignal(from, type, data || {});
}

async function handleVoiceSignal(from, type, data) {
  const peer = await ensureVoicePeer(from);
  if (type === 'offer') {
    await peer.pc.setRemoteDescription(data.description || data);
    await flushVoiceIce(peer);
    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    sendSignal(from, 'answer', { channel: 'voice', description: peer.pc.localDescription });
    return;
  }
  if (type === 'answer') {
    await peer.pc.setRemoteDescription(data.description || data);
    await flushVoiceIce(peer);
    return;
  }
  if (type === 'ice-candidate' && data.candidate) {
    if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
    else peer.pendingIce.push(data.candidate);
  }
}

async function flushVoiceIce(peer) {
  const candidates = peer.pendingIce.splice(0);
  for (const candidate of candidates) await peer.pc.addIceCandidate(candidate);
}

function screenKey(peerId, sessionId) {
  return `${peerId}:${sessionId}`;
}

function newScreenSessionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}

function normalizeScreenResolution(value) {
  return ['source', '720p', '1080p', '1440p', '2160p'].includes(String(value)) ? String(value) : 'source';
}

function screenResolutionSize(value = screenResolution) {
  return ({
    '720p': [1280, 720],
    '1080p': [1920, 1080],
    '1440p': [2560, 1440],
    '2160p': [3840, 2160]
  })[normalizeScreenResolution(value)] || null;
}

function buildScreenAudioConstraints() {
  // Electron grants a native Windows loopback source from the main process. Keep
  // PulseWire's own playback OUT of that mix, otherwise remote voices can come
  // back through the stream and create phasey / "noise suppression" sounding audio.
  // Electron 43.4+ correctly honours restrictOwnAudio with the loopback handler.
  return {
    suppressLocalAudioPlayback: false,
    restrictOwnAudio: true
  };
}


function sourceTypeFromId(sourceId) {
  return String(sourceId || '').startsWith('screen:') ? 'screen' : 'window';
}

function ensureProcessAudioIpc() {
  if (processAudioIpcBound || !window.desktopApi) return;
  processAudioIpcBound = true;
  window.desktopApi.onProcessAudioData?.(payload => {
    const sessionId = String(payload?.sessionId || '');
    const state = processAudioRendererSessions.get(sessionId);
    const raw = payload?.data;
    if (!state || !raw) return;
    try {
      const bytes = raw instanceof Uint8Array
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw);
      const usable = bytes.byteLength - (bytes.byteLength % 4);
      if (usable <= 0) return;
      const copy = new Uint8Array(usable);
      copy.set(bytes.subarray(0, usable));
      state.node.port.postMessage({ type:'pcm', buffer:copy.buffer }, [copy.buffer]);
    } catch (error) {
      console.warn('Process audio IPC chunk failed', error);
    }
  });
  window.desktopApi.onProcessAudioState?.(payload => {
    const sessionId = String(payload?.sessionId || '');
    const state = processAudioRendererSessions.get(sessionId);
    if (!state) return;
    if (payload?.phase === 'warning') {
      console.warn('Scoped audio warning', payload?.warning || payload);
    }
    if (payload?.phase === 'error') {
      state.failed = true;
      console.warn('Scoped audio helper failed', payload?.error || payload);
      const rawError = String(payload?.error || 'ошибка Windows Process Loopback');
      const friendly = rawError.includes('PW_SHARED_PROCESS_WINDOWS')
        ? 'у выбранного приложения несколько окон в одном процессе. Windows не умеет отделить их звук друг от друга'
        : rawError;
      if (screenStream && screenSystemAudioEnabled) {
        toast(currentScreenSourceType === 'window'
          ? `Звук выбранного окна остановился: ${friendly}`
          : `Системный звук остановился: ${friendly}`, 'error');
      }
    }
  });
}

async function createProcessAudioTrack(sourceId) {
  if (!window.desktopApi?.startProcessAudio) throw new Error('Process-audio API недоступен в этом клиенте');
  ensureProcessAudioIpc();
  const AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContextCtor) throw new Error('WebAudio недоступен');
  const context = new AudioContextCtor({ sampleRate:48000, latencyHint:'interactive' });
  let node = null;
  let destination = null;
  let sessionId = '';
  try {
    await context.audioWorklet.addModule('/process-audio-worklet.js');
    node = new AudioWorkletNode(context, 'pulsewire-process-audio', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit'
    });
    destination = context.createMediaStreamDestination();
    node.connect(destination);
    if (context.state === 'suspended') await context.resume().catch(() => {});

    const started = await window.desktopApi.startProcessAudio({ sourceId });
    if (!started?.ok || !started?.sessionId) throw new Error('Windows не вернула scoped-audio session');
    if (started?.warning) console.warn('Scoped audio capture warning', started.warning);
    sessionId = String(started.sessionId);
    processAudioRendererSessions.set(sessionId, { node, context, sourceId, failed:false });
    const track = destination.stream.getAudioTracks()[0];
    if (!track) throw new Error('Не удалось создать WebRTC-аудиотрек приложения');
    await prepareScreenAudioTrack(track);
    return {
      track,
      cleanup: async () => {
        processAudioRendererSessions.delete(sessionId);
        try { node?.port?.postMessage({ type:'reset' }); } catch {}
        try { node?.disconnect(); } catch {}
        try { await window.desktopApi?.stopProcessAudio?.(sessionId); } catch {}
        try { await context.close(); } catch {}
      }
    };
  } catch (error) {
    if (sessionId) {
      processAudioRendererSessions.delete(sessionId);
      try { await window.desktopApi?.stopProcessAudio?.(sessionId); } catch {}
    }
    try { node?.disconnect(); } catch {}
    try { await context.close(); } catch {}
    throw error;
  }
}

async function attachProcessAudioToStream(videoStream, sourceId) {
  const processAudio = await createProcessAudioTrack(sourceId);
  const combined = new MediaStream([
    ...videoStream.getVideoTracks(),
    processAudio.track
  ]);
  screenCaptureCleanup.set(combined, async () => {
    await processAudio.cleanup();
    videoStream.getTracks().forEach(track => { try { track.stop(); } catch {} });
  });
  return combined;
}

async function disposeScreenCaptureStream(stream) {
  if (!stream) return;
  const cleanup = screenCaptureCleanup.get(stream);
  if (cleanup) {
    screenCaptureCleanup.delete(stream);
    try { await cleanup(); } catch (error) { console.warn('Screen capture cleanup failed', error); }
  }
  stream.getTracks?.().forEach(track => { try { track.stop(); } catch {} });
}

async function prepareScreenAudioTrack(track) {
  if (!track) return;
  // No applyConstraints() here on purpose: system loopback must stay untouched.
  // WebRTC transport is tuned separately below.
  try { track.contentHint = 'music'; } catch {}
  track.enabled = true;
}

function buildScreenVideoConstraints(resolution = screenResolution, fps = screenFps) {
  // Capture at the source's native size and only cap the frame rate. Asking the
  // capturer for a smaller size (e.g. 1920x1080 on a 2560x1440 monitor) made
  // Chromium shrink the desktop into the old frame and pad the rest with black
  // (the picture sat in the top-left 75 % of the stream). The resolution choice
  // is applied by the GPU encoder instead - see screenScaleDownBy().
  void resolution;
  return { frameRate: { ideal: fps, max: fps } };
}

function screenScaleDownBy(track) {
  const size = screenResolutionSize(screenResolution);
  const settings = track?.getSettings?.() || {};
  if (!size || !settings.width || !settings.height) return 1;
  // Fit inside the chosen box (e.g. 1920x1080) keeping the source aspect ratio.
  const factor = Math.max(settings.width / size[0], settings.height / size[1]);
  return factor > 1.01 ? Math.round(factor * 1000) / 1000 : 1;
}

function screenContentHint() {
  // 'motion' lets the encoder spend bits on smooth movement (games, video);
  // 'detail' keeps text razor-sharp at the cost of frames.
  return screenPriority === 'resolution' ? 'detail' : 'motion';
}

function screenDegradationPreference() {
  // Measured on real hardware: capture and the GPU H.264 encoder easily do 2K60,
  // so dropped frames come from the network budget. Under a short budget the
  // encoder must give up either resolution or frames - the user picks which.
  return screenPriority === 'resolution' ? 'maintain-resolution' : 'maintain-framerate';
}

async function setScreenPriority(value) {
  screenPriority = value === 'resolution' ? 'resolution' : 'fps';
  localStorage.setItem('p2p-screen-priority', screenPriority);
  queuePersistClientSettings({ screenPriority });
  if (els.settingsScreenPrioritySelect) els.settingsScreenPrioritySelect.value = screenPriority;
  if (els.liveScreenPrioritySelect) els.liveScreenPrioritySelect.value = screenPriority;
  if (screenStream) await applyScreenCaptureQuality();
}

function h264ProfileRank(fmtp) {
  // Measured in PulseWire's WebView2: High (64xxxx) and Main (4dxxxx) go to the GPU
  // encoder (D3D12VideoEncodeAccelerator), Constrained Baseline (42e01f) silently
  // falls back to OpenH264 on the CPU. Prefer the profiles the GPU takes.
  const line = String(fmtp || '');
  if (!/packetization-mode=1/i.test(line)) return 9;
  const profile = (/profile-level-id=([0-9a-f]{2})/i.exec(line)?.[1] || '').toLowerCase();
  return { '64': 0, '4d': 1, '42': 2 }[profile] ?? 3;
}

function preferHardwareScreenCodecs(transceiver) {
  if (!transceiver?.setCodecPreferences || !globalThis.RTCRtpSender?.getCapabilities) return;
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    const codecs = Array.isArray(caps?.codecs) ? caps.codecs : [];
    if (!codecs.length) return;

    const media = codecs.filter(codec => /^video\/(h265|hevc|h264|vp9|av1|vp8)$/i.test(codec.mimeType || ''));
    const support = codecs.filter(codec => !media.includes(codec));
    const rank = codec => {
      const mime = String(codec.mimeType || '').toLowerCase();
      if (mime === 'video/av1' && screenCodec === 'av1') return -1;
      // H.265/H.264 use the Windows platform encoder when hardware support is
      // available. They are preferred for predictable bandwidth and much lower CPU
      // than throwing raw desktop frames at a software codec.
      if (mime === 'video/h265' || mime === 'video/hevc') return 0;
      if (mime === 'video/h264') return 1 + h264ProfileRank(codec.sdpFmtpLine) / 10;
      if (mime === 'video/vp9') return 3;
      if (mime === 'video/av1') return 4;
      if (mime === 'video/vp8') return 5;
      return 20;
    };
    media.sort((a, b) => rank(a) - rank(b));
    if (media.length) transceiver.setCodecPreferences([...media, ...support]);
  } catch (error) {
    console.warn('Screen codec preference failed', error);
  }
}

function persistScreenQuality() {
  localStorage.setItem('p2p-screen-resolution', screenResolution);
  localStorage.setItem('p2p-screen-fps', String(screenFps));
  localStorage.setItem('p2p-screen-bitrate', String(screenBitrateMbps));
}

function persistPickerScreenQuality() {
  screenResolution = normalizeScreenResolution(els.screenResolutionSelect?.value || screenResolution);
  screenFps = clampNumber(els.screenFpsSelect?.value, 60, 30, 60);
  screenBitrateMbps = clampNumber(els.screenBitrateSlider?.value, 12, 2, 40);
  persistScreenQuality();
  syncScreenQualityControls(false);
}

function syncScreenQualityControls(syncLive = true) {
  if (els.screenResolutionSelect) els.screenResolutionSelect.value = screenResolution;
  if (els.screenFpsSelect) els.screenFpsSelect.value = String(screenFps);
  if (els.screenBitrateSlider) els.screenBitrateSlider.value = String(screenBitrateMbps);
  if (els.screenBitrateValue) els.screenBitrateValue.textContent = `${screenBitrateMbps} Мбит/с`;
  if (!syncLive) return;
  if (els.liveScreenResolutionSelect) els.liveScreenResolutionSelect.value = screenResolution;
  if (els.liveScreenFpsSelect) els.liveScreenFpsSelect.value = String(screenFps);
  if (els.liveScreenBitrateSlider) els.liveScreenBitrateSlider.value = String(screenBitrateMbps);
  if (els.liveScreenBitrateValue) els.liveScreenBitrateValue.textContent = `${screenBitrateMbps} Мбит/с`;
}

async function tuneScreenSender(sender) {
  if (!sender?.track) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    if (sender.track.kind === 'video') {
      params.encodings[0].maxFramerate = screenFps;
      params.encodings[0].maxBitrate = screenBitrateMbps * 1_000_000;
      params.encodings[0].scaleResolutionDownBy = screenScaleDownBy(sender.track);
      // The old value was maintain-framerate, which explicitly allows WebRTC to
      // slash the resolution under congestion. That is the "quality jumps" the UI
      // was showing. Keep resolution stable and drop frames first instead.
      params.degradationPreference = screenDegradationPreference();
      if ('priority' in params.encodings[0]) params.encodings[0].priority = 'medium';
      if ('networkPriority' in params.encodings[0]) params.encodings[0].networkPriority = 'medium';
    } else if (sender.track.kind === 'audio') {
      sender.track.contentHint = 'music';
      params.encodings[0].maxBitrate = 256000;
      if ('priority' in params.encodings[0]) params.encodings[0].priority = 'high';
      if ('networkPriority' in params.encodings[0]) params.encodings[0].networkPriority = 'high';
    }
    try {
      await sender.setParameters(params);
    } catch (error) {
      if (params.degradationPreference === 'balanced') throw error;
      params.degradationPreference = 'balanced';
      await sender.setParameters(params);
    }
  } catch (error) {
    console.warn('Screen sender tuning failed', error);
  }
}

function tuneScreenAudioSdp(rawSdp) {
  let sdp = String(rawSdp || '');
  const opus = sdp.match(/^a=rtpmap:(\d+) opus\/48000\/2\r?$/mi);
  if (!opus) return sdp;
  const pt = opus[1];
  const fmtpRegex = new RegExp(`^a=fmtp:${pt} ([^\\r\\n]*)$`, 'mi');
  const extras = ['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=256000', 'maxplaybackrate=48000', 'sprop-maxcapturerate=48000', 'useinbandfec=1', 'usedtx=0', 'cbr=0', 'minptime=10'];
  if (fmtpRegex.test(sdp)) {
    sdp = sdp.replace(fmtpRegex, (_line, params) => {
      const existing = new Set(String(params).split(';').map(x => x.trim()).filter(Boolean).map(x => x.split('=')[0]));
      const merged = [String(params).trim(), ...extras.filter(x => !existing.has(x.split('=')[0]))].filter(Boolean).join(';');
      return `a=fmtp:${pt} ${merged}`;
    });
  } else {
    sdp = sdp.replace(new RegExp(`(^a=rtpmap:${pt} opus\\/48000\\/2\\r?$)`, 'mi'), `$1\r\na=fmtp:${pt} ${extras.join(';')}`);
  }
  return sdp;
}

async function applyScreenCaptureQuality() {
  const track = screenStream?.getVideoTracks?.()[0];
  if (!track) return false;
  try {
    await track.applyConstraints(buildScreenVideoConstraints());
  } catch (error) {
    console.warn('Live screen constraints were partially refused', error);
    toast('Источник не принял часть параметров качества', 'muted');
  }
  track.contentHint = screenContentHint();
  for (const state of outgoingScreens.values()) {
    for (const sender of state.pc.getSenders()) await tuneScreenSender(sender);
    // The host caps the streamer with REMB from the last offer: re-offer so a new
    // bitrate limit reaches it.
    if (state.sfu && state.pc.signalingState === 'stable') renegotiateOutgoingScreen(state).catch(error => console.warn('SFU re-offer failed', error));
  }
  updateActualScreenQuality();
  renderScreenGrid();
  return true;
}

function updateActualScreenQuality() {
  if (!els.actualScreenQuality) return;
  const settings = screenStream?.getVideoTracks?.()[0]?.getSettings?.();
  if (!settings) {
    els.actualScreenQuality.textContent = 'Трансляция сейчас не запущена.';
    return;
  }
  const size = settings.width && settings.height ? `${settings.width}×${settings.height}` : 'размер неизвестен';
  const fps = settings.frameRate ? `${Math.round(settings.frameRate)} FPS` : 'FPS неизвестен';
  els.actualScreenQuality.textContent = `Захват: ${size} · ${fps} · лимит ${screenBitrateMbps} Мбит/с`;
  const sender = [...outgoingScreens.values()].find(state => state.videoSender)?.videoSender;
  sender?.getStats?.().then(report => {
    let out = null;
    report.forEach(stat => { if (stat.type === 'outbound-rtp' && stat.kind === 'video') out = stat; });
    if (!out || !els.actualScreenQuality) return;
    const reason = { cpu: 'не хватает процессора', bandwidth: 'не хватает канала', none: 'нет', other: 'другое' }[out.qualityLimitationReason] || out.qualityLimitationReason || '—';
    const route = outgoingScreens.has(SFU_PEER_ID) ? 'через хост' : `напрямую (${outgoingScreens.size})`;
    els.actualScreenQuality.textContent = `Захват: ${size} · ${fps} · отправка: ${out.frameWidth || '?'}×${out.frameHeight || '?'} · ${Math.round(out.framesPerSecond || 0)} FPS · ${route} · кодер ${out.encoderImplementation || '—'} · ограничение: ${reason}`;
    if (/openh264|libvpx|libaom/i.test(out.encoderImplementation || '')) {
      els.actualScreenQuality.textContent += ' · ⚠ кодирует процессор, а не видеокарта: обнови драйвер видеокарты и закрой другие программы, которые пишут/стримят видео (OBS, ShadowPlay, Discord-стрим)';
    }
  }).catch(() => {});
}

function updateLiveScreenAudioHint() {
  if (!els.liveScreenAudioHint) return;
  const enabled = Boolean(els.liveShareSystemAudioToggle?.checked);
  if (!enabled) {
    els.liveScreenAudioHint.textContent = 'Звук трансляции не передаётся.';
    return;
  }
  els.liveScreenAudioHint.textContent = currentScreenSourceType === 'window'
    ? 'Окно: звук процесса выбранного окна. Если несколько окон делят один процесс, звук отключится вместо утечки соседнего окна.'
    : screenAudioApp === '__system__' ? 'Весь экран: весь звук системы, кроме PulseWire.' : screenAudioApp ? `Весь экран: только звук ${screenAudioApp}.` : 'Весь экран: звук приложений, без микрофона и голосов.';
}

function openLiveStreamSettings() {
  if (!screenStream) return toast('Сначала запусти трансляцию', 'muted');
  if (els.liveScreenPrioritySelect) els.liveScreenPrioritySelect.value = screenPriority;
  syncScreenQualityControls(true);
  if (els.liveShareSystemAudioToggle) els.liveShareSystemAudioToggle.checked = screenStream.getAudioTracks().length > 0;
  updateLiveScreenAudioHint();
  updateActualScreenQuality();
  showModal('streamSettingsModal');
}

async function applyLiveScreenSettings() {
  if (!screenStream) return toast('Трансляция уже остановлена', 'muted');
  screenResolution = normalizeScreenResolution(els.liveScreenResolutionSelect?.value || screenResolution);
  screenFps = clampNumber(els.liveScreenFpsSelect?.value, screenFps, 30, 60);
  screenBitrateMbps = clampNumber(els.liveScreenBitrateSlider?.value, screenBitrateMbps, 2, 40);
  persistScreenQuality();
  syncScreenQualityControls(true);
  let wantedAudio = Boolean(els.liveShareSystemAudioToggle?.checked);
  const hasAudio = screenStream.getAudioTracks().length > 0;
  if (window.desktopApi && currentScreenSourceId && wantedAudio !== hasAudio) {
    try {
      const changed = await replaceLiveScreenAudio(wantedAudio);
      if (!changed) throw new Error('Источник не поддерживает смену звука на лету');
    } catch (error) {
      console.warn('Live stream audio switch failed', error);
      // Keep the existing stream untouched and put the UI back to the real state.
      wantedAudio = screenStream?.getAudioTracks?.().length > 0;
      if (els.liveShareSystemAudioToggle) els.liveShareSystemAudioToggle.checked = wantedAudio;
      updateLiveScreenAudioHint();
      toast(`Не удалось ${wantedAudio ? 'изменить' : 'включить'} звук. Текущий стрим продолжает работать.`, 'error');
    }
  } else if (!window.desktopApi && wantedAudio !== hasAudio) {
    wantedAudio = hasAudio;
    if (els.liveShareSystemAudioToggle) els.liveShareSystemAudioToggle.checked = hasAudio;
    toast('Смена звука на лету доступна в desktop-клиенте PulseWire', 'error');
  }
  await applyScreenCaptureQuality();
  updateLiveScreenAudioHint();
  toast(`Стрим: ${screenResolution === 'source' ? 'источник' : screenResolution} · ${screenFps} FPS · ${screenBitrateMbps} Мбит/с · звук ${wantedAudio ? 'вкл.' : 'выкл.'}`);
}

function sfuRtcConfig(extra = {}) {
  // The SFU runs on the host we are already connected to: go straight to it.
  return { iceServers: [], iceTransportPolicy: 'all', bundlePolicy: 'max-bundle', ...extra };
}

function sfuActiveForStream() {
  return Boolean(config.sfu && localScreenSessionId && sfuFallbackSession !== localScreenSessionId);
}

function preferSfuScreenCodecs(transceiver) {
  // The host forwards packets as-is, so every viewer must decode the codec the
  // streamer picks. H.264 (hardware encode/decode everywhere) first, then VP8.
  if (!transceiver?.setCodecPreferences || !globalThis.RTCRtpSender?.getCapabilities) return;
  try {
    const codecs = RTCRtpSender.getCapabilities('video')?.codecs || [];
    const rank = codec => {
      const mime = String(codec.mimeType || '').toLowerCase();
      const fmtp = String(codec.sdpFmtpLine || '');
      if (mime === 'video/av1') return screenCodec === 'av1' ? -1 : 3;
      if (mime === 'video/h264') return h264ProfileRank(fmtp) / 10;
      if (mime === 'video/vp8') return 2;
      if (mime === 'video/vp9') return 4;
      if (/^video\/(rtx|red|ulpfec|flexfec)/.test(mime)) return 10;
      return 20;
    };
    const sorted = [...codecs].filter(codec => rank(codec) < 20).sort((a, b) => rank(a) - rank(b));
    if (sorted.length) transceiver.setCodecPreferences(sorted);
  } catch (error) {
    console.warn('SFU codec preference failed', error);
  }
}

// Nobody watching -> stop encoding and sending video (audio is tiny and keeps
// the connection warm). The host wakes us up before a new viewer subscribes, and
// the encoder resumes with a keyframe, so the first picture arrives right away.
async function applySfuVideoPause() {
  const sender = outgoingScreens.get(SFU_PEER_ID)?.videoSender;
  if (!sender) return;
  const active = sfuViewerCount !== 0;
  try {
    const params = sender.getParameters();
    if (!params.encodings?.length) return;
    if (params.encodings[0].active === active) return;
    params.encodings[0].active = active;
    await sender.setParameters(params);
  } catch (error) {
    console.warn('Pausing idle stream video failed', error);
  }
  renderRoom();
}

async function startSfuPublish() {
  if (!sfuActiveForStream()) return null;
  try {
    return await startOutgoingScreen(SFU_PEER_ID);
  } catch (error) {
    console.warn('SFU publish failed, falling back to peer-to-peer streams', error);
    fallbackFromSfu('не удалось подключиться к хосту');
    return null;
  }
}

function fallbackFromSfu(reason = '') {
  if (!localScreenSessionId || sfuFallbackSession === localScreenSessionId) return;
  sfuFallbackSession = localScreenSessionId;
  closeOutgoingScreen(SFU_PEER_ID, false);
  toast(`Трансляция через хост недоступна${reason ? ` (${reason})` : ''}. Перехожу на прямую раздачу.`, 'error');
}

async function startOutgoingScreen(peerId) {
  if (!screenStream || !localScreenSessionId) return null;
  // Screen transport is intentionally independent from the voice PeerConnection.
  // A viewer is allowed to watch as long as they are still a member of this room.
  // Requiring peers.has(peerId) made screen-subscribe silently disappear whenever
  // the voice transport was still being built or had just been rebuilt.
  const viaSfu = peerId === SFU_PEER_ID;
  if (!viaSfu && !participants.some(participant => participant.id === peerId)) {
    console.warn('Ignoring screen subscribe from non-room participant', peerId);
    return null;
  }
  const current = outgoingScreens.get(peerId);
  if (current?.sessionId === localScreenSessionId && current.pc.connectionState !== 'closed') return current;
  closeOutgoingScreen(peerId, false);

  const videoTrack = screenStream.getVideoTracks()[0] || null;
  if (!videoTrack || videoTrack.readyState !== 'live') throw new Error('Локальный видеотрек трансляции недоступен');
  const audioTrack = screenStream.getAudioTracks()[0] || null;
  if (audioTrack) await prepareScreenAudioTrack(audioTrack);

  const pc = new RTCPeerConnection(viaSfu ? sfuRtcConfig() : rtcRoomConfig({ bundlePolicy: 'max-bundle' }));
  const state = { peerId, sessionId: localScreenSessionId, pc, pendingIce: [], bytesSent: 0, videoSender: null, audioSender: null, sfu: viaSfu };
  outgoingScreens.set(peerId, state);

  // Do not bind the transceivers to the synthetic combined MediaStream. The process
  // audio track is produced by WebAudio while video comes from getDisplayMedia;
  // publishing the tracks independently is more robust and the receiver already
  // assembles them into its own MediaStream in ontrack.
  const videoTx = pc.addTransceiver(videoTrack, { direction: 'sendonly' });
  state.videoSender = videoTx.sender;
  if (viaSfu) preferSfuScreenCodecs(videoTx);
  else preferHardwareScreenCodecs(videoTx);
  await tuneScreenSender(videoTx.sender);

  if (audioTrack && audioTrack.readyState === 'live') {
    const audioTx = pc.addTransceiver(audioTrack, { direction: 'sendonly' });
    state.audioSender = audioTx.sender;
    await tuneScreenSender(audioTx.sender);
  }

  pc.onicecandidate = event => {
    sendRoomCandidate(peerId, 'screen', state.sessionId, event.candidate, { sfu: viaSfu });
  };
  pc.onconnectionstatechange = () => {
    if (viaSfu) {
      if (pc.connectionState === 'failed') fallbackFromSfu('соединение с хостом оборвалось');
      renderRoom();
      return;
    }
    if (pc.connectionState === 'connected' && currentRoomMediaMode() === 'relay') enforceSelectedRelay(pc, `Экран · ${participantName(peerId)}`).catch(() => {});
    if (pc.connectionState === 'failed') toast(`Экран не дошёл до ${participantName(peerId)}`, 'error');
    renderRoom();
  };

  const offer = await pc.createOffer();
  const tunedOffer = { type: offer.type, sdp: tuneScreenAudioSdp(offer.sdp) };
  await pc.setLocalDescription(tunedOffer);
  sendSignal(peerId, 'offer', {
    channel: 'screen', sessionId: state.sessionId, description: pc.localDescription,
    ...(viaSfu ? { maxBitrateKbps: screenBitrateMbps * 1000 } : {})
  });
  return state;
}

function ensureIncomingScreen(peerId, sessionId, { sfu = false } = {}) {
  const key = screenKey(peerId, sessionId);
  if (incomingScreens.has(key)) {
    const existing = incomingScreens.get(key);
    // The host took over a stream that started peer-to-peer: rebuild for the SFU.
    if (!sfu || existing.sfu) return existing;
    closeIncomingScreen(peerId, sessionId);
  }

  // Для входящего screen-share НЕ создаём локальные transceiver заранее.
  // Они создадутся строго из remote SDP, поэтому видео/системный звук сохраняют свои роли.
  const pc = new RTCPeerConnection(sfu ? sfuRtcConfig() : rtcRoomConfig({ bundlePolicy: 'max-bundle' }));
  const state = {
    peerId, sessionId, pc, remoteStream: new MediaStream(), pendingIce: [],
    videoReady: false, bytesReceived: 0, sfu, createdAt: Date.now()
  };
  incomingScreens.set(key, state);

  pc.onicecandidate = event => {
    sendRoomCandidate(peerId, 'screen', sessionId, event.candidate, { sfu });
  };
  pc.ontrack = event => {
    applyStreamBuffer(event.receiver);
    const tracks = event.streams?.[0]?.getTracks?.() || [event.track];
    for (const track of tracks) addTrackOnce(state.remoteStream, track);
    if (event.track.kind === 'video') {
      const markReady = () => { state.videoReady = true; renderRoom(); };
      if (!event.track.muted) markReady();
      event.track.addEventListener('unmute', markReady);
      event.track.addEventListener('mute', renderRoom);
      event.track.addEventListener('ended', renderRoom);
    }
    resumeMediaPlayback();
    renderRoom();
  };
  pc.onconnectionstatechange = () => {
    if (!sfu && pc.connectionState === 'connected' && currentRoomMediaMode() === 'relay') enforceSelectedRelay(pc, `Входящий экран · ${participantName(peerId)}`).catch(() => {});
    if (['failed', 'closed'].includes(pc.connectionState)) renderRoom();
  };
  return state;
}

async function handleScreenSignal(from, type, data) {
  const sessionId = String(data.sessionId || '');

  if (from === SFU_PEER_ID && type === 'screen-viewers') {
    if (sessionId === localScreenSessionId) {
      sfuViewerCount = Math.max(0, Number(data.count) || 0);
      await applySfuVideoPause();
    }
    return;
  }

  if (from === SFU_PEER_ID && type === 'screen-stop') {
    if (sessionId === localScreenSessionId) fallbackFromSfu(String(data.sfuError || ''));
    return;
  }

  if (type === 'screen-subscribe') {
    if (!screenStream || !localScreenSessionId) return;
    // Normally the host answers subscribes for SFU streams. If one still reaches
    // us (publication not ready yet / lost), serve that viewer directly instead
    // of leaving them on "connecting" forever.
    try {
      // Idempotent: repeated subscribe requests reuse the current session instead
      // of tearing down a connection that may already be halfway through ICE.
      await startOutgoingScreen(from);
    } catch (error) {
      console.error('Outgoing screen subscription failed', from, error);
      closeOutgoingScreen(from, false);
      sendSignal(from, 'screen-stop', { channel:'screen', sessionId:localScreenSessionId });
    }
    return;
  }

  if (type === 'screen-unsubscribe') {
    closeOutgoingScreen(from, false);
    return;
  }

  if (!sessionId) return;

  if (type === 'screen-stop') {
    clearScreenSubscribeRetry(from);
    closeIncomingScreen(from, sessionId);
    ignoredScreenPeers.delete(from);
    if (focusedScreenPeerId === from) focusedScreenPeerId = null;
    if (fullscreenScreenPeerId === from) await exitStreamFullscreen();
    return;
  }

  if (type === 'offer') {
    clearScreenSubscribeRetry(from);
    if (ignoredScreenPeers.has(from)) {
      sendSignal(from, 'screen-unsubscribe', { channel: 'screen', sessionId });
      return;
    }
    // A new session from this streamer replaces whatever we still hold from a
    // previous one (a restart whose screen-stop got lost left a frozen tile).
    for (const other of [...incomingScreens.values()]) {
      if (other.peerId === from && other.sessionId !== sessionId) closeIncomingScreen(from, other.sessionId);
    }
    const state = ensureIncomingScreen(from, sessionId, { sfu: data.sfu === true });
    await state.pc.setRemoteDescription(data.description);
    await flushScreenIce(state);
    const answer = await state.pc.createAnswer();
    const tunedAnswer = { type: answer.type, sdp: tuneScreenAudioSdp(answer.sdp) };
    await state.pc.setLocalDescription(tunedAnswer);
    sendSignal(from, 'answer', { channel: 'screen', sessionId, description: state.pc.localDescription });
    return;
  }

  if (type === 'answer') {
    const state = outgoingScreens.get(from);
    if (!state || state.sessionId !== sessionId) return;
    await state.pc.setRemoteDescription(data.description);
    await flushScreenIce(state);
    for (const sender of state.pc.getSenders()) await tuneScreenSender(sender);
    return;
  }

  if (type === 'ice-candidate' && data.candidate) {
    const outgoing = outgoingScreens.get(from);
    if (outgoing?.sessionId === sessionId) {
      if (outgoing.pc.remoteDescription) await outgoing.pc.addIceCandidate(data.candidate);
      else outgoing.pendingIce.push(data.candidate);
      return;
    }
    if (ignoredScreenPeers.has(from)) return;
    const incoming = ensureIncomingScreen(from, sessionId, { sfu: data.sfu === true });
    if (incoming.pc.remoteDescription) await incoming.pc.addIceCandidate(data.candidate);
    else incoming.pendingIce.push(data.candidate);
  }
}

async function flushScreenIce(state) {
  const candidates = state.pendingIce.splice(0);
  for (const candidate of candidates) await state.pc.addIceCandidate(candidate);
}

function streamBufferLabel() {
  return streamBufferMs ? `${streamBufferMs} мс` : 'минимум';
}

function applyStreamBuffer(receiver) {
  if (!receiver) return;
  try {
    // jitterBufferTarget (ms) is the standard knob; playoutDelayHint (s) is the older Chromium one.
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = streamBufferMs || null;
    else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = streamBufferMs / 1000;
  } catch (error) {
    console.warn('Stream buffer not applied', error);
  }
}

function applyStreamBufferToAll() {
  for (const state of incomingScreens.values()) {
    for (const receiver of state.pc.getReceivers()) applyStreamBuffer(receiver);
  }
}

const STREAM_PRESETS = {
  '1080p60': { resolution: '1080p', fps: 60, bitrate: 12, label: '1080p · 60 FPS · 12 Мбит/с' },
  '1440p60': { resolution: '1440p', fps: 60, bitrate: 20, label: '2K · 60 FPS · 20 Мбит/с' }
};

async function applyStreamPreset(name) {
  const preset = STREAM_PRESETS[name];
  if (!preset) return;
  screenResolution = preset.resolution;
  screenFps = preset.fps;
  screenBitrateMbps = preset.bitrate;
  persistScreenQuality();
  queuePersistClientSettings({ screenResolution, screenFps, screenBitrateMbps });
  syncScreenQualityControls(true);
  if (els.settingsScreenResolutionSelect) els.settingsScreenResolutionSelect.value = screenResolution;
  if (els.settingsScreenFpsSelect) els.settingsScreenFpsSelect.value = String(screenFps);
  if (els.settingsScreenBitrateSlider) els.settingsScreenBitrateSlider.value = String(screenBitrateMbps);
  if (els.settingsScreenBitrateValue) els.settingsScreenBitrateValue.textContent = `${screenBitrateMbps} Мбит/с`;
  if (screenStream) await applyScreenCaptureQuality();
  toast(`Трансляция: ${preset.label}${screenStream ? ' — применено на лету' : ''}`);
}

async function refreshAudioApps(announce = false) {
  if (!els.screenAudioAppSelect || !window.desktopApi?.getAudioApps) return;
  let list = { apps: [], mixers: [] };
  try { list = await window.desktopApi.getAudioApps(); } catch (error) { console.warn('Audio apps unavailable', error); }
  const names = [...new Set((list.apps || []).map(app => String(app.name)))].sort((a, b) => a.localeCompare(b));
  if (screenAudioApp && screenAudioApp !== '__system__' && !names.some(name => name.toLowerCase() === screenAudioApp.toLowerCase())) names.unshift(screenAudioApp);
  els.screenAudioAppSelect.innerHTML = '<option value="">Звук приложений — без микрофона и голосов (рекомендуется)</option><option value="__system__">Весь звук системы, кроме PulseWire</option>'
    + names.map(name => `<option value="${escapeHtml(name)}">Только ${escapeHtml(name)}</option>`).join('');
  els.screenAudioAppSelect.value = screenAudioApp;
  const mixer = (list.mixers || [])[0] || (/voicemeeter|cable|sonar/i.test(els.speakerSelect?.selectedOptions?.[0]?.textContent || '') ? 'виртуальное устройство' : '');
  if (els.screenAudioAppHint) {
    const risky = Boolean(mixer && screenAudioApp === '__system__');
    els.screenAudioAppHint.textContent = risky
      ? `Найден ${mixer}: при «весь звук системы» зрители услышат твой микрофон и сами себя. Лучше «Звук приложений».`
      : '«Звук приложений» берёт звук игр, браузера и т.п. по отдельности и не трогает VB-Cable, Voicemeeter, Discord и твой микрофон.';
    els.screenAudioAppHint.classList.toggle('warn', risky);
  }
  if (announce) toast(`Найдено приложений со звуком: ${names.length}`, 'muted');
}

function getIncomingScreen(peerId) {
  const candidates = [...incomingScreens.values()]
    .filter(state => state.peerId === peerId && !['closed', 'failed'].includes(state.pc.connectionState))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return candidates[0] || null;
}

function sendSignal(target, type, data) {
  if (socket?.connected) socket.emit('signal', { target, type, data });
}

function addTrackOnce(stream, track) {
  if (!stream.getTracks().some(existing => existing.id === track.id)) stream.addTrack(track);
}

function ensureRemoteAudio(peer) {
  if (peer.audioElement) {
    peer.audioElement.autoplay = true;
    peer.audioElement.muted = deafened || participantIsServerMuted(peer.id);
    peer.audioElement.defaultMuted = false;
    applyPeerVolume(peer.id);
    resumeMediaElement(peer.audioElement);
    return peer.audioElement;
  }

  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.preload = 'auto';
  audio.controls = false;
  audio.muted = deafened || participantIsServerMuted(peer.id);
  audio.defaultMuted = false;
  audio.className = 'remote-audio';
  audio.dataset.peerId = peer.id;
  audio.srcObject = peer.remoteMicStream;
  audio.style.position = 'fixed';
  audio.style.width = '1px';
  audio.style.height = '1px';
  audio.style.opacity = '0.001';
  audio.style.pointerEvents = 'none';
  audio.style.left = '-10px';
  audio.style.bottom = '-10px';
  document.body.appendChild(audio);
  peer.audioElement = audio;

  audio.addEventListener('error', () => console.error('Remote audio element error', peer.id, audio.error));
  audio.addEventListener('stalled', () => console.warn('Remote audio stalled', peer.id));
  audio.addEventListener('canplay', () => resumeMediaElement(audio));
  audio.addEventListener('playing', () => renderRoom());

  applyPeerVolume(peer.id);
  applyOutputDevice();
  resumeMediaElement(audio);
  return audio;
}

function resumeMediaElement(media) {
  if (!media) return;
  const promise = media.play?.();
  if (promise?.catch) promise.catch(error => console.warn('Media playback blocked', error));
}

function resumeMediaPlayback() {
  if (micPipeline?.context?.state === 'suspended') micPipeline.context.resume().catch(() => {});
  document.querySelectorAll('.remote-audio, .remote-screen-video').forEach(resumeMediaElement);
}

function closeOutgoingScreen(peerId, notify = false) {
  const state = outgoingScreens.get(peerId);
  if (!state) return;
  outgoingScreens.delete(peerId);
  if (notify) sendSignal(peerId, 'screen-stop', { channel: 'screen', sessionId: state.sessionId });
  state.pc.onicecandidate = null;
  state.pc.onconnectionstatechange = null;
  state.pc.close();
}

function closeIncomingScreen(peerId, sessionId = null) {
  for (const [key, state] of [...incomingScreens.entries()]) {
    if (state.peerId !== peerId || (sessionId && state.sessionId !== sessionId)) continue;
    incomingScreens.delete(key);
    state.pc.onicecandidate = null;
    state.pc.ontrack = null;
    state.pc.onconnectionstatechange = null;
    state.pc.close();
  }
  renderRoom();
}

function clearScreenSubscribeRetry(peerId) {
  const state = screenSubscribeRetries.get(peerId);
  if (!state) return;
  screenSubscribeRetries.delete(peerId);
  for (const timer of state.timers || []) clearTimeout(timer);
}

function requestScreenSubscription(peerId) {
  if (!peerId || peerId === socket?.id || ignoredScreenPeers.has(peerId)) return;
  const participant = participants.find(item => item.id === peerId);
  if (!participant?.screenSharing) return;
  sendSignal(peerId, 'screen-subscribe', { channel:'screen' });
}

function scheduleScreenSubscribeRetry(peerId) {
  clearScreenSubscribeRetry(peerId);
  const state = { timers:[] };
  screenSubscribeRetries.set(peerId, state);
  requestScreenSubscription(peerId);
  for (const delay of [1200, 3200, 6500, 11000]) {
    state.timers.push(setTimeout(() => {
      if (ignoredScreenPeers.has(peerId)) return clearScreenSubscribeRetry(peerId);
      const incoming = getIncomingScreen(peerId);
      if (incoming?.pc?.remoteDescription || incoming?.videoReady) return clearScreenSubscribeRetry(peerId);
      requestScreenSubscription(peerId);
    }, delay));
  }
  state.timers.push(setTimeout(() => clearScreenSubscribeRetry(peerId), 14000));
}

async function stopWatchingStream(peerId) {
  if (!peerId || peerId === socket?.id) return;
  clearScreenSubscribeRetry(peerId);
  ignoredScreenPeers.add(peerId);
  watchedScreenPeers.delete(peerId);
  closeIncomingScreen(peerId);
  sendSignal(peerId, 'screen-unsubscribe', { channel: 'screen' });
  if (focusedScreenPeerId === peerId) focusedScreenPeerId = null;
  if (fullscreenScreenPeerId === peerId) await exitStreamFullscreen();
  renderRoom();
  toast(`Перестали смотреть стрим ${participantName(peerId)}`, 'muted');
}

function resumeWatchingStream(peerId) {
  if (!peerId || peerId === socket?.id) return;
  ignoredScreenPeers.delete(peerId);
  watchedScreenPeers.add(peerId);
  scheduleScreenSubscribeRetry(peerId);
  renderRoom();
  toast(`Подключаем стрим ${participantName(peerId)}…`, 'muted');
}

async function enterStreamFullscreen(peerId) {
  if (!peerId) return;
  fullscreenScreenPeerId = peerId;
  document.body.classList.add('stream-fullscreen-mode');
  renderScreenGrid();
  if (window.desktopApi?.setWindowFullscreen) {
    const result = await window.desktopApi.setWindowFullscreen(true);
    if (!result?.ok) throw new Error('Electron не переключил окно в fullscreen');
    return;
  }
  if (!document.fullscreenElement && document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
}

async function exitStreamFullscreen() {
  fullscreenScreenPeerId = null;
  document.body.classList.remove('stream-fullscreen-mode');
  renderScreenGrid();
  if (window.desktopApi?.setWindowFullscreen) {
    await window.desktopApi.setWindowFullscreen(false);
    return;
  }
  if (document.fullscreenElement) await document.exitFullscreen();
}

function closePeer(peerId) {
  const peer = peers.get(peerId);
  if (peer) {
    if (!peer.sfu) {
      // A host-routed peer shares the one media connection: never close it here.
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.close();
    }
    destroyPeerBoostPipeline(peer);
    peer.audioElement?.remove();
    peers.delete(peerId);
  }
  closeOutgoingScreen(peerId, false);
  closeIncomingScreen(peerId);
  closeCameraOut(peerId);
  closeCameraIn(peerId);
  renderRoom();
}

function closeAllPeers() {
  stopMediaSfu(Boolean(socket?.connected));
  [...new Set([...peers.keys(), ...outgoingScreens.keys(), ...[...incomingScreens.values()].map(x => x.peerId), ...cameraOut.keys(), ...cameraIn.keys()])].forEach(closePeer);
}


function participantIsServerMuted(peerId) {
  return Boolean(participants.find(participant => participant.id === peerId)?.serverMuted);
}

async function applyServerMuteEnforcement() {
  const track = localMicStream?.getAudioTracks?.()[0] || null;
  if (track) track.enabled = !muted && !serverMuted;

  // Server mute is enforced twice in the official client:
  // 1) sender detaches the microphone track entirely;
  // 2) every receiver locally silences participants marked serverMuted.
  // That prevents a normal UI action or mic-pipeline rebuild from bypassing moderation.
  await Promise.all([...peers.values()].map(async peer => {
    if (!peer?.micSender) return;
    const wantedTrack = serverMuted ? null : track;
    if (peer.micSender.track === wantedTrack) return;
    try { await peer.micSender.replaceTrack(wantedTrack); }
    catch (error) { console.warn('Failed to enforce server mute on sender', peer.id, error); }
  }));
  if (mediaSfu?.micSender) {
    const wanted = serverMuted ? null : track;
    if (mediaSfu.micSender.track !== wanted) await mediaSfu.micSender.replaceTrack(wanted).catch(() => {});
  }
  applyOutputLevels();
  renderControls();
}

let mutedBeforeDeafen = false;
function setMicMuted(value) {
  muted = Boolean(value);
  const track = localMicStream?.getAudioTracks()[0];
  if (track) track.enabled = !muted && !serverMuted;
  if (muted && speaking) setSpeaking(false);
}

function toggleMute() {
  if (serverMuted) return toast('Микрофон заблокирован администратором', 'error');
  const track = localMicStream?.getAudioTracks()[0];
  if (!track) return;
  // Turning the mic on while deafened also brings the sound back.
  if (deafened && muted) { deafened = false; applyDeafenState(); }
  muted = !muted;
  track.enabled = !muted && !serverMuted;
  if (!muted && serverMuted) toast('Микрофон заблокирован администратором', 'error');
  if (muted && speaking) setSpeaking(false);
  playControlSound(muted ? 'mic-off' : 'mic-on');
  emitPresence();
  renderRoom();
}

function toggleDeafen() {
  deafened = !deafened;
  // Deafen = no sound AND no mic; undeafen restores the mic as it was.
  if (deafened) { mutedBeforeDeafen = muted; setMicMuted(true); }
  else setMicMuted(mutedBeforeDeafen);
  applyDeafenState();
  playControlSound(deafened ? 'deafen-on' : 'deafen-off');
  emitPresence();
  renderRoom();
}

function applyDeafenState() {
  document.querySelectorAll('.remote-audio, .remote-screen-video').forEach(media => {
    media.muted = deafened;
  });
  applyOutputLevels();
}

// 3.1: one picker only. WebView2 always shows its own system picker for
// getDisplayMedia and gives the app no way to preselect a source, so PulseWire no
// longer shows a second (in-app) list. After the user picks in the system dialog,
// the captured track tells us whether it is a monitor or a window, and the scoped
// WASAPI audio follows that choice automatically.
async function openScreenPicker(mode = 'start') {
  screenPickerMode = screenStream && mode === 'start' ? 'switch' : mode;
  if (!window.desktopApi) return false;
  await startSystemPickerShare(screenPickerMode === 'switch');
  return true;
}

async function toggleScreenShare() {
  if (screenStream) return stopScreenShare();
  if (window.desktopApi) return openScreenPicker('start');
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: buildScreenAudioConstraints(), systemAudio: 'include' });
    await activateScreenStream(stream);
  } catch (error) {
    console.warn('Screen share cancelled or unavailable', error);
  }
}

async function captureDesktopVideo() {
  return navigator.mediaDevices.getDisplayMedia({
    video: buildScreenVideoConstraints(),
    audio: false,
    systemAudio: 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'exclude'
  });
}

// Map the captured track to a PulseWire source id: `screen:0:0` (system audio
// except PulseWire) or `window:<hwnd>:0` (that window's process only).
async function resolveCapturedSourceId(track) {
  const settings = track?.getSettings?.() || {};
  const label = String(track?.label || '').trim();
  const direct = label.match(/^(window|screen):(-?\d+):(\d+)$/);
  if (direct) return direct[1] === 'window' ? `window:${direct[2]}:0` : 'screen:0:0';
  if (settings.displaySurface === 'monitor') return 'screen:0:0';
  if (settings.displaySurface === 'window' || settings.displaySurface === 'application') {
    try {
      const sources = (await window.desktopApi.getScreenSources()) || [];
      const windows = sources.filter(source => String(source.id || '').startsWith('window:'));
      const norm = value => String(value || '').trim().toLowerCase();
      const wanted = norm(label);
      const hit = windows.find(source => norm(source.name) === wanted)
        || (wanted ? windows.find(source => norm(source.name).includes(wanted) || wanted.includes(norm(source.name))) : null);
      if (hit) return hit.id;
    } catch (error) {
      console.warn('Window list unavailable for audio matching', error);
    }
    return '';
  }
  return 'screen:0:0';
}

async function attachScreenAudio(videoStream, sourceId, withAudio) {
  const sourceType = sourceTypeFromId(sourceId) || 'window';
  const mode = sourceType === 'screen' ? 'system-exclude-pulsewire' : 'process';
  if (!withAudio) {
    screenCaptureAudioMeta.set(videoStream, { requested:false, active:false, mode, error:'' });
    return videoStream;
  }
  if (!sourceId) {
    screenCaptureAudioMeta.set(videoStream, { requested:true, active:false, mode, error:'не удалось определить процесс выбранного окна' });
    return videoStream;
  }
  // Whole screen + an app picked in settings: take only that app's sound. With
  // Voicemeeter / Sonar / a virtual cable "everything except PulseWire" also
  // grabs the mixer re-playing the call, so viewers would hear themselves.
  if (sourceType === 'screen' && !screenAudioApp) {
    // Default: every app's own sound, skipping the mic / call that VB-Cable,
    // Voicemeeter or Sonar re-play (that was the "viewers hear themselves" echo).
    sourceId = 'apps:';
  } else if (sourceType === 'screen' && screenAudioApp === '__system__') {
    // Old mode on request: all system sound except PulseWire.
  } else if (sourceType === 'screen' && screenAudioApp && window.desktopApi?.getAudioApps) {
    try {
      const list = await window.desktopApi.getAudioApps();
      const app = (list?.apps || []).find(item => String(item.name).toLowerCase() === screenAudioApp.toLowerCase());
      if (!app) {
        screenCaptureAudioMeta.set(videoStream, { requested:true, active:false, mode:'app', error:`${screenAudioApp} сейчас не воспроизводит звук` });
        return videoStream;
      }
      sourceId = app.id;
    } catch (error) {
      console.warn('Audio app lookup failed', error);
    }
  }
  try {
    const combined = await attachProcessAudioToStream(videoStream, sourceId);
    screenCaptureAudioMeta.set(combined, { requested:true, active:true, mode, error:'' });
    return combined;
  } catch (error) {
    const raw = String(error?.message || error || 'Windows scoped audio error').trim();
    const detail = raw.includes('PW_SHARED_PROCESS_WINDOWS')
      ? 'У приложения несколько окон в одном процессе. Windows не умеет отделить звук одного такого окна от другого.'
      : raw;
    // Never fall back to global loopback for a window: better no audio than leaking other apps.
    screenCaptureAudioMeta.set(videoStream, { requested:true, active:false, mode, error:detail });
    return videoStream;
  }
}

function screenAudioMeta(stream, requested = false) {
  const meta = stream ? screenCaptureAudioMeta.get(stream) : null;
  if (meta) return meta;
  return {
    requested:Boolean(requested),
    active:Boolean(requested && stream?.getAudioTracks?.().length),
    mode:'unknown',
    error:''
  };
}

// The streamer's speaker button / menu item: mute is instant (the audio track
// sends silence), turning it on when the stream has no audio starts capture.
async function toggleOwnStreamAudio(force = null) {
  if (!screenStream) return;
  const tracks = screenStream.getAudioTracks();
  if (!tracks.length) {
    if (force === false) return;
    try {
      const ok = await replaceLiveScreenAudio(true);
      if (!ok) throw new Error('не поддерживается');
      const got = Boolean(screenStream?.getAudioTracks().length);
      toast(got ? 'Звук трансляции включён' : 'Звук не удалось захватить', got ? 'default' : 'error');
    } catch (error) { toast(`Звук не включился: ${error.message}`, 'error'); }
    renderScreenGrid();
    return;
  }
  const enable = force === null ? !tracks.some(track => track.enabled) : Boolean(force);
  tracks.forEach(track => { track.enabled = enable; });
  toast(enable ? 'Зрители снова слышат звук трансляции' : 'Звук трансляции выключен для зрителей', 'muted');
  renderScreenGrid();
}

async function replaceLiveScreenAudio(enabled) {
  if (!screenStream || !window.desktopApi) return false;
  const currentVideo = screenStream.getVideoTracks()[0];
  if (!currentVideo) return false;
  if (enabled && !currentScreenSourceId) throw new Error('Источник звука для этого окна не найден');
  // Clone keeps the same capture alive while the old stream (and its audio) is disposed.
  const videoOnly = new MediaStream([currentVideo.clone()]);
  const next = await attachScreenAudio(videoOnly, currentScreenSourceId, enabled);
  const audioMeta = screenAudioMeta(next, enabled);
  await switchScreenStream(next, { silent:true });
  screenSystemAudioEnabled = Boolean(enabled && audioMeta.active);
  localStorage.setItem('p2p-screen-system-audio', screenSystemAudioEnabled ? '1' : '0');
  queuePersistClientSettings({ screenSystemAudio: screenSystemAudioEnabled });
  if (els.shareSystemAudioToggle) els.shareSystemAudioToggle.checked = screenSystemAudioEnabled;
  if (enabled && !audioMeta.active && audioMeta.error) {
    toast(`Видео продолжает передаваться без звука: ${audioMeta.error}`, 'error');
  }
  return true;
}

async function startSystemPickerShare(switching = false) {
  let videoStream = null;
  try {
    videoStream = await captureDesktopVideo();
  } catch (error) {
    const name = String(error?.name || '');
    if (name !== 'NotAllowedError' && name !== 'AbortError') {
      toast(`Демонстрация не запустилась. ${String(error?.message || '')}`.trim(), 'error');
    }
    return false;
  }
  try {
    const track = videoStream.getVideoTracks()[0];
    const sourceId = await resolveCapturedSourceId(track);
    const withAudio = Boolean(screenSystemAudioEnabled);
    const stream = await attachScreenAudio(videoStream, sourceId, withAudio);
    const audioMeta = screenAudioMeta(stream, withAudio);
    if (switching && screenStream) await switchScreenStream(stream);
    else await activateScreenStream(stream);
    currentScreenSourceId = sourceId;
    currentScreenSourceType = sourceTypeFromId(sourceId) || (track?.getSettings?.().displaySurface === 'monitor' ? 'screen' : 'window');
    if (withAudio && !audioMeta.active && audioMeta.error) {
      toast(`Трансляция идёт без звука: ${audioMeta.error}`, 'error');
    }
    return true;
  } catch (error) {
    console.warn('Desktop share failed', error);
    await disposeScreenCaptureStream(videoStream);
    const detail = String(error?.message || '').trim();
    toast(screenStream
      ? `Не удалось сменить источник. Старый стрим продолжает работать.${detail ? ` ${detail}` : ''}`
      : `Демонстрация не запустилась.${detail ? ` ${detail}` : ''}`, 'error');
    return false;
  }
}

async function activateScreenStream(stream) {
  if (screenStream) await stopScreenShare();
  // Starting a stream must never force the sender to watch their own preview.
  ownStreamPreviewEnabled = false;
  if (els.ownStreamPreviewToggle) els.ownStreamPreviewToggle.checked = false;
  screenStream = stream;
  localScreenSessionId = newScreenSessionId();
  const videoTrack = screenStream.getVideoTracks()[0] || null;
  if (!videoTrack) {
    await disposeScreenCaptureStream(screenStream);
    screenStream = null;
    localScreenSessionId = null;
    currentScreenSourceId = '';
    currentScreenSourceType = '';
    return toast('В демонстрации нет видеотрека', 'error');
  }
  try {
    await videoTrack.applyConstraints(buildScreenVideoConstraints());
  } catch (error) {
    console.warn('Capture device refused some requested screen constraints', error);
  }
  videoTrack.contentHint = screenContentHint();
  for (const audioTrack of screenStream.getAudioTracks()) await prepareScreenAudioTrack(audioTrack);
  videoTrack.addEventListener('ended', () => {
    if (screenStream?.getVideoTracks?.()[0] === videoTrack) stopScreenShare().catch(() => {});
  }, { once: true });

  // Локальный preview рисуем сразу, а screen PeerConnection создаём отдельно для каждого peer.
  playControlSound('stream-start');
  renderRoom();
  // Host SFU: one upload to the host, the host serves every viewer.
  await startSfuPublish();
  emitPresence({ screenSharing: true });
  renderRoom();
}

async function renegotiateOutgoingScreen(state) {
  if (!state?.pc || state.pc.signalingState === 'closed') return;
  const offer = await state.pc.createOffer();
  const tunedOffer = { type: offer.type, sdp: tuneScreenAudioSdp(offer.sdp) };
  await state.pc.setLocalDescription(tunedOffer);
  sendSignal(state.peerId, 'offer', {
    channel: 'screen', sessionId: state.sessionId, description: state.pc.localDescription,
    ...(state.sfu ? { maxBitrateKbps: screenBitrateMbps * 1000 } : {})
  });
}

async function switchScreenStream(nextStream, { silent = false } = {}) {
  const nextVideo = nextStream?.getVideoTracks?.()[0] || null;
  if (!nextVideo) {
    await disposeScreenCaptureStream(nextStream);
    throw new Error('Новый источник не содержит видео');
  }
  try { await nextVideo.applyConstraints(buildScreenVideoConstraints()); } catch (error) { console.warn('New source constraints partially refused', error); }
  nextVideo.contentHint = screenContentHint();
  const nextAudio = nextStream.getAudioTracks()[0] || null;
  if (nextAudio) await prepareScreenAudioTrack(nextAudio);

  const previousStream = screenStream;
  screenStream = nextStream;
  nextVideo.addEventListener('ended', () => {
    if (screenStream?.getVideoTracks?.()[0] === nextVideo) stopScreenShare().catch(() => {});
  }, { once: true });

  const operations = [];
  for (const state of outgoingScreens.values()) {
    operations.push((async () => {
      let renegotiate = false;
      if (state.videoSender) {
        await state.videoSender.replaceTrack(nextVideo);
        await tuneScreenSender(state.videoSender);
      } else {
        const tx = state.pc.addTransceiver(nextVideo, { direction: 'sendonly' });
        state.videoSender = tx.sender;
        preferHardwareScreenCodecs(tx);
        await tuneScreenSender(tx.sender);
        renegotiate = true;
      }

      if (state.audioSender) {
        await state.audioSender.replaceTrack(nextAudio);
        if (nextAudio) await tuneScreenSender(state.audioSender);
      } else if (nextAudio) {
        const tx = state.pc.addTransceiver(nextAudio, { direction: 'sendonly' });
        state.audioSender = tx.sender;
        await tuneScreenSender(tx.sender);
        renegotiate = true;
      }
      if (renegotiate) await renegotiateOutgoingScreen(state);
    })());
  }

  const settled = await Promise.allSettled(operations);
  const failures = settled.filter(result => result.status === 'rejected');
  if (failures.length) console.warn('Some peers failed live source switch', failures);
  await disposeScreenCaptureStream(previousStream);
  emitPresence({ screenSharing: true });
  renderRoom();
  if (!silent || failures.length) toast(failures.length ? `Источник сменён, но ${failures.length} подключений потребовали восстановления` : 'Источник экрана сменён без остановки стрима');
}

async function stopScreenShare() {
  if (!screenStream) return;
  if (fullscreenScreenPeerId === socket?.id) await exitStreamFullscreen();
  const stoppedStream = screenStream;
  const sessionId = localScreenSessionId;
  screenStream = null;
  localScreenSessionId = null;
  currentScreenSourceId = '';
  currentScreenSourceType = '';
  hideModal('streamSettingsModal');

  for (const peerId of [...outgoingScreens.keys()]) {
    const state = outgoingScreens.get(peerId);
    if (state?.sessionId === sessionId) closeOutgoingScreen(peerId, true);
  }

  await disposeScreenCaptureStream(stoppedStream);
  playControlSound('stream-stop');
  emitPresence({ screenSharing: false });
  renderRoom();
}

async function leaveRoom() {
  if (!currentRoom) return;
  playUiSound('leave');
  socket?.emit('leave-room');
  if (updateWaitingForLeave) setTimeout(() => maybeAutoUpdate(), 1500);
  closeAllPeers();
  await stopScreenShare();
  stopLocalMic();
  currentRoom = null;
  participants = [];
  roomChatMessages = [];
  chatUnread = 0;
  typingPeers.clear();
  muted = false;
  deafened = false;
  speaking = false;
  serverMuted = false;
  focusedScreenPeerId = null;
  if (fullscreenScreenPeerId) await exitStreamFullscreen();
  ignoredScreenPeers.clear();
  mutedScreenPeers.clear();
  stopStats();
  renderRoom();
}


function stopLocalMic() {
  stopMicMonitor();
  clearInterval(vadTimer);
  vadTimer = null;
  localMicStream?.getTracks().forEach(track => track.stop());
  rawMicStream?.getTracks().forEach(track => track.stop());
  localMicStream = null;
  rawMicStream = null;
  if (micPipeline?.context && micPipeline.context.state !== 'closed') micPipeline.context.close().catch(() => {});
  micPipeline = null;
  els.micLevelBar.style.width = '0%';
  els.micLevelText.textContent = '0%';
}

// Streams I am actually watching right now (tile open and receiving).
function currentlyWatching() {
  return participants
    .filter(p => p.id !== socket?.id && p.screenSharing && !ignoredScreenPeers.has(p.id) && getIncomingScreen(p.id))
    .map(p => p.id)
    .sort();
}

function syncWatchingPresence() {
  const key = currentlyWatching().join(',');
  if (key === lastWatchingKey) return;
  lastWatchingKey = key;
  emitPresence();
}

function streamViewers(streamerId) {
  return participants.filter(p => p.id !== streamerId && Array.isArray(p.watching) && p.watching.includes(streamerId));
}

function streamViewersBadge(streamerId) {
  const viewers = streamViewers(streamerId);
  const names = viewers.map(p => p.name || 'Участник').join(', ');
  const paused = streamerId === socket?.id && sfuViewerCount === 0;
  const title = viewers.length ? `Смотрят: ${names}` : (paused ? 'Никто не смотрит — видео на паузе, трафик не тратится' : 'Пока никто не смотрит');
  return `<span class="tile-chip viewers" title="${escapeHtml(title)}">${ICON.eye}${viewers.length}</span>`;
}

function emitPresence(extra = {}) {
  if (!socket?.connected) return;
  socket.emit('presence-update', {
    muted,
    deafened,
    screenSharing: Boolean(screenStream),
    camera: cameraOn,
    speaking,
    watching: currentlyWatching(),
    ...extra
  });
}

async function copyInvite() {
  if (!currentRoom) return;
  const host = connectedSignalHost || 'SERVER';
  const text = `PulseWire | Сервер: ${host}:${config.signalPort || 38475} | Комната: ${currentRoom.name}${currentRoom.isPrivate ? ' | 🔒 Нужен пароль' : ''}`;
  try {
    await navigator.clipboard.writeText(text);
    toast('Приглашение скопировано');
  } catch {
    window.prompt('Скопируй приглашение:', text);
  }
}

function makeTestToneWavUrl() {
  const sampleRate = 48000;
  const duration = 0.55;
  const samples = Math.floor(sampleRate * duration);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const write = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  write(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true); write(8, 'WAVE');
  write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  write(36, 'data'); view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    const attack = Math.min(1, t / 0.02);
    const release = Math.min(1, (duration - t) / 0.08);
    const envelope = Math.max(0, Math.min(attack, release));
    const sample = Math.sin(2 * Math.PI * 660 * t) * 0.28 * envelope;
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

async function testSpeakerOutput() {
  if (speakerTestAudio) {
    speakerTestAudio.pause();
    speakerTestAudio.remove();
    speakerTestAudio = null;
  }
  const audio = document.createElement('audio');
  const url = makeTestToneWavUrl();
  audio.src = url;
  audio.autoplay = false;
  audio.muted = false;
  audio.volume = Math.max(0.05, masterOutputPercent / 100);
  document.body.appendChild(audio);
  speakerTestAudio = audio;
  if (typeof audio.setSinkId === 'function') {
    try { await audio.setSinkId(outputDeviceId || els.speakerSelect.value || ''); }
    catch (error) { console.warn('Speaker test setSinkId failed', error); }
  }
  els.speakerTestState.textContent = 'Сейчас должен прозвучать короткий сигнал.';
  try {
    await audio.play();
  } catch (error) {
    console.error('Speaker test playback failed', error);
    els.speakerTestState.textContent = `Не удалось запустить звук: ${error.message || error}`;
    return;
  }
  audio.addEventListener('ended', () => {
    els.speakerTestState.textContent = 'Если сигнал был слышен, Windows output работает.';
    URL.revokeObjectURL(url);
    audio.remove();
    if (speakerTestAudio === audio) speakerTestAudio = null;
  }, { once: true });
}

async function toggleMicMonitor() {
  if (micMonitorElement) {
    stopMicMonitor();
    return;
  }
  if (!(await ensureLocalMic())) return;
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.srcObject = localMicStream;
  audio.volume = 0.65;
  document.body.appendChild(audio);
  micMonitorElement = audio;
  if (typeof audio.setSinkId === 'function') {
    try { await audio.setSinkId(outputDeviceId || els.speakerSelect.value || ''); } catch {}
  }
  resumeMediaElement(audio);
  if (els.micTestButton) els.micTestButton.textContent = 'Остановить прослушивание';
  if (els.micTestState) els.micTestState.textContent = 'Ты слышишь именно обработанный поток, который отправляется собеседникам.';
}

function stopMicMonitor() {
  if (!micMonitorElement) return;
  micMonitorElement.pause?.();
  micMonitorElement.srcObject = null;
  micMonitorElement.remove();
  micMonitorElement = null;
  if (els.micTestButton) els.micTestButton.textContent = 'Прослушать свой микрофон';
  if (els.micTestState) els.micTestState.textContent = 'Проверка исходящего микрофонного потока без звонка.';
}

async function openSettings() {
  renderThemeGrid();
  els.micGainSlider.value = String(micGainPercent);
  updateMicGainValueUi();
  els.masterOutputSlider.value = String(masterOutputPercent);
  els.masterOutputValue.textContent = `${masterOutputPercent}%`;
  els.noiseSuppressionMode.value = noiseSuppressionMode;
  if (els.shareSystemAudioToggle) els.shareSystemAudioToggle.checked = screenSystemAudioEnabled;
  els.noiseGateSlider.value = String(noiseStrengthPercent);
  els.noiseGateValue.textContent = `${noiseStrengthPercent}%`;
  if (els.echoCancellationToggle) els.echoCancellationToggle.checked = echoCancellationEnabled;
  if (els.autoGainToggle) els.autoGainToggle.checked = autoGainEnabled;
  updateNoiseUi();
  syncScreenQualityControls();
  syncSettingsHubControls();
  showModal('settingsModal');
  if (settingsActiveTab === 'camera') startCameraPreview();
  await populateDevices();
}

async function populateDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const currentMicId = rawMicStream?.getAudioTracks()[0]?.getSettings()?.deviceId || selectedMicDeviceId || els.micSelect.value;
    const microphones = devices.filter(device => device.kind === 'audioinput');
    const speakers = devices.filter(device => device.kind === 'audiooutput');

    els.micSelect.innerHTML = microphones.length
      ? microphones.map((device, index) => `<option value="${escapeHtml(device.deviceId)}">${escapeHtml(device.label || `Микрофон ${index + 1}`)}</option>`).join('')
      : '<option value="">Микрофоны не найдены</option>';

    if (microphones.some(device => device.deviceId === currentMicId)) {
      els.micSelect.value = currentMicId;
    } else if (selectedMicDeviceLabel) {
      const byLabel = microphones.find(device => device.label && device.label === selectedMicDeviceLabel);
      if (byLabel) { els.micSelect.value = byLabel.deviceId; selectedMicDeviceId = byLabel.deviceId; }
    }
    if (!els.micSelect.value && microphones[0]) els.micSelect.value = microphones[0].deviceId;
    selectedMicDeviceId = els.micSelect.value || selectedMicDeviceId;
    selectedMicDeviceLabel = els.micSelect.selectedOptions?.[0]?.textContent || selectedMicDeviceLabel;

    els.speakerSelect.innerHTML = `<option value="">Системное устройство · управляет Windows</option>` +
      speakers.map((device, index) => `<option value="${escapeHtml(device.deviceId)}">${escapeHtml(device.label || `Динамики ${index + 1}`)}</option>`).join('');

    if (outputDeviceId && speakers.some(device => device.deviceId === outputDeviceId)) {
      els.speakerSelect.value = outputDeviceId;
    } else {
      els.speakerSelect.value = '';
      outputDeviceId = '';
    }
  } catch (error) {
    console.warn('Device enumeration failed', error);
  }
}

async function applyAudioSettings() {
  micGainPercent = clampNumber(els.micGainSlider.value, MIC_GAIN_CENTER_PERCENT, 0, MIC_GAIN_MAX_PERCENT);
  masterOutputPercent = clampNumber(els.masterOutputSlider.value, 100, 0, 100);
  localStorage.setItem('p2p-mic-gain', String(micGainPercent));
  localStorage.setItem('p2p-master-output', String(masterOutputPercent));
  noiseSuppressionMode = normalizeNoiseMode(els.noiseSuppressionMode.value);
  selectedMicDeviceId = els.micSelect.value || '';
  selectedMicDeviceLabel = selectedMicLabel();
  noiseStrengthPercent = clampNumber(els.noiseGateSlider.value, 60, 0, NOISE_STRENGTH_MAX_PERCENT);
  echoCancellationEnabled = Boolean(els.echoCancellationToggle?.checked);
  autoGainEnabled = Boolean(els.autoGainToggle?.checked);
  localStorage.setItem('p2p-noise-mode', noiseSuppressionMode);
  localStorage.setItem('p2p-mic-device-id', selectedMicDeviceId);
  localStorage.setItem('p2p-mic-device-label', selectedMicDeviceLabel);
  localStorage.setItem('p2p-noise-strength', String(noiseStrengthPercent));
  localStorage.setItem('p2p-echo-cancellation', echoCancellationEnabled ? '1' : '0');
  localStorage.setItem('p2p-auto-gain', autoGainEnabled ? '1' : '0');
  if (micPipeline?.gainNode) micPipeline.gainNode.gain.value = micGainMultiplier();
  outputDeviceId = els.speakerSelect.value || '';
  localStorage.setItem('p2p-output-device', outputDeviceId);
  persistClientSettings({ micDeviceId:selectedMicDeviceId, micDeviceLabel:selectedMicDeviceLabel, audioMode:noiseSuppressionMode, noiseStrengthPercent, micGainPercent, masterOutputPercent, echoCancellation: echoCancellationEnabled, autoGain: autoGainEnabled, outputDeviceId });
  await applyOutputDevice();
  applyOutputLevels();

  if (localMicStream) {
    const ok = await ensureLocalMic(true);
    if (!ok) return;
  }

  toast('Аудионастройки применены');
}

async function applyOutputDevice() {
  const mediaElements = [...document.querySelectorAll('.remote-audio, .remote-screen-video')];
  if (micMonitorElement) mediaElements.push(micMonitorElement);
  for (const media of mediaElements) {
    if (typeof media.setSinkId !== 'function') continue;
    try {
      // Empty sinkId means the system default endpoint:
      // Windows owns routing instead of the app pinning a physical device.
      await media.setSinkId(outputDeviceId || '');
    } catch (error) {
      console.warn('setSinkId failed', error);
    }
  }
}


function participantPreferenceKey(peerId) {
  const participant = participants.find(item => item.id === peerId);
  const stable = String(participant?.profileKey || '').trim();
  if (stable) return `profile:${stable}`;
  return `name:${String(participant?.name || participantName(peerId) || peerId).trim().toLowerCase()}`;
}

function legacyParticipantVolumeKey(peerId, type = 'peer') {
  const name = participantName(peerId);
  return `p2p-${type}-volume:${String(name).toLowerCase()}`;
}

function getPeerVolumePercent(peerId) {
  const peer = peers.get(peerId);
  if (!peer) return 100;
  if (Number.isFinite(peer.volumePercent)) return peer.volumePercent;
  const key = participantPreferenceKey(peerId);
  let saved = peerVolumePreferences[key];
  if (!Number.isFinite(Number(saved))) saved = localStorage.getItem(`pulsewire-peer-volume:${key}`);
  if (!Number.isFinite(Number(saved))) saved = localStorage.getItem(legacyParticipantVolumeKey(peerId, 'peer'));
  peer.volumePercent = clampNumber(saved, 100, 0, 300);
  peerVolumePreferences[key] = peer.volumePercent;
  return peer.volumePercent;
}

function persistPeerVolumePreferences() {
  queuePersistClientSettings({ peerVolumes: { ...peerVolumePreferences } }, 240);
}

function setPeerVolume(peerId, value) {
  const peer = peers.get(peerId);
  if (!peer) return;
  peer.volumePercent = clampNumber(value, 100, 0, 300);
  const key = participantPreferenceKey(peerId);
  peerVolumePreferences[key] = peer.volumePercent;
  localStorage.setItem(`pulsewire-peer-volume:${key}`, String(peer.volumePercent));
  // Keep the legacy nickname key for compatibility with older clients/servers.
  localStorage.setItem(legacyParticipantVolumeKey(peerId, 'peer'), String(peer.volumePercent));
  persistPeerVolumePreferences();
  applyPeerVolume(peerId);
}

function destroyPeerBoostPipeline(peer) {
  if (!peer) return;
  try { peer.playbackSourceNode?.disconnect?.(); } catch {}
  try { peer.playbackGainNode?.disconnect?.(); } catch {}
  try { peer.playbackLimiterNode?.disconnect?.(); } catch {}
  try { peer.playbackContext?.close?.(); } catch {}
  peer.playbackContext=null; peer.playbackSourceNode=null; peer.playbackGainNode=null; peer.playbackLimiterNode=null; peer.playbackSourceStream=null;
}
function ensurePeerPlaybackPipeline(peer) {
  if (!peer?.remoteMicStream || !peer?.audioElement) return false;
  if (peer.playbackContext && peer.playbackSourceStream === peer.remoteMicStream && peer.playbackGainNode) return true;
  destroyPeerBoostPipeline(peer);
  try {
    const context = new AudioContext({ latencyHint:'interactive' });
    const source = context.createMediaStreamSource(peer.remoteMicStream);
    const gain = context.createGain();
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value=-1.2; limiter.knee.value=0; limiter.ratio.value=20; limiter.attack.value=.001; limiter.release.value=.06;
    source.connect(gain); gain.connect(limiter); limiter.connect(context.destination);
    peer.playbackContext=context; peer.playbackSourceNode=source; peer.playbackGainNode=gain; peer.playbackLimiterNode=limiter; peer.playbackSourceStream=peer.remoteMicStream;
    // The HTMLAudioElement remains the sink selector only. Mute its direct path so
    // crossing 100% never swaps MediaStreams or stops a destination track.
    peer.audioElement.srcObject=peer.remoteMicStream; peer.audioElement.volume=0; peer.audioElement.muted=true;
    context.resume().catch(()=>{}); return true;
  } catch (error) { console.warn('Peer playback pipeline failed', peer.id, error); destroyPeerBoostPipeline(peer); return false; }
}
function applyPeerVolume(peerId) {
  const peer=peers.get(peerId); if(!peer?.audioElement)return;
  const peerPercent=getPeerVolumePercent(peerId); const master=Math.max(0,Math.min(1,masterOutputPercent/100));
  if (ensurePeerPlaybackPipeline(peer)) {
    const target=(deafened||participantIsServerMuted(peerId)||locallyMutedProfilePeers.has(peerId))?0:Math.min(3,(peerPercent/100)*master);
    const ctx=peer.playbackContext; const p=peer.playbackGainNode.gain;
    try { p.cancelScheduledValues(ctx.currentTime); p.setTargetAtTime(target,ctx.currentTime,.012); } catch { p.value=target; }
    if(!deafened&&target>0&&ctx.state==='suspended')ctx.resume().catch(()=>{});
  } else {
    peer.audioElement.muted=deafened||participantIsServerMuted(peerId)||locallyMutedProfilePeers.has(peerId);
    peer.audioElement.volume=Math.max(0,Math.min(1,(peerPercent/100)*master));
    resumeMediaElement(peer.audioElement);
  }
}

function getStreamVolumePercent(peerId) {
  const key = participantPreferenceKey(peerId);
  let saved = streamVolumePreferences[key];
  if (!Number.isFinite(Number(saved))) saved = localStorage.getItem(`pulsewire-stream-volume:${key}`);
  if (!Number.isFinite(Number(saved))) saved = localStorage.getItem(legacyParticipantVolumeKey(peerId, 'stream'));
  const value = clampNumber(saved, 100, 0, 100);
  streamVolumePreferences[key] = value;
  return value;
}

function setStreamVolume(peerId, value) {
  const volume = clampNumber(value, 100, 0, 100);
  const key = participantPreferenceKey(peerId);
  streamVolumePreferences[key] = volume;
  localStorage.setItem(`pulsewire-stream-volume:${key}`, String(volume));
  localStorage.setItem(legacyParticipantVolumeKey(peerId, 'stream'), String(volume));
  queuePersistClientSettings({ streamVolumes: { ...streamVolumePreferences } }, 240);
  applyScreenVolume(peerId);
}

function effectiveStreamVolume(peerId) {
  return Math.max(0, Math.min(1, (getStreamVolumePercent(peerId) / 100) * (masterOutputPercent / 100)));
}

function applyScreenVolume(peerId) {
  const video = els.screenGrid.querySelector(`.screen-tile[data-participant-id="${cssEscape(peerId)}"] video`);
  if (!video || peerId === socket?.id) return;
  video.muted = deafened || mutedScreenPeers.has(peerId);
  video.volume = effectiveStreamVolume(peerId);
}

function applyOutputLevels() {
  for (const peerId of peers.keys()) applyPeerVolume(peerId);
  for (const participant of participants) if (participant.id !== socket?.id) applyScreenVolume(participant.id);
  els.masterOutputValue.textContent = `${masterOutputPercent}%`;
}

const SPEAKING_THRESHOLD_DB = -60;

async function setupVoiceActivity() {
  clearInterval(vadTimer);
  vadTimer = null;
  const analyser = micPipeline?.analyserNode;
  if (!analyser) return;

  try {
    if (micPipeline.context.state === 'suspended') await micPipeline.context.resume().catch(() => {});
    const buffer = new Float32Array(analyser.fftSize);
    let lastLoudAt = 0;

    vadTimer = setInterval(() => {
      const activeAnalyser = micPipeline?.analyserNode;
      if (!activeAnalyser || activeAnalyser !== analyser) return;
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (const sample of buffer) sum += sample * sample;
      const rms = Math.sqrt(sum / buffer.length);
      // Level in dBFS; the meter shows -80..0 dB.
      const db = rms > 0 ? 20 * Math.log10(rms) : -120;
      const percent = Math.max(0, Math.min(100, Math.round((db + 80) / 80 * 100)));
      els.micLevelBar.style.width = `${percent}%`;
      els.micLevelText.textContent = db <= -80 ? 'тишина' : `${Math.round(db)} дБ`;

      const now = performance.now();
      // "Speaking" from -60 dBFS (was ~-29 dB: people had to shout to light up).
      if (!muted && !serverMuted && db > SPEAKING_THRESHOLD_DB) lastLoudAt = now;
      const shouldSpeak = !muted && !serverMuted && now - lastLoudAt < 350;
      if (shouldSpeak !== speaking) setSpeaking(shouldSpeak);
    }, 90);
  } catch (error) {
    console.warn('Voice activity setup failed', error);
  }
}

function setSpeaking(value) {
  speaking = value;
  emitPresence();
  renderRoom();
  queueOverlayPush();
}

function startStats() {
  if (statsTimer) return;
  updateStats();
  statsTimer = setInterval(updateStats, 1500);
}

function stopStats() {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
  for (const peer of peers.values()) {
    peer.rtt = null;
    peer.relay = false;
  }
}

async function updateHostMediaStats() {
  const pc = mediaSfu?.pc;
  if (!pc || pc.connectionState !== 'connected') return;
  try {
    const stats = await pc.getStats();
    const received = new Map();
    let sent = 0, changed = false;
    for (const report of stats.values()) {
      if (report.type === 'inbound-rtp' && report.kind === 'audio' && report.trackIdentifier) received.set(report.trackIdentifier, Number(report.bytesReceived || 0));
      if (report.type === 'outbound-rtp' && report.kind === 'audio') sent += Number(report.bytesSent || 0);
    }
    for (const peer of peers.values()) {
      if (!peer.sfu) continue;
      const trackId = peer.remoteMicStream?.getAudioTracks?.()[0]?.id;
      const bytes = received.get(trackId) || 0;
      if (bytes > 0 && !(peer.audioBytesReceived > 0)) changed = true;
      peer.audioFlowing = bytes > (peer.audioBytesReceived || 0);
      peer.audioBytesReceived = bytes;
      peer.audioBytesSent = sent;
      peer.rtt = Number.isFinite(serverRttMs) ? serverRttMs : null;
      peer.relay = true;
    }
    if (changed) renderMembers();
  } catch {}
}

async function updateStats() {
  await updateHostMediaStats();
  for (const peer of peers.values()) {
    if (peer.sfu) continue;
    if (peer.pc.connectionState !== 'connected') {
      peer.rtt = null;
      continue;
    }
    try {
      const stats = await peer.pc.getStats();
      let pair = null;
      let recv = 0;
      let sent = 0;
      for (const report of stats.values()) {
        if (report.type === 'inbound-rtp' && report.kind === 'audio') recv += Number(report.bytesReceived || 0);
        if (report.type === 'outbound-rtp' && report.kind === 'audio') sent += Number(report.bytesSent || 0);
        if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId);
      }
      if (!pair) for (const report of stats.values()) {
        if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') { pair = report; break; }
      }
      peer.audioBytesReceived = recv;
      peer.audioBytesSent = sent;
      if (pair) {
        const local = stats.get(pair.localCandidateId);
        const remote = stats.get(pair.remoteCandidateId);
        peer.relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
        peer.rtt = Number.isFinite(pair.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null;
      }
    } catch (error) {
      console.warn('Voice stats failed', peer.id, error);
    }
  }

  for (const state of outgoingScreens.values()) {
    if (state.pc.connectionState !== 'connected') continue;
    try {
      const stats = await state.pc.getStats();
      state.bytesSent = [...stats.values()].filter(r => r.type === 'outbound-rtp' && r.kind === 'video').reduce((sum, r) => sum + Number(r.bytesSent || 0), 0);
    } catch {}
  }
  for (const state of incomingScreens.values()) {
    if (state.pc.connectionState !== 'connected') continue;
    try {
      const stats = await state.pc.getStats();
      state.bytesReceived = [...stats.values()].filter(r => r.type === 'inbound-rtp' && r.kind === 'video').reduce((sum, r) => sum + Number(r.bytesReceived || 0), 0);
    } catch {}
  }
  renderQuality();
}

function renderRoom() {
  updateSelfIdentity();
  renderRooms();
  renderTopbar();
  renderMembers();
  renderVoiceGrid();
  renderScreenGrid();
  renderControls();
  renderQuality();
  renderSideTabs();
  renderChat();
  syncCameraOutgoing();
  linkLegacyPeers();
  notifyStreamViewers();
  queueOverlayPush();
}

// Streamer hears when someone starts / stops watching (Discord-style).
let knownStreamViewers = null;
function notifyStreamViewers() {
  if (!screenStream || !currentRoom) { knownStreamViewers = null; return; }
  const now = new Set(streamViewers(socket?.id).map(p => p.id));
  if (knownStreamViewers) {
    const joined = [...now].filter(id => !knownStreamViewers.has(id));
    const left = [...knownStreamViewers].filter(id => !now.has(id));
    if (!deafened && joined.length) playUiSound('viewer-join');
    else if (!deafened && left.length) playUiSound('viewer-leave');
  }
  knownStreamViewers = now;
}

function renderTopbar() {
  if (!currentRoom) {
    els.roomTitle.textContent = 'Не в комнате';
    els.roomSubtitle.textContent = '';
    els.roomBadge.textContent = 'VC';
    els.connectionSummary.textContent = 'Ожидание';
    if (els.roomTransportButton) els.roomTransportButton.hidden = true;
    if (els.takeOwnerButton) els.takeOwnerButton.hidden = true;
    els.roomManageButton.hidden = true;
    els.stage.classList.add('empty');
    els.emptyStage.hidden = false;
    els.selfState.textContent = 'Не подключён';
    return;
  }

  els.roomTitle.textContent = currentRoom.name;
  const roomFlags = [currentRoom.persistent ? '' : 'временная', currentRoom.isPrivate ? 'с паролем' : '', currentRoom.locked ? 'вход закрыт' : ''].filter(Boolean).join(' · ');
  els.roomSubtitle.textContent = `${participants.length} в голосе${roomFlags ? ` · ${roomFlags}` : ''}`;
  els.roomBadge.textContent = initials(currentRoom.name).slice(0, 2);
  const connected = [...peers.values()].filter(peer => peer.pc.connectionState === 'connected').length;
  const totalOthers = Math.max(0, participants.length - 1);
  const mediaMode = currentRoomMediaMode();
  els.connectionSummary.textContent = totalOthers ? `${connected}/${totalOthers} links` : (mediaMode === 'auto' ? 'AUTO готов' : mediaMode === 'p2p' ? 'P2P готов' : 'TURN relay готов');
  if (els.roomTransportButton) {
    els.roomTransportButton.hidden = true;
    els.roomTransportButton.textContent = mediaMode === 'auto' ? 'Авто' : mediaMode === 'p2p' ? 'Напрямую' : 'Через сервер';
    els.roomTransportButton.classList.toggle('auto', mediaMode === 'auto');
    els.roomTransportButton.classList.toggle('direct', mediaMode === 'p2p');
    els.roomTransportButton.classList.toggle('relay', mediaMode === 'relay');
    els.roomTransportButton.disabled = !canManageRoom() || !config.roomMediaModeSwitch;
    els.roomTransportButton.title = canManageRoom()
      ? 'Нажми, чтобы переключать AUTO → P2P → SERVER. AUTO использует P2P и автоматически падает на TURN при необходимости.'
      : (mediaMode === 'auto' ? 'AUTO: P2P + TURN fallback' : mediaMode === 'p2p' ? 'Только прямой P2P' : 'Только TURN relay');
  }
  if (els.takeOwnerButton) { els.takeOwnerButton.hidden = selfRoomRole() === 'owner'; els.takeOwnerButton.title = 'Забрать роль владельца комнаты по серверному паролю'; }
  els.roomManageButton.hidden = !canManageRoom();
  els.stage.classList.remove('empty');
  els.emptyStage.hidden = true;
  els.selfState.textContent = serverMuted ? 'заглушён админом' : muted ? 'микрофон выключен' : deafened ? 'звук выключен' : 'в голосе';
}

function renderMembers() {
  const max = currentRoom?.maxParticipants || config.maxRoomSize || 8;
  els.memberCount.textContent = `${participants.length}/${max}`;

  if (!currentRoom) {
    els.memberList.innerHTML = '<div class="panel-empty">Здесь появятся участники комнаты.</div>';
    return;
  }

  const myRole = selfRoomRole();
  const iCanModerate = myRole === 'owner' || myRole === 'admin';
  els.memberList.innerHTML = participants.map(participant => {
    const isSelf = participant.id === socket?.id;
    const role = participant.role || (participant.id === currentRoom.ownerId ? 'owner' : (currentRoom.admins || []).includes(participant.id) ? 'admin' : 'member');
    const stateIcons = [
      participant.muted || participant.serverMuted ? `<span class="${participant.serverMuted ? 'warn' : ''}" title="${participant.serverMuted ? 'Заглушён администратором' : 'Микрофон выключен'}">${ICON.micOff}</span>` : '',
      participant.deafened ? `<span title="Звук выключен">${ICON.headOff}</span>` : '',
      participant.screenSharing ? `<span class="live" title="Показывает экран">${ICON.screen}</span>` : ''
    ].join('');
    const peerVolume = isSelf ? 100 : getPeerVolumePercent(participant.id);
    const roleBadge = role === 'owner' ? '<span class="role-badge owner">OWNER</span>' : role === 'admin' ? '<span class="role-badge admin">ADMIN</span>' : '';
    const stateText = role === 'owner' ? 'Владелец комнаты' : role === 'admin' ? 'Администратор' : peerConnectionLabel(participant.id);

    const canContextModerate = availableModerationActions(participant).length > 0;

    return `
      <div class="member-row ${participant.speaking ? 'speaking' : ''} ${canContextModerate ? 'moderatable' : ''}" data-member-id="${escapeHtml(participant.id)}" data-profile-peer="${escapeHtml(participant.id)}">
        <div class="avatar ${avatarExtraClass(participant.avatarId)}" data-avatar-id="${escapeHtml(normalizeAvatarId(participant.avatarId))}" style="${avatarInlineStyle(participant.avatarId, participant.name, participant.avatarData)}">${avatarContent(participant.avatarId, participant.name)}</div>
        <div class="member-main">
          <strong><span class="member-name">${escapeHtml(participant.name)}</span>${isSelf ? '<span class="you-label">вы</span>' : ''}${roleBadge}</strong>
          <span>${escapeHtml(stateText)}</span>
        </div>
        <div class="member-icons">${stateIcons}</div>
        ${isSelf ? '' : `<label class="member-volume" title="Громкость ${escapeHtml(participant.name)} · выше 100% = усиление">${ICON.vol}<input data-volume-peer="${escapeHtml(participant.id)}" type="range" min="0" max="300" step="5" value="${peerVolume}"/><output>${peerVolume}%</output></label>`}
      </div>`;
  }).join('');

  els.memberList.querySelectorAll('input[data-volume-peer]').forEach(slider => {
    slider.addEventListener('input', () => {
      const value = clampNumber(slider.value, 100, 0, 300);
      slider.nextElementSibling.textContent = `${value}%`;
      setPeerVolume(slider.dataset.volumePeer, value);
    });
  });
}

function renderVoiceGrid() {
  if (!currentRoom) {
    els.voiceGrid.innerHTML = '';
    return;
  }

  els.voiceGrid.dataset.count = String(Math.min(participants.length, 9));
  els.voiceGrid.innerHTML = participants.map(participant => {
    const self = participant.id === socket?.id;
    const role = participant.role || (participant.id === currentRoom.ownerId ? 'owner' : (currentRoom.admins || []).includes(participant.id) ? 'admin' : 'member');
    const isMuted = self ? (muted || serverMuted) : (participant.muted || participant.serverMuted);
    const isDeaf = self ? deafened : participant.deafened;
    const status = self ? (serverMuted ? 'заглушён админом' : muted ? 'микрофон выключен' : 'это вы') : (participant.serverMuted ? 'заглушён админом' : '');
    const watch = !self && participant.screenSharing && ignoredScreenPeers.has(participant.id)
      ? `<button type="button" class="tile-watch" data-watch-stream-peer="${escapeHtml(participant.id)}">${ICON.screen}<span>Смотреть стрим</span></button>`
      : (self && screenStream && !ownStreamPreviewEnabled ? `<button type="button" class="tile-watch" data-show-self-preview>${ICON.screen}<span>Показать свой стрим</span></button>` : '');
    const hasCamera = Boolean(cameraStreamFor(participant));
    return `
      <article class="voice-card ${participant.speaking && !isMuted ? 'speaking' : ''} ${isMuted ? 'is-muted' : ''} ${self ? 'is-self' : ''} ${hasCamera ? 'has-camera' : ''}" data-profile-peer="${escapeHtml(participant.id)}">
        ${hasCamera ? `<div data-cam-slot="${escapeHtml(participant.id)}"></div>` : ''}
        ${isMediaRef(participant.banner) ? `<div class="voice-card-banner" style="${bannerStyle(participant.banner)}"></div>` : `<div class="voice-card-glow" style="${avatarInlineStyle(participant.avatarId, participant.name, participant.avatarData)}"></div>`}
        <div class="voice-card-top">
          ${role === 'owner' ? `<span class="tile-chip owner" title="Владелец">${ICON.crown}</span>` : role === 'admin' ? `<span class="tile-chip admin" title="Администратор">${ICON.shield}</span>` : ''}
          ${participant.screenSharing ? `<span class="tile-chip live">LIVE</span>${streamViewersBadge(participant.id)}` : ''}
        </div>
        <div class="voice-avatar ${avatarExtraClass(participant.avatarId)}" data-avatar-id="${escapeHtml(normalizeAvatarId(participant.avatarId))}" style="${avatarInlineStyle(participant.avatarId, participant.name, participant.avatarData)}">${avatarContent(participant.avatarId, participant.name)}</div>
        <div class="voice-card-name">
          ${isMuted ? `<i class="tile-state">${ICON.micOff}</i>` : ''}${isDeaf ? `<i class="tile-state">${ICON.headOff}</i>` : ''}
          <strong>${escapeHtml(participant.name)}</strong>
        </div>
        ${status ? `<span class="voice-card-status">${escapeHtml(status)}</span>` : ''}
        ${watch}
      </article>`;
  }).join('');

  mountCameraVideos();
  els.voiceGrid.querySelectorAll('[data-watch-stream-peer]').forEach(button => {
    button.addEventListener('click', () => resumeWatchingStream(button.dataset.watchStreamPeer));
  });
  els.voiceGrid.querySelector('[data-show-self-preview]')?.addEventListener('click', () => { ownStreamPreviewEnabled = true; localStorage.setItem('p2p-own-stream-preview','1'); persistClientSettings({ ownStreamPreview:true }); if (els.ownStreamPreviewToggle) els.ownStreamPreviewToggle.checked = true; renderScreenGrid(); renderVoiceGrid(); });
}

function renderScreenGrid() {
  queueMicrotask(syncWatchingPresence);
  if (!currentRoom) {
    els.screenGrid.innerHTML = '';
    focusedScreenPeerId = null;
    return;
  }

  const sharing = participants.filter(participant => {
    if (participant.id === socket?.id) return Boolean(screenStream && ownStreamPreviewEnabled && !windowBackgrounded);
    if (ignoredScreenPeers.has(participant.id)) return false;
    const incoming = getIncomingScreen(participant.id);
    return Boolean(participant.screenSharing && incoming?.videoReady && incoming?.remoteStream?.getVideoTracks().length);
  });
  if (focusedScreenPeerId && !sharing.some(participant => participant.id === focusedScreenPeerId)) focusedScreenPeerId = null;
  if (fullscreenScreenPeerId && !sharing.some(participant => participant.id === fullscreenScreenPeerId)) {
    queueMicrotask(() => exitStreamFullscreen().catch(() => {}));
  }

  els.screenGrid.classList.toggle('has-screens', sharing.length > 0);
  els.screenGrid.classList.toggle('focus-mode', Boolean(focusedScreenPeerId));
  els.stage.classList.toggle('stream-focus', Boolean(focusedScreenPeerId));
  els.voiceGrid.classList.toggle('with-screens', sharing.length > 0);

  const existing = new Map([...els.screenGrid.querySelectorAll('.screen-tile')].map(tile => [tile.dataset.participantId, tile]));
  const desiredIds = new Set(sharing.map(participant => participant.id));
  for (const [id, tile] of existing) if (!desiredIds.has(id)) { tile.remove(); streamZoom.delete(id); }

  for (const participant of sharing) {
    const isSelf = participant.id === socket?.id;
    const incoming = isSelf ? null : getIncomingScreen(participant.id);
    const mediaStream = isSelf ? screenStream : incoming?.remoteStream;
    const hasAudio = Boolean(mediaStream?.getAudioTracks?.().length);
    const streamVolume = isSelf ? 0 : getStreamVolumePercent(participant.id);
    const streamMuted = !isSelf && mutedScreenPeers.has(participant.id);

    let tile = els.screenGrid.querySelector(`[data-participant-id="${cssEscape(participant.id)}"]`);
    if (!tile) {
      tile = document.createElement('article');
      tile.className = 'screen-tile';
      tile.dataset.participantId = participant.id;
      tile.innerHTML = `
        <video autoplay playsinline></video>
        <div class="screen-label"><span class="live-pill"><span class="live-dot"></span>LIVE</span><strong></strong><small class="screen-quality"></small><span class="screen-viewers"></span></div>
        <div class="screen-toolbar">
          <div class="screen-volume-control">
            <button data-screen-action="mute-stream" class="screen-audio-button" title="Звук стрима">${ICON.vol}</button>
            <input data-stream-volume type="range" min="0" max="100" step="5" value="100" title="Громкость стрима" />
            <output>100%</output>
          </div>
          <span class="screen-toolbar-spacer"></span>
          <button data-screen-action="zoom-out" class="icon-stream-action zoom-only" title="Уменьшить">${ICON.zoomOut}</button>
          <button data-screen-action="zoom-reset" class="zoom-badge zoom-only" title="Сбросить зум">100%</button>
          <button data-screen-action="zoom-in" class="icon-stream-action" title="Увеличить (колесо мыши над стримом)">${ICON.zoomIn}</button>
          <button data-screen-action="quality" class="local-stream-only icon-stream-action" title="Качество трансляции">${ICON.gear}</button>
          <button data-screen-action="hide-self-preview" class="local-stream-only icon-stream-action" title="Скрыть свой предпросмотр">${ICON.eyeOff}</button>
          <button data-screen-action="stop-watching" class="remote-stream-only icon-stream-action" title="Перестать смотреть">${ICON.eyeOff}</button>
          <button data-screen-action="pip" class="icon-stream-action" title="Картинка в картинке">${ICON.pip}</button>
          <button data-screen-action="focus" class="icon-stream-action" title="Фокус">${ICON.focus}</button>
          <button data-screen-action="fullscreen" class="icon-stream-action" title="Полный экран">${ICON.full}</button>
        </div>`;
      els.screenGrid.appendChild(tile);
    }

    tile.classList.toggle('focused', focusedScreenPeerId === participant.id);
    tile.classList.toggle('dimmed', Boolean(focusedScreenPeerId) && focusedScreenPeerId !== participant.id);
    tile.classList.toggle('stream-fullscreen', fullscreenScreenPeerId === participant.id);
    tile.querySelectorAll('.local-stream-only').forEach(control => control.hidden = !isSelf);
    tile.querySelectorAll('.remote-stream-only').forEach(control => control.hidden = isSelf);
    tile.querySelector('.screen-label strong').textContent = participant.name;
    const viewerList = streamViewers(participant.id);
    let viewersEl = tile.querySelector('.screen-viewers');
    if (!viewersEl) {
      viewersEl = document.createElement('span');
      viewersEl.className = 'screen-viewers';
      tile.querySelector('.screen-label')?.appendChild(viewersEl);
    }
    viewersEl.innerHTML = `${ICON.eye}${viewerList.length}`;
    viewersEl.title = viewerList.length ? `Смотрят: ${viewerList.map(p => p.name || 'Участник').join(', ')}` : 'Пока никто не смотрит';
    const quality = tile.querySelector('.screen-quality');
    const video = tile.querySelector('video');
    // The real numbers come from WebRTC stats (refreshStreamQualityLabels, every
    // second). getSettings().frameRate of a remote track is a stale snapshot and
    // showed e.g. "12 FPS" for a stream that was actually running at 60.
    if (!quality.dataset.live) quality.textContent = '…';

    if (isSelf) {
      video.className = 'local-screen-video';
      video.muted = true;
      if (video.srcObject !== screenStream) video.srcObject = screenStream;
    } else {
      video.className = 'remote-screen-video';
      if (incoming && video.srcObject !== incoming.remoteStream) video.srcObject = incoming.remoteStream;
      video.muted = deafened || streamMuted;
      video.volume = effectiveStreamVolume(participant.id);
      applyOutputDevice();
    }

    const audioButton = tile.querySelector('[data-screen-action="mute-stream"]');
    const volumeInput = tile.querySelector('[data-stream-volume]');
    const volumeOutput = tile.querySelector('.screen-volume-control output');
    if (isSelf) {
      const sending = hasAudio && screenStream.getAudioTracks().some(track => track.enabled);
      audioButton.disabled = false;
      audioButton.innerHTML = sending ? ICON.vol : ICON.volOff;
      audioButton.title = sending ? 'Выключить звук трансляции для зрителей' : 'Включить звук трансляции';
      audioButton.classList.toggle('is-off', !sending);
      volumeInput.disabled = true;
      tile.classList.add('no-audio');
    } else {
      audioButton.disabled = !hasAudio;
      volumeInput.disabled = !hasAudio;
      audioButton.innerHTML = !hasAudio ? ICON.volNone : streamMuted ? ICON.volOff : ICON.vol;
      audioButton.classList.toggle('is-off', hasAudio && streamMuted);
      tile.classList.toggle('no-audio', !hasAudio);
    }
    if (!isSelf) audioButton.title = !hasAudio ? 'В этом стриме нет звука' : streamMuted ? 'Включить звук стрима' : 'Выключить звук стрима';
    volumeInput.value = String(streamVolume);
    volumeOutput.textContent = hasAudio && !isSelf ? `${streamVolume}%` : '—';

    const focusButton = tile.querySelector('[data-screen-action="focus"]');
    focusButton.title = focusedScreenPeerId === participant.id ? 'Вернуть общий вид' : 'Фокус на стриме';
    resumeMediaElement(video);
  }
}

async function handleScreenGridClick(event) {
  const button = event.target.closest('[data-screen-action]');
  if (!button) return;
  const tile = button.closest('.screen-tile');
  await runScreenAction(button.dataset.screenAction, tile?.dataset.participantId);
}

async function runScreenAction(action, peerId) {
  const tile = peerId ? els.screenGrid.querySelector(`.screen-tile[data-participant-id="${cssEscape(peerId)}"]`) : null;
  const video = tile?.querySelector('video');
  if (!tile || !peerId || !video) return;
  if (action === 'zoom-in' || action === 'zoom-out' || action === 'zoom-reset') {
    const rect = tile.getBoundingClientRect();
    const z = streamZoom.get(peerId) || { scale: 1, x: 0, y: 0 };
    const next = action === 'zoom-reset' ? 1 : z.scale * (action === 'zoom-in' ? 1.5 : 1 / 1.5);
    zoomStreamAt(tile, next, rect.width / 2, rect.height / 2);
    return;
  }

  if (action === 'fullscreen') {
    try {
      if (fullscreenScreenPeerId === peerId) await exitStreamFullscreen();
      else await enterStreamFullscreen(peerId);
    } catch (error) { toast(`Не удалось открыть fullscreen: ${error.message}`, 'error'); }
    return;
  }
  if (action === 'quality' && peerId === socket?.id) {
    openLiveStreamSettings();
    return;
  }
  if (action === 'hide-self-preview' && peerId === socket?.id) {
    ownStreamPreviewEnabled = false;
    localStorage.setItem('p2p-own-stream-preview','0');
    persistClientSettings({ ownStreamPreview:false });
    if (els.ownStreamPreviewToggle) els.ownStreamPreviewToggle.checked = false;
    renderScreenGrid(); renderVoiceGrid();
    toast('Предпросмотр скрыт. Трансляция для остальных продолжается.', 'muted');
    return;
  }
  if (action === 'stop-watching' && peerId !== socket?.id) {
    await stopWatchingStream(peerId);
    return;
  }
  if (action === 'focus') {
    focusedScreenPeerId = focusedScreenPeerId === peerId ? null : peerId;
    renderRoom();
    return;
  }
  if (action === 'pip') {
    if (video.disablePictureInPicture || !document.pictureInPictureEnabled || typeof video.requestPictureInPicture !== 'function') {
      return toast('Picture-in-Picture здесь недоступен', 'muted');
    }
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch (error) { toast(`PiP не открылся: ${error.message}`, 'error'); }
    return;
  }
  if (action === 'mute-stream' && peerId === socket?.id) {
    await toggleOwnStreamAudio();
    return;
  }
  if (action === 'mute-stream' && peerId !== socket?.id) {
    if (mutedScreenPeers.has(peerId)) mutedScreenPeers.delete(peerId);
    else mutedScreenPeers.add(peerId);
    applyScreenVolume(peerId);
    renderScreenGrid();
  }
}

function handleScreenGridInput(event) {
  const input = event.target.closest('[data-stream-volume]');
  if (!input) return;
  const tile = input.closest('.screen-tile');
  const peerId = tile?.dataset.participantId;
  if (!peerId || peerId === socket?.id) return;
  const value = clampNumber(input.value, 100, 0, 100);
  setStreamVolume(peerId, value);
  const output = input.parentElement?.querySelector('output');
  if (output) output.textContent = `${value}%`;
}

// ---------------------------------------------------------------- stream menu
// Right click on a stream: a Discord-style menu. Own stream = every stream
// setting (quality, audio, source); someone else's = volume and view options.
let streamMenuPeerId = null;
const STREAM_MENU_RES = [['720p', '720p'], ['1080p', '1080p'], ['1440p', '2K · 1440p'], ['2160p', '4K · 2160p'], ['source', 'Как у источника']];
const STREAM_MENU_FPS = [[30, '30 FPS'], [60, '60 FPS']];
const STREAM_MENU_BITRATE = [[4, '4 Мбит/с — экономно'], [8, '8 Мбит/с'], [12, '12 Мбит/с — 1080p'], [20, '20 Мбит/с — 2K'], [30, '30 Мбит/с — максимум']];

function streamMenuItem(action, icon, label, extra = '', cls = '') {
  return `<button type="button" class="ctx-item ${cls}" data-sm="${action}">${icon || '<i class="ctx-ico"></i>'}<span>${label}</span>${extra}</button>`;
}
function streamMenuRadio(action, value, label, checked) {
  return `<button type="button" class="ctx-item ${checked ? 'checked' : ''}" data-sm="${action}" data-value="${escapeHtml(String(value))}"><i class="ctx-radio"></i><span>${escapeHtml(label)}</span></button>`;
}
function streamMenuSub(icon, label, value, inner, id = '') {
  return `<div class="ctx-sub"${id ? ` id="${id}"` : ''}><button type="button" class="ctx-item">${icon}<span>${label}</span><em>${escapeHtml(value)}</em><i class="ctx-arrow"></i></button><div class="ctx-flyout">${inner}</div></div>`;
}
const streamMenuToggle = on => `<i class="ctx-switch ${on ? 'on' : ''}"></i>`;

function buildStreamMenu(peerId) {
  const isSelf = peerId === socket?.id;
  const tile = els.screenGrid.querySelector(`.screen-tile[data-participant-id="${cssEscape(peerId)}"]`);
  const quality = tile?.querySelector('.screen-quality')?.textContent || '';
  const name = isSelf ? 'Твоя трансляция' : (participants.find(p => p.id === peerId)?.name || 'Трансляция');
  const head = `<div class="ctx-head"><span class="live-pill"><span class="live-dot"></span>LIVE</span><div><strong>${escapeHtml(name)}</strong><span>${escapeHtml(quality)}</span></div></div>`;
  if (!isSelf) {
    const muted = mutedScreenPeers.has(peerId);
    const volume = getStreamVolumePercent(peerId);
    const hasAudio = Boolean(getIncomingScreen(peerId)?.remoteStream?.getAudioTracks?.().length);
    return head
      + (hasAudio ? `<label class="ctx-volume">${ICON.vol}<input type="range" min="0" max="100" step="5" value="${volume}" data-sm-volume /><output>${volume}%</output></label>`
        + streamMenuItem('mute', muted ? ICON.volOff : ICON.vol, 'Звук стрима', streamMenuToggle(!muted)) : streamMenuItem('noop', ICON.volNone, 'В стриме нет звука', '', 'disabled'))
      + '<div class="ctx-sep"></div>'
      + streamMenuItem('focus', ICON.focus, focusedScreenPeerId === peerId ? 'Вернуть общий вид' : 'Фокус на стриме')
      + streamMenuItem('zoom-in', ICON.zoomIn, 'Увеличить', '<kbd>колесо</kbd>')
      + ((streamZoom.get(peerId)?.scale || 1) > 1 ? streamMenuItem('zoom-reset', ICON.zoomOut, `Сбросить зум · ${Math.round(streamZoom.get(peerId).scale * 100)}%`) : '')
      + streamMenuItem('pip', ICON.pip, 'Картинка в картинке')
      + streamMenuItem('fullscreen', ICON.full, 'Полный экран', '<kbd>2×клик</kbd>')
      + '<div class="ctx-sep"></div>'
      + streamMenuItem('stop-watching', ICON.eyeOff, 'Перестать смотреть', '', 'danger');
  }
  const sending = Boolean(screenStream?.getAudioTracks().some(track => track.enabled));
  const audioSource = screenAudioApp === '__system__' ? 'весь звук' : screenAudioApp || 'приложения';
  const resLabel = (STREAM_MENU_RES.find(([v]) => v === screenResolution) || [, screenResolution])[1];
  const sourceItems = streamMenuRadio('audio-source', '', 'Звук приложений (без микрофона)', !screenAudioApp)
    + streamMenuRadio('audio-source', '__system__', 'Весь звук системы', screenAudioApp === '__system__')
    + (screenAudioApp && screenAudioApp !== '__system__' ? streamMenuRadio('audio-source', screenAudioApp, `Только ${screenAudioApp}`, true) : '')
    + '<div class="ctx-sep"></div><div class="ctx-note" data-sm-apps>Ищу приложения со звуком…</div>';
  return head
    + streamMenuItem('audio', sending ? ICON.vol : ICON.volOff, 'Звук трансляции', streamMenuToggle(sending))
    + (currentScreenSourceType === 'window' ? '' : streamMenuSub(ICON.vol, 'Источник звука', audioSource, sourceItems, 'streamMenuAudioSub'))
    + '<div class="ctx-sep"></div>'
    + streamMenuSub(ICON.screen, 'Разрешение', resLabel, STREAM_MENU_RES.map(([v, l]) => streamMenuRadio('res', v, l, screenResolution === v)).join(''))
    + streamMenuSub(ICON.focus, 'Частота кадров', `${screenFps} FPS`, STREAM_MENU_FPS.map(([v, l]) => streamMenuRadio('fps', v, l, screenFps === v)).join(''))
    + streamMenuSub(ICON.gear, 'Битрейт', `${screenBitrateMbps} Мбит/с`, STREAM_MENU_BITRATE.map(([v, l]) => streamMenuRadio('bitrate', v, l, screenBitrateMbps === v)).join(''))
    + streamMenuSub(ICON.gear, 'Если канала мало', screenPriority === 'resolution' ? 'чёткость' : 'плавность',
        streamMenuRadio('priority', 'fps', 'Держать плавность (FPS)', screenPriority === 'fps') + streamMenuRadio('priority', 'resolution', 'Держать чёткость', screenPriority === 'resolution'))
    + '<div class="ctx-sep"></div>'
    + streamMenuItem('switch', ICON.pip, 'Сменить окно или экран')
    + streamMenuItem('hide-self-preview', ICON.eyeOff, 'Скрыть свой предпросмотр')
    + streamMenuItem('fullscreen', ICON.full, 'Полный экран')
    + streamMenuItem('more', ICON.gear, 'Все настройки качества…')
    + '<div class="ctx-sep"></div>'
    + streamMenuItem('stop', ICON.screen, 'Остановить трансляцию', '', 'danger');
}

function openStreamMenu(peerId, x, y) {
  const menu = els.streamContextMenu;
  if (!menu || !peerId) return;
  hideMemberContextMenu();
  streamMenuPeerId = peerId;
  menu.innerHTML = buildStreamMenu(peerId);
  menu.hidden = false;
  menu.style.visibility = 'hidden';
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 10));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 10));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.toggle('flip', left + rect.width + 240 > window.innerWidth);
  menu.style.visibility = 'visible';
  refreshRangeVisuals(menu);
  if (peerId === socket?.id) fillStreamMenuApps();
}

async function fillStreamMenuApps() {
  const slot = els.streamContextMenu?.querySelector('[data-sm-apps]');
  if (!slot) return;
  if (!window.desktopApi?.getAudioApps) { slot.textContent = 'Только в приложении PulseWire'; return; }
  try {
    const list = await window.desktopApi.getAudioApps();
    const names = [...new Set((list?.apps || []).map(app => String(app.name)))].filter(n => n !== screenAudioApp).sort((a, b) => a.localeCompare(b)).slice(0, 12);
    slot.outerHTML = names.length ? names.map(n => streamMenuRadio('audio-source', n, `Только ${n}`, false)).join('') : '<div class="ctx-note">Сейчас ничего не играет</div>';
  } catch { slot.textContent = 'Список недоступен'; }
}

function hideStreamMenu() {
  if (!els.streamContextMenu || els.streamContextMenu.hidden) return;
  els.streamContextMenu.hidden = true;
  streamMenuPeerId = null;
}

function handleScreenGridContextMenu(event) {
  const tile = event.target.closest('.screen-tile');
  if (!tile) return;
  event.preventDefault();
  openStreamMenu(tile.dataset.participantId, event.clientX, event.clientY);
}

function handleStreamMenuInput(event) {
  const input = event.target.closest('[data-sm-volume]');
  if (!input || !streamMenuPeerId) return;
  const value = clampNumber(input.value, 100, 0, 100);
  setStreamVolume(streamMenuPeerId, value);
  if (mutedScreenPeers.has(streamMenuPeerId) && value > 0) { mutedScreenPeers.delete(streamMenuPeerId); applyScreenVolume(streamMenuPeerId); }
  const out = input.parentElement?.querySelector('output');
  if (out) out.textContent = `${value}%`;
  renderScreenGrid();
}

async function handleStreamMenuClick(event) {
  const item = event.target.closest('[data-sm]');
  if (!item || item.classList.contains('disabled')) return;
  const peerId = streamMenuPeerId;
  const action = item.dataset.sm;
  const value = item.dataset.value;
  const reopen = () => { if (peerId && els.screenGrid.querySelector(`.screen-tile[data-participant-id="${cssEscape(peerId)}"]`)) { const r = els.streamContextMenu.getBoundingClientRect(); openStreamMenu(peerId, r.left, r.top); } };
  if (['res', 'fps', 'bitrate'].includes(action)) {
    if (action === 'res') screenResolution = normalizeScreenResolution(value);
    if (action === 'fps') screenFps = clampNumber(value, 60, 30, 60);
    if (action === 'bitrate') screenBitrateMbps = clampNumber(value, 12, 2, 40);
    persistScreenQuality();
    queuePersistClientSettings({ screenResolution, screenFps, screenBitrateMbps });
    syncScreenQualityControls(true);
    hideStreamMenu();
    await applyScreenCaptureQuality();
    toast(`Стрим: ${screenResolution === 'source' ? 'как у источника' : screenResolution} · ${screenFps} FPS · ${screenBitrateMbps} Мбит/с`);
    return;
  }
  if (action === 'priority') { hideStreamMenu(); await setScreenPriority(value); toast(value === 'resolution' ? 'При нехватке канала держим чёткость' : 'При нехватке канала держим плавность', 'muted'); return; }
  if (action === 'audio') { await toggleOwnStreamAudio(); reopen(); return; }
  if (action === 'audio-source') {
    screenAudioApp = String(value || '').slice(0, 64);
    localStorage.setItem('p2p-screen-audio-app', screenAudioApp);
    queuePersistClientSettings({ screenAudioApp });
    if (els.screenAudioAppSelect) refreshAudioApps().catch(() => {});
    hideStreamMenu();
    if (screenStream && currentScreenSourceType !== 'window') {
      try { await replaceLiveScreenAudio(true); } catch (error) { toast(`Звук не переключился: ${error.message}`, 'error'); }
      renderScreenGrid();
    }
    toast(screenAudioApp === '__system__' ? 'Звук трансляции: весь звук системы' : screenAudioApp ? `Звук трансляции: только ${screenAudioApp}` : 'Звук трансляции: звук приложений', 'muted');
    return;
  }
  hideStreamMenu();
  if (action === 'mute') { await runScreenAction('mute-stream', peerId); return; }
  if (action === 'switch') { await openScreenPicker('switch'); return; }
  if (action === 'more') { openLiveStreamSettings(); return; }
  if (action === 'stop') { await stopScreenShare(); return; }
  await runScreenAction(action, peerId);
}

// ---------------------------------------------------------------- zoom & pan
// Wheel over a stream zooms toward the cursor (up to x6); when zoomed, drag
// to move around. Nothing changes for the streamer: it is only this viewer's view.
const streamZoom = new Map(); // peerId -> { scale, x, y }
const STREAM_ZOOM_MAX = 6;

function applyStreamZoom(tile) {
  const id = tile?.dataset.participantId;
  const video = tile?.querySelector('video');
  if (!id || !video) return;
  const z = streamZoom.get(id) || { scale: 1, x: 0, y: 0 };
  const zoomed = z.scale > 1.001;
  video.style.transformOrigin = '0 0';
  video.style.transform = zoomed ? `translate(${z.x}px, ${z.y}px) scale(${z.scale})` : '';
  tile.classList.toggle('zoomed', zoomed);
  const badge = tile.querySelector('.zoom-badge');
  if (badge) badge.textContent = `${Math.round(z.scale * 100)}%`;
}

function zoomStreamAt(tile, nextScale, px, py) {
  const id = tile.dataset.participantId;
  const rect = tile.getBoundingClientRect();
  const z = streamZoom.get(id) || { scale: 1, x: 0, y: 0 };
  const scale = Math.max(1, Math.min(STREAM_ZOOM_MAX, nextScale));
  // keep the point under the cursor where it is
  let x = px - (px - z.x) * (scale / z.scale);
  let y = py - (py - z.y) * (scale / z.scale);
  x = Math.min(0, Math.max(rect.width - rect.width * scale, x));
  y = Math.min(0, Math.max(rect.height - rect.height * scale, y));
  if (scale <= 1.001) streamZoom.delete(id); else streamZoom.set(id, { scale, x, y });
  applyStreamZoom(tile);
}

function handleStreamZoomWheel(event) {
  const tile = event.target.closest('.screen-tile');
  if (!tile || event.target.closest('.screen-toolbar, .screen-label')) return;
  event.preventDefault();
  const rect = tile.getBoundingClientRect();
  const z = streamZoom.get(tile.dataset.participantId) || { scale: 1 };
  const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0022));
  zoomStreamAt(tile, z.scale * factor, event.clientX - rect.left, event.clientY - rect.top);
}

function handleStreamPanStart(event) {
  if (event.button !== 0) return;
  const tile = event.target.closest('.screen-tile');
  if (!tile || event.target.closest('.screen-toolbar, .screen-label')) return;
  const id = tile.dataset.participantId;
  const z = streamZoom.get(id);
  if (!z) return;
  event.preventDefault();
  const start = { px: event.clientX, py: event.clientY, x: z.x, y: z.y };
  tile.classList.add('panning');
  try { tile.setPointerCapture(event.pointerId); } catch {}
  const move = e => {
    const cur = streamZoom.get(id); if (!cur) return;
    const rect = tile.getBoundingClientRect();
    cur.x = Math.min(0, Math.max(rect.width - rect.width * cur.scale, start.x + e.clientX - start.px));
    cur.y = Math.min(0, Math.max(rect.height - rect.height * cur.scale, start.y + e.clientY - start.py));
    applyStreamZoom(tile);
  };
  const up = () => { tile.classList.remove('panning'); tile.removeEventListener('pointermove', move); tile.removeEventListener('pointerup', up); tile.removeEventListener('pointercancel', up); };
  tile.addEventListener('pointermove', move);
  tile.addEventListener('pointerup', up);
  tile.addEventListener('pointercancel', up);
}

function handleScreenGridDoubleClick(event) {
  if (event.target.closest('.screen-toolbar')) return;
  const tile = event.target.closest('.screen-tile');
  if (!tile) return;
  const peerId = tile.dataset.participantId;
  if (!peerId) return;
  if (fullscreenScreenPeerId === peerId) exitStreamFullscreen().catch(() => {});
  else enterStreamFullscreen(peerId).catch(error => toast(`Fullscreen не открылся: ${error.message}`, 'error'));
}

function renderControls() {
  const joined = Boolean(currentRoom);
  els.muteButton.disabled = !joined || serverMuted;
  els.deafenButton.disabled = !joined;
  els.screenButton.disabled = !joined;
  if (els.cameraButton) {
    els.cameraButton.disabled = !joined;
    els.cameraButton.classList.toggle('active', cameraOn);
    els.cameraButton.title = cameraOn ? 'Выключить камеру' : 'Включить камеру';
  }
  els.leaveButton.disabled = !joined;

  els.muteButton.classList.toggle('active-off', muted || serverMuted);
  els.muteButton.classList.toggle('server-locked', serverMuted);
  els.deafenButton.classList.toggle('active-off', deafened);
  els.screenButton.classList.toggle('active', Boolean(screenStream));

  // Controls are SVG-only since 2.7.2. Never touch the old text/icon spans here:
  // they no longer exist and caused the startup crash in 2.7.2.
  const micTitle = serverMuted ? 'Микрофон заблокирован сервером' : (muted ? 'Включить микрофон' : 'Выключить микрофон');
  const deafenTitle = deafened ? 'Включить звук' : 'Выключить звук';
  const screenTitle = screenStream ? 'Завершить трансляцию' : 'Начать трансляцию';
  els.screenButton.classList.toggle('stream-stop', Boolean(screenStream));
  els.muteButton.title = micTitle;
  els.muteButton.setAttribute('aria-label', micTitle);
  els.deafenButton.title = deafenTitle;
  els.deafenButton.setAttribute('aria-label', deafenTitle);
  els.screenButton.title = screenTitle;
  els.screenButton.setAttribute('aria-label', screenTitle);
  const screenLabel = els.screenButton.querySelector('.btn-label');
  if (screenLabel) screenLabel.textContent = screenStream ? 'Стоп' : 'Экран';
  renderVoiceDock();
}

// Sidebar "voice connected" panel: route, ping to the host, screen share and leave.
function renderVoiceDock() {
  if (!els.voiceDock) return;
  els.voiceDock.hidden = !currentRoom;
  if (!currentRoom) return;
  const rtt = Number.isFinite(serverRttMs) ? serverRttMs : null;
  const level = rtt === null ? 'wait' : rtt < 80 ? 'good' : rtt < 160 ? 'ok' : 'bad';
  els.voiceDock.dataset.level = level;
  if (els.voiceDockState) els.voiceDockState.textContent = socket?.connected ? 'Голос подключён' : 'Переподключение…';
  if (els.voiceDockRoom) els.voiceDockRoom.textContent = `${currentRoom.name}${rtt === null ? '' : ` · ${rtt} мс`}`;
  if (els.voiceDockSignal) els.voiceDockSignal.title = rtt === null ? 'Измеряю пинг до сервера' : `Пинг до сервера: ${rtt} мс`;
}

function renderQuality() {
  const connectedPeers = [...peers.values()].filter(peer => peer.pc.connectionState === 'connected');
  els.peerCount.textContent = String(connectedPeers.length);

  els.averageRtt.textContent = Number.isFinite(serverRttMs) ? `${serverRttMs} мс` : '—';
  renderVoiceDock();

  if (!connectedPeers.length) {
    if (currentRoom && currentRoomMediaMode() === 'auto') els.routeType.textContent = 'Авто';
    else if (currentRoom && currentRoomMediaMode() === 'p2p') els.routeType.textContent = 'P2P';
    else els.routeType.textContent = currentRoom ? 'Через сервер' : (compatibilityUpdateOnly ? 'UPDATE ONLY' : '—');
  } else {
    const mode = currentRoomMediaMode();
    if (mode === 'auto') { const relayLinks = connectedPeers.filter(peer => peer.relay).length; els.routeType.textContent = relayLinks ? 'Авто · сервер' : 'Авто · напрямую'; }
    else els.routeType.textContent = mode === 'p2p' ? 'P2P' : 'Через сервер';
  }
}

function renderRooms() {
  if (!publicRooms.length) {
    els.roomList.innerHTML = '<div class="rooms-empty"><strong>Пока пусто</strong><span>Создай первую комнату.</span></div>';
    return;
  }

  const speakerIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>';
  const lockIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
  const micOffIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M9 9v3a3 3 0 0 0 5 2.2M15 9.3V5a3 3 0 0 0-5.7-1.3M19 11a7 7 0 0 1-1.2 3.9M5 11a7 7 0 0 0 10.7 5.9M12 18v3"/></svg>';
  els.roomList.innerHTML = publicRooms.map(room => {
    const active = currentRoom?.id === room.id;
    const sub = room.locked ? 'Вход закрыт' : room.isPrivate ? 'По паролю' : room.persistent ? '' : 'Временная';
    // Concept B: the room you are in lists its people right under it, Discord-style.
    const members = active ? participants.map(p => `
        <button type="button" class="room-member ${p.speaking ? 'speaking' : ''}" data-profile-peer="${escapeHtml(p.id)}" title="${escapeHtml(p.name)}">
          <span class="room-member-avatar ${avatarExtraClass(p.avatarId)}" style="${avatarInlineStyle(p.avatarId, p.name, p.avatarData)}">${avatarContent(p.avatarId, p.name)}</span>
          <span class="room-member-name">${escapeHtml(p.name)}${p.id === socket?.id ? ' <em>вы</em>' : ''}</span>
          ${p.muted || p.serverMuted ? `<span class="room-member-flag" title="Микрофон выключен">${micOffIcon}</span>` : ''}
          ${p.screenSharing ? '<span class="live-badge">LIVE</span>' : ''}
        </button>`).join('') : '';
    return `
    <div class="room-group ${active ? 'active' : ''}">
      <button class="room-item ${active ? 'active' : ''} ${room.locked ? 'locked' : ''} ${room.persistent ? 'persistent-room' : 'temporary-room'}" data-room-id="${escapeHtml(room.id)}">
        <span class="room-item-icon">${room.isPrivate || room.locked ? lockIcon : speakerIcon}</span>
        <span class="room-item-main"><strong>${escapeHtml(room.name)}</strong>${sub ? `<em>${sub}</em>` : ''}</span>
        <span class="room-count">${room.participants ? `${room.participants}/${room.maxParticipants}` : ''}</span>
      </button>
      ${members ? `<div class="room-members">${members}</div>` : ''}
    </div>`;
  }).join('');

  els.roomList.querySelectorAll('.room-item').forEach(button => {
    button.addEventListener('click', () => joinRoomById(button.dataset.roomId));
  });
}

function participantName(peerId) {
  return participants.find(participant => participant.id === peerId)?.name || 'участником';
}

function peerConnectionLabel(peerId) {
  if (peerId === socket?.id) return 'Это вы';
  const peer = peers.get(peerId);
  if (!peer) return mediaSfu && !mediaSfu.connected ? 'Подключаюсь к серверу…' : 'Подключается…';
  const state = peer.pc.connectionState;
  if (state === 'connected') {
    if (peer.audioBytesReceived > 0) return 'Через сервер';
    const person = participants.find(p => p.id === peerId);
    return person?.muted || person?.serverMuted ? 'Через сервер · микрофон выключен' : 'Через сервер · пока не слышно';
  }
  return ({ new: 'Подключается…', connecting: 'Подключается…', disconnected: 'Связь потеряна, переподключаюсь…', failed: 'Не удалось подключить звук', closed: 'Отключён' })[state] || 'В комнате';
}


function openProfileCacheDb() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  if (!profileCacheDbPromise) profileCacheDbPromise = new Promise(resolve => {
    const request = indexedDB.open('pulsewire-profile-cache', 1);
    request.onupgradeneeded = () => { const db=request.result; if (!db.objectStoreNames.contains('profiles')) db.createObjectStore('profiles', { keyPath:'key' }); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
  return profileCacheDbPromise;
}
async function cacheParticipantProfiles(list=[]) {
  const db = await openProfileCacheDb(); if (!db) return;
  const tx=db.transaction('profiles','readwrite'), store=tx.objectStore('profiles');
  for (const participant of list) {
    const key=String(participant.profileKey||participant.id||''); if (!key) continue;
    store.put({ key, name:String(participant.name||'Участник'), avatarId:normalizeAvatarId(participant.avatarId), avatarData:normalizeAvatarData(participant.avatarData), lastSeen:Date.now() });
  }
}
async function hydrateParticipantProfilesFromCache(list=[]) {
  const db = await openProfileCacheDb(); if (!db || !Array.isArray(list) || !list.length) return false;
  const tx = db.transaction('profiles','readonly'), store = tx.objectStore('profiles');
  let changed = false;
  await Promise.all(list.map(participant => new Promise(resolve => {
    const key=String(participant.profileKey||'');
    if (!key || participant.avatarData || normalizeAvatarId(participant.avatarId)!=='custom') return resolve();
    const request=store.get(key);
    request.onsuccess=()=>{const cached=request.result;if(cached?.avatarData && Date.now()-Number(cached.lastSeen||0)<1000*60*60*24*45){participant.avatarData=normalizeAvatarData(cached.avatarData);changed=Boolean(participant.avatarData)||changed;}resolve();};
    request.onerror=()=>resolve();
  })));
  if (changed) { renderMembers(); renderVoiceGrid(); if (participantProfilePeerId) renderParticipantProfile(); }
  return changed;
}
function profileParticipant() { return participants.find(p=>p.id===participantProfilePeerId) || null; }
function handleParticipantProfileOpen(event) {
  if (event.target.closest('button,input,label,textarea,select,a')) return;
  const target=event.target.closest('[data-profile-peer]'); if (!target) return;
  const id=target.dataset.profilePeer; if (!id) return;
  openParticipantProfile(id);
}
function openParticipantProfile(peerId) { participantProfilePeerId=String(peerId||''); renderParticipantProfile(); showModal('participantProfileModal'); }
function renderParticipantProfile() {
  const p=profileParticipant(); if (!p || !els.participantProfileModal) { if (participantProfilePeerId) hideModal('participantProfileModal'); return; }
  const self=p.id===socket?.id, role=p.role || (p.id===currentRoom?.ownerId?'owner':(currentRoom?.admins||[]).includes(p.id)?'admin':'member');
  els.participantProfileName.textContent=p.name||'Участник';
  els.participantProfileRole.textContent=role==='owner'?'Владелец комнаты':role==='admin'?'Администратор':'Участник';
  els.participantProfileStatus.textContent=self?'Это вы':p.screenSharing?'В эфире · идёт трансляция':peerConnectionLabel(p.id);
  els.participantProfileId.textContent=`ID ${String(p.profileKey||p.id||'').slice(0,36)}`;
  els.participantProfileAvatar.className=`participant-profile-avatar avatar ${avatarExtraClass(p.avatarId)}`;
  els.participantProfileAvatar.dataset.avatarId=normalizeAvatarId(p.avatarId);
  els.participantProfileAvatar.style.cssText=avatarInlineStyle(p.avatarId,p.name,p.avatarData);
  els.participantProfileAvatar.innerHTML=avatarContent(p.avatarId,p.name);
  const hero=document.querySelector('.participant-profile-hero');
  if (hero) { hero.style.cssText=bannerStyle(p.banner); hero.classList.toggle('has-banner', isMediaRef(p.banner)); }
  const volume=self?100:getPeerVolumePercent(p.id);
  els.participantProfileVolumeWrap.hidden=self; els.participantProfileVolume.value=String(volume); els.participantProfileVolumeValue.textContent=`${volume}%`;
  els.participantProfileMuteButton.hidden=self; els.participantProfileMuteButton.textContent=locallyMutedProfilePeers.has(p.id)?'Вернуть звук':'Отключить локально';
  els.participantProfileWatchButton.hidden=self || !p.screenSharing; els.participantProfileWatchButton.textContent=ignoredScreenPeers.has(p.id)?'Смотреть стрим':'Перестать смотреть';
}
function handleParticipantProfileVolume() { const p=profileParticipant(); if (!p || p.id===socket?.id) return; const value=clampNumber(els.participantProfileVolume.value,100,0,300); els.participantProfileVolumeValue.textContent=`${value}%`; setPeerVolume(p.id,value); }
function toggleParticipantProfileLocalMute() { const p=profileParticipant(); if (!p || p.id===socket?.id) return; if (locallyMutedProfilePeers.has(p.id)) locallyMutedProfilePeers.delete(p.id); else locallyMutedProfilePeers.add(p.id); applyPeerVolume(p.id); renderParticipantProfile(); }
async function watchParticipantProfileStream() { const p=profileParticipant(); if (!p || p.id===socket?.id || !p.screenSharing) return; if (ignoredScreenPeers.has(p.id)) await resumeWatchingStream(p.id); else await stopWatchingStream(p.id); renderParticipantProfile(); }
async function copyParticipantProfileId() { const p=profileParticipant(); if (!p) return; const value=String(p.profileKey||p.id||''); try { await navigator.clipboard.writeText(value); toast('ID участника скопирован','muted'); } catch { toast(value,'muted'); } }

function normalizeNoiseMode(value) {
  const mode = String(value || '').toLowerCase();
  if (mode === 'raw' || mode === 'off') return 'raw';
  if (['deep','strong','ai-nuclear','enhanced'].includes(mode)) return 'deep';
  return 'standard';
}

function clampNumber(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function showModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  // A hidden OWNER password input once kept keyboard focus after takeover and
  // swallowed typing from the rest of the application. `inert` makes hidden
  // dialogs incapable of receiving focus/input at all.
  modal.inert = false;
  modal.removeAttribute('aria-hidden');
  modal.classList.add('visible');
}

function hideModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  const active = document.activeElement;
  if (active && modal.contains(active) && typeof active.blur === 'function') active.blur();
  modal.classList.remove('visible');
  if (id === 'settingsModal' && settingsActiveTab === 'camera') stopCameraPreview();
  modal.inert = true;
  modal.setAttribute('aria-hidden', 'true');
  if (id === 'ownerTakeoverModal') {
    ownerTakeoverPending = false;
    clearTimeout(ownerTakeoverTimer);
    ownerTakeoverTimer = null;
    if (currentRoom && sideTab === 'chat') requestAnimationFrame(() => els.chatInput?.focus());
  }
}

function normalizeRoomId(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
}

function initials(value) {
  const parts = String(value || '?').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return parts.slice(0, 2).map(part => part[0]).join('').toUpperCase();
}

function avatarHue(value) {
  let hash = 0;
  for (const char of String(value || '')) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return Math.abs(hash) % 360;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function cssEscape(value) {
  return window.CSS?.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}


// UI sounds (Kenney "Interface Sounds", CC0). Decoded once into AudioBuffers so
// rapid toggles overlap cleanly instead of restarting an <audio> element.
const UI_SOUND_FILES = {
  'mic-on': '/sounds/mic-on.wav', 'mic-off': '/sounds/mic-off.wav',
  'deafen-on': '/sounds/deafen-on.wav', 'deafen-off': '/sounds/deafen-off.wav',
  join: '/sounds/join.wav', leave: '/sounds/leave.wav', message: '/sounds/message.wav',
  'stream-start': '/sounds/stream-start.wav', 'stream-stop': '/sounds/stream-stop.wav',
  'viewer-join': '/sounds/viewer-join.wav', 'viewer-leave': '/sounds/viewer-leave.wav'
};
const UI_SOUND_GAIN = { 'mic-on': .42, 'mic-off': .42, 'deafen-on': .45, 'deafen-off': .45, join: .40, leave: .40, message: .30, 'stream-start': .36, 'stream-stop': .36, 'viewer-join': .38, 'viewer-leave': .34 };
let uiSoundContext = null;
const uiSoundBuffers = new Map();
function uiSoundCtx() {
  if (!uiSoundContext || uiSoundContext.state === 'closed') uiSoundContext = new AudioContext({ latencyHint: 'interactive' });
  return uiSoundContext;
}
async function loadUiSound(kind) {
  if (uiSoundBuffers.has(kind)) return uiSoundBuffers.get(kind);
  const url = UI_SOUND_FILES[kind]; if (!url) return null;
  const pending = fetch(url).then(r => r.arrayBuffer()).then(data => uiSoundCtx().decodeAudioData(data)).catch(() => null);
  uiSoundBuffers.set(kind, pending);
  return pending;
}
function preloadUiSounds() { for (const kind of Object.keys(UI_SOUND_FILES)) loadUiSound(kind); }
async function playUiSound(kind, gainScale = 1) {
  try {
    const ctx = uiSoundCtx();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const buffer = await loadUiSound(kind); if (!buffer) return;
    const source = ctx.createBufferSource(); source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(.8, (UI_SOUND_GAIN[kind] || .35) * gainScale * Math.min(1.4, masterOutputPercent / 100)));
    source.connect(gain); gain.connect(ctx.destination);
    if (outputDeviceId && typeof ctx.setSinkId === 'function' && ctx.sinkId !== outputDeviceId) ctx.setSinkId(outputDeviceId).catch(() => {});
    source.start();
  } catch {}
}
setTimeout(preloadUiSounds, 1500);

function playControlSound(kind) {
  if (!controlSoundsEnabled) return;
  playUiSound(kind);
}

function normalizeHotkeys(value) {
  const next = { ...DEFAULT_HOTKEYS };
  if (value && typeof value === 'object') for (const action of Object.keys(DEFAULT_HOTKEYS)) {
    const raw = String(value[action] || '').trim(); if (raw && raw.length <= 64) next[action] = raw;
  }
  return next;
}
function formatHotkey(accelerator) { return String(accelerator || '').replace('CommandOrControl','Ctrl/Cmd').replaceAll('+',' + '); }
function renderHotkeyInputs() {
  hotkeys = normalizeHotkeys(hotkeys);
  const map = { mute:els.hotkeyMuteInput, deafen:els.hotkeyDeafenInput, screen:els.hotkeyScreenInput };
  for (const [action,input] of Object.entries(map)) if (input) { input.value = formatHotkey(hotkeys[action]); input.title = hotkeys[action]; }
}
function eventToAccelerator(event) {
  const keyRaw = String(event.key || '');
  if (['Control','Shift','Alt','Meta'].includes(keyRaw)) return '';
  const parts=[];
  if (event.ctrlKey || event.metaKey) parts.push('CommandOrControl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  let key=keyRaw;
  if (/^[a-z0-9]$/i.test(key)) key=key.toUpperCase();
  else if (/^F([1-9]|1[0-2])$/i.test(key)) key=key.toUpperCase();
  else key=({ ' ':'Space','ArrowUp':'Up','ArrowDown':'Down','ArrowLeft':'Left','ArrowRight':'Right','PageUp':'PageUp','PageDown':'PageDown','Home':'Home','End':'End','Insert':'Insert','Delete':'Delete','Enter':'Enter' })[key] || '';
  if (!key) return '';
  if (!parts.length && !/^F\d+$/.test(key)) return '';
  parts.push(key); return parts.join('+');
}
async function handleHotkeyCapture(event) {
  const input=event.target.closest?.('.hotkey-input'); if(!input)return;
  event.preventDefault(); event.stopPropagation();
  const action=input.dataset.hotkeyAction; if(!DEFAULT_HOTKEYS[action])return;
  if(event.key==='Escape'){input.blur();return;}
  if(event.key==='Backspace'){hotkeys[action]=DEFAULT_HOTKEYS[action];renderHotkeyInputs();await persistAndApplyHotkeys();return;}
  const accel=eventToAccelerator(event); if(!accel){if(els.hotkeyStatus){els.hotkeyStatus.textContent='Нужно сочетание с Ctrl/Cmd или Alt. F1–F12 можно использовать отдельно.';els.hotkeyStatus.classList.add('error');}return;}
  for(const [other,val] of Object.entries(hotkeys)) if(other!==action&&val===accel){if(els.hotkeyStatus){els.hotkeyStatus.textContent='Такое сочетание уже занято другим действием PulseWire.';els.hotkeyStatus.classList.add('error');}return;}
  hotkeys[action]=accel;renderHotkeyInputs();await persistAndApplyHotkeys();input.blur();
}
async function persistAndApplyHotkeys(){
  localStorage.setItem('pulsewire-hotkeys',JSON.stringify(hotkeys));queuePersistClientSettings({hotkeys});await applyGlobalHotkeys();
}
async function applyGlobalHotkeys(){
  if(!window.desktopApi?.setShortcuts)return;
  try{const result=await window.desktopApi.setShortcuts(hotkeys);const failed=Object.entries(result?.registered||{}).filter(([,ok])=>!ok).map(([action])=>action);if(els.hotkeyStatus){els.hotkeyStatus.classList.toggle('error',failed.length>0);els.hotkeyStatus.textContent=failed.length?`Не удалось зарегистрировать: ${failed.join(', ')}. Возможно, сочетание занято системой.`:'Глобальные хоткеи зарегистрированы.';}}catch(error){if(els.hotkeyStatus){els.hotkeyStatus.classList.add('error');els.hotkeyStatus.textContent=`Хоткеи: ${error.message}`;}}
}
function resetHotkeys(){hotkeys={...DEFAULT_HOTKEYS};renderHotkeyInputs();persistAndApplyHotkeys();}
function handleGlobalShortcutAction(action){
  if(action==='mute') return toggleMute();
  if(action==='deafen') return toggleDeafen();
  if(action==='screen') return currentRoom ? toggleScreenShare() : toast('Сначала войди в комнату','error');
}

function playPresenceSound(joined) {
  if (deafened) return;
  playUiSound(joined ? 'join' : 'leave');
}

function notifyPresenceEvent(name, joined) {
  if (!window.desktopApi?.notify) return;
  // In the foreground the in-app toast is enough. Native Windows notifications
  // are useful when PulseWire is minimized or sitting behind a game.
  if (!windowBackgrounded && !document.hidden && document.hasFocus()) return;
  const roomName = currentRoom?.name ? ` · ${currentRoom.name}` : '';
  window.desktopApi.notify({
    title: joined ? 'Участник подключился' : 'Участник вышел',
    body: `${String(name || 'Участник')}${roomName}`
  }).catch?.(() => {});
}

function toast(message, type = 'default') {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  els.toastContainer.appendChild(item);
  requestAnimationFrame(() => item.classList.add('visible'));
  setTimeout(() => {
    item.classList.remove('visible');
    setTimeout(() => item.remove(), 220);
  }, 2800);
}


// v1.4.6 — custom range renderer. Native Chromium range fill leaves visible
// half-thumb tails at 0/100. We render the track ourselves and extend the input
// by half the custom thumb so the thumb CENTER lands on the layout endpoints.
function updateRangeVisual(input) {
  if (!(input instanceof HTMLInputElement) || input.type !== 'range') return;
  const min = Number.isFinite(Number(input.min)) ? Number(input.min) : 0;
  const max = Number.isFinite(Number(input.max)) ? Number(input.max) : 100;
  const value = Number(input.value);
  const pct = max === min ? 0 : Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
  input.style.setProperty('--range-progress', `${pct}%`);
}
// Sliders set from code (settings load, presets) never fire 'input', so the
// filled part stayed at the old value. Hook the value setter once for all.
(() => {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (!desc?.set) return;
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    ...desc,
    set(next) { desc.set.call(this, next); if (this.type === 'range') updateRangeVisual(this); }
  });
})();

function refreshRangeVisuals(root = document) {
  root.querySelectorAll?.('input[type="range"]').forEach(updateRangeVisual);
}
document.addEventListener('input', event => updateRangeVisual(event.target), true);
document.addEventListener('change', event => updateRangeVisual(event.target), true);
const rangeObserver = new MutationObserver(records => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (!(node instanceof Element)) continue;
      if (node.matches?.('input[type="range"]')) updateRangeVisual(node);
      refreshRangeVisuals(node);
    }
  }
});
rangeObserver.observe(document.documentElement, { childList: true, subtree: true });
queueMicrotask(() => refreshRangeVisuals());
setTimeout(() => refreshRangeVisuals(), 400);

// 3.1: filled slider tracks (CSS reads --pw-fill). Values are also set from code,
// so a cheap periodic sync keeps them right without hooking every setter.
function syncRangeFill(input) {
  const min = Number(input.min || 0), max = Number(input.max || 100), value = Number(input.value);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--pw-fill', `${Math.max(0, Math.min(100, pct))}%`);
}
document.addEventListener('input', event => { if (event.target?.type === 'range') syncRangeFill(event.target); }, true);
setInterval(() => { document.querySelectorAll('input[type=range]').forEach(syncRangeFill); }, 400);

// Live stream diagnostics refresh while the quality dialog is open.
setInterval(() => { if (screenStream && document.getElementById('streamSettingsModal')?.classList.contains('visible')) updateActualScreenQuality(); }, 1000);

// Stream tile labels: actual received (viewer) / sent (streamer) resolution and FPS.
async function refreshStreamQualityLabels() {
  for (const tile of els.screenGrid?.querySelectorAll('.screen-tile') || []) {
    const peerId = tile.dataset.participantId;
    const quality = tile.querySelector('.screen-quality');
    if (!quality) continue;
    try {
      let line = '';
      if (peerId === socket?.id) {
        const sender = [...outgoingScreens.values()].find(state => state.videoSender)?.videoSender;
        const report = sender ? await sender.getStats() : null;
        report?.forEach(stat => {
          if (stat.type === 'outbound-rtp' && stat.kind === 'video' && stat.frameWidth) {
            line = `${stat.frameWidth}×${stat.frameHeight} · ${Math.round(stat.framesPerSecond || 0)} FPS · ${screenBitrateMbps} Мбит/с`;
          }
        });
      } else {
        const incoming = getIncomingScreen(peerId);
        const report = incoming ? await incoming.pc.getStats() : null;
        report?.forEach(stat => {
          if (stat.type === 'inbound-rtp' && stat.kind === 'video' && stat.frameWidth) {
            const prev = incoming.lastStat;
            const kbps = prev ? Math.round(((stat.bytesReceived - prev.bytes) * 8) / Math.max(1, stat.timestamp - prev.ts)) : 0;
            incoming.lastStat = { bytes: stat.bytesReceived, ts: stat.timestamp };
            line = `${stat.frameWidth}×${stat.frameHeight} · ${Math.round(stat.framesPerSecond || 0)} FPS${kbps ? ` · ${(kbps / 1000).toFixed(1)} Мбит/с` : ''}${incoming.sfu ? ' · через хост' : ''}`;
          }
        });
      }
      if (line) {
        quality.textContent = line;
        quality.dataset.live = '1';
      }
    } catch {}
  }
}
setInterval(() => { refreshStreamQualityLabels().catch(() => {}); }, 1000);
