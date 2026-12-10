"""Supabase client + upsert helpers for the pipeline.

Reads SUPABASE_URL and SUPABASE_SERVICE_KEY from pipeline/.env (gitignored).
Uses the service_role key, which bypasses RLS — required for the pipeline
to write to tables whose policies only allow public reads.
"""
from __future__ import annotations

import logging
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from dotenv import load_dotenv
from postgrest.exceptions import APIError
from supabase import Client, create_client

from config import ROOT
from event_identity import imported_row_kind

load_dotenv(ROOT / ".env")

SUPABASE_URL = os.environ.get("SUPABASE_URL")
SUPABASE_SERVICE_KEY = os.environ.get("SUPABASE_SERVICE_KEY") or os.environ.get(
    "SUPABASE_SERVICE_ROLE_KEY"
)

log = logging.getLogger("pipeline.db")


_client: Client | None = None

MIGRATIONS_DIR = ROOT.parent / "supabase" / "migrations"
# Migrations from here on record themselves; earlier ones predate the ledger.
LEDGER_VERSION = "20261204010000"
# scripts/check-migrations.mjs holds the same three patterns; both are tested
# against pipeline/tests/fixtures/migration-record-cases.json.
_COMMENTS = re.compile(r"/\*.*?\*/|--[^\n]*", re.S)
_RECORD = re.compile(r"record_migration\('(\d{14})'\)")
_LAST_STATEMENT = re.compile(r"select\s+public\.record_migration\('(\d{14})'\)\s*;\s*\Z", re.I)


def records_itself(sql: str, version: str) -> bool:
    """True when the SQL records `version` once, as its last statement outside comments."""
    code = _COMMENTS.sub("", sql)
    last = _LAST_STATEMENT.search(code)
    return len(_RECORD.findall(code)) == 1 and last is not None and last.group(1) == version


def tracked_migrations(directory: Path | None = None) -> dict[str, Path]:
    """Version -> path of every migration from the ledger on, in order."""
    return {path.name[:14]: path for path in sorted((directory or MIGRATIONS_DIR).glob("*.sql"))
            if path.name[:14] >= LEDGER_VERSION}


def unrecorded_migrations(directory: Path | None = None) -> list[str]:
    """Files that would apply without recording themselves, each with the fix."""
    return [f"supabase/migrations/{path.name} must end with: "
            f"select public.record_migration('{version}');"
            for version, path in tracked_migrations(directory).items()
            if not records_itself(path.read_text(encoding="utf-8"), version)]


def missing_migrations(applied: Iterable[str], directory: Path | None = None) -> list[str]:
    """File names of this checkout's migrations that the database has not applied."""
    applied = set(applied)
    return [path.name for version, path in tracked_migrations(directory).items()
            if version not in applied]


def require_migrations(c: Client, directory: Path | None = None) -> None:
    """Refuse to run code against a database that lacks the migrations it ships with."""
    unrecorded = unrecorded_migrations(directory)
    if unrecorded:
        # Applied, such a file would never appear in the ledger.
        raise SystemExit("\n".join(unrecorded))
    try:
        applied = [row["version"] for row in c.rpc("applied_migrations").execute().data or []]
    except APIError as error:
        # PGRST202: the ledger itself (20261204010000) is not applied yet.
        if error.code != "PGRST202":
            raise
        applied = []
    missing = missing_migrations(applied, directory)
    if missing:
        raise SystemExit(
            "The database is missing migrations this code needs. Apply them in order, "
            "then rerun: " + ", ".join(f"supabase/migrations/{name}" for name in missing)
        )


def client() -> Client:
    # Reuse one client across the whole run so HTTP connections (and TLS
    # handshakes) are pooled instead of rebuilt on every call.
    global _client
    if _client is None:
        if not SUPABASE_URL or not SUPABASE_SERVICE_KEY:
            raise SystemExit(
                "Supabase env missing. Set SUPABASE_URL and SUPABASE_SERVICE_KEY "
                "in pipeline/.env."
            )
        created = create_client(SUPABASE_URL, SUPABASE_SERVICE_KEY)
        require_migrations(created)
        _client = created
    return _client


def upsert_batched(
    table: str,
    rows: Iterable[dict[str, Any]],
    on_conflict: str = "id",
    batch_size: int = 200,
) -> int:
    """Upsert rows in batches. Returns total count written."""
    c = client()
    rows = list(rows)
    total = 0
    for i in range(0, len(rows), batch_size):
        chunk = rows[i : i + batch_size]
        c.table(table).upsert(chunk, on_conflict=on_conflict).execute()
        total += len(chunk)
        log.info("%s: upserted %d/%d", table, total, len(rows))
    return total


