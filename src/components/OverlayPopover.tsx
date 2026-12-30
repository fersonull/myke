import { useEffect, useRef, useState } from "preact/hooks";
import {
  getTelemetry,
  subscribeGateOpen,
  subscribeOutputDb,
  subscribeTelemetry,
} from "../lib/telemetryStore";
import { BarSlider } from "./BarSlider";
import { CustomSelect } from "./CustomSelect";
import { Tooltip } from "./Tooltip";
import type {
  AsrStatus,
  AudioDeviceInfo,
  DspSettings,
  HotkeyMode,
  OverlayConfig,
  OverlayOrientation,
  OverlayPosition,
  PairingInfo,
  PhoneStatus,
  PopoverTab,
  StartupConfig,
  ToastTone,
  UpdateInfo,
} from "../types";

interface OverlayPopoverProps {
  tab: Exclude<PopoverTab, null>;
  open: boolean;
  pairing: PairingInfo | null;
  phone: PhoneStatus;
  settings: DspSettings;
  devices: AudioDeviceInfo[];
  activeDevice: string;
  overlayConfig: OverlayConfig;
  startupConfig: StartupConfig;
  asr: AsrStatus;
  dictationAutoPaste: boolean;
  recordingHotkey: boolean;
  soundCuesEnabled: boolean;
  onToggleSoundCues: () => void;
  onUpdateStartupConfig: (patch: Partial<StartupConfig>) => Promise<void>;
  onSetHotkeyMode: (mode: HotkeyMode) => Promise<void>;
  onToggleAsr: (enabled: boolean) => void;
  onToggleAutoPaste: (enabled: boolean) => void;
  onChangeTab: (tab: Exclude<PopoverTab, null>) => void;
  onClose: () => void;
  onTransitionEnd?: () => void;
  onSelectInterface: (ip: string) => void;
  onRegenerateToken: () => void;
  onSelectDevice: (name: string) => void;
  onRefreshDevices: () => Promise<void>;
  onTestOutput: () => Promise<void>;
  onSetupUsbTunnel: () => Promise<string>;
  onUpdateSettings: (patch: Partial<DspSettings>) => void;
  onSetRecordingHotkey: (recording: boolean) => void;
  onSetHotkey: (hotkey: string) => Promise<void>;
  onSetPosition: (position: OverlayPosition) => Promise<void>;
  onSetOrientation: (orientation: OverlayOrientation) => Promise<void>;
  autoCompactSec: number;
  onSetAutoCompactSec: (sec: number) => void;
  updateInfo: UpdateInfo | null;
  checkingUpdate: boolean;
  updateError: string | null;
  onCheckUpdate: () => void;
  onShowToast: (label: string, tone?: ToastTone) => void;
}

/** Isolated LED that re-renders ONLY when gateOpen flips boolean. */
function GateLed() {
  const [open, setOpen] = useState(() => getTelemetry().gateOpen);
  useEffect(() => subscribeGateOpen(setOpen), []);
  return <span class={`gate-led ${open ? "open" : ""}`} />;
}

/** Zero-re-render dB readout updated directly via DOM textContent ref. */
function SignalDbReadout() {
  const spanRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let lastPainted = 0;
    const paint = (db: number) => {
      if (!spanRef.current) return;
      spanRef.current.textContent = db <= -90 ? "-∞ dB" : `${db.toFixed(1)} dB`;
    };
    paint(getTelemetry().outputRmsDb);
    return subscribeOutputDb((db) => {
      const now = performance.now();
      if (now - lastPainted < 90) return;
      lastPainted = now;
      paint(db);
    });
  }, []);

  return <span ref={spanRef} class="control-value mono">-∞ dB</span>;
}

