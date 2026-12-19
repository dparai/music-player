# Brook: how it runs on the server

Everything that lives outside this repo's source files but that Brook depends on.
Host: Oracle Cloud Always Free ARM VM (2 cores, 12 GB RAM). Real address: `<your-domain>` (set as `BROOK_SERVER` in `.env.local` for `npm run dev`).

## Layout

| What | Where |
|---|---|
| The app (built `dist/`) | `/var/www/brook` (owned by `www-data`) |
| Navidrome (music server, Subsonic API) | `127.0.0.1:4533`, proxied as `/rest/*` |
| AutoMix (analysis API) | `127.0.0.1:8000`, proxied as `/automix/*`; code in `/opt/automix/app`, database `/opt/automix/automix.db` |
| Old BPM/key file | `/opt/brook-analysis/analysis.json`, served as `/api/analysis.json` |
| Music | `/srv/music` (a mirror of the Google Drive folder `My Music`) |
| Nightly job | `~/sync-music.sh`, cron `0 0 * * *`; log `~/music-sync.log` |
| Dynamic DNS | `~/duckdns/duck.sh`, cron every 5 minutes |

## Caddy (the Brook site block in `/etc/caddy/Caddyfile`)

```
<your-domain> {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "SAMEORIGIN"
    }

    # Compress text only: app files and JSON. Never audio or images (already
    # compressed, and compressing a stream would break byte-range seeking).
    @compressible path / *.html *.js *.css *.json *.svg *.webmanifest /automix/* /api/analysis.json
    encode @compressible zstd gzip

    handle /rest/* { reverse_proxy 127.0.0.1:4533 }
    handle /api/analysis.json {
        header Access-Control-Allow-Origin *
        header Content-Type application/json
        root * /opt/brook-analysis
        rewrite * /analysis.json
        file_server
    }
    handle /automix/* { reverse_proxy 127.0.0.1:8000 }

    handle {
        root * /var/www/brook
        # Files with a hash in the name never change: cache them for a year.
        @hashed path /assets/*
        header @hashed Cache-Control "public, max-age=31536000, immutable"
        @icons path /icon-192.png /icon-512.png /icon.svg
        header @icons Cache-Control "public, max-age=86400"
        # The page, service worker and manifest are re-checked on every visit.
        @shell {
            not path /assets/* /icon-192.png /icon-512.png /icon.svg
        }
        header @shell Cache-Control "no-cache"
        try_files {path} /index.html
        file_server
    }
}
```

Effect: the 277 KB app file is about 92 KB over the wire. Check a change with
`sudo -u caddy caddy validate --config <file> --adapter caddyfile` before `sudo systemctl reload caddy`.

## Navidrome

`/var/lib/navidrome/navidrome.toml` sets `MusicFolder = '/srv/music'`, `ScanSchedule = '@every 15m'` and
`ImageCacheSize = "1.5GB"` (the default 100 MB was full and kept throwing covers away).

The Opus transcode (High / Normal / Data saver on phones that play Ogg Opus) is the `opus audio` row of the
`transcoding` table in `/var/lib/navidrome/navidrome.db`. Since 2026-11-21 its command is

```
ffmpeg -i %s -ss %t -map 0:a:0 -b:a %bk -v 0 -af aresample=resampler=soxr:precision=28:osf=flt:osr=48000 -ac 2 -c:a libopus -f opus -
```

- Opus is always 48 kHz, so a 44.1 kHz song is resampled. ffmpeg's default resampler left a spur only 44 dB below a
  19 kHz test tone; soxr at precision 28 leaves it 66.7 dB below, and `osf=flt` keeps the 16-bit sources in float
  until the encoder instead of rounding them to 16 bits first.
- `-ac 2`: libopus refuses 320 kbps for a mono file (its limit is 256 kbps per stream), so mono songs failed at High;
  a 5.1 file is mixed down to stereo.
