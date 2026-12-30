mod asr;
mod audio;
mod overlay;
mod server;
mod state;
mod tray;

use asr::AsrManager;
use audio::AudioEngine;
use overlay::{OverlayConfig, OverlayManager, OverlayToggledPayload, StartupConfig};
use serde::Serialize;
use server::{start_https_server, DesktopTweaksPatch, DesktopTweaksSnapshot, ServerState};
use state::{AsrStatus, AudioDeviceInfo, DspSettings, PairingInfo, PhoneStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::ShortcutState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PhoneActionPayload {
    label: String,
    tone: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UiPrefsPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    compact: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_compact_sec: Option<u32>,
}

fn build_tweaks_snapshot(state: &AppState) -> DesktopTweaksSnapshot {
    let overlay_cfg = state.overlay.get_config();
    let dsp = state.audio.settings.read().clone();
    DesktopTweaksSnapshot {
        orientation: overlay_cfg.orientation,
        compact: state.server.compact.load(Ordering::Relaxed),
        auto_compact_sec: state.server.auto_compact_sec.load(Ordering::Relaxed),
        preset: dsp.preset,
        gain_db: dsp.gain_db,
        denoise_enabled: dsp.denoise_enabled,
        gate_enabled: dsp.gate_enabled,
        monitor_enabled: dsp.monitor_enabled,
    }
}

fn broadcast_current_tweaks(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let snap = build_tweaks_snapshot(&state);
        state.server.set_desktop_tweaks_state(snap, true);
    }
}

fn apply_dsp_preset(dsp: &mut DspSettings, preset: &str) -> bool {
    match preset {
        "natural" => {
            dsp.gain_db = 0.0;
            dsp.hpf_hz = 80;
            dsp.denoise_enabled = true;
            dsp.denoise_mix = 0.6;
            dsp.gate_enabled = true;
            dsp.gate_threshold_db = -45.0;
            dsp.eq_warmth_db = 0.0;
            dsp.eq_clarity_db = 0.0;
            dsp.eq_air_db = 0.0;
            dsp.limiter_enabled = true;
            dsp.preset = "natural".to_string();
            true
        }
        "broadcast" => {
            dsp.gain_db = 4.0;
            dsp.hpf_hz = 80;
            dsp.denoise_enabled = true;
            dsp.denoise_mix = 0.85;
            dsp.gate_enabled = true;
            dsp.gate_threshold_db = -42.0;
            dsp.eq_warmth_db = 3.0;
            dsp.eq_clarity_db = 2.0;
            dsp.eq_air_db = 1.5;
            dsp.limiter_enabled = true;
            dsp.preset = "broadcast".to_string();
            true
        }
        "noisy" => {
            dsp.gain_db = 2.0;
            dsp.hpf_hz = 120;
            dsp.denoise_enabled = true;
            dsp.denoise_mix = 1.0;
            dsp.gate_enabled = true;
            dsp.gate_threshold_db = -34.0;
            dsp.eq_warmth_db = 0.0;
            dsp.eq_clarity_db = 1.5;
            dsp.eq_air_db = 0.0;
            dsp.limiter_enabled = true;
            dsp.preset = "noisy".to_string();
            true
        }
        _ => false,
    }
}

