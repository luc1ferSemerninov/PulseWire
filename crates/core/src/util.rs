use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::{Rng, RngCore};

/// JavaScript `Math.round` (half rounds towards +infinity).
pub fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// The original `clamp`: non-finite input collapses to `min`.
pub fn clamp(v: f64, min: f64, max: f64) -> f64 {
    if !v.is_finite() {
        return min;
    }
    v.max(min).min(max)
}

/// `crypto.randomInt(max)` with the same `max(1, max)` guard.
pub fn rand_int(max: u32) -> u32 {
    rand::thread_rng().gen_range(0..max.max(1))
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    b
}

pub fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// `${prefix}_${randomBytes(7).toString('base64url')}`
pub fn random_id(prefix: &str) -> String {
    format!("{}_{}", prefix, base64url(&random_bytes(7)))
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Truncate to at most `n` UTF-16-ish characters (we use Unicode scalar values).
pub fn take_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Collapse runs of whitespace into a single space (JS `.replace(/\s+/g, ' ')`).
pub fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !in_ws {
                out.push(' ');
            }
            in_ws = true;
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

/// Compare dotted versions like `compareAppVersions` in the Electron main process.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |s: &str| -> Vec<i64> { s.split(['.', '-']).map(|p| p.trim().parse::<i64>().unwrap_or(0)).collect() };
    let (pa, pb) = (parse(a), parse(b));
    for i in 0..pa.len().max(pb.len()) {
        let d = pa.get(i).copied().unwrap_or(0).cmp(&pb.get(i).copied().unwrap_or(0));
        if d != std::cmp::Ordering::Equal {
            return d;
        }
    }
    std::cmp::Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rounding_matches_js() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(-2.6), -3.0);
    }
    #[test]
    fn versions() {
        assert_eq!(compare_versions("3.0.1", "3.0.0"), std::cmp::Ordering::Greater);
        assert_eq!(compare_versions("2.7.19", "3.0.0"), std::cmp::Ordering::Less);
        assert_eq!(compare_versions("3.0", "3.0.0"), std::cmp::Ordering::Equal);
    }
}
