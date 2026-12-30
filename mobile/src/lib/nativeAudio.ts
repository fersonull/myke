import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

interface MykeAudioPluginInterface {
  start(options: {
    host: string;
    udpPort: number;
    sessionId: number;
    muted: boolean;
  }): Promise<{ source: string; sampleRate: number }>;
  setMuted(options: { muted: boolean }): Promise<void>;
  stop(): Promise<void>;
  addListener(
    eventName: "audioLevel",
    listenerFunc: (event: { rms: number }) => void
  ): Promise<PluginListenerHandle>;
}

const MykeAudio = registerPlugin<MykeAudioPluginInterface>("MykeAudio");

export class NativeStudioAudio {
  private levelHandle: PluginListenerHandle | null = null;
  private running = false;

  static isSupported(): boolean {
    return Capacitor.isNativePlatform();
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(
    host: string,
    udpPort: number,
    sessionId: number,
    muted: boolean,
    onRms: (rms: number) => void
  ): Promise<{ source: string; sampleRate: number }> {
    await this.stop();
    this.levelHandle = await MykeAudio.addListener("audioLevel", (ev) => {
      onRms(typeof ev.rms === "number" ? ev.rms : 0);
    });
    try {
      const res = await MykeAudio.start({ host, udpPort, sessionId, muted });
      this.running = true;
      return res;
    } catch (err) {
      await this.levelHandle?.remove().catch(() => {});
      this.levelHandle = null;
      this.running = false;
      throw err;
    }
  }

  setMuted(muted: boolean): void {
    if (!this.running) return;
    void MykeAudio.setMuted({ muted }).catch(() => {});
  }

  async stop(): Promise<void> {
    this.running = false;
    const handle = this.levelHandle;
    this.levelHandle = null;
    if (handle) {
      await handle.remove().catch(() => {});
    }
    if (Capacitor.isNativePlatform()) {
      await MykeAudio.stop().catch(() => {});
    }
  }
}