fn handle_phone_desktop_tweaks(app: &AppHandle, patch: DesktopTweaksPatch) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };

    let mut toast: Option<(String, &'static str)> = None;

    // 1. DSP preset or individual DSP knobs
    let has_dsp_change = patch.preset.is_some()
        || patch.gain_db.is_some()
        || patch.denoise_enabled.is_some()
        || patch.gate_enabled.is_some()
        || patch.monitor_enabled.is_some();
    if has_dsp_change {
        let mut dsp = state.audio.settings.read().clone();
        if let Some(ref preset) = patch.preset {
            let normalized = preset.trim();
            if apply_dsp_preset(&mut dsp, normalized) {
                let label = match normalized {
                    "natural" => "Preset: Natural",
                    "broadcast" => "Preset: Broadcast",
                    "noisy" => "Preset: Noisy",
                    _ => "Preset updated",
                };
                toast = Some((label.to_string(), "nominal"));
            }
        } else {
            let mut custom_dsp_knob = false;
            if let Some(gain) = patch.gain_db {
                dsp.gain_db = gain.clamp(-24.0, 24.0);
                custom_dsp_knob = true;
                toast = Some((format!("Gain {:+.1} dB", dsp.gain_db), "neutral"));
            }
            if let Some(dn) = patch.denoise_enabled {
                dsp.denoise_enabled = dn;
                custom_dsp_knob = true;
                toast = Some((
                    if dn { "RNNoise on" } else { "RNNoise off" }.to_string(),
                    if dn { "nominal" } else { "neutral" },
                ));
            }
            if let Some(gate) = patch.gate_enabled {
                dsp.gate_enabled = gate;
                custom_dsp_knob = true;
                toast = Some((
                    if gate { "Noise gate on" } else { "Noise gate off" }.to_string(),
                    if gate { "nominal" } else { "neutral" },
                ));
            }
            if let Some(mon) = patch.monitor_enabled {
                dsp.monitor_enabled = mon;
                toast = Some((
                    if mon { "Monitor on" } else { "Monitor off" }.to_string(),
                    if mon { "nominal" } else { "neutral" },
                ));
            }
            if custom_dsp_knob {
                dsp.preset = "custom".to_string();
            }
        }
        state.overlay.save_dsp(dsp.clone());
        state.audio.update_settings(dsp.clone());
        let _ = app.emit("dsp:updated", dsp);
    }

    // 2. Overlay orientation
    if let Some(orient) = patch.orientation {
        if let Ok(cfg) = state.overlay.set_orientation(app, orient) {
            let (ax, ay) = overlay::anchor_normalized_coords(&cfg.position);
            state
                .server
                .set_overlay_position_state(cfg.position.clone(), ax, ay);
            let label = if cfg.orientation == "vertical" {
                "Vertical overlay"
            } else {
                "Horizontal overlay"
            };
            toast = Some((label.to_string(), "nominal"));
            let _ = app.emit("overlay:config", cfg);
        }
    }

    // 3. Compact waveform & auto-compact timer
    if patch.compact.is_some() || patch.auto_compact_sec.is_some() {
        if let Some(c) = patch.compact {
            state.server.compact.store(c, Ordering::Relaxed);
            toast = Some((
                if c { "Compact mode" } else { "Expanded mode" }.to_string(),
                "nominal",
            ));
        }
        if let Some(sec) = patch.auto_compact_sec {
            state.server.auto_compact_sec.store(sec, Ordering::Relaxed);
            let label = if sec == 0 {
                "Auto-compact off".to_string()
            } else {
                format!("Auto-compact {}s", sec)
            };
            toast = Some((label, "nominal"));
        }
        let _ = app.emit(
            "phone:ui-prefs",
            UiPrefsPayload {
                compact: patch.compact,
                auto_compact_sec: patch.auto_compact_sec,
            },
        );
    }

    if let Some((label, tone)) = toast {
        let _ = app.emit(
            "phone:action",
            PhoneActionPayload {
                label,
                tone: tone.to_string(),
            },
        );
    }

    broadcast_current_tweaks(app);
}

struct AppState {
    server: ServerState,
    audio: AudioEngine,
    asr: AsrManager,
    overlay: OverlayManager,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
}

fn parse_semver_tuple(raw: &str) -> (u64, u64, u64) {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split('-').next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|p| p.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    parse_semver_tuple(latest) > parse_semver_tuple(current)
}

#[tauri::command]
async fn check_for_update() -> Result<UpdateInfo, String> {
    #[derive(serde::Deserialize)]
    struct GhLatestRelease {
        tag_name: String,
        html_url: String,
    }

    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .user_agent(format!("myke/{}", current_version))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let resp = client
        .get("https://api.github.com/repos/fersonull/myke/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Update check failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub API returned HTTP {}", resp.status()));
    }

    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read release metadata: {}", e))?;
    let rel = serde_json::from_str::<GhLatestRelease>(&body)
        .map_err(|e| format!("Invalid release metadata: {}", e))?;

    let latest_version = rel
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let has_update = is_newer_version(&current_version, &latest_version);

    Ok(UpdateInfo {
        current_version,
        latest_version,
        has_update,
        release_url: rel.html_url,
    })
}

