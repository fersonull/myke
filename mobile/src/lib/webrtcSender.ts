import type { MicCaptureOpts } from "./audioCapture";

function mungeOpusFmtp(sdp: string): string {
  const lines = sdp.split("\r\n");
  let opusPt: string | null = null;
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (m) {
      opusPt = m[1];
      break;
    }
  }
  if (!opusPt) return sdp;

  const extra = "maxaveragebitrate=64000;usedtx=0;useinbandfec=1";
  let foundFmtp = false;
  const out = lines.map((line) => {
    if (line.startsWith(`a=fmtp:${opusPt} `)) {
      foundFmtp = true;
      let updated = line;
      for (const kv of extra.split(";")) {
        const [k, v] = kv.split("=");
        const re = new RegExp(`(^|[;\\s])${k}=[^;\\s]+`, "i");
        if (re.test(updated)) {
          updated = updated.replace(re, `$1${k}=${v}`);
        } else {
          updated = `${updated};${k}=${v}`;
        }
      }
      return updated;
    }
    return line;
  });

  if (!foundFmtp) {
    const idx = out.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
    if (idx >= 0) {
      out.splice(idx + 1, 0, `a=fmtp:${opusPt} ${extra}`);
    }
  }
  return out.join("\r\n");
}

export interface WebRtcCallbacks {
  onOffer: (sdp: string) => void;
  onRms: (rms: number) => void;
  onConnected: () => void;
  onFailed: (reason: string) => void;
}

export class WebRtcSender {
  private pc: RTCPeerConnection | null = null;
  private stream: MediaStream | null = null;
  private audioTrack: MediaStreamTrack | null = null;
  private analyserCtx: AudioContext | null = null;
  private rmsRaf = 0;
  private connectTimer: number | null = null;
  private connected = false;
  private failed = false;
  private stopped = false;

  async start(
    opts: MicCaptureOpts,
    initialMuted: boolean,
    callbacks: WebRtcCallbacks
  ): Promise<void> {
    await this.stop();
    this.stopped = false;
    this.connected = false;
    this.failed = false;

    if (typeof RTCPeerConnection === "undefined") {
      throw new Error("RTCPeerConnection unavailable");
    }

    const audioConstraints: MediaTrackConstraints = {
      channelCount: 1,
      sampleRate: { ideal: 48000 },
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
    if (this.stopped) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    const track = stream.getAudioTracks()[0] || null;
    this.audioTrack = track;
    if (track) {
      track.enabled = !initialMuted;
    }

    // Lightweight AnalyserNode for 60fps acoustic ring amplitude (no AudioWorklet / no Base64)
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      this.analyserCtx = ctx;
      void ctx.resume().catch(() => {});
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const timeBuf = new Float32Array(analyser.fftSize);
      const tickRms = () => {
        if (this.stopped) return;
        analyser.getFloatTimeDomainData(timeBuf);
        let sum = 0;
        for (let i = 0; i < timeBuf.length; i++) {
          const s = timeBuf[i];
          sum += s * s;
        }
        callbacks.onRms(Math.sqrt(sum / timeBuf.length));
        this.rmsRaf = requestAnimationFrame(tickRms);
      };
      this.rmsRaf = requestAnimationFrame(tickRms);
    } catch {
      // ring animation still runs idle if analyser unavailable
    }

    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    if (track) {
      pc.addTrack(track, stream);
    }

    const notifyConnected = () => {
      if (this.stopped || this.connected || this.failed) return;
      this.connected = true;
      if (this.connectTimer !== null) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      callbacks.onConnected();
    };

    const notifyFailed = (reason: string) => {
      if (this.stopped || this.failed) return;
      this.failed = true;
      if (this.connectTimer !== null) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      callbacks.onFailed(reason);
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === "connected") {
        notifyConnected();
      } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        notifyFailed(`WebRTC ${pc.connectionState}`);
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        notifyConnected();
      } else if (pc.iceConnectionState === "failed") {
        notifyFailed("WebRTC ICE failed");
      }
    };

    const rawOffer = await pc.createOffer({ offerToReceiveAudio: false });
    const offer: RTCSessionDescriptionInit = {
      type: "offer",
      sdp: rawOffer.sdp ? mungeOpusFmtp(rawOffer.sdp) : rawOffer.sdp,
    };
    await pc.setLocalDescription(offer);

    // Wait for local LAN ICE candidates (with 1200ms safety timeout)
    await new Promise<void>((resolve) => {
      if (pc.iceGatheringState === "complete") {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", onChange);
        resolve();
      };
      const onChange = () => {
        if (pc.iceGatheringState === "complete") finish();
      };
      const timer = window.setTimeout(finish, 1200);
      pc.addEventListener("icegatheringstatechange", onChange);
    });

    if (this.stopped || this.pc !== pc) return;
    const localSdp = pc.localDescription?.sdp;
    if (!localSdp) {
      throw new Error("Empty local SDP offer");
    }

    // 4000ms timeout to fall back cleanly to WS PCM (e.g. USB adb reverse TCP-only)
    this.connectTimer = window.setTimeout(() => {
      if (!this.connected) {
        notifyFailed("WebRTC UDP timeout");
      }
    }, 4000);

    callbacks.onOffer(localSdp);
  }

  async handleAnswer(sdp: string): Promise<void> {
    if (!this.pc || this.stopped) return;
    await this.pc.setRemoteDescription({ type: "answer", sdp });
  }

  setMuted(muted: boolean): void {
    if (this.audioTrack) {
      this.audioTrack.enabled = !muted;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.rmsRaf) {
      cancelAnimationFrame(this.rmsRaf);
      this.rmsRaf = 0;
    }
    if (this.pc) {
      const old = this.pc;
      this.pc = null;
      old.onconnectionstatechange = null;
      old.oniceconnectionstatechange = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.audioTrack = null;
    if (this.analyserCtx) {
      try {
        await this.analyserCtx.close();
      } catch {
        // ignore
      }
      this.analyserCtx = null;
    }
  }
}
