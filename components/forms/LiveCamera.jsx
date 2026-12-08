"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, ImagePlus, Loader2, RefreshCw, SwitchCamera, X } from "lucide-react";

/** True when this browser can show a live camera preview (needs HTTPS, or localhost). */
export function canUseLiveCamera() {
  return typeof window !== "undefined" && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);
}

/** Portrait shape of the saved photo, the same as the ID card frame. */
const ASPECT = 4 / 5;
const OUT_HEIGHT = 1200;

/** Plain words for each way the camera can fail to open. */
function cameraProblem(error, t) {
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return t("Camera access is blocked. Allow the camera for this site in your browser settings (tap the lock or camera icon next to the address), then try again.");
    case "NotFoundError":
    case "OverconstrainedError":
      return t("No camera was found on this device.");
    case "NotReadableError":
    case "AbortError":
      return t("The camera is being used by another app. Close it, then try again.");
    default:
      return t("The camera could not be started on this browser.");
  }
}

/**
 * A live camera in a full-screen panel: the person sees themselves (mirrored,
 * like a mirror), lines their face up in the oval, takes the picture, checks
 * it and uses it or retakes. The saved photo is not mirrored and is cropped to
 * the ID card's 4:5 portrait. If the camera can't be opened, it says why and
 * offers the phone's own camera app or the gallery instead.
 */
