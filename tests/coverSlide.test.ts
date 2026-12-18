import { test } from "node:test";
import assert from "node:assert/strict";
import { slideMode, slideFrames, decodeWithin, SLIDE_MS, SLIDE_EASE, GAP_PX } from "../src/lib/coverSlide.ts";

const base = { first: false, hidden: false, reducedMotion: false, lyricsOpen: false, morphing: false };

test("slide mode", () => {
  assert.equal(slideMode(base), "slide");
  assert.equal(slideMode({ ...base, first: true }), "none");
  assert.equal(slideMode({ ...base, hidden: true }), "none");
  assert.equal(slideMode({ ...base, reducedMotion: true }), "fade");
  assert.equal(slideMode({ ...base, lyricsOpen: true }), "none");
  assert.equal(slideMode({ ...base, morphing: true }), "none");
});

test("forward slide: new cover enters from the right, old leaves left and shrinks", () => {
  const f = slideFrames(1, 300);
  assert.equal(f.in[0]!.transform, "translateX(316px)");
  assert.equal(f.in.at(-1)!.transform, "translateX(0px)");
  assert.equal(f.out.at(-1)!.transform, "translateX(-316px) scale(0.96)");
  assert.equal(f.out.at(-1)!.opacity, 0);
});

test("backward slide mirrors it", () => {
  const f = slideFrames(-1, 300);
  assert.equal(f.in[0]!.transform, "translateX(-316px)");
  assert.equal(f.out.at(-1)!.transform, "translateX(316px) scale(0.96)");
});

test("outgoing cover keeps full opacity for the first half", () => {
  const f = slideFrames(1, 300);
  const mid = f.out.find((k) => k.offset === 0.5);
  assert.equal(mid?.opacity, 1);
});

test("constants match the design", () => {
  assert.equal(SLIDE_MS, 380);
  assert.equal(SLIDE_EASE, "cubic-bezier(0.22, 1, 0.36, 1)");
  assert.equal(GAP_PX, 16);
});

test("decodeWithin resolves false on timeout", async () => {
  const img = { decode: () => new Promise(() => {}) } as unknown as HTMLImageElement;
  assert.equal(await decodeWithin(img, 20), false);
});

test("decodeWithin resolves false on a decode error and true on success", async () => {
  const bad = { decode: () => Promise.reject(new Error("x")) } as unknown as HTMLImageElement;
  const good = { decode: () => Promise.resolve() } as unknown as HTMLImageElement;
  assert.equal(await decodeWithin(bad, 50), false);
  assert.equal(await decodeWithin(good, 50), true);
});
