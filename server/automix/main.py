"""AutoMix DJ Server — Phase 1: Analysis + API (analysis v2)"""

import hashlib
import json
import os
import sqlite3
import sys
import threading
import urllib.parse
import time
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parent))
from analysis_v2 import ANALYSIS_VERSION, MAX_DEMUCS_ATTEMPTS, analyze_track as analyze_v2, demucs_available  # noqa: E402
from auth import NAVIDROME, require_user, subsonic_user_ok  # noqa: E402
from cover_cache import (  # noqa: E402
    CoverCache, clean_params as clean_cover_params, navidrome_fetcher, song_cover_id as cover_song_id,
    warm as cover_warm, warm_one as cover_warm_one,
)
from navidrome_ids import NAVIDROME_DB, navidrome_ids, navidrome_songs, navidrome_titles  # noqa: E402
from play_check import play_check, transcode_commands  # noqa: E402
import readiness  # noqa: E402
from cleanup import prune_lyrics_cache  # noqa: E402
from lrclib import lookup_any as lrclib_lookup  # noqa: E402

# --- Config ---
MUSIC_DIR = Path("/srv/music")
CLIPS_DIR = Path("/var/brook-clips")
DB_PATH = Path("/opt/automix/automix.db")
SUPPORTED_EXTENSIONS = {".flac", ".mp3", ".m4a", ".opus", ".ogg", ".wav"}

app = FastAPI(title="AutoMix DJ Server")

# --- Database ---
_db_lock = threading.Lock()

def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn

def init_db():
    with _db_lock:
        conn = get_db()
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS tracks (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL UNIQUE,
                filename TEXT NOT NULL,
                bpm REAL,
                beats TEXT,
                downbeats TEXT,
                confidence REAL,
                mix_in_point REAL,
                mix_out_point REAL,
                duration REAL,
                analyzed_at TEXT
            );
            CREATE TABLE IF NOT EXISTS transitions (
                id TEXT PRIMARY KEY,
                from_track TEXT NOT NULL,
                to_track TEXT NOT NULL,
                status TEXT DEFAULT 'pending',
                clip_path TEXT,
                play_plan TEXT,
                created_at TEXT,
                last_used TEXT,
                FOREIGN KEY (from_track) REFERENCES tracks(id),
                FOREIGN KEY (to_track) REFERENCES tracks(id)
            );
            CREATE TABLE IF NOT EXISTS lyrics_cache (
                key TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                lrc TEXT,
                synced INTEGER,
                fetched REAL NOT NULL
            );
        """)
        # lyrics_cache remembers which song it was fetched for, so it can be dropped with the song.
        for col, typ in (("title", "TEXT"), ("dur", "REAL")):
            try:
                conn.execute(f"ALTER TABLE lyrics_cache ADD COLUMN {col} {typ}")
            except sqlite3.OperationalError:
                pass  # already there
        # v2 columns. grid_source IS NULL marks rows from v1 analysis, which
        # the scanner re-analyses in the background (old data stays served
        # until each track's new row lands).
        have = {r["name"] for r in conn.execute("PRAGMA table_info(tracks)")}
        # analysis_version < ANALYSIS_VERSION (or NULL) is re-analysed the same way.
        for col, typ in [("key", "TEXT"), ("lufs", "REAL"), ("navidrome_id", "TEXT"), ("grid_source", "TEXT"),
                         ("intro_end", "REAL"), ("outro_end", "REAL"), ("bar_energy", "TEXT"),
                         ("bar_bass", "TEXT"), ("bar_vocal", "TEXT"), ("analysis_version", "INTEGER"),
                         ("vocal_source", "TEXT"), ("vocal_attempts", "INTEGER"), ("vocal_error", "TEXT"),
                         ("file_sig", "TEXT")]:
            if col not in have:
                conn.execute(f"ALTER TABLE tracks ADD COLUMN {col} {typ}")
        conn.execute("CREATE INDEX IF NOT EXISTS tracks_navidrome_id ON tracks(navidrome_id)")
        conn.commit()
        readiness.init_songs(conn)
        conn.close()

# --- Analysis ---
def make_track_id(filepath: str) -> str:
    return hashlib.md5(filepath.encode()).hexdigest()

_scan_lock = threading.Lock()

def link_navidrome_ids(conn: sqlite3.Connection) -> None:
    """Give every row the Navidrome song id for its file (cheap; runs each scan)."""
    ids = navidrome_ids(music_dir=str(MUSIC_DIR))
    for path, song_id in ids.items():
        conn.execute("UPDATE tracks SET navidrome_id = ? WHERE path = ?", (song_id, path))
    conn.commit()

# Set by /rescan (or a second startup scan) while a scan is running: the
# running scan picks up new files before its next track instead of the request
# being dropped. A full re-analysis takes hours (Demucs), and a song synced
# from Drive meanwhile used to wait for the next sync, two days later.
_rescan_requested = threading.Event()
LINK_EVERY = 900  # s: re-link Navidrome IDs during long scans (Navidrome indexes every 15 min)

def scan_and_analyze():
    # Startup and /rescan can both start a scan; never run two at once.
    if not _scan_lock.acquire(blocking=False):
        _rescan_requested.set()
        print("Scan already running: new files will be picked up next.", flush=True)
        return
    try:
        _scan()
    finally:
        _scan_lock.release()

def _list_audio() -> set[str]:
    return {str(f) for f in MUSIC_DIR.rglob("*") if f.is_file() and f.suffix.lower() in SUPPORTED_EXTENSIONS}

def file_sig(path: str) -> str | None:
    """Size and modification time: changes when Drive sync replaces the file."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return f"{st.st_size}:{st.st_mtime_ns}"

