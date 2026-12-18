"""Play check: does a new song actually play before Brook shows it?

1. Decode the whole file once (ffmpeg -v error ... -f null -): any error means the file is damaged.
2. Convert a 20 s piece with Navidrome's own transcoding commands (read from its database, so the
   check runs exactly what streaming will run): Opus at 320 kbps (High) and MP3 at 128 kbps (older
   iPhones). Each must exit cleanly and produce audio.

Returns None when the song plays, else a plain reason the app can show.
"""
from __future__ import annotations

import shlex
import sqlite3
import subprocess

PIECE_S = 20
TIMEOUT_S = 120
CHECKS = (("opus", 320, "can't be converted for High quality"),
          ("mp3", 128, "can't be converted for older iPhones"))


def transcode_commands(db_path: str) -> dict[str, str]:
    """Navidrome's transcoding command templates by target format (read-only)."""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        return {fmt: cmd for fmt, cmd in conn.execute("SELECT target_format, command FROM transcoding")}
    finally:
        conn.close()


def _command(template: str, path: str, bitrate: int, ffmpeg: str) -> list[str]:
    args = []
    for tok in shlex.split(template):
        if tok == "%s":
            args.append(path)
        else:
            args.append(tok.replace("%t", "0").replace("%b", str(bitrate)))
    if args and args[0] == "ffmpeg":
        args[0] = ffmpeg
    # Only a piece: put the duration limit just before the output ("-").
    return args[:-1] + ["-t", str(PIECE_S), args[-1]]


def play_check(path: str, commands: dict[str, str], ffmpeg: str = "ffmpeg") -> str | None:
    try:
        r = subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-i", path, "-f", "null", "-"],
                           capture_output=True, timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return "the file is damaged"
    if r.returncode != 0 or r.stderr.strip():
        return "the file is damaged"
    for fmt, kbps, reason in CHECKS:
        template = commands.get(fmt)
        if not template:
            continue  # Navidrome has no such row: nothing to check
        try:
            out = subprocess.run(_command(template, path, kbps, ffmpeg), capture_output=True,
                                 stdin=subprocess.DEVNULL, timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            return reason
        if out.returncode != 0 or len(out.stdout) < 1024:
            return reason
    return None
