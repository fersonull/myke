import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

interface MykeWsNativePlugin {
  connect(options: { url: string }): Promise<void>;
  disconnect(): Promise<void>;
  sendText(options: { data: string }): Promise<void>;
  sendBinary(options: { base64: string }): Promise<void>;
  addListener(
    eventName: "wsOpen",
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "wsMessage",
    listenerFunc: (event: { data: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "wsClose",
    listenerFunc: (event: { code?: number; reason?: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "wsError",
    listenerFunc: (event: { message: string }) => void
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
  private handles: PluginListenerHandle[] = [];
  private callbacks: WsCallbacks;

  constructor(callbacks: WsCallbacks) {
    this.callbacks = callbacks;
  }

  isOpen(): boolean {
    if (this.native) return this.open;
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(url: string): Promise<void> {
    await this.disconnect();

    if (this.native) {
      this.handles = await Promise.all([
        MykeWs.addListener("wsOpen", () => {
          this.open = true;
          this.callbacks.onOpen();
        }),
        MykeWs.addListener("wsMessage", (e) => {
          if (typeof e.data === "string") {
            this.callbacks.onMessage(e.data);
          }
        }),
        MykeWs.addListener("wsClose", () => {
          this.open = false;
          this.callbacks.onClose();
        }),
        MykeWs.addListener("wsError", (e) => {
          this.open = false;
          this.callbacks.onError(e.message || "WebSocket error");
        }),
      ]);
      await MykeWs.connect({ url });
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
    if (!this.isOpen()) return;
    if (this.native) {
      void MykeWs.sendText({ data }).catch(() => {});
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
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