def _prune_and_link(on_disk: set[str]) -> tuple[set[str], set[str]]:
    """Drop rows for deleted files, refresh Navidrome IDs. Returns (done, known) paths.

    A row counts as done when it has the current analysis version, its file
    is unchanged (same size and mtime: a re-uploaded song in Drive gets a
    fresh analysis), and its vocals came from Demucs, or Demucs has had its
    MAX_DEMUCS_ATTEMPTS tries (then the backup result stays).
    """
    with _db_lock:
        conn = get_db()
        gone = [row["path"] for row in conn.execute("SELECT path FROM tracks") if row["path"] not in on_disk]
        for path in gone:
            conn.execute("DELETE FROM transitions WHERE from_track = ? OR to_track = ?", (make_track_id(path),) * 2)
            conn.execute("DELETE FROM tracks WHERE path = ?", (path,))
        conn.commit()
        songs = navidrome_titles(on_disk)
        if songs:  # None or empty: Navidrome unreadable, so delete nothing
            removed = prune_lyrics_cache(conn, songs)
            conn.commit()
            if removed:
                print(f"Removed {removed} cached lyrics of deleted songs", flush=True)
        link_navidrome_ids(conn)
        can_retry = demucs_available()
        done = set()
        for row in conn.execute(
                "SELECT path, vocal_source, vocal_attempts, file_sig FROM tracks WHERE analysis_version >= ?",
                (ANALYSIS_VERSION,)):
            sig = file_sig(row["path"])
            if row["file_sig"] is None and sig:
                # Rows from before file signatures: take the file as unchanged.
                conn.execute("UPDATE tracks SET file_sig = ? WHERE path = ?", (sig, row["path"]))
            elif sig and row["file_sig"] != sig:
                continue  # replaced in Drive: analyse again from scratch
            retry = (can_retry and row["vocal_source"] not in ("demucs", "none")
                     and (row["vocal_attempts"] or 0) < MAX_DEMUCS_ATTEMPTS)
            if not retry:
                done.add(row["path"])
        conn.commit()
        known = {row["path"] for row in conn.execute("SELECT path FROM tracks")}
        conn.close()
    if gone:
        print(f"Removed {len(gone)} deleted tracks.", flush=True)
    return done, known

def _vocal_history(path: str, sig: str | None) -> tuple[int, str | None]:
    """(earlier Demucs failures, last failure reason) for this file; reset if the file changed."""
    with _db_lock:
        c = get_db()
        row = c.execute("SELECT vocal_attempts, vocal_error, file_sig FROM tracks WHERE path = ?", (path,)).fetchone()
        c.close()
    if not row or (row["file_sig"] and sig and row["file_sig"] != sig):
        return 0, None
    return row["vocal_attempts"] or 0, row["vocal_error"]