- Back up before editing (`sqlite3` is not installed; use Python's `sqlite3.Connection.backup`). A transcode already in
  Navidrome's cache keeps the old command's output until it is evicted (the key does not include the command).
- The MP3 row (Safari before 18.4) is unchanged: LAME takes 44.1 and 48 kHz as they are.

## Cover art in Redis

`GET /rest/getCoverArt` is answered by AutoMix (`cover_cache.py`), not Navidrome. A hit comes from Redis memory; a miss is fetched from Navidrome with the caller's own credentials, stored (90 days) and served with `Cache-Control: immutable` plus an ETag. If Redis is down, covers are fetched from Navidrome each time. After the first request following a restart, a background pass fetches every song's cover at the sizes the app uses (64, 80, 96, 512).

Setup (not yet applied unless noted in the deploy log):

```
sudo apt install redis-server
# /etc/redis/redis.conf: bind 127.0.0.1 ::1, maxmemory 256mb, maxmemory-policy allkeys-lru, save ""
sudo systemctl restart redis-server
/opt/automix/venv/bin/pip install redis
```

Caddy: add this line **above** `handle /rest/*`: `handle /rest/getCoverArt { reverse_proxy 127.0.0.1:8000 }`. Then copy `server/automix/*.py` and `sudo systemctl restart automix`. Check with `curl -sI "<cover url>"`: `X-Cover-Cache: hit` on the second request. To undo, remove the Caddy line and reload.

## The nightly job (`server/automix/sync-music.sh`)

1. `rclone sync "gdrive:My Music" /srv/music --max-delete 5`: Drive deletions are mirrored; a run that would delete more than 5 files stops, so a renamed, empty or unreachable Drive folder cannot wipe the library.
2. Cover cache cleanup: files in `/var/lib/navidrome/cache/images` that nobody has read for 90 days are deleted, and Navidrome is restarted if any were (it keeps an in-memory index of that cache).
3. `analyze.py`: updates `analysis.json` and drops entries of deleted songs.
4. `POST /automix/rescan`: analyses new or replaced songs and prunes the rest.

## New songs: shown only when ready

AutoMix keeps a `songs` table (in `/opt/automix/automix.db`) with one row per file in `/srv/music`: when it was
first seen, its stage (`waiting`, `analysing`, `play-check`, `covers`, `ready`, `failed`), the last error in plain
words, and `ready_at` (set once, never cleared). Brook hides a song until it has been ready once:

1. AutoMix's analysis (beat grid, key, loudness, vocals; the existing "done" rule).
2. The play check (`play_check.py`): ffmpeg decodes the whole file (damaged = ffmpeg fails, or it decodes under
   97% of the length ffprobe reports), then converts 20 s with Navidrome's own `opus` (320 kbps) and `mp3`
   (128 kbps) commands, read from `navidrome.db`.
3. Its covers are put in Redis (best effort, with the last app login seen; it never blocks a song).

On the first start after this was deployed, every song on disk that Navidrome lists was marked ready, so nothing
disappeared. A file replaced on Drive stays visible while it is checked again. Files AutoMix can't analyse (formats
outside `SUPPORTED_EXTENSIONS`) are never hidden.

Endpoints (Navidrome login headers, as the others):
- `GET /automix/library-status`: `hidden` ids, `preparing` count, `stuck` songs (failed, or not ready 72 h after
  first seen) and `play_failures` (last 7 days). Answers 503 until the first scan after a restart has run; the app
  then shows every song.
- `POST /automix/retry {id}`: resets the song (and its 3-day clock) and queues it; `{"status":"gone"}` if the file
  is no longer there.
- `POST /automix/play-failure {id, reason}`: a song that failed to play (web: decode/unsupported errors; Android:
  songs the player skipped). Counted at most once an hour per song.

The app shows "N new songs getting ready" at the top of the Library, and a notice (once per open) for stuck songs
(with Retry now) and songs that failed to play this week.

## When a song is deleted from Drive

| Data | Removed by | When |
|---|---|---|
| The audio file in `/srv/music` | `rclone sync` | the next midnight run |
| Navidrome's entry, playlists, play counts | Navidrome | its next scan, within 15 min |
| AutoMix `tracks` and `transitions` rows (beat grid, key, cues, loudness) | `_prune_and_link` in `main.py` | the rescan right after the sync |
| `analysis.json` entry | `analyze.py` | the same run |
| Cached lyrics | `cleanup.prune_lyrics_cache`: each cache row records its title and duration and is kept only while a song matches | the same rescan |
| Cover images in the Navidrome cache | age cleanup (step 2 above) | 90 days after the last view |

## Deploying

App: `npm run build`, back up `/var/www/brook` to `/opt/automix/backup-pwa-<timestamp>`, copy `dist/.` in, `chown -R www-data:www-data`.
Before deploying, build the branch and compare the bundle name (`assets/index-<hash>.js`) with the one the live site serves: the same source gives the same name, so a different name means the live site holds changes this branch does not.

Server: copy `server/automix/*.py` to `/opt/automix/app`, `server/analyze.py` to `/opt/brook-analysis`, `server/automix/sync-music.sh` to the server home directory, then `sudo systemctl restart automix`.
Backups of earlier states are in `/opt/automix/backup-*`.

## Known issues

- Fixed 2026-12-18: some songs at High quality were skipped with HTTP 416. The app asked Navidrome to guess each
  transcode's size (`estimateContentLength`); the real Opus file differs, and players asked for bytes past the
  real end. The app no longer asks for the guess, the Android cache key moved to `tc2:` (old copies ignored), and
  the Android player drops a song's cached copy and reloads it once on a 416.

- About 12% of the beat grids (librosa fallback) sit half a beat off, which makes a beat-matched mix gallop. The fix is the neural tracker beat_this (it needs torch, which lives in `/opt/demucs/venv`) and a full re-analysis.
- Phones stream the original files (`format=raw`; 142 of 170 songs are FLAC at about 39 MB). A "Data saver" stream (Opus 128) would cut that to about 4 MB but needs seek testing.
- A free `duckdns.org` name with a login page can be flagged by Google Safe Browsing ("Dangerous site" on phones). A domain of your own avoids the shared reputation.
