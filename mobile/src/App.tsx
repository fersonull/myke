import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { AudioCapture } from "./lib/audioCapture";
import { NativeStudioAudio } from "./lib/nativeAudio";
import { WebRtcSender } from "./lib/webrtcSender";
import { MykeWsClient } from "./lib/wsClient";
import { QrScanner, type PairingTarget } from "./components/QrScanner";

declare const __APP_VERSION__: string;
const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.3.0";
const STORAGE_KEY = "myke.pairingTarget";

function loadStoredTarget(): PairingTarget | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PairingTarget>;
    if (
      typeof parsed.host === "string" &&
      parsed.host &&
      typeof parsed.port === "number" &&
      typeof parsed.token === "string" &&
      parsed.token
    ) {
      return {
        host: parsed.host,
        port: parsed.port,
        token: parsed.token,
        protocol: parsed.protocol === "ws" ? "ws" : "wss",
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function saveStoredTarget(target: PairingTarget | null): void {
  try {
    if (!target) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(target));
    }
  } catch {
    // ignore
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function haptic(ms = 10): void {
  try {
    navigator.vibrate?.(ms);
  } catch {
    // ignore
  }
}

type MicMode = "phone" | "headset" | "studio";

function classifyMicMode(device: MediaDeviceInfo | undefined, index: number): MicMode {
  const lbl = (device?.label || "").toLowerCase();
  if (/headset|bluetooth|\bbt\b|buds|airpods|earpiece|wired|handsfree/.test(lbl)) {
    return "headset";
  }
  if (/usb|condenser|external|podcast|rode|shure|blue/.test(lbl)) {
    return "studio";
  }
  if (!lbl && index === 2) return "headset";
  if (index === 2) return "headset";
  return "phone";
}

function friendlyError(raw: string): string {
  const s = (raw || "").toLowerCase();
  if (!s) return "Connection lost — reconnecting";
  if (s.includes("revoked") || s.includes("expired") || s.includes("401") || s.includes("403")) {
    return "Session expired — scan QR again";
  }
  if (s.includes("notallowed") || s.includes("permission") || s.includes("denied")) {
    return "Allow microphone in settings";
  }
  if (s.includes("notfound") || s.includes("no device") || s.includes("requested device")) {
    return "No microphone found";
  }
  if (
    s.includes("connectexception") ||
    s.includes("econnrefused") ||
    s.includes("timeout") ||
    s.includes("unknownhost") ||
    s.includes("unreachable") ||
    s.includes("failed to connect") ||
    s.includes("network")
  ) {
    return "Can't reach laptop — check Wi-Fi";
  }
  if (s.includes("websocket") || s.includes("socket") || s.includes("closed") || s.includes("reset")) {
    return "Connection lost — reconnecting";
  }
  return "Can't reach laptop — check Wi-Fi";
}

function MicModeSvg({ mode, className }: { mode: MicMode; className: string }) {
  if (mode === "headset") {
    return (
      <svg class={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 13v-1a8 8 0 0 1 16 0v1" />
        <rect x="3" y="12" width="4" height="6" rx="1.8" />
        <rect x="17" y="12" width="4" height="6" rx="1.8" />
        <path d="M19 18v1a2 2 0 0 1-2 2h-4" />
      </svg>
    );
  }
  if (mode === "studio") {
    return (
      <svg class={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="8.5" y="2.5" width="7" height="11" rx="3.5" />
        <line x1="9" y1="6.5" x2="15" y2="6.5" />
        <line x1="9" y1="9.5" x2="15" y2="9.5" />
        <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
        <line x1="12" y1="17.5" x2="12" y2="21" />
        <line x1="8.5" y1="21" x2="15.5" y2="21" />
      </svg>
    );
  }
  return (
    <svg class={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <line x1="12" y1="18" x2="12" y2="21" />
    </svg>
  );
}

export function App() {
  const [target, setTarget] = useState<PairingTarget | null>(() => loadStoredTarget());
  const [scannerOpen, setScannerOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState<0 | 1>(0);
  const [active, setActive] = useState(false);
  const [muted, setMuted] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [inputRate, setInputRate] = useState(48000);
  const [wakeActive, setWakeActive] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusOverride, setStatusOverride] = useState<string | null>(null);

  const [aec, setAec] = useState(false);
  const [agc, setAgc] = useState(false);
  const [browserNs, setBrowserNs] = useState(false);
  const [transport, setTransport] = useState<"native-udp" | "webrtc" | "ws" | null>(null);
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [overlayPosition, setOverlayPosition] = useState<
    "top-center" | "bottom-center" | "left-center" | "right-center"
  >("bottom-center");
  const [remoteTab, setRemoteTab] = useState<"none" | "qr" | "settings">("none");
  const [holdTipText, setHoldTipText] = useState<string | null>(null);
  const [versionWarn, setVersionWarn] = useState<string | null>(null);
  const [pttMode, setPttMode] = useState(false);
  const [batteryPct, setBatteryPct] = useState<number | null>(null);
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");

  // Connected vertical 2-screen state (0 = Mic/Remote, 1 = Desktop Tweaks full screen)
  const [vPage, setVPage] = useState<0 | 1>(0);
  const [tweaks, setTweaks] = useState({
    orientation: "horizontal" as "horizontal" | "vertical",
    compact: false,
    autoCompactSec: 0,
    preset: "natural",
    gainDb: 0,
    denoiseEnabled: true,
    gateEnabled: true,
    monitorEnabled: false,
  });

  // Refs for real-time loops & callbacks
  const ringCanvasRef = useRef<HTMLCanvasElement>(null);
  const vStageRef = useRef<HTMLDivElement>(null);
  const vStageTrackRef = useRef<HTMLDivElement>(null);
  const pagerRef = useRef<HTMLDivElement>(null);
  const pagerTrackRef = useRef<HTMLDivElement>(null);
  const tweaksScrollRef = useRef<HTMLDivElement>(null);
  const gainTrackRef = useRef<HTMLDivElement>(null);
  const touchpadRef = useRef<HTMLDivElement>(null);
  const miniPillRef = useRef<HTMLDivElement>(null);
  const padCoordsRef = useRef<HTMLSpanElement>(null);

  const captureRef = useRef<AudioCapture | null>(null);
  const nativeAudioRef = useRef<NativeStudioAudio | null>(null);
  const rtcRef = useRef<WebRtcSender | null>(null);
  const udpInfoRef = useRef<{ udpPort: number; udpSessionId: number } | null>(null);
  const helloResolverRef = useRef<(() => void) | null>(null);
  const startingSessionRef = useRef(false);
  const streamGenRef = useRef(0);
  const wsRef = useRef<MykeWsClient | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const seqRef = useRef(0);
  const levelSmoothRef = useRef(0);

  const activeRef = useRef(active);
  const mutedRef = useRef(muted);
  const optsRef = useRef({ aec, agc, browserNs, deviceId: selectedDeviceId });
  const targetRef = useRef(target);
  const currentPageRef = useRef<0 | 1>(currentPage);
  const vPageRef = useRef<0 | 1>(vPage);
  const orientationRef = useRef<"horizontal" | "vertical">(tweaks.orientation);
  const pttModeRef = useRef(pttMode);
  const pttHeldRef = useRef(false);

  activeRef.current = active;
  mutedRef.current = muted;
  optsRef.current = { aec, agc, browserNs, deviceId: selectedDeviceId };
  targetRef.current = target;
  currentPageRef.current = currentPage;
  vPageRef.current = vPage;
  orientationRef.current = tweaks.orientation;
  pttModeRef.current = pttMode;

  // Touchpad smooth state
  const padStateRef = useRef({
    dragging: false,
    pointerId: null as number | null,
    padX: 0.5,
    padY: 1.0,
    targetX: 0.5,
    targetY: 1.0,
    lastSentX: 0.5,
    lastSentY: 1.0,
    rafId: 0,
  });

  // Hold-to-describe tooltip state
  const holdTimerRef = useRef<number | null>(null);
  const didLongPressRef = useRef(false);

  const sendState = useCallback(() => {
    const ws = wsRef.current;
    if (!ws) return;
    const o = optsRef.current;
    ws.sendText(
      JSON.stringify({
        type: "state",
        muted: mutedRef.current,
        aec: o.aec,
        agc: o.agc,
        browserNs: o.browserNs,
      })
    );
  }, []);

  const paintMiniPill = useCallback(() => {
    const padEl = touchpadRef.current;
    const pillEl = miniPillRef.current;
    if (!padEl || !pillEl) return;
    const rect = padEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const s = padStateRef.current;
    const isVert = orientationRef.current === "vertical";
    const pillW = isVert ? 16 : 62;
    const pillH = isVert ? 62 : 16;
    const pad = 10;
    const usableW = Math.max(1, rect.width - pillW - pad * 2);
    const usableH = Math.max(1, rect.height - pillH - pad * 2);
    const px = pad + s.padX * usableW;
    const py = pad + s.padY * usableH;
    pillEl.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
    if (padCoordsRef.current) {
      padCoordsRef.current.textContent = `${Math.round(s.padX * 100)}% ${Math.round(s.padY * 100)}%`;
    }
  }, []);

  useEffect(() => {
    requestAnimationFrame(paintMiniPill);
  }, [tweaks.orientation, paintMiniPill]);

  const tickTouchpad = useCallback(() => {
    const s = padStateRef.current;
    s.rafId = 0;
    const dx = s.targetX - s.padX;
    const dy = s.targetY - s.padY;
    s.padX += dx * 0.38;
    s.padY += dy * 0.38;
    const settled = Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001;
    if (settled) {
      s.padX = s.targetX;
      s.padY = s.targetY;
    }
    paintMiniPill();

    const ws = wsRef.current;
    if (
      ws &&
      ws.isOpen() &&
      (Math.abs(s.padX - s.lastSentX) > 0.0015 || Math.abs(s.padY - s.lastSentY) > 0.0015)
    ) {
      s.lastSentX = s.padX;
      s.lastSentY = s.padY;
      ws.sendText(JSON.stringify({ type: "moveOverlay", x: s.padX, y: s.padY }));
    }

    if (s.dragging || !settled) {
      s.rafId = requestAnimationFrame(tickTouchpad);
    }
  }, [paintMiniPill]);

  const schedulePadTick = useCallback(() => {
    if (!padStateRef.current.rafId) {
      padStateRef.current.rafId = requestAnimationFrame(tickTouchpad);
    }
  }, [tickTouchpad]);

  const requestWakeLock = useCallback(async () => {
    try {
      if ("wakeLock" in navigator) {
        const wl = await navigator.wakeLock.request("screen");
        wakeLockRef.current = wl;
        setWakeActive(true);
        wl.addEventListener("release", () => setWakeActive(false));
      }
    } catch {
      // ignore
    }
  }, []);

  const stopSession = useCallback(async () => {
    if (pingTimerRef.current !== null) {
      clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    streamGenRef.current++;
    startingSessionRef.current = false;
    udpInfoRef.current = null;
    helloResolverRef.current?.();
    helloResolverRef.current = null;
    await nativeAudioRef.current?.stop();
    await rtcRef.current?.stop();
    await captureRef.current?.stop();
    await wsRef.current?.disconnect();
    if (wakeLockRef.current) {
      try {
        await wakeLockRef.current.release();
      } catch {
        // ignore
      }
      wakeLockRef.current = null;
    }
    setActive(false);
    setMuted(false);
    setWsConnected(false);
    setTransport(null);
    setRttMs(null);
  }, []);

  const connectWs = useCallback(
    async (t: PairingTarget) => {
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (!wsRef.current) {
        wsRef.current = new MykeWsClient({
          onOpen: () => {
            setWsConnected(true);
            setErrorMsg(null);
            setStatusOverride(null);
            wsRef.current?.sendText(
              JSON.stringify({ type: "hello", version: APP_VERSION, platform: "android" })
            );
            sendState();
            if (pingTimerRef.current !== null) clearInterval(pingTimerRef.current);
            pingTimerRef.current = window.setInterval(() => {
              wsRef.current?.sendText(JSON.stringify({ type: "ping", t: Date.now() }));
            }, 2000);
          },
          onMessage: (raw) => {
            try {
              const msg = JSON.parse(raw);
              if (msg.type === "hello") {
                const desktopVer = typeof msg.version === "string" ? msg.version.trim() : "";
                if (desktopVer && desktopVer !== APP_VERSION) {
                  setVersionWarn(`Version mismatch · Desktop v${desktopVer} / App v${APP_VERSION}`);
                } else {
                  setVersionWarn(null);
                }
                const udpPort = typeof msg.udpPort === "number" ? msg.udpPort : 0;
                const udpSessionId = typeof msg.udpSessionId === "number" ? msg.udpSessionId : 0;
                if (udpPort > 0 && udpSessionId > 0) {
                  udpInfoRef.current = { udpPort, udpSessionId };
                } else {
                  udpInfoRef.current = null;
                }
                helloResolverRef.current?.();
                if (
                  !startingSessionRef.current &&
                  udpPort > 0 &&
                  udpSessionId > 0 &&
                  NativeStudioAudio.isSupported() &&
                  activeRef.current &&
                  targetRef.current &&
                  targetRef.current.host !== "127.0.0.1"
                ) {
                  const curTarget = targetRef.current;
                  const gen = ++streamGenRef.current;
                  if (!nativeAudioRef.current) {
                    nativeAudioRef.current = new NativeStudioAudio();
                  }
                  void (async () => {
                    try {
                      await rtcRef.current?.stop();
                      await captureRef.current?.stop();
                      if (streamGenRef.current !== gen || !activeRef.current) return;
                      const res = await nativeAudioRef.current!.start(
                        curTarget.host,
                        udpPort,
                        udpSessionId,
                        mutedRef.current,
                        (rms) => {
                          levelSmoothRef.current =
                            levelSmoothRef.current * 0.72 + (mutedRef.current ? 0 : rms) * 0.28;
                        }
                      );
                      if (streamGenRef.current !== gen) {
                        await nativeAudioRef.current?.stop();
                        return;
                      }
                      setInputRate(res.sampleRate || 48000);
                      setTransport("native-udp");
                    } catch (err) {
                      console.warn("NativeStudioAudio failed:", err);
                      // Native UDP unavailable — stay on or start WebRTC/WS fallback
                      if (streamGenRef.current === gen && activeRef.current) {
                        void startAudioCaptureFallbackRef.current?.(optsRef.current, gen);
                      }
                    }
                  })();
                }
              } else if (msg.type === "pong") {
                const ms = Math.max(1, Date.now() - msg.t);
                setRttMs(ms);
                wsRef.current?.sendText(JSON.stringify({ type: "rtt", ms }));
              } else if (msg.type === "rtcAnswer") {
                if (typeof msg.sdp === "string") {
                  void rtcRef.current?.handleAnswer(msg.sdp).catch(() => {});
                }
              } else if (msg.type === "setMute") {
                const nextMuted = !!msg.muted;
                mutedRef.current = nextMuted;
                nativeAudioRef.current?.setMuted(nextMuted);
                rtcRef.current?.setMuted(nextMuted);
                setMuted(nextMuted);
                sendState();
              } else if (msg.type === "overlayState") {
                setOverlayVisible(!!msg.visible);
              } else if (msg.type === "sessionReplaced") {
                activeRef.current = false;
                void stopSession();
                setErrorMsg(null);
                setStatusOverride("Connected elsewhere · Tap puck to take over");
              } else if (msg.type === "sessionRevoked") {
                saveStoredTarget(null);
                setTarget(null);
                void stopSession();
                setStatusOverride("Session expired");
                setErrorMsg("Session expired — scan QR again");
              } else if (msg.type === "overlayPosition") {
                if (
                  msg.position === "top-center" ||
                  msg.position === "bottom-center" ||
                  msg.position === "left-center" ||
                  msg.position === "right-center"
                ) {
                  setOverlayPosition(msg.position);
                }
                const s = padStateRef.current;
                if (!s.dragging && typeof msg.x === "number" && typeof msg.y === "number") {
                  s.padX = s.targetX = s.lastSentX = clamp01(msg.x);
                  s.padY = s.targetY = s.lastSentY = clamp01(msg.y);
                  paintMiniPill();
                }
              } else if (msg.type === "desktopTweaks") {
                setTweaks((prev) => ({
                  orientation:
                    msg.orientation === "vertical" || msg.orientation === "horizontal"
                      ? msg.orientation
                      : prev.orientation,
                  compact: typeof msg.compact === "boolean" ? msg.compact : prev.compact,
                  autoCompactSec:
                    typeof msg.autoCompactSec === "number"
                      ? msg.autoCompactSec
                      : prev.autoCompactSec,
                  preset: typeof msg.preset === "string" ? msg.preset : prev.preset,
                  gainDb: typeof msg.gainDb === "number" ? msg.gainDb : prev.gainDb,
                  denoiseEnabled:
                    typeof msg.denoiseEnabled === "boolean"
                      ? msg.denoiseEnabled
                      : prev.denoiseEnabled,
                  gateEnabled:
                    typeof msg.gateEnabled === "boolean" ? msg.gateEnabled : prev.gateEnabled,
                  monitorEnabled:
                    typeof msg.monitorEnabled === "boolean"
                      ? msg.monitorEnabled
                      : prev.monitorEnabled,
                }));
              }
            } catch {
              // ignore malformed JSON
            }
          },
          onError: (msg) => {
            setErrorMsg(friendlyError(msg));
          },
          onClose: () => {
            setWsConnected(false);
            setRttMs(null);
            udpInfoRef.current = null;
            if (nativeAudioRef.current?.isRunning()) {
              void nativeAudioRef.current.stop();
            }
            if (pingTimerRef.current !== null) {
              clearInterval(pingTimerRef.current);
              pingTimerRef.current = null;
            }
            if (activeRef.current && targetRef.current) {
              setStatusOverride("Reconnecting…");
              const cur = targetRef.current;
              reconnectTimerRef.current = window.setTimeout(() => {
                if (activeRef.current && targetRef.current) {
                  void connectWs(cur);
                }
              }, 1400);
            }
          },
        });
      }

      const url = `${t.protocol}://${t.host}:${t.port}/ws?token=${encodeURIComponent(t.token)}`;
      await wsRef.current.connect(url);
    },
    [paintMiniPill, sendState, stopSession]
  );

  const refreshAudioInputs = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list.filter((d) => d.kind === "audioinput");
      setAudioInputs(inputs);
    } catch {
      // ignore
    }
  }, []);

  const startWsPcmFallback = useCallback(
    async (
      opts: { aec: boolean; agc: boolean; browserNs: boolean; deviceId?: string },
      gen: number
    ) => {
      if (streamGenRef.current !== gen) return;
      await rtcRef.current?.stop();
      if (streamGenRef.current !== gen) return;
      if (!captureRef.current) {
        captureRef.current = new AudioCapture();
      }
      const rate = await captureRef.current.start(opts, (pcm, rms) => {
        levelSmoothRef.current =
          levelSmoothRef.current * 0.72 + (mutedRef.current ? 0 : rms) * 0.28;
        if (mutedRef.current) return;
        const ws = wsRef.current;
        if (!ws || !ws.isOpen()) return;
        const frame = new Uint8Array(8 + pcm.byteLength);
        const view = new DataView(frame.buffer);
        view.setUint32(0, seqRef.current++, true);
        view.setUint32(4, Math.floor(performance.now()) >>> 0, true);
        frame.set(new Uint8Array(pcm), 8);
        ws.sendBinary(frame.buffer);
      });
      if (streamGenRef.current !== gen) return;
      setInputRate(rate);
      setTransport("ws");
      void refreshAudioInputs();
    },
    [refreshAudioInputs]
  );

  const startAudioCaptureFallbackRef = useRef<
    ((opts: { aec: boolean; agc: boolean; browserNs: boolean; deviceId?: string }, gen: number) => Promise<void>) | null
  >(null);

  const startWebFallbackCapture = useCallback(
    async (
      opts: { aec: boolean; agc: boolean; browserNs: boolean; deviceId?: string },
      gen: number
    ) => {
      if (streamGenRef.current !== gen) return;
      // Try Local WebRTC (48 kHz Opus over UDP) first; automatically fall back to WS PCM on timeout/error
      if (typeof RTCPeerConnection !== "undefined") {
        if (!rtcRef.current) {
          rtcRef.current = new WebRtcSender();
        }
        try {
          await rtcRef.current.start(opts, mutedRef.current, {
            onOffer: (sdp) => {
              if (streamGenRef.current !== gen) return;
              wsRef.current?.sendText(JSON.stringify({ type: "rtcOffer", sdp }));
            },
            onRms: (rms) => {
              levelSmoothRef.current =
                levelSmoothRef.current * 0.72 + (mutedRef.current ? 0 : rms) * 0.28;
            },
            onConnected: () => {
              if (streamGenRef.current !== gen) return;
              setTransport("webrtc");
              rtcRef.current?.setMuted(mutedRef.current);
              void refreshAudioInputs();
            },
            onFailed: () => {
              if (streamGenRef.current !== gen || !activeRef.current) return;
              void startWsPcmFallback(opts, gen).catch((e) =>
                setErrorMsg(e instanceof Error ? e.message : "Audio fallback failed")
              );
            },
          });
          void refreshAudioInputs();
          return;
        } catch {
          // Fall through immediately to WS PCM
        }
      }

      await startWsPcmFallback(opts, gen);
    },
    [refreshAudioInputs, startWsPcmFallback]
  );

  startAudioCaptureFallbackRef.current = startWebFallbackCapture;

  const startAudioCapture = useCallback(
    async (opts: { aec: boolean; agc: boolean; browserNs: boolean; deviceId?: string }) => {
      const gen = ++streamGenRef.current;
      await nativeAudioRef.current?.stop();
      await captureRef.current?.stop();
      await rtcRef.current?.stop();

      const udp = udpInfoRef.current;
      const curTarget = targetRef.current;
      if (
        NativeStudioAudio.isSupported() &&
        udp &&
        udp.udpPort > 0 &&
        udp.udpSessionId > 0 &&
        curTarget &&
        curTarget.host !== "127.0.0.1"
      ) {
        if (!nativeAudioRef.current) {
          nativeAudioRef.current = new NativeStudioAudio();
        }
        try {
          const res = await nativeAudioRef.current.start(
            curTarget.host,
            udp.udpPort,
            udp.udpSessionId,
            mutedRef.current,
            (rms) => {
              levelSmoothRef.current =
                levelSmoothRef.current * 0.72 + (mutedRef.current ? 0 : rms) * 0.28;
            }
          );
          if (streamGenRef.current !== gen) {
            await nativeAudioRef.current.stop();
            return;
          }
          setInputRate(res.sampleRate || 48000);
          setTransport("native-udp");
          return;
        } catch (err) {
          console.warn("NativeStudioAudio failed:", err);
          // Fall through seamlessly to WebRTC / WS PCM
        }
      }

      await startWebFallbackCapture(opts, gen);
    },
    [startWebFallbackCapture]
  );

  // Battery level readout (when supported by Android WebView / browser)
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    const nav = navigator as unknown as {
      getBattery?: () => Promise<{
        level: number;
        addEventListener: (ev: string, fn: () => void) => void;
        removeEventListener: (ev: string, fn: () => void) => void;
      }>;
    };
    if (typeof nav.getBattery === "function") {
      void nav
        .getBattery()
        .then((bat) => {
          const update = () => setBatteryPct(Math.round(bat.level * 100));
          update();
          bat.addEventListener("levelchange", update);
          cleanup = () => bat.removeEventListener("levelchange", update);
        })
        .catch(() => {});
    }
    return () => cleanup?.();
  }, []);

  const waitForHello = useCallback((timeoutMs = 1500) => {
    if (udpInfoRef.current) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (helloResolverRef.current === finish) {
          helloResolverRef.current = null;
        }
        window.clearTimeout(timer);
        resolve();
      };
      helloResolverRef.current = finish;
      const timer = window.setTimeout(finish, timeoutMs);
    });
  }, []);

  const startWithTarget = useCallback(
    async (t: PairingTarget) => {
      startingSessionRef.current = true;
      try {
        setErrorMsg(null);
        setStatusOverride(`Connecting to ${t.host}…`);
        activeRef.current = true;
        mutedRef.current = false;
        setActive(true);
        setMuted(false);
        udpInfoRef.current = null;
        await connectWs(t);
        await waitForHello(1500);
        if (!activeRef.current) return;
        await startAudioCapture(optsRef.current);
        await requestWakeLock();
        setStatusOverride(null);
      } catch (e) {
        activeRef.current = false;
        setActive(false);
        const msg = e instanceof Error ? e.message : String(e || "Failed to connect");
        setErrorMsg(friendlyError(msg));
        setStatusOverride(null);
      } finally {
        startingSessionRef.current = false;
      }
    },
    [connectWs, requestWakeLock, startAudioCapture, waitForHello]
  );

  const handlePuckClick = async () => {
    if (pttModeRef.current && activeRef.current) return;
    haptic(12);
    if (!target) {
      setScannerOpen(true);
      return;
    }
    if (!active) {
      await startWithTarget(target);
      if (pttModeRef.current) {
        mutedRef.current = true;
        nativeAudioRef.current?.setMuted(true);
        rtcRef.current?.setMuted(true);
        setMuted(true);
        sendState();
      }
    } else {
      const nextMuted = !muted;
      mutedRef.current = nextMuted;
      nativeAudioRef.current?.setMuted(nextMuted);
      rtcRef.current?.setMuted(nextMuted);
      setMuted(nextMuted);
      sendState();
    }
  };

  const handlePuckPointerDown = (e: PointerEvent) => {
    if (!pttModeRef.current || !activeRef.current) return;
    e.preventDefault();
    pttHeldRef.current = true;
    haptic(12);
    mutedRef.current = false;
    nativeAudioRef.current?.setMuted(false);
    rtcRef.current?.setMuted(false);
    setMuted(false);
    sendState();
  };

  const handlePuckPointerUp = () => {
    if (!pttModeRef.current || !activeRef.current || !pttHeldRef.current) return;
    pttHeldRef.current = false;
    haptic(8);
    mutedRef.current = true;
    nativeAudioRef.current?.setMuted(true);
    rtcRef.current?.setMuted(true);
    setMuted(true);
    sendState();
  };

  const togglePttMode = () => {
    haptic(10);
    const next = !pttMode;
    pttModeRef.current = next;
    setPttMode(next);
    if (next && activeRef.current && !mutedRef.current) {
      mutedRef.current = true;
      nativeAudioRef.current?.setMuted(true);
      rtcRef.current?.setMuted(true);
      setMuted(true);
      sendState();
    }
  };

  const cycleMicCapsule = () => {
    if (audioInputs.length < 2) return;
    haptic(10);
    const curIdx = audioInputs.findIndex((d) => d.deviceId === selectedDeviceId);
    const nextIdx = (curIdx + 1) % audioInputs.length;
    const nextDev = audioInputs[nextIdx];
    setSelectedDeviceId(nextDev.deviceId);
    const nextOpts = { ...optsRef.current, deviceId: nextDev.deviceId };
    optsRef.current = nextOpts;
    if (activeRef.current) {
      void startAudioCapture(nextOpts).catch((e) =>
        setErrorMsg(e instanceof Error ? e.message : "Audio device switch failed")
      );
    }
  };

  const handleQrScanned = useCallback(
    (nextTarget: PairingTarget) => {
      saveStoredTarget(nextTarget);
      targetRef.current = nextTarget;
      setTarget(nextTarget);
      setScannerOpen(false);
      setErrorMsg(null);
      // Give Android WebView 150ms to finish releasing camera hardware before mic capture starts
      window.setTimeout(() => {
        void startWithTarget(nextTarget);
      }, 150);
    },
    [startWithTarget]
  );

  // Page switching with 1:1 rubber-band finger swipe
  const goToPage = useCallback(
    (next: 0 | 1, withHaptic = false) => {
      const changed = next !== currentPageRef.current;
      currentPageRef.current = next;
      setCurrentPage(next);
      if (pagerTrackRef.current) {
        pagerTrackRef.current.classList.remove("dragging");
        pagerTrackRef.current.style.transform = "";
      }
      if (next === 1) {
        requestAnimationFrame(paintMiniPill);
      }
      if (changed && withHaptic) {
        haptic(8);
      }
    },
    [paintMiniPill]
  );

  const goToVPage = useCallback((next: 0 | 1, withHaptic = false) => {
    const changed = next !== vPageRef.current;
    vPageRef.current = next;
    setVPage(next);
    if (vStageTrackRef.current) {
      vStageTrackRef.current.classList.remove("dragging");
      vStageTrackRef.current.style.transform = "";
    }
    if (changed && withHaptic) {
      haptic(8);
    }
  }, []);

  useEffect(() => {
    const stage = vStageRef.current;
    const vTrack = vStageTrackRef.current;
    const pager = pagerRef.current;
    const track = pagerTrackRef.current;
    if (!stage || !vTrack || !pager || !track) return;

    let tracking = false;
    let locked: "h" | "v" | null = null;
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let dy = 0;
    let lastX = 0;
    let lastY = 0;
    let lastTime = 0;
    let velocityX = 0;
    let velocityY = 0;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      const targetNode = e.target as Node;

      if (vPageRef.current === 1) {
        // On Desktop Tweaks page: only allow swipe-down when scrolled to top (or dragging header)
        const scrollTop = tweaksScrollRef.current?.scrollTop ?? 0;
        const onHeader = Boolean((e.target as HTMLElement)?.closest?.(".tweaks-header"));
        if (scrollTop > 0 && !onHeader) {
          tracking = false;
          return;
        }
      } else if (
        currentPageRef.current === 1 &&
        touchpadRef.current?.contains(targetNode) &&
        touch.clientX >= 34
      ) {
        // Conflict protection: never hijack touchpad drags on Remote page
        tracking = false;
        return;
      }

      tracking = true;
      locked = null;
      startX = touch.clientX;
      startY = touch.clientY;
      dx = 0;
      dy = 0;
      lastX = touch.clientX;
      lastY = touch.clientY;
      lastTime = performance.now();
      velocityX = 0;
      velocityY = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const curDx = touch.clientX - startX;
      const curDy = touch.clientY - startY;

      if (locked === null) {
        if (vPageRef.current === 0 && Math.abs(curDx) > 8 && Math.abs(curDx) > Math.abs(curDy)) {
          locked = "h";
          track.classList.add("dragging");
        } else if (Math.abs(curDy) > 10 && Math.abs(curDy) > Math.abs(curDx)) {
          if (vPageRef.current === 0 && curDy < -10) {
            locked = "v";
            vTrack.classList.add("dragging");
          } else if (vPageRef.current === 1 && curDy > 10) {
            locked = "v";
            vTrack.classList.add("dragging");
          } else {
            tracking = false;
            return;
          }
        } else {
          return;
        }
      }

      e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      velocityX = (touch.clientX - lastX) / dt;
      velocityY = (touch.clientY - lastY) / dt;
      lastX = touch.clientX;
      lastY = touch.clientY;
      dx = curDx;
      dy = curDy;

      if (locked === "h") {
        const vw = pager.clientWidth || window.innerWidth || 360;
        let effectiveDx = curDx;
        if (
          (currentPageRef.current === 0 && curDx > 0) ||
          (currentPageRef.current === 1 && curDx < 0)
        ) {
          effectiveDx = curDx * 0.28;
        }
        const offsetPx = -currentPageRef.current * vw + effectiveDx;
        track.style.transform = `translate3d(${offsetPx.toFixed(1)}px, 0, 0)`;
      } else if (locked === "v") {
        const vh = stage.clientHeight || window.innerHeight || 720;
        let effectiveDy = curDy;
        if (
          (vPageRef.current === 0 && curDy > 0) ||
          (vPageRef.current === 1 && curDy < 0)
        ) {
          effectiveDy = curDy * 0.28;
        }
        const offsetY = -vPageRef.current * vh + effectiveDy;
        vTrack.style.transform = `translate3d(0, ${offsetY.toFixed(1)}px, 0)`;
      }
    };

    const finishSwipe = () => {
      if (!tracking) return;
      tracking = false;
      const mode = locked;
      locked = null;
      if (!mode) return;

      if (mode === "h") {
        const vw = pager.clientWidth || window.innerWidth || 360;
        let nextPage: 0 | 1 = currentPageRef.current;
        if (currentPageRef.current === 0 && (dx < -vw * 0.24 || velocityX < -0.35)) {
          nextPage = 1;
        } else if (currentPageRef.current === 1 && (dx > vw * 0.24 || velocityX > 0.35)) {
          nextPage = 0;
        }
        goToPage(nextPage, true);
      } else if (mode === "v") {
        const vh = stage.clientHeight || window.innerHeight || 720;
        let nextV: 0 | 1 = vPageRef.current;
        if (vPageRef.current === 0 && (dy < -vh * 0.16 || velocityY < -0.35)) {
          nextV = 1;
        } else if (vPageRef.current === 1 && (dy > vh * 0.16 || velocityY > 0.35)) {
          nextV = 0;
        }
        goToVPage(nextV, true);
      }
    };

    stage.addEventListener("touchstart", onTouchStart, { passive: true });
    stage.addEventListener("touchmove", onTouchMove, { passive: false });
    stage.addEventListener("touchend", finishSwipe, { passive: true });
    stage.addEventListener("touchcancel", finishSwipe, { passive: true });
    window.addEventListener("resize", paintMiniPill);

    return () => {
      stage.removeEventListener("touchstart", onTouchStart);
      stage.removeEventListener("touchmove", onTouchMove);
      stage.removeEventListener("touchend", finishSwipe);
      stage.removeEventListener("touchcancel", finishSwipe);
      window.removeEventListener("resize", paintMiniPill);
    };
  }, [goToPage, goToVPage, paintMiniPill]);

  // 48-tick acoustic ring animation loop
  useEffect(() => {
    let rafId = 0;
    const draw = () => {
      const canvas = ringCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.clearRect(0, 0, 472, 472);
          const cx = 236;
          const cy = 236;
          const amp = Math.min(1, levelSmoothRef.current * 5.2);
          const isLive = activeRef.current && !mutedRef.current;

          const tickInner = 192;
          const tickOuter = 200;
          const litTicks = isLive ? Math.round(amp * 48) : 0;
          for (let i = 0; i < 48; i++) {
            const angle = (i / 48) * Math.PI * 2 - Math.PI / 2;
            const major = i % 6 === 0;
            const r0 = major ? tickInner - 3 : tickInner;
            const r1 = tickOuter;
            ctx.beginPath();
            ctx.moveTo(cx + Math.cos(angle) * r0, cy + Math.sin(angle) * r0);
            ctx.lineTo(cx + Math.cos(angle) * r1, cy + Math.sin(angle) * r1);
            ctx.lineWidth = major ? 2 : 1.25;
            if (isLive && i < litTicks) {
              ctx.strokeStyle = "rgba(229, 72, 77, 0.72)";
            } else {
              ctx.strokeStyle = major
                ? "rgba(146, 153, 166, 0.24)"
                : "rgba(146, 153, 166, 0.11)";
            }
            ctx.stroke();
          }

          const baseR = 176;
          const r = baseR + amp * 28;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = isLive
            ? `rgba(229, 72, 77, ${0.2 + amp * 0.56})`
            : "rgba(146, 153, 166, 0.14)";
          ctx.lineWidth = 2.5;
          ctx.stroke();

          if (isLive && amp > 0.04) {
            ctx.beginPath();
            ctx.arc(cx, cy, baseR + amp * 48, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(229, 72, 77, ${amp * 0.24})`;
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }
        }
      }
      rafId = requestAnimationFrame(draw);
    };
    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, []);

  useEffect(() => {
    requestAnimationFrame(paintMiniPill);
    return () => {
      void stopSession();
    };
  }, [paintMiniPill, stopSession]);

  // Hover (180ms mouse) & hold-to-describe (380ms touch) tooltip helpers
  const hideHoldTip = () => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setHoldTipText(null);
  };

  const bindHoldTip = (tip: string) => ({
    onPointerEnter: (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      hideHoldTip();
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null;
        setHoldTipText(tip);
      }, 180);
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === "mouse") return;
      hideHoldTip();
      didLongPressRef.current = false;
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null;
        didLongPressRef.current = true;
        setHoldTipText(tip);
        haptic(6);
      }, 380);
    },
    onPointerUp: hideHoldTip,
    onPointerCancel: hideHoldTip,
    onPointerLeave: hideHoldTip,
    onContextMenu: (e: Event) => e.preventDefault(),
  });

  const guardTap = (fn: () => void) => (e: MouseEvent) => {
    if (didLongPressRef.current) {
      e.preventDefault();
      e.stopPropagation();
      didLongPressRef.current = false;
      return;
    }
    fn();
  };

  const toggleMicOpt = (key: "aec" | "agc" | "browserNs") => {
    haptic(10);
    const next = { ...optsRef.current, [key]: !optsRef.current[key] };
    optsRef.current = next;
    setAec(next.aec);
    setAgc(next.agc);
    setBrowserNs(next.browserNs);
    sendState();
    if (activeRef.current) {
      void startAudioCapture(next).catch((e) =>
        setErrorMsg(e instanceof Error ? e.message : "Audio error")
      );
    }
  };

  const toggleOverlayHud = () => {
    if (!wsConnected) return;
    haptic(10);
    const next = !overlayVisible;
    setOverlayVisible(next);
    wsRef.current?.sendText(JSON.stringify({ type: "setOverlayVisible", visible: next }));
  };

  const snapOverlay = (pos: "top-center" | "bottom-center" | "left-center" | "right-center") => {
    if (!wsConnected) return;
    haptic(10);
    setOverlayPosition(pos);
    const s = padStateRef.current;
    if (pos === "left-center") {
      s.targetX = s.padX = s.lastSentX = 0.0;
      s.targetY = s.padY = s.lastSentY = 0.5;
    } else if (pos === "right-center") {
      s.targetX = s.padX = s.lastSentX = 1.0;
      s.targetY = s.padY = s.lastSentY = 0.5;
    } else {
      s.targetX = s.padX = s.lastSentX = 0.5;
      s.targetY = s.padY = s.lastSentY = pos === "top-center" ? 0.0 : 1.0;
    }
    paintMiniPill();
    wsRef.current?.sendText(JSON.stringify({ type: "setOverlayPosition", position: pos }));
  };

  const toggleRemoteTab = (tab: "qr" | "settings") => {
    if (!wsConnected) return;
    haptic(10);
    const next = remoteTab === tab ? "none" : tab;
    setRemoteTab(next);
    wsRef.current?.sendText(JSON.stringify({ type: "setOverlayTab", tab: next }));
  };

  const sendTweaksUpdate = (patch: Record<string, unknown>) => {
    setTweaks((prev) => ({ ...prev, ...patch }));
    if (!wsConnected) return;
    haptic(8);
    wsRef.current?.sendText(JSON.stringify({ type: "updateDesktopTweaks", ...patch }));
  };

  const updateGainFromClientX = (clientX: number) => {
    const el = gainTrackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = clamp01((clientX - rect.left) / rect.width);
    const snapped = Math.round((-24 + ratio * 48) * 2) / 2;
    if (snapped !== tweaks.gainDb) {
      setTweaks((prev) => ({ ...prev, gainDb: snapped, preset: "custom" }));
      if (wsConnected) {
        wsRef.current?.sendText(
          JSON.stringify({ type: "updateDesktopTweaks", gainDb: snapped })
        );
      }
    }
  };

  // Touchpad pointer handlers
  const updateTargetFromPointer = (e: PointerEvent) => {
    const padEl = touchpadRef.current;
    if (!padEl) return;
    const rect = padEl.getBoundingClientRect();
    const pad = 20;
    const nx = clamp01((e.clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2));
    const ny = clamp01((e.clientY - rect.top - pad) / Math.max(1, rect.height - pad * 2));
    padStateRef.current.targetX = nx;
    padStateRef.current.targetY = ny;
    schedulePadTick();
  };

  const isLive = active && !muted && wsConnected;
  const isBroken = (active && !wsConnected) || Boolean(errorMsg);
  const isConnectedMuted = active && muted && wsConnected;
  const wordmarkClass = isLive ? "is-live" : isConnectedMuted ? "is-connected" : "is-idle";

  const activeInputIdx = Math.max(
    0,
    audioInputs.findIndex((d) => d.deviceId === selectedDeviceId)
  );
  const micMode: MicMode = classifyMicMode(audioInputs[activeInputIdx], activeInputIdx);

  const statusText = statusOverride
    ? statusOverride
    : !target
    ? "Pair with your desktop"
    : !active
    ? `Ready (${target.host})`
    : muted
    ? "Muted"
    : transport === "native-udp"
    ? "Live · Studio UDP"
    : transport === "webrtc"
    ? "Live · Opus UDP"
    : inputRate === 48000
    ? "Live · 48 kHz"
    : `Live · ${(inputRate / 1000).toFixed(1)}→48 kHz`;

  return (
    <div ref={vStageRef} class="v-stage">
      <div ref={vStageTrackRef} class="v-stage-track" data-vpage={String(vPage)}>
        {/* TOP FULL SCREEN: Horizontal Mic <-> Overlay Remote */}
        <div class="v-screen">
          <div id="pager" ref={pagerRef} class="pager">
            <div
              ref={pagerTrackRef}
              class="pager-track"
              data-page={String(currentPage)}
            >
        {/* PAGE 0: POCKET MIC */}
        <div class="page">
          <div class="shell">
            <header>
              <div class="brand-group">
                <div class={`brand-wordmark ${wordmarkClass}`} aria-label="myke">
                  <span class="brand-wordmark-text">myke</span>
                  <span class="brand-wordmark-dot" aria-hidden="true">.</span>
                </div>
                <span class="version-tag mono">v{APP_VERSION}</span>
              </div>
              <div class="meta">
                <span class={`awake-dot ${wakeActive ? "on" : ""}`} aria-label="Screen awake" />
                {batteryPct !== null && <span class="bat-pct">{batteryPct}%</span>}
                <span>{rttMs !== null ? `${rttMs} ms` : "-- ms"}</span>
                <button
                  type="button"
                  class="hdr-btn hdr-btn-icon"
                  onClick={() => {
                    haptic(10);
                    setScannerOpen(true);
                  }}
                  aria-label="Scan desktop QR"
                  title="Scan QR"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="3" width="7" height="7" rx="1" />
                    <rect x="14" y="3" width="7" height="7" rx="1" />
                    <rect x="3" y="14" width="7" height="7" rx="1" />
                    <path d="M14 14h3v3h-3z" />
                    <path d="M20 14v3h-1M14 20h3M20 20h.01" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="hdr-btn hdr-btn-icon"
                  onClick={() => {
                    haptic(10);
                    goToPage(1);
                  }}
                  aria-label="Open Overlay Remote"
                  title="Overlay Remote"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="3" />
                    <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
                    <path d="M12 7v2M12 15v2M7 12h2M15 12h2" />
                  </svg>
                </button>
              </div>
            </header>

            <main>
              <div class="puck-stage">
                <canvas ref={ringCanvasRef} id="ring" width={472} height={472} />
                <button
                  type="button"
                  class={`puck ${isLive ? "live" : ""} ${isConnectedMuted ? "muted" : ""} ${isBroken ? "broken" : ""}`}
                  onClick={() => void handlePuckClick()}
                  onPointerDown={handlePuckPointerDown}
                  onPointerUp={handlePuckPointerUp}
                  onPointerCancel={handlePuckPointerUp}
                  onPointerLeave={handlePuckPointerUp}
                  aria-label="Start or mute microphone"
                >
                  {isBroken && (
                    <span class="puck-broken-badge" aria-hidden="true">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
                        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                        <line x1="2" y1="2" x2="22" y2="22" />
                      </svg>
                    </span>
                  )}
                  <MicModeSvg mode={micMode} className="puck-icon" />
                  <span class="puck-sub">
                    {isBroken
                      ? "RECONNECTING"
                      : !target
                      ? "SCAN QR"
                      : !active
                      ? "TAP TO START"
                      : muted
                      ? pttMode
                        ? "HOLD TO TALK"
                        : "MUTED"
                      : "ON AIR"}
                  </span>
                </button>
              </div>

              <div class="status-line">{statusText}</div>

              <div class="stage-pills">
                <button
                  type="button"
                  class={`mini-mode-pill ${pttMode ? "on" : ""}`}
                  onClick={guardTap(togglePttMode)}
                  aria-pressed={pttMode}
                  {...bindHoldTip("Hold center mic puck to speak, release to mute")}
                >
                  <svg class="pill-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M9 3v4" />
                    <rect x="7" y="7" width="10" height="14" rx="2.5" />
                    <line x1="5" y1="11" x2="7" y2="11" />
                    <line x1="5" y1="14" x2="7" y2="14" />
                    <circle cx="12" cy="14" r="2" />
                  </svg>
                  <span>PTT</span>
                </button>
                <button
                  type="button"
                  class={`mini-mode-pill ${audioInputs.length > 1 ? "has-multi" : ""}`}
                  onClick={guardTap(cycleMicCapsule)}
                  aria-label="Switch phone microphone capsule"
                  {...bindHoldTip("Switch phone microphone capsule (bottom, top, headset)")}
                >
                  <MicModeSvg mode={micMode} className="pill-ico" />
                  <span>
                    {audioInputs.length > 1
                      ? `Mic ${activeInputIdx + 1}/${audioInputs.length}`
                      : "Mic"}
                  </span>
                </button>
              </div>

              {versionWarn && <div class="warn-banner">{versionWarn}</div>}

              {!target && (
                <button
                  type="button"
                  class="primary-scan-btn"
                  onClick={() => {
                    haptic(10);
                    setScannerOpen(true);
                  }}
                >
                  Scan desktop QR
                </button>
              )}

              {errorMsg && <div class="err">{errorMsg}</div>}
            </main>

            <footer class="dock-stage" aria-label="Microphone and desktop controls">
              <div class="dock">
                <div
                  class={`dock-item ${!wsConnected ? "disabled" : ""} ${overlayVisible ? "on" : ""}`}
                  {...bindHoldTip("Show or hide desktop overlay")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${overlayVisible ? "on" : ""}`}
                    disabled={!wsConnected}
                    aria-label="Toggle PC overlay HUD"
                    aria-pressed={overlayVisible}
                    onClick={guardTap(toggleOverlayHud)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="3" y="4" width="18" height="12" rx="2.2" />
                      <line x1="8" y1="20" x2="16" y2="20" />
                      <line x1="12" y1="16" x2="12" y2="20" />
                      <rect x="8" y="11" width="8" height="2.4" rx="1.2" fill="currentColor" stroke="none" />
                    </svg>
                  </button>
                  <span class="dock-label">HUD</span>
                </div>

                <div
                  class={`dock-item ${aec ? "on" : ""}`}
                  {...bindHoldTip("Reduces laptop speaker bleed")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${aec ? "on" : ""}`}
                    aria-label="Echo cancellation"
                    aria-pressed={aec}
                    onClick={guardTap(() => toggleMicOpt("aec"))}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M4 10v4" />
                      <path d="M8 7v10" />
                      <path d="M12.5 9.2a4.2 4.2 0 0 1 0 5.6" />
                      <path d="M15.8 6.5a8 8 0 0 1 0 11" />
                      <path d="M19.2 4.2a11.5 11.5 0 0 1 0 15.6" />
                    </svg>
                  </button>
                  <span class="dock-label">Echo</span>
                </div>

                <div
                  class={`dock-item ${agc ? "on" : ""}`}
                  {...bindHoldTip("Auto-levels phone mic volume")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${agc ? "on" : ""}`}
                    aria-label="Auto gain"
                    aria-pressed={agc}
                    onClick={guardTap(() => toggleMicOpt("agc"))}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <line x1="6" y1="5" x2="6" y2="19" />
                      <circle cx="6" cy="14" r="2.2" fill="var(--bg-chassis)" />
                      <line x1="12" y1="5" x2="12" y2="19" />
                      <circle cx="12" cy="9" r="2.2" fill="var(--bg-chassis)" />
                      <line x1="18" y1="5" x2="18" y2="19" />
                      <circle cx="18" cy="13" r="2.2" fill="var(--bg-chassis)" />
                    </svg>
                  </button>
                  <span class="dock-label">Gain</span>
                </div>

                <div
                  class={`dock-item ${browserNs ? "on" : ""}`}
                  {...bindHoldTip("Browser noise pre-filter")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${browserNs ? "on" : ""}`}
                    aria-label="Browser noise filter"
                    aria-pressed={browserNs}
                    onClick={guardTap(() => toggleMicOpt("browserNs"))}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M3 12h2.5l2-5 3 10 2.5-7 2 4 1.8-2H21" />
                    </svg>
                  </button>
                  <span class="dock-label">Filter</span>
                </div>
              </div>
            </footer>
          </div>
        </div>

        {/* PAGE 1: OVERLAY REMOTE & FINGER-TRACKING TOUCHPAD */}
        <div class="page">
          <div class="shell">
            <header class="remote-header">
              <button
                type="button"
                class="hdr-btn hdr-back"
                onClick={() => {
                  haptic(10);
                  goToPage(0);
                }}
                aria-label="Back to Mic"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
                <span>Mic</span>
              </button>
              <span class="hdr-title">Overlay Remote</span>
              <button
                type="button"
                class={`hdr-mute-btn ${isLive ? "live" : ""}`}
                onClick={() => void handlePuckClick()}
                aria-label="Toggle microphone mute"
              >
                <span class="hdr-mute-dot" />
              </button>
            </header>

            <div class="remote-main">
              <div class="touchpad-meta">
                <span>DISPLAY</span>
                <span ref={padCoordsRef}>50% 100%</span>
              </div>

              <div
                ref={touchpadRef}
                id="touchpad"
                class={`touchpad ${!wsConnected ? "disabled" : ""}`}
                role="application"
                aria-label="Drag to position desktop overlay"
                onPointerDown={(e) => {
                  if (!wsConnected) return;
                  e.preventDefault();
                  const s = padStateRef.current;
                  s.dragging = true;
                  s.pointerId = e.pointerId;
                  touchpadRef.current?.setPointerCapture(e.pointerId);
                  miniPillRef.current?.classList.add("dragging");
                  haptic(8);
                  updateTargetFromPointer(e);
                }}
                onPointerMove={(e) => {
                  const s = padStateRef.current;
                  if (!s.dragging || e.pointerId !== s.pointerId) return;
                  e.preventDefault();
                  updateTargetFromPointer(e);
                }}
                onPointerUp={(e) => {
                  const s = padStateRef.current;
                  if (!s.dragging || e.pointerId !== s.pointerId) return;
                  s.dragging = false;
                  s.pointerId = null;
                  miniPillRef.current?.classList.remove("dragging");
                  try {
                    touchpadRef.current?.releasePointerCapture(e.pointerId);
                  } catch {
                    // ignore
                  }
                }}
                onPointerCancel={(e) => {
                  const s = padStateRef.current;
                  if (!s.dragging || e.pointerId !== s.pointerId) return;
                  s.dragging = false;
                  s.pointerId = null;
                  miniPillRef.current?.classList.remove("dragging");
                }}
              >
                <span class={`snap-tick top ${overlayPosition === "top-center" ? "snapped" : ""}`} aria-hidden="true" />
                <span class={`snap-tick bottom ${overlayPosition !== "top-center" ? "snapped" : ""}`} aria-hidden="true" />
                <div
                  ref={miniPillRef}
                  class={`mini-pill ${tweaks.orientation === "vertical" ? "vertical" : ""}`}
                  aria-hidden="true"
                >
                  <span class="mini-pill-dot" />
                  <span class="mini-pill-bar" />
                </div>
              </div>

              <div class="touchpad-hint">
                {wsConnected ? "Drag to glide overlay" : "Connect mic to position overlay"}
              </div>
            </div>

            <footer class="dock-stage" aria-label="Overlay quick controls">
              <div class="dock dock-remote">
                {tweaks.orientation === "vertical" ? (
                  <>
                    <div
                      class={`dock-item ${!wsConnected ? "disabled" : ""} ${overlayPosition !== "right-center" ? "on" : ""}`}
                      {...bindHoldTip("Snap overlay to left edge")}
                    >
                      <button
                        type="button"
                        class={`dock-btn ${overlayPosition !== "right-center" ? "on" : ""}`}
                        disabled={!wsConnected}
                        aria-label="Snap overlay to left edge"
                        onClick={guardTap(() => snapOverlay("left-center"))}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                          <line x1="5" y1="5" x2="5" y2="19" />
                          <path d="M19 12H9" />
                          <path d="M13 8l-4 4 4 4" />
                        </svg>
                      </button>
                      <span class="dock-label">Left</span>
                    </div>

                    <div
                      class={`dock-item ${!wsConnected ? "disabled" : ""} ${overlayPosition === "right-center" ? "on" : ""}`}
                      {...bindHoldTip("Snap overlay to right edge")}
                    >
                      <button
                        type="button"
                        class={`dock-btn ${overlayPosition === "right-center" ? "on" : ""}`}
                        disabled={!wsConnected}
                        aria-label="Snap overlay to right edge"
                        onClick={guardTap(() => snapOverlay("right-center"))}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                          <line x1="19" y1="5" x2="19" y2="19" />
                          <path d="M5 12h10" />
                          <path d="M11 8l4 4-4 4" />
                        </svg>
                      </button>
                      <span class="dock-label">Right</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div
                      class={`dock-item ${!wsConnected ? "disabled" : ""} ${overlayPosition === "top-center" ? "on" : ""}`}
                      {...bindHoldTip("Snap overlay to top")}
                    >
                      <button
                        type="button"
                        class={`dock-btn ${overlayPosition === "top-center" ? "on" : ""}`}
                        disabled={!wsConnected}
                        aria-label="Snap overlay to top"
                        onClick={guardTap(() => snapOverlay("top-center"))}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                          <line x1="5" y1="5" x2="19" y2="5" />
                          <path d="M12 19V9" />
                          <path d="M8 13l4-4 4 4" />
                        </svg>
                      </button>
                      <span class="dock-label">Top</span>
                    </div>

                    <div
                      class={`dock-item ${!wsConnected ? "disabled" : ""} ${overlayPosition !== "top-center" ? "on" : ""}`}
                      {...bindHoldTip("Snap overlay to bottom")}
                    >
                      <button
                        type="button"
                        class={`dock-btn ${overlayPosition !== "top-center" ? "on" : ""}`}
                        disabled={!wsConnected}
                        aria-label="Snap overlay to bottom"
                        onClick={guardTap(() => snapOverlay("bottom-center"))}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                          <line x1="5" y1="19" x2="19" y2="19" />
                          <path d="M12 5v10" />
                          <path d="M8 11l4 4 4-4" />
                        </svg>
                      </button>
                      <span class="dock-label">Bottom</span>
                    </div>
                  </>
                )}

                <div
                  class={`dock-item ${!wsConnected ? "disabled" : ""} ${overlayVisible ? "on" : ""}`}
                  {...bindHoldTip("Show or hide desktop overlay")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${overlayVisible ? "on" : ""}`}
                    disabled={!wsConnected}
                    aria-label="Toggle PC overlay HUD"
                    aria-pressed={overlayVisible}
                    onClick={guardTap(toggleOverlayHud)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="3" y="4" width="18" height="12" rx="2.2" />
                      <line x1="8" y1="20" x2="16" y2="20" />
                      <line x1="12" y1="16" x2="12" y2="20" />
                      <rect x="8" y="11" width="8" height="2.4" rx="1.2" fill="currentColor" stroke="none" />
                    </svg>
                  </button>
                  <span class="dock-label">HUD</span>
                </div>

                <div
                  class={`dock-item ${!wsConnected ? "disabled" : ""} ${remoteTab === "qr" ? "on" : ""}`}
                  {...bindHoldTip("Open desktop QR pairing")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${remoteTab === "qr" ? "on" : ""}`}
                    disabled={!wsConnected}
                    aria-label="Toggle QR popover on PC"
                    onClick={guardTap(() => toggleRemoteTab("qr"))}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="3" y="3" width="7" height="7" rx="1" />
                      <rect x="14" y="3" width="7" height="7" rx="1" />
                      <rect x="3" y="14" width="7" height="7" rx="1" />
                      <path d="M14 14h3v3h-3z" />
                      <path d="M20 14v3h-1M14 20h3M20 20h.01" />
                    </svg>
                  </button>
                  <span class="dock-label">QR</span>
                </div>

                <div
                  class={`dock-item ${!wsConnected ? "disabled" : ""} ${remoteTab === "settings" ? "on" : ""}`}
                  {...bindHoldTip("Open desktop audio tweaks")}
                >
                  <button
                    type="button"
                    class={`dock-btn ${remoteTab === "settings" ? "on" : ""}`}
                    disabled={!wsConnected}
                    aria-label="Toggle Tweaks popover on PC"
                    onClick={guardTap(() => toggleRemoteTab("settings"))}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
                      <line x1="4" y1="6" x2="20" y2="6" />
                      <circle cx="9" cy="6" r="2" fill="var(--bg-chassis)" />
                      <line x1="4" y1="12" x2="20" y2="12" />
                      <circle cx="15" cy="12" r="2" fill="var(--bg-chassis)" />
                      <line x1="4" y1="18" x2="20" y2="18" />
                      <circle cx="10" cy="18" r="2" fill="var(--bg-chassis)" />
                    </svg>
                  </button>
                  <span class="dock-label">Tweaks</span>
                </div>
              </div>
            </footer>
          </div>
        </div>
      </div>

      <div class={`hold-tip ${holdTipText ? "show" : ""}`} role="tooltip" aria-live="polite">
        {holdTipText ?? ""}
      </div>

      <div class="tweaks-cue-wrap">
        <div class="page-dots" aria-hidden="true">
          <span class={`page-dot ${currentPage === 0 ? "active" : ""}`} />
          <span class={`page-dot ${currentPage === 1 ? "active" : ""}`} />
        </div>

        <button
          type="button"
          class="tweaks-cue-btn"
          onClick={() => goToVPage(1, true)}
          aria-label="Open Desktop Tweaks"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 15l-6-6-6 6" />
          </svg>
          <span>Tweaks</span>
        </button>
      </div>
          </div>
        </div>

        {/* BOTTOM FULL SCREEN: Connected Desktop Tweaks Page */}
        <div class="v-screen">
          <div class="shell tweaks-page">
            <header class="remote-header tweaks-header">
              <button
                type="button"
                class="hdr-btn hdr-back"
                onClick={() => goToVPage(0, true)}
                aria-label={currentPage === 0 ? "Back to Mic" : "Back to Remote"}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M18 15l-6-6-6 6" />
                </svg>
                <span>{currentPage === 0 ? "Mic" : "Remote"}</span>
              </button>
              <span class="hdr-title">Desktop Tweaks</span>
              <button
                type="button"
                class={`hdr-mute-btn ${isLive ? "live" : ""}`}
                onClick={() => void handlePuckClick()}
                aria-label="Toggle microphone mute"
              >
                <span class="hdr-mute-dot" />
              </button>
            </header>

            <div ref={tweaksScrollRef} class={`sheet-scroll ${!wsConnected ? "disabled" : ""}`}>
              <div class="sheet-group">
                <div class="sheet-sec-label">Overlay</div>

                <div class="sheet-row">
                  <span>Orientation</span>
                  <div class="sheet-seg">
                    {(["horizontal", "vertical"] as const).map((ori) => (
                      <button
                        key={ori}
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn ${tweaks.orientation === ori ? "active" : ""}`}
                        onClick={() => sendTweaksUpdate({ orientation: ori })}
                      >
                        {ori === "horizontal" ? "Horizontal" : "Vertical"}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="sheet-row">
                  <span>Compact waveform</span>
                  <button
                    type="button"
                    disabled={!wsConnected}
                    class={`sheet-switch ${tweaks.compact ? "on" : ""}`}
                    aria-pressed={tweaks.compact}
                    onClick={() => sendTweaksUpdate({ compact: !tweaks.compact })}
                  />
                </div>

                <div class="sheet-row">
                  <span>Auto-compact</span>
                  <div class="sheet-seg">
                    {[0, 5, 10, 30].map((sec) => (
                      <button
                        key={sec}
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn mono ${tweaks.autoCompactSec === sec ? "active" : ""}`}
                        onClick={() => sendTweaksUpdate({ autoCompactSec: sec })}
                      >
                        {sec === 0 ? "Off" : `${sec}s`}
                      </button>
                    ))}
                  </div>
                </div>

                <div class="sheet-row">
                  <span>Snap</span>
                  {tweaks.orientation === "vertical" ? (
                    <div class="sheet-seg">
                      <button
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn ${overlayPosition !== "right-center" ? "active" : ""}`}
                        onClick={() => snapOverlay("left-center")}
                      >
                        Left
                      </button>
                      <button
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn ${overlayPosition === "right-center" ? "active" : ""}`}
                        onClick={() => snapOverlay("right-center")}
                      >
                        Right
                      </button>
                    </div>
                  ) : (
                    <div class="sheet-seg">
                      <button
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn ${overlayPosition === "top-center" ? "active" : ""}`}
                        onClick={() => snapOverlay("top-center")}
                      >
                        Top
                      </button>
                      <button
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn ${overlayPosition !== "top-center" ? "active" : ""}`}
                        onClick={() => snapOverlay("bottom-center")}
                      >
                        Bottom
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div class="sheet-group">
                <div class="sheet-sec-label">Audio DSP</div>

                <div class="sheet-row">
                  <span>Preset</span>
                  <div class="sheet-seg">
                    {(
                      [
                        ["natural", "Natural"],
                        ["broadcast", "Broadcast"],
                        ["noisy", "Noisy"],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        disabled={!wsConnected}
                        class={`sheet-seg-btn ${tweaks.preset === id ? "active" : ""}`}
                        onClick={() => sendTweaksUpdate({ preset: id })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div
                  ref={gainTrackRef}
                  class="sheet-bar-slider"
                  role="slider"
                  aria-label="Input gain"
                  aria-valuemin={-24}
                  aria-valuemax={24}
                  aria-valuenow={tweaks.gainDb}
                  onPointerDown={(e) => {
                    if (!wsConnected) return;
                    e.preventDefault();
                    e.stopPropagation();
                    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                    updateGainFromClientX(e.clientX);
                  }}
                  onPointerMove={(e) => {
                    if (!wsConnected || e.buttons === 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    updateGainFromClientX(e.clientX);
                  }}
                  onDblClick={() => {
                    if (!wsConnected) return;
                    sendTweaksUpdate({ gainDb: 0 });
                  }}
                >
                  <div
                    class="sheet-bar-fill"
                    style={{ width: `${clamp01((tweaks.gainDb + 24) / 48) * 100}%` }}
                  />
                  <span class="sheet-bar-label">Input gain</span>
                  <span class="sheet-bar-val mono">
                    {tweaks.gainDb >= 0
                      ? `+${tweaks.gainDb.toFixed(1)}`
                      : tweaks.gainDb.toFixed(1)}{" "}
                    dB
                  </span>
                </div>

                <div class="sheet-row">
                  <span>RNNoise</span>
                  <button
                    type="button"
                    disabled={!wsConnected}
                    class={`sheet-switch ${tweaks.denoiseEnabled ? "on" : ""}`}
                    aria-pressed={tweaks.denoiseEnabled}
                    onClick={() => sendTweaksUpdate({ denoiseEnabled: !tweaks.denoiseEnabled })}
                  />
                </div>

                <div class="sheet-row">
                  <span>Noise gate</span>
                  <button
                    type="button"
                    disabled={!wsConnected}
                    class={`sheet-switch ${tweaks.gateEnabled ? "on" : ""}`}
                    aria-pressed={tweaks.gateEnabled}
                    onClick={() => sendTweaksUpdate({ gateEnabled: !tweaks.gateEnabled })}
                  />
                </div>

                <div class="sheet-row">
                  <span>Headphone monitor</span>
                  <button
                    type="button"
                    disabled={!wsConnected}
                    class={`sheet-switch ${tweaks.monitorEnabled ? "on" : ""}`}
                    aria-pressed={tweaks.monitorEnabled}
                    onClick={() => sendTweaksUpdate({ monitorEnabled: !tweaks.monitorEnabled })}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {scannerOpen && (
        <QrScanner
          savedToken={target?.token}
          savedPort={target?.port}
          onScanned={handleQrScanned}
          onClose={() => setScannerOpen(false)}
        />
      )}
    </div>
  );
}
