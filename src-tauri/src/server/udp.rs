use crate::audio::AudioIngress;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::thread;

pub const DEFAULT_UDP_PORT: u16 = 8444;
pub const UDP_MAGIC: u32 = 0x4D59_4B45; // "MYKE"
pub const UDP_HEADER_LEN: usize = 12;

/// Parses and authenticates a raw little-endian UDP PCM packet:
/// - `[0..4]`  u32 magic (`0x4D594B45`)
/// - `[4..8]`  u32 `udp_session_id` (must be non-zero and match `expected_session_id`)
/// - `[8..12]` u32 `seq`
/// - `[12..]`  i16 LE mono PCM samples (typically 480 samples = 10 ms @ 48 kHz)
///
/// Returns `Some(seq)` and populates `out_samples` on success, or `None` if invalid/unauthorized.
pub fn parse_udp_pcm_packet(
    buf: &[u8],
    expected_session_id: u32,
    out_samples: &mut Vec<f32>,
) -> Option<u32> {
    if expected_session_id == 0 {
        return None;
    }
    if buf.len() <= UDP_HEADER_LEN || (buf.len() - UDP_HEADER_LEN) % 2 != 0 {
        return None;
    }
    let magic = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if magic != UDP_MAGIC {
        return None;
    }
    let session_id = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if session_id != expected_session_id {
        return None;
    }
    let seq = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);

    let pcm_bytes = &buf[UDP_HEADER_LEN..];
    out_samples.clear();
    out_samples.reserve(pcm_bytes.len() / 2);
    for chunk in pcm_bytes.chunks_exact(2) {
        let s = i16::from_le_bytes([chunk[0], chunk[1]]);
        out_samples.push(s as f32 / 32768.0);
    }
    Some(seq)
}

/// Binds a local UDP receiver on `0.0.0.0:8444` (falling back to an ephemeral port if busy)
/// and spawns a dedicated background thread pushing authenticated PCM frames into `audio_ingress`.
/// Returns the bound port, or `0` if binding failed.
pub fn spawn_udp_receiver(
    audio_ingress: AudioIngress,
    udp_session_id: Arc<AtomicU32>,
) -> u16 {
    let socket = match UdpSocket::bind(("0.0.0.0", DEFAULT_UDP_PORT))
        .or_else(|_| UdpSocket::bind(("0.0.0.0", 0)))
    {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Failed to bind UDP audio receiver: {}", e);
            return 0;
        }
    };
    let bound_port = socket.local_addr().map(|a| a.port()).unwrap_or(0);
    if bound_port == 0 {
        return 0;
    }

    let _ = thread::Builder::new()
        .name("myke-udp-rx".to_string())
        .spawn(move || {
            let mut buf = [0u8; 4096];
            let mut samples = Vec::with_capacity(480);
            loop {
                match socket.recv(&mut buf) {
                    Ok(n) => {
                        let expected = udp_session_id.load(Ordering::Relaxed);
                        if let Some(seq) = parse_udp_pcm_packet(&buf[..n], expected, &mut samples) {
                            audio_ingress.push_pcm_frame(seq, &samples);
                        }
                    }
                    Err(e) => {
                        if e.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        // On Windows, ICMP port-unreachable can occasionally surface as ConnectionReset
                        if e.kind() == std::io::ErrorKind::ConnectionReset {
                            continue;
                        }
                        eprintln!("UDP audio receiver error: {}", e);
                    }
                }
            }
        });

    bound_port
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_packet(magic: u32, session_id: u32, seq: u32, pcm: &[i16]) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(UDP_HEADER_LEN + pcm.len() * 2);
        pkt.extend_from_slice(&magic.to_le_bytes());
        pkt.extend_from_slice(&session_id.to_le_bytes());
        pkt.extend_from_slice(&seq.to_le_bytes());
        for &s in pcm {
            pkt.extend_from_slice(&s.to_le_bytes());
        }
        pkt
    }

    #[test]
    fn parse_udp_packet_validates_magic_session_and_decodes_pcm() {
        let pcm = [0_i16, 16384, -16384, 32767, -32768];
        let pkt = build_packet(UDP_MAGIC, 0xCAFE_BABE, 42, &pcm);
        let mut out = Vec::new();

        let seq = parse_udp_pcm_packet(&pkt, 0xCAFE_BABE, &mut out).expect("valid packet");
        assert_eq!(seq, 42);
        assert_eq!(out.len(), 5);
        assert!((out[0] - 0.0).abs() < 1e-6);
        assert!((out[1] - 0.5).abs() < 1e-5);
        assert!((out[2] + 0.5).abs() < 1e-5);
        assert!((out[3] - (32767.0 / 32768.0)).abs() < 1e-5);
        assert!((out[4] + 1.0).abs() < 1e-6);

        // Wrong session_id is rejected
        assert!(parse_udp_pcm_packet(&pkt, 0xDEAD_BEEF, &mut out).is_none());
        // Session_id == 0 (disconnected) is rejected
        assert!(parse_udp_pcm_packet(&pkt, 0, &mut out).is_none());
        // Wrong magic is rejected
        let bad_magic = build_packet(0x1234_5678, 0xCAFE_BABE, 42, &pcm);
        assert!(parse_udp_pcm_packet(&bad_magic, 0xCAFE_BABE, &mut out).is_none());
        // Truncated or odd-byte payload is rejected
        assert!(parse_udp_pcm_packet(&pkt[..12], 0xCAFE_BABE, &mut out).is_none());
        assert!(parse_udp_pcm_packet(&pkt[..13], 0xCAFE_BABE, &mut out).is_none());
    }
}
