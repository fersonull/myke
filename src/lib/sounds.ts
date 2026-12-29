import { invoke } from "@tauri-apps/api/core";

const STORAGE_KEY = "myke.soundCues";

export type UiCueKind = "unmute" | "mute" | "connected" | "disconnected" | "tweak";

let enabled = readStoredPreference();
let lastTweakAt = 0;

function readStoredPreference(): boolean {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

export function isSoundCuesEnabled(): boolean {
  return enabled;
}

export function getSoundCuesEnabled(): boolean {
  return enabled;
}

export function setSoundCuesEnabled(next: boolean): void {
  enabled = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
    // ignore storage errors
  }
}

function triggerCue(kind: UiCueKind): void {
  if (!isSoundCuesEnabled()) return;
  void invoke("play_ui_cue", { kind }).catch(() => {});
}

export function playUnmute(): void {
  triggerCue("unmute");
}

export function playMute(): void {
  triggerCue("mute");
}

export function playConnected(): void {
  triggerCue("connected");
}

export function playDisconnected(): void {
  triggerCue("disconnected");
}

export function playTweak(): void {
  if (!isSoundCuesEnabled()) return;
  const now = performance.now();
  if (now - lastTweakAt < 120) return;
  lastTweakAt = now;
  triggerCue("tweak");
}
