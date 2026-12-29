import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { PillBar } from "./components/PillBar";
import { OverlayPopover } from "./components/OverlayPopover";
import { ActionToast, type ActionToastState } from "./components/ActionToast";
import { CaptionStrip } from "./components/CaptionStrip";
import { publishTelemetry } from "./lib/telemetryStore";
import {
  getSoundCuesEnabled,
  playConnected,
  playDisconnected,
  playMute,
  playUnmute,
  setSoundCuesEnabled,
} from "./lib/sounds";
import type {
  AsrStatus,
  AudioDeviceInfo,
  DspSettings,
  HotkeyMode,
  OverlayConfig,
  OverlayPosition,
  OverlayToggledEvent,
  PairingInfo,
  PhoneActionEvent,
  PhoneStatus,
  PopoverTab,
  StartupConfig,
  TelemetrySnapshot,
  ToastTone,
  TranscriptSegment,
} from "./types";

const DEFAULT_DSP: DspSettings = {
  gainDb: 0,
  hpfHz: 80,
  denoiseEnabled: true,
  denoiseMix: 0.85,
  gateEnabled: true,
  gateThresholdDb: -42,
  limiterEnabled: true,
  bufferMs: 40,
  muted: false,
  monitorEnabled: false,
  eqWarmthDb: 0,
  eqClarityDb: 0,
  eqAirDb: 0,
  preset: "natural",
};

const DEFAULT_OVERLAY_CONFIG: OverlayConfig = {
  hotkey: "CommandOrControl+Shift+M",
  position: "bottom-center",
  hotkeyMode: "toggle",
};

const DEFAULT_STARTUP_CONFIG: StartupConfig = {
  launchAtStartup: false,
  startHidden: false,
};

const DEFAULT_ASR: AsrStatus = {
  enabled: false,
  activeModel: "moonshine-tiny",
  ready: false,
  downloading: false,
  downloadProgress: 0,
  error: null,
  models: [],
};

