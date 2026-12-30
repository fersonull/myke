export interface DspSettings {
  gainDb: number;
  hpfHz: number;
  denoiseEnabled: boolean;
  denoiseMix: number;
  gateEnabled: boolean;
  gateThresholdDb: number;
  limiterEnabled: boolean;
  bufferMs: number;
  muted: boolean;
  monitorEnabled: boolean;
  eqWarmthDb: number;
  eqClarityDb: number;
  eqAirDb: number;
  preset: string;
}

export interface PhoneStatus {
  connected: boolean;
  ip: string | null;
  rttMs: number;
  phoneMuted: boolean;
  aec: boolean;
  agc: boolean;
  browserNs: boolean;
  clientVersion?: string | null;
  desktopVersion?: string | null;
  versionMismatch?: boolean;
}

export interface NetworkInterface {
  name: string;
  ip: string;
}

export interface PairingInfo {
  url: string;
  ip: string;
  port: number;
  token: string;
  qrSvg: string;
  interfaces: NetworkInterface[];
}

export interface AudioDeviceInfo {
  name: string;
  isDefault: boolean;
  isVbCable: boolean;
}

export interface TelemetrySnapshot {
  inputRmsDb: number;
  outputRmsDb: number;
  outputPeakDb: number;
  clipping: boolean;
  gateOpen: boolean;
  vadProb: number;
  bufferMs: number;
  rttMs: number;
  droppedFrames: number;
  waveform: number[];
  connected: boolean;
}

export type OverlayPosition = "bottom-center" | "top-center" | "left-center" | "right-center";
export type OverlayOrientation = "horizontal" | "vertical";
export type HotkeyMode = "toggle" | "ptt";

export interface OverlayConfig {
  hotkey: string;
  position: string;
  hotkeyMode?: string;
  orientation?: OverlayOrientation;
  verticalSide?: "left" | "right";
}

export interface StartupConfig {
  launchAtStartup: boolean;
  startHidden: boolean;
}

export interface ModelInfo {
  id: string;
  name: string;
  sizeLabel: string;
  installed: boolean;
}

export interface AsrStatus {
  enabled: boolean;
  activeModel: string;
  ready: boolean;
  downloading: boolean;
  downloadProgress: number;
  error: string | null;
  models: ModelInfo[];
}

export interface TranscriptSegment {
  id: string;
  timestamp: string;
  text: string;
  durationMs: number;
}

export interface OverlayToggledEvent {
  visible: boolean;
  muted: boolean;
}

export type PopoverTab = "qr" | "settings" | null;

export type ToastTone = "nominal" | "live" | "warn" | "neutral";

export interface PhoneActionEvent {
  label: string;
  tone?: ToastTone;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
}
