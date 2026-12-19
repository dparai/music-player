import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { CoverImg } from "./CoverImg";
import { VinylArt } from "./VinylArt";
import {
  decodeWithin, slideFrames, travel, FADE_MS, SLIDE_EASE, SLIDE_MS, SPRING_BACK_MS, type SlideDir,
} from "@/lib/coverSlide";
import styles from "./CoverStack.module.css";

export interface CoverArt {
  src: string | null; // null: no art, draw the vinyl
  seed: string;       // the song id: picks the vinyl's label colour
}

export interface CoverStackHandle {
  // Swipe: move the current cover with the finger (px, already rubber-banded), peeking the neighbour.
  dragTo(px: number): void;
  // Finger lifted: finish the swipe (the song change follows) or spring back.
  release(commit: boolean, dir: 1 | -1): void;
}

interface Layer { id: string; art: CoverArt }

const DECODE_WAIT_MS = 150;

function preload(src: string | null): HTMLImageElement | null {
  if (!src) return null;
  const img = new Image();
  img.decoding = "async";
  img.src = src;
  return img;
}

// The cover on the playing screen. A song change slides the old cover out and the new one in
// like cards (direction from `dir`); at most two covers are ever in the DOM. A new change during
// a slide finishes the running one at once and slides on from there.
export const CoverStack = forwardRef<CoverStackHandle, {
  songId: string;
  art: CoverArt;
  dir: SlideDir;
  mode: "slide" | "fade" | "none";
  next?: CoverArt | null;
  prev?: CoverArt | null;
  className?: string; // the cover's look (radius, shadow)
}>(function CoverStack({ songId, art, dir, mode, next, prev, className }, ref) {
  const [layers, setLayers] = useState<Layer[]>([{ id: songId, art }]);
  const [peek, setPeek] = useState<{ art: CoverArt; dir: 1 | -1 } | null>(null);
  const els = useRef(new Map<string, HTMLDivElement>());
  const peekEl = useRef<HTMLDivElement | null>(null);
  const boxEl = useRef<HTMLDivElement>(null);
  const running = useRef<Animation[]>([]);
  const pending = useRef<{ id: string; dir: SlideDir; mode: "slide" | "fade" | "none" } | null>(null);
  const swiped = useRef<string | null>(null); // a song change that a finished swipe already showed
  const shown = useRef(songId);

  const width = () => boxEl.current?.clientWidth || 300;

  function stopRunning() {
    for (const a of running.current) a.finish();
    running.current = [];
  }

  // Preload the neighbours, so a slide or a swipe never shows a blank card.
  const nextSrc = next?.src ?? null, prevSrc = prev?.src ?? null;
  useEffect(() => { const a = preload(nextSrc), b = preload(prevSrc); return () => { void a; void b; }; }, [nextSrc, prevSrc]);

  // A new song: add its layer (or replace, when not sliding).
  useLayoutEffect(() => {
    if (songId === shown.current) {
      setLayers((l) => (l.length === 1 && l[0]!.art.src !== art.src ? [{ id: songId, art }] : l));
      return;
    }
    shown.current = songId;
    if (swiped.current === songId) {
      // The swipe is sliding this cover into place: when it lands, make it the only layer.
      swiped.current = null;
      const anims = running.current;
      void Promise.allSettled(anims.map((x) => x.finished)).then(() => {
        if (shown.current !== songId) return; // a newer change already reset the stack
        running.current = [];
        setPeek(null);
        setLayers([{ id: songId, art }]);
      });
      return;
    }
    stopRunning();
    // A neighbour card left by a swipe, or a card still held aside waiting for its image: bring
    // everything back to rest so no card is stuck, invisible, or blank.
    swiped.current = null;
    setPeek(null);
    els.current.forEach((el) => { el.style.transform = ""; });
    if (mode === "none" || dir === 0) {
      pending.current = null;
      setLayers([{ id: songId, art }]);
      return;
    }
    pending.current = { id: songId, dir, mode };
    setLayers((l) => [l[l.length - 1]!, { id: songId, art }]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songId, art.src]);

  // Run the slide once both layers are in the DOM.
  useLayoutEffect(() => {
    const p = pending.current;
    if (!p || layers.length < 2 || layers[1]!.id !== p.id) return;
    pending.current = null;
    const outEl = els.current.get(layers[0]!.id);
    const inEl = els.current.get(p.id);
    if (!outEl || !inEl) return;
    const w = width();
    const d = p.dir === -1 ? -1 : 1;
    // A card can be reused (Next then Previous): clear the end state of any earlier animation first,
    // or the card would keep the "slid out, invisible" look of the last one.
    for (const el of [inEl, outEl]) for (const a of el.getAnimations()) a.cancel();
    // When the incoming card lands: drop the old card, and take the finished animation off the new
    // one (it ends where the card rests anyway). Uses the `finished` promise, not the `finish` event,
    // which only fires when a frame is drawn.
    const land = (inAnim: Animation) => {
      void inAnim.finished.then(() => {
        if (running.current.includes(inAnim)) running.current = [];
        inAnim.cancel();
        setLayers((l) => (l.length > 1 && l[1]!.id === p.id ? [l[1]!] : l));
      }, () => { /* cancelled by a newer change */ });
    };
    if (p.mode === "fade") {
      const fin = inEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: "ease", fill: "both" });
      const fout = outEl.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: "ease", fill: "both" });
      running.current = [fin, fout];
      land(fin);
      return;
    }
    const frames = slideFrames(d, w);
    // Hold the new card off to the side until its image is decoded (at most 150 ms).
    inEl.style.transform = `translateX(${d * travel(w)}px)`;
    const img = inEl.querySelector("img");
    void (img ? decodeWithin(img, DECODE_WAIT_MS) : Promise.resolve(true)).then(() => {
      inEl.style.transform = "";
      if (!inEl.isConnected || shown.current !== p.id) return; // a newer song took over meanwhile
      const opts: KeyframeAnimationOptions = { duration: SLIDE_MS, easing: SLIDE_EASE, fill: "both" };
      const a = inEl.animate(frames.in, opts);
      const b = outEl.animate(frames.out, opts);
      running.current = [a, b];
      land(a);
    });
  }, [layers]);

  useImperativeHandle(ref, () => ({
    dragTo(px: number) {
      stopRunning();
      const cur = els.current.get(shown.current);
      if (!cur) return;
      const d: 1 | -1 = px < 0 ? 1 : -1; // dragging left shows the next song
      const want = d === 1 ? next : prev;
      if (want && (peek?.dir !== d || peek.art.src !== want.src)) setPeek({ art: want, dir: d });
      if (!want && peek) setPeek(null);
      cur.style.transform = `translateX(${px}px)`;
      if (peekEl.current) peekEl.current.style.transform = `translateX(${px + d * travel(width())}px)`;
    },
    release(commit: boolean, dir: 1 | -1) {
      const cur = els.current.get(shown.current);
      if (!cur) return;
      const w = width();
      const from = new DOMMatrixReadOnly(getComputedStyle(cur).transform).m41;
      if (!commit) {
        const back = { duration: SPRING_BACK_MS, easing: SLIDE_EASE };
        cur.animate([{ transform: `translateX(${from}px)` }, { transform: "translateX(0px)" }], back);
        cur.style.transform = "";
        const pe = peekEl.current;
        if (!pe) setPeek(null); // released before the neighbour card was even drawn
        if (pe) {
          const pFrom = new DOMMatrixReadOnly(getComputedStyle(pe).transform).m41;
          const end = dir * travel(w);
          void pe.animate([{ transform: `translateX(${pFrom}px)` }, { transform: `translateX(${end}px)` }], back)
            .finished.then(() => setPeek(null), () => { /* a new drag took over */ });
          pe.style.transform = `translateX(${end}px)`;
        }
        return;
      }
      // Finish the slide from where the finger left it, over the distance still to go.
      const target = -dir * travel(w);
      const left = Math.abs(target - from) / travel(w);
      const opts = { duration: Math.max(120, SLIDE_MS * left), easing: SLIDE_EASE, fill: "both" as const };
      running.current = [
        cur.animate([{ transform: `translateX(${from}px)`, opacity: 1 }, { transform: `translateX(${target}px) scale(0.96)`, opacity: 0 }], opts),
      ];
      const pe = peekEl.current;
      if (pe) {
        const pFrom = new DOMMatrixReadOnly(getComputedStyle(pe).transform).m41;
        running.current.push(pe.animate([{ transform: `translateX(${pFrom}px)` }, { transform: "translateX(0px)" }], opts));
      }
      // The parent changes the song next; that change must not slide a second time.
      swiped.current = (dir === 1 ? next : prev)?.seed ?? null;
    },
  }));

  const renderArt = (a: CoverArt) => (
    <>
      <VinylArt seed={a.seed} className={`${styles.fill} ${className ?? ""}`} />
      {a.src && <CoverImg key={a.src} className={`${styles.fill} ${styles.img} ${className ?? ""}`} src={a.src} loadedClass={styles.loaded} />}
    </>
  );

  return (
    <div ref={boxEl} className={styles.stack}>
      {layers.map((l) => (
        <div
          key={l.id}
          data-cover-layer=""
          className={styles.layer}
          ref={(el) => { if (el) els.current.set(l.id, el); else els.current.delete(l.id); }}
        >
          {renderArt(l.art)}
        </div>
      ))}
      {peek && (
        <div
          ref={peekEl}
          data-cover-layer=""
          className={styles.layer}
          style={{ transform: `translateX(${peek.dir * travel(width())}px)` }}
        >
          {renderArt(peek.art)}
        </div>
      )}
    </div>
  );
});
