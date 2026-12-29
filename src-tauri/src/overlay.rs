use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager, PhysicalPosition, Position, WebviewWindow};
#[cfg(not(target_os = "windows"))]
use tauri::{LogicalSize, Size};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

pub const DEFAULT_HOTKEY: &str = "CommandOrControl+Shift+M";
pub const DEFAULT_POSITION: &str = "bottom-center";

pub const COMPACT_WIDTH: f64 = 388.0;
pub const COMPACT_HEIGHT: f64 = 112.0;
pub const EXPANDED_WIDTH: f64 = 388.0;
pub const EXPANDED_HEIGHT: f64 = 488.0;
pub const ANCHOR_MARGIN_TOP_LOGICAL: f64 = 12.0;
pub const ANCHOR_MARGIN_BOTTOM_LOGICAL: f64 = 12.0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayConfig {
    pub hotkey: String,
    pub position: String,
}

impl Default for OverlayConfig {
    fn default() -> Self {
        Self {
            hotkey: DEFAULT_HOTKEY.to_string(),
            position: DEFAULT_POSITION.to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayToggledPayload {
    pub visible: bool,
    pub muted: bool,
}

pub struct OverlayManager {
    pub config: Arc<RwLock<OverlayConfig>>,
    pub expanded: Arc<AtomicBool>,
    last_rect: Arc<Mutex<Option<(i32, i32, i32, i32)>>>,
}

impl OverlayManager {
    pub fn load() -> Self {
        let cfg = load_config_from_disk();
        Self {
            config: Arc::new(RwLock::new(cfg)),
            expanded: Arc::new(AtomicBool::new(false)),
            last_rect: Arc::new(Mutex::new(None)),
        }
    }

    pub fn get_config(&self) -> OverlayConfig {
        self.config.read().clone()
    }

    pub fn is_expanded(&self) -> bool {
        self.expanded.load(Ordering::Relaxed)
    }

    pub fn register_initial_hotkey(&self, app: &AppHandle) {
        let hotkey = self.config.read().hotkey.clone();
        if let Ok(shortcut) = parse_hotkey(&hotkey) {
            if let Err(e) = app.global_shortcut().register(shortcut) {
                eprintln!("Failed to register initial global hotkey '{}': {}", hotkey, e);
            }
        }
    }

    pub fn set_hotkey(&self, app: &AppHandle, raw_hotkey: String) -> Result<OverlayConfig, String> {
        let hotkey = raw_hotkey.trim().to_string();
        let new_shortcut = parse_hotkey(&hotkey)?;

        let old_hotkey = self.config.read().hotkey.clone();
        if old_hotkey.eq_ignore_ascii_case(&hotkey) {
            let mut cfg = self.config.write();
            cfg.hotkey = hotkey;
            let snapshot = cfg.clone();
            drop(cfg);
            save_config_to_disk(&snapshot)?;
            return Ok(snapshot);
        }

        let gs = app.global_shortcut();
        let old_shortcut = parse_hotkey(&old_hotkey).ok();
        if let Some(old_sc) = old_shortcut {
            let _ = gs.unregister(old_sc);
        }

        if let Err(e) = gs.register(new_shortcut) {
            // Roll back to previous shortcut so user isn't left without a working hotkey
            if let Some(old_sc) = old_shortcut {
                let _ = gs.register(old_sc);
            }
            return Err(format!(
                "Could not register '{}' (it may already be in use): {}",
                hotkey, e
            ));
        }

        let snapshot = {
            let mut cfg = self.config.write();
            cfg.hotkey = hotkey;
            cfg.clone()
        };
        save_config_to_disk(&snapshot)?;
        Ok(snapshot)
    }

    pub fn set_position(
        &self,
        app: &AppHandle,
        raw_position: String,
    ) -> Result<OverlayConfig, String> {
        let position = validate_position(&raw_position)?;
        let snapshot = {
            let mut cfg = self.config.write();
            cfg.position = position.to_string();
            cfg.clone()
        };
        save_config_to_disk(&snapshot)?;
        self.apply_window_geometry(app)?;
        Ok(snapshot)
    }

    pub fn set_expanded(&self, app: &AppHandle, expanded: bool) -> Result<(), String> {
        let prev = self.expanded.swap(expanded, Ordering::Relaxed);
        if prev == expanded && self.last_rect.lock().is_some() {
            return Ok(());
        }
        self.apply_window_geometry(app)
    }

    pub fn invalidate_cached_rect(&self) {
        *self.last_rect.lock() = None;
    }

    pub fn apply_window_geometry(&self, app: &AppHandle) -> Result<(), String> {
        let Some(window) = app.get_webview_window("main") else {
            return Err("Main overlay window not found".to_string());
        };
        let position = self.config.read().position.clone();
        let expanded = self.is_expanded();
        position_overlay_window(&window, &position, expanded, &self.last_rect)
    }
}

pub fn config_file_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("myke")
        .join("config.json")
}

pub fn load_config_from_disk() -> OverlayConfig {
    let path = config_file_path();
    let Ok(raw) = fs::read_to_string(&path) else {
        return OverlayConfig::default();
    };
    let Ok(mut cfg) = serde_json::from_str::<OverlayConfig>(&raw) else {
        return OverlayConfig::default();
    };
    if parse_hotkey(&cfg.hotkey).is_err() {
        cfg.hotkey = DEFAULT_HOTKEY.to_string();
    }
    if validate_position(&cfg.position).is_err() {
        cfg.position = DEFAULT_POSITION.to_string();
    }
    cfg
}

pub fn save_config_to_disk(cfg: &OverlayConfig) -> Result<(), String> {
    let path = config_file_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {}", e))?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Failed to serialize overlay config: {}", e))?;
    fs::write(&path, json).map_err(|e| format!("Failed to write overlay config: {}", e))
}

