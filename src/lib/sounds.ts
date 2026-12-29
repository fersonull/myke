const STORAGE_KEY = "myke.soundCues";

let audioCtx: AudioContext | null = null;
let enabled = readStoredPreference();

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

function getContext(): AudioContext | null {
  if (!enabled) return null;
  try {
    if (!audioCtx) {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  } catch {
    return null;
  }
}

function scheduleTone(
  ctx: AudioContext,
  dest: AudioNode,
  opts: {
    type: OscillatorType;
    freqStart: number;
    freqEnd?: number;
    startOffset: number;
    duration: number;
    gainPeak: number;
  }
) {
  const now = ctx.currentTime + opts.startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = opts.type;
  osc.frequency.setValueAtTime(opts.freqStart, now);
  if (opts.freqEnd !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(opts.freqEnd, now + opts.duration);
  }

  const attack = Math.min(0.005, opts.duration * 0.25);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(opts.gainPeak, now + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + opts.duration);

  osc.connect(gain);
  gain.connect(dest);

  osc.start(now);
  osc.stop(now + opts.duration + 0.008);
}

/** Bright, clean ascending 2-note chirp (523.25 Hz -> 783.99 Hz, ~75 ms). */
export function playUnmute(): void {
  const ctx = getContext();
  if (!ctx) return;

  scheduleTone(ctx, ctx.destination, {
    type: "sine",
    freqStart: 523.25,
    startOffset: 0,
    duration: 0.036,
    gainPeak: 0.09,
  });
  scheduleTone(ctx, ctx.destination, {
    type: "triangle",
    freqStart: 783.99,
    startOffset: 0.032,
    duration: 0.044,
    gainPeak: 0.075,
  });
}

/** Warm, damped descending 2-note tone (587.33 Hz -> 392.00 Hz, ~80 ms, low-pass filtered). */
export function playMute(): void {
  const ctx = getContext();
  if (!ctx) return;

  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(1100, ctx.currentTime);
  filter.connect(ctx.destination);

  scheduleTone(ctx, filter, {
    type: "triangle",
    freqStart: 587.33,
    startOffset: 0,
    duration: 0.038,
    gainPeak: 0.085,
  });
  scheduleTone(ctx, filter, {
    type: "sine",
    freqStart: 392.0,
    startOffset: 0.034,
    duration: 0.048,
    gainPeak: 0.08,
  });
}

/** Tasteful rising studio triad chime (440 -> 554.37 -> 659.25 Hz, ~160 ms). */
export function playConnected(): void {
  const ctx = getContext();
  if (!ctx) return;

  const notes = [440.0, 554.37, 659.25];
  notes.forEach((freq, idx) => {
    const startOffset = idx * 0.042;
    scheduleTone(ctx, ctx.destination, {
      type: "sine",
      freqStart: freq,
      startOffset,
      duration: 0.076,
      gainPeak: 0.075,
    });
    // Gentle octave harmonic shimmer
    scheduleTone(ctx, ctx.destination, {
      type: "triangle",
      freqStart: freq * 2,
      startOffset,
      duration: 0.055,
      gainPeak: 0.016,
    });
  });
}

/** Subtle soft descending interval (440 Hz -> 329.63 Hz, ~120 ms). */
export function playDisconnected(): void {
  const ctx = getContext();
  if (!ctx) return;

  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(1250, ctx.currentTime);
  filter.connect(ctx.destination);

  scheduleTone(ctx, filter, {
    type: "sine",
    freqStart: 440.0,
    startOffset: 0,
    duration: 0.055,
    gainPeak: 0.07,
  });
  scheduleTone(ctx, filter, {
    type: "sine",
    freqStart: 329.63,
    startOffset: 0.052,
    duration: 0.068,
    gainPeak: 0.065,
  });
}
