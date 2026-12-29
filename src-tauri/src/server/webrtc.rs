use crate::audio::AudioIngress;
use anyhow::{anyhow, Result};
use rusty_opus::OpusDecoder;
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use str0m::change::SdpOffer;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

const OPUS_SAMPLE_RATE: i32 = 48_000;
const OPUS_MAX_FRAME_SAMPLES: usize = 5_760; // 120 ms max Opus frame at 48 kHz
const OPUS_PLC_FRAME_SAMPLES: usize = 960; // 20 ms default PLC frame at 48 kHz
const MAX_PLC_FRAMES_PER_GAP: u64 = 4;

/// Picks the best matching local host candidate address for an incoming UDP peer `source`
/// so `str0m`'s ICE agent always matches our registered local candidate.
fn match_local_destination(source: SocketAddr, local_addrs: &[SocketAddr], fallback: SocketAddr) -> SocketAddr {
    if source.ip().is_loopback() {
        if let Some(&addr) = local_addrs.iter().find(|a| a.ip().is_loopback()) {
            return addr;
        }
    }
    if let IpAddr::V4(src_v4) = source.ip() {
        let src_oct = src_v4.octets();
        // Prefer same /24 subnet first, then same /16 subnet
        if let Some(&addr) = local_addrs.iter().find(|a| match a.ip() {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                o[0] == src_oct[0] && o[1] == src_oct[1] && o[2] == src_oct[2]
            }
            _ => false,
        }) {
            return addr;
        }
        if let Some(&addr) = local_addrs.iter().find(|a| match a.ip() {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                o[0] == src_oct[0] && o[1] == src_oct[1]
            }
            _ => false,
        }) {
            return addr;
        }
    }
    local_addrs.first().copied().unwrap_or(fallback)
}

