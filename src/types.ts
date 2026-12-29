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

export type OverlayPosition = "bottom-center" | "top-center";

export interface OverlayConfig {
  hotkey: string;
  position: string;
}

export interface StartupConfig {
  launchAtStartup: boolean;
  startHidden: boolean;
}

export interface OverlayToggledEvent {
  visible: boolean;
  muted: boolean;
}

export type PopoverTab = "qr" | "settings" | null;

export type ToastTone = "nominal" | "live" | "neutral";

export interface PhoneActionEvent {
  label: string;
  tone?: ToastTone;
}
