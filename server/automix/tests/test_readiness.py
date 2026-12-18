import sqlite3
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from readiness import (  # noqa: E402
    failures, hidden_ids, init_songs, mark_ready, migrate_existing, preparing_count, record_failure,
    reset_for_retry, seen, set_stage, stuck, waiting_paths,
)

T = {"/s": ("S", "Slow", "Artist"), "/f": ("F", "Broken", "Artist"), "/a": ("A", "Old", "Artist")}


class ReadinessTest(unittest.TestCase):
    def setUp(self):
        self.c = sqlite3.connect(":memory:")
        self.c.row_factory = sqlite3.Row
        init_songs(self.c)

    def test_existing_library_is_ready_on_migration(self):
        seen(self.c, {"/a", "/b"}, 1000)
        migrate_existing(self.c, {"/a", "/b"}, 1000)
        self.assertEqual(hidden_ids(self.c, {"/a": "A", "/b": "B"}), [])

    def test_migration_runs_once(self):
        seen(self.c, {"/a"}, 1000)
        migrate_existing(self.c, {"/a"}, 1000)
        seen(self.c, {"/a", "/n"}, 2000)
        migrate_existing(self.c, {"/a", "/n"}, 2000)  # /n is analysed but never play-checked: not ready
        self.assertEqual(hidden_ids(self.c, {"/a": "A", "/n": "N"}), ["N"])

    def test_new_song_hidden_until_ready(self):
        seen(self.c, {"/a"}, 1000)
        migrate_existing(self.c, {"/a"}, 1000)
        seen(self.c, {"/a", "/n"}, 2000)
        self.assertEqual(hidden_ids(self.c, {"/a": "A", "/n": "N"}), ["N"])
        mark_ready(self.c, "/n", 2100)
        self.assertEqual(hidden_ids(self.c, {"/a": "A", "/n": "N"}), [])

    def test_navidrome_song_unknown_to_automix_is_hidden(self):
        seen(self.c, {"/a"}, 1000)
        migrate_existing(self.c, {"/a"}, 1000)
        self.assertEqual(hidden_ids(self.c, {"/a": "A", "/z": "Z"}), ["Z"])

    def test_replaced_file_stays_visible(self):
        seen(self.c, {"/a"}, 1000)
        mark_ready(self.c, "/a", 1000)
        set_stage(self.c, "/a", "analysing")
        self.assertEqual(hidden_ids(self.c, {"/a": "A"}), [])

    def test_gone_files_are_forgotten(self):
        seen(self.c, {"/a", "/b"}, 1000)
        seen(self.c, {"/a"}, 2000)
        self.assertIsNone(self.c.execute("SELECT 1 FROM songs WHERE path = '/b'").fetchone())

    def test_first_seen_is_kept(self):
        seen(self.c, {"/s"}, 0)
        seen(self.c, {"/s"}, 5000)
        self.assertEqual(self.c.execute("SELECT first_seen FROM songs").fetchone()[0], 0)

    def test_stuck_after_72h_or_failed_at_once(self):
        seen(self.c, {"/s", "/f"}, 0)
        set_stage(self.c, "/f", "failed", "the file is damaged")
        self.assertEqual([s["id"] for s in stuck(self.c, 71 * 3600, T)], ["F"])
        got = {s["id"]: s for s in stuck(self.c, 72 * 3600 + 1, T)}
        self.assertEqual(sorted(got), ["F", "S"])
        self.assertEqual(got["F"]["error"], "the file is damaged")
        self.assertEqual(got["S"]["title"], "Slow")
        self.assertEqual(got["S"]["since"], 0)

    def test_replaced_file_that_fails_is_reported(self):
        seen(self.c, {"/a"}, 0)
        mark_ready(self.c, "/a", 0)
        set_stage(self.c, "/a", "failed", "the file is damaged")
        self.assertEqual([s["id"] for s in stuck(self.c, 10, T)], ["A"])

    def test_navidrome_songs_reads_titles(self):
        import os, tempfile
        from navidrome_ids import navidrome_songs
        d = tempfile.mkdtemp()
        db = os.path.join(d, "n.db")
        c = sqlite3.connect(db)
        c.execute("CREATE TABLE media_file (id TEXT, title TEXT, artist TEXT, path TEXT)")
        c.execute("INSERT INTO media_file VALUES ('N1', 'Isa', 'Andro', '/srv/music/Andro - Isa.flac')")
        c.commit(); c.close()
        self.assertEqual(navidrome_songs(db), {os.path.normpath("/srv/music/Andro - Isa.flac"): ("N1", "Isa", "Andro")})

    def test_ready_song_is_never_stuck(self):
        seen(self.c, {"/s"}, 0)
        mark_ready(self.c, "/s", 10)
        self.assertEqual(stuck(self.c, 100 * 3600, T), [])

    def test_preparing_counts_hidden_songs_not_failed(self):
        seen(self.c, {"/a", "/s", "/f"}, 0)
        mark_ready(self.c, "/a", 0)
        set_stage(self.c, "/f", "failed", "x")
        self.assertEqual(preparing_count(self.c, {"/a": "A", "/s": "S", "/f": "F"}), 1)

    def test_retry_resets_a_failed_song(self):
        seen(self.c, {"/f"}, 0)
        set_stage(self.c, "/f", "failed", "x")
        self.assertTrue(reset_for_retry(self.c, "/f"))
        row = self.c.execute("SELECT stage, error, attempts FROM songs").fetchone()
        self.assertEqual((row["stage"], row["error"], row["attempts"]), ("waiting", None, 0))
        self.assertFalse(reset_for_retry(self.c, "/gone"))

    def test_retry_restarts_the_three_day_clock(self):
        seen(self.c, {"/s"}, 0)
        self.assertEqual(len(stuck(self.c, 80 * 3600, T)), 1)
        reset_for_retry(self.c, "/s", now=80 * 3600)
        self.assertEqual(stuck(self.c, 81 * 3600, T), [])

    def test_waiting_paths_lists_reset_songs(self):
        seen(self.c, {"/a", "/f"}, 0)
        mark_ready(self.c, "/a", 0)
        set_stage(self.c, "/f", "failed", "x")
        self.assertEqual(waiting_paths(self.c), [])
        reset_for_retry(self.c, "/f", now=10)
        self.assertEqual(waiting_paths(self.c), ["/f"])

    def test_failure_counted_once_per_hour(self):
        self.assertTrue(record_failure(self.c, "A", "416", 0))
        self.assertFalse(record_failure(self.c, "A", "416", 3599))
        self.assertTrue(record_failure(self.c, "A", "416", 3601))

    def test_failures_listed_for_7_days(self):
        record_failure(self.c, "A", "x", 0)
        record_failure(self.c, "A", "x", 4000)
        f = failures(self.c, 7 * 86400 - 1)
        self.assertEqual([(x["id"], x["count"], x["last"]) for x in f], [("A", 2, 4000)])
        self.assertEqual(failures(self.c, 7 * 86400 + 4001), [])


if __name__ == "__main__":
    unittest.main()