/// Starts a dedicated local WebRTC (48 kHz Opus over UDP) session using `str0m` + `rusty-opus`.
/// Returns the SDP Answer string to send back to the phone over `/ws`.
pub fn start_webrtc_session(
    offer_sdp: &str,
    lan_ips: &[String],
    audio_ingress: AudioIngress,
    active_conn_id: Arc<AtomicU64>,
    my_conn_id: u64,
) -> Result<String> {
    let socket = UdpSocket::bind(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0)))
        .map_err(|e| anyhow!("bind UDP socket for WebRTC: {}", e))?;
    let bound_addr = socket
        .local_addr()
        .map_err(|e| anyhow!("read UDP local_addr: {}", e))?;
    let port = bound_addr.port();

    let mut rtc = Rtc::builder().set_ice_lite(true).build(Instant::now());

    // Register host UDP candidates for all local LAN IPv4 addresses + loopback
    let mut local_addrs: Vec<SocketAddr> = Vec::new();
    for ip_str in lan_ips {
        if let Ok(ip) = ip_str.parse::<Ipv4Addr>() {
            let addr = SocketAddr::from((ip, port));
            if !local_addrs.contains(&addr) {
                if let Ok(cand) = Candidate::host(addr, "udp") {
                    rtc.add_local_candidate(cand);
                    local_addrs.push(addr);
                }
            }
        }
    }
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    if !local_addrs.contains(&loopback) {
        if let Ok(cand) = Candidate::host(loopback, "udp") {
            rtc.add_local_candidate(cand);
            local_addrs.push(loopback);
        }
    }

    let offer = SdpOffer::from_sdp_string(offer_sdp)
        .map_err(|e| anyhow!("invalid WebRTC SDP offer: {}", e))?;
    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|e| anyhow!("str0m accept_offer failed: {}", e))?;
    let answer_sdp = answer.to_sdp_string();

    let mut decoder = OpusDecoder::new(OPUS_SAMPLE_RATE, 1)
        .map_err(|e| anyhow!("init OpusDecoder failed: {:?}", e))?;

    thread::Builder::new()
        .name(format!("myke-webrtc-{}", my_conn_id))
        .spawn(move || {
            let mut udp_buf = vec![0u8; 2048];
            let mut pcm_buf = vec![0.0_f32; OPUS_MAX_FRAME_SAMPLES];
            let mut last_seq: Option<u64> = None;

            while rtc.is_alive() && active_conn_id.load(Ordering::SeqCst) == my_conn_id {
                // 1. Drain all str0m outputs until next Timeout
                let timeout = loop {
                    match rtc.poll_output() {
                        Ok(Output::Timeout(t)) => break t,
                        Ok(Output::Transmit(tx)) => {
                            let _ = socket.send_to(&tx.contents, tx.destination);
                        }
                        Ok(Output::Event(ev)) => match ev {
                            Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                                return;
                            }
                            Event::MediaData(md) => {
                                if active_conn_id.load(Ordering::SeqCst) != my_conn_id {
                                    return;
                                }
                                let seq: u64 = **md.seq_range.start();
                                if let Some(prev) = last_seq {
                                    if seq > prev + 1 {
                                        let gap = (seq - prev - 1).min(MAX_PLC_FRAMES_PER_GAP);
                                        for g in 0..gap {
                                            if let Ok(n) = decoder.decode(
                                                &[],
                                                OPUS_PLC_FRAME_SAMPLES,
                                                &mut pcm_buf,
                                            ) {
                                                if n > 0 {
                                                    audio_ingress.push_pcm_frame(
                                                        (prev + 1 + g) as u32,
                                                        &pcm_buf[..n],
                                                    );
                                                }
                                            }
                                        }
                                    }
                                }
                                last_seq = Some(**md.seq_range.end());

                                if !md.data.is_empty() {
                                    if let Ok(n) = decoder.decode(
                                        &md.data,
                                        OPUS_MAX_FRAME_SAMPLES,
                                        &mut pcm_buf,
                                    ) {
                                        if n > 0 {
                                            audio_ingress.push_pcm_frame(seq as u32, &pcm_buf[..n]);
                                        }
                                    }
                                }
                            }
                            _ => {}
                        },
                        Err(_) => return,
                    }
                };

                if active_conn_id.load(Ordering::SeqCst) != my_conn_id {
                    return;
                }

                // 2. Wait for next UDP packet or timeout (capped at 25 ms so disconnect check is snappy)
                let now = Instant::now();
                let wait = timeout
                    .saturating_duration_since(now)
                    .clamp(Duration::from_millis(1), Duration::from_millis(25));
                let _ = socket.set_read_timeout(Some(wait));
                udp_buf.resize(2048, 0);

                let input = match socket.recv_from(&mut udp_buf) {
                    Ok((n, source)) => {
                        udp_buf.truncate(n);
                        let destination =
                            match_local_destination(source, &local_addrs, bound_addr);
                        match udp_buf.as_slice().try_into() {
                            Ok(contents) => Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source,
                                    destination,
                                    contents,
                                },
                            ),
                            Err(_) => Input::Timeout(Instant::now()),
                        }
                    }
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                        Input::Timeout(Instant::now())
                    }
                    Err(_) => return,
                };

                if rtc.handle_input(input).is_err() {
                    return;
                }
            }
        })
        .map_err(|e| anyhow!("spawn myke-webrtc thread: {}", e))?;

    Ok(answer_sdp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusty_opus::{Application, OpusEncoder};

    #[test]
    fn opus_decoder_initializes_and_decodes_encoded_frame_and_plc() {
        let mut enc = OpusEncoder::new(OPUS_SAMPLE_RATE, 1, Application::Voip)
            .expect("create OpusEncoder");
        let mut dec = OpusDecoder::new(OPUS_SAMPLE_RATE, 1).expect("create OpusDecoder");

        let input = vec![0.0_f32; 960];
        let mut packet = [0u8; 512];
        let len = enc.encode(&input, 960, &mut packet).expect("encode silence");
        assert!(len > 0);

        let mut out = vec![0.0_f32; OPUS_MAX_FRAME_SAMPLES];
        let decoded = dec
            .decode(&packet[..len], OPUS_MAX_FRAME_SAMPLES, &mut out)
            .expect("decode opus frame");
        assert_eq!(decoded, 960);

        // Verify PLC (empty slice) produces a 20 ms concealed frame cleanly
        let plc = dec
            .decode(&[], OPUS_PLC_FRAME_SAMPLES, &mut out)
            .expect("decode PLC frame");
        assert_eq!(plc, OPUS_PLC_FRAME_SAMPLES);
    }

    #[test]
    fn match_local_destination_prefers_same_subnet_and_loopback() {
        let lan1: SocketAddr = "192.168.8.66:50000".parse().unwrap();
        let lan2: SocketAddr = "10.0.0.5:50000".parse().unwrap();
        let lo: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        let addrs = vec![lan1, lan2, lo];

        assert_eq!(
            match_local_destination("192.168.8.120:43210".parse().unwrap(), &addrs, lan1),
            lan1
        );
        assert_eq!(
            match_local_destination("10.0.12.99:43210".parse().unwrap(), &addrs, lan1),
            lan2
        );
        assert_eq!(
            match_local_destination("127.0.0.1:43210".parse().unwrap(), &addrs, lan1),
            lo
        );
    }
}
