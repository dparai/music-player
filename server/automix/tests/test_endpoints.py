import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
try:
    import main  # noqa: E402  (needs FastAPI: runs on the server's venv)
except ImportError:
    main = None


@unittest.skipIf(main is None, "needs FastAPI")
class EndpointTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        main.DB_PATH = Path(self.dir) / "a.db"
        main.init_db()
        self.music = Path(self.dir) / "music"
        self.music.mkdir()
        for n in ("old.flac", "new.flac"):
            (self.music / n).write_bytes(b"x")
        self.nav = {str(self.music / "old.flac"): ("O", "Old", "A"), str(self.music / "new.flac"): ("N", "New", "B")}
        main.navidrome_songs = lambda *a, **k: self.nav
        self.scans = 0
        main._start_scan = lambda: setattr(self, "scans", self.scans + 1)
        main._track_songs(set(self.nav), {str(self.music / "old.flac")})
        main._track_songs(set(self.nav), {str(self.music / "old.flac")})

    def test_library_status_hides_the_new_song(self):
        s = main.library_status()
        self.assertEqual(s["hidden"], ["N"])
        self.assertEqual(s["preparing"], 1)
        self.assertEqual(s["stuck"], [])

    def test_failed_song_is_stuck_with_title(self):
        main._set_stage(str(self.music / "new.flac"), "failed", "the file is damaged")
        s = main.library_status()
        self.assertEqual([(x["id"], x["title"], x["error"]) for x in s["stuck"]], [("N", "New", "the file is damaged")])
        self.assertEqual(s["preparing"], 0)

    def test_retry_queues_a_scan(self):
        main._set_stage(str(self.music / "new.flac"), "failed", "x")
        self.assertEqual(main.retry_song({"id": "N"})["status"], "queued")
        self.assertEqual(self.scans, 1)
        self.assertEqual(main.library_status()["stuck"], [])

    def test_retry_of_deleted_song_is_gone(self):
        self.assertEqual(main.retry_song({"id": "nope"})["status"], "gone")
        os.remove(self.music / "new.flac")
        self.assertEqual(main.retry_song({"id": "N"})["status"], "gone")
        self.assertEqual(self.scans, 0)

    def test_play_failure_is_counted_once_an_hour_and_listed(self):
        self.assertTrue(main.play_failure({"id": "O", "reason": "web: 4"})["counted"])
        self.assertFalse(main.play_failure({"id": "O", "reason": "web: 4"})["counted"])
        f = main.library_status()["play_failures"]
        self.assertEqual([(x["id"], x["title"], x["count"]) for x in f], [("O", "Old", 1)])

    def test_play_failure_needs_an_id(self):
        self.assertFalse(main.play_failure({"reason": "x"})["counted"])


if __name__ == "__main__":
    unittest.main()
