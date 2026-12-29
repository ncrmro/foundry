"""Offline regression cases for historical and incremental exports."""
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

module = runpy.run_path(str(Path(__file__).with_name("factory-backfill.py")))
extract = module["extract"]
instant = module["instant"]


class Replay(unittest.TestCase):
    def test_unordered_pages_and_prior_verdict(self):
        first, second, third, fourth = [f"2026-01-0{i}T00:00:00Z" for i in range(1, 5)]

        def pages(path, **params):
            if path.endswith("/actions/runs"):
                yield [{"id": 1, "created": first}]
                yield [{"id": 2, "created": third, "status": "success", "index_in_repo": 2, "workflow_id": "ci"}]
            elif path.endswith("/pulls"):
                for n, opened, updated in [(1, first, second), (2, third, third), (3, first, third)]:
                    yield [{"id": n, "number": n, "created_at": opened, "updated_at": updated}]
            elif path.endswith("/3/reviews"):
                for n, at in [(11, second), (12, third)]:
                    yield [{"id": n, "submitted_at": at, "state": "APPROVED"}]

        with patch.dict(extract.__globals__, pages=pages):
            rows = list(extract("org/app", instant(third), instant(fourth)))
        self.assertEqual([(r["kind"], r["id"]) for r in rows],
                         [("action", 2), ("pr", 2), ("pr", 3), ("review", 11), ("review", 12)])


if __name__ == "__main__":
    unittest.main()
