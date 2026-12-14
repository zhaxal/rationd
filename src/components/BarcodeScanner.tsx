"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Loader2 } from "lucide-react";
import { Dialog } from "./Dialog";

/*
 * Cross-browser barcode scanner:
 * - Uses native `BarcodeDetector` when present (Chrome, Android, Edge).
 * - Polyfills with self-hosted WASM ZXing (`barcode-detector/pure` + `/wasm/zxing_reader.wasm`)
 *   so iOS Safari, macOS Safari, and Firefox never hit external CDNs or CSP blocks.
 * - Handles PWA backgrounding cleanly (releases camera on background, restarts on wake).
 * - Supports photo selection / capture & manual digit fallback.
 */

type DetectedBarcode = { rawValue?: string };
type DetectorInstance = {
  detect(source: CanvasImageSource | ImageBitmap): Promise<DetectedBarcode[]>;
};

// Strictly numeric retail food barcode formats matching backend validation (/^\d{6,14}$/).
const FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e", "itf"] as const;
const RETAIL_BARCODE_RE = /^\d{6,14}$/;

let cachedDetector: DetectorInstance | null = null;
let wasmPrepared = false;

async function getBarcodeDetector(): Promise<DetectorInstance> {
  if (cachedDetector) return cachedDetector;

  const g =
    typeof window !== "undefined"
      ? (window as unknown as {
          BarcodeDetector?: new (opts?: { formats?: readonly string[] | string[] }) => DetectorInstance;
        })
      : null;

  if (g?.BarcodeDetector) {
    try {
      cachedDetector = new g.BarcodeDetector({ formats: [...FORMATS] });
      return cachedDetector;
    } catch {
      // Fallback to pure polyfill if native constructor rejects formats
    }
  }

  const pure = await import("barcode-detector/pure");
  if (!wasmPrepared && typeof pure.prepareZXingModule === "function") {
    wasmPrepared = true;
    pure.prepareZXingModule({
      overrides: {
        locateFile: (file: string, prefix: string) =>
          file.endsWith(".wasm") ? "/wasm/zxing_reader.wasm" : `${prefix}${file}`,
      },
      fireImmediately: true,
    });
  }
  cachedDetector = new pure.BarcodeDetector({
    formats: [...FORMATS],
  }) as unknown as DetectorInstance;
  return cachedDetector;
}

export function isBarcodeScanningSupported(): boolean {
  return typeof window !== "undefined";
}

function findValidBarcode(results: DetectedBarcode[]): string | undefined {
  for (const item of results) {
    const clean = item.rawValue?.replace(/[\s-]+/g, "").trim();
    if (clean && RETAIL_BARCODE_RE.test(clean)) {
      return clean;
    }
  }
  return undefined;
}

