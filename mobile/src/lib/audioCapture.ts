export interface MicCaptureOpts {
  aec: boolean;
  agc: boolean;
  browserNs: boolean;
  deviceId?: string;
}

const TARGET_RATE = 48000;
const FRAME_SIZE = 960;

export class AudioCapture {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;

  async start(
    opts: MicCaptureOpts,
    onFrame: (pcm: ArrayBuffer, rms: number) => void
  ): Promise<number> {
    await this.stop();

    const audioConstraints: MediaTrackConstraints = {
      channelCount: 1,
      sampleRate: { ideal: TARGET_RATE },
      echoCancellation: opts.aec,
      autoGainControl: opts.agc,
      noiseSuppression: opts.browserNs,
    };
    if (opts.deviceId) {
      audioConstraints.deviceId = { exact: opts.deviceId };
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });
    this.stream = stream;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

    let ctx: AudioContext;
    try {
      ctx = new AudioCtx({ sampleRate: TARGET_RATE });
    } catch {
      ctx = new AudioCtx();
    }
    this.audioCtx = ctx;
    await ctx.resume();

    const source = ctx.createMediaStreamSource(stream);
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;

    // Load static worklet module from real https://localhost origin (never blob: on Android WebView)
    let workletLoaded = false;
    if (ctx.audioWorklet) {
      try {
        await ctx.audioWorklet.addModule("/pcm-sender.worklet.js");
        const workletNode = new AudioWorkletNode(ctx, "pcm-sender");
        this.workletNode = workletNode;
        workletNode.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
          onFrame(e.data.pcm, e.data.rms);
        };
        source.connect(workletNode);
        workletNode.connect(zeroGain);
        zeroGain.connect(ctx.destination);
        workletLoaded = true;
      } catch {
        workletLoaded = false;
      }
    }

    // Rock-solid ScriptProcessorNode fallback if AudioWorklet is blocked/unavailable
    if (!workletLoaded) {
      const scriptNode = ctx.createScriptProcessor(1024, 1, 1);
      this.scriptNode = scriptNode;

      const inRate = ctx.sampleRate || TARGET_RATE;
      const ratio = inRate / TARGET_RATE;
      const buf = new Float32Array(FRAME_SIZE);
      let idx = 0;
      let phase = 0;
      let prevSample = 0;
      let hasPrev = false;

      const emit = () => {
        const pcm = new Int16Array(FRAME_SIZE);
        let sum = 0;
        for (let j = 0; j < FRAME_SIZE; j++) {
          const s = Math.max(-1, Math.min(1, buf[j]));
          sum += s * s;
          pcm[j] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        }
        onFrame(pcm.buffer, Math.sqrt(sum / FRAME_SIZE));
        idx = 0;
      };

      scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
        const ch = ev.inputBuffer.getChannelData(0);
        const len = ch.length;
        if (len === 0) return;

        if (inRate === TARGET_RATE) {
          for (let i = 0; i < len; i++) {
            buf[idx++] = ch[i];
            if (idx >= FRAME_SIZE) emit();
          }
          return;
        }

        if (!hasPrev) {
          prevSample = ch[0];
          hasPrev = true;
        }

        while (phase < len) {
          const i0 = Math.floor(phase);
          const frac = phase - i0;
          const s0 = i0 === 0 ? prevSample : ch[i0 - 1];
          const s1 = ch[i0];
          buf[idx++] = s0 + (s1 - s0) * frac;
          if (idx >= FRAME_SIZE) emit();
          phase += ratio;
        }
        phase -= len;
        prevSample = ch[len - 1];
      };

      source.connect(scriptNode);
      scriptNode.connect(zeroGain);
      zeroGain.connect(ctx.destination);
    }

    return ctx.sampleRate || TARGET_RATE;
  }

  async stop(): Promise<void> {
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.scriptNode) {
      this.scriptNode.onaudioprocess = null;
      try {
        this.scriptNode.disconnect();
      } catch {
        // ignore
      }
      this.scriptNode = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }
  }
}
