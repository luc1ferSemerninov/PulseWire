//! Profile pictures and banners (animated GIF / WebP included) kept by the host.
//!
//! Participants carry only a short reference (`media:<16 hex>`) in their profile;
//! the picture itself is uploaded once (`POST /media`) and fetched by everyone
//! with a long cache (`GET /media/<id>`). Sending a multi-hundred-KB GIF inside
//! every room-state broadcast (several per second while people talk) would not
//! scale. Memory only: clients re-upload after a host restart (they keep the
//! original), so nothing is written to disk.

use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

pub const MAX_MEDIA_BYTES: usize = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;

pub struct MediaStore {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    items: HashMap<String, (&'static str, Vec<u8>)>,
    order: VecDeque<String>,
    total: usize,
}

/// MIME type from the file's magic bytes; only still / animated images pass.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

impl Default for MediaStore {
    fn default() -> Self {
        MediaStore { inner: Mutex::new(Inner::default()) }
    }
}

impl MediaStore {
    /// Stores the image and returns its id (same bytes -> same id).
    pub fn put(&self, bytes: Vec<u8>) -> Result<String, &'static str> {
        if bytes.is_empty() || bytes.len() > MAX_MEDIA_BYTES {
            return Err("картинка больше 4 МБ");
        }
        let mime = sniff(&bytes).ok_or("нужен GIF, WebP, PNG или JPEG")?;
        let id: String = Sha256::digest(&bytes).iter().take(8).map(|b| format!("{b:02x}")).collect();
        let mut inner = self.inner.lock().unwrap();
        if inner.items.contains_key(&id) {
            return Ok(id);
        }
        while inner.total + bytes.len() > MAX_TOTAL_BYTES {
            let Some(old) = inner.order.pop_front() else { break };
            if let Some((_, b)) = inner.items.remove(&old) {
                inner.total -= b.len();
            }
        }
        inner.total += bytes.len();
        inner.order.push_back(id.clone());
        inner.items.insert(id.clone(), (mime, bytes));
        Ok(id)
    }

    pub fn get(&self, id: &str) -> Option<(&'static str, Vec<u8>)> {
        self.inner.lock().unwrap().items.get(id).cloned()
    }
}

/// `media:<16 hex>` reference used in profiles.
pub fn is_media_ref(v: &str) -> bool {
    v.len() == 22 && v.starts_with("media:") && v[6..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stores_and_dedupes_images() {
        let store = MediaStore::default();
        let gif = b"GIF89a\x01\x00\x01\x00rest".to_vec();
        let id = store.put(gif.clone()).unwrap();
        assert_eq!(store.put(gif).unwrap(), id);
        assert_eq!(store.get(&id).unwrap().0, "image/gif");
        assert!(store.put(b"<html>".to_vec()).is_err());
        assert!(is_media_ref(&format!("media:{id}")));
        assert!(!is_media_ref("media:XYZ"));
    }
}
