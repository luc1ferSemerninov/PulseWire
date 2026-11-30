# Third-party notices

PulseWire 3.x is written in Rust and uses the following major open-source components. Their respective upstream licenses apply.

- **Tauri 2** (MIT / Apache-2.0) — desktop shell; renders the UI in Microsoft Edge **WebView2** (Chromium), which provides WebRTC voice, screen capture and peer-to-peer media transport.
- **webrtc-rs `turn`** (MIT / Apache-2.0) — embedded TURN/STUN relay started by «Стать хостом» and by `pulsewire-host`.
- **tokio**, **axum**, **hyper** (MIT) — async runtime, HTTP and WebSocket servers.
- **windows-rs** (MIT / Apache-2.0) — WASAPI process-loopback capture and window enumeration.
- **serde / serde_json**, **reqwest**, **zip**, **scrypt**, **sha1 / sha2** (MIT / Apache-2.0).

- **RNNoise** (BSD-3-Clause, Xiph.Org / Jean-Marc Valin) via **@shiguredo/rnnoise-wasm** (Apache-2.0) and **@sapphi-red/web-noise-suppressor** 0.3.5 (MIT) — neural microphone noise suppression, `public/vendor/rnnoise/`.
- **webrtc-rs `webrtc`** 0.13 (MIT / Apache-2.0) — the screen-share SFU inside the host.
- UI sounds in `public/sounds/` (except `nastina-meow-*`) are synthesized by `scripts/gen-sounds.mjs` (part of PulseWire).
- Cat meows `public/sounds/nastina-meow-1..4.wav` are cut from "Weibliche Britisch Kurzhaar will Futter C1277 MIAUEN.wav" by PantheraLeo1359531, Wikimedia Commons, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/) — trimmed, faded and normalized.
- Cat meow `public/sounds/nastina-meow-5.wav` is cut from "Meow of a Siamese cat - freemaster2.wav" (freesound.org user freemaster2), Wikimedia Commons, CC0.

- **Onest** font (SIL Open Font License 1.1, The Onest Project Authors) — UI typeface, `public/fonts/onest/` (license: `OFL.txt` there).

Full dependency list: `cargo tree` or `Cargo.lock`.
