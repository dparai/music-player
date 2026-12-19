# Skipped songs, vinyl placeholder, card-slide song change

Date: 2026-12-18. Status: waiting for approval.

## Why

- Some songs never play at High quality. The app skips them, both in the Android app and on the website.
- Covers sometimes load slowly in the app. Songs without art download a 300 KB placeholder.
- On a song change, the cover just pops in. The user wants a smooth card slide.

## What we found

- **Skipped songs.** `streamUrl` (`src/lib/subsonic.ts`) asks Navidrome for `estimateContentLength=true`. The first reply for a song the server hasn't converted yet claims a size of 320 kbps × duration. The real Opus file is a little bigger or smaller: Edgerunner is 6,928,521 bytes real against 7,211,600 claimed.
  - The player then asks for a byte range that doesn't exist and gets a 416. `PlaybackService.recover` skips the song.
  - The 12 cases in 30 days were all `format=opus&maxBitRate=320`.
  - The Android prefetcher stores the song in the phone's stream cache with the claimed length, so the bad copy stays on the phone.
- **Slow covers.** Exactly 12 cover ids end in `_0` (`al-…_0`). Navidrome serves those as its 300 KB placeholder PNG at every size. Every other cover is 16 KB or less at 80 px.
- **The cover today.** `<CoverImg key={coverSrc}>` remounts on each change and fades in (`.cover { animation: fadeIn }`). The background blur already crossfades.
  - `.coverWrap` already has a swipe-down gesture (go to Library), `will-change: transform`, and the `brook-art` view-transition name used for the morph into the Library.

## Goals

1. A High-quality song never gets skipped because of a wrong size.
2. Songs with no art show a vinyl record, drawn by the app, with nothing to download.
3. Changing songs slides the covers like cards: smooth, never blank, never janky on the phone.

## Non-goals (this round)

- The other speed ideas: bundling the app's screens into the APK, converting the next song early, and shrinking covers on the server. They can follow later.
- Animating covers in the mini player and the Library rows. They keep their current fade.
- Changing the Redis cover cache.

## Anti-goals

- A slide that shows an empty frame because the image hasn't loaded yet.
- Animation running while the phone is locked, or fighting the morph into the Library.
- A fix that skips more songs than today. Retrying must be bounded.

## Approaches considered

