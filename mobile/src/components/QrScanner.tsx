import { useEffect, useRef, useState } from "preact/hooks";
import jsQR from "jsqr";

export interface PairingTarget {
  host: string;
  port: number;
  token: string;
  protocol: "wss" | "ws";
}

export function parsePairingUrl(raw: string): PairingTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const withScheme = /^https?:\/\/|^wss?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const u = new URL(withScheme);
    const token = u.searchParams.get("token")?.trim() || "";
    const host = u.hostname;
    if (!host || !token) return null;
    const isPlain = u.protocol === "http:" || u.protocol === "ws:";
    const port = u.port ? Number(u.port) : isPlain ? 80 : 443;
    if (!Number.isFinite(port) || port <= 0) return null;
    return {
      host,
      port,
      token,
      protocol: isPlain ? "ws" : "wss",
    };
  } catch {
    return null;
  }
}

interface QrScannerProps {
  savedToken?: string;
  savedPort?: number;
  onScanned: (target: PairingTarget) => void;
  onClose: () => void;
}

export function QrScanner({ savedToken, savedPort, onScanned, onClose }: QrScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [camError, setCamError] = useState<string | null>(null);
  const [manualUrl, setManualUrl] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let rafId = 0;
    let stream: MediaStream | null = null;

    const scanLoop = () => {
      if (cancelled) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.readyState === video.HAVE_ENOUGH_DATA) {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (vw > 0 && vh > 0) {
          canvas.width = vw;
          canvas.height = vh;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(video, 0, 0, vw, vh);
            const img = ctx.getImageData(0, 0, vw, vh);
            const code = jsQR(img.data, vw, vh, { inversionAttempts: "dontInvert" });
            if (code && code.data) {
              const parsed = parsePairingUrl(code.data);
              if (parsed) {
                try {
                  navigator.vibrate?.(14);
                } catch {
                  // ignore
                }
                cancelled = true;
                // Explicitly release camera tracks BEFORE handing off to mic capture
                if (stream) {
                  stream.getTracks().forEach((t) => t.stop());
                  stream = null;
                }
                if (videoRef.current) {
                  videoRef.current.srcObject = null;
                }
                onScanned(parsed);
                return;
              }
            }
          }
        }
      }
      rafId = requestAnimationFrame(scanLoop);
    };

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
          rafId = requestAnimationFrame(scanLoop);
        }
      } catch (err) {
        if (!cancelled) {
          setCamError(
            err instanceof Error ? err.message : "Camera unavailable. Enter pairing URL below."
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, [onScanned]);

  const handleManualSubmit = (e: Event) => {
    e.preventDefault();
    const parsed = parsePairingUrl(manualUrl);
    if (!parsed) {
      setManualError("Enter a valid myke URL with ?token=...");
      return;
    }
    setManualError(null);
    onScanned(parsed);
  };

  const handleUsbConnect = () => {
    const fromManual = parsePairingUrl(manualUrl);
    const token = fromManual?.token || savedToken || "";
    const port = fromManual?.port || savedPort || 8443;
    if (!token) {
      setManualError("Scan desktop QR once first to save your pairing token.");
      return;
    }
    setManualError(null);
    onScanned({
      host: "127.0.0.1",
      port,
      token,
      protocol: "wss",
    });
  };

  return (
    <div class="scanner-overlay" role="dialog" aria-modal="true" aria-label="Scan desktop QR code">
      <video ref={videoRef} class="scanner-video" playsInline muted />
      <canvas ref={canvasRef} class="scanner-canvas" aria-hidden="true" />

      <div class="scanner-ui">
        <header class="scanner-header">
          <span class="scanner-title">Scan desktop QR</span>
          <button
            type="button"
            class="hdr-btn hdr-btn-icon"
            onClick={onClose}
            aria-label="Close scanner"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </header>

        <div class="scanner-center">
          <div class="scanner-reticle">
            <span class="corner tl" />
            <span class="corner tr" />
            <span class="corner bl" />
            <span class="corner br" />
            <span class="scan-line" />
          </div>
          {camError && <div class="scanner-err">{camError}</div>}
        </div>

        <form class="scanner-manual" onSubmit={handleManualSubmit}>
          <input
            type="url"
            class="scanner-input mono"
            placeholder="https://192.168.1.x:8443/?token=..."
            value={manualUrl}
            onInput={(e) => {
              setManualUrl(e.currentTarget.value);
              setManualError(null);
            }}
          />
          <button type="submit" class="scanner-connect-btn">
            Connect
          </button>
          <button
            type="button"
            class="scanner-usb-btn"
            onClick={handleUsbConnect}
          >
            Connect over USB (127.0.0.1)
          </button>
          {manualError && <div class="scanner-manual-err">{manualError}</div>}
        </form>
      </div>
    </div>
  );
}
