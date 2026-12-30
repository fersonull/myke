pub mod tls;
pub mod udp;
pub mod webrtc;

use crate::audio::AudioIngress;
use crate::state::{NetworkInterface, PairingInfo, PhoneStatus};
use anyhow::Result;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::StatusCode;
use axum::response::{Html, IntoResponse};
use axum::routing::get;
use axum::Router;
use axum_server::tls_rustls::RustlsConfig;
use futures_util::{SinkExt, StreamExt};
use parking_lot::RwLock;
use qrcode::render::svg;
use qrcode::QrCode;
use rand::distributions::Alphanumeric;
use rand::{thread_rng, Rng};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, watch};

const PHONE_HTML: &str = include_str!("../../assets/phone.html");
const APP_ICON_PNG: &[u8] = include_bytes!("../../icons/icon.png");
const APP_ICON_SVG: &str = include_str!("../../../assets/icon.svg");
pub const PWA_MANIFEST_JSON: &str = r##"{"name":"myke","short_name":"myke","start_url":"/","display":"standalone","background_color":"#121315","theme_color":"#121315","icons":[{"src":"/icon.png","sizes":"128x128","type":"image/png"}]}"##;
pub const DEFAULT_PORT: u16 = 8443;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesktopTweaksPatch {
    #[serde(default)]
    pub orientation: Option<String>,
    #[serde(default)]
    pub compact: Option<bool>,
    #[serde(default)]
    pub auto_compact_sec: Option<u32>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub gain_db: Option<f32>,
    #[serde(default)]
    pub denoise_enabled: Option<bool>,
    #[serde(default)]
    pub gate_enabled: Option<bool>,
    #[serde(default)]
    pub monitor_enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopTweaksSnapshot {
    pub orientation: String,
    pub compact: bool,
    pub auto_compact_sec: u32,
    pub preset: String,
    pub gain_db: f32,
    pub denoise_enabled: bool,
    pub gate_enabled: bool,
    pub monitor_enabled: bool,
}

impl Default for DesktopTweaksSnapshot {
    fn default() -> Self {
        Self {
            orientation: "horizontal".to_string(),
            compact: false,
            auto_compact_sec: 0,
            preset: "natural".to_string(),
            gain_db: 0.0,
            denoise_enabled: true,
            gate_enabled: true,
            monitor_enabled: false,
        }
    }
}

#[derive(Debug, Clone)]
pub enum PhoneOverlayCommand {
    SetVisible(bool),
    MoveNormalized { x: f64, y: f64 },
    SetPosition(String),
    SetTab(String),
    UpdateDesktopTweaks(DesktopTweaksPatch),
}

pub type OverlayCommandCallback = Arc<dyn Fn(PhoneOverlayCommand) + Send + Sync>;

#[derive(Clone)]
pub struct ServerState {
    pub token: Arc<RwLock<String>>,
    pub selected_ip: Arc<RwLock<String>>,
    pub port: u16,
    pub phone_status: Arc<RwLock<PhoneStatus>>,
    pub audio_ingress: AudioIngress,
    pub active_conn_id: Arc<AtomicU64>,
    pub control_tx: broadcast::Sender<String>,
    pub conn_watch_tx: watch::Sender<u64>,
    pub overlay_visible: Arc<AtomicBool>,
    pub overlay_position: Arc<RwLock<(String, f64, f64)>>,
    pub compact: Arc<AtomicBool>,
    pub auto_compact_sec: Arc<AtomicU32>,
    pub desktop_tweaks: Arc<RwLock<DesktopTweaksSnapshot>>,
    pub udp_port: Arc<AtomicU16>,
    pub udp_session_id: Arc<AtomicU32>,
    overlay_cmd_cb: Option<OverlayCommandCallback>,
}

#[derive(Deserialize)]
struct WsQuery {
    token: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ClientControlMsg {
    Ping { t: u64 },
    State {
        muted: bool,
        aec: bool,
        agc: bool,
        #[serde(rename = "browserNs")]
        browser_ns: bool,
    },
    Rtt { ms: u32 },
    Hello {
        version: String,
        #[allow(dead_code)]
        platform: Option<String>,
    },
    SetOverlayVisible { visible: bool },
    MoveOverlay { x: f64, y: f64 },
    SetOverlayPosition { position: String },
    SetOverlayTab { tab: String },
    RtcOffer { sdp: String },
    UpdateDesktopTweaks(DesktopTweaksPatch),
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ServerControlMsg {
    Pong { t: u64 },
    #[serde(rename_all = "camelCase")]
    Hello {
        version: String,
        udp_port: u16,
        udp_session_id: u32,
    },
    SetMute { muted: bool },
    OverlayState { visible: bool },
    OverlayPosition { position: String, x: f64, y: f64 },
    SessionRevoked,
    SessionReplaced,
    RtcAnswer { sdp: String },
    DesktopTweaks(DesktopTweaksSnapshot),
}

pub fn generate_token() -> String {
    thread_rng()
        .sample_iter(&Alphanumeric)
        .take(8)
        .map(char::from)
        .collect()
}

pub fn list_lan_interfaces() -> Vec<NetworkInterface> {
    let mut out = Vec::new();
    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in ifaces {
            if let IpAddr::V4(v4) = ip {
                if !v4.is_loopback() && !v4.is_link_local() {
                    out.push(NetworkInterface {
                        name,
                        ip: v4.to_string(),
                    });
                }
            }
        }
    }
    // Sort real Wi-Fi / Ethernet adapters ahead of virtual/WSL adapters
    out.sort_by_key(|iface| {
        let lower = iface.name.to_lowercase();
        let is_virtual = lower.contains("vethernet")
            || lower.contains("wsl")
            || lower.contains("docker")
            || lower.contains("virtual")
            || lower.contains("tailscale")
            || lower.contains("zerotier");
        let is_wifi = lower.contains("wi-fi") || lower.contains("wifi") || lower.contains("wlan");
        (is_virtual, !is_wifi, iface.name.clone())
    });

    if out.is_empty() {
        if let Ok(IpAddr::V4(v4)) = local_ip_address::local_ip() {
            out.push(NetworkInterface {
                name: "Local".to_string(),
                ip: v4.to_string(),
            });
        } else {
            out.push(NetworkInterface {
                name: "Loopback".to_string(),
                ip: "127.0.0.1".to_string(),
            });
        }
    }
    out
}

pub fn render_qr_svg(data: &str) -> String {
    let code = match QrCode::new(data.as_bytes()) {
        Ok(c) => c,
        Err(_) => return String::new(),
    };
    code.render::<svg::Color>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .dark_color(svg::Color("#121315"))
        .light_color(svg::Color("#F1F2F4"))
        .build()
}

impl ServerState {
    pub fn new(
        audio_ingress: AudioIngress,
        initial_position: (String, f64, f64),
        initial_token: Option<String>,
        overlay_cmd_cb: Option<OverlayCommandCallback>,
    ) -> Self {
        let ifaces = list_lan_interfaces();
        let default_ip = ifaces
            .first()
            .map(|i| i.ip.clone())
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let (control_tx, _) = broadcast::channel(64);
        let (conn_watch_tx, _) = watch::channel(0u64);
        let token = initial_token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(generate_token);

        Self {
            token: Arc::new(RwLock::new(token)),
            selected_ip: Arc::new(RwLock::new(default_ip)),
            port: DEFAULT_PORT,
            phone_status: Arc::new(RwLock::new(PhoneStatus::default())),
            audio_ingress,
            active_conn_id: Arc::new(AtomicU64::new(0)),
            control_tx,
            conn_watch_tx,
            overlay_visible: Arc::new(AtomicBool::new(true)),
            overlay_position: Arc::new(RwLock::new(initial_position)),
            compact: Arc::new(AtomicBool::new(false)),
            auto_compact_sec: Arc::new(AtomicU32::new(0)),
            desktop_tweaks: Arc::new(RwLock::new(DesktopTweaksSnapshot::default())),
            udp_port: Arc::new(AtomicU16::new(0)),
            udp_session_id: Arc::new(AtomicU32::new(0)),
            overlay_cmd_cb,
        }
    }

    pub fn pairing_info(&self) -> PairingInfo {
        let ip = self.selected_ip.read().clone();
        let token = self.token.read().clone();
        let url = format!("https://{}:{}/?token={}", ip, self.port, token);
        let qr_svg = render_qr_svg(&url);
        PairingInfo {
            url,
            ip,
            port: self.port,
            token,
            qr_svg,
            interfaces: list_lan_interfaces(),
        }
    }

    pub fn regenerate_token(&self) -> PairingInfo {
        *self.token.write() = generate_token();
        // Invalidate any currently connected phone session immediately
        self.active_conn_id.fetch_add(1, Ordering::SeqCst);
        self.udp_session_id.store(0, Ordering::SeqCst);
        if let Ok(json) = serde_json::to_string(&ServerControlMsg::SessionRevoked) {
            let _ = self.control_tx.send(json);
        }
        {
            let mut status = self.phone_status.write();
            status.connected = false;
            status.ip = None;
            status.rtt_ms = 0;
            status.phone_muted = false;
        }
        self.audio_ingress.set_connected(false);
        self.pairing_info()
    }

    pub fn set_interface_ip(&self, ip: String) -> PairingInfo {
        *self.selected_ip.write() = ip;
        self.pairing_info()
    }

    pub fn send_mute_to_phone(&self, muted: bool) {
        if let Ok(json) = serde_json::to_string(&ServerControlMsg::SetMute { muted }) {
            let _ = self.control_tx.send(json);
        }
    }

    pub fn set_overlay_visible_state(&self, visible: bool) {
        self.overlay_visible.store(visible, Ordering::Relaxed);
        if let Ok(json) = serde_json::to_string(&ServerControlMsg::OverlayState { visible }) {
            let _ = self.control_tx.send(json);
        }
    }

    pub fn set_overlay_position_state(&self, position: String, x: f64, y: f64) {
        *self.overlay_position.write() = (position.clone(), x, y);
        if let Ok(json) = serde_json::to_string(&ServerControlMsg::OverlayPosition { position, x, y }) {
            let _ = self.control_tx.send(json);
        }
    }

    pub fn update_overlay_coords_silent(&self, x: f64, y: f64) {
        let mut pos = self.overlay_position.write();
        pos.1 = x.clamp(0.0, 1.0);
        pos.2 = y.clamp(0.0, 1.0);
    }

    pub fn set_desktop_tweaks_state(&self, snapshot: DesktopTweaksSnapshot, broadcast: bool) {
        self.compact.store(snapshot.compact, Ordering::Relaxed);
        self.auto_compact_sec
            .store(snapshot.auto_compact_sec, Ordering::Relaxed);
        *self.desktop_tweaks.write() = snapshot.clone();
        if broadcast {
            if let Ok(json) = serde_json::to_string(&ServerControlMsg::DesktopTweaks(snapshot)) {
                let _ = self.control_tx.send(json);
            }
        }
    }
}

pub async fn start_https_server(state: ServerState) -> Result<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();

    let bound_udp = udp::spawn_udp_receiver(
        state.audio_ingress.clone(),
        state.udp_session_id.clone(),
    );
    state.udp_port.store(bound_udp, Ordering::Relaxed);

    let ip = state.selected_ip.read().clone();
    let tls_mat = tls::ensure_tls_cert(&ip)?;
    let tls_config = RustlsConfig::from_pem(
        tls_mat.cert_pem.into_bytes(),
        tls_mat.key_pem.into_bytes(),
    )
    .await?;

    let app = Router::new()
        .route("/", get(serve_phone_page))
        .route("/manifest.webmanifest", get(serve_manifest))
        .route("/icon.png", get(serve_icon))
        .route("/icon.svg", get(serve_icon_svg))
        .route("/ws", get(ws_handler))
        .with_state(state.clone());

    let addr = SocketAddr::from(([0, 0, 0, 0], state.port));
    axum_server::bind_rustls(addr, tls_config)
        .serve(app.into_make_service_with_connect_info::<SocketAddr>())
        .await?;

    Ok(())
}

async fn serve_phone_page() -> Html<String> {
    Html(PHONE_HTML.replace("__MYKE_VERSION__", env!("CARGO_PKG_VERSION")))
}

async fn serve_manifest() -> impl IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "application/manifest+json")],
        PWA_MANIFEST_JSON,
    )
}