pub fn parse_hotkey(hotkey: &str) -> Result<Shortcut, String> {
    let trimmed = hotkey.trim();
    if trimmed.is_empty() {
        return Err("Hotkey cannot be empty".to_string());
    }
    Shortcut::from_str(trimmed)
        .map_err(|e| format!("Invalid hotkey '{}': {}", trimmed, e))
}

pub fn validate_position(pos: &str) -> Result<&'static str, String> {
    match pos.trim() {
        "bottom-center" => Ok("bottom-center"),
        "top-center" => Ok("top-center"),
        other => Err(format!(
            "Invalid overlay position '{}' (expected 'bottom-center' or 'top-center')",
            other
        )),
    }
}

pub fn compute_anchor_physical_position(
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    scale_factor: f64,
    logical_w: f64,
    logical_h: f64,
    position: &str,
) -> (i32, i32) {
    let win_w = (logical_w * scale_factor).round() as i32;
    let win_h = (logical_h * scale_factor).round() as i32;
    let margin_logical = if position == "top-center" {
        ANCHOR_MARGIN_TOP_LOGICAL
    } else {
        ANCHOR_MARGIN_BOTTOM_LOGICAL
    };
    let margin = (margin_logical * scale_factor).round() as i32;

    let x = work_x + ((work_w as i32 - win_w) / 2);
    let y = if position == "top-center" {
        work_y + margin
    } else {
        work_y + work_h as i32 - win_h - margin
    };
    (x, y)
}

pub fn anchor_normalized_coords(position: &str) -> (f64, f64) {
    if position == "top-center" {
        (0.5, 0.0)
    } else {
        (0.5, 1.0)
    }
}