def _save(path: str, r: dict, attempts: int, sig: str | None) -> None:
    with _db_lock:
        c = get_db()
        c.execute("""
            INSERT OR REPLACE INTO tracks
            (id, path, filename, bpm, beats, downbeats, confidence,
             mix_in_point, mix_out_point, duration, analyzed_at,
             key, lufs, grid_source, intro_end, outro_end, bar_energy, bar_bass,
             bar_vocal, analysis_version, vocal_source, vocal_attempts, vocal_error, file_sig,
             navidrome_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    (SELECT navidrome_id FROM tracks WHERE path = ?))
        """, (
            make_track_id(path), path, Path(path).name,
            r["bpm"], r["beats"], r["downbeats"], r["confidence"],
            r["mix_in_point"], r["mix_out_point"], r["duration"],
            r["key"], r["lufs"], r["grid_source"], r["intro_end"], r["outro_end"],
            r["bar_energy"], r["bar_bass"], r["bar_vocal"], r["analysis_version"],
            r["vocal_source"], attempts, r.get("demucs_error"), sig, path,
        ))
        c.commit()
        c.close()

def _analyse_one(path: str) -> None:
    sig = file_sig(path)
    attempts, last_error = _vocal_history(path, sig)
    r = analyze_v2(path, attempts, last_error)
    if r["vocal_source"] == "demucs":
        attempts = 0
    elif r.get("demucs_error") and attempts < MAX_DEMUCS_ATTEMPTS:
        attempts += 1  # Demucs was tried this time and failed
    if r["vocal_source"] != "demucs":
        print(f"  vocals from {r['vocal_source']} (Demucs attempts {attempts}/{MAX_DEMUCS_ATTEMPTS}: "
              f"{r.get('demucs_error') or 'n/a'})", flush=True)
    _save(path, r, attempts, sig)

def _demucs_retry_paths() -> set[str]:
    with _db_lock:
        c = get_db()
        rows = {r["path"] for r in c.execute(
            "SELECT path FROM tracks WHERE analysis_version >= ? AND vocal_source NOT IN ('demucs', 'none')",
            (ANALYSIS_VERSION,))}
        c.close()
    return rows

# --- Readiness: a song new to the library is shown once it is analysed, plays, and has covers ---
_last_auth: dict[str, str] | None = None  # the last app login seen (u, t, s): used to warm covers

def _with_db(fn):
    with _db_lock:
        conn = get_db()
        try:
            return fn(conn)
        finally:
            conn.close()

_songs_tracked = False  # library-status answers 503 until the first scan has listed the files

def _track_songs(on_disk: set[str], done: set[str]) -> None:
    global _songs_tracked
    if not on_disk:
        return  # /srv/music empty or unmounted: never take that as "every song is gone"
    now = time.time()
    # First run only: every song visible today stays visible, analysed or not.
    listed = {os.path.normpath(p) for p in navidrome_songs()}
    today = done | {p for p in on_disk if os.path.normpath(p) in listed}
    def go(conn):
        readiness.seen(conn, on_disk, now)
        readiness.migrate_existing(conn, today, now)
    _with_db(go)
    _songs_tracked = True

def _is_ready(path: str) -> bool:
    return _with_db(lambda c: readiness.is_ready(c, path))

def _set_stage(path: str, stage: str, error: str | None = None) -> None:
    _with_db(lambda c: readiness.set_stage(c, path, stage, error))

def _warm_covers(path: str) -> None:
    """Best effort: put the song's covers in the cache. Never blocks readiness (covers also load on demand)."""
    auth = _last_auth
    song = navidrome_songs().get(os.path.normpath(path))
    if not auth or not song:
        return
    try:
        cover_id = cover_song_id(NAVIDROME, auth, song[0])
        if cover_id and not cover_id.endswith("_0"):  # "_0": no art (the app draws a vinyl)
            cover_warm_one(_cover_cache, NAVIDROME, auth, cover_id)
    except Exception as e:
        print(f"  cover warm skipped: {e}", flush=True)

def _finish(path: str, recheck: bool = True) -> None:
    """After the analysis: play check (unless told the file is unchanged), covers, then ready."""
    if recheck:
        _set_stage(path, "play-check")
        try:
            reason = play_check(path, transcode_commands(NAVIDROME_DB))
        except Exception as e:
            print(f"  play check could not run: {e}", flush=True)
            reason = None if _is_ready(path) else "the play check could not run"
        if reason:
            _set_stage(path, "failed", reason)
            print(f"  play check: {reason}", flush=True)
            return
    _set_stage(path, "covers")
    _warm_covers(path)
    _with_db(lambda c: readiness.mark_ready(c, path, time.time()))

