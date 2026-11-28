import { useRef } from "react";
import type { PointerEvent, MouseEvent } from "react";

// Android (and iOS) swallow the click of a tap that lands on a list still drifting after a flick: that touch
// only stops the scroll. Pointer events still arrive, so a touch that goes down and up in place is treated as
// the tap itself; the click that normally follows is ignored so the action runs once.
// `inner`: also ignore taps that start on a button inside the element (its own action wins).
export function useFastTap(onTap: () => void, inner = false) {
  const s = useRef({ x: 0, y: 0, t: 0, down: false, handledAt: -1e9 });
  return {
    onPointerDown(e: PointerEvent) {
      if (e.pointerType !== "touch") return;
      s.current.down = true; s.current.x = e.clientX; s.current.y = e.clientY; s.current.t = performance.now();
    },
    onPointerUp(e: PointerEvent) {
      const c = s.current;
      if (!c.down) return;
      c.down = false;
      if (Math.hypot(e.clientX - c.x, e.clientY - c.y) > 10 || performance.now() - c.t > 500) return;
      if (inner && (e.target as Element).closest("button") !== (e.currentTarget as Element).closest("button")) return;
      c.handledAt = performance.now();
      onTap();
    },
    onPointerCancel() { s.current.down = false; },
    onClick(e: MouseEvent) {
      if (inner && (e.target as Element).closest("button")) return;
      if (performance.now() - s.current.handledAt < 700) return; // already done on touch-up
      onTap();
    },
  };
}
