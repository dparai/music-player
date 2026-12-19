# New songs appear only when ready, plus the stuck-song notice: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Brook hides a song new to the library until it is analysed, has passed a play check and has its covers cached. It tells the user when a new song has been stuck for 3 days, failed its play check, or failed to play.

**Architecture:**
- AutoMix gets a `songs` table that tracks the stage of every file, a `play_check.py` module, and three endpoints.
- The web app fetches `library-status` after the song list, hides never-ready ids, and shows a "getting ready" line and a notice.
- The web player and the native player both report failed plays.

**Tech Stack:** Python 3 + FastAPI + sqlite3 + ffmpeg (server, `unittest`); React 19 + TypeScript (`node --test`); Kotlin (Capacitor plugin).

**Spec:** `docs/superpowers/specs/2026-12-18-new-song-ready-check-design.md`

## Global Constraints

- Stuck means not ready **72 h** after `first_seen`, or `stage == "failed"`. A failed song shows right away.
- Only songs that have **never** been ready are hidden. `ready_at` is never cleared.
- On first start, every row already counted as done by `_prune_and_link` gets `first_seen = ready_at = now`.
- On any `library-status` error, the app shows every song.
- The play check:
  - decodes the full file with `ffmpeg -v error -i <file> -f null -`, where any stderr output fails it;
  - converts 20 s with Navidrome's `opus` command at 320 kbps and its `mp3` command at 128 kbps, both read read-only from `navidrome.db`; each must produce non-empty output.
- Covers are warmed at sizes 64, 80, 96 and 512.
- A play failure from the same song is counted at most once an hour. Failures are listed for 7 days.
- The notice shows once per app open: each page load, or a return after more than 30 min hidden. Dismiss hides it until the next open.
- Copy:
  - "A new song is stuck"
  - "N new songs getting ready"
  - "N songs failed to play this week"
  - Buttons "Dismiss" and "Retry now".
- New endpoints use `require_user`.

## Review Focus

1. Navidrome lists a new song before AutoMix's scan has seen the file. It must still be hidden. Tested in Task 2 (`hidden_ids` built from Navidrome's list).
2. A file replaced on Drive (new `file_sig`) must stay visible while it is re-analysed. Tested in Task 2.
3. AutoMix down, or a 503 at app start, must leave the full Library. Tested in Task 4.
4. A song that is new while the user is offline: the saved status filters the saved list the same way. Tested in Task 4 (cache round-trip).
5. Retry on a song whose file has since been deleted from Drive must not crash and must drop it from `stuck`. Tested in Task 3.

---

### Task 1: Play check

**Files:**
- Create: `server/automix/play_check.py`
- Test: `server/automix/tests/test_play_check.py`

**Interfaces:**
- Produces:
  - `transcode_commands(db_path: str) -> dict[str, str]`: keys `"opus"` and `"mp3"`, values Navidrome's command templates (`%s`, `%t`, `%b`).
  - `play_check(path: str, commands: dict[str, str], ffmpeg: str = "ffmpeg") -> str | None`: None when it passes, otherwise a plain reason ("the file is damaged" / "can't be converted for High quality" / "can't be converted for older iPhones").
  - Each ffmpeg run gets a 120 s timeout.

- [ ] **Step 1: Write the failing tests.** Generate the fixtures in `setUp` with ffmpeg in a temp folder: a 30 s sine FLAC, and the same file truncated to half its bytes.

```python
def test_good_file_passes(self):
    self.assertIsNone(play_check(self.good, CMDS))
def test_truncated_file_is_damaged(self):
    self.assertEqual(play_check(self.bad, CMDS), "the file is damaged")
def test_reads_commands_from_navidrome_db(self):
    # temp sqlite with a `transcoding` table: (target_format, command)
    self.assertIn("libopus", transcode_commands(self.db)["opus"])
```

`CMDS` is the live `opus audio` command from `docs/OPERATIONS.md`, plus `ffmpeg -i %s -ss %t -map 0:a:0 -b:a %bk -v 0 -f mp3 -`.

- [ ] **Step 2:** Run `cd server/automix; python -m unittest tests.test_play_check -v`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement it. Fill the template (`%s`=path, `%t`=0, `%b`=bitrate), add `-t 20` before the output, and run it with `subprocess.run(shlex.split(...))`.
- [ ] **Step 4:** Run the same command. Expected: 3 tests pass.
- [ ] **Step 5:** Commit `feat(automix): play check for new songs`.

### Task 2: `songs` table, stages, ready rule