def _scan():
    try:
        os.nice(10)  # this thread only (Linux): keep Navidrome streaming smooth
    except (OSError, AttributeError):
        pass
    _rescan_requested.clear()
    on_disk = _list_audio()
    done, known = _prune_and_link(on_disk)
    _track_songs(on_disk, done)
    # New files first, then outdated or replaced rows, then Demucs retries.
    retries = _demucs_retry_paths()
    queue = sorted(on_disk - done, key=lambda p: (p in known, p in retries, p))
    # Analysed but never made ready (the play check is new, or a restart came between the steps).
    for path in sorted(p for p in done if not _is_ready(p)):
        _finish(path, recheck=True)
    if not queue:
        print("No new tracks to analyze.", flush=True)
        return

    print(f"Analyzing {len(queue)} tracks...", flush=True)
    failed: set[str] = set()
    last_link = time.monotonic()
    n = 0
    while queue:
        if _rescan_requested.is_set():
            _rescan_requested.clear()
            on_disk = _list_audio()
            done, known = _prune_and_link(on_disk)
            _track_songs(on_disk, done)
            last_link = time.monotonic()
            queued = set(queue)
            fresh = sorted(p for p in on_disk - done - known - queued - failed)
            queue = fresh + [p for p in queue if p in on_disk]
            if fresh:
                print(f"Rescan: {len(fresh)} new tracks moved to the front.", flush=True)
            # Songs reset by Retry now: analysed ones only need the play check, the rest go first.
            for p in _with_db(readiness.waiting_paths):
                if p not in on_disk or p in queue:
                    continue
                if p in done:
                    _finish(p, recheck=True)
                else:
                    failed.discard(p)
                    queue.insert(0, p)
        elif time.monotonic() - last_link > LINK_EVERY:
            with _db_lock:
                conn = get_db()
                link_navidrome_ids(conn)  # songs Navidrome indexed since
                conn.close()
            last_link = time.monotonic()

        path = queue.pop(0)
        n += 1
        print(f"  [{n}/{n + len(queue)}] {Path(path).name}...", flush=True)
        try:
            _set_stage(path, "analysing")
            _analyse_one(path)
        except Exception as e:
            failed.add(path)
            # A song already in the library (a Demucs retry, a new analysis version) stays as it is.
            _set_stage(path, "ready" if _is_ready(path) else "failed", None if _is_ready(path) else "the analysis failed")
            print(f"  FAILED: {e}", flush=True)
            continue
        # A Demucs retry of a song that is already ready changes only its vocals: no new play check.
        _finish(path, recheck=not (path in retries and _is_ready(path)))

    with _db_lock:
        conn = get_db()
        link_navidrome_ids(conn)  # files new since the start of the scan
        conn.close()
    print("Analysis complete.", flush=True)
    if _rescan_requested.is_set():
        _scan()  # a request arrived during the very last track

# --- API Endpoints ---
@app.get("/automix/health")
async def health():
    return {"status": "ok"}

@app.get("/automix/tracks", dependencies=[Depends(require_user)])
def list_tracks():
    conn = get_db()
    rows = conn.execute(
        "SELECT id, filename, bpm, confidence, mix_in_point, mix_out_point, duration,"
        " navidrome_id, key, lufs FROM tracks ORDER BY filename"
    ).fetchall()
    conn.close()
    return [dict(r) for r in rows]

@app.get("/automix/tracks/{track_id}", dependencies=[Depends(require_user)])
def get_track(track_id: str):
    conn = get_db()
    row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
    conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="Track not found")
    result = dict(row)
    for k in ("beats", "downbeats", "bar_energy", "bar_bass", "bar_vocal"):
        result[k] = json.loads(result[k]) if result.get(k) else []
    return result

# Lyrics for the PWA. The server asks LRCLIB (with retries) and remembers the
# answer, so one slow or failed lookup in the browser does not repeat.
LYRICS_TTL = {"ok": 365 * 86400, "none": 14 * 86400}
LYRICS_COOLDOWN = 60  # after LRCLIB fails, answer "unavailable" for this long without asking again
_lyrics_down_until = 0.0

