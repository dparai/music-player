import { test } from "node:test";
import assert from "node:assert/strict";
import { streamUrl } from "../src/lib/subsonic.ts";
import { toNativeItem } from "../src/lib/nativeItem.ts";

(globalThis as { window?: unknown }).window ??= { location: { href: "https://brook.test/" } };

const creds = { server: "https://brook.test", username: "u", password: "p" };
const song = { id: "abc", title: "Song", bitRate: 1000, duration: 100, coverArt: "mf-abc_6b1b9140" } as never;

test("a transcoded stream URL carries no size estimate", () => {
  const u = new URL(streamUrl(creds, "abc", { format: "opus", maxBitRate: 320 }));
  assert.equal(u.searchParams.get("estimateContentLength"), null);
  assert.equal(u.searchParams.get("format"), "opus");
});

test("transcode cache keys use the tc2 prefix", () => {
  assert.match(toNativeItem(song, creds, "high", "opus").cacheKey, /^tc2:abc\|opus\|320$/);
});
