import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { visibleSongs, preparingLabel, shouldShowNotice, nextOpenedAt, stuckLine, dropStuck, type LibraryStatus } from "../src/lib/libraryStatus.ts";
import { saveLibraryStatus, loadLibraryStatus } from "../src/lib/storage.ts";

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
beforeEach(() => store.clear());

const a = { id: "a", title: "A" } as any;
const b = { id: "b", title: "B" } as any;
const status: LibraryStatus = { hidden: ["b"], preparing: 1, stuck: [], play_failures: [] };
const creds = { server: "https://x.example", username: "u", password: "secret" };

test("hidden songs are filtered; null status shows everything", () => {
  assert.deepEqual(visibleSongs([a, b], status), [a]);
  assert.deepEqual(visibleSongs([a, b], null), [a, b]);
});

test("preparing label", () => {
  assert.equal(preparingLabel(0), null);
  assert.equal(preparingLabel(1), "1 new song getting ready");
  assert.equal(preparingLabel(2), "2 new songs getting ready");
});

test("status survives the cache round trip, per server and user", () => {
  saveLibraryStatus(creds, status);
  assert.deepEqual(loadLibraryStatus(creds), status);
  assert.equal(loadLibraryStatus({ ...creds, username: "other" }), null);
});

const stuckSong = { id: "n", title: "Midnight City", artist: "M83", since: 0, stage: "failed", error: "the file is damaged" };

test("notice shows once per open", () => {
  const s: LibraryStatus = { hidden: [], preparing: 0, stuck: [stuckSong], play_failures: [] };
  assert.equal(shouldShowNotice({ status: s, dismissedAt: null, openedAt: 100 }), true);
  assert.equal(shouldShowNotice({ status: s, dismissedAt: 150, openedAt: 100 }), false);
  assert.equal(shouldShowNotice({ status: s, dismissedAt: 150, openedAt: 200 }), true);
  assert.equal(shouldShowNotice({ status: { ...s, stuck: [] }, dismissedAt: null, openedAt: 1 }), false);
  assert.equal(shouldShowNotice({ status: null, dismissedAt: null, openedAt: 1 }), false);
  const f: LibraryStatus = { hidden: [], preparing: 0, stuck: [], play_failures: [{ id: "a", title: "A", count: 1, last: 0 }] };
  assert.equal(shouldShowNotice({ status: f, dismissedAt: null, openedAt: 1 }), true);
});

test("a return after 30 minutes counts as a new open", () => {
  assert.equal(nextOpenedAt(1, 29 * 60_000, 5), 1);
  assert.equal(nextOpenedAt(1, 30 * 60_000 + 1, 5), 5);
});

test("a stuck song is described in plain words", () => {
  assert.equal(stuckLine(stuckSong, 3 * 86400), "Waiting 3 days · the file is damaged");
  assert.equal(stuckLine({ ...stuckSong, error: null, stage: "analysing" }, 4 * 86400 + 10), "Waiting 4 days · stuck while analysing");
  assert.equal(stuckLine({ ...stuckSong, since: 0 }, 3600), "Waiting less than a day · the file is damaged");
});

test("a song the server says is gone leaves the notice at once", () => {
  const s: LibraryStatus = { hidden: ["n"], preparing: 0, stuck: [stuckSong], play_failures: [] };
  assert.deepEqual(dropStuck(s, "n")?.stuck, []);
  assert.equal(dropStuck(null, "n"), null);
});
