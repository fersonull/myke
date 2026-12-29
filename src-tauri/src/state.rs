use serde::{Deserialize, Serialize};

fn default_preset() -> String {
    "natural".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DspSettings {
    pub gain_db: f32,
    pub hpf_hz: u32,
    pub denoise_enabled: bool,
    pub denoise_mix: f32,
    pub gate_enabled: bool,
    pub gate_threshold_db: f32,
    pub limiter_enabled: bool,
    pub buffer_ms: u32,
    pub muted: bool,
    pub monitor_enabled: bool,
    #[serde(default)]
    pub eq_warmth_db: f32,
    #[serde(default)]
    pub eq_clarity_db: f32,
    #[serde(default)]
    pub eq_air_db: f32,
    #[serde(default = "default_preset")]
    pub preset: String,
}

impl Default for DspSettings {
    fn default() -> Self {
        Self {
            gain_db: 0.0,
            hpf_hz: 80,
            denoise_enabled: true,
            denoise_mix: 0.85,
            gate_enabled: true,
            gate_threshold_db: -42.0,
            limiter_enabled: true,
            buffer_ms: 40,
            muted: false,
            monitor_enabled: false,
            eq_warmth_db: 0.0,
            eq_clarity_db: 0.0,
            eq_air_db: 0.0,
            preset: default_preset(),
        }
    }
}

fn default_desktop_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneStatus {
    pub connected: bool,
    pub ip: Option<String>,
    pub rtt_ms: u32,
    pub phone_muted: bool,
    pub aec: bool,
    pub agc: bool,
    pub browser_ns: bool,
    #[serde(default)]
    pub client_version: Option<String>,
    #[serde(default = "default_desktop_version")]
    pub desktop_version: String,
    #[serde(default)]
    pub version_mismatch: bool,
}

impl Default for PhoneStatus {
    fn default() -> Self {
        Self {
            connected: false,
            ip: None,
            rtt_ms: 0,
            phone_muted: false,
            aec: false,
            agc: false,
            browser_ns: false,
            client_version: None,
            desktop_version: default_desktop_version(),
            version_mismatch: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterface {
    pub name: String,
    pub ip: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInfo {
    pub url: String,
    pub ip: String,
    pub port: u16,
    pub token: String,
    pub qr_svg: String,
    pub interfaces: Vec<NetworkInterface>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub name: String,
    pub is_default: bool,
    pub is_vb_cable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySnapshot {
    pub input_rms_db: f32,
    pub output_rms_db: f32,
    pub output_peak_db: f32,
    pub clipping: bool,
    pub gate_open: bool,
    pub vad_prob: f32,
    pub buffer_ms: f32,
    pub rtt_ms: u32,
    pub dropped_frames: u64,
    pub waveform: Vec<f32>,
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSegment {
    pub id: String,
    pub timestamp: String,
    pub text: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub size_label: String,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AsrStatus {
    pub enabled: bool,
    pub active_model: String,
    pub ready: bool,
    pub downloading: bool,
    pub download_progress: f32,
    pub error: Option<String>,
    pub models: Vec<ModelInfo>,
}