export default function BarcodeScanner({
  onDetected,
  onClose,
}: {
  onDetected: (barcode: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onDetectedRef = useRef(onDetected);
  const mountedRef = useRef(true);

  useEffect(() => {
    onDetectedRef.current = onDetected;
  }, [onDetected]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [analyzingPhoto, setAnalyzingPhoto] = useState(false);
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);
  const [manualCode, setManualCode] = useState("");
  const [cameraEpoch, setCameraEpoch] = useState(0);

  const stop = useCallback(() => {
    const stream = streamRef.current;
    if (stream) {
      stream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    }
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setScanning(false);
  }, []);

  // Restart camera automatically on visibility wake (iOS/Android stops camera tracks when backgrounded)
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        stop();
      } else if (document.visibilityState === "visible" && mountedRef.current) {
        setCameraError(null);
        setCameraEpoch((n) => n + 1);
      }
    };
    const onPageHide = () => stop();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [stop]);

  // Camera lifecycle effect
  useEffect(() => {
    let cancelled = false;
    let raf = 0;

    async function waitForVideoReady(video: HTMLVideoElement): Promise<void> {
      if (video.readyState >= 2) return;
      await Promise.race([
        new Promise<void>((resolve) => {
          const onReady = () => {
            video.removeEventListener("loadeddata", onReady);
            video.removeEventListener("canplay", onReady);
            resolve();
          };
          video.addEventListener("loadeddata", onReady);
          video.addEventListener("canplay", onReady);
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
    }

    (async () => {
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        setCameraError(
          "Live camera stream is unavailable. Select or take a photo or enter the barcode digits below.",
        );
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }

      let localStream: MediaStream | null = null;
      try {
        const detector = await getBarcodeDetector();
        if (cancelled) return;

        localStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
        });

        if (cancelled || !videoRef.current) {
          localStream.getTracks().forEach((t) => t.stop());
          return;
        }

        const video = videoRef.current;
        streamRef.current = localStream;

        const videoTrack = localStream.getVideoTracks()[0];
        if (videoTrack) {
          videoTrack.onended = () => {
            if (!cancelled && document.visibilityState === "visible") {
              setCameraError("Camera feed paused. Tap Retry camera or select a photo below.");
              setScanning(false);
            }
          };
        }

        video.srcObject = localStream;
        await video.play();
        await waitForVideoReady(video);

        if (cancelled) return;
        setScanning(true);

        let lastCheck = 0;
        let consecutiveErrors = 0;
        const tick = async (timestamp: number) => {
          if (cancelled || !videoRef.current || !streamRef.current) return;

          if (timestamp - lastCheck > 120 && videoRef.current.readyState >= 2) {
            lastCheck = timestamp;
            try {
              const found = await detector.detect(videoRef.current);
              consecutiveErrors = 0;
              const code = findValidBarcode(found);

              if (code && !cancelled) {
                if (typeof navigator !== "undefined" && navigator.vibrate) {
                  navigator.vibrate(100);
                }
                stop();
                onDetectedRef.current(code);
                return;
              }
            } catch (err) {
              const name = (err as { name?: string } | null)?.name;
              consecutiveErrors += 1;
              if (name === "NotSupportedError" || consecutiveErrors >= 15) {
                if (!cancelled) {
                  stop();
                  setCameraError(
                    "Barcode engine unavailable in live mode. Use a photo or enter digits below.",
                  );
                }
                return;
              }
            }
          }

          raf = requestAnimationFrame(tick);
        };

        raf = requestAnimationFrame(tick);
      } catch (e) {
        if (localStream && streamRef.current !== localStream) {
          localStream.getTracks().forEach((t) => t.stop());
        } else {
          stop();
        }
        if (cancelled) return;
        const name = (e as { name?: string } | null)?.name;
        setCameraError(
          name === "NotAllowedError"
            ? "Camera permission was denied. Select a photo or enter the digits below."
            : name === "NotFoundError"
              ? "No camera found on this device. Enter the digits below."
              : "Could not start live camera feed. Select a photo or enter digits below.",
        );
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      stop();
    };
  }, [cameraEpoch, stop]);

  // Photo capture / file selection handler
  async function handlePhotoFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) {
      if (!cameraError) setCameraEpoch((n) => n + 1);
      return;
    }
    e.target.value = "";

    setFeedbackNotice(null);
    setAnalyzingPhoto(true);
    let url: string | null = null;
    let tempCanvas: HTMLCanvasElement | null = null;

    try {
      const detector = await getBarcodeDetector();
      url = URL.createObjectURL(file);
      const img = new Image();

      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Could not load selected photo"));
        img.src = url!;
      });

      let source: CanvasImageSource = img;
      const maxDim = Math.max(img.naturalWidth, img.naturalHeight);
      if (maxDim > 2048) {
        const scale = 2048 / maxDim;
        tempCanvas = document.createElement("canvas");
        tempCanvas.width = Math.round(img.naturalWidth * scale);
        tempCanvas.height = Math.round(img.naturalHeight * scale);
        const ctx = tempCanvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(img, 0, 0, tempCanvas.width, tempCanvas.height);
          source = tempCanvas;
        }
      }

      const found = await detector.detect(source);
      if (!mountedRef.current) return;

      const code = findValidBarcode(found);

      if (code) {
        if (typeof navigator !== "undefined" && navigator.vibrate) {
          navigator.vibrate(100);
        }
        stop();
        onDetectedRef.current(code);
      } else {
        setFeedbackNotice(
          "No retail barcode detected in that photo. Make sure the barcode is well-lit, centered, and sharp.",
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        setFeedbackNotice(err instanceof Error ? err.message : "Failed to analyze photo");
      }
    } finally {
      if (tempCanvas) {
        tempCanvas.width = 0;
        tempCanvas.height = 0;
      }
      if (url) URL.revokeObjectURL(url);
      if (mountedRef.current) setAnalyzingPhoto(false);
    }
  }

  // Manual digit submit handler
  function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = manualCode.replace(/[\s-]+/g, "").trim();
    if (!RETAIL_BARCODE_RE.test(cleaned)) {
      setFeedbackNotice("Please enter 6 to 14 numeric digits (e.g. 5449000000996).");
      return;
    }
    stop();
    onDetectedRef.current(cleaned);
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Scan a barcode"
      variant="fullscreen"
      bodyClassName="flex items-center justify-center p-3"
    >
      <div className="w-full max-w-sm space-y-3">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handlePhotoFile}
        />

        {!cameraError ? (
          <div>
            <div
              className="relative overflow-hidden rounded border"
              style={{ borderColor: "var(--line)", background: "var(--panel-2)" }}
            >
              <video ref={videoRef} muted playsInline autoPlay className="block w-full" />
              <div
                className="pointer-events-none absolute inset-x-6 top-1/2"
                style={{ height: 1, background: "var(--accent)" }}
                aria-hidden="true"
              />
            </div>
            <p className="mt-2 text-center text-2xs text-ink-faint">
              {scanning ? "Hold the barcode across the line" : "Starting camera preview…"}
            </p>
          </div>
        ) : (
          <div className="panel space-y-2 p-3 text-center">
            <p className="text-xs text-ink-dim">{cameraError}</p>
            <button
              type="button"
              onClick={() => {
                setCameraError(null);
                setCameraEpoch((n) => n + 1);
              }}
              className="btn btn-ghost text-2xs"
            >
              Retry camera
            </button>
          </div>
        )}

        <div className="panel space-y-2 p-2.5">
          <button
            type="button"
            onClick={() => {
              // Release active camera stream before iOS/Android opens the system photo sheet
              stop();
              fileInputRef.current?.click();
            }}
            disabled={analyzingPhoto}
            className="btn btn-ghost flex w-full items-center justify-center gap-1.5 py-1.5 text-xs"
          >
            {analyzingPhoto ? (
              <>
                <Loader2 size={14} className="animate-spin text-ink-dim" />
                <span>Scanning photo…</span>
              </>
            ) : (
              <>
                <Camera size={14} className="text-ink-dim" />
                <span>Snap photo or choose from library</span>
              </>
            )}
          </button>

          <form
            onSubmit={handleManualSubmit}
            className="flex gap-1.5 border-t pt-1"
            style={{ borderColor: "var(--line)" }}
          >
            <input
              type="text"
              inputMode="numeric"
              value={manualCode}
              onChange={(e) => setManualCode(e.target.value)}
              placeholder="Or enter barcode digits…"
              aria-label="Barcode digits"
              className="field flex-1 text-base sm:text-xs"
            />
            <button
              type="submit"
              disabled={!manualCode.trim()}
              className="btn btn-primary px-3 text-xs"
            >
              Find
            </button>
          </form>

          {feedbackNotice && (
            <p role="status" className="pt-1 text-center text-2xs font-medium text-accent">
              {feedbackNotice}
            </p>
          )}
        </div>
      </div>
    </Dialog>
  );
}