/** Isolated 400ms-throttled link health strip (zero 30Hz re-renders on OverlayPopover). */
function LinkHealth({ connected }: { connected: boolean }) {
  const [stats, setStats] = useState(() => {
    const t = getTelemetry();
    return {
      rttMs: t.rttMs,
      bufferMs: t.bufferMs,
      droppedFrames: t.droppedFrames,
      recentDrop: false,
    };
  });

  const lastUpdateRef = useRef(0);
  const lastDropsRef = useRef(getTelemetry().droppedFrames);
  const lastDropAtRef = useRef(0);

  useEffect(() => {
    return subscribeTelemetry((snap) => {
      const now = performance.now();
      if (snap.droppedFrames > lastDropsRef.current) {
        lastDropAtRef.current = now;
      }
      lastDropsRef.current = snap.droppedFrames;

      if (now - lastUpdateRef.current < 400) return;
      lastUpdateRef.current = now;

      const recentDrop = lastDropAtRef.current > 0 && now - lastDropAtRef.current < 5000;
      setStats({
        rttMs: snap.rttMs,
        bufferMs: snap.bufferMs,
        droppedFrames: snap.droppedFrames,
        recentDrop,
      });
    });
  }, []);

  const dotClass = !connected
    ? "status-dot"
    : stats.rttMs > 120
    ? "status-dot live"
    : stats.rttMs >= 60 || stats.recentDrop
    ? "status-dot warn"
    : "status-dot nominal";

  return (
    <div class="link-health" aria-label="Connection health">
      <span class={dotClass} aria-hidden="true" />
      <div class="link-health-metrics">
        <span class="lh-item">
          <span class="lh-key">RTT</span>
          <span class="lh-val mono">{connected && stats.rttMs > 0 ? `${stats.rttMs} ms` : "-- ms"}</span>
        </span>
        <span class="lh-item">
          <span class="lh-key">Buffer</span>
          <span class="lh-val mono">{connected ? `${Math.round(stats.bufferMs)} ms` : "-- ms"}</span>
        </span>
        <span class="lh-item">
          <span class="lh-key">Drops</span>
          <span class="lh-val mono">{connected ? stats.droppedFrames : 0}</span>
        </span>
      </div>
    </div>
  );
}

const VOICE_PRESETS: Record<
  "natural" | "broadcast" | "noisy",
  Partial<DspSettings>
> = {
  natural: {
    preset: "natural",
    gainDb: 0,
    hpfHz: 80,
    denoiseEnabled: true,
    denoiseMix: 0.6,
    gateEnabled: true,
    gateThresholdDb: -45,
    eqWarmthDb: 0,
    eqClarityDb: 0,
    eqAirDb: 0,
    limiterEnabled: true,
  },
  broadcast: {
    preset: "broadcast",
    gainDb: 4,
    hpfHz: 80,
    denoiseEnabled: true,
    denoiseMix: 0.85,
    gateEnabled: true,
    gateThresholdDb: -42,
    eqWarmthDb: 3,
    eqClarityDb: 2,
    eqAirDb: 1.5,
    limiterEnabled: true,
  },
  noisy: {
    preset: "noisy",
    gainDb: 2,
    hpfHz: 120,
    denoiseEnabled: true,
    denoiseMix: 1.0,
    gateEnabled: true,
    gateThresholdDb: -34,
    eqWarmthDb: 0,
    eqClarityDb: 1.5,
    eqAirDb: 0,
    limiterEnabled: true,
  },
};

function fmtSignedDb(val: number): string {
  return `${val >= 0 ? `+${val.toFixed(1)}` : val.toFixed(1)} dB`;
}

function formatHotkeyDisplay(hotkey: string): string {
  return hotkey
    .replace(/CommandOrControl/gi, "Ctrl")
    .replace(/CmdOrCtrl/gi, "Ctrl")
    .split("+")
    .join(" + ");
}

function eventToTauriShortcut(e: KeyboardEvent): string | null {
  const key = e.key;
  if (
    key === "Control" ||
    key === "Shift" ||
    key === "Alt" ||
    key === "Meta" ||
    key === "OS" ||
    key === "Dead"
  ) {
    return null;
  }

  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push("CommandOrControl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");

  let normalizedKey = "";
  if (/^F([1-9]|1[0-2])$/i.test(key)) {
    normalizedKey = key.toUpperCase();
  } else if (key === " ") {
    normalizedKey = "Space";
  } else if (key.length === 1 && /[a-zA-Z0-9]/.test(key)) {
    normalizedKey = key.toUpperCase();
  } else if (
    ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert", "Delete", "Tab", "Enter", "Backspace"].includes(key)
  ) {
    normalizedKey = key;
  } else if (e.code && /^Key([A-Z])$/.test(e.code)) {
    normalizedKey = e.code.slice(3);
  } else if (e.code && /^Digit([0-9])$/.test(e.code)) {
    normalizedKey = e.code.slice(5);
  } else {
    return null;
  }

  const isFnKey = /^F([1-9]|1[0-2])$/.test(normalizedKey);
  if (mods.length === 0 && !isFnKey) {
    return null;
  }

  return [...mods, normalizedKey].join("+");
}

