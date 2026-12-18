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
