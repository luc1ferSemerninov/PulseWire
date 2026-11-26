use std::net::{IpAddr, Ipv4Addr};

/// Active, non-loopback, non-link-local IPv4 addresses ordered the way the
/// Electron host ordered them: Radmin VPN (26.x) first, then private LAN, then the rest.
pub fn local_ipv4_addresses() -> Vec<Ipv4Addr> {
    let mut out: Vec<Ipv4Addr> = Vec::new();
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            if iface.is_loopback() {
                continue;
            }
            if let IpAddr::V4(v4) = iface.ip() {
                if v4.is_link_local() || v4.is_unspecified() || out.contains(&v4) {
                    continue;
                }
                out.push(v4);
            }
        }
    }
    let score = |a: &Ipv4Addr| -> u8 {
        let o = a.octets();
        if o[0] == 26 {
            0
        } else if a.is_private() {
            1
        } else {
            2
        }
    };
    out.sort_by(|a, b| score(a).cmp(&score(b)).then_with(|| a.to_string().cmp(&b.to_string())));
    out
}
