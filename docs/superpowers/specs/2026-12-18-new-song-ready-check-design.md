# New songs appear only when ready, and a notice when one is stuck

Date: 2026-12-18. Status: waiting for approval.
Companion to `2026-12-18-songs-vinyl-card-slide-design.md` (approved).

## Why

- A new song from Drive shows up in Brook about 15 minutes after the midnight sync. At that point the server hasn't finished preparing it: the analysis isn't done, and nobody has checked that it plays.
- The user wants new songs to appear only once they're fully processed.
- If a song isn't ready within 3 days, the user wants a notice when they open the app or the website.
- The user also wants the 2026-12-18 problem (a song that won't play) to never reach them again.

## How it works today

1. At midnight, `sync-music.sh` copies Drive into `/srv/music`. It then runs `analyze.py` and asks AutoMix to rescan (`POST /automix/rescan`).
2. Navidrome indexes new files every 15 minutes. `getAllSongs` (search3) lists them straight away, and the app shows them. The app saves the list (`loadSongsCache`/`saveSongsCache`) and shows the saved copy first.
3. AutoMix analyses every file: beat grid, key, loudness, energy, and vocals (Demucs, which is slow). A file counts as **done** (`_prune_and_link`) when all of these hold:
   - it has the current `ANALYSIS_VERSION`;
   - its `file_sig` hasn't changed;
   - its vocals came from Demucs, or Demucs has used up `MAX_DEMUCS_ATTEMPTS`.
   `navidrome_id` links a row to the Navidrome song.
4. Gaps:
   - A file whose analysis throws an error gets **no row at all**. It is only kept in an in-memory `failed` set, so nobody ever hears about it.
   - Nothing records when a file was first seen.
   - Nothing checks that a song actually plays.

## Goals

1. A song new to the library stays hidden in Brook (web and Android) until it is ready:
   - Navidrome has indexed it;
   - the AutoMix analysis is done (the existing rule);
   - the **play check** has passed;
   - its covers are in the cover cache.
2. If a new song is still not ready **3 days** after the server first saw it, Brook shows a notice each time it's opened: the song's name, the step it's stuck on, and Dismiss / Retry now.
3. If a song fails to play in Brook, the server hears about it, and the same notice tells the user. A broken song never just disappears quietly.
4. While new songs are being prepared, a small line in the Library says "N new songs getting ready".

## Non-goals

- Hiding unready songs from other Subsonic apps. Brook only.
- Changing how the Drive copy works (`rclone sync`, `--max-delete 5`).
- Making the analysis faster.

## Anti-goals

- An empty or shrunken Library because AutoMix is down or slow. On any error, show every song, as today.
- A song you already have disappearing while it is re-analysed. For example, the file was replaced on Drive, or `ANALYSIS_VERSION` went up. Only songs that have **never** been ready are hidden.
- A notice that nags about nothing, or that can't be acted on.

## Approaches considered

- **A. AutoMix keeps a ready list, and Brook hides the rest. Picked by the user.** It adds the play check and failure reporting, and doesn't touch the Drive copy.
- **B. A holding folder that files move out of when ready.** Dropped: it breaks `rclone sync` mirroring, the Drive-deletion flow and the 5-file deletion limit.
- **C. A "ready" playlist in Navidrome.** Dropped: fragile, and playlists aren't meant for this.

## Design

### Server (AutoMix)

**A new table `songs`**, one row per audio file on disk:
- `path`
- `first_seen`: set once, the first time the scan sees the file.
- `ready_at`: set the first time everything below passes, and never cleared.
- `stage`: one of `waiting`, `analysing`, `play-check`, `covers`, `ready`, `failed`.
- `error`: the last error, in plain words.
- `attempts`

The analysis's `except` path now writes its error into `stage` and `error` instead of only the in-memory set.

**Play check** (new module `play_check.py`), run once per new or replaced file, after its analysis:
- Decode the whole file once to catch broken files: `ffmpeg -v error -i <file> -f null -`, where any error output fails the check.
- Convert a 20-second piece with Navidrome's own `opus audio` command at 320 kbps, and with its MP3 command at 128 kbps. The check reads both commands from `navidrome.db` (read-only), so it always matches what Navidrome will run. Each must give non-empty output with no error.
- A failure sets `stage=failed` with a plain reason, such as "the file is damaged near 2:31" or "can't be converted for High quality".

**Covers:** once the play check passes, warm that song's covers at 64, 80, 96 and 512 using the existing `cover_cache.warm` logic for one id. Then the song is `ready`.

**Endpoints** (with `require_user`, as the others):
- `GET /automix/library-status` returns:
  - `hidden`: the Navidrome ids of songs never ready;
  - `preparing`: how many are being prepared;
  - `stuck`: songs not ready 72 h after `first_seen`, or `failed`, each with `{id, title, artist, since, stage, error}`;
  - `play_failures`: songs reported in the last 7 days, each with `{id, title, count, last}`.
- `POST /automix/retry {id}`: resets `attempts` and `stage`, puts the song at the front of the queue, and starts a rescan.
- `POST /automix/play-failure {id, reason}`: records a failed play. The same song is counted at most once per hour.

**Ids of hidden songs:** `hidden` is built from Navidrome's full path-to-id list (`navidrome_ids()`) minus the paths with a `ready_at`. A song Navidrome indexed before AutoMix's next scan has seen the file is therefore hidden too.

**Existing library:** on first start after the deploy, every file that is already **done** gets `first_seen = ready_at = now`, so none of today's 223 songs disappear.

### App (web, so the Android app gets it too)

- After `getAllSongs`, fetch `library-status`. Hide the `hidden` ids from the Library, shuffle and search.
- Save the status with the song list, so the saved list shown at start is already filtered.
- If the fetch fails, show everything.
- Show the "N new songs getting ready" line at the top of the Library when `preparing > 0`.
- **Notice:**
  - It shows once per app open (each page load, or a return after more than 30 minutes away) when `stuck` or `play_failures` isn't empty.
  - For a stuck song it says "A new song is stuck", then the title and artist, how long it has waited, the plain stage and error, and Dismiss / Retry now.
  - For play failures it says "N songs failed to play this week" and lists them.
  - Dismiss hides it until the next open.
- **Play failures:**
  - The web player reports a song to `play-failure` when it skips it.
  - The native `PlaybackService.skipSong` keeps a small list of skipped ids and reasons. JS reads the list (a new plugin call) and reports it the next time the app is open, then clears it.

### Sync script

No change is needed: the existing rescan call starts the work. The `songs` table carries `first_seen` across scans and restarts.

## My calls (please check)

1. A song that **fails the play check** shows in the notice **right away**, not after 3 days. Waiting won't fix a damaged file, and you can replace it on Drive straight away. Songs that are only slow still wait 3 days.
2. "Ready" includes the slow vocal separation, as agreed. If Demucs keeps failing, the existing rule accepts the backup vocal result after `MAX_DEMUCS_ATTEMPTS`, so a song can't get stuck on vocals for ever.
3. A replaced file (same path, new content) stays visible with its old analysis while it is re-checked. If its new play check fails, it shows in the notice.

## Left to the builder

- The exact table migration and the queue order inside `_scan`.
- The plugin call name for native skipped songs.
- Notice styling within Brook's existing look (see the mockup shown in the conversation).

## Testing

- Server unit tests:
  - the ready rule;
  - existing songs are marked ready on migration;
  - the play check passes a good file and fails a truncated file;
  - `library-status` lists stuck songs after 72 h;
  - retry resets the song;
  - failures are counted at most once per hour.
- App:
  - hidden ids are filtered from the list, shuffle and search;
  - everything is shown when the fetch fails;
  - the notice shows once per open and Dismiss works.
- On the server: drop a test file into `/srv/music`. Check that it stays hidden until it is ready, then appears. Check that a damaged copy gets the notice.
