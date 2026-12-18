"""Redis-backed cover art cache for /rest/getCoverArt.

Caddy sends /rest/getCoverArt here instead of to Navidrome. A hit is served
from Redis (memory); a miss is fetched from Navidrome with the caller's own
Subsonic credentials, stored, and served. If Redis is down, everything still
works: covers are just fetched from Navidrome every time.

Keys are `cover:<id>:<size>`. Navidrome cover ids end in the image's update
time (e.g. `mf-abc_6543f2a1`), so a changed cover gets a new key; the old one
ages out through the TTL and Redis's maxmemory policy (allkeys-lru).
"""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable

ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
MAX_SIZE = 1200
TTL_SECONDS = 90 * 24 * 3600
MAX_IMAGE_BYTES = 8 * 1024 * 1024
# Sizes the app asks for (mini player, library row, lock-screen/native, now playing).
WARM_SIZES = (64, 80, 96, 512)

Fetch = Callable[[str, str | None], "tuple[bytes, str] | None"]


def clean_params(cover_id: str, size: str | None) -> tuple[str, str | None] | None:
    """Validated (id, size) or None. Keeps junk out of Redis keys and upstream URLs."""
    if not ID_RE.match(cover_id or ""):
        return None
    if size in (None, ""):
        return cover_id, None
    if not size.isdigit() or not (0 < int(size) <= MAX_SIZE):
        return None
    return cover_id, str(int(size))


def key_for(cover_id: str, size: str | None) -> str:
    return f"cover:{cover_id}:{size or 'orig'}"


class CoverCache:
    def __init__(self, redis_client, ttl: int = TTL_SECONDS):
        self.r = redis_client  # may be None: no Redis, passthrough only
        self.ttl = ttl
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()

    def _load(self, key: str) -> tuple[bytes, str] | None:
        if self.r is None:
            return None
        try:
            blob = self.r.get(key)
        except Exception:
            return None
        if not blob:
            return None
        ctype, _, body = blob.partition(b"\n")
        return body, ctype.decode("ascii", "replace")

    def _store(self, key: str, body: bytes, ctype: str) -> None:
        if self.r is None:
            return
        try:
            self.r.set(key, ctype.encode("ascii", "replace") + b"\n" + body, ex=self.ttl)
        except Exception:
            pass

    def get(self, cover_id: str, size: str | None, fetch: Fetch) -> tuple[bytes, str, bool] | None:
        """(body, content type, was_hit), or None if Navidrome has no such cover."""
        key = key_for(cover_id, size)
        hit = self._load(key)
        if hit:
            return hit[0], hit[1], True
        # One upstream fetch per missing cover, however many requests arrive together.
        with self._locks_guard:
            lock = self._locks.setdefault(key, threading.Lock())
        with lock:
            try:
                hit = self._load(key)
                if hit:
                    return hit[0], hit[1], True
                got = fetch(cover_id, size)
                if got is None:
                    return None
                body, ctype = got
                self._store(key, body, ctype)
                return body, ctype, False
            finally:
                with self._locks_guard:
                    self._locks.pop(key, None)

    def has(self, cover_id: str, size: str | None) -> bool:
        if self.r is None:
            return False
        try:
            return bool(self.r.exists(key_for(cover_id, size)))
        except Exception:
            return False


def navidrome_fetcher(base: str, auth: dict[str, str]) -> Fetch:
    """Fetch covers from Navidrome as the given user (u, t, s from the request)."""
    def fetch(cover_id: str, size: str | None) -> tuple[bytes, str] | None:
        q = {**auth, "v": "1.16.1", "c": "brook-cover", "id": cover_id}
        if size:
            q["size"] = size
        url = f"{base}/rest/getCoverArt?{urllib.parse.urlencode(q)}"
        try:
            with urllib.request.urlopen(url, timeout=15) as r:
                ctype = r.headers.get("Content-Type", "")
                if not ctype.startswith("image/"):
                    return None  # Subsonic errors come back as JSON/XML with a 200
                body = r.read(MAX_IMAGE_BYTES + 1)
                if len(body) > MAX_IMAGE_BYTES:
                    return None
                return body, ctype
        except urllib.error.HTTPError as e:
            if e.code in (404, 400):
                return None
            raise
    return fetch


def song_cover_ids(base: str, auth: dict[str, str]) -> list[str]:
    """Distinct cover ids of every song, via search3 (what the app's song list uses)."""
    ids: dict[str, None] = {}
    offset = 0
    while True:
        q = {**auth, "v": "1.16.1", "c": "brook-cover", "f": "json", "query": '""',
             "songCount": "500", "songOffset": str(offset), "artistCount": "0", "albumCount": "0"}
        with urllib.request.urlopen(f"{base}/rest/search3?{urllib.parse.urlencode(q)}", timeout=20) as r:
            songs = json.load(r)["subsonic-response"].get("searchResult3", {}).get("song", [])
        for s in songs:
            if s.get("coverArt"):
                ids[s["coverArt"]] = None
        if len(songs) < 500:
            return list(ids)
        offset += 500


def song_cover_id(base: str, auth: dict[str, str], song_id: str) -> str | None:
    """The cover id Navidrome gives one song (getSong), or None."""
    q = {**auth, "v": "1.16.1", "c": "brook-cover", "f": "json", "id": song_id}
    with urllib.request.urlopen(f"{base}/rest/getSong?{urllib.parse.urlencode(q)}", timeout=15) as r:
        return json.load(r)["subsonic-response"].get("song", {}).get("coverArt")


def warm_one(cache: CoverCache, base: str, auth: dict[str, str], cover_id: str) -> int:
    """Cache one cover at every size the app uses. Returns how many sizes were fetched."""
    fetch_up = navidrome_fetcher(base, auth)
    fetched = 0
    for size in WARM_SIZES:
        if cache.has(cover_id, str(size)):
            continue
        got = fetch_up(cover_id, str(size))
        if got:
            cache._store(key_for(cover_id, str(size)), got[0], got[1])
            fetched += 1
    return fetched


def warm(cache: CoverCache, base: str, auth: dict[str, str], pause: float = 0.05) -> dict[str, int]:
    """Fill Redis with every cover at every size the app uses. Skips what is there."""
    done = fetched = failed = 0
    fetch_up = navidrome_fetcher(base, auth)
    for cid in song_cover_ids(base, auth):
        for size in WARM_SIZES:
            if cache.has(cid, str(size)):
                done += 1
                continue
            try:
                got = fetch_up(cid, str(size))
                if got:
                    cache._store(key_for(cid, str(size)), got[0], got[1])
                    fetched += 1
                else:
                    failed += 1
            except Exception:
                failed += 1
            time.sleep(pause)
    return {"already": done, "fetched": fetched, "failed": failed}