@app.get("/automix/lyrics", dependencies=[Depends(require_user)])
def lyrics(artist: str = "", title: str = "", album: str = "", duration: float = 0.0):
    """{'status': 'ok'|'none'|'unavailable', 'lrc': text|None, 'synced': bool}"""
    global _lyrics_down_until
    key = hashlib.sha1("|".join([artist.strip().lower(), title.strip().lower(),
                                 album.strip().lower(), str(round(duration))]).encode()).hexdigest()
    now = time.time()
    conn = get_db()
    try:
        row = conn.execute("SELECT status, lrc, synced, fetched FROM lyrics_cache WHERE key = ?", (key,)).fetchone()
        if row and now - row["fetched"] < LYRICS_TTL.get(row["status"], 0):
            return {"status": row["status"], "lrc": row["lrc"], "synced": bool(row["synced"])}
        if now < _lyrics_down_until:
            return {"status": "unavailable", "lrc": None, "synced": False}
        status, res = lrclib_lookup(artist, title, album, duration)
        if status == "unavailable":
            _lyrics_down_until = now + LYRICS_COOLDOWN
            return {"status": status, "lrc": None, "synced": False}
        with _db_lock:
            conn.execute("INSERT OR REPLACE INTO lyrics_cache (key, status, lrc, synced, fetched, title, dur) VALUES (?,?,?,?,?,?,?)",
                         (key, status, res["lrc"] if res else None, int(bool(res and res["synced"])), now,
                          title.strip(), float(round(duration))))
            conn.commit()
        return {"status": status, "lrc": res["lrc"] if res else None, "synced": bool(res and res["synced"])}
    finally:
        conn.close()

# --- Cover art: served from Redis, filled from Navidrome (Caddy routes /rest/getCoverArt here) ---
try:
    import redis as _redis
    _redis_client = _redis.Redis.from_url(os.environ.get("AUTOMIX_REDIS", "redis://127.0.0.1:6379/0"),
                                          socket_timeout=0.5, socket_connect_timeout=0.5)
except Exception:  # no redis package: covers pass straight through to Navidrome
    _redis_client = None
_cover_cache = CoverCache(_redis_client)
_cover_warm_started = False

def _warm_once(auth: dict) -> None:
    global _cover_warm_started
    if _cover_warm_started:
        return
    _cover_warm_started = True
    def run():
        try:
            print("cover warm:", cover_warm(_cover_cache, NAVIDROME, auth), flush=True)
        except Exception as e:
            print("cover warm failed:", e, flush=True)
    threading.Thread(target=run, daemon=True).start()

@app.get("/rest/getCoverArt")
def get_cover_art(request: Request, id: str = "", size: str | None = None, if_none_match: str | None = Header(None)):
    q = request.query_params
    auth = {k: q.get(k, "") for k in ("u", "t", "s")}
    if not all(auth.values()):
        raise HTTPException(401, "missing credentials")
    if not subsonic_user_ok(auth["u"], auth["t"], auth["s"]):
        raise HTTPException(401, "invalid Subsonic credentials")
    clean = clean_cover_params(id, size)
    if clean is None:
        raise HTTPException(400, "bad cover id or size")
    cover_id, size = clean
    etag = f'"{cover_id}-{size or "orig"}"'  # the id already encodes the image's version
    headers = {"Cache-Control": "public, max-age=31536000, immutable", "ETag": etag}
    if if_none_match == etag:
        return Response(status_code=304, headers=headers)
    try:
        got = _cover_cache.get(cover_id, size, navidrome_fetcher(NAVIDROME, auth))  # fetches as this caller
    except Exception:
        raise HTTPException(502, "Navidrome unavailable")
    if got is None:
        raise HTTPException(404, "no such cover")
    body, ctype, hit = got
    global _last_auth
    _last_auth = auth
    _warm_once(auth)
    return Response(content=body, media_type=ctype, headers={**headers, "X-Cover-Cache": "hit" if hit else "miss"})

def _start_scan() -> str:
    if _scan_lock.locked():
        _rescan_requested.set()
        return "queued"  # the running scan picks new files up next
    threading.Thread(target=scan_and_analyze, daemon=True).start()
    return "scan_started"