export function App() {
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [phone, setPhone] = useState<PhoneStatus>({
    connected: false,
    ip: null,
    rttMs: 0,
    phoneMuted: false,
    aec: true,
    agc: false,
    browserNs: false,
  });
  const [settings, setSettings] = useState<DspSettings>(DEFAULT_DSP);
  const [devices, setDevices] = useState<AudioDeviceInfo[]>([]);
  const [activeDevice, setActiveDevice] = useState("");
  const [overlayConfig, setOverlayConfig] = useState<OverlayConfig>(DEFAULT_OVERLAY_CONFIG);
  const [startupConfig, setStartupConfig] = useState<StartupConfig>(DEFAULT_STARTUP_CONFIG);
  const [asr, setAsr] = useState<AsrStatus>(DEFAULT_ASR);
  const [autoPaste, setAutoPaste] = useState(true);
  const [caption, setCaption] = useState<{ text: string; isFinal: boolean }>({
    text: "",
    isFinal: false,
  });
  const [mountedTab, setMountedTab] = useState<PopoverTab>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [recordingHotkey, setRecordingHotkey] = useState(false);
  const [soundCues, setSoundCues] = useState<boolean>(() => getSoundCuesEnabled());
  const [toast, setToast] = useState<ActionToastState | null>(null);

  // Popover transition sequence guard so rapid open/close never clips or races
  const mountedTabRef = useRef<PopoverTab>(null);
  const popoverOpenRef = useRef(false);
  const transitionGenRef = useRef(0);
  const closeTimerRef = useRef<number | null>(null);

  // Idle auto-clear timer (4500ms after mouse leaves while popover is open & not recording)
  const hoveredRef = useRef(false);
  const recordingHotkeyRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);

  recordingHotkeyRef.current = recordingHotkey;

  // Toast & caption timers
  const toastIdRef = useRef(0);
  const toastHideTimerRef = useRef<number | null>(null);
  const toastUnmountTimerRef = useRef<number | null>(null);
  const captionTimerRef = useRef<number | null>(null);
  const mismatchToastedRef = useRef(false);

  // Transition guards for Web Audio studio sound cues & phone toasts (never fire on initial mount)
  const initializedRef = useRef(false);
  const prevPhoneRef = useRef<PhoneStatus | null>(null);
  const prevConnectedRef = useRef(false);
  const prevEffectiveMutedRef = useRef(false);

  mountedTabRef.current = mountedTab;
  popoverOpenRef.current = popoverOpen;

  const showToast = useCallback((label: string, tone: ToastTone = "neutral") => {
    if (toastHideTimerRef.current !== null) {
      window.clearTimeout(toastHideTimerRef.current);
      toastHideTimerRef.current = null;
    }
    if (toastUnmountTimerRef.current !== null) {
      window.clearTimeout(toastUnmountTimerRef.current);
      toastUnmountTimerRef.current = null;
    }

    const id = ++toastIdRef.current;
    setToast((prev) => {
      if (prev && prev.visible) {
        return { id, label, tone, visible: true };
      }
      return { id, label, tone, visible: false };
    });

    requestAnimationFrame(() => {
      if (toastIdRef.current !== id) return;
      setToast((prev) => (prev && prev.id === id ? { ...prev, visible: true } : prev));
    });

    toastHideTimerRef.current = window.setTimeout(() => {
      if (toastIdRef.current !== id) return;
      setToast((prev) => (prev && prev.id === id ? { ...prev, visible: false } : prev));
      toastUnmountTimerRef.current = window.setTimeout(() => {
        if (toastIdRef.current !== id) return;
        setToast(null);
      }, 170);
    }, 1800);
  }, []);

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const finishClose = useCallback(
    (gen: number) => {
      if (transitionGenRef.current !== gen) return;
      clearCloseTimer();
      clearIdleTimer();
      setMountedTab(null);
      void invoke("set_overlay_expanded", { expanded: false });
    },
    [clearCloseTimer, clearIdleTimer]
  );

  const closePopover = useCallback(
    (immediate = false) => {
      clearCloseTimer();
      clearIdleTimer();
      setRecordingHotkey(false);
      if (mountedTabRef.current === null) return;

      const gen = ++transitionGenRef.current;
      if (immediate) {
        setPopoverOpen(false);
        setMountedTab(null);
        void invoke("set_overlay_expanded", { expanded: false });
        return;
      }

      // Fade out first, then shrink window after transition completes
      setPopoverOpen(false);
      closeTimerRef.current = window.setTimeout(() => {
        finishClose(gen);
      }, 150);
    },
    [clearCloseTimer, clearIdleTimer, finishClose]
  );

  const scheduleIdleClose = useCallback(() => {
    clearIdleTimer();
    if (!popoverOpenRef.current || hoveredRef.current || recordingHotkeyRef.current) return;
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null;
      if (popoverOpenRef.current && !hoveredRef.current && !recordingHotkeyRef.current) {
        closePopover();
      }
    }, 4500);
  }, [clearIdleTimer, closePopover]);

  // Cancel idle timer while recording keybind; re-arm if finished while unhovered
  useEffect(() => {
    if (!popoverOpen || recordingHotkey) {
      clearIdleTimer();
    } else if (!hoveredRef.current) {
      scheduleIdleClose();
    }
  }, [popoverOpen, recordingHotkey, clearIdleTimer, scheduleIdleClose]);

  const openOrSwitchTab = useCallback(
    async (nextTab: Exclude<PopoverTab, null>) => {
      clearCloseTimer();
      clearIdleTimer();
      const gen = ++transitionGenRef.current;

      // Already open: switch tab directly with zero window resize or opacity toggle
      if (mountedTabRef.current !== null && popoverOpenRef.current) {
        setMountedTab(nextTab);
        return;
      }

      // Mid-close: cancel close and smoothly restore open state without resizing
      if (mountedTabRef.current !== null) {
        setMountedTab(nextTab);
        requestAnimationFrame(() => {
          if (transitionGenRef.current === gen) {
            setPopoverOpen(true);
          }
        });
        return;
      }

      // Opening from collapsed pill: expand window first, wait 2 rAFs for WebView2 layout to settle
      await invoke("set_overlay_expanded", { expanded: true });
      if (transitionGenRef.current !== gen) return;
      setMountedTab(nextTab);
      requestAnimationFrame(() => {
        if (transitionGenRef.current !== gen) return;
        requestAnimationFrame(() => {
          if (transitionGenRef.current === gen) {
            setPopoverOpen(true);
          }
        });
      });
    },
    [clearCloseTimer, clearIdleTimer]
  );

  const refreshDevices = useCallback(async () => {
    const [list, active] = await Promise.all([
      invoke<AudioDeviceInfo[]>("list_audio_devices"),
      invoke<string>("get_active_device"),
    ]);
    setDevices(list);
    setActiveDevice(active);
  }, []);

  const updateSettings = useCallback((patch: Partial<DspSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      void invoke("set_dsp_settings", { settings: next });
      return next;
    });
  }, []);

  useEffect(() => {
    void (async () => {
      const [p, dsp, ps, cfg, startup, asrState, pasteEnabled] = await Promise.all([
        invoke<PairingInfo>("get_pairing_info"),
        invoke<DspSettings>("get_dsp_settings"),
        invoke<PhoneStatus>("get_phone_status"),
        invoke<OverlayConfig>("get_overlay_config").catch(() => DEFAULT_OVERLAY_CONFIG),
        invoke<StartupConfig>("get_startup_config").catch(() => DEFAULT_STARTUP_CONFIG),
        invoke<AsrStatus>("get_asr_status").catch(() => DEFAULT_ASR),
        invoke<boolean>("get_dictation_auto_paste").catch(() => true),
      ]);
      prevPhoneRef.current = ps;
      prevConnectedRef.current = ps.connected;
      prevEffectiveMutedRef.current = dsp.muted || ps.phoneMuted;
      mismatchToastedRef.current = !!ps.versionMismatch;
      initializedRef.current = true;

      setPairing(p);
      setSettings(dsp);
      setPhone(ps);
      setOverlayConfig(cfg);
      setStartupConfig(startup);
      setAsr(asrState);
      setAutoPaste(pasteEnabled);
      await refreshDevices();
    })();

    const unlisteners: Promise<() => void>[] = [
      // Decoupled 30Hz telemetry: updates module-level store with ZERO App/Popover re-renders
      listen<TelemetrySnapshot>("audio:telemetry", (e) => {
        publishTelemetry(e.payload);
      }),
      listen<PhoneStatus>("phone:status", (e) => {
        const next = e.payload;
        if (initializedRef.current && prevPhoneRef.current) {
          const prev = prevPhoneRef.current;
          if (!prev.connected && next.connected) {
            mismatchToastedRef.current = false;
            showToast("Phone connected", "nominal");
          } else if (prev.connected && !next.connected) {
            mismatchToastedRef.current = false;
            showToast("Phone disconnected", "neutral");
          } else if (prev.connected && next.connected) {
            if (next.versionMismatch && !mismatchToastedRef.current && next.clientVersion) {
              mismatchToastedRef.current = true;
              showToast(`Version mismatch: phone v${next.clientVersion}`, "warn");
            } else if (prev.phoneMuted !== next.phoneMuted) {
              showToast(next.phoneMuted ? "Muted" : "Unmuted", next.phoneMuted ? "live" : "nominal");
            } else if (prev.aec !== next.aec) {
              showToast(next.aec ? "Echo cancel on" : "Echo cancel off", next.aec ? "nominal" : "neutral");
            } else if (prev.agc !== next.agc) {
              showToast(next.agc ? "Auto gain on" : "Auto gain off", next.agc ? "nominal" : "neutral");
            } else if (prev.browserNs !== next.browserNs) {
              showToast(
                next.browserNs ? "Noise filter on" : "Noise filter off",
                next.browserNs ? "nominal" : "neutral"
              );
            }
          }
        }
        prevPhoneRef.current = next;

        setPhone((prev) => {
          if (!prev.connected && next.connected && mountedTabRef.current === "qr") {
            closePopover();
          }
          return next;
        });
      }),
      listen<PhoneActionEvent>("phone:action", (e) => {
        if (!initializedRef.current) return;
        const label = e.payload?.label;
        if (label) {
          showToast(label, e.payload.tone ?? "nominal");
        }
      }),
      listen<string>("overlay:position", (e) => {
        const pos = e.payload;
        if (pos === "top-center" || pos === "bottom-center") {
          setOverlayConfig((prev) => ({ ...prev, position: pos }));
        }
      }),
      listen<string>("phone:set-tab", (e) => {
        const tab = e.payload;
        if (tab === "qr" || tab === "settings") {
          void openOrSwitchTab(tab);
        } else if (tab === "none") {
          closePopover();
        }
      }),
      listen<OverlayToggledEvent>("overlay:toggled", (e) => {
        setSettings((prev) => ({ ...prev, muted: e.payload.muted }));
        if (!e.payload.visible) {
          closePopover(true);
        }
      }),
      listen<AsrStatus>("asr:status", (e) => {
        setAsr(e.payload);
        if (!e.payload.enabled) {
          setCaption({ text: "", isFinal: false });
        }
      }),
      listen<string>("asr:partial", (e) => {
        const txt = (e.payload || "").trim();
        if (!txt) return;
        setCaption({ text: txt, isFinal: false });
        if (captionTimerRef.current !== null) window.clearTimeout(captionTimerRef.current);
        captionTimerRef.current = window.setTimeout(() => {
          setCaption({ text: "", isFinal: false });
        }, 3500);
      }),
      listen<TranscriptSegment>("asr:final", (e) => {
        const txt = (e.payload?.text || "").trim();
        if (!txt) return;
        setCaption({ text: txt, isFinal: true });
        if (captionTimerRef.current !== null) window.clearTimeout(captionTimerRef.current);
        captionTimerRef.current = window.setTimeout(() => {
          setCaption({ text: "", isFinal: false });
        }, 3500);
      }),
      listen("tray:toggle-mute", () => {
        setSettings((prev) => {
          const next = { ...prev, muted: !prev.muted };
          void invoke("set_dsp_settings", { settings: next });
          return next;
        });
      }),
    ];

    return () => {
      clearCloseTimer();
      clearIdleTimer();
      if (toastHideTimerRef.current !== null) window.clearTimeout(toastHideTimerRef.current);
      if (toastUnmountTimerRef.current !== null) window.clearTimeout(toastUnmountTimerRef.current);
      if (captionTimerRef.current !== null) window.clearTimeout(captionTimerRef.current);
      unlisteners.forEach((p) => p.then((fn) => fn()));
    };
  }, [clearCloseTimer, clearIdleTimer, closePopover, openOrSwitchTab, refreshDevices, showToast]);

  // Studio sound cues on genuine connection transitions
  useEffect(() => {
    if (!initializedRef.current) return;
    if (phone.connected !== prevConnectedRef.current) {
      prevConnectedRef.current = phone.connected;
      if (phone.connected) {
        playConnected();
      } else {
        playDisconnected();
      }
    }
  }, [phone.connected]);

  // Studio sound cues on genuine effective-mute transitions
  const effectiveMuted = settings.muted || phone.phoneMuted;
  useEffect(() => {
    if (!initializedRef.current) return;
    if (effectiveMuted !== prevEffectiveMutedRef.current) {
      prevEffectiveMutedRef.current = effectiveMuted;
      if (effectiveMuted) {
        playMute();
      } else {
        playUnmute();
      }
    }
  }, [effectiveMuted]);

  // Zero-latency keyboard shortcuts: M to mute, Esc to collapse popover
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (recordingHotkey) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

      if (e.key === "Escape" && popoverOpenRef.current) {
        e.preventDefault();
        closePopover();
        return;
      }

      if (e.key.toLowerCase() === "m" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        updateSettings({ muted: !settings.muted });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closePopover, recordingHotkey, settings.muted, updateSettings]);

  const handleToggleTab = (tab: Exclude<PopoverTab, null>) => {
    if (popoverOpenRef.current && mountedTabRef.current === tab) {
      closePopover();
    } else {
      void openOrSwitchTab(tab);
    }
  };

  const handleSelectDevice = async (name: string) => {
    setActiveDevice(name);
    const resolved = await invoke<string>("select_audio_device", { name });
    if (resolved) setActiveDevice(resolved);
  };

  const handleTestOutput = async () => {
    await invoke("play_test_tone");
  };

  const handleSetupUsbTunnel = async (): Promise<string> => {
    return await invoke<string>("setup_usb_tunnel");
  };

  const handleSelectInterface = async (ip: string) => {
    const next = await invoke<PairingInfo>("set_interface_ip", { ip });
    setPairing(next);
  };

  const handleRegenerateToken = async () => {
    const next = await invoke<PairingInfo>("regenerate_token");
    setPairing(next);
  };

  const handleSetHotkey = async (hotkey: string) => {
    const next = await invoke<OverlayConfig>("set_hotkey", { hotkey });
    setOverlayConfig(next);
  };

  const handleSetPosition = async (position: OverlayPosition) => {
    const next = await invoke<OverlayConfig>("set_overlay_position", { position });
    setOverlayConfig(next);
  };

  const handleSetHotkeyMode = async (mode: HotkeyMode) => {
    const next = await invoke<OverlayConfig>("set_hotkey_mode", { mode });
    setOverlayConfig(next);
  };

  const handleToggleAsr = (enabled: boolean) => {
    setAsr((prev) => ({ ...prev, enabled }));
    if (!enabled) setCaption({ text: "", isFinal: false });
    void invoke("set_asr_enabled", { enabled });
  };

  const handleToggleAutoPaste = (enabled: boolean) => {
    setAutoPaste(enabled);
    void invoke("set_dictation_auto_paste", { enabled });
  };

  const handleUpdateStartupConfig = async (patch: Partial<StartupConfig>) => {
    const next = { ...startupConfig, ...patch };
    setStartupConfig(next);
    try {
      const saved = await invoke<StartupConfig>("set_startup_config", {
        launchAtStartup: next.launchAtStartup,
        startHidden: next.startHidden,
      });
      setStartupConfig(saved);
    } catch {
      // revert to backend state on failure
      const current = await invoke<StartupConfig>("get_startup_config").catch(
        () => DEFAULT_STARTUP_CONFIG
      );
      setStartupConfig(current);
    }
  };

  const handleToggleSoundCues = () => {
    const next = !soundCues;
    setSoundCuesEnabled(next);
    setSoundCues(next);
    if (next) {
      playUnmute();
    }
  };

  const handleHide = () => {
    closePopover(true);
    void invoke("hide_overlay");
  };

  const isTop = overlayConfig.position === "top-center";

  const popoverEl = mountedTab !== null && (
    <OverlayPopover
      tab={mountedTab}
      open={popoverOpen}
      pairing={pairing}
      phone={phone}
      settings={settings}
      devices={devices}
      activeDevice={activeDevice}
      overlayConfig={overlayConfig}
      startupConfig={startupConfig}
      asr={asr}
      dictationAutoPaste={autoPaste}
      recordingHotkey={recordingHotkey}
      soundCuesEnabled={soundCues}
      onToggleSoundCues={handleToggleSoundCues}
      onUpdateStartupConfig={handleUpdateStartupConfig}
      onSetHotkeyMode={handleSetHotkeyMode}
      onToggleAsr={handleToggleAsr}
      onToggleAutoPaste={handleToggleAutoPaste}
      onChangeTab={(t) => void openOrSwitchTab(t)}
      onClose={() => closePopover()}
      onTransitionEnd={() => {
        if (!popoverOpenRef.current) {
          finishClose(transitionGenRef.current);
        }
      }}
      onSelectInterface={handleSelectInterface}
      onRegenerateToken={handleRegenerateToken}
      onSelectDevice={handleSelectDevice}
      onRefreshDevices={refreshDevices}
      onTestOutput={handleTestOutput}
      onSetupUsbTunnel={handleSetupUsbTunnel}
      onUpdateSettings={updateSettings}
      onSetRecordingHotkey={setRecordingHotkey}
      onSetHotkey={handleSetHotkey}
      onSetPosition={handleSetPosition}
    />
  );

  const pillEl = (
    <PillBar
      phone={phone}
      muted={settings.muted}
      activeTab={mountedTab}
      popoverOpen={popoverOpen}
      onToggleMute={() => updateSettings({ muted: !settings.muted })}
      onToggleTab={handleToggleTab}
      onHide={handleHide}
    />
  );

  return (
    <div
      class={`overlay-root ${isTop ? "anchor-top" : "anchor-bottom"}`}
      onMouseEnter={() => {
        hoveredRef.current = true;
        clearIdleTimer();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        scheduleIdleClose();
      }}
      onPointerDown={() => {
        clearIdleTimer();
      }}
      onKeyDown={() => {
        clearIdleTimer();
      }}
    >
      {isTop ? (
        <>
          {pillEl}
          {popoverEl}
        </>
      ) : (
        <>
          {popoverEl}
          {pillEl}
        </>
      )}
      {asr.enabled && caption.text && (
        <CaptionStrip
          text={caption.text}
          isFinal={caption.isFinal}
          placement={isTop ? "below" : "above"}
        />
      )}
      <ActionToast toast={toast} placement={isTop ? "below" : "above"} />
    </div>
  );
}
