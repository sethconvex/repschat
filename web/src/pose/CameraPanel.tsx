// The camera form check on the web: the preview with the skeleton drawn on it, and what it sees.
// It follows the camera wish (pose:wish), which the Camera button and the coach both set, like
// the iPhone's CameraFormButton. Loaded only when the camera is turned on: onnxruntime and the
// model are big.

import { useEffect, useRef, useState } from "react";
import { useMutation } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { BONES, PoseCamera, type CameraStatus, type Skeleton } from "./camera";

/** `?posefake=<video url>` plays that video instead of the camera, for testing without one. */
function fakeSource(): string | null {
  try {
    return new URLSearchParams(location.search).get("posefake");
  } catch {
    return null;
  }
}

export default function CameraPanel({ facing, onClose }: { facing: "front" | "back"; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const report = useMutation(api.pose.report);
  const stop = useMutation(api.pose.stop);
  const recordReps = useMutation(api.reps.recordReps);
  const [status, setStatus] = useState<CameraStatus>({ state: "loading", reps: 0, fps: 0, ms: 0 });
  const [error, setError] = useState<string | null>(null);
  const fake = fakeSource();
  // The front camera's preview is mirrored like a selfie; the back camera's isn't.
  const mirrored = !fake && facing === "front";

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    let stream: MediaStream | null = null;
    let cancelled = false;
    const draw = (s: Skeleton | null) => {
      const c = overlay.current;
      if (!c) return;
      const w = v.videoWidth || 1,
        h = v.videoHeight || 1;
      if (c.width !== w || c.height !== h) Object.assign(c, { width: w, height: h });
      const g = c.getContext("2d")!;
      g.clearRect(0, 0, w, h);
      if (!s) return;
      g.lineWidth = Math.max(3, w / 160);
      g.lineCap = "round";
      g.strokeStyle = "rgba(80, 220, 160, 0.9)";
      for (const [a, b] of BONES) {
        const p = s[a],
          q = s[b];
        if (!p || !q) continue;
        g.beginPath();
        g.moveTo(p.x * w, p.y * h);
        g.lineTo(q.x * w, q.y * h);
        g.stroke();
      }
      g.fillStyle = "#fff";
      for (const p of Object.values(s)) {
        if (!p) continue;
        g.beginPath();
        g.arc(p.x * w, p.y * h, g.lineWidth * 1.2, 0, Math.PI * 2);
        g.fill();
      }
    };
    const cam = new PoseCamera(v, {
      report: (reading) => report({ reading }),
      stop: () => stop({}),
      recordReps: (a) => recordReps(a),
      onSkeleton: draw,
      onStatus: setStatus,
    });
    (async () => {
      try {
        if (fake) {
          Object.assign(v, { src: fake, loop: true, muted: true, playsInline: true });
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: facing === "front" ? "user" : "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          });
          if (cancelled) return stream.getTracks().forEach((t) => t.stop());
          v.srcObject = stream;
        }
        await v.play();
        await cam.start();
      } catch (e) {
        if (cancelled) return;
        const name = e instanceof DOMException ? e.name : "";
        setError(
          name === "NotAllowedError"
            ? "The browser blocked the camera. Allow it in the address bar and try again."
            : name === "NotFoundError"
              ? "No camera found."
              : `Couldn't start the camera: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    })();
    return () => {
      cancelled = true;
      void cam.stop();
      stream?.getTracks().forEach((t) => t.stop());
      v.srcObject = null;
    };
  }, [facing, fake]);

  const label =
    status.state === "loading"
      ? `Loading the pose model${status.progress !== undefined ? ` ${Math.round(status.progress * 100)}%` : "…"}`
      : status.state === "seeing"
        ? status.reps
          ? `Seeing you · ${status.reps} reps`
          : "Seeing you"
        : status.lostFor !== undefined
          ? `Lost you ${Math.round(status.lostFor)}s ago`
          : "Looking for you. Step back so your whole body is in the picture.";

  return (
    <div className="camera-panel">
      <div className={`camera-view${mirrored ? " mirrored" : ""}`}>
        <video ref={video} playsInline muted />
        <canvas ref={overlay} />
      </div>
      <div className="camera-bar">
        <span className={`camera-dot ${status.state}`} aria-hidden />
        <span className="grow">{error ?? label}</span>
        {status.state !== "loading" && !error && (
          <span className="fine" title="Frames a second, and the model's time per frame">
            {status.fps} fps · {status.ms} ms · {status.backend}
          </span>
        )}
        <button className="pill" onClick={onClose}>
          Turn off
        </button>
      </div>
      <p className="fine">Only the numbers (joint angles, reps) go to your coach. The video stays in this browser.</p>
    </div>
  );
}
