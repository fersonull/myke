import type { TelemetrySnapshot } from "../types";

const DEFAULT_TELEMETRY: TelemetrySnapshot = {
  inputRmsDb: -96,
  outputRmsDb: -96,
  outputPeakDb: -96,
  clipping: false,
  gateOpen: false,
  vadProb: 0,
  bufferMs: 0,
  rttMs: 0,
  droppedFrames: 0,
  waveform: new Array(48).fill(0),
  connected: false,
};

let current: TelemetrySnapshot = DEFAULT_TELEMETRY;
const gateListeners = new Set<(open: boolean) => void>();
const dbListeners = new Set<(db: number) => void>();

export function getTelemetry(): TelemetrySnapshot {
  return current;
}

export function publishTelemetry(next: TelemetrySnapshot): void {
  const prevGate = current.gateOpen;
  current = next;

  if (next.gateOpen !== prevGate) {
    gateListeners.forEach((fn) => fn(next.gateOpen));
  }

  dbListeners.forEach((fn) => fn(next.outputRmsDb));
}

export function subscribeGateOpen(listener: (open: boolean) => void): () => void {
  gateListeners.add(listener);
  return () => {
    gateListeners.delete(listener);
  };
}

export function subscribeOutputDb(listener: (db: number) => void): () => void {
  dbListeners.add(listener);
  return () => {
    dbListeners.delete(listener);
  };
}
