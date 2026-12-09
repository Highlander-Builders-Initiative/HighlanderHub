"""The pipeline refuses to run against a database that lacks this checkout's migrations."""
from __future__ import annotations

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

PIPELINE_ROOT = Path(__file__).resolve().parents[1]
if str(PIPELINE_ROOT) not in sys.path:
    sys.path.insert(0, str(PIPELINE_ROOT))

from postgrest.exceptions import APIError  # noqa: E402

import db  # noqa: E402

LEDGER = "20261204010000_migration_ledger.sql"
# scripts/check-migrations.mjs is tested against the same cases.
CASES = json.loads((PIPELINE_ROOT / "tests" / "fixtures" / "migration-record-cases.json")
                   .read_text(encoding="utf-8"))["cases"]
FOLLOW_UP = "20261125000000_follow_up_posts.sql"


def database(applied=None, error=None):
    rpc = Mock()
    if error:
        rpc.execute.side_effect = error
    else:
        rpc.execute.return_value = Mock(data=[{"version": v} for v in applied])
    c = Mock()
    c.rpc.return_value = rpc
    return c


class MigrationLedgerTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        shutil.copy(db.MIGRATIONS_DIR / LEDGER, self.dir / LEDGER)
        # Commit 180b862 shipped before 20261125000000 was applied would have been
        # safe only by hand. Replay it as written under the ledger rule.
        follow_up = (db.MIGRATIONS_DIR / FOLLOW_UP).read_text(encoding="utf-8")
        (self.dir / FOLLOW_UP.replace("20261125", "20261205")).write_text(
            follow_up + "\nselect public.record_migration('20261205000000');\n", encoding="utf-8")

    def test_code_shipped_before_its_migration_stops_with_the_file_to_apply(self) -> None:
        with self.assertRaises(SystemExit) as raised:
            db.require_migrations(database(["20261204010000"]), self.dir)
        self.assertIn("supabase/migrations/20261205000000_follow_up_posts.sql", str(raised.exception))
        self.assertNotIn(LEDGER, str(raised.exception))

    def test_a_database_without_the_ledger_is_told_to_apply_it_first(self) -> None:
        missing = APIError({"code": "PGRST202", "message": "Could not find the function"})
        with self.assertRaises(SystemExit) as raised:
            db.require_migrations(database(error=missing), self.dir)
        self.assertIn(f"supabase/migrations/{LEDGER}, supabase/migrations/2026120500", str(raised.exception))

    def test_other_database_errors_are_not_reported_as_missing_migrations(self) -> None:
        with self.assertRaises(APIError):
            db.require_migrations(database(error=APIError({"code": "57014", "message": "timeout"})), self.dir)

    def test_an_up_to_date_database_passes(self) -> None:
        db.require_migrations(database(["20261204010000", "20261205000000"]), self.dir)

    def test_untracked_migrations_before_the_ledger_are_never_required(self) -> None:
        self.assertEqual(db.LEDGER_VERSION, next(iter(db.tracked_migrations())))
        (self.dir / FOLLOW_UP).write_text("alter table events add column x int;\n", encoding="utf-8")
        db.require_migrations(database(["20261204010000", "20261205000000"]), self.dir)

    def test_the_build_and_the_pipeline_apply_one_record_rule(self) -> None:
        for case in CASES:
            with self.subTest(case["name"]):
                self.assertEqual(case["records"], db.records_itself(case["sql"], "20261205000000"))

    def test_a_tracked_migration_that_does_not_record_itself_stops_the_run(self) -> None:
        # Before, the pipeline only tracked files with a record call, so a file
        # missing one was never required. Applied, it would never be recorded.
        replayed = self.dir / FOLLOW_UP.replace("20261125", "20261205")
        for case in CASES:
            if case["records"]:
                continue
            with self.subTest(case["name"]):
                replayed.write_text(case["sql"], encoding="utf-8")
                with self.assertRaises(SystemExit) as raised:
                    db.require_migrations(database(["20261204010000", "20261205000000"]), self.dir)
                self.assertEqual(
                    f"supabase/migrations/{replayed.name} must end with: "
                    "select public.record_migration('20261205000000');",
                    str(raised.exception))

    def test_client_checks_before_it_is_handed_out(self) -> None:
        created = database(["20261204010000"])
        with unittest.mock.patch.object(db, "SUPABASE_URL", "https://example.supabase.co"), \
                unittest.mock.patch.object(db, "SUPABASE_SERVICE_KEY", "key"), \
                unittest.mock.patch.object(db, "create_client", return_value=created), \
                unittest.mock.patch.object(db, "MIGRATIONS_DIR", self.dir), \
                unittest.mock.patch.object(db, "_client", None):
            with self.assertRaises(SystemExit):
                db.client()
            self.assertIsNone(db._client)


if __name__ == "__main__":
    unittest.main()