@app.post("/automix/rescan", dependencies=[Depends(require_user)])
def rescan():
    return {"status": _start_scan()}

# --- Library status: which songs the app hides, and what to tell the user ---
def _remember_auth(request: Request | None) -> None:
    """The app's login from AutoMix's own headers: the scan uses it to warm new songs' covers."""
    global _last_auth
    if request is None:
        return
    h = request.headers
    u, t, s_ = h.get("x-subsonic-user"), h.get("x-subsonic-token"), h.get("x-subsonic-salt")
    if u and t and s_:
        _last_auth = {"u": urllib.parse.unquote(u), "t": t, "s": s_}

@app.get("/automix/library-status", dependencies=[Depends(require_user)])
def library_status(request: Request = None):  # type: ignore[assignment]
    if not _songs_tracked:
        raise HTTPException(503, "library not scanned yet")
    _remember_auth(request)
    # Only files AutoMix can prepare: other formats, and files Navidrome still lists after a
    # deletion, are never hidden (nothing would ever make them ready).
    songs = {p: v for p, v in navidrome_songs().items()
             if Path(p).suffix.lower() in SUPPORTED_EXTENSIONS and os.path.exists(p)}
    ids = {p: v[0] for p, v in songs.items()}
    by_id = {v[0]: v for v in songs.values()}
    now = time.time()
    def go(conn):
        return (readiness.hidden_ids(conn, ids), readiness.preparing_count(conn, ids),
                readiness.stuck(conn, now, songs), readiness.failures(conn, now))
    hidden, preparing, stuck, fails = _with_db(go)
    for f in fails:
        f["title"] = by_id.get(f["id"], ("", "", ""))[1]
    return {"hidden": hidden, "preparing": preparing, "stuck": stuck, "play_failures": fails}

@app.post("/automix/retry", dependencies=[Depends(require_user)])
def retry_song(body: dict):
    song_id = str(body.get("id") or "")
    path = next((p for p, v in navidrome_songs().items() if v[0] == song_id), None)
    if not path or not os.path.exists(path):
        return {"status": "gone"}
    if not _with_db(lambda c: readiness.reset_for_retry(c, path, time.time())):
        return {"status": "gone"}
    _start_scan()
    return {"status": "queued"}

@app.post("/automix/play-failure", dependencies=[Depends(require_user)])
def play_failure(body: dict):
    song_id = str(body.get("id") or "")
    if not song_id:
        return {"counted": False}
    reason = str(body.get("reason") or "")
    return {"counted": _with_db(lambda c: readiness.record_failure(c, song_id, reason, time.time()))}

@app.get("/automix/stats", dependencies=[Depends(require_user)])
def stats():
    conn = get_db()
    total = conn.execute("SELECT COUNT(*) FROM tracks").fetchone()[0]
    analyzed = conn.execute(
        "SELECT COUNT(*) FROM tracks WHERE analysis_version >= ?", (ANALYSIS_VERSION,)).fetchone()[0]
    avg_bpm = conn.execute("SELECT AVG(bpm) FROM tracks WHERE bpm IS NOT NULL").fetchone()[0]
    sources = {r[0] or "pending": r[1] for r in conn.execute(
        "SELECT vocal_source, COUNT(*) FROM tracks WHERE analysis_version >= ? GROUP BY 1", (ANALYSIS_VERSION,))}
    fallbacks = [dict(r) for r in conn.execute(
        "SELECT filename, vocal_source, vocal_attempts, vocal_error FROM tracks"
        " WHERE analysis_version >= ? AND vocal_source NOT IN ('demucs', 'none') ORDER BY filename",
        (ANALYSIS_VERSION,))]
    conn.close()
    return {
        "total_tracks": total,
        "analyzed": analyzed,
        "average_bpm": round(avg_bpm, 1) if avg_bpm else None,
        "vocal_sources": sources,      # demucs / umxl / panns / repet / none
        "vocal_fallbacks": fallbacks,  # songs not on Demucs: attempts so far and why it failed
    }

# --- Startup ---
@app.on_event("startup")
async def startup():
    CLIPS_DIR.mkdir(parents=True, exist_ok=True)
    init_db()
    thread = threading.Thread(target=scan_and_analyze, daemon=True)
    thread.start()

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)
