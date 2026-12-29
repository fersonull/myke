import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

interface TooltipProps {
  text: string;
  children: ComponentChildren;
  disabled?: boolean;
  class?: string;
}

// Module-level timestamp for instant 0ms transfer across adjacent hovered buttons
let lastTooltipHiddenAt = 0;

interface TipCoords {
  left: number;
  top: number;
  origin: "top" | "bottom";
}

export function Tooltip({ text, children, disabled = false, class: className }: TooltipProps) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<number | null>(null);
  const [visible, setVisible] = useState(false);
  const [coords, setCoords] = useState<TipCoords>({ left: 0, top: 0, origin: "bottom" });

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => clearTimer, []);

  const computePosition = () => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth || 388;
    const vh = window.innerHeight || 112;
    const estWidth = Math.min(220, Math.max(64, text.length * 6.4 + 18));
    const centerX = rect.left + rect.width / 2;
    const clampedX = Math.max(estWidth / 2 + 8, Math.min(vw - estWidth / 2 - 8, centerX));

    // Prefer above if room exists, otherwise place cleanly below
    const spaceAbove = rect.top;
    const spaceBelow = vh - rect.bottom;
    if (spaceAbove >= 34 || spaceAbove >= spaceBelow) {
      setCoords({
        left: clampedX,
        top: Math.max(30, rect.top - 7),
        origin: "bottom",
      });
    } else {
      setCoords({
        left: clampedX,
        top: Math.min(vh - 30, rect.bottom + 7),
        origin: "top",
      });
    }
  };

  const handleEnter = () => {
    if (disabled || !text) return;
    clearTimer();
    const warm = performance.now() - lastTooltipHiddenAt < 320;
    const show = () => {
      computePosition();
      setVisible(true);
    };
    if (warm) {
      show();
    } else {
      timerRef.current = window.setTimeout(show, 160);
    }
  };

  const handleLeave = () => {
    clearTimer();
    if (visible) {
      lastTooltipHiddenAt = performance.now();
      setVisible(false);
    }
  };

  return (
    <span
      ref={wrapRef}
      class={`tooltip-wrap ${className ?? ""}`}
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
      onPointerDown={handleLeave}
    >
      {children}
      {visible && text && (
        <span
          class={`custom-tooltip origin-${coords.origin}`}
          role="tooltip"
          style={{
            left: `${coords.left.toFixed(1)}px`,
            top: `${coords.top.toFixed(1)}px`,
          }}
        >
          {text}
        </span>
      )}
    </span>
  );
}
