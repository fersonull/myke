import { useEffect, useRef } from "preact/hooks";
import { getTelemetry } from "../lib/telemetryStore";
import { BrandLogo } from "./BrandLogo";
import type { PhoneStatus, PopoverTab } from "../types";

interface PillBarProps {
  phone: PhoneStatus;
  muted: boolean;
  activeTab: PopoverTab;
  popoverOpen: boolean;
  onToggleMute: () => void;
  onToggleTab: (tab: Exclude<PopoverTab, null>) => void;
  onHide: () => void;
}

const BAR_COUNT = 24;

export function PillBar({
  phone,
  muted,
  activeTab,
  popoverOpen,
  onToggleMute,
  onToggleTab,
  onHide,
}: PillBarProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mutedRef = useRef(muted || phone.phoneMuted);
  const smoothBarsRef = useRef<Float32Array>(new Float32Array(BAR_COUNT));

  const effectiveMuted = muted || phone.phoneMuted;
  mutedRef.current = effectiveMuted;

  // Smooth 60fps mini oscilloscope driven directly from telemetryStore ref (zero Preact re-renders)
  useEffect(() => {
    let rafId = 0;

    const draw = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const w = canvas.width;
          const h = canvas.height;
          const t = getTelemetry();
          const isMuted = mutedRef.current;
          const smooth = smoothBarsRef.current;

          ctx.clearRect(0, 0, w, h);

          // Subtle center hairline
          ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(0, Math.round(h / 2) + 0.5);
          ctx.lineTo(w, Math.round(h / 2) + 0.5);
          ctx.stroke();

          const src = t.waveform && t.waveform.length > 0 ? t.waveform : null;
          const step = src ? src.length / BAR_COUNT : 1;
          const slotW = w / BAR_COUNT;
          const barW = Math.max(2, slotW - 3);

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

            // Fast attack, smooth decay
            const prev = smooth[i];
            smooth[i] = target > prev ? prev + (target - prev) * 0.55 : prev * 0.82;

            const amp = smooth[i];
            const barH = Math.max(3, amp * (h - 10));
            const x = i * slotW + (slotW - barW) / 2;
            const y = (h - barH) / 2;

            if (!t.connected || isMuted) {
              ctx.fillStyle = "#363b45";
            } else if (t.clipping) {
              ctx.fillStyle = "#e5484d";
            } else if (amp > 0.72) {
              ctx.fillStyle = "#e5a00d";
            } else {
              ctx.fillStyle = "#eceef2";
            }

            if (typeof ctx.roundRect === "function") {
              ctx.beginPath();
              ctx.roundRect(x, y, barW, barH, 1.5);
              ctx.fill();
            } else {
              ctx.fillRect(x, y, barW, barH);
            }
          }
        }
      }
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const isLive = phone.connected && !effectiveMuted;

  const statusTitle = phone.connected
    ? effectiveMuted
      ? "Phone connected (Muted)"
      : `Phone live · ${phone.rttMs > 0 ? `${phone.rttMs} ms` : phone.ip ?? "LAN"}`
    : "No phone connected — click QR to pair";

  const qrActive = popoverOpen && activeTab === "qr";
  const settingsActive = popoverOpen && activeTab === "settings";

  return (
    <div class="pill-bar">
      <div class="pill-left" data-tauri-drag-region title={statusTitle}>
        <span class="drag-grip" data-tauri-drag-region aria-hidden="true">
          <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
            <circle cx="2" cy="2.5" r="1.1" />
            <circle cx="6" cy="2.5" r="1.1" />
            <circle cx="2" cy="7" r="1.1" />
            <circle cx="6" cy="7" r="1.1" />
            <circle cx="2" cy="11.5" r="1.1" />
            <circle cx="6" cy="11.5" r="1.1" />
          </svg>
        </span>

        <span class="pill-brand" data-tauri-drag-region>
          <BrandLogo size={15.5} live={isLive} connected={phone.connected} />
        </span>

        <div class="mini-scope-well" data-tauri-drag-region>
          <canvas
            ref={canvasRef}
            class="mini-scope-canvas"
            width={224}
            height={52}
            data-tauri-drag-region
          />
        </div>
      </div>

      <div class="pill-actions" onPointerDown={(e) => e.stopPropagation()}>
        <button
          class={`icon-btn icon-btn-mute ${effectiveMuted ? "muted" : ""}`}
          type="button"
          onClick={onToggleMute}
          aria-label={effectiveMuted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={effectiveMuted}
          title={effectiveMuted ? "Unmute (M)" : "Mute (M)"}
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

        <div class="pill-tab-pair">
          <span
            class={`pill-tab-indicator ${activeTab === "settings" ? "pos-1" : "pos-0"} ${popoverOpen && activeTab ? "" : "hidden"}`}
            aria-hidden="true"
          />
          <button
            class={`icon-btn ${qrActive ? "active" : ""} ${!phone.connected ? "needs-pair" : ""}`}
            type="button"
            onClick={() => onToggleTab("qr")}
            aria-label="Pair phone with QR code"
            aria-expanded={qrActive}
            title={phone.connected ? "Phone pairing (QR)" : "Pair phone (QR)"}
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

          <button
            class={`icon-btn ${settingsActive ? "active" : ""}`}
            type="button"
            onClick={() => onToggleTab("settings")}
            aria-label="Audio & overlay settings"
            aria-expanded={settingsActive}
            title="Audio & settings"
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
        </div>

        <button
          class="icon-btn icon-btn-close"
          type="button"
          onClick={onHide}
          aria-label="Hide overlay"
          title="Hide overlay"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <line x1="6" y1="6" x2="18" y2="18" />
            <line x1="18" y1="6" x2="6" y2="18" />
          </svg>
        </button>
      </div>
    </div>
  );
}
