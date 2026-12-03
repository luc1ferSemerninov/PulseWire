//! PulseWire core: everything a PulseWire *host* needs, with no GUI dependencies.
//!
//! * [`signalling`] — rooms, chat, moderation, presence and WebRTC signalling over WebSocket.
//! * [`turn`] — embedded TURN/STUN relay with per-launch random credentials.
//! * [`host`] — glue that starts signalling + TURN together the way the desktop
//!   "Стать хостом" button and the headless `pulsewire-host` binary do.

pub mod host;
pub mod media_store;
pub mod net;
pub mod sfu;
pub mod signalling;
pub mod turn;
pub mod util;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
