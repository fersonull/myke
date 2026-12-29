interface CaptionStripProps {
  text: string;
  isFinal: boolean;
  placement: "above" | "below";
}

export function CaptionStrip({ text, isFinal, placement }: CaptionStripProps) {
  if (!text) return null;

  return (
    <div
      class={`caption-slot caption-${placement}`}
      aria-live="polite"
      aria-atomic="true"
    >
      <div class={`caption-pill ${isFinal ? "final" : "interim"}`}>
        <span class="caption-dot" aria-hidden="true" />
        <span class="caption-text">{text}</span>
      </div>
    </div>
  );
}
