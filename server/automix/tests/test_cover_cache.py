import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from cover_cache import CoverCache, clean_params, key_for  # noqa: E402


class FakeRedis:
    def __init__(self):
        self.d = {}
    def get(self, k):
        return self.d.get(k)
    def set(self, k, v, ex=None):
        self.d[k] = v
    def exists(self, k):
        return k in self.d


class BrokenRedis:
    def get(self, k):
        raise ConnectionError("down")
    set = exists = get


class CoverCacheTest(unittest.TestCase):
    def fetcher(self, calls):
        def f(cid, size):
            calls.append((cid, size))
            return (b"IMG-" + cid.encode(), "image/jpeg") if cid != "missing" else None
        return f

    def test_miss_then_hit(self):
        r, calls = FakeRedis(), []
        c = CoverCache(r)
        self.assertEqual(c.get("al-1", "512", self.fetcher(calls)), (b"IMG-al-1", "image/jpeg", False))
        self.assertEqual(c.get("al-1", "512", self.fetcher(calls)), (b"IMG-al-1", "image/jpeg", True))
        self.assertEqual(len(calls), 1)
        self.assertIn(key_for("al-1", "512"), r.d)

    def test_sizes_are_separate(self):
        calls = []
        c = CoverCache(FakeRedis())
        c.get("al-1", "64", self.fetcher(calls)); c.get("al-1", "512", self.fetcher(calls))
        self.assertEqual(len(calls), 2)

    def test_missing_cover_not_stored(self):
        r = FakeRedis()
        self.assertIsNone(CoverCache(r).get("missing", None, self.fetcher([])))
        self.assertEqual(r.d, {})

    def test_redis_down_still_serves(self):
        calls = []
        for rc in (BrokenRedis(), None):
            c = CoverCache(rc)
            self.assertEqual(c.get("al-1", None, self.fetcher(calls))[0], b"IMG-al-1")

    def test_param_validation(self):
        self.assertEqual(clean_params("mf-abc_6543f2a1", "300"), ("mf-abc_6543f2a1", "300"))
        self.assertEqual(clean_params("al-1", None), ("al-1", None))
        for bad in (("../x", "1"), ("a b", "1"), ("al-1", "0"), ("al-1", "99999"), ("al-1", "1e3"), ("", None)):
            self.assertIsNone(clean_params(*bad), bad)


if __name__ == "__main__":
    unittest.main()
