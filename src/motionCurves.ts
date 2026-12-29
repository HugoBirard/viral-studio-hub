import { Easing, interpolate, spring } from "remotion";

/**
 * Calibrated motion-design easing curves (inspired by MotionMaxxing & Cinetic):
 * Replaces flat linear/default motion with crisp 60fps designer curves.
 */

/** Fast decisive entry with silky exponential landing (equivalent to softLand 65 deg over ~22 frames @ 60fps). */
export function softLand(localFrame: number, durationFrames = 24, delay = 0): number {
  const f = Math.max(0, localFrame - delay);
  return interpolate(f, [0, durationFrames], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.bezier(0.16, 1, 0.3, 1),
  });
}

/** Snappy overshoot & quick settle (equivalent to snapSettle @ 60fps). */
export function snapSettle(localFrame: number, fps: number, delay = 0): number {
  return spring({
    frame: Math.max(0, localFrame - delay),
    fps,
    config: { damping: 13, stiffness: 210, mass: 0.72 },
  });
}

/** Masked editorial rise: returns { translateY, opacity } for clean clipped headline reveals. */
export function maskedRise(localFrame: number, delay = 0, distancePx = 56): { translateY: number; opacity: number } {
  const p = softLand(localFrame, 22, delay);
  return {
    translateY: (1 - p) * distancePx,
    opacity: Math.min(1, p * 1.4),
  };
}

/**
 * Computes a smooth 0..1 musical beat impact pulse from librosa beat timestamps (seconds).
 * Peaks sharply right on each musical beat and decays smoothly over 220 ms.
 */
export function beatPulse(tSec: number, beats?: number[]): number {
  if (!beats || beats.length === 0) return 0;
  let best = 0;
  for (let i = 0; i < beats.length; i++) {
    const dt = tSec - beats[i];
    if (dt >= 0 && dt < 0.24) {
      const val = Math.exp(-dt * 14.0);
      if (val > best) best = val;
    } else if (beats[i] > tSec + 0.05) {
      break;
    }
  }
  return best;
}
