"""Score assessment answers against the labeled test set.

The labels (tests/fixtures/assessment_golden.json, see assessment_labeling.md)
say what the assessment step should produce. This module turns a model
answer into the same shape and compares the two:

- decision: publish or drop, the outcome that matters most;
- kind: the exact kind (drop kinds are interchangeable for the decision);
- listings: each expected session matched on its local start, then its end.

An item is "correct" when the decision is right and, for published items,
every listing matches exactly. Weighted rates use each item's stratum weight
(population / sample size) to estimate the rate over all posts; corrections
(admin-deleted or locked posts) carry no weight and count only unweighted.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from math import comb
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
PUBLISHED = {"activity", "deadline", "service_schedule"}


def _local(stamp: str | None, *, all_day: bool, end: bool = False) -> str | None:
    if not stamp:
        return None
    moment = datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone(PACIFIC)
    if not all_day:
        return moment.strftime("%Y-%m-%d %H:%M")
    day = moment.date()
    # A model's all-day end is the midnight after the last day; labels
    # name the last day itself.
    return (day - timedelta(days=1) if end else day).isoformat()


def answer(payload: dict) -> dict:
    """A saved or fresh assessment payload in label form."""
    if payload.get("status") != "complete":
        return {"kind": "refused", "listings": [], "schedule": None}
    result = payload["result"]
    listings = [{"title": item.get("title"), "start": _local(item.get("starts_at"), all_day=bool(item.get("all_day"))),
                 "end": _local(item.get("ends_at"), all_day=bool(item.get("all_day")), end=True),
                 "location": item.get("location") or ""} for item in result.get("occurrences") or []]
    schedule = result.get("schedule")
    if schedule:
        schedule = {"first_day": schedule.get("first_day"), "last_day": schedule.get("last_day"),
                    "weekdays": sorted(schedule.get("weekdays") or []),
                    "windows": [[w.get("start"), w.get("end")] for w in schedule.get("windows") or []]}
    return {"kind": result.get("kind"), "listings": listings, "schedule": schedule}


def _schedule_key(schedule: dict | list | None):
    """Comparable form of one schedule or, for hours that differ by weekday, several."""
    if not schedule:
        return None
    schedules = schedule if isinstance(schedule, list) else [schedule]
    return tuple(sorted((item.get("first_day"), item.get("last_day"), tuple(sorted(item.get("weekdays") or [])),
                         tuple(tuple(w) for w in item.get("windows") or [])) for item in schedules))


def score(label: dict, got: dict) -> dict:
    expected_publish = label["kind"] in PUBLISHED
    actual_publish = got["kind"] in PUBLISHED
    allowed = {label["kind"], *label.get("also_ok", [])}
    kind_ok = got["kind"] in allowed
    want = [item["start"] for item in label.get("listings", [])] if expected_publish else []
    have = [item["start"] for item in got["listings"]] if actual_publish else []
    unmatched = list(have)
    tp = ends_ok = 0
    for expected in label.get("listings", []) if expected_publish else []:
        if expected["start"] in unmatched:
            unmatched.remove(expected["start"])
            tp += 1
            match = next(item for item in got["listings"] if item["start"] == expected["start"])
            ends_ok += match["end"] == expected.get("end")
    fp, fn = len(have) - tp, len(want) - tp
    schedule_ok = _schedule_key(label.get("schedule")) == _schedule_key(got.get("schedule"))
    decision_ok = expected_publish == actual_publish
    correct = decision_ok and (not expected_publish or (fp == 0 and fn == 0 and schedule_ok))
    return {"expected_publish": expected_publish, "actual_publish": actual_publish, "decision_ok": decision_ok,
            "kind_ok": kind_ok, "listing_tp": tp, "listing_fp": fp, "listing_fn": fn, "ends_ok": ends_ok,
            "schedule_ok": schedule_ok, "correct": correct}


def _rate(rows: list[dict], key: str, *, weighted: bool) -> float | None:
    rows = [row for row in rows if not weighted or row.get("weight")]
    total = sum(row["weight"] if weighted else 1 for row in rows)
    if not total:
        return None
    return sum((row["weight"] if weighted else 1) for row in rows if row[key]) / total


def summary(rows: list[dict]) -> dict:
    """Headline numbers over scored rows (each a score() result plus weight)."""
    out = {"items": len(rows)}
    for weighted in (False, True):
        prefix = "est_" if weighted else ""
        pool = [row for row in rows if not weighted or row.get("weight")]
        weight = (lambda row: row["weight"]) if weighted else (lambda row: 1)
        published = [row for row in pool if row["actual_publish"]]
        wanted = [row for row in pool if row["expected_publish"]]
        out[prefix + "correct"] = _rate(pool, "correct", weighted=weighted)
        out[prefix + "decision_accuracy"] = _rate(pool, "decision_ok", weighted=weighted)
        # Precision: of posts that published, how many should have.
        out[prefix + "publish_precision"] = (sum(weight(r) for r in published if r["expected_publish"])
                                             / sum(weight(r) for r in published)) if published else None
        # Recall: of posts that should publish, how many did.
        out[prefix + "publish_recall"] = (sum(weight(r) for r in wanted if r["actual_publish"])
                                          / sum(weight(r) for r in wanted)) if wanted else None
    tp, fp, fn = (sum(row[key] for row in rows) for key in ("listing_tp", "listing_fp", "listing_fn"))
    out["listing_precision"] = tp / (tp + fp) if tp + fp else None
    out["listing_recall"] = tp / (tp + fn) if tp + fn else None
    out["listing_end_accuracy"] = sum(row["ends_ok"] for row in rows) / tp if tp else None
    out["kind_accuracy"] = _rate(rows, "kind_ok", weighted=False)
    return out


def mcnemar(fixed: int, broke: int) -> float:
    """Two-sided exact McNemar p-value for paired correct/incorrect flips."""
    n = fixed + broke
    if not n:
        return 1.0
    tail = sum(comb(n, k) for k in range(min(fixed, broke) + 1)) / 2 ** n
    return min(1.0, 2 * tail)