**Files:**
- Create: `server/automix/readiness.py`
- Modify: `server/automix/main.py`:
  - `init_db`: add the table;
  - `_scan`: set stages, record the `except` error, call the play check and cover warm after `_analyse_one`;
  - `_prune_and_link`: return-value users.
- Modify: `server/automix/cover_cache.py`: add `warm_one(cache, base, auth, cover_id)`, which reuses `warm`'s loop body.
- Test: `server/automix/tests/test_readiness.py`

**Interfaces:**
- Produces (in `readiness.py`, all taking a `sqlite3.Connection`):
  - `init_songs(conn)`: creates `songs(path TEXT PRIMARY KEY, first_seen REAL, ready_at REAL, stage TEXT, error TEXT, attempts INTEGER DEFAULT 0)`.
  - `seen(conn, paths: set[str], now: float)`: inserts the missing rows with `stage='waiting'`, and deletes rows for paths that are gone.
  - `migrate_existing(conn, done: set[str], now: float)`: runs only once; it is a no-op when any row has a `ready_at`.
  - `set_stage(conn, path, stage, error=None)`
  - `mark_ready(conn, path, now)`
  - `hidden_ids(conn, nav_ids: dict[str, str]) -> list[str]`: ids whose path has no `ready_at`.
  - `stuck(conn, now: float, titles: dict[str, tuple[str, str, str]]) -> list[dict]`: `{id, title, artist, since, stage, error}`. `titles` maps path to (id, title, artist).
  - `preparing_count(conn, nav_ids) -> int`
- Produces (in `main.py`): the stage order `waiting → analysing → play-check → covers → ready`. A failure in any step sets `failed` with the reason.

- [ ] **Step 1: Write the failing tests** (in-memory sqlite):

```python
def test_existing_library_is_ready_on_migration(self):
    seen(c, {"/a", "/b"}, 1000); migrate_existing(c, {"/a", "/b"}, 1000)
    self.assertEqual(hidden_ids(c, {"/a": "A", "/b": "B"}), [])
def test_new_song_hidden_until_ready(self):
    ...; seen(c, {"/a", "/n"}, 2000)
    self.assertEqual(hidden_ids(c, {"/a": "A", "/n": "N"}), ["N"])
    mark_ready(c, "/n", 2100); self.assertEqual(hidden_ids(c, {"/a": "A", "/n": "N"}), [])
def test_navidrome_song_unknown_to_automix_is_hidden(self):
    self.assertEqual(hidden_ids(c, {"/a": "A", "/z": "Z"}), ["Z"])
def test_replaced_file_stays_visible(self):
    mark_ready(c, "/a", 1000); set_stage(c, "/a", "analysing")
    self.assertEqual(hidden_ids(c, {"/a": "A"}), [])
def test_stuck_after_72h_or_failed_at_once(self):
    seen(c, {"/s", "/f"}, 0); set_stage(c, "/f", "failed", "the file is damaged")
    self.assertEqual([s["id"] for s in stuck(c, 71 * 3600, T)], ["F"])
    self.assertEqual(sorted(s["id"] for s in stuck(c, 72 * 3600 + 1, T)), ["F", "S"])
```

- [ ] **Step 2:** Run `python -m unittest tests.test_readiness -v`. Expected: FAIL.
- [ ] **Step 3:** Implement `readiness.py`, then wire it into `main.py`.
  - `init_db` calls `init_songs`.
  - `_scan` calls `seen` and then, once, `migrate_existing(done)`.
  - Each queued path goes through `set_stage("analysing")`, then `_analyse_one`, then `play_check` (skipped when the file is already ready and unchanged), then `warm_one`, then `mark_ready`.
  - The `except` path calls `set_stage("failed", str(e))`.
  - Done paths with no `ready_at` (analysed before the play check existed, but not part of the migration) also get a play check.
- [ ] **Step 4:** Run `python -m unittest discover tests -v`. Expected: all pass, including the existing tests.
- [ ] **Step 5:** Commit `feat(automix): track each song's stage and readiness`.

### Task 3: Endpoints

**Files:**
- Modify: `server/automix/main.py` (three routes, next to `/automix/stats`)
- Modify: `server/automix/readiness.py` (a `play_failures` table and helpers)
- Test: `server/automix/tests/test_readiness.py`

