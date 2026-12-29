interface BrandLogoProps {
  size?: number;
  live?: boolean;
  connected?: boolean;
  class?: string;
}

export function BrandLogo({
  size = 15.5,
  live = false,
  connected = false,
  class: className,
}: BrandLogoProps) {
  const stateClass = live ? "is-live" : connected ? "is-connected" : "is-idle";

  return (
    <span
      class={`brand-wordmark ${stateClass} ${className ?? ""}`}
      style={{ fontSize: `${size}px` }}
      aria-label="myke"
    >
      <span class="brand-wordmark-text">myke</span>
      <span class="brand-wordmark-dot" aria-hidden="true">.</span>
    </span>
  );
}
