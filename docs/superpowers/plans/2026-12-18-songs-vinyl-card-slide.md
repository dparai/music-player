# Skipped songs, vinyl placeholder, card slide and swipe: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** High-quality songs are never skipped because of a wrong size. Songs without art show a vinyl record. On the playing screen, a song change slides the covers like cards, and a sideways swipe changes songs.

**Architecture:**
- Web: drop the size estimate and rename the native cache key.
- Native: a 416 drops the bad cached copy and retries once.
- A pure `hasArt` rule plus a `VinylArt` SVG replace the 300 KB placeholder everywhere.
- A new `CoverStack` component owns the two-cover card slide (Web Animations API) and the finger-following swipe. The pure maths lives in `coverSlide.ts`, so it can be tested.

**Tech Stack:** React 19, TypeScript, Vite, `node --test` (tests/*.test.ts), Kotlin + Media3 1.8, JUnit (android/app/src/test).

**Spec:** `docs/superpowers/specs/2026-12-18-songs-vinyl-card-slide-design.md`

## Global Constraints

- The slide is 380 ms with `cubic-bezier(0.22, 1, 0.36, 1)`, and a 16 px gap between covers.
- The outgoing cover fades to 0 over the last half and shrinks to `scale(0.96)`.
- Wait at most 150 ms for the incoming image to decode.
- Title: the old text fades out over 120 ms. The new title rises 6 px and fades in, 80 ms after the cover starts. The artist follows 60 ms later.
- Swipe:
  - it commits past 35 % of the cover width, or on a flick over 0.5 px/ms;
  - a drag that doesn't commit springs back in 240 ms;
  - at the ends of the queue the cover moves one third of the finger's distance;
  - the first 6 px of movement decide whether it's a sideways or a downward gesture;
  - it is off at `min-width: 900px`.
- No slide (instant swap or a 200 ms crossfade) on first render, while `document.hidden`, with `prefers-reduced-motion`, while lyrics are open, or during the Library view transition.
- Only `transform` and `opacity` animate. At most two covers are in the DOM.
- A cover id ending in `_0` (or an empty one) means no art. Never request `getCoverArt` for it.
- Native: one 416 retry per song, then skip as today.
- Cache key prefix `tc2:` replaces `tc:`.

## Review Focus

1. Tapping Next 5 times fast: the cover ends on the right song, with no stuck half-slid cover and never more than two covers in the DOM. Tested in Task 5.
2. A swipe that starts sideways and then goes down stays a song swipe, and a downward swipe still opens the Library. Tested in Task 6 (`classifyGesture`).
3. Swiping at the first song (no previous) springs back and never calls `onPrev`. Tested in Task 6 (`rubberBand`, `swipeDecision` with `canGo=false`).
4. The next song's cover hasn't loaded on a slow network: the slide still runs on time, showing the vinyl/tint, and the image fades in later. Tested in Task 5 (`decodeWithin` timeout).
5. A song whose 416 retry also fails is skipped once, and the player doesn't loop forever. Tested in Task 2 (`RetryPolicy`).

---

### Task 1: No size guess, new cache key

**Files:**
- Modify: `src/lib/subsonic.ts` (`streamUrl`, drop `estimateContentLength` and its comment)
- Modify: `src/lib/nativeItem.ts` (`cacheKey`: `tc:` → `tc2:`)
- Test: `tests/streamUrl.test.ts` (new)

**Interfaces:**
- Produces: `streamUrl(...)` keeps its current signature. `toNativeItem(...).cacheKey` is `tc2:${id}|${format}|${bitrate}` for transcodes, and `orig:${id}` is unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
test("a transcoded stream URL carries no size estimate", () => {
  const u = new URL(streamUrl(creds, "abc", { format: "opus", maxBitRate: 320 }), "https://x");
  assert.equal(u.searchParams.get("estimateContentLength"), null);
  assert.equal(u.searchParams.get("format"), "opus");
});
test("transcode cache keys use the tc2 prefix", () => {
  assert.match(toNativeItem(song, creds, "high", "opus").cacheKey, /^tc2:abc\|opus\|320$/);
});
```

(`window.location` may need a stub for `absolute()`, as other tests do; reuse their setup.)

- [ ] **Step 2:** Run `npm test`. Expected: both new tests FAIL.
- [ ] **Step 3:** Make the two edits.
- [ ] **Step 4:** Run `npm test`. Expected: all pass.
- [ ] **Step 5:** Commit `fix: stop asking Navidrome to guess transcode sizes; new native cache key`.

### Task 2: Native player drops a bad copy on a 416 and retries once

**Files:**
- Create: `android/app/src/main/java/com/dpk/brook/RetryPolicy.kt`
- Modify: `android/app/src/main/java/com/dpk/brook/PlaybackService.kt` (`recover`, around line 288)
- Modify: `android/app/src/main/java/com/dpk/brook/Prefetcher.kt` (the `catch`, around line 45)
- Test: `android/app/src/test/java/com/dpk/brook/RetryPolicyTest.kt`

**Interfaces:**
- Produces:
  - `class RetryPolicy { fun on416(mediaId: String): Boolean; fun reset(mediaId: String) }`. `on416` returns true the first time for an id (drop the copy and retry) and false after that (skip). `reset` runs when a song plays fine (`STATE_READY`) or the item changes.
  - `BrookMedia.dropCached(key: String)` calls `streamCache.removeResource(key)` inside try/catch.

- [ ] **Step 1: Write the failing test**

```kotlin
@Test fun firstFourSixteenRetriesSecondSkips() {
    val p = RetryPolicy()
    assertTrue(p.on416("a")); assertFalse(p.on416("a")); assertTrue(p.on416("b"))
    p.reset("a"); assertTrue(p.on416("a"))
}
```

- [ ] **Step 2:** Run `cd android; .\gradlew.bat testDebugUnitTest --tests com.dpk.brook.RetryPolicyTest`. Expected: FAIL (class missing).
- [ ] **Step 3: Implement `RetryPolicy` and `BrookMedia.dropCached`, then wire them in.**
  - In `recover`: when `code == 416` and `policy.on416(currentMediaId)`, call `BrookMedia.dropCached(currentItem.localConfiguration?.customCacheKey)`, then `player.prepare()`.
  - Otherwise, fall through to the existing skip path.
  - In `Prefetcher`'s catch: when `e.responseCode == 416`, call `BrookMedia.dropCached(key)` and continue.
- [ ] **Step 4:** Run the same test command. Expected: PASS. Then run `.\gradlew.bat assembleDebug`. Expected: BUILD SUCCESSFUL.
- [ ] **Step 5:** Commit `fix(android): a 416 drops the cached copy and retries once`.

### Task 3: `hasArt` rule and `VinylArt`

**Files:**
- Create: `src/lib/coverArt.ts`
- Create: `src/components/VinylArt.tsx` (+ styles in `src/components/VinylArt.module.css`)
- Test: `tests/coverArt.test.ts`

**Interfaces:**
- Produces:
  - `hasArt(coverArt: string | undefined | null): boolean`. False for empty, and for ids matching `/_0$/`.
  - `vinylTint(seed: string): string`. A stable pick from `VINYL_TINTS`, a fixed list of 6 hex colours that sit well on `--bg #08080c`.
  - `<VinylArt seed={songId} className? />`: a square SVG with a dark disc, thin grooves, the tinted label, a spindle hole and one highlight arc. It fills its box, with a 22 px radius on the playing screen via `className`.

- [ ] **Step 1: Write the failing tests**

```ts
test("ids ending in _0 have no art", () => {
  assert.equal(hasArt("al-d6f2e67009217f02d8478bb0b35d0c03_0"), false);
  assert.equal(hasArt(""), false); assert.equal(hasArt(undefined), false);
  assert.equal(hasArt("mf-d8b97cbe824dc516b6038182cbe0e59f_6b1b9140"), true);
});
test("vinyl tint is stable per seed and from the palette", () => {
  assert.equal(vinylTint("abc"), vinylTint("abc"));
  assert.ok(VINYL_TINTS.includes(vinylTint("xyz")));
});
```

- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement `coverArt.ts` (a string hash mod the palette length) and `VinylArt.tsx`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: vinyl placeholder for songs without cover art`.

### Task 4: Use the vinyl everywhere, plus native artwork

**Files:**
- Modify: `src/components/Library.tsx:356`, `src/components/MiniPlayer.tsx:35`, `src/components/NowPlaying.tsx` (`coverSrc` memo at about line 1420 and the placeholder at about line 1540), `src/App.tsx:234` (accent: `null` when no art)
- Modify: `src/lib/nativeItem.ts` (`artUrl: hasArt(song.coverArt) ? … : null`)
- Modify: `android/app/src/main/java/com/dpk/brook/BrookPlayerPlugin.kt` (item metadata, about line 346)
- Create: `android/app/src/main/res/drawable-nodpi/vinyl_art.png` (512×512, rendered from `VinylArt` with the first tint)
- Test: extend `tests/streamUrl.test.ts` with `toNativeItem` for a `_0` song

**Interfaces:**
- Consumes: `hasArt`, `VinylArt` from Task 3.

- [ ] **Step 1: Write the failing test.** `toNativeItem({...song, coverArt: "al-x_0"}, …).artUrl === null`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3: Wire it in.**
  - Every `coverArtUrl(creds, song.coverArt, …)` call site renders `<VinylArt seed={song.id}>` when `!hasArt(song.coverArt)`.
  - Native: when `artUrl` is empty, call `meta.setArtworkData(<bytes of R.drawable.vinyl_art>, MediaMetadata.PICTURE_TYPE_FRONT_COVER)`. Read the bytes once and keep them.
- [ ] **Step 4:** Run `npm test` and `npm run build`. Expected: pass, no type errors. In the preview, the "Isa" row shows the vinyl and the network panel shows no `getCoverArt` request for `_0` ids.
- [ ] **Step 5:** Commit `feat: show the vinyl for songs without art, including the lock screen`.

### Task 5: Card slide on song change

**Files:**
- Create: `src/lib/coverSlide.ts`
- Create: `src/components/CoverStack.tsx` (+ `CoverStack.module.css`)
- Modify: `src/components/NowPlaying.tsx` (replace the `<CoverImg key={coverSrc}>` block at about line 1538; record the direction in `onNext`/`onPrev`/auto-advance; animate `.songInfo`)
- Modify: `src/components/NowPlaying.module.css` (drop `.cover { animation: fadeIn }` for the stack)
- Test: `tests/coverSlide.test.ts`

**Interfaces:**
- Produces (in `coverSlide.ts`):
  - `type SlideDir = 1 | -1 | 0`, where 0 means no slide.
  - `slideMode(o: { first: boolean; hidden: boolean; reducedMotion: boolean; lyricsOpen: boolean; morphing: boolean }): "slide" | "fade" | "none"`
  - `slideFrames(dir: 1 | -1, widthPx: number): { out: Keyframe[]; in: Keyframe[] }`, using the constraint values.
  - `decodeWithin(img: HTMLImageElement, ms: number): Promise<boolean>`. False on a timeout or an error, and it never rejects.
  - `SLIDE_MS = 380`, `SLIDE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)"`, `GAP_PX = 16`
- Produces (component): `<CoverStack songId art={{src: string | null, seed: string}} dir={SlideDir} mode={"slide"|"fade"|"none"} next?={{src, seed}} prev?={{src, seed}} />`
  - It keeps at most two layers.
  - A new song during a slide calls `.finish()` on the running exit and starts the new slide from the current transform.
  - It preloads the `next` and `prev` images (`new Image()` + `decode()`).

- [ ] **Step 1: Write the failing tests**

```ts
test("slide mode", () => {
  const base = { first: false, hidden: false, reducedMotion: false, lyricsOpen: false, morphing: false };
  assert.equal(slideMode(base), "slide");
  assert.equal(slideMode({ ...base, first: true }), "none");
  assert.equal(slideMode({ ...base, hidden: true }), "none");
  assert.equal(slideMode({ ...base, reducedMotion: true }), "fade");
  assert.equal(slideMode({ ...base, lyricsOpen: true }), "none");
  assert.equal(slideMode({ ...base, morphing: true }), "none");
});
test("forward slide: new cover enters from the right, old leaves left and shrinks", () => {
  const f = slideFrames(1, 300);
  assert.equal(f.in[0].transform, "translateX(316px)");
  assert.equal(f.out.at(-1)!.transform, "translateX(-316px) scale(0.96)");
  assert.equal(f.out.at(-1)!.opacity, 0);
});
test("decodeWithin resolves false on timeout", async () => {
  const img = { decode: () => new Promise(() => {}) } as unknown as HTMLImageElement;
  assert.equal(await decodeWithin(img, 20), false);
});
```

- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement `coverSlide.ts`, then `CoverStack`, then wire it into NowPlaying.
  - Set a `slideDirRef` in `onNext` (1), `onPrev` (-1) and auto-advance (1) before calling the parent.
  - Pass `next` and `prev` art from `nextSong` / `queueBefore.at(-1)`.
  - Animate the title and artist with the Web Animations API, using the constraint delays.
- [ ] **Step 4:** Run `npm test` and `npm run build`. Then, in the preview:
  - Next, Previous, 5 fast taps, automatic song end, network throttled to Slow 3G, `prefers-reduced-motion` emulated, lyrics open.
  - Check `document.querySelectorAll('[data-cover-layer]').length <= 2` at all times.
- [ ] **Step 5:** Commit `feat: card slide between covers on song change`.

### Task 6: Swipe the cover to change songs

**Files:**
- Modify: `src/lib/coverSlide.ts`
- Modify: `src/components/CoverStack.tsx` (`dragTo(px)`, `release(commit, dir)`)
- Modify: `src/components/NowPlaying.tsx` (`coverDown`/`coverMove`/`coverUp`, at about lines 186–211)
- Test: `tests/coverSlide.test.ts`

**Interfaces:**
- Produces:
  - `classifyGesture(dx: number, dy: number): "pending" | "sideways" | "down" | "ignore"`. It returns "pending" until `max(|dx|, |dy|) >= 6`. After that it is sideways when `|dx| > |dy|`, down when `dy > 0`, and ignore otherwise.
  - `rubberBand(dx: number, canGo: boolean): number`. Returns `dx` when `canGo`, otherwise `dx / 3`.
  - `swipeDecision(dx: number, widthPx: number, velocityPxPerMs: number, canGo: boolean): "commit" | "back"`
  - `CoverStack` gets `dragTo(px: number)` and `release(commit: boolean, dir: 1 | -1)` through a ref. A commit finishes over `SLIDE_MS × remaining / width`, and "back" takes 240 ms.

- [ ] **Step 1: Write the failing tests**

```ts
test("gesture is decided after 6px and then by the dominant axis", () => {
  assert.equal(classifyGesture(3, 2), "pending");
  assert.equal(classifyGesture(-10, 4), "sideways");
  assert.equal(classifyGesture(2, 9), "down");
  assert.equal(classifyGesture(1, -9), "ignore");
});
test("swipe commits past 35% or on a flick, never when it cannot go", () => {
  assert.equal(swipeDecision(-110, 300, 0.1, true), "commit");
  assert.equal(swipeDecision(-60, 300, 0.7, true), "commit");
  assert.equal(swipeDecision(-60, 300, 0.2, true), "back");
  assert.equal(swipeDecision(-200, 300, 2, false), "back");
});
test("rubber band at the ends", () => {
  assert.equal(rubberBand(90, false), 30);
  assert.equal(rubberBand(90, true), 90);
});
```

- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement the three functions, then extend the pointer handlers.**
  - In `coverMove`, classify once per drag and keep the result.
  - "down" runs the existing Library code unchanged.
  - "sideways" captures the pointer and calls `stack.dragTo(rubberBand(dx, canGo))`. `canGo` is `nextSong != null` for a left drag, and `queueBefore.length > 0` for a right drag.
  - `coverUp` decides with `swipeDecision`. On a commit it calls `release(true, dir)`, then `onNext()` or `onPrev()` with `slideDirRef` already set, so Task 5 doesn't animate a second time.
  - Keep the `min-width: 900px` early return.
- [ ] **Step 4:** Run `npm test` and `npm run build`. Then, in the mobile preview (`resize_window` preset mobile):
  - a short drag springs back;
  - a long drag or a flick changes the song;
  - a down drag opens the Library;
  - a drag at the first song rubber-bands.
- [ ] **Step 5:** Commit `feat: swipe the cover to change songs`.

### Task 7: Ship and check

- [ ] **Step 1:** Build the web app. Back up `/var/www/brook` to `/opt/automix/backup-pwa-<timestamp>` and deploy `dist/`, as in `docs/OPERATIONS.md`. **This needs the user's explicit "deploy it".**
- [ ] **Step 2:** Build the release APK (`npm run build; npx cap sync android; cd android; .\gradlew.bat assembleRelease`) and hand `android/Brook.apk` to the user.
- [ ] **Step 3:** On the phone, at High quality, play Edgerunner, Boulevard of Broken Dreams, Isa, Otherside, Wild Ones and Love Me Not. Expected: each plays, and no new `httpStatus=416` appears in `journalctl -u navidrome`.
- [ ] **Step 4:** Update `docs/OPERATIONS.md` (Known issues: the 416 cause and fix). Commit.
