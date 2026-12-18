import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from play_check import play_check, transcode_commands  # noqa: E402

OPUS = ("ffmpeg -i %s -ss %t -map 0:a:0 -b:a %bk -v 0 -af aresample=resampler=soxr:precision=28:osf=flt:osr=48000 "
        "-ac 2 -c:a libopus -f opus -")
MP3 = "ffmpeg -i %s -ss %t -map 0:a:0 -b:a %bk -v 0 -f mp3 -"
CMDS = {"opus": OPUS, "mp3": MP3}


@unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
class PlayCheckTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.good = os.path.join(self.dir, "good.flac")
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
                        "-ac", "2", self.good], check=True)
        data = Path(self.good).read_bytes()
        self.bad = os.path.join(self.dir, "bad.flac")
        Path(self.bad).write_bytes(data[: len(data) // 2])
        self.db = os.path.join(self.dir, "navidrome.db")
        c = sqlite3.connect(self.db)
        c.execute("CREATE TABLE transcoding (id TEXT, name TEXT, target_format TEXT, command TEXT)")
        c.executemany("INSERT INTO transcoding VALUES (?, ?, ?, ?)",
                      [("1", "opus audio", "opus", OPUS), ("2", "mp3 audio", "mp3", MP3), ("3", "aac audio", "aac", "x")])
        c.commit()
        c.close()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_good_file_passes(self):
        self.assertIsNone(play_check(self.good, CMDS))

    def test_truncated_file_is_damaged(self):
        self.assertEqual(play_check(self.bad, CMDS), "the file is damaged")

    def test_harmless_decoder_messages_still_pass(self):
        noisy = os.path.join(self.dir, "noisy.flac")
        Path(noisy).write_bytes(Path(self.good).read_bytes() + b"\x00junk-at-the-end" * 64)
        self.assertIsNone(play_check(noisy, CMDS))

    def test_reads_commands_from_navidrome_db(self):
        cmds = transcode_commands(self.db)
        self.assertIn("libopus", cmds["opus"])
        self.assertIn("-f mp3", cmds["mp3"])

    def test_a_conversion_that_fails_is_named(self):
        broken = {"opus": "ffmpeg -i %s -ss %t -b:a %bk -v 0 -c:a nosuchcodec -f opus -", "mp3": MP3}
        self.assertEqual(play_check(self.good, broken), "can't be converted for High quality")


if __name__ == "__main__":
    unittest.main()
