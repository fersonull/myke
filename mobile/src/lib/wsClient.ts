import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

interface MykeWsNativePlugin {
  connect(options: { url: string }): Promise<{ gen?: number }>;
  disconnect(): Promise<void>;
  sendText(options: { data: string }): Promise<void>;
  sendBinary(options: { base64: string }): Promise<void>;
  addListener(
    eventName: "wsOpen",
    listenerFunc: (event?: { gen?: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "wsMessage",
    listenerFunc: (event: { gen?: number; data: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "wsClose",
    listenerFunc: (event: { gen?: number; code?: number; reason?: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "wsError",
    listenerFunc: (event: { gen?: number; message: string }) => void
  ): Promise<PluginListenerHandle>;
}

const MykeWs = registerPlugin<MykeWsNativePlugin>("MykeWs");

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export interface WsCallbacks {
  onOpen: () => void;
  onMessage: (data: string) => void;
  onClose: () => void;
  onError: (message: string) => void;
}

export class MykeWsClient {
  private readonly native = Capacitor.isNativePlatform();
  private ws: WebSocket | null = null;
  private open = false;
  private activeGen: number | null = null;
  private handles: PluginListenerHandle[] = [];
  private callbacks: WsCallbacks;

  constructor(callbacks: WsCallbacks) {
    this.callbacks = callbacks;
  }

  private matchesGen(eventGen?: number): boolean {
    if (eventGen === undefined || this.activeGen === null) return true;
    return eventGen === this.activeGen;
  }

  isOpen(): boolean {
    if (this.native) return this.open;
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(url: string): Promise<void> {
    await this.disconnect();

    if (this.native) {
      this.activeGen = null;
      this.handles = await Promise.all([
        MykeWs.addListener("wsOpen", (e) => {
          if (!this.matchesGen(e?.gen)) return;
          this.open = true;
          this.callbacks.onOpen();
        }),
        MykeWs.addListener("wsMessage", (e) => {
          if (!this.matchesGen(e?.gen)) return;
          if (!this.open) {
            this.open = true;
          }
          if (typeof e.data === "string") {
            this.callbacks.onMessage(e.data);
          }
        }),
        MykeWs.addListener("wsClose", (e) => {
          if (!this.matchesGen(e?.gen)) return;
          this.open = false;
          this.callbacks.onClose();
        }),
        MykeWs.addListener("wsError", (e) => {
          if (!this.matchesGen(e?.gen)) return;
          this.open = false;
          this.callbacks.onError(e.message || "WebSocket error");
        }),
      ]);
      const res = await MykeWs.connect({ url });
      if (typeof res?.gen === "number") {
        this.activeGen = res.gen;
      }
      return;
    }

    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.open = true;
      this.callbacks.onOpen();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || typeof e.data !== "string") return;
      this.callbacks.onMessage(e.data);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.callbacks.onError("WebSocket connection error");
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.open = false;
      this.ws = null;
      this.callbacks.onClose();
    };
  }

  sendText(data: string): void {
    // On native, Java's activeSocket is the single source of truth — never drop controls on a stale JS flag
    if (this.native) {
      void MykeWs.sendText({ data }).catch(() => {});
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    }
  }

  sendBinary(buffer: ArrayBuffer): void {
    if (!this.isOpen()) return;
    if (this.native) {
      void MykeWs.sendBinary({ base64: arrayBufferToBase64(buffer) }).catch(() => {});
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(buffer);
    }
  }

  async disconnect(): Promise<void> {
    this.open = false;
    this.activeGen = null;
    if (this.native) {
      const old = this.handles;
      this.handles = [];
      for (const h of old) {
        try {
          await h.remove();
        } catch {
          // ignore
        }
      }
      try {
        await MykeWs.disconnect();
      } catch {
        // ignore
      }
    } else if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }
}