**Interfaces:**
- Produces:
  - `GET /automix/library-status` returns `{hidden: string[], preparing: number, stuck: Stuck[], play_failures: {id, title, count, last}[]}`.
  - `POST /automix/retry` with body `{id}` returns `{status: "queued" | "gone"}`. It sets `attempts=0` and `stage='waiting'`, sets `_rescan_requested` or starts a scan, and answers `gone` when the id has no file.
  - `POST /automix/play-failure` with body `{id, reason}` returns `{counted: boolean}`.
  - Helpers: `record_failure(conn, nav_id, reason, now) -> bool`, which returns false within 3600 s of the last failure for that id; `failures(conn, now) -> list`, covering the last 7 days.
  - Titles come from `navidrome_titles`-style lookups in `navidrome_ids.py`. Add `navidrome_songs(db_path, music_dir) -> dict[path, (id, title, artist)]` there.

- [ ] **Step 1: Write the failing tests**

```python
def test_failure_counted_once_per_hour(self):
    self.assertTrue(record_failure(c, "A", "416", 0))
    self.assertFalse(record_failure(c, "A", "416", 3599))
    self.assertTrue(record_failure(c, "A", "416", 3601))
def test_failures_listed_for_7_days(self):
    record_failure(c, "A", "x", 0)
    self.assertEqual(len(failures(c, 7 * 86400 - 1)), 1); self.assertEqual(failures(c, 7 * 86400 + 1), [])
def test_retry_of_deleted_song_is_gone(self):  # through FastAPI TestClient with require_user overridden
    self.assertEqual(client.post("/automix/retry", json={"id": "nope"}).json()["status"], "gone")
```