def get_deleted_event_ids() -> set[str]:
    """Return admin-deleted event IDs that pipeline imports must not recreate."""
    found: set[str] = set()
    for offset in range(0, 1_000_000, 1000):
        batch = (
            client().table("deleted_events").select("event_id")
            .order("event_id").range(offset, offset + 999).execute().data or []
        )
        found.update(str(row["event_id"]) for row in batch if row.get("event_id"))
        if len(batch) < 1000:
            return found
    raise RuntimeError("Deleted event pagination exceeded its safety limit")


def get_duplicate_reviews() -> list[dict[str, Any]]:
    """Read the duplicate review queue: pending pairs and admin decisions."""
    found = []
    for offset in range(0, 1_000_000, 1000):
        batch = (
            client().table("event_duplicate_reviews")
            .select("event_id,other_event_id,status,kept_event_id")
            .order("event_id").order("other_event_id").range(offset, offset + 999).execute().data or []
        )
        found.extend(batch)
        if len(batch) < 1000:
            return found
    raise RuntimeError("Duplicate review pagination exceeded its safety limit")


def get_decided_duplicate_reviews() -> list[dict[str, Any]]:
    """Admin decisions with both listings as the admin saw them.

    The scorer's own decisions are left out: they are not
    evidence about the scorer."""
    found = []
    for offset in range(0, 1_000_000, 200):
        batch = (
            client().table("event_duplicate_reviews")
            .select("event_id,other_event_id,status,kept_event_id,event_snapshot,other_snapshot")
            .neq("status", "pending").eq("decided_by", "admin")
            .order("event_id").order("other_event_id").range(offset, offset + 199).execute().data or []
        )
        found.extend(batch)
        if len(batch) < 200:
            return found
    raise RuntimeError("Duplicate review pagination exceeded its safety limit")


def queue_duplicate_reviews(pairs: Iterable[tuple[str, str]], reviews: list[dict[str, Any]]) -> None:
    """Make the pending queue exactly these pairs, leaving admin decisions alone.

    `reviews` is the queue as last read; a pair ordered by code point matches
    the table's byte-ordered key.
    """
    wanted = {tuple(sorted(pair)) for pair in pairs}
    queued = {(r["event_id"], r["other_event_id"]): r["status"] for r in reviews}
    new = [{"event_id": a, "other_event_id": b} for a, b in sorted(wanted - queued.keys())]
    if new:
        # An admin may decide a pair between the read and this write.
        client().table("event_duplicate_reviews").upsert(
            new, on_conflict="event_id,other_event_id", ignore_duplicates=True).execute()
    for a, b in sorted(pair for pair, status in queued.items() if status == "pending" and pair not in wanted):
        (client().table("event_duplicate_reviews").delete()
         .eq("event_id", a).eq("other_event_id", b).eq("status", "pending").execute())


def record_duplicate_decisions(decisions: Iterable[dict[str, Any]]) -> None:
    """Record the scorer's decisions, so none is made twice.

    A queued pair becomes decided; an admin's decision is never overwritten.
    """
    decided_at = datetime.now(timezone.utc).isoformat()
    for decision in decisions:
        row = {**decision, "decided_at": decided_at}
        updated = (client().table("event_duplicate_reviews").update(row)
                   .eq("event_id", row["event_id"]).eq("other_event_id", row["other_event_id"])
                   .eq("status", "pending").execute().data)
        if not updated:
            client().table("event_duplicate_reviews").upsert(
                row, on_conflict="event_id,other_event_id", ignore_duplicates=True).execute()


def get_event_rows() -> list[dict[str, Any]]:
    """Read event rows with stable pagination, including admin locks."""
    rows = []
    for offset in range(0, 1_000_000, 1000):
        batch = client().table("events").select("*").order("id").range(offset, offset+999).execute().data or []
        rows.extend(batch)
        if len(batch) < 1000:
            return rows
    raise RuntimeError("Event pagination exceeded its safety limit")


def get_imported_events() -> list[dict[str, Any]]:
    """Read the supported Instagram imports for publication.

    Filters by source in the query, so other sources' rows are never fetched;
    imported_row_kind still checks the ID namespace.
    """
    rows = []
    for offset in range(0, 1_000_000, 1000):
        batch = (client().table("events").select("*").eq("source", "instagram")
                 .order("id").range(offset, offset+999).execute().data or [])
        rows.extend(row for row in batch if imported_row_kind(row) == 'instagram')
        if len(batch) < 1000:
            return rows
    raise RuntimeError("Event pagination exceeded its safety limit")


def get_event_rows_by_ids(
    ids: Iterable[str],
    batch_size: int = 200,
) -> list[dict[str, Any]]:
    """Return the event rows that currently exist for the requested IDs."""
    event_ids = list(dict.fromkeys(str(event_id) for event_id in ids if event_id))
    if not event_ids:
        return []
    c = client()
    rows: list[dict[str, Any]] = []
    for i in range(0, len(event_ids), batch_size):
        rows.extend(
            c.table("events")
            .select("*")
            .in_("id", event_ids[i : i + batch_size])
            .execute()
            .data
            or []
        )
    return rows