export default function LiveCamera({ t, onPhoto, onClose, onFallbackCamera, onFallbackGallery }) {
  const video = useRef(null);
  const stream = useRef(null);
  const shutter = useRef(null);
  const [facing, setFacing] = useState("user");
  const [canSwitch, setCanSwitch] = useState(false);
  const [state, setState] = useState("starting"); // starting | live | review | error
  const [problem, setProblem] = useState("");
  const [shot, setShot] = useState(null); // { blob, url }

  const stop = useCallback(() => {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  }, []);

  const start = useCallback(async (mode) => {
    stop();
    setState("starting");
    setProblem("");
    try {
      let s;
      try {
        s = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: mode }, width: { ideal: 1280 }, height: { ideal: 1280 } },
          audio: false,
        });
      } catch (error) {
        // Some cameras refuse the size or direction asked for: take any camera.
        if (error?.name !== "OverconstrainedError" && error?.name !== "NotFoundError") throw error;
        s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      stream.current = s;
      const v = video.current;
      if (!v) return stop();
      v.srcObject = s;
      await v.play().catch(() => {});
      // Wait for the first frame, so a picture is never black.
      if (!v.videoWidth) await new Promise((resolve) => v.addEventListener("loadedmetadata", resolve, { once: true }));
      setState("live");
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        setCanSwitch(devices.filter((d) => d.kind === "videoinput").length > 1);
      } catch {}
    } catch (error) {
      stop();
      setProblem(cameraProblem(error, t));
      setState("error");
    }
  }, [stop, t]);

  useEffect(() => {
    start(facing);
    return stop;
  }, [facing, start, stop]);

  // The page behind does not scroll while the camera is open; Escape closes it.
  useEffect(() => {
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => { document.body.style.overflow = overflow; window.removeEventListener("keydown", onKey); };
  }, [onClose]);

  useEffect(() => { if (state === "live") shutter.current?.focus(); }, [state]);
  useEffect(() => () => { if (shot) URL.revokeObjectURL(shot.url); }, [shot]);

  function capture() {
    const v = video.current;
    if (!v?.videoWidth) return;
    // The centre 4:5 portrait of the frame.
    const vw = v.videoWidth, vh = v.videoHeight;
    let sw = vw, sh = vw / ASPECT;
    if (sh > vh) { sh = vh; sw = vh * ASPECT; }
    const sx = (vw - sw) / 2, sy = (vh - sh) / 2;
    const outH = Math.min(OUT_HEIGHT, Math.round(sh));
    const outW = Math.round(outH * ASPECT);
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    canvas.getContext("2d").drawImage(v, sx, sy, sw, sh, 0, 0, outW, outH);
    canvas.toBlob((blob) => {
      if (!blob) { setProblem(t("The picture could not be taken. Try again.")); return; }
      setShot({ blob, url: URL.createObjectURL(blob) });
      setState("review");
    }, "image/jpeg", 0.9);
  }

  function use() {
    if (!shot) return;
    const file = new File([shot.blob], `photo-${Date.now()}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
    stop();
    onPhoto(file);
  }

  const mirrored = facing === "user";

  return (
    <div role="dialog" aria-modal="true" aria-label={t("Take a photo")} className="fixed inset-0 z-[200] flex items-center justify-center bg-black/90 sm:p-6">
      <div className="relative flex h-full w-full flex-col bg-black sm:h-auto sm:max-h-[92vh] sm:max-w-md sm:overflow-hidden sm:rounded-3xl">
        <div className="flex items-center justify-between px-4 py-3 text-white">
          <p className="text-[15px] font-semibold">
            {state === "review" ? t("Is your face clear?") : state === "error" ? t("Camera not available") : t("Line your face up in the oval")}
          </p>
          <button type="button" onClick={onClose} aria-label={t("Close the camera")} className="grid size-10 place-items-center rounded-full bg-white/10 hover:bg-white/20">
            <X aria-hidden className="size-5" />
          </button>
        </div>

        {/* The picture: always the ID card's 4:5 portrait. */}
        <div className="relative mx-auto aspect-[4/5] w-full max-w-md flex-shrink overflow-hidden bg-neutral-900 max-sm:my-auto">
          <video
            ref={video}
            playsInline
            muted
            autoPlay
            aria-hidden
            className={`absolute inset-0 size-full object-cover ${mirrored ? "-scale-x-100" : ""} ${state === "review" ? "invisible" : ""}`}
          />
          {state === "review" && shot && (
            <img src={shot.url} alt={t("Your photo")} className="absolute inset-0 size-full object-cover" />
          )}
          {state === "live" && (
            <div aria-hidden className="pointer-events-none absolute inset-0">
              {/* Darkens all but the oval where the face goes. */}
              <div className="absolute left-1/2 top-[44%] h-[62%] w-[66%] -translate-x-1/2 -translate-y-1/2 rounded-[50%] shadow-[0_0_0_9999px_rgb(0_0_0/0.45)] ring-2 ring-white/85" />
            </div>
          )}
          {state === "starting" && (
            <div className="absolute inset-0 grid place-items-center text-white/80">
              <span className="flex items-center gap-2 text-[14px]"><Loader2 aria-hidden className="size-5 animate-spin" /> {t("Starting the camera…")}</span>
            </div>
          )}
          {state === "error" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center text-white">
              <span className="grid size-14 place-items-center rounded-full bg-white/10"><Camera aria-hidden className="size-7" /></span>
              <p role="alert" className="text-[15px] leading-relaxed">{problem}</p>
              <div className="flex w-full flex-col gap-2.5">
                <button type="button" className="btn bg-white text-ink hover:bg-white/90" onClick={() => start(facing)}>
                  <RefreshCw aria-hidden className="size-5" /> {t("Try the camera again")}
                </button>
                {onFallbackCamera && (
                  <button type="button" className="btn border border-white/40 text-white hover:bg-white/10" onClick={onFallbackCamera}>
                    <Camera aria-hidden className="size-5" /> {t("Use the phone's camera app")}
                  </button>
                )}
                <button type="button" className="btn border border-white/40 text-white hover:bg-white/10" onClick={onFallbackGallery}>
                  <ImagePlus aria-hidden className="size-5" /> {t("Choose from gallery")}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex min-h-28 items-center justify-center gap-6 px-4 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {state === "review" ? (
            <>
              <button type="button" className="btn border border-white/40 text-white hover:bg-white/10" onClick={() => { setShot(null); setState("live"); }}>
                <RefreshCw aria-hidden className="size-5" /> {t("Retake")}
              </button>
              <button type="button" autoFocus className="btn btn-primary" onClick={use}>
                <Check aria-hidden className="size-5" strokeWidth={3} /> {t("Use this photo")}
              </button>
            </>
          ) : state !== "error" && (
            <>
              <span className="size-12" aria-hidden />
              <button
                ref={shutter}
                type="button"
                onClick={capture}
                disabled={state !== "live"}
                aria-label={t("Take the picture")}
                className="grid size-[4.5rem] place-items-center rounded-full bg-white ring-4 ring-white/30 transition-transform active:scale-95 disabled:opacity-40"
              >
                <span className="size-[3.6rem] rounded-full border-2 border-black/15 bg-white" />
              </button>
              {canSwitch ? (
                <button type="button" onClick={() => setFacing((f) => (f === "user" ? "environment" : "user"))} aria-label={t("Switch camera")} className="grid size-12 place-items-center rounded-full bg-white/10 text-white hover:bg-white/20">
                  <SwitchCamera aria-hidden className="size-6" />
                </button>
              ) : <span className="size-12" aria-hidden />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