#[tauri::command]
fn get_pairing_info(state: State<'_, AppState>) -> PairingInfo {
    state.server.pairing_info()
}

#[tauri::command]
fn regenerate_token(state: State<'_, AppState>) -> PairingInfo {
    let info = state.server.regenerate_token();
    state.overlay.save_pairing_token(info.token.clone());
    info
}

#[tauri::command]
fn set_interface_ip(state: State<'_, AppState>, ip: String) -> PairingInfo {
    state.server.set_interface_ip(ip)
}

#[tauri::command]
fn get_phone_status(state: State<'_, AppState>) -> PhoneStatus {
    state.server.phone_status.read().clone()
}

#[tauri::command]
fn get_dsp_settings(state: State<'_, AppState>) -> DspSettings {
    state.audio.settings.read().clone()
}

#[tauri::command]
fn set_dsp_settings(state: State<'_, AppState>, app: AppHandle, settings: DspSettings) {
    let muted = settings.muted;
    state.overlay.save_dsp(settings.clone());
    state.audio.update_settings(settings);
    state.server.send_mute_to_phone(muted);
    broadcast_current_tweaks(&app);
}

#[tauri::command]
fn list_audio_devices(state: State<'_, AppState>) -> Vec<AudioDeviceInfo> {
    state.audio.list_devices()
}

#[tauri::command]
fn get_active_device(state: State<'_, AppState>) -> String {
    state.audio.active_device.read().clone()
}

#[tauri::command]
fn select_audio_device(state: State<'_, AppState>, name: String) -> String {
    let resolved = state.audio.select_device(Some(name));
    if !resolved.is_empty() && resolved != "Unavailable" {
        state.overlay.save_output_device(Some(resolved.clone()));
    }
    resolved
}

#[tauri::command]
fn play_test_tone(state: State<'_, AppState>) -> Result<String, String> {
    state.audio.play_test_tone()
}

#[tauri::command]
fn play_ui_cue(state: State<'_, AppState>, kind: String) {
    state.audio.play_ui_cue(&kind);
}

#[tauri::command]
fn get_asr_status(state: State<'_, AppState>) -> AsrStatus {
    state.asr.get_status()
}

#[tauri::command]
fn set_asr_enabled(state: State<'_, AppState>, app: AppHandle, enabled: bool) {
    state.asr.set_enabled(enabled, app);
}

#[tauri::command]
fn select_asr_model(state: State<'_, AppState>, app: AppHandle, model_id: String) {
    state.asr.select_model(model_id, app);
}

#[tauri::command]
fn get_overlay_config(state: State<'_, AppState>) -> OverlayConfig {
    state.overlay.get_config()
}

#[tauri::command]
fn set_hotkey(
    state: State<'_, AppState>,
    app: AppHandle,
    hotkey: String,
) -> Result<OverlayConfig, String> {
    state.overlay.set_hotkey(&app, hotkey)
}

#[tauri::command]
fn set_hotkey_mode(state: State<'_, AppState>, mode: String) -> Result<OverlayConfig, String> {
    state.overlay.set_hotkey_mode(mode)
}

#[tauri::command]
fn get_dictation_auto_paste(state: State<'_, AppState>) -> bool {
    state.overlay.get_dictation_auto_paste()
}

#[tauri::command]
fn set_dictation_auto_paste(state: State<'_, AppState>, enabled: bool) {
    state.overlay.set_dictation_auto_paste(enabled);
    state.asr.set_auto_paste(enabled);
}

#[tauri::command]
fn set_overlay_position(
    state: State<'_, AppState>,
    app: AppHandle,
    position: String,
) -> Result<OverlayConfig, String> {
    let cfg = state.overlay.set_position(&app, position)?;
    let (x, y) = overlay::anchor_normalized_coords(&cfg.position);
    state
        .server
        .set_overlay_position_state(cfg.position.clone(), x, y);
    Ok(cfg)
}

