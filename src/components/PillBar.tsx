import { useEffect, useRef } from "preact/hooks";
import { getTelemetry } from "../lib/telemetryStore";
import { Tooltip } from "./Tooltip";
import type { PhoneStatus, PopoverTab } from "../types";

interface PillBarProps {
  phone: PhoneStatus;
  muted: boolean;
  activeTab: PopoverTab;
  popoverOpen: boolean;
  compact: boolean;
  vertical: boolean;
  onToggleMute: () => void;
  onToggleTab: (tab: Exclude<PopoverTab, null>) => void;
  onToggleCompact: () => void;
  onExpandFromCompact: () => void;
  onHide: () => void;
}

const BAR_COUNT = 24;

export function PillBar({
  phone,
  muted,
  activeTab,
  popoverOpen,
  compact,
  vertical,
  onToggleMute,
  onToggleTab,
  onToggleCompact,
  onExpandFromCompact,
  onHide,
}: PillBarProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mutedRef = useRef(muted || phone.phoneMuted);
  const compactRef = useRef(compact);
  const verticalRef = useRef(vertical);
  const smoothBarsRef = useRef<Float32Array>(new Float32Array(BAR_COUNT));

  const effectiveMuted = muted || phone.phoneMuted;
  mutedRef.current = effectiveMuted;
  compactRef.current = compact;
  verticalRef.current = vertical;

  // Smooth 60fps mini oscilloscope; blended mute glyph/tint renders ONLY in compact mode
  useEffect(() => {
    let rafId = 0;

    const draw = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const isVert = verticalRef.current;
          const targetW = isVert ? 52 : 224;
          const targetH = isVert ? 224 : 52;
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
          }

          const w = canvas.width;
          const h = canvas.height;
          const t = getTelemetry();
          const isMuted = mutedRef.current;
          const isCompact = compactRef.current;
          const showCompactMute = isCompact && isMuted;
          const smooth = smoothBarsRef.current;

          ctx.clearRect(0, 0, w, h);

          // Crimson trough tint ONLY in compact muted mode
          if (showCompactMute) {
            ctx.fillStyle = "rgba(229, 72, 77, 0.08)";
            ctx.fillRect(0, 0, w, h);
          }

          // Center axis hairline
          ctx.strokeStyle = showCompactMute
            ? "rgba(229, 72, 77, 0.16)"
            : "rgba(255, 255, 255, 0.06)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          if (isVert) {
            ctx.moveTo(Math.round(w / 2) + 0.5, 0);
            ctx.lineTo(Math.round(w / 2) + 0.5, h);
          } else {
            ctx.moveTo(0, Math.round(h / 2) + 0.5);
            ctx.lineTo(w, Math.round(h / 2) + 0.5);
          }
          ctx.stroke();

          const src = t.waveform && t.waveform.length > 0 ? t.waveform : null;
          const step = src ? src.length / BAR_COUNT : 1;
          const span = isVert ? h : w;
          const cross = isVert ? w : h;
          const slot = span / BAR_COUNT;
          const barThick = Math.max(2, slot - 3);

          for (let i = 0; i < BAR_COUNT; i++) {
            let target = 0;
            if (src && t.connected && !isMuted) {
              const start = Math.floor(i * step);
              const end = Math.max(start + 1, Math.floor((i + 1) * step));
              let peak = 0;
              for (let j = start; j < end && j < src.length; j++) {
                if (src[j] > peak) peak = src[j];
              }
              target = Math.min(1, peak * 2.5);
            }

            const prev = smooth[i];
            smooth[i] = target > prev ? prev + (target - prev) * 0.55 : prev * 0.82;

            const amp = smooth[i];
            const barLen = Math.max(3, amp * (cross - 10));

            if (showCompactMute) {
              ctx.fillStyle = "rgba(229, 72, 77, 0.34)";
            } else if (!t.connected || isMuted) {
              ctx.fillStyle = "#363b45";
            } else if (t.clipping) {
              ctx.fillStyle = "#e5484d";
            } else if (amp > 0.72) {
              ctx.fillStyle = "#e5a00d";
            } else {
              ctx.fillStyle = "#eceef2";
            }

            const rx = isVert ? (w - barLen) / 2 : i * slot + (slot - barThick) / 2;
            const ry = isVert ? i * slot + (slot - barThick) / 2 : (h - barLen) / 2;
            const rw = isVert ? barLen : barThick;
            const rh = isVert ? barThick : barLen;

            if (typeof ctx.roundRect === "function") {
              ctx.beginPath();
              ctx.roundRect(rx, ry, rw, rh, 1.5);
              ctx.fill();
            } else {
              ctx.fillRect(rx, ry, rw, rh);
            }
          }

          // Blended mute slash glyph ONLY in compact muted mode; subtle live dot when live
          if (showCompactMute) {
            ctx.save();
            const cx = w / 2;
            const cy = h / 2;
            ctx.translate(cx, cy);
            ctx.scale(1.05, 1.05);
            ctx.strokeStyle = "rgba(229, 72, 77, 0.82)";
            ctx.lineWidth = 2.1;
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            ctx.beginPath();
            ctx.roundRect(-3.5, -8.5, 7, 11, 3.5);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(-8.5, -8.5);
            ctx.lineTo(8.5, 8.5);
            ctx.stroke();
            ctx.restore();
          } else if (t.connected && !isMuted) {
            ctx.save();
            const dx = isVert ? w / 2 : 12;
            const dy = isVert ? 12 : h / 2;
            ctx.fillStyle = "rgba(229, 72, 77, 0.9)";
            ctx.shadowColor = "rgba(229, 72, 77, 0.7)";
            ctx.shadowBlur = 7;
            ctx.beginPath();
            ctx.arc(dx, dy, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const qrActive = popoverOpen && activeTab === "qr";
  const settingsActive = popoverOpen && activeTab === "settings";

  return (
    <div
      class={`pill-bar ${compact ? "compact" : ""} ${vertical ? "vertical" : ""}`}
      onClick={compact ? onExpandFromCompact : undefined}
    >
      <div class={`pill-left ${compact ? "collapsed-lead" : ""}`} data-tauri-drag-region>
        <span class={`drag-grip ${compact ? "collapsed" : ""}`} data-tauri-drag-region aria-hidden="true">
          <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
            <circle cx="2" cy="2.5" r="1.1" />
            <circle cx="6" cy="2.5" r="1.1" />
            <circle cx="2" cy="7" r="1.1" />
            <circle cx="6" cy="7" r="1.1" />
            <circle cx="2" cy="11.5" r="1.1" />
            <circle cx="6" cy="11.5" r="1.1" />
          </svg>
        </span>

        <div
          class={`mini-scope-well ${compact && effectiveMuted ? "is-muted" : ""}`}
          data-tauri-drag-region={!compact ? true : undefined}
        >
          <canvas
            ref={canvasRef}
            class="mini-scope-canvas"
            width={vertical ? 52 : 224}
            height={vertical ? 224 : 52}
            data-tauri-drag-region={!compact ? true : undefined}
          />
        </div>
      </div>

      <div
        class={`pill-actions ${compact ? "collapsed" : ""}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Tooltip text={effectiveMuted ? "Unmute (M)" : "Mute (M)"} disabled={compact}>
          <button
            class={`icon-btn icon-btn-mute ${effectiveMuted ? "muted" : ""}`}
            type="button"
            tabIndex={compact ? -1 : 0}
            onClick={onToggleMute}
            aria-label={effectiveMuted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={effectiveMuted}
          >
            {effectiveMuted ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <line x1="2" y1="2" x2="22" y2="22" />
                <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
                <path d="M5 10v2a7 7 0 0 0 12 5" />
                <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
                <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
                <line x1="12" y1="19" x2="12" y2="22" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path d="M5 10v2a7 7 0 0 0 14 0v-2" />
                <line x1="12" y1="19" x2="12" y2="22" />
              </svg>
            )}
          </button>
        </Tooltip>

        <div class="pill-tab-pair">
          <span
            class={`pill-tab-indicator ${activeTab === "settings" ? "pos-1" : "pos-0"} ${popoverOpen && activeTab ? "" : "hidden"}`}
            aria-hidden="true"
          />
          <Tooltip text="Pair phone" disabled={compact}>
            <button
              class={`icon-btn ${qrActive ? "active" : ""} ${!phone.connected ? "needs-pair" : ""}`}
              type="button"
              tabIndex={compact ? -1 : 0}
              onClick={() => onToggleTab("qr")}
              aria-label="Pair phone with QR code"
              aria-expanded={qrActive}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3z" />
                <path d="M20 14v3h-1" />
                <path d="M14 20h3" />
                <path d="M20 20h.01" />
              </svg>
              {!phone.connected && <span class="pair-ping" aria-hidden="true" />}
            </button>
          </Tooltip>

          <Tooltip text="Audio & settings" disabled={compact}>
            <button
              class={`icon-btn ${settingsActive ? "active" : ""}`}
              type="button"
              tabIndex={compact ? -1 : 0}
              onClick={() => onToggleTab("settings")}
              aria-label="Audio & overlay settings"
              aria-expanded={settingsActive}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <line x1="4" y1="6" x2="20" y2="6" />
                <circle cx="9" cy="6" r="2" fill="var(--bg-chassis)" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <circle cx="15" cy="12" r="2" fill="var(--bg-chassis)" />
                <line x1="4" y1="18" x2="20" y2="18" />
                <circle cx="10" cy="18" r="2" fill="var(--bg-chassis)" />
              </svg>
            </button>
          </Tooltip>
        </div>

        <Tooltip text="Compact waveform" disabled={compact}>
          <button
            class="icon-btn"
            type="button"
            tabIndex={compact ? -1 : 0}
            onClick={onToggleCompact}
            aria-label="Compact waveform"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="4 14 10 14 10 20" />
              <polyline points="20 10 14 10 14 4" />
              <line x1="14" y1="10" x2="21" y2="3" />
              <line x1="3" y1="21" x2="10" y2="14" />
            </svg>
          </button>
        </Tooltip>

        <Tooltip text="Hide overlay" disabled={compact}>
          <button
            class="icon-btn icon-btn-close"
            type="button"
            tabIndex={compact ? -1 : 0}
            onClick={onHide}
            aria-label="Hide overlay"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
