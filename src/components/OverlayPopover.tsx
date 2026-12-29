import { useEffect, useRef, useState } from "preact/hooks";
import { getTelemetry, subscribeGateOpen, subscribeOutputDb } from "../lib/telemetryStore";
import { CustomSelect } from "./CustomSelect";
import type {
  AudioDeviceInfo,
  DspSettings,
  OverlayConfig,
  OverlayPosition,
  PairingInfo,
  PhoneStatus,
  PopoverTab,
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
  recordingHotkey: boolean;
  soundCuesEnabled: boolean;
  onToggleSoundCues: () => void;
  onChangeTab: (tab: Exclude<PopoverTab, null>) => void;
  onClose: () => void;
  onTransitionEnd?: () => void;
  onSelectInterface: (ip: string) => void;
  onRegenerateToken: () => void;
  onSelectDevice: (name: string) => void;
  onRefreshDevices: () => Promise<void>;
  onTestOutput: () => Promise<void>;
  onUpdateSettings: (patch: Partial<DspSettings>) => void;
  onSetRecordingHotkey: (recording: boolean) => void;
  onSetHotkey: (hotkey: string) => Promise<void>;
  onSetPosition: (position: OverlayPosition) => Promise<void>;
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

function pct(val: number, min: number, max: number): string {
  const p = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
  return `${p.toFixed(1)}%`;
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
  recordingHotkey,
  soundCuesEnabled,
  onToggleSoundCues,
  onChangeTab,
  onClose,
  onTransitionEnd,
  onSelectInterface,
  onRegenerateToken,
  onSelectDevice,
  onRefreshDevices,
  onTestOutput,
  onUpdateSettings,
  onSetRecordingHotkey,
  onSetHotkey,
  onSetPosition,
}: OverlayPopoverProps) {
  const [urlCopied, setUrlCopied] = useState(false);
  const [testing, setTesting] = useState(false);
  const [showVbHelp, setShowVbHelp] = useState(false);
  const [hotkeyStatus, setHotkeyStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const hasVbCable = devices.some((d) => d.isVbCable);

  const deviceOptions = devices.map((d) => ({
    value: d.name,
    label: d.isVbCable ? `Virtual Mic · ${d.name}` : d.name,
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
            text: "Use a modifier (Ctrl/Alt/Shift) + key, or F1–F12.",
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

        <button
          class="icon-btn icon-btn-xs"
          type="button"
          onClick={onClose}
          aria-label="Collapse panel"
          title="Collapse (Esc)"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <line x1="6" y1="6" x2="18" y2="18" />
            <line x1="18" y1="6" x2="6" y2="18" />
          </svg>
        </button>
      </div>

      <div class="popover-scroll-wrap">
        <div class="scroll-fade scroll-fade-top" aria-hidden="true" />
        <div class="popover-scroll">
          {tab === "qr" ? (
            <div key="tab-qr" class="tab-content qr-view">
              <div class="qr-status-row">
                <span class="section-label">Phone link</span>
                <span class="link-badge mono">
                  <span class={`status-dot ${phone.connected ? "nominal" : ""}`} />
                  {phone.connected
                    ? `Live · ${phone.rttMs > 0 ? `${phone.rttMs} ms` : phone.ip}`
                    : "Waiting for phone"}
                </span>
              </div>

              {pairing ? (
                <>
                  <div class="qr-center">
                    <div
                      class="qr-frame"
                      dangerouslySetInnerHTML={{ __html: pairing.qrSvg }}
                    />
                    <div class="qr-url mono">{pairing.url}</div>
                    <p class="qr-hint">
                      Same Wi-Fi required · Tap <strong>Advanced → Proceed</strong> once for local HTTPS
                    </p>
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
                      <span>{urlCopied ? "Copied" : "Copy URL"}</span>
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
                      <span>New token</span>
                    </button>
                  </div>
                </>
              ) : (
                <div class="qr-hint">Loading local pairing server…</div>
              )}
            </div>
          ) : (
            <div key="tab-settings" class="tab-content settings-view">
              {/* Output Device & Test Tone */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Output target</span>
                  {!hasVbCable && (
                    <button
                      class="link-warn"
                      type="button"
                      onClick={() => setShowVbHelp((v) => !v)}
                    >
                      {showVbHelp ? "Hide VB-Cable guide" : "Install VB-Cable?"}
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
                  <button
                    class={`btn btn-sm btn-test ${testing ? "playing" : ""}`}
                    type="button"
                    onClick={handleTest}
                    title="Send a brief 440 Hz test chime to the active output device"
                  >
                    {testing ? "Tone" : "Test"}
                  </button>
                </div>

                {showVbHelp && !hasVbCable && (
                  <div class="vb-guide">
                    <div>
                      Install <strong>VB-Cable</strong> from <strong>vb-audio.com/Cable</strong>,
                      pick <strong>CABLE Input</strong> here, and choose <strong>CABLE Output</strong> as
                      your mic in Discord/Zoom/OBS.
                    </div>
                    <button
                      class="btn btn-sm"
                      type="button"
                      onClick={async () => {
                        await onRefreshDevices();
                        setShowVbHelp(false);
                      }}
                    >
                      Re-scan devices
                    </button>
                  </div>
                )}
              </div>

              {/* DSP Chain */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">DSP chain</span>
                  <SignalDbReadout />
                </div>

                <div class="control-row">
                  <div class="control-label">
                    <span>Input gain</span>
                    <span class="control-value mono">
                      {settings.gainDb >= 0
                        ? `+${settings.gainDb.toFixed(1)}`
                        : settings.gainDb.toFixed(1)}{" "}
                      dB
                    </span>
                  </div>
                  <input
                    class="fader"
                    type="range"
                    min={-24}
                    max={24}
                    step={0.5}
                    value={settings.gainDb}
                    style={{ "--pct": pct(settings.gainDb, -24, 24) }}
                    title="Double-click to reset to 0 dB"
                    onDblClick={() => onUpdateSettings({ gainDb: 0 })}
                    onInput={(e) =>
                      onUpdateSettings({ gainDb: parseFloat(e.currentTarget.value) })
                    }
                  />
                </div>

                <div class="control-row-inline">
                  <span>High-pass</span>
                  <div class="segmented">
                    {[0, 80, 120].map((hz) => (
                      <button
                        key={hz}
                        type="button"
                        class={`seg-btn mono ${settings.hpfHz === hz ? "active" : ""}`}
                        onClick={() => onUpdateSettings({ hpfHz: hz })}
                      >
                        {hz === 0 ? "Off" : `${hz} Hz`}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <span>RNNoise denoise</span>
                    <div class="inline-right">
                      {settings.denoiseEnabled && (
                        <span class="control-value mono">
                          {Math.round(settings.denoiseMix * 100)}%
                        </span>
                      )}
                      <button
                        type="button"
                        class={`switch ${settings.denoiseEnabled ? "on" : ""}`}
                        aria-label="RNNoise denoise"
                        aria-pressed={settings.denoiseEnabled}
                        onClick={() =>
                          onUpdateSettings({ denoiseEnabled: !settings.denoiseEnabled })
                        }
                      />
                    </div>
                  </div>
                  {settings.denoiseEnabled && (
                    <input
                      class="fader nominal"
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={settings.denoiseMix}
                      style={{ "--pct": pct(settings.denoiseMix, 0, 1) }}
                      title="Double-click to reset to 85%"
                      onDblClick={() => onUpdateSettings({ denoiseMix: 0.85 })}
                      onInput={(e) =>
                        onUpdateSettings({ denoiseMix: parseFloat(e.currentTarget.value) })
                      }
                    />
                  )}
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <div class="gate-indicator">
                      <span>Noise gate</span>
                      {settings.gateEnabled && <GateLed />}
                    </div>
                    <div class="inline-right">
                      {settings.gateEnabled && (
                        <span class="control-value mono">
                          {settings.gateThresholdDb.toFixed(0)} dB
                        </span>
                      )}
                      <button
                        type="button"
                        class={`switch ${settings.gateEnabled ? "on" : ""}`}
                        aria-label="Noise gate"
                        aria-pressed={settings.gateEnabled}
                        onClick={() =>
                          onUpdateSettings({ gateEnabled: !settings.gateEnabled })
                        }
                      />
                    </div>
                  </div>
                  {settings.gateEnabled && (
                    <input
                      class="fader nominal"
                      type="range"
                      min={-60}
                      max={-12}
                      step={1}
                      value={settings.gateThresholdDb}
                      style={{ "--pct": pct(settings.gateThresholdDb, -60, -12) }}
                      title="Double-click to reset to -42 dB"
                      onDblClick={() => onUpdateSettings({ gateThresholdDb: -42 })}
                      onInput={(e) =>
                        onUpdateSettings({
                          gateThresholdDb: parseFloat(e.currentTarget.value),
                        })
                      }
                    />
                  )}
                </div>

                <div class="control-row-inline">
                  <span>Voice limiter</span>
                  <button
                    type="button"
                    class={`switch ${settings.limiterEnabled ? "on" : ""}`}
                    aria-label="Voice limiter"
                    aria-pressed={settings.limiterEnabled}
                    onClick={() =>
                      onUpdateSettings({ limiterEnabled: !settings.limiterEnabled })
                    }
                  />
                </div>

                <div class="control-row-inline">
                  <span>Jitter buffer</span>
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

              {/* Overlay, Keybind & Sound Cues */}
              <div class="well-group">
                <div class="group-header">
                  <span class="section-label">Overlay</span>
                </div>

                <div class="control-row">
                  <div class="control-row-inline">
                    <span>Global keybind</span>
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
                        {recordingHotkey ? "Cancel" : "Record keybind"}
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
            </div>
          )}
        </div>
        <div class="scroll-fade scroll-fade-bottom" aria-hidden="true" />
      </div>
    </section>
  );
}