#[tauri::command]
fn set_overlay_orientation(
    state: State<'_, AppState>,
    app: AppHandle,
    orientation: String,
) -> Result<OverlayConfig, String> {
    let cfg = state.overlay.set_orientation(&app, orientation)?;
    let (x, y) = overlay::anchor_normalized_coords(&cfg.position);
    state
        .server
        .set_overlay_position_state(cfg.position.clone(), x, y);
    broadcast_current_tweaks(&app);
    Ok(cfg)
}

#[tauri::command]
fn sync_ui_prefs(
    state: State<'_, AppState>,
    app: AppHandle,
    compact: bool,
    auto_compact_sec: u32,
) {
    state.server.compact.store(compact, Ordering::Relaxed);
    state
        .server
        .auto_compact_sec
        .store(auto_compact_sec, Ordering::Relaxed);
    broadcast_current_tweaks(&app);
}

#[tauri::command]
fn set_overlay_expanded(
    state: State<'_, AppState>,
    app: AppHandle,
    expanded: bool,
) -> Result<(), String> {
    state.overlay.set_expanded(&app, expanded)
}

#[tauri::command]
fn hide_overlay(app: AppHandle) {
    set_overlay_visibility(&app, false, false);
}

#[tauri::command]
fn get_startup_config(state: State<'_, AppState>) -> StartupConfig {
    state.overlay.get_startup_config()
}

#[tauri::command]
fn set_startup_config(
    state: State<'_, AppState>,
    launch_at_startup: bool,
    start_hidden: bool,
) -> Result<StartupConfig, String> {
    state
        .overlay
        .set_startup_config(launch_at_startup, start_hidden)
}

fn resolve_adb_path() -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = std::process::Command::new("where")
            .arg("adb")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() {
                if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                    let trimmed = first.trim();
                    if !trimmed.is_empty() {
                        return std::path::PathBuf::from(trimmed);
                    }
                }
            }
        }
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let sdk_adb = std::path::PathBuf::from(local_app_data)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join("adb.exe");
            if sdk_adb.exists() {
                return sdk_adb;
            }
        }
    }
    std::path::PathBuf::from("adb")
}

#[tauri::command]
fn setup_usb_tunnel() -> Result<String, String> {
    let adb = resolve_adb_path();
    let mut cmd = std::process::Command::new(&adb);
    cmd.args(["reverse", "tcp:8443", "tcp:8443"]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd.output().map_err(|_| {
        "ADB not found — install Android Platform Tools or connect via Wi-Fi".to_string()
    })?;

    if output.status.success() {
        return Ok("USB tunnel active (127.0.0.1:8443)".to_string());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() { stderr } else { stdout };
    let lower = detail.to_lowercase();
    if lower.contains("no devices") || lower.contains("not found") {
        Err("No Android USB device found — enable USB debugging and reconnect".to_string())
    } else if lower.contains("unauthorized") {
        Err("Phone unauthorized — tap Allow USB debugging on your phone".to_string())
    } else if lower.contains("offline") {
        Err("USB device offline — unplug and reconnect your phone".to_string())
    } else if detail.is_empty() {
        Err("Failed to create ADB USB tunnel".to_string())
    } else {
        Err(detail)
    }
}

/// Shows or hides the desktop overlay without modifying mic mute state,
/// re-anchoring & restoring always-on-top when shown, broadcasting `overlayState`
/// to the connected phone, and emitting `overlay:toggled` to the desktop UI.
pub(crate) fn set_overlay_visibility(app: &AppHandle, visible: bool, focus: bool) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    if let Some(w) = app.get_webview_window("main") {
        if visible {
            let _ = w.show();
            let _ = w.set_always_on_top(true);
            if focus {
                let _ = w.set_focus();
            }
        } else {
            let _ = w.hide();
        }
    }

    state.server.set_overlay_visible_state(visible);
    let current_muted = state.audio.settings.read().muted;
    let _ = app.emit(
        "overlay:toggled",
        OverlayToggledPayload {
            visible,
            muted: current_muted,
        },
    );
}

fn set_overlay_and_mic_state(app: &AppHandle, next_visible: bool, next_muted: bool) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Some(w) = app.get_webview_window("main") else {
        return;
    };

    if next_visible {
        let _ = w.show();
        let _ = w.set_always_on_top(true);
    } else {
        let _ = w.hide();
    }

    let mut dsp = state.audio.settings.read().clone();
    dsp.muted = next_muted;
    state.audio.update_settings(dsp);
    state.server.send_mute_to_phone(next_muted);
    state.server.set_overlay_visible_state(next_visible);

    let _ = app.emit(
        "overlay:toggled",
        OverlayToggledPayload {
            visible: next_visible,
            muted: next_muted,
        },
    );
}