- [ ] **Step 2:** Run `python -m unittest tests.test_readiness -v`. Expected: FAIL.
- [ ] **Step 3:** Implement the helpers and the routes.
- [ ] **Step 4:** Run `python -m unittest discover tests -v`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(automix): library-status, retry and play-failure endpoints`.

### Task 4: App hides never-ready songs and shows the "getting ready" line

**Files:**
- Create: `src/lib/libraryStatus.ts`
- Modify: `src/lib/automix.ts` (`getLibraryStatus()`, `retrySong(id)`, `reportPlayFailure(id, reason)` through `automixFetch`)
- Modify: `src/lib/storage.ts` (`saveLibraryStatus` / `loadLibraryStatus`, stored next to the songs cache)
- Modify: `src/App.tsx` (about lines 200–216: filter before `show`; pass `preparing` to Library)
- Modify: `src/components/Library.tsx` (+ css) (the line at the top of the list)
- Test: `tests/libraryStatus.test.ts`

**Interfaces:**
- Produces:
  - `interface LibraryStatus { hidden: string[]; preparing: number; stuck: StuckSong[]; play_failures: PlayFailure[] }`
  - `visibleSongs(songs: SubsonicSong[], status: LibraryStatus | null): SubsonicSong[]`: everything when the status is null.
  - `preparingLabel(n: number): string | null`: "1 new song getting ready", "N new songs getting ready", or null for 0.

- [ ] **Step 1: Write the failing tests**

```ts
test("hidden songs are filtered; null status shows everything", () => {
  assert.deepEqual(visibleSongs([a, b], { hidden: ["b"], preparing: 1, stuck: [], play_failures: [] }), [a]);
  assert.deepEqual(visibleSongs([a, b], null), [a, b]);
});
test("preparing label", () => {
  assert.equal(preparingLabel(0), null);
  assert.equal(preparingLabel(1), "1 new song getting ready");
  assert.equal(preparingLabel(2), "2 new songs getting ready");
});
test("status survives the cache round trip", () => { /* save then load with a localStorage stub, as songsCache.test.ts */ });
```

- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement and wire it.**
  - In `App.tsx`, fetch songs and status in parallel.
  - On a status error, use `null` (keep any saved status only if the fetch failed because the app is offline).
  - Shuffle, search and the queue all read from the filtered `allSongs`.
- [ ] **Step 4:** Run `npm test` and `npm run build`. Expected: pass. In the preview, with `library-status` stubbed to `hidden: [<an id>]`, that song is missing from the list and from search. When it returns 503, all songs show.
- [ ] **Step 5:** Commit `feat: hide songs that are not ready yet`.

### Task 5: The notice

**Files:**
- Create: `src/components/LibraryNotice.tsx` (+ `.module.css`), in Brook's style as in the mockup: the tint card, a warning icon, and Dismiss as a text button with Retry now as an accent button
- Modify: `src/lib/libraryStatus.ts` (`shouldShowNotice`)
- Modify: `src/components/Library.tsx` (render it above the list)
- Test: `tests/libraryStatus.test.ts`

**Interfaces:**
- Produces:
  - `shouldShowNotice(o: { status: LibraryStatus | null; dismissedAt: number | null; openedAt: number }): boolean`: true when there is something to report and the notice hasn't been dismissed since `openedAt`.
  - `openedAt` is reset on page load and on `visibilitychange` back to visible after more than 30 min hidden. This logic is in `libraryStatus.ts` as `nextOpenedAt(prev: number, hiddenFor: number, now: number): number`.

- [ ] **Step 1: Write the failing tests**

```ts
test("notice shows once per open", () => {
  const s = { hidden: [], preparing: 0, stuck: [stuckSong], play_failures: [] };
  assert.equal(shouldShowNotice({ status: s, dismissedAt: null, openedAt: 100 }), true);
  assert.equal(shouldShowNotice({ status: s, dismissedAt: 150, openedAt: 100 }), false);
  assert.equal(shouldShowNotice({ status: s, dismissedAt: 150, openedAt: 200 }), true);
  assert.equal(shouldShowNotice({ status: { ...s, stuck: [] }, dismissedAt: null, openedAt: 1 }), false);
});
test("a return after 30 minutes counts as a new open", () => {
  assert.equal(nextOpenedAt(1, 29 * 60_000, 5), 1);
  assert.equal(nextOpenedAt(1, 30 * 60_000 + 1, 5), 5);
});
```

- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement it, using the copy from the constraints.**
  - Stuck song: the title and artist, "waiting N days", the stage and error in plain words.
  - Retry now calls `retrySong(id)`, then refetches the status.
- [ ] **Step 4:** Run `npm test` and `npm run build`. In the preview with a stubbed `stuck` entry: it shows, Dismiss hides it, a reload shows it again, and Retry now sends `POST /automix/retry`.
- [ ] **Step 5:** Commit `feat: notice for stuck songs and failed plays`.

### Task 6: Report failed plays (web and native)

**Files:**
- Modify: `src/components/NowPlaying.tsx` (the active deck's `error` event, next to the diag listeners at about line 1327: call `reportPlayFailure(song.id, "web: " + code)`)
- Modify: `android/app/src/main/java/com/dpk/brook/PlaybackService.kt` (`skipSong`: append `{id, why, at}` to `SharedPreferences("failures")`, keeping the last 50)
- Modify: `android/app/src/main/java/com/dpk/brook/BrookPlayerPlugin.kt` (`@PluginMethod takeFailures`: returns `{items}` and clears them)
- Modify: `src/lib/native.ts` (`takeFailures(): Promise<{ items: { id: string; why: string; at: number }[] }>`)
- Modify: `src/App.tsx` (on start and on each new open, if native: take the failures and report each one)
- Test: `android/app/src/test/java/com/dpk/brook/FailureLogTest.kt` (a pure `FailureLog` class holding the list logic: append, cap at 50, take-and-clear)

**Interfaces:**
- Consumes: `reportPlayFailure` (Task 4), `nextOpenedAt` (Task 5).
- Produces: `class FailureLog(private val load: () -> String?, private val save: (String) -> Unit) { fun add(id: String, why: String, at: Long); fun take(): List<Failure> }`

- [ ] **Step 1: Write the failing test.** Adding 51 entries keeps the last 50. `take()` returns them and a second `take()` returns an empty list.
- [ ] **Step 2:** Run `.\gradlew.bat testDebugUnitTest --tests com.dpk.brook.FailureLogTest`. Expected: FAIL.
- [ ] **Step 3:** Implement `FailureLog` (JSON in SharedPreferences), the plugin method and the JS wiring.
- [ ] **Step 4:** Run the same test (PASS), `.\gradlew.bat assembleDebug`, `npm test` and `npm run build`.
- [ ] **Step 5:** Commit `feat: report songs that failed to play`.

### Task 7: Ship and check on the server

- [ ] **Step 1:** Back up `/opt/automix/app` and `/opt/automix/automix.db` to `/opt/automix/backup-ready-<timestamp>`. Copy `server/automix/*.py` and restart `automix`. **This needs the user's explicit "deploy it"**, together with the web deploy (the same backup rules as in `docs/OPERATIONS.md`).
- [ ] **Step 2:** Check that `GET /automix/library-status` (with the local bearer) returns `hidden: []` and `stuck: []`, so all 223 songs stay visible.
- [ ] **Step 3:** Copy a short test FLAC into `/srv/music`. Check that it stays in `hidden` until `stage=ready`, then leaves `hidden`. Copy a truncated FLAC and check that it shows in `stuck` at once with "the file is damaged". Remove both files and rescan.
- [ ] **Step 4:** Document the `songs` table, the play check and the endpoints in `docs/OPERATIONS.md`. Commit.
