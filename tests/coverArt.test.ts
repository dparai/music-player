import { test } from "node:test";
import assert from "node:assert/strict";
import { hasArt, vinylTint, VINYL_TINTS } from "../src/lib/coverArt.ts";

test("ids ending in _0 have no art", () => {
  assert.equal(hasArt("al-d6f2e67009217f02d8478bb0b35d0c03_0"), false);
  assert.equal(hasArt(""), false);
  assert.equal(hasArt(undefined), false);
  assert.equal(hasArt(null), false);
  assert.equal(hasArt("mf-d8b97cbe824dc516b6038182cbe0e59f_6b1b9140"), true);
});

test("vinyl tint is stable per seed and from the palette", () => {
  assert.equal(vinylTint("abc"), vinylTint("abc"));
  assert.ok(VINYL_TINTS.includes(vinylTint("xyz")));
  assert.ok(new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map(vinylTint)).size > 1);
});
