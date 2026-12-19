"""Which songs Brook may show: a song new to the library stays hidden until it is ready.

`songs` has one row per audio file on disk: when it was first seen, its stage
(waiting / analysing / play-check / covers / ready / failed), the last error in plain words,
and `ready_at`, set the first time it is ready and never cleared. A song that was ready once
stays visible even while it is re-analysed (a file replaced on Drive, a new analysis version).

`play_failures` records songs the app reported as failing to play.
"""
from __future__ import annotations

import sqlite3

STUCK_AFTER_S = 72 * 3600
FAILURE_WINDOW_S = 7 * 86400
FAILURE_DEDUPE_S = 3600


def init_songs(conn: sqlite3.Connection) -> None:
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS songs (
            path TEXT PRIMARY KEY,
            first_seen REAL NOT NULL,
            ready_at REAL,
            stage TEXT NOT NULL DEFAULT 'waiting',
            error TEXT,
            attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS play_failures (
            nav_id TEXT NOT NULL,
            reason TEXT,
            at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS play_failures_id ON play_failures(nav_id, at);
    """)
    conn.commit()


def seen(conn: sqlite3.Connection, paths: set[str], now: float) -> None:
    """Add files new on disk (first_seen = now); forget files that are gone."""
    known = {r[0] for r in conn.execute("SELECT path FROM songs")}
    conn.executemany("INSERT INTO songs (path, first_seen) VALUES (?, ?)", [(p, now) for p in paths - known])
    conn.executemany("DELETE FROM songs WHERE path = ?", [(p,) for p in known - paths])
    conn.commit()


def migrate_existing(conn: sqlite3.Connection, done: set[str], now: float) -> None:
    """First run only: the library as it is today counts as ready, so nothing disappears."""
    if conn.execute("SELECT 1 FROM songs WHERE ready_at IS NOT NULL LIMIT 1").fetchone():
        return
    conn.executemany("UPDATE songs SET ready_at = ?, first_seen = ?, stage = 'ready' WHERE path = ?",
                     [(now, now, p) for p in done])
    conn.commit()


def is_ready(conn: sqlite3.Connection, path: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM songs WHERE path = ? AND ready_at IS NOT NULL", (path,)).fetchone())


def set_stage(conn: sqlite3.Connection, path: str, stage: str, error: str | None = None) -> None:
    if stage == "failed":
        conn.execute("UPDATE songs SET stage = ?, error = ?, attempts = attempts + 1 WHERE path = ?",
                     (stage, error, path))
    else:
        conn.execute("UPDATE songs SET stage = ?, error = ? WHERE path = ?", (stage, error, path))
    conn.commit()


def waiting_paths(conn: sqlite3.Connection) -> list[str]:
    """Never-ready songs waiting for their turn (new, or reset by Retry now)."""
    return [r[0] for r in conn.execute("SELECT path FROM songs WHERE stage = 'waiting' AND ready_at IS NULL ORDER BY path")]


def mark_ready(conn: sqlite3.Connection, path: str, now: float) -> None:
    conn.execute("UPDATE songs SET stage = 'ready', error = NULL, ready_at = COALESCE(ready_at, ?) WHERE path = ?",
                 (now, path))
    conn.commit()


def reset_for_retry(conn: sqlite3.Connection, path: str, now: float | None = None) -> bool:
    """Try a song again. For a song never ready, the 3-day clock starts over (`now`)."""
    cur = conn.execute("UPDATE songs SET stage = 'waiting', error = NULL, attempts = 0,"
                       " first_seen = CASE WHEN ready_at IS NULL AND ? IS NOT NULL THEN ? ELSE first_seen END"
                       " WHERE path = ?", (now, now, path))
    conn.commit()
    return cur.rowcount > 0


def _ready_paths(conn: sqlite3.Connection) -> set[str]:
    return {r[0] for r in conn.execute("SELECT path FROM songs WHERE ready_at IS NOT NULL")}


def hidden_ids(conn: sqlite3.Connection, nav_ids: dict[str, str]) -> list[str]:
    """Navidrome ids of songs that have never been ready (including files AutoMix hasn't seen yet)."""
    ready = _ready_paths(conn)
    return sorted(i for p, i in nav_ids.items() if p not in ready)


def preparing_count(conn: sqlite3.Connection, nav_ids: dict[str, str]) -> int:
    """Hidden songs still being worked on (not the failed ones, which show in the notice)."""
    failed = {r[0] for r in conn.execute("SELECT path FROM songs WHERE stage = 'failed' AND ready_at IS NULL")}
    ready = _ready_paths(conn)
    return sum(1 for p in nav_ids if p not in ready and p not in failed)


def stuck(conn: sqlite3.Connection, now: float, titles: dict[str, tuple[str, str, str]]) -> list[dict]:
    """Songs to tell the user about: never-ready ones that failed or have waited 72 h, and songs that
    were ready but failed a re-check (a file replaced on Drive). `titles`: path -> (navidrome id, title, artist)."""
    out = []
    for r in conn.execute("SELECT path, first_seen, stage, error FROM songs"
                          " WHERE ready_at IS NULL OR stage = 'failed' ORDER BY first_seen"):
        path, first_seen, stage, error = r[0], r[1], r[2], r[3]
        if stage != "failed" and now - first_seen < STUCK_AFTER_S:
            continue
        nav = titles.get(path)
        if not nav:
            continue  # Navidrome hasn't indexed it: nothing the app could show or retry
        out.append({"id": nav[0], "title": nav[1], "artist": nav[2], "since": first_seen, "stage": stage, "error": error})
    return out


def record_failure(conn: sqlite3.Connection, nav_id: str, reason: str, now: float) -> bool:
    """Count a failed play, at most once an hour per song. False when it was a repeat."""
    last = conn.execute("SELECT MAX(at) FROM play_failures WHERE nav_id = ?", (nav_id,)).fetchone()[0]
    if last is not None and now - last < FAILURE_DEDUPE_S:
        return False
    conn.execute("INSERT INTO play_failures (nav_id, reason, at) VALUES (?, ?, ?)", (nav_id, (reason or "")[:200], now))
    conn.execute("DELETE FROM play_failures WHERE at < ?", (now - FAILURE_WINDOW_S,))
    conn.commit()
    return True


def failures(conn: sqlite3.Connection, now: float) -> list[dict]:
    rows = conn.execute(
        "SELECT nav_id, COUNT(*), MAX(at) FROM play_failures WHERE at >= ? GROUP BY nav_id ORDER BY MAX(at) DESC",
        (now - FAILURE_WINDOW_S,))
    return [{"id": r[0], "count": r[1], "last": r[2]} for r in rows]