fn toggle_overlay_and_mic(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };
    let currently_visible = w.is_visible().unwrap_or(false);
    let next_visible = !currently_visible;
    let next_muted = !next_visible;
    set_overlay_and_mic_state(app, next_visible, next_muted);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    let mode = app
                        .try_state::<AppState>()
                        .map(|s| s.overlay.get_hotkey_mode())
                        .unwrap_or_else(|| "toggle".to_string());
                    if mode == "ptt" {
                        match event.state() {
                            ShortcutState::Pressed => set_overlay_and_mic_state(app, true, false),
                            ShortcutState::Released => set_overlay_and_mic_state(app, false, true),
                        }
                    } else if event.state() == ShortcutState::Pressed {
                        toggle_overlay_and_mic(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();
            let _ = tray::setup_tray(&handle);

            let phone_muted = Arc::new(AtomicBool::new(false));
            let overlay = OverlayManager::load();
            let persisted = overlay.get_persisted_config();
            let (asr, asr_tx) = AsrManager::new(handle.clone(), persisted.dictation_auto_paste);
            let audio = AudioEngine::new(
                phone_muted.clone(),
                Some(asr_tx),
                persisted.dsp.clone(),
                persisted.output_device.clone(),
            );
            let init_pos_str = persisted.position.clone();
            let (init_x, init_y) = overlay::anchor_normalized_coords(&init_pos_str);
            let pairing_token = match persisted
                .pairing_token
                .clone()
                .filter(|t| !t.trim().is_empty())
            {
                Some(existing) => existing,
                None => {
                    let fresh = server::generate_token();
                    overlay.save_pairing_token(fresh.clone());
                    fresh
                }
            };

            let handle_for_overlay = handle.clone();
            let overlay_cb: server::OverlayCommandCallback =
                Arc::new(move |cmd: server::PhoneOverlayCommand| match cmd {
                    server::PhoneOverlayCommand::SetVisible(visible) => {
                        set_overlay_visibility(&handle_for_overlay, visible, false);
                        if visible {
                            let _ = handle_for_overlay.emit(
                                "phone:action",
                                PhoneActionPayload {
                                    label: "Overlay shown".to_string(),
                                    tone: "nominal".to_string(),
                                },
                            );
                        }
                    }
                    server::PhoneOverlayCommand::MoveNormalized { x, y } => {
                        if let Some(w) = handle_for_overlay.get_webview_window("main") {
                            let _ = overlay::move_overlay_normalized(&w, x, y);
                        }
                        if let Some(st) = handle_for_overlay.try_state::<AppState>() {
                            st.overlay.invalidate_cached_rect();
                            st.server.update_overlay_coords_silent(x, y);
                        }
                    }
                    server::PhoneOverlayCommand::SetPosition(position) => {
                        if let Some(st) = handle_for_overlay.try_state::<AppState>() {
                            if let Ok(cfg) = st.overlay.set_position(&handle_for_overlay, position) {
                                let (ax, ay) = overlay::anchor_normalized_coords(&cfg.position);
                                st.server
                                    .set_overlay_position_state(cfg.position.clone(), ax, ay);
                                let _ =
                                    handle_for_overlay.emit("overlay:position", cfg.position.clone());
                                let _ = handle_for_overlay.emit("overlay:config", cfg.clone());
                                let label = match cfg.position.as_str() {
                                    "top-center" => "Moved to top",
                                    "left-center" => "Moved to left",
                                    "right-center" => "Moved to right",
                                    _ => "Moved to bottom",
                                };
                                let _ = handle_for_overlay.emit(
                                    "phone:action",
                                    PhoneActionPayload {
                                        label: label.to_string(),
                                        tone: "nominal".to_string(),
                                    },
                                );
                            }
                        }
                    }
                    server::PhoneOverlayCommand::SetTab(tab) => {
                        if matches!(tab.as_str(), "none" | "qr" | "settings") {
                            let _ = handle_for_overlay.emit("phone:set-tab", tab);
                        }
                    }
                    server::PhoneOverlayCommand::UpdateDesktopTweaks(patch) => {
                        handle_phone_desktop_tweaks(&handle_for_overlay, patch);
                    }
                });
            let server = ServerState::new(
                audio.ingress.clone(),
                (init_pos_str, init_x, init_y),
                Some(pairing_token),
                Some(overlay_cb),
            );
            server.set_desktop_tweaks_state(
                DesktopTweaksSnapshot {
                    orientation: persisted.orientation.clone(),
                    compact: false,
                    auto_compact_sec: 0,
                    preset: persisted.dsp.preset.clone(),
                    gain_db: persisted.dsp.gain_db,
                    denoise_enabled: persisted.dsp.denoise_enabled,
                    gate_enabled: persisted.dsp.gate_enabled,
                    monitor_enabled: false,
                },
                false,
            );

            // Anchor overlay pill on primary monitor and register configured global hotkey
            let _ = overlay.apply_window_geometry(&handle);
            overlay.register_initial_hotkey(&handle);

            // Boot silently in the tray if start_hidden is enabled
            if persisted.start_hidden {
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.hide();
                }
                server.set_overlay_visible_state(false);
            }

            // Spawn local HTTPS + WSS server
            let server_for_task = server.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = start_https_server(server_for_task).await {
                    eprintln!("myke HTTPS server error: {}", e);
                }
            });

            // Sync phone_muted atomic and emit 30Hz telemetry to UI
            let telemetry_ref = audio.telemetry.clone();
            let phone_status_ref = server.phone_status.clone();
            let phone_muted_sync = phone_muted.clone();
            let app_emit = handle.clone();
            tauri::async_runtime::spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_millis(33));
                loop {
                    interval.tick().await;
                    let ps = phone_status_ref.read().clone();
                    phone_muted_sync.store(ps.phone_muted, Ordering::Relaxed);
                    let snap = telemetry_ref.read().clone();
                    let _ = app_emit.emit("audio:telemetry", snap);
                    let _ = app_emit.emit("phone:status", ps);
                }
            });

            app.manage(AppState {
                server,
                audio,
                asr,
                overlay,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_pairing_info,
            regenerate_token,
            set_interface_ip,
            get_phone_status,
            get_dsp_settings,
            set_dsp_settings,
            list_audio_devices,
            get_active_device,
            select_audio_device,
            play_test_tone,
            play_ui_cue,
            get_asr_status,
            set_asr_enabled,
            select_asr_model,
            get_overlay_config,
            set_hotkey,
            set_hotkey_mode,
            set_overlay_position,
            set_overlay_orientation,
            set_overlay_expanded,
            sync_ui_prefs,
            hide_overlay,
            get_startup_config,
            set_startup_config,
            setup_usb_tunnel,
            get_dictation_auto_paste,
            set_dictation_auto_paste,
            check_for_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running myke");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_major_minor_patch_and_v_prefix() {
        assert!(is_newer_version("0.6.0", "0.7.0"));
        assert!(!is_newer_version("0.6.0", "0.6.0"));
        assert!(is_newer_version("0.9.0", "0.10.0"));
        assert!(is_newer_version("0.6.0", "v0.6.1"));
        assert!(!is_newer_version("1.0.0", "0.9.9"));
        assert!(is_newer_version("0.6.0", "1.0.0"));
    }
}
