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
use server::{start_https_server, ServerState};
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

struct AppState {
    server: ServerState,
    audio: AudioEngine,
    asr: AsrManager,
    overlay: OverlayManager,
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
fn set_dsp_settings(state: State<'_, AppState>, settings: DspSettings) {
    let muted = settings.muted;
    state.overlay.save_dsp(settings.clone());
    state.audio.update_settings(settings);
    state.server.send_mute_to_phone(muted);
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
                                let label = if cfg.position == "top-center" {
                                    "Moved to top"
                                } else {
                                    "Moved to bottom"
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
                });
            let server = ServerState::new(
                audio.ingress.clone(),
                (init_pos_str, init_x, init_y),
                Some(pairing_token),
                Some(overlay_cb),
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
            set_overlay_expanded,
            hide_overlay,
            get_startup_config,
            set_startup_config,
            setup_usb_tunnel,
            get_dictation_auto_paste,
            set_dictation_auto_paste,
        ])
        .run(tauri::generate_context!())
        .expect("error while running myke");
}