async fn serve_icon() -> impl IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "image/png")],
        APP_ICON_PNG,
    )
}

async fn serve_icon_svg() -> impl IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "image/svg+xml")],
        APP_ICON_SVG,
    )
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsQuery>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    State(state): State<ServerState>,
) -> impl IntoResponse {
    let expected = state.token.read().clone();
    if query.token.as_deref() != Some(expected.as_str()) {
        return (StatusCode::UNAUTHORIZED, "Invalid pairing token").into_response();
    }

    ws.on_upgrade(move |socket| handle_socket(socket, addr, state))
}

async fn handle_socket(socket: WebSocket, addr: SocketAddr, state: ServerState) {
    let conn_id = state.active_conn_id.fetch_add(1, Ordering::SeqCst) + 1;
    let udp_session_id = thread_rng().gen_range(1..=u32::MAX);
    state.udp_session_id.store(udp_session_id, Ordering::SeqCst);
    // Immediately notify any older connection that a newer client has taken over
    let _ = state.conn_watch_tx.send_replace(conn_id);
    let peer_ip = addr.ip().to_string();

    {
        let mut status = state.phone_status.write();
        status.connected = true;
        status.ip = Some(peer_ip);
        status.rtt_ms = 0;
        status.phone_muted = false;
        status.client_version = None;
        status.desktop_version = env!("CARGO_PKG_VERSION").to_string();
        status.version_mismatch = false;
    }
    state.audio_ingress.set_connected(true);

    let (mut sender, mut receiver) = socket.split();
    let mut ctrl_rx = state.control_tx.subscribe();
    let mut conn_watch_rx = state.conn_watch_tx.subscribe();
    // Mark current value as seen so this task only wakes on strictly newer connections
    let _ = conn_watch_rx.borrow_and_update();

    // Immediately sync desktop version, UDP port/session, overlay visibility, and position
    let initial_hello_msg = serde_json::to_string(&ServerControlMsg::Hello {
        version: env!("CARGO_PKG_VERSION").to_string(),
        udp_port: state.udp_port.load(Ordering::Relaxed),
        udp_session_id,
    })
    .ok();
    let initial_overlay_msg = serde_json::to_string(&ServerControlMsg::OverlayState {
        visible: state.overlay_visible.load(Ordering::Relaxed),
    })
    .ok();
    let initial_pos_msg = {
        let (position, x, y) = state.overlay_position.read().clone();
        serde_json::to_string(&ServerControlMsg::OverlayPosition { position, x, y }).ok()
    };
    let initial_tweaks_msg = {
        let snap = state.desktop_tweaks.read().clone();
        serde_json::to_string(&ServerControlMsg::DesktopTweaks(snap)).ok()
    };

    let state_send = state.clone();
    let mut send_task = tokio::spawn(async move {
        if let Some(hello_json) = initial_hello_msg {
            if sender.send(Message::Text(hello_json.into())).await.is_err() {
                return;
            }
        }
        if let Some(init_json) = initial_overlay_msg {
            if sender.send(Message::Text(init_json.into())).await.is_err() {
                return;
            }
        }
        if let Some(pos_json) = initial_pos_msg {
            if sender.send(Message::Text(pos_json.into())).await.is_err() {
                return;
            }
        }
        if let Some(tweaks_json) = initial_tweaks_msg {
            if sender.send(Message::Text(tweaks_json.into())).await.is_err() {
                return;
            }
        }
        loop {
            tokio::select! {
                ctrl = ctrl_rx.recv() => {
                    match ctrl {
                        Ok(msg) => {
                            let is_revoked = msg.contains("\"sessionRevoked\"");
                            if sender.send(Message::Text(msg.into())).await.is_err() {
                                break;
                            }
                            if is_revoked || state_send.active_conn_id.load(Ordering::SeqCst) != conn_id {
                                let _ = sender.send(Message::Close(None)).await;
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                changed = conn_watch_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    if *conn_watch_rx.borrow() != conn_id {
                        if let Ok(replaced) = serde_json::to_string(&ServerControlMsg::SessionReplaced) {
                            let _ = sender.send(Message::Text(replaced.into())).await;
                        }
                        let _ = sender.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
        }
    });

    let state_recv = state.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = receiver.next().await {
            // If a newer phone connection superseded this one, close gracefully
            if state_recv.active_conn_id.load(Ordering::SeqCst) != conn_id {
                break;
            }
            match msg {
                Message::Binary(bytes) => {
                    // Header: 4-byte seq_le + 4-byte timestamp_ms_le, followed by i16 LE PCM samples
                    if bytes.len() > 8 && (bytes.len() - 8) % 2 == 0 {
                        let seq = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
                        let sample_bytes = &bytes[8..];
                        let mut samples = Vec::with_capacity(sample_bytes.len() / 2);
                        for chunk in sample_bytes.chunks_exact(2) {
                            let s = i16::from_le_bytes([chunk[0], chunk[1]]);
                            samples.push(s as f32 / 32768.0);
                        }
                        state_recv.audio_ingress.push_pcm_frame(seq, &samples);
                    }
                }
                Message::Text(text) => {
                    if let Ok(ctrl) = serde_json::from_str::<ClientControlMsg>(&text) {
                        match ctrl {
                            ClientControlMsg::Ping { t } => {
                                if let Ok(pong) = serde_json::to_string(&ServerControlMsg::Pong { t }) {
                                    let _ = state_recv.control_tx.send(pong);
                                }
                            }
                            ClientControlMsg::State {
                                muted,
                                aec,
                                agc,
                                browser_ns,
                            } => {
                                let mut s = state_recv.phone_status.write();
                                s.phone_muted = muted;
                                s.aec = aec;
                                s.agc = agc;
                                s.browser_ns = browser_ns;
                            }
                            ClientControlMsg::Rtt { ms } => {
                                state_recv.phone_status.write().rtt_ms = ms;
                                state_recv.audio_ingress.set_rtt_ms(ms);
                            }
                            ClientControlMsg::Hello { version, .. } => {
                                let ver = version.trim().to_string();
                                let desktop_ver = env!("CARGO_PKG_VERSION");
                                let mut s = state_recv.phone_status.write();
                                s.desktop_version = desktop_ver.to_string();
                                s.version_mismatch = !ver.is_empty() && ver != desktop_ver;
                                s.client_version = if ver.is_empty() { None } else { Some(ver) };
                            }
                            ClientControlMsg::SetOverlayVisible { visible } => {
                                if let Some(ref cb) = state_recv.overlay_cmd_cb {
                                    cb(PhoneOverlayCommand::SetVisible(visible));
                                } else {
                                    state_recv.set_overlay_visible_state(visible);
                                }
                            }
                            ClientControlMsg::MoveOverlay { x, y } => {
                                if let Some(ref cb) = state_recv.overlay_cmd_cb {
                                    cb(PhoneOverlayCommand::MoveNormalized { x, y });
                                } else {
                                    state_recv.update_overlay_coords_silent(x, y);
                                }
                            }
                            ClientControlMsg::SetOverlayPosition { position } => {
                                if let Some(ref cb) = state_recv.overlay_cmd_cb {
                                    cb(PhoneOverlayCommand::SetPosition(position));
                                }
                            }
                            ClientControlMsg::SetOverlayTab { tab } => {
                                if let Some(ref cb) = state_recv.overlay_cmd_cb {
                                    cb(PhoneOverlayCommand::SetTab(tab));
                                }
                            }
                            ClientControlMsg::RtcOffer { sdp } => {
                                let mut lan_ips: Vec<String> = list_lan_interfaces()
                                    .into_iter()
                                    .map(|i| i.ip)
                                    .collect();
                                let selected = state_recv.selected_ip.read().clone();
                                if !selected.is_empty() && !lan_ips.contains(&selected) {
                                    lan_ips.insert(0, selected);
                                }
                                match webrtc::start_webrtc_session(
                                    &sdp,
                                    &lan_ips,
                                    state_recv.audio_ingress.clone(),
                                    state_recv.active_conn_id.clone(),
                                    conn_id,
                                ) {
                                    Ok(answer_sdp) => {
                                        if let Ok(json) = serde_json::to_string(
                                            &ServerControlMsg::RtcAnswer { sdp: answer_sdp },
                                        ) {
                                            let _ = state_recv.control_tx.send(json);
                                        }
                                    }
                                    Err(e) => {
                                        eprintln!("WebRTC offer failed (falling back to WS PCM): {}", e);
                                    }
                                }
                            }
                            ClientControlMsg::UpdateDesktopTweaks(patch) => {
                                if let Some(ref cb) = state_recv.overlay_cmd_cb {
                                    cb(PhoneOverlayCommand::UpdateDesktopTweaks(patch));
                                }
                            }
                        }
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    });

    tokio::select! {
        _ = &mut send_task => { recv_task.abort(); }
        _ = &mut recv_task => { send_task.abort(); }
    }

    // Only clear connected state if we are still the active connection
    if state.active_conn_id.load(Ordering::SeqCst) == conn_id {
        state.udp_session_id.store(0, Ordering::SeqCst);
        let mut status = state.phone_status.write();
        status.connected = false;
        status.ip = None;
        status.rtt_ms = 0;
        status.client_version = None;
        status.version_mismatch = false;
        state.audio_ingress.set_connected(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_control_protocol_roundtrip() {
        let hide: ClientControlMsg =
            serde_json::from_str(r#"{"type":"setOverlayVisible","visible":false}"#)
                .expect("deserialize setOverlayVisible false");
        assert!(matches!(
            hide,
            ClientControlMsg::SetOverlayVisible { visible: false }
        ));

        let show: ClientControlMsg =
            serde_json::from_str(r#"{"type":"setOverlayVisible","visible":true}"#)
                .expect("deserialize setOverlayVisible true");
        assert!(matches!(
            show,
            ClientControlMsg::SetOverlayVisible { visible: true }
        ));

        let state_true = serde_json::to_string(&ServerControlMsg::OverlayState { visible: true })
            .expect("serialize overlayState true");
        assert_eq!(state_true, r#"{"type":"overlayState","visible":true}"#);

        let state_false = serde_json::to_string(&ServerControlMsg::OverlayState { visible: false })
            .expect("serialize overlayState false");
        assert_eq!(state_false, r#"{"type":"overlayState","visible":false}"#);

        let mv: ClientControlMsg =
            serde_json::from_str(r#"{"type":"moveOverlay","x":0.25,"y":0.75}"#)
                .expect("deserialize moveOverlay");
        assert!(matches!(
            mv,
            ClientControlMsg::MoveOverlay { x, y } if (x - 0.25).abs() < 1e-6 && (y - 0.75).abs() < 1e-6
        ));

        let snap: ClientControlMsg =
            serde_json::from_str(r#"{"type":"setOverlayPosition","position":"top-center"}"#)
                .expect("deserialize setOverlayPosition");
        assert!(matches!(
            snap,
            ClientControlMsg::SetOverlayPosition { position } if position == "top-center"
        ));

        let snap_left: ClientControlMsg =
            serde_json::from_str(r#"{"type":"setOverlayPosition","position":"left-center"}"#)
                .expect("deserialize setOverlayPosition left-center");
        assert!(matches!(
            snap_left,
            ClientControlMsg::SetOverlayPosition { position } if position == "left-center"
        ));

        let snap_right: ClientControlMsg =
            serde_json::from_str(r#"{"type":"setOverlayPosition","position":"right-center"}"#)
                .expect("deserialize setOverlayPosition right-center");
        assert!(matches!(
            snap_right,
            ClientControlMsg::SetOverlayPosition { position } if position == "right-center"
        ));

        let tab: ClientControlMsg =
            serde_json::from_str(r#"{"type":"setOverlayTab","tab":"settings"}"#)
                .expect("deserialize setOverlayTab");
        assert!(matches!(
            tab,
            ClientControlMsg::SetOverlayTab { tab } if tab == "settings"
        ));

        let pos_msg = serde_json::to_string(&ServerControlMsg::OverlayPosition {
            position: "bottom-center".to_string(),
            x: 0.5,
            y: 1.0,
        })
        .expect("serialize overlayPosition");
        assert_eq!(
            pos_msg,
            r#"{"type":"overlayPosition","position":"bottom-center","x":0.5,"y":1.0}"#
        );

        let revoked_msg = serde_json::to_string(&ServerControlMsg::SessionRevoked)
            .expect("serialize sessionRevoked");
        assert_eq!(revoked_msg, r#"{"type":"sessionRevoked"}"#);

        let replaced_msg = serde_json::to_string(&ServerControlMsg::SessionReplaced)
            .expect("serialize sessionReplaced");
        assert_eq!(replaced_msg, r#"{"type":"sessionReplaced"}"#);

        let hello_in: ClientControlMsg =
            serde_json::from_str(r#"{"type":"hello","version":"0.2.1","platform":"android"}"#)
                .expect("deserialize hello");
        assert!(matches!(
            hello_in,
            ClientControlMsg::Hello { version, .. } if version == "0.2.1"
        ));

        let hello_out = serde_json::to_string(&ServerControlMsg::Hello {
            version: "0.6.0".to_string(),
            udp_port: 8444,
            udp_session_id: 123456,
        })
        .expect("serialize hello");
        assert_eq!(
            hello_out,
            r#"{"type":"hello","version":"0.6.0","udpPort":8444,"udpSessionId":123456}"#
        );

        let rtc_offer: ClientControlMsg =
            serde_json::from_str(r#"{"type":"rtcOffer","sdp":"v=0\r\n"}"#)
                .expect("deserialize rtcOffer");
        assert!(matches!(
            rtc_offer,
            ClientControlMsg::RtcOffer { sdp } if sdp == "v=0\r\n"
        ));

        let rtc_answer = serde_json::to_string(&ServerControlMsg::RtcAnswer {
            sdp: "v=0\r\n".to_string(),
        })
        .expect("serialize rtcAnswer");
        assert_eq!(rtc_answer, r#"{"type":"rtcAnswer","sdp":"v=0\r\n"}"#);

        let patch_in: ClientControlMsg = serde_json::from_str(
            r#"{"type":"updateDesktopTweaks","orientation":"vertical","compact":true,"autoCompactSec":10,"preset":"broadcast","gainDb":4.0,"denoiseEnabled":true,"gateEnabled":false,"monitorEnabled":true}"#,
        )
        .expect("deserialize updateDesktopTweaks");
        assert!(matches!(
            patch_in,
            ClientControlMsg::UpdateDesktopTweaks(ref p)
                if p.orientation.as_deref() == Some("vertical")
                    && p.compact == Some(true)
                    && p.auto_compact_sec == Some(10)
                    && p.preset.as_deref() == Some("broadcast")
                    && p.gain_db == Some(4.0)
                    && p.denoise_enabled == Some(true)
                    && p.gate_enabled == Some(false)
                    && p.monitor_enabled == Some(true)
        ));

        let tweaks_out = serde_json::to_string(&ServerControlMsg::DesktopTweaks(
            DesktopTweaksSnapshot {
                orientation: "vertical".to_string(),
                compact: true,
                auto_compact_sec: 10,
                preset: "broadcast".to_string(),
                gain_db: 4.0,
                denoise_enabled: true,
                gate_enabled: false,
                monitor_enabled: true,
            },
        ))
        .expect("serialize desktopTweaks");
        let parsed: serde_json::Value = serde_json::from_str(&tweaks_out).unwrap();
        assert_eq!(parsed["type"], "desktopTweaks");
        assert_eq!(parsed["orientation"], "vertical");
        assert_eq!(parsed["compact"], true);
        assert_eq!(parsed["autoCompactSec"], 10);
        assert_eq!(parsed["preset"], "broadcast");
        assert_eq!(parsed["gainDb"], 4.0);
        assert_eq!(parsed["denoiseEnabled"], true);
        assert_eq!(parsed["gateEnabled"], false);
        assert_eq!(parsed["monitorEnabled"], true);
    }

    #[test]
    fn newer_connection_supersedes_older_via_conn_watch() {
        let (pcm_tx, _pcm_rx) = std::sync::mpsc::sync_channel::<Vec<f32>>(4);
        let connected = Arc::new(AtomicBool::new(false));
        let ingress = AudioIngress::for_test(pcm_tx, connected);
        let state = ServerState::new(
            ingress,
            ("bottom-center".to_string(), 0.5, 1.0),
            Some("Tok12345".to_string()),
            None,
        );

        let conn1 = state.active_conn_id.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = state.conn_watch_tx.send_replace(conn1);
        let mut rx1 = state.conn_watch_tx.subscribe();
        let _ = rx1.borrow_and_update();
        assert_eq!(*rx1.borrow(), conn1);

        let conn2 = state.active_conn_id.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = state.conn_watch_tx.send_replace(conn2);
        assert!(rx1.has_changed().unwrap_or(false));
        assert_ne!(*rx1.borrow_and_update(), conn1);
        assert_eq!(state.active_conn_id.load(Ordering::SeqCst), conn2);
    }

    #[test]
    fn regenerate_token_revokes_active_session_and_resets_status() {
        let (pcm_tx, _pcm_rx) = std::sync::mpsc::sync_channel::<Vec<f32>>(4);
        let connected = Arc::new(AtomicBool::new(true));
        let ingress = AudioIngress::for_test(pcm_tx, connected.clone());
        let state = ServerState::new(
            ingress,
            ("bottom-center".to_string(), 0.5, 1.0),
            Some("Persisted1".to_string()),
            None,
        );
        let mut rx = state.control_tx.subscribe();

        assert_eq!(state.token.read().as_str(), "Persisted1");
        let old_token = state.token.read().clone();
        let old_conn_id = state.active_conn_id.load(Ordering::SeqCst);
        {
            let mut s = state.phone_status.write();
            s.connected = true;
            s.ip = Some("192.168.1.42".to_string());
            s.rtt_ms = 18;
            s.phone_muted = true;
        }

        let info = state.regenerate_token();
        assert_ne!(info.token, old_token);
        assert_eq!(state.active_conn_id.load(Ordering::SeqCst), old_conn_id + 1);
        let s = state.phone_status.read().clone();
        assert!(!s.connected);
        assert!(s.ip.is_none());
        assert_eq!(s.rtt_ms, 0);
        assert!(!s.phone_muted);
        assert!(!connected.load(Ordering::Relaxed));

        let msg = rx.try_recv().expect("should broadcast sessionRevoked");
        assert_eq!(msg, r#"{"type":"sessionRevoked"}"#);
    }

    #[test]
    fn pwa_manifest_is_valid_json_with_expected_fields() {
        let v: serde_json::Value =
            serde_json::from_str(PWA_MANIFEST_JSON).expect("valid manifest json");
        assert_eq!(v["name"], "myke");
        assert_eq!(v["short_name"], "myke");
        assert_eq!(v["start_url"], "/");
        assert_eq!(v["display"], "standalone");
        assert_eq!(v["background_color"], "#121315");
        assert_eq!(v["theme_color"], "#121315");
        assert_eq!(v["icons"][0]["src"], "/icon.png");
        assert!(!APP_ICON_PNG.is_empty());
    }
}
