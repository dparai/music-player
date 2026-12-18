import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { visibleSongs, preparingLabel, type LibraryStatus } from "../src/lib/libraryStatus.ts";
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
