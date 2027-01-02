import { useCallback, useEffect, useRef, useState } from "react";
import jsQR from "jsqr";
import { Camera, CameraOff, RefreshCw, Keyboard } from "lucide-react";

interface QrScannerProps {
  onScan: (decodedText: string) => void;
  onManualFallback?: () => void;
  busy?: boolean;
  labels?: {
    start?: string;
    stop?: string;
    starting?: string;
    scanning?: string;
    retry?: string;
    manualFallback?: string;
    httpsWarning?: string;
    unsupported?: string;
    denied?: string;
    unavailable?: string;
    hint?: string;
  };
}

type ScannerState = "idle" | "starting" | "scanning" | "detected" | "error";

export function QrScanner({
  onScan,
  onManualFallback,
  busy = false,
  labels = {},
}: QrScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const hasScannedRef = useRef(false);
  const mountedRef = useRef(true);

  const [state, setState] = useState<ScannerState>("idle");
  const [errorMessage, setErrorMessage] = useState("");

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const startScanning = useCallback(async () => {
    setErrorMessage("");
    hasScannedRef.current = false;

    const isSecure =
      typeof window !== "undefined" &&
      (window.isSecureContext ||
        window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1");

    if (!isSecure) {
      setState("error");
      setErrorMessage(
        labels.httpsWarning ||
          "Camera scanning requires a secure HTTPS connection. Please use manual voucher login below.",
      );
      return;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      setState("error");
      setErrorMessage(
        labels.unsupported ||
          "Camera access is not supported on this browser. Please use manual voucher login below.",
      );
      return;
    }

    stopCamera();
    setState("starting");

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });

      if (!mountedRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }

      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        stopCamera();
        setState("error");
        setErrorMessage(labels.unavailable || "Camera preview could not be initialized.");
        return;
      }

      video.srcObject = stream;
      video.setAttribute("playsinline", "true");
      await video.play();
      setState("scanning");

      const scanFrame = () => {
        if (!mountedRef.current || hasScannedRef.current || !videoRef.current || !canvasRef.current) {
          return;
        }
        const vid = videoRef.current;
        if (vid.readyState >= vid.HAVE_ENOUGH_DATA && vid.videoWidth > 0 && vid.videoHeight > 0) {
          const canvas = canvasRef.current;
          const maxDim = 640;
          const scale = Math.min(1, maxDim / Math.max(vid.videoWidth, vid.videoHeight));
          const w = Math.floor(vid.videoWidth * scale);
          const h = Math.floor(vid.videoHeight * scale);
          if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
          }
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(vid, 0, 0, w, h);
            const imageData = ctx.getImageData(0, 0, w, h);
            const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
              inversionAttempts: "attemptBoth",
            });
            if (decoded?.data && decoded.data.trim().length > 0) {
              hasScannedRef.current = true;
              stopCamera();
              setState("detected");
              onScan(decoded.data.trim());
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(scanFrame);
      };

      rafRef.current = requestAnimationFrame(scanFrame);
    } catch (error) {
      stopCamera();
      if (!mountedRef.current) return;
      setState("error");
      const errName = error instanceof DOMException ? error.name : "";
      if (errName === "NotAllowedError" || errName === "PermissionDeniedError") {
        setErrorMessage(
          labels.denied ||
            "Camera permission was denied. Allow camera access in your browser settings or sign in with your username and password.",
        );
      } else if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
        setErrorMessage(
          labels.unavailable ||
            "No camera was found on this device. Please sign in manually using your username and password.",
        );
      } else {
        setErrorMessage(
          labels.unavailable ||
            "Unable to start the camera. Close other apps using the camera or sign in with your username and password.",
        );
      }
    }
  }, [labels, onScan, stopCamera]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
    };
  }, [stopCamera]);

  return (
    <div className="xl-qr-scanner">
      <div className="xl-qr-viewport" aria-live="polite">
        <video
          ref={videoRef}
          className={`xl-qr-video ${state === "scanning" ? "is-active" : ""}`}
          muted
          playsInline
        />
        <canvas ref={canvasRef} className="xl-qr-canvas" aria-hidden="true" />

        {state === "scanning" ? (
          <div className="xl-qr-reticle" aria-hidden="true">
            <span className="xl-qr-corner xl-qr-corner--tl" />
            <span className="xl-qr-corner xl-qr-corner--tr" />
            <span className="xl-qr-corner xl-qr-corner--bl" />
            <span className="xl-qr-corner xl-qr-corner--br" />
            <span className="xl-qr-scanline" />
          </div>
        ) : (
          <div className="xl-qr-placeholder">
            {state === "starting" ? (
              <>
                <RefreshCw size={28} className="xl-qr-spin" aria-hidden="true" />
                <p>{labels.starting || "Opening rear camera…"}</p>
              </>
            ) : state === "detected" ? (
              <>
                <Camera size={28} aria-hidden="true" />
                <p>{busy ? "Validating QR code…" : "QR code detected — camera stopped."}</p>
              </>
            ) : state === "error" ? (
              <>
                <CameraOff size={28} aria-hidden="true" />
                <p>{errorMessage}</p>
              </>
            ) : (
              <>
                <Camera size={28} aria-hidden="true" />
                <p>
                  {labels.hint ||
                    "Point your rear camera at an XLINK voucher QR code to connect automatically."}
                </p>
              </>
            )}
          </div>
        )}
      </div>

      <div className="xl-qr-controls">
        {state === "scanning" || state === "starting" ? (
          <button
            type="button"
            className="xl-qr-btn xl-qr-btn--secondary"
            onClick={() => {
              stopCamera();
              setState("idle");
            }}
          >
            <CameraOff size={16} aria-hidden="true" />
            {labels.stop || "Stop camera"}
          </button>
        ) : (
          <button
            type="button"
            className="xl-qr-btn xl-qr-btn--primary"
            disabled={busy}
            onClick={() => void startScanning()}
          >
            <Camera size={16} aria-hidden="true" />
            {state === "error" || state === "detected"
              ? labels.retry || "Scan again"
              : labels.start || "Start camera scan"}
          </button>
        )}

        {onManualFallback ? (
          <button
            type="button"
            className="xl-qr-btn xl-qr-btn--ghost"
            onClick={() => {
              stopCamera();
              onManualFallback();
            }}
          >
            <Keyboard size={16} aria-hidden="true" />
            {labels.manualFallback || "Use manual login instead"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
