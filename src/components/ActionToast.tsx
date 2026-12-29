import type { ToastTone } from "../types";

export interface ActionToastState {
  id: number;
  label: string;
  tone: ToastTone;
  visible: boolean;
}

interface ActionToastProps {
  toast: ActionToastState | null;
  placement: "above" | "below" | "vertical";
  verticalSide?: "left" | "right";
}

export function ActionToast({ toast, placement, verticalSide }: ActionToastProps) {
  const sideClass = placement === "vertical" ? ` side-${verticalSide ?? "left"}` : "";
  return (
    <div
      class={`toast-slot toast-${placement}${sideClass}`}
      aria-live="polite"
      aria-atomic="true"
    >
      {toast && (
        <div
          class={`action-toast tone-${toast.tone}`}
          data-open={toast.visible ? "true" : "false"}
        >
          <span class={`toast-dot tone-${toast.tone}`} aria-hidden="true" />
          <span class="toast-label">{toast.label}</span>
        </div>
      )}
    </div>
  );
}