export function OverlayPopover({
  tab,
  open,
  pairing,
  phone,
  settings,
  devices,
  activeDevice,
  overlayConfig,
  startupConfig,
  asr,
  dictationAutoPaste,
  recordingHotkey,
  soundCuesEnabled,
  onToggleSoundCues,
  onUpdateStartupConfig,
  onSetHotkeyMode,
  onToggleAsr,
  onToggleAutoPaste,
  onChangeTab,
  onClose,
  onTransitionEnd,
  onSelectInterface,
  onRegenerateToken,
  onSelectDevice,
  onRefreshDevices,
  onTestOutput,
  onSetupUsbTunnel,
  onUpdateSettings,
  onSetRecordingHotkey,
  onSetHotkey,
  onSetPosition,
  onSetOrientation,
  autoCompactSec,
  onSetAutoCompactSec,
  updateInfo,
  checkingUpdate,
  updateError,
  onCheckUpdate,
  onShowToast,
}: OverlayPopoverProps) {
  const [urlCopied, setUrlCopied] = useState(false);
  const [profileCopied, setProfileCopied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [usbBusy, setUsbBusy] = useState(false);
  const [usbStatus, setUsbStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [showVbHelp, setShowVbHelp] = useState(false);
  const [hotkeyStatus, setHotkeyStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const updateDspManual = (patch: Partial<DspSettings>) => {
    onUpdateSettings({ ...patch, preset: "custom" });
  };

  const handleUsbTunnel = async () => {
    if (usbBusy) return;
    setUsbBusy(true);
    setUsbStatus(null);
    try {
      await onSetupUsbTunnel();
      setUsbStatus({ kind: "ok", text: "USB ready" });
      setTimeout(() => setUsbStatus(null), 3200);
    } catch (err) {
      setUsbStatus({
        kind: "err",
        text: typeof err === "string" ? err : err instanceof Error ? err.message : "USB setup failed",
      });
    } finally {
      setUsbBusy(false);
    }
  };

  const hasVbCable = devices.some((d) => d.isVbCable);

  const deviceOptions = devices.map((d) => ({
    value: d.name,
    label: d.name,
  }));

  const ifaceOptions = (pairing?.interfaces ?? []).map((iface) => ({
    value: iface.ip,
    label: `${iface.name} (${iface.ip})`,
  }));

  // Capture keybind when recording
  useEffect(() => {
    if (!recordingHotkey) return;

    const onKeyDown = async (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape") {
        onSetRecordingHotkey(false);
        setHotkeyStatus(null);
        return;
      }

      const shortcut = eventToTauriShortcut(e);
      if (!shortcut) {
        if (!["Control", "Shift", "Alt", "Meta", "OS"].includes(e.key)) {
          setHotkeyStatus({
            kind: "err",
            text: "Use Ctrl/Alt/Shift + key, or F1–F12",
          });
        }
        return;
      }

      onSetRecordingHotkey(false);
      try {
        await onSetHotkey(shortcut);
        setHotkeyStatus({ kind: "ok", text: "Saved" });
        setTimeout(() => setHotkeyStatus(null), 1600);
      } catch (err) {
        setHotkeyStatus({
          kind: "err",
          text: typeof err === "string" ? err : err instanceof Error ? err.message : "Shortcut unavailable",
        });
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingHotkey, onSetHotkey, onSetRecordingHotkey]);

  const handleCopyUrl = async () => {
    if (!pairing?.url) return;
    await navigator.clipboard.writeText(pairing.url);
    setUrlCopied(true);
    setTimeout(() => setUrlCopied(false), 1400);
  };

  const handleExportProfile = async () => {
    const payload = {
      gainDb: settings.gainDb,
      hpfHz: settings.hpfHz,
      denoiseEnabled: settings.denoiseEnabled,
      denoiseMix: settings.denoiseMix,
      gateEnabled: settings.gateEnabled,
      gateThresholdDb: settings.gateThresholdDb,
      limiterEnabled: settings.limiterEnabled,
      bufferMs: settings.bufferMs,
      eqWarmthDb: settings.eqWarmthDb ?? 0,
      eqClarityDb: settings.eqClarityDb ?? 0,
      eqAirDb: settings.eqAirDb ?? 0,
      preset: settings.preset || "custom",
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      setProfileCopied(true);
      onShowToast("Profile copied", "nominal");
      setTimeout(() => setProfileCopied(false), 1400);
    } catch {
      onShowToast("Clipboard unavailable", "warn");
    }
  };

  const handleImportProfile = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const raw = JSON.parse(text) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        onShowToast("Invalid profile JSON", "warn");
        return;
      }
      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
      const patch: Partial<DspSettings> = { preset: "custom" };
      let validCount = 0;

      if (typeof raw.gainDb === "number" && Number.isFinite(raw.gainDb)) {
        patch.gainDb = clamp(raw.gainDb, -24, 24);
        validCount++;
      }
      if (raw.hpfHz === 0 || raw.hpfHz === 80 || raw.hpfHz === 120) {
        patch.hpfHz = raw.hpfHz;
        validCount++;
      }
      if (typeof raw.denoiseEnabled === "boolean") {
        patch.denoiseEnabled = raw.denoiseEnabled;
        validCount++;
      }
      if (typeof raw.denoiseMix === "number" && Number.isFinite(raw.denoiseMix)) {
        patch.denoiseMix = clamp(raw.denoiseMix, 0, 1);
        validCount++;
      }
      if (typeof raw.gateEnabled === "boolean") {
        patch.gateEnabled = raw.gateEnabled;
        validCount++;
      }
      if (typeof raw.gateThresholdDb === "number" && Number.isFinite(raw.gateThresholdDb)) {
        patch.gateThresholdDb = clamp(raw.gateThresholdDb, -60, -12);
        validCount++;
      }
      if (typeof raw.limiterEnabled === "boolean") {
        patch.limiterEnabled = raw.limiterEnabled;
        validCount++;
      }
      if (raw.bufferMs === 20 || raw.bufferMs === 40 || raw.bufferMs === 80) {
        patch.bufferMs = raw.bufferMs;
        validCount++;
      }
      if (typeof raw.eqWarmthDb === "number" && Number.isFinite(raw.eqWarmthDb)) {
        patch.eqWarmthDb = clamp(raw.eqWarmthDb, -6, 6);
        validCount++;
      }
      if (typeof raw.eqClarityDb === "number" && Number.isFinite(raw.eqClarityDb)) {
        patch.eqClarityDb = clamp(raw.eqClarityDb, -6, 6);
        validCount++;
      }
      if (typeof raw.eqAirDb === "number" && Number.isFinite(raw.eqAirDb)) {
        patch.eqAirDb = clamp(raw.eqAirDb, -6, 6);
        validCount++;
      }

      if (validCount === 0) {
        onShowToast("Invalid profile JSON", "warn");
        return;
      }
      onUpdateSettings(patch);
      onShowToast("Profile imported", "nominal");
    } catch {
      onShowToast("Invalid profile JSON", "warn");
    }
  };

  const handleTest = async () => {
    if (testing) return;
    setTesting(true);
    try {
      await onTestOutput();
    } catch {
      // ignore if output unavailable
    } finally {
      setTimeout(() => setTesting(false), 520);
    }
  };

  return (
    <section
      class="popover-panel"
      role="dialog"
      aria-label="myke controls"
      data-open={open ? "true" : "false"}
      onTransitionEnd={(e) => {
        if (e.target !== e.currentTarget || e.propertyName !== "opacity") return;
        onTransitionEnd?.();
      }}
    >
      <div class="popover-header">
        <div class="segmented popover-tabs" data-active={tab === "qr" ? "0" : "1"}>
          <span class="seg-thumb" aria-hidden="true" />
          <button
            type="button"
            class={`seg-btn ${tab === "qr" ? "active" : ""}`}
            onClick={() => onChangeTab("qr")}
          >
            Pair
          </button>
          <button
            type="button"
            class={`seg-btn ${tab === "settings" ? "active" : ""}`}
            onClick={() => onChangeTab("settings")}
          >
            Audio
          </button>
        </div>

        <Tooltip text="Collapse (Esc)">
          <button
            class="icon-btn icon-btn-xs"
            type="button"
            onClick={onClose}
            aria-label="Collapse panel"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </Tooltip>
      </div>

      <div class="popover-scroll-wrap">
        <div class="scroll-fade scroll-fade-top" aria-hidden="true" />
        <div class="popover-scroll">
          {tab === "qr" ? (
            <div key="tab-qr" class="tab-content qr-view">
              <div class="qr-status-row">
                <span class="link-badge">
                  <span class={`status-dot ${phone.connected ? "nominal" : ""}`} />
                  <span>{phone.connected ? "Connected" : "Waiting"}</span>
                </span>
                {phone.connected && phone.rttMs > 0 && (
                  <span class="control-value mono">{phone.rttMs} ms</span>
                )}
              </div>

              {phone.connected && phone.versionMismatch && phone.clientVersion && (
                <div class="version-warn-pill">
                  Version mismatch: Desktop v{phone.desktopVersion} / Phone v{phone.clientVersion}
                </div>
              )}

              {pairing ? (
                <>
                  <div class="qr-center">
                    <div
                      class="qr-frame"
                      dangerouslySetInnerHTML={{ __html: pairing.qrSvg }}
                    />
                    <div class="qr-url mono">{pairing.url}</div>
                  </div>

                  <div class="qr-iface-row">
                    <CustomSelect
                      options={ifaceOptions}
                      value={pairing.ip}
                      onChange={onSelectInterface}
                      ariaLabel="Network interface"
                    />
                  </div>

                  <div class="qr-actions-bottom">
                    <button
                      class={`btn btn-action ${urlCopied ? "copied" : ""}`}
                      type="button"
                      onClick={handleCopyUrl}
                    >
                      {urlCopied ? (
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <rect x="9" y="9" width="13" height="13" rx="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      )}
                      <span>{urlCopied ? "Copied" : "Copy"}</span>
                    </button>

                    <button
                      class="btn btn-action"
                      type="button"
                      onClick={onRegenerateToken}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                        <polyline points="21 3 21 9 15 9" />
                      </svg>
                      <span>Token</span>
                    </button>

                    <Tooltip text="Forward port over Android USB" class="tooltip-block">
                      <button
                        class={`btn btn-action ${usbStatus?.kind === "ok" ? "copied" : ""}`}
                        type="button"
                        disabled={usbBusy}
                        onClick={() => void handleUsbTunnel()}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <circle cx="10" cy="7" r="1.5" />
                          <circle cx="4" cy="20" r="1.5" />
                          <path d="M4.7 18.7 18.5 5" />
                          <path d="M15 5h3.5v3.5" />
                          <path d="M9.5 14l5.5 1.5L17.5 13" />
                          <rect x="17" y="11" width="3" height="3" rx="0.6" />
                        </svg>
                        <span>{usbBusy ? "USB…" : "USB"}</span>
                      </button>
                    </Tooltip>
                  </div>
                  {usbStatus && (
                    <div class={`usb-feedback ${usbStatus.kind}`}>{usbStatus.text}</div>
                  )}
                </>
              ) : (
                <div class="qr-loading">Starting server…</div>
              )}
            </div>
          ) : (
            <div key="tab-settings" class="tab-content settings-view">
              {/* One-Tap Voice Presets + Profile Export/Import */}
              <div class="preset-row">
                <div class="preset-strip" role="group" aria-label="Voice presets">
                  {(
                    [
                      ["natural", "Natural"],
                      ["broadcast", "Broadcast"],
                      ["noisy", "Noisy Room"],
                      ["custom", "Custom"],
                    ] as const
                  ).map(([id, label]) => {
                    const active = (settings.preset || "natural") === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        class={`preset-btn ${active ? "active" : ""}`}
                        onClick={() => {
                          if (id === "custom") {
                            onUpdateSettings({ preset: "custom" });
                          } else {
                            onUpdateSettings(VOICE_PRESETS[id]);
                          }
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <div class="preset-io">
                  <Tooltip text="Copy profile JSON">
                    <button
                      type="button"
                      class={`preset-action-btn ${profileCopied ? "copied" : ""}`}
                      aria-label="Copy profile JSON"
                      onClick={() => void handleExportProfile()}
                    >
                      {profileCopied ? (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <rect x="9" y="9" width="13" height="13" rx="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      )}
                    </button>
                  </Tooltip>
                  <Tooltip text="Import profile JSON">
                    <button
                      type="button"
                      class="preset-action-btn"
                      aria-label="Import profile JSON"
                      onClick={() => void handleImportProfile()}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M12 3v12" />
                        <path d="m7 10 5 5 5-5" />
                        <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                      </svg>
                    </button>
                  </Tooltip>
                </div>
              </div>

              {/* Connection Latency & Health Strip */}
              <LinkHealth connected={phone.connected} />

              {/* Output Device & Test Tone */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Output</span>
                  {!hasVbCable && (
                    <button
                      class="link-warn"
                      type="button"
                      onClick={() => setShowVbHelp((v) => !v)}
                    >
                      {showVbHelp ? "Hide guide" : "VB-Cable setup"}
                    </button>
                  )}
                </div>

                <div class="device-row">
                  <CustomSelect
                    class="cselect-device"
                    options={deviceOptions}
                    value={activeDevice}
                    onChange={onSelectDevice}
                    ariaLabel="Audio output target"
                  />
                  <Tooltip text="Play 440 Hz test tone">
                    <button
                      class={`btn btn-sm btn-test ${testing ? "playing" : ""}`}
                      type="button"
                      onClick={handleTest}
                    >
                      {testing ? "Tone" : "Test"}
                    </button>
                  </Tooltip>
                </div>

                <div class="control-row-inline">
                  <div class="control-stack">
                    <span>Monitor</span>
                    <span class="control-sub">Hear yourself in headphones</span>
                  </div>
                  <button
                    type="button"
                    class={`switch ${settings.monitorEnabled ? "on" : ""}`}
                    aria-label="Headphone monitor"
                    aria-pressed={settings.monitorEnabled}
                    onClick={() =>
                      onUpdateSettings({ monitorEnabled: !settings.monitorEnabled })
                    }
                  />
                </div>

                {showVbHelp && !hasVbCable && (
                  <div class="vb-guide">
                    <div>
                      Install <strong>VB-Cable</strong>, pick <strong>CABLE Input</strong> here,
                      and choose <strong>CABLE Output</strong> as your mic in Discord or OBS.
                    </div>
                    <button
                      class="btn btn-sm"
                      type="button"
                      onClick={async () => {
                        await onRefreshDevices();
                        setShowVbHelp(false);
                      }}
                    >
                      Re-scan
                    </button>
                  </div>
                )}
              </div>

              {/* DSP Chain */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Signal</span>
                  <SignalDbReadout />
                </div>

                <BarSlider
                  label="Input gain"
                  valueText={fmtSignedDb(settings.gainDb)}
                  value={settings.gainDb}
                  min={-24}
                  max={24}
                  step={0.5}
                  defaultValue={0}
                  onChange={(gainDb) => updateDspManual({ gainDb })}
                />

                <div class="control-row-inline">
                  <span>High-pass</span>
                  <div class="segmented">
                    {[0, 80, 120].map((hz) => (
                      <button
                        key={hz}
                        type="button"
                        class={`seg-btn mono ${settings.hpfHz === hz ? "active" : ""}`}
                        onClick={() => updateDspManual({ hpfHz: hz })}
                      >
                        {hz === 0 ? "Off" : `${hz} Hz`}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <span>RNNoise</span>
                    <button
                      type="button"
                      class={`switch ${settings.denoiseEnabled ? "on" : ""}`}
                      aria-label="RNNoise denoise"
                      aria-pressed={settings.denoiseEnabled}
                      onClick={() =>
                        updateDspManual({ denoiseEnabled: !settings.denoiseEnabled })
                      }
                    />
                  </div>
                  {settings.denoiseEnabled && (
                    <BarSlider
                      label="Strength"
                      valueText={`${Math.round(settings.denoiseMix * 100)}%`}
                      value={settings.denoiseMix}
                      min={0}
                      max={1}
                      step={0.05}
                      defaultValue={0.85}
                      accent="nominal"
                      onChange={(denoiseMix) => updateDspManual({ denoiseMix })}
                    />
                  )}
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <div class="gate-indicator">
                      <span>Noise gate</span>
                      {settings.gateEnabled && <GateLed />}
                    </div>
                    <button
                      type="button"
                      class={`switch ${settings.gateEnabled ? "on" : ""}`}
                      aria-label="Noise gate"
                      aria-pressed={settings.gateEnabled}
                      onClick={() =>
                        updateDspManual({ gateEnabled: !settings.gateEnabled })
                      }
                    />
                  </div>
                  {settings.gateEnabled && (
                    <BarSlider
                      label="Threshold"
                      valueText={`${settings.gateThresholdDb.toFixed(0)} dB`}
                      value={settings.gateThresholdDb}
                      min={-60}
                      max={-12}
                      step={1}
                      defaultValue={-42}
                      accent="nominal"
                      onChange={(gateThresholdDb) => updateDspManual({ gateThresholdDb })}
                    />
                  )}
                </div>

                <div class="control-row-inline">
                  <span>Limiter</span>
                  <button
                    type="button"
                    class={`switch ${settings.limiterEnabled ? "on" : ""}`}
                    aria-label="Voice limiter"
                    aria-pressed={settings.limiterEnabled}
                    onClick={() =>
                      updateDspManual({ limiterEnabled: !settings.limiterEnabled })
                    }
                  />
                </div>

                <div class="control-row-inline">
                  <span>Buffer</span>
                  <div class="segmented">
                    {[20, 40, 80].map((ms) => (
                      <button
                        key={ms}
                        type="button"
                        class={`seg-btn mono ${settings.bufferMs === ms ? "active" : ""}`}
                        onClick={() => onUpdateSettings({ bufferMs: ms })}
                      >
                        {ms} ms
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* 3-Band Voice EQ */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Voice EQ</span>
                </div>

                <BarSlider
                  label="Warmth"
                  valueText={fmtSignedDb(settings.eqWarmthDb ?? 0)}
                  value={settings.eqWarmthDb ?? 0}
                  min={-6}
                  max={6}
                  step={0.5}
                  defaultValue={0}
                  onChange={(eqWarmthDb) => updateDspManual({ eqWarmthDb })}
                />

                <BarSlider
                  label="Clarity"
                  valueText={fmtSignedDb(settings.eqClarityDb ?? 0)}
                  value={settings.eqClarityDb ?? 0}
                  min={-6}
                  max={6}
                  step={0.5}
                  defaultValue={0}
                  onChange={(eqClarityDb) => updateDspManual({ eqClarityDb })}
                />

                <BarSlider
                  label="Air"
                  valueText={fmtSignedDb(settings.eqAirDb ?? 0)}
                  value={settings.eqAirDb ?? 0}
                  min={-6}
                  max={6}
                  step={0.5}
                  defaultValue={0}
                  onChange={(eqAirDb) => updateDspManual({ eqAirDb })}
                />
              </div>

              {/* Overlay, Keybind & Sound Cues */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Overlay</span>
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <span>Keybind</span>
                    <div class="inline-right">
                      <span class="kbd-combo mono">
                        {recordingHotkey ? "Press keys…" : formatHotkeyDisplay(overlayConfig.hotkey)}
                      </span>
                      <button
                        type="button"
                        class={`btn btn-sm ${recordingHotkey ? "btn-recording" : ""}`}
                        onClick={() => {
                          setHotkeyStatus(null);
                          onSetRecordingHotkey(!recordingHotkey);
                        }}
                      >
                        {recordingHotkey ? "Cancel" : "Record"}
                      </button>
                    </div>
                  </div>
                  {hotkeyStatus && (
                    <div class={`hotkey-feedback ${hotkeyStatus.kind}`}>
                      {hotkeyStatus.text}
                    </div>
                  )}
                </div>

                <div class="control-row-inline">
                  <span>Position</span>
                  {overlayConfig.orientation === "vertical" ? (
                    <div
                      class="segmented seg-sliding"
                      data-active={
                        overlayConfig.position === "right-center" ||
                        overlayConfig.verticalSide === "right"
                          ? "1"
                          : "0"
                      }
                    >
                      <span class="seg-thumb" aria-hidden="true" />
                      <button
                        type="button"
                        class={`seg-btn ${
                          overlayConfig.position !== "right-center" &&
                          overlayConfig.verticalSide !== "right"
                            ? "active"
                            : ""
                        }`}
                        onClick={() => void onSetPosition("left-center")}
                      >
                        Left
                      </button>
                      <button
                        type="button"
                        class={`seg-btn ${
                          overlayConfig.position === "right-center" ||
                          overlayConfig.verticalSide === "right"
                            ? "active"
                            : ""
                        }`}
                        onClick={() => void onSetPosition("right-center")}
                      >
                        Right
                      </button>
                    </div>
                  ) : (
                    <div
                      class="segmented seg-sliding"
                      data-active={overlayConfig.position === "top-center" ? "1" : "0"}
                    >
                      <span class="seg-thumb" aria-hidden="true" />
                      <button
                        type="button"
                        class={`seg-btn ${overlayConfig.position !== "top-center" ? "active" : ""}`}
                        onClick={() => void onSetPosition("bottom-center")}
                      >
                        Bottom
                      </button>
                      <button
                        type="button"
                        class={`seg-btn ${overlayConfig.position === "top-center" ? "active" : ""}`}
                        onClick={() => void onSetPosition("top-center")}
                      >
                        Top
                      </button>
                    </div>
                  )}
                </div>

                <div class="control-row-inline">
                  <span>Sound cues</span>
                  <button
                    type="button"
                    class={`switch ${soundCuesEnabled ? "on" : ""}`}
                    aria-label="Sound cues"
                    aria-pressed={soundCuesEnabled}
                    onClick={onToggleSoundCues}
                  />
                </div>
              </div>

              {/* System & Startup */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">System</span>
                </div>

                <div class="control-row-inline">
                  <span>Orientation</span>
                  <div
                    class="segmented seg-sliding"
                    data-active={overlayConfig.orientation === "vertical" ? "1" : "0"}
                  >
                    <span class="seg-thumb" aria-hidden="true" />
                    <button
                      type="button"
                      class={`seg-btn ${overlayConfig.orientation !== "vertical" ? "active" : ""}`}
                      onClick={() => void onSetOrientation("horizontal")}
                    >
                      Horizontal
                    </button>
                    <button
                      type="button"
                      class={`seg-btn ${overlayConfig.orientation === "vertical" ? "active" : ""}`}
                      onClick={() => void onSetOrientation("vertical")}
                    >
                      Vertical
                    </button>
                  </div>
                </div>

                <div class="control-row-inline">
                  <span>Auto-compact</span>
                  <div class="segmented">
                    {[0, 5, 10, 30].map((sec) => (
                      <button
                        key={sec}
                        type="button"
                        class={`seg-btn mono ${autoCompactSec === sec ? "active" : ""}`}
                        onClick={() => onSetAutoCompactSec(sec)}
                      >
                        {sec === 0 ? "Off" : `${sec}s`}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="control-row-inline">
                  <span>Keybind mode</span>
                  <div
                    class="segmented seg-sliding"
                    data-active={overlayConfig.hotkeyMode === "ptt" ? "1" : "0"}
                  >
                    <span class="seg-thumb" aria-hidden="true" />
                    <button
                      type="button"
                      class={`seg-btn ${overlayConfig.hotkeyMode !== "ptt" ? "active" : ""}`}
                      onClick={() => void onSetHotkeyMode("toggle")}
                    >
                      Toggle
                    </button>
                    <button
                      type="button"
                      class={`seg-btn ${overlayConfig.hotkeyMode === "ptt" ? "active" : ""}`}
                      onClick={() => void onSetHotkeyMode("ptt")}
                    >
                      Push-to-talk
                    </button>
                  </div>
                </div>

                <div class="control-row-inline">
                  <span>Start with Windows</span>
                  <button
                    type="button"
                    class={`switch ${startupConfig.launchAtStartup ? "on" : ""}`}
                    aria-label="Start with Windows"
                    aria-pressed={startupConfig.launchAtStartup}
                    onClick={() =>
                      void onUpdateStartupConfig({
                        launchAtStartup: !startupConfig.launchAtStartup,
                      })
                    }
                  />
                </div>

                <div class="control-row-inline">
                  <span>Start hidden in tray</span>
                  <button
                    type="button"
                    class={`switch ${startupConfig.startHidden ? "on" : ""}`}
                    aria-label="Start hidden in tray"
                    aria-pressed={startupConfig.startHidden}
                    onClick={() =>
                      void onUpdateStartupConfig({
                        startHidden: !startupConfig.startHidden,
                      })
                    }
                  />
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <div class="control-stack">
                      <span>Updates</span>
                      {updateInfo && !updateInfo.hasUpdate && (
                        <span class="control-sub update-status">
                          <span class="mono">v{updateInfo.currentVersion}</span>
                          <span>Up to date</span>
                        </span>
                      )}
                    </div>
                    {updateInfo?.hasUpdate ? (
                      <a
                        class="btn btn-sm btn-update"
                        href={updateInfo.releaseUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Update v{updateInfo.latestVersion}
                      </a>
                    ) : (
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={checkingUpdate}
                        onClick={onCheckUpdate}
                      >
                        {checkingUpdate ? "Checking…" : "Check updates"}
                      </button>
                    )}
                  </div>
                  {updateError && <div class="hotkey-feedback err">{updateError}</div>}
                </div>
              </div>

              {/* Dictation (Beta) */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Dictation (Beta)</span>
                  {asr.downloading && (
                    <span class="control-value mono">
                      {Math.round(asr.downloadProgress * 100)}%
                    </span>
                  )}
                </div>

                <div class="control-row-inline">
                  <span>Offline dictation</span>
                  <button
                    type="button"
                    class={`switch ${asr.enabled ? "on" : ""}`}
                    aria-label="Offline dictation"
                    aria-pressed={asr.enabled}
                    onClick={() => onToggleAsr(!asr.enabled)}
                  />
                </div>

                <div class="control-row-inline">
                  <span>Auto-paste</span>
                  <button
                    type="button"
                    class={`switch ${dictationAutoPaste ? "on" : ""}`}
                    aria-label="Auto-paste dictated text"
                    aria-pressed={dictationAutoPaste}
                    onClick={() => onToggleAutoPaste(!dictationAutoPaste)}
                  />
                </div>

                {asr.downloading && (
                  <div class="dictation-progress" aria-label="Downloading model">
                    <div
                      class="dictation-progress-fill"
                      style={{ width: `${Math.round(asr.downloadProgress * 100)}%` }}
                    />
                  </div>
                )}

                {asr.error && <div class="hotkey-feedback err">{asr.error}</div>}
              </div>
            </div>
          )}
        </div>
        <div class="scroll-fade scroll-fade-bottom" aria-hidden="true" />
      </div>
    </section>
  );
}