pub fn compute_normalized_physical_position(
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
    win_w: u32,
    win_h: u32,
    x_norm: f64,
    y_norm: f64,
) -> (i32, i32) {
    let xn = if x_norm.is_finite() {
        x_norm.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let yn = if y_norm.is_finite() {
        y_norm.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let avail_w = (work_w as f64 - win_w as f64).max(0.0);
    let avail_h = (work_h as f64 - win_h as f64).max(0.0);
    let px_x = work_x + (xn * avail_w).round() as i32;
    let px_y = work_y + (yn * avail_h).round() as i32;
    (px_x, px_y)
}

pub fn move_overlay_normalized(
    window: &WebviewWindow,
    x_norm: f64,
    y_norm: f64,
) -> Result<(), String> {
    let monitor = window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten())
        .ok_or_else(|| "No monitor available for overlay positioning".to_string())?;

    let scale = monitor.scale_factor();
    let wa = monitor.work_area();
    let outer = window.outer_size().ok();
    let win_w = outer
        .map(|s| s.width)
        .unwrap_or_else(|| (COMPACT_WIDTH * scale).round() as u32);
    let win_h = outer
        .map(|s| s.height)
        .unwrap_or_else(|| (COMPACT_HEIGHT * scale).round() as u32);

    let (px_x, px_y) = compute_normalized_physical_position(
        wa.position.x,
        wa.position.y,
        wa.size.width,
        wa.size.height,
        win_w,
        win_h,
        x_norm,
        y_norm,
    );
    window
        .set_position(Position::Physical(PhysicalPosition::new(px_x, px_y)))
        .map_err(|e| format!("Failed to move overlay: {}", e))
}

#[cfg(target_os = "windows")]
fn set_window_rect_atomic(
    window: &WebviewWindow,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<(), String> {
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_NOOWNERZORDER: u32 = 0x0200;

    extern "system" {
        fn SetWindowPos(
            hwnd: isize,
            hwnd_insert_after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
    }

    let hwnd = window
        .hwnd()
        .map_err(|e| format!("Failed to get window HWND: {}", e))?;
    let ok = unsafe {
        SetWindowPos(
            hwnd.0 as isize,
            0,
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        )
    };
    if ok == 0 {
        return Err("Win32 SetWindowPos failed".to_string());
    }
    Ok(())
}

pub fn position_overlay_window(
    window: &WebviewWindow,
    position: &str,
    expanded: bool,
    last_rect: &Mutex<Option<(i32, i32, i32, i32)>>,
) -> Result<(), String> {
    let (logical_w, logical_h) = if expanded {
        (EXPANDED_WIDTH, EXPANDED_HEIGHT)
    } else {
        (COMPACT_WIDTH, COMPACT_HEIGHT)
    };

    let monitor = window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten());

    if let Some(mon) = monitor {
        let scale = mon.scale_factor();
        let wa = mon.work_area();
        let (x, y) = compute_anchor_physical_position(
            wa.position.x,
            wa.position.y,
            wa.size.width,
            wa.size.height,
            scale,
            logical_w,
            logical_h,
            position,
        );
        let phys_w = (logical_w * scale).round() as i32;
        let phys_h = (logical_h * scale).round() as i32;
        let target = (x, y, phys_w, phys_h);

        {
            let guard = last_rect.lock();
            if *guard == Some(target) {
                return Ok(());
            }
        }

        #[cfg(target_os = "windows")]
        {
            set_window_rect_atomic(window, x, y, phys_w, phys_h)?;
        }

        #[cfg(not(target_os = "windows"))]
        {
            window
                .set_size(Size::Logical(LogicalSize::new(logical_w, logical_h)))
                .map_err(|e| format!("Failed to resize overlay: {}", e))?;
            window
                .set_position(Position::Physical(PhysicalPosition::new(x, y)))
                .map_err(|e| format!("Failed to position overlay: {}", e))?;
        }

        *last_rect.lock() = Some(target);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_config_defaults_to_ctrl_shift_m_and_bottom_center() {
        let cfg = OverlayConfig::default();
        assert_eq!(cfg.hotkey, "CommandOrControl+Shift+M");
        assert_eq!(cfg.position, "bottom-center");
    }

    #[test]
    fn overlay_config_roundtrips_json_serialization() {
        let cfg = OverlayConfig {
            hotkey: "Alt+M".to_string(),
            position: "top-center".to_string(),
        };
        let json = serde_json::to_string(&cfg).expect("serialize");
        let decoded: OverlayConfig = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, cfg);
    }

    #[test]
    fn validate_hotkey_accepts_valid_and_rejects_invalid() {
        assert!(parse_hotkey("CommandOrControl+Shift+M").is_ok());
        assert!(parse_hotkey("Alt+M").is_ok());
        assert!(parse_hotkey("Ctrl+Alt+V").is_ok());
        assert!(parse_hotkey("F9").is_ok());
        assert!(parse_hotkey("").is_err());
        assert!(parse_hotkey("   ").is_err());
        assert!(parse_hotkey("NotARealModifier+NopeKey").is_err());
    }

    #[test]
    fn validate_position_accepts_bottom_and_top_center() {
        assert_eq!(validate_position("bottom-center"), Ok("bottom-center"));
        assert_eq!(validate_position("top-center"), Ok("top-center"));
        assert!(validate_position("center").is_err());
        assert!(validate_position("").is_err());
    }

    #[test]
    fn compute_anchor_position_places_bottom_and_top_center_with_margin() {
        assert_eq!(COMPACT_WIDTH, EXPANDED_WIDTH);
        assert_eq!(COMPACT_WIDTH, 388.0);

        // 1920x1040 work area (40px taskbar), 1.0 DPI scale
        let (bx, by) = compute_anchor_physical_position(
            0,
            0,
            1920,
            1040,
            1.0,
            COMPACT_WIDTH,
            COMPACT_HEIGHT,
            "bottom-center",
        );
        assert_eq!(bx, (1920 - 388) / 2);
        assert_eq!(by, 1040 - 112 - 12);

        let (tx, ty) = compute_anchor_physical_position(
            0,
            0,
            1920,
            1040,
            1.0,
            EXPANDED_WIDTH,
            EXPANDED_HEIGHT,
            "top-center",
        );
        assert_eq!(tx, (1920 - 388) / 2);
        assert_eq!(ty, 12);
    }

    #[test]
    fn anchor_normalized_coords_maps_top_and_bottom() {
        assert_eq!(anchor_normalized_coords("top-center"), (0.5, 0.0));
        assert_eq!(anchor_normalized_coords("bottom-center"), (0.5, 1.0));
    }

    #[test]
    fn normalized_move_clamps_and_maps_within_work_area() {
        // Out-of-range inputs clamp cleanly to [0, 1]
        assert_eq!(
            compute_normalized_physical_position(10, 20, 1920, 1040, 360, 112, -0.5, -2.0),
            (10, 20)
        );
        assert_eq!(
            compute_normalized_physical_position(10, 20, 1920, 1040, 360, 112, 1.5, 9.0),
            (10 + 1920 - 360, 20 + 1040 - 112)
        );
        // Center maps to exact center of available range
        assert_eq!(
            compute_normalized_physical_position(0, 0, 1920, 1040, 360, 112, 0.5, 0.5),
            ((1920 - 360) / 2, (1040 - 112) / 2)
        );
        // Non-finite falls back safely to center
        assert_eq!(
            compute_normalized_physical_position(0, 0, 1920, 1040, 360, 112, f64::NAN, f64::INFINITY),
            ((1920 - 360) / 2, (1040 - 112) / 2)
        );
    }
}
