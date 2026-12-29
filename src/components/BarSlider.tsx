import { useRef, useState } from "preact/hooks";

interface BarSliderProps {
  label: string;
  valueText: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  accent?: "neutral" | "nominal";
  onChange: (value: number) => void;
}

function snapValue(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.max(min, Math.min(max, raw));
  const steps = Math.round((clamped - min) / step);
  const snapped = min + steps * step;
  const decimals = step < 1 ? String(step).split(".")[1]?.length ?? 2 : 0;
  return Number(Math.max(min, Math.min(max, snapped)).toFixed(decimals));
}

export function BarSlider({
  label,
  valueText,
  value,
  min,
  max,
  step,
  defaultValue,
  accent = "neutral",
  onChange,
}: BarSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));

  const updateFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const next = snapValue(min + ratio * (max - min), min, max, step);
    if (next !== value) {
      onChange(next);
    }
  };

  const handlePointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = trackRef.current;
    if (el) {
      el.setPointerCapture(e.pointerId);
      el.focus();
    }
    setDragging(true);
    updateFromClientX(e.clientX);
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (!dragging) return;
    e.preventDefault();
    updateFromClientX(e.clientX);
  };

  const handlePointerEnd = (e: PointerEvent) => {
    if (!dragging) return;
    setDragging(false);
    try {
      trackRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if pointer already released
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      next = snapValue(value + step, min, max, step);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      next = snapValue(value - step, min, max, step);
    } else if (e.key === "Home") {
      next = min;
    } else if (e.key === "End") {
      next = max;
    }
    if (next !== null) {
      e.preventDefault();
      if (next !== value) onChange(next);
    }
  };

  return (
    <div
      ref={trackRef}
      class={`bar-slider ${accent === "nominal" ? "accent-nominal" : ""} ${dragging ? "dragging" : ""}`}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      title="Drag to adjust, double-click to reset"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onKeyDown={handleKeyDown}
      onDblClick={() => onChange(defaultValue)}
    >
      <div class="bar-slider-fill" style={{ width: `${pct.toFixed(1)}%` }} aria-hidden="true" />
      <span class="bar-slider-label">{label}</span>
      <span class="bar-slider-value mono">{valueText}</span>
    </div>
  );
}
