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

/// A media UDP socket that survives Windows quirks:
/// * `SIO_UDP_CONNRESET` off — otherwise one ICMP "port unreachable" (a viewer
///   that just left) makes the next `recv` fail with WSAECONNRESET (10054) and
///   kills the whole receive loop of a shared socket;
/// * large kernel buffers — a 1080p keyframe arrives as a burst of ~100 packets
///   and the 64 KB Windows default silently drops part of it.
pub fn media_udp_socket(addr: std::net::SocketAddr) -> std::io::Result<tokio::net::UdpSocket> {
    let domain = if addr.is_ipv4() { socket2::Domain::IPV4 } else { socket2::Domain::IPV6 };
    let sock = socket2::Socket::new(domain, socket2::Type::DGRAM, Some(socket2::Protocol::UDP))?;
    let _ = sock.set_recv_buffer_size(8 * 1024 * 1024);
    let _ = sock.set_send_buffer_size(8 * 1024 * 1024);
    #[cfg(windows)]
    disable_udp_connreset(&sock);
    sock.set_nonblocking(true)?;
    sock.bind(&addr.into())?;
    tokio::net::UdpSocket::from_std(sock.into())
}

#[cfg(windows)]
fn disable_udp_connreset(sock: &socket2::Socket) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{WSAIoctl, SIO_UDP_CONNRESET, SOCKET};
    let mut enabled: u32 = 0;
    let mut returned: u32 = 0;
    unsafe {
        WSAIoctl(
            sock.as_raw_socket() as SOCKET,
            SIO_UDP_CONNRESET,
            &mut enabled as *mut u32 as *mut core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
            None,
        );
    }
}
