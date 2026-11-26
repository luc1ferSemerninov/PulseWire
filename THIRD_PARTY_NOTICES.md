# Third-party notices

PulseWire 3.x is written in Rust and uses the following major open-source components. Their respective upstream licenses apply.

- **Tauri 2** (MIT / Apache-2.0) — desktop shell; renders the UI in Microsoft Edge **WebView2** (Chromium), which provides WebRTC voice, screen capture and peer-to-peer media transport.
- **webrtc-rs `turn`** (MIT / Apache-2.0) — embedded TURN/STUN relay started by «Стать хостом» and by `pulsewire-host`.
- **tokio**, **axum**, **hyper** (MIT) — async runtime, HTTP and WebSocket servers.
- **windows-rs** (MIT / Apache-2.0) — WASAPI process-loopback capture and window enumeration.
- **serde / serde_json**, **reqwest**, **zip**, **scrypt**, **sha1 / sha2** (MIT / Apache-2.0).

Full dependency list: `cargo tree` or `Cargo.lock`.
