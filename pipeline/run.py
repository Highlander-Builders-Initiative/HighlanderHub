"""Single entry point: Apify collection -> OCR -> assessment -> publication.

Each source is independent. A failure in one shouldn't kill the others, so
we log and keep going.

Stages:
  -. Stop unless the database has every migration in this checkout.
  0. Gradually retire finished events and unreferenced old flyers.
  1. Collect Instagram feed posts through the Apify API.
  2. Extract cached post images with Google Vision OCR.
  3. Look up posts for events starting soon and withdraw deleted ones.
  4. Assess and publish the post archive even when collection failed.
  5. Reconcile corroborated events and send eligible free-food alerts.

Every run ends with a per-stage summary — printed to the log and appended to
`data/run_history.jsonl`. Because stage failures are isolated, a dead source
still produces a working feed: without the summary the only signal is a
nonzero exit code, which is easy to attribute to whichever source broke last.
The history file answers "when did this stage last succeed?" without having to
reconstruct it from raw-file mtimes.
"""
from __future__ import annotations

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from functools import cached_property
from typing import Any

import assessed_events
import db
import duplicate_scorer
import extract_posts
import reconcile_events
import apify_posts
import post_recheck
import event_retention
import project_usage
import refresh_flyers
from config import DATA_DIR, load_account_meta
from post_archive import ArchiveIndex

log = logging.getLogger("pipeline.run")

RUN_HISTORY = DATA_DIR / "run_history.jsonl"


@dataclass
class StageResult:
    name: str
    ok: bool
    seconds: float
    error: str | None = None


@dataclass
class InstagramPosts:
    """Keep extracted posts available for publication."""

    posts: list[tuple[dict, dict]] = field(default_factory=list)
    cached_only: bool = False
    archive: ArchiveIndex = field(default_factory=ArchiveIndex)

    @cached_property
    def meta(self) -> dict[str, dict[str, Any]]:
        # A failed load remains retryable during publication.
        return load_account_meta()

    def extract_posts(self) -> None:
        self.posts, stats = extract_posts.extract_all(set(self.meta), cached_only=self.cached_only,
                                                    archive=self.archive)
        if stats.get("stopped_at"):
            raise RuntimeError(f"Extraction stopped at {stats['stopped_at']}; completed posts retained")
        if stats.get("errors"):
            raise RuntimeError(f"Extraction failed for {stats['errors']} post(s) and continued past them; "
                               f"first: {stats['first_error']}")

    def publish(self) -> None:
        assessed_events.publish_posts(
            self.posts, datetime.now(timezone.utc).isoformat(),
            meta=self.meta, notify=False,
        )


def _safe(name: str, fn, results: list[StageResult]) -> bool:
    """Run one stage, record its outcome, and keep the pipeline going."""
    started = time.monotonic()
    try:
        fn()
    except KeyboardInterrupt:
        results.append(StageResult(name, False, time.monotonic() - started,
                                   "KeyboardInterrupt: interrupted; saved work retained for resume"))
        raise
    except (Exception, SystemExit) as e:  # noqa: BLE001 — per-source isolation
        log.error("%s failed: %s", name, e, exc_info=True)
        results.append(
            StageResult(
                name, False, time.monotonic() - started, f"{type(e).__name__}: {e}"
            )
        )
        return False
    results.append(StageResult(name, True, time.monotonic() - started))
    return True


def _log_summary(results: list[StageResult], total_seconds: float) -> None:
    if not results:
        log.error("run summary: no stages ran")
        return

    width = max(len(r.name) for r in results)
    log.info("---- run summary ----")
    for r in results:
        log.info(
            "  %-*s  %-6s %6.1fs%s",
            width,
            r.name,
            "ok" if r.ok else "FAILED",
            r.seconds,
            f"  {r.error}" if r.error else "",
        )

    failed = [r.name for r in results if not r.ok]
    if failed:
        log.error(
            "run FAILED in %.1fs — %d of %d stages broken: %s",
            total_seconds,
            len(failed),
            len(results),
            ", ".join(failed),
        )
    else:
        log.info("run ok in %.1fs — %d stages", total_seconds, len(results))