**Songs.** A: web-only (drop the size guess, and change the phone's cache key so old bad copies are ignored). B: A, plus the app deletes a bad copy and retries on a 416. C: A, plus the app waits for the server's conversion like the website does.
**Picked: B** (user's choice). It fixes today's songs from the web side and adds a safety net, at the cost of a new APK. C was too much native work and adds a wait before songs start.

**No-art placeholder.** Server shrinks the image, the app draws its own, or real art is added to the files.
**Picked: the app draws a vinyl record** (user's choice). It's instant and needs no server change.

**Song change.** Card slide, crossfade with zoom, or vinyl swap (shown as live mockups).
**Picked: card slide** (user's choice).

## Design

### 1. Skipped songs (web + native, needs a new APK)

- `src/lib/subsonic.ts`: remove `estimateContentLength` from `streamUrl`. The website already waits for the conversion (`whenSeekable`), so it gets real sizes.
- `src/lib/nativeItem.ts`: change the cache key prefix `tc:` to `tc2:`. The phone then ignores copies stored with a wrong length, and its LRU evictor removes them. This part ships with the web deploy, before any APK.
- Native `PlaybackService.recover`: on an HTTP 416, remove that item's stream-cache entry (`streamCache.removeResource(customCacheKey)`), then prepare again, once per song. A second failure skips, as today.
- Native `Prefetcher`: on a 416, remove that key's cache entry and go on to the next song.
- Queues saved before the change (`QueueStore`) still hold old URLs. The native retry covers them.

### 2. Vinyl placeholder

- A `VinylArt` SVG component: a dark disc with thin grooves, a centre label, a spindle hole, and one soft highlight arc.
  - The label colour comes from a hash of the song id, picked from a small fixed palette, so the 12 songs don't all look the same.
  - It matches the cover's 22 px radius and shadow.
- A song has no art when `coverArt` is empty or ends in `_0`. For those, the app never requests `getCoverArt`. This applies on the playing screen (replacing today's note icon), the mini player and Library rows.
- Lock screen and notification: when there is no art, the native side sets a bundled vinyl image (a drawable) as the artwork.

### 3. Card slide on song change (playing screen)

- **Motion:** the outgoing cover moves out to one side as the incoming cover moves in from the other, with a 16 px gap between them.
  - 380 ms, `cubic-bezier(0.22, 1, 0.36, 1)`.
  - The outgoing cover also fades to 0 over the last half and shrinks to `scale(0.96)`.
  - Only `transform` and `opacity` animate. Run it with the Web Animations API on the cover elements; at most two covers are in the DOM.
- **Direction:** Next and an automatic song change go forward (new cover from the right). Previous goes back (from the left). NowPlaying records the direction in a ref just before it asks for the song change.
- **Never blank:**
  - The next song's 512 px cover is preloaded in the background (`new Image()` + `decode()`) while the current song plays.
  - On a change, the slide waits up to 150 ms for the incoming image to decode.
  - If it still isn't ready, the slide runs with the vinyl/tinted frame, and the image fades in on top when it loads.
- **Interruptible:** a tap during a slide finishes the current exit at once (no restart from the edge), and the newest cover slides in from where things are.
- **Title and artist:** the old text fades out over 120 ms. The new title rises 6 px and fades in, starting 80 ms after the cover. The artist follows 60 ms later.
- **No slide** (instant swap or a 200 ms crossfade instead):
  - on first load;
  - while the page is hidden (locked phone);
  - with `prefers-reduced-motion`;
  - while lyrics are open (cover collapsed);
  - during the view-transition morph to or from the Library.
- The swipe-down-to-Library gesture keeps working. The slide runs on an inner layer so the two transforms don't clash.

### 4. Swipe the cover to change songs (user's choice)

- **Dragging:** a sideways drag on the cover moves it with the finger, 1:1.
  - The neighbouring cover (next on a left drag, previous on a right drag) peeks in from the edge, 16 px away, already preloaded.
  - Past the first or last song, the drag gets resistance (one third of the finger's movement) and springs back.
- **Letting go:**
  - Past 35% of the cover width, or a flick faster than 0.5 px/ms, the slide finishes from where the finger left it. It uses the same easing, with the duration scaled to the distance left.
  - Otherwise the covers spring back in 240 ms.
- **Choosing the gesture:** the existing `coverDown/Move/Up` handlers decide by the first 6 px of movement. Mostly sideways means a song swipe; mostly downward means the Library swipe, as today. Once a gesture is chosen, it stays for that drag.
- **Desktop:** the swipe is off on desktop (≥ 900 px), like the Library swipe.
- **Same rules as the buttons:** the swipe triggers the same Next and Previous actions, so crossfade, queue and repeat behave exactly as with the buttons.

## Left to the builder

- The exact palette for vinyl labels, and the drawing details.
- The structure of the inner layer for the slide versus `coverWrap`'s drag transform.
- How to reproduce the 416 in the test rig: the fake Subsonic server sends a `Content-Length` larger than the body, then answers 416 past the real end.

## Testing

- Unit: `streamUrl` has no size estimate. `nativeItem` uses the `tc2:` key. A no-art check for `_0` ids. Vinyl colour is the same for the same id.
- Native: a 416 removes the cache entry and retries once, then skips.
- In the browser preview: swipe left and right (short drag springs back, long drag or flick changes the song, a down drag still opens the Library), next, previous, rapid taps, automatic change, a slow image (throttled), reduced motion, lyrics open.
- On the phone: the six songs that failed on 2026-12-18 play at High. The slide is smooth on the Galaxy S24 Ultra.
