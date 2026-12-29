export interface MicCaptureOpts {
  aec: boolean;
  agc: boolean;
  browserNs: boolean;
}

const WORKLET_CODE = `
  const TARGET_RATE = 48000;
  const FRAME_SIZE = 480;

  class PcmSender extends AudioWorkletProcessor {
    constructor() {
      super();
      this.buf = new Float32Array(FRAME_SIZE);
      this.idx = 0;
      this.ratio = sampleRate / TARGET_RATE;
      this.phase = 0;
      this.prevSample = 0;
      this.hasPrev = false;
    }

    emitFrame() {
      const pcm = new Int16Array(FRAME_SIZE);
      let sum = 0;
      for (let j = 0; j < FRAME_SIZE; j++) {
        const s = Math.max(-1, Math.min(1, this.buf[j]));
        sum += s * s;
        pcm[j] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
      this.port.postMessage({ pcm: pcm.buffer, rms: Math.sqrt(sum / FRAME_SIZE) }, [pcm.buffer]);
      this.idx = 0;
    }

    process(inputs) {
      const input = inputs[0];
      if (!input || !input[0]) return true;
      const ch = input[0];
      const len = ch.length;
      if (len === 0) return true;

      if (sampleRate === TARGET_RATE) {
        for (let i = 0; i < len; i++) {
          this.buf[this.idx++] = ch[i];
          if (this.idx >= FRAME_SIZE) this.emitFrame();
        }
        return true;
      }

      if (!this.hasPrev) {
        this.prevSample = ch[0];
        this.hasPrev = true;
      }

      while (this.phase < len) {
        const i0 = Math.floor(this.phase);
        const frac = this.phase - i0;
        const s0 = i0 === 0 ? this.prevSample : ch[i0 - 1];
        const s1 = ch[i0];
        this.buf[this.idx++] = s0 + (s1 - s0) * frac;
        if (this.idx >= FRAME_SIZE) this.emitFrame();
        this.phase += this.ratio;
      }
      this.phase -= len;
      this.prevSample = ch[len - 1];
      return true;
    }
  }
  registerProcessor("pcm-sender", PcmSender);
`;

export class AudioCapture {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;

  async start(
    opts: MicCaptureOpts,
    onFrame: (pcm: ArrayBuffer, rms: number) => void
  ): Promise<number> {
    await this.stop();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: { ideal: 48000 },
        echoCancellation: opts.aec,
        autoGainControl: opts.agc,
        noiseSuppression: opts.browserNs,
      },
      video: false,
    });
    this.stream = stream;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

    let ctx: AudioContext;
    try {
      ctx = new AudioCtx({ sampleRate: 48000 });
    } catch {
      ctx = new AudioCtx();
    }
    this.audioCtx = ctx;
    await ctx.resume();

    const source = ctx.createMediaStreamSource(stream);
    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    const workletNode = new AudioWorkletNode(ctx, "pcm-sender");
    this.workletNode = workletNode;
    workletNode.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
      onFrame(e.data.pcm, e.data.rms);
    };

    // Silent GainNode keepalive so Android WebView never suspends process()
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;
    source.connect(workletNode);
    workletNode.connect(zeroGain);
    zeroGain.connect(ctx.destination);

    return ctx.sampleRate || 48000;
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
