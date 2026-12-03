// PulseWire desktop bridge (injected by the Rust shell before any page script).
// Recreates the `window.desktopApi` surface the Electron preload used to expose,
// talking to the Rust side over the token-protected loopback UI server.
(() => {
  const ORIGIN = '__PW_ORIGIN__';
  const TOKEN = '__PW_TOKEN__';
  if (window.location.origin !== ORIGIN || window.desktopApi) return;

  const listeners = new Map();
  const on = (channel, callback) => {
    if (typeof callback !== 'function') return () => {};
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(callback);
    return () => listeners.get(channel)?.delete(callback);
  };
  const emit = (channel, payload) => {
    for (const callback of listeners.get(channel) || []) {
      try { callback(payload); } catch (error) { console.error('[desktopApi]', channel, error); }
    }
  };

  async function call(command, arg) {
    const response = await fetch(`${ORIGIN}/__desktop/${command}`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-pulsewire-token': TOKEN },
      body: JSON.stringify(arg === undefined ? null : arg)
    });
    let body = null;
    try { body = await response.json(); } catch {}
    if (!response.ok || !body || body.ok !== true) throw new Error(body?.error || `desktop ${command}: HTTP ${response.status}`);
    return body.result;
  }

  let socket = null;
  let retry = 250;
  const decoder = new TextDecoder();
  function connectEvents() {
    try {
      socket = new WebSocket(`${ORIGIN.replace(/^http/, 'ws')}/__desktop/events?token=${encodeURIComponent(TOKEN)}`);
    } catch { setTimeout(connectEvents, retry); return; }
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => { retry = 250; };
    socket.onmessage = message => {
      if (typeof message.data === 'string') {
        let event = null;
        try { event = JSON.parse(message.data); } catch { return; }
        if (event?.channel) emit(event.channel, event.payload);
        return;
      }
      // Binary frame: [u8 sessionId length][sessionId utf8][s16le stereo PCM]
      const bytes = new Uint8Array(message.data);
      if (bytes.length < 2) return;
      const idLength = bytes[0];
      const sessionId = decoder.decode(bytes.subarray(1, 1 + idLength));
      emit('desktop:process-audio-data', { sessionId, data: bytes.subarray(1 + idLength) });
    };
    socket.onclose = () => { setTimeout(connectEvents, retry); retry = Math.min(retry * 2, 4000); };
  }
  connectEvents();

  window.desktopApi = Object.freeze({
    runtime: 'tauri',
    getInfo: () => call('get-info'),
    getLocalHostStatus: () => call('host-status'),
    startLocalHost: () => call('host-start'),
    getSettings: () => call('settings-get'),
    setSettings: patch => call('settings-set', patch),
    getScreenSources: () => call('get-sources'),
    getAudioApps: () => call('audio-apps'),
    selectScreenSource: selection => call('select-source', selection),
    startProcessAudio: payload => call('process-audio-start', payload),
    stopProcessAudio: sessionId => call('process-audio-stop', String(sessionId || '')),
    onProcessAudioData: callback => on('desktop:process-audio-data', callback),
    onProcessAudioState: callback => on('desktop:process-audio-state', payload => callback(payload || {})),
    nativeScreenSupported: () => call('native-screen-supported'),
    getNativeScreenSources: () => call('native-screen-sources'),
    nativeScreenStart: options => call('native-screen-start', options),
    nativeScreenAnswer: sdp => call('native-screen-answer', { sdp: String(sdp || '') }),
    nativeScreenIce: candidate => call('native-screen-ice', candidate),
    nativeScreenUpdate: patch => call('native-screen-update', patch),
    nativeScreenStats: () => call('native-screen-stats'),
    nativeScreenStop: sessionId => call('native-screen-stop', String(sessionId || '')),
    onNativeScreenState: callback => on('native-screen:state', payload => callback(payload || {})),
    notify: payload => call('notify', payload),
    setWindowFullscreen: enabled => call('set-fullscreen', Boolean(enabled)),
    setZoomPercent: percent => call('set-zoom', Number(percent)),
    setShortcuts: shortcuts => call('shortcuts-set', shortcuts),
    onShortcutAction: callback => on('shortcut:action', action => callback(String(action || ''))),
    checkUpdate: server => call('update-check', String(server || '')),
    installUpdate: payload => call('update-install', payload),
    triggerAutoUpdate: server => call('update-auto', String(server || '')),
    getAutoUpdateStatus: () => call('update-auto-status'),
    onAutoUpdateState: callback => on('update:auto-state', payload => callback(payload || {})),
    onUpdateProgress: callback => on('update:progress', payload => callback(payload || {})),
    onWindowVisibilityChanged: callback => on('window:visibility-changed', hidden => callback(Boolean(hidden))),
    onWindowFullscreenChanged: callback => on('window:fullscreen-changed', enabled => callback(Boolean(enabled)))
  });
})();