def _write_history(results: list[StageResult], total_seconds: float) -> None:
    """Append one JSON line per run. Best-effort: never break a run over it."""
    record = {
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "ok": all(r.ok for r in results),
        "seconds": round(total_seconds, 1),
        "stages": [
            {
                "name": r.name,
                "ok": r.ok,
                "seconds": round(r.seconds, 1),
                **({"error": r.error} if r.error else {}),
            }
            for r in results
        ],
        "resume": {
            "command": "pipeline/.venv/bin/python pipeline/run.py",
            "instructions": "Resolve the reported API/configuration error, then rerun. "
                            "Unfinished Apify batches resume without repeating completed batches. "
                            "A CollectionHalted stage stops paid batches on purpose and keeps "
                            "doing so until its cause is reviewed and run.py is rerun with "
                            "--resume-halted (in Actions: run the workflow manually with "
                            "resume_halted checked). "
                            "Post extractions and assessments reuse their saved caches.",
            "checkpoints": "Supabase instagram_post_checkpoints",
            "apify_plan": str(DATA_DIR / "apify_plan.json"),
        },
    }
    try:
        RUN_HISTORY.parent.mkdir(parents=True, exist_ok=True)
        with RUN_HISTORY.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
        from post_archive import write_json
        write_json(RUN_HISTORY.with_name("last_run.json"), record)
    except OSError as e:
        log.warning("could not append to %s: %s", RUN_HISTORY, e)


def _report(results: list[StageResult], total_seconds: float) -> None:
    _log_summary(results, total_seconds)
    _write_history(results, total_seconds)


def _run_stages(results: list[StageResult], *, resume_halted: bool) -> None:
    # Nothing runs against a database that lacks this checkout's migrations.
    if not _safe("supabase.migrations", db.client, results):
        return
    _safe("events.retention", event_retention.main, results)
    # Apify failures do not invalidate already mirrored posts or their CDN URLs.
    # Continue OCR on the completed prefix even if dataset pagination stopped.
    posts = InstagramPosts()
    _safe("instagram.posts.collect",
          lambda: apify_posts.main(resume_halted=resume_halted, archive=posts.archive), results)
    # Opt-in: fresh links for upcoming events missing a flyer, before extraction
    # reads the archive, so this run's publication can upload them.
    _safe("instagram.flyer_refresh", lambda: refresh_flyers.main(archive=posts.archive), results)
    _safe("instagram.posts.extract", posts.extract_posts, results)
    _safe("instagram.recheck", post_recheck.main, results)
    _safe("instagram.publish", posts.publish, results)
    _safe("events.reconcile", reconcile_events.main, results)
    # How the duplicate scorer that reconcile acts on scores every admin decision. Writes nothing.
    _safe("events.duplicate_report", duplicate_scorer.main, results)
    # Last, so it measures this run's uploads; fails well before a plan limit.
    _safe("supabase.usage", project_usage.main, results)


def main(*, resume_halted: bool = False) -> None:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s"
    )
    started = time.monotonic()
    results: list[StageResult] = []
    try:
        _run_stages(results, resume_halted=resume_halted)
    finally:
        # KeyboardInterrupt / unexpected abort still gets a summary.
        _report(results, time.monotonic() - started)
    if not all(r.ok for r in results):
        sys.exit(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run the Instagram event pipeline.")
    parser.add_argument("--resume-halted", action="store_true",
                        help="Resume Apify batches stopped by a reviewed abort or output contract failure")
    args = parser.parse_args()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[logging.StreamHandler(), RotatingFileHandler(DATA_DIR / "run.log", maxBytes=5_000_000, backupCount=1)],
    )
    main(resume_halted=args.resume_halted)
