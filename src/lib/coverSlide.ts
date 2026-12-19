// The card slide between covers on the playing screen: timing, frames and when not to slide.
// Pure helpers, so the numbers can be tested; CoverStack runs them with the Web Animations API.

export type SlideDir = 1 | -1 | 0; // 1: next (new cover from the right), -1: previous, 0: no slide

export const SLIDE_MS = 380;
export const SLIDE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
export const GAP_PX = 16;
export const FADE_MS = 200;     // reduced motion: a plain crossfade
export const SPRING_BACK_MS = 240;

export function slideMode(o: {
  first: boolean;
  hidden: boolean;
  reducedMotion: boolean;
  lyricsOpen: boolean;
  morphing: boolean;
}): "slide" | "fade" | "none" {
  if (o.first || o.hidden || o.lyricsOpen || o.morphing) return "none";
  return o.reducedMotion ? "fade" : "slide";
}

// The distance one cover travels: its width plus the gap, so the two never overlap.
export function travel(widthPx: number): number {
  return Math.round(widthPx + GAP_PX);
}

export function slideFrames(dir: 1 | -1, widthPx: number): { out: Keyframe[]; in: Keyframe[] } {
  const d = travel(widthPx);
  return {
    // The old cover leaves at full strength for the first half, then fades and shrinks a little.
    out: [
      { offset: 0, transform: "translateX(0px) scale(1)", opacity: 1 },
      { offset: 0.5, opacity: 1 },
      { offset: 1, transform: `translateX(${-dir * d}px) scale(0.96)`, opacity: 0 },
    ],
    in: [
      { transform: `translateX(${dir * d}px)` },
      { transform: "translateX(0px)" },
    ],
  };
}

// True once the image is decoded (ready to paint without a blank frame), false after `ms` or on error.
export function decodeWithin(img: HTMLImageElement, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    img.decode().then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(false); },
    );
  });
}

// Swipe on the cover. The first 6 px of movement decide what the drag is, and it stays that.
export const SWIPE_DECIDE_PX = 6;
export const SWIPE_COMMIT = 0.35;     // of the cover's width
export const SWIPE_FLICK = 0.5;       // px per ms

export function classifyGesture(dx: number, dy: number): "pending" | "sideways" | "down" | "ignore" {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_DECIDE_PX) return "pending";
  if (Math.abs(dx) > Math.abs(dy)) return "sideways";
  return dy > 0 ? "down" : "ignore";
}

// Past the first or last song the cover moves a third as far as the finger, then springs back.
export function rubberBand(dx: number, canGo: boolean): number {
  return canGo ? dx : dx / 3;
}

export const FLICK_MIN_PX = 24;       // a flick still has to travel this far

export function swipeDecision(dx: number, widthPx: number, velocityPxPerMs: number, canGo: boolean): "commit" | "back" {
  if (!canGo) return "back";
  if (Math.abs(dx) > widthPx * SWIPE_COMMIT) return "commit";
  return Math.abs(velocityPxPerMs) > SWIPE_FLICK && Math.abs(dx) >= FLICK_MIN_PX ? "commit" : "back";
}

// Finger speed between two moves. Events can arrive almost together; a gap under one frame
// (16 ms) is counted as a frame, so two quick events can't fake a flick.
export function swipeVelocity(movedPx: number, dtMs: number): number {
  return movedPx / Math.max(dtMs, 16);
}
