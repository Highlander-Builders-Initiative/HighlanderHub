"""Rebuild the admin-decision fixture the duplicate scorer trains on.

Every answer given on the admin page's unsure-duplicates list is a label.
Retrain every few weeks, or after a batch of answers:

    python export_duplicate_labels.py && python train_duplicate_scorer.py --write

It reads event_duplicate_reviews (admin decisions only: the scorer's own are
not evidence about the scorer) and the live feed for the word counts. The
only write is to event_flyer_hashes, caching the hash of any snapshot flyer
not hashed before, which downloads that flyer once.
"""
from __future__ import annotations

import argparse
import json
from datetime import date
from pathlib import Path

ADMIN_FILE = Path(__file__).parent / "tests/fixtures/duplicate-admin-decisions.json"
# The listing fields the scorer reads, as the admin saw them.
KEPT = ("all_day", "content_kind", "description", "ends_at", "host", "host_handle", "hosts", "id", "image_is_video",
        "image_url", "location", "rsvp_url", "source", "source_url", "starts_at", "title")


def labelled_pairs(reviews: list[dict]) -> tuple[dict, list[dict]]:
    """Each decided pair as the admin saw it, keyed by listing id and decision time."""
    rows, pairs = {}, []
    for review in sorted(reviews, key=lambda r: (r.get("decided_at") or "", r["event_id"], r["other_event_id"])):
        left, right = review.get("event_snapshot"), review.get("other_snapshot")
        if review["status"] not in ("duplicate", "different") or not isinstance(left, dict) \
                or not isinstance(right, dict):
            continue
        keys = []
        for snapshot in (left, right):
            keys.append(f"{snapshot['id']}@{review.get('decided_at')}")
            rows[keys[-1]] = {field: snapshot[field] for field in KEPT if field in snapshot}
        pairs.append({"a": keys[0], "b": keys[1], "label": review["status"], "source": "admin"})
    return rows, pairs


def _admin_reviews() -> list[dict]:
    from db import client
    found = []
    for offset in range(0, 1_000_000, 200):
        batch = (client().table("event_duplicate_reviews")
                 .select("event_id,other_event_id,status,decided_at,event_snapshot,other_snapshot")
                 .neq("status", "pending").eq("decided_by", "admin")
                 .order("event_id").order("other_event_id").range(offset, offset + 199).execute().data or [])
        found.extend(batch)
        if len(batch) < 200:
            return found
    raise RuntimeError("Duplicate review pagination exceeded its safety limit")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", type=Path, default=ADMIN_FILE)
    args = parser.parse_args()

    import db
    import duplicate_scorer
    import flyer_hash
    from event_identity import imported_row_kind

    rows, pairs = labelled_pairs(_admin_reviews())
    corpus = duplicate_scorer.word_accounts([row for row in db.get_event_rows() if imported_row_kind(row) != "other"])
    corpus["flyers"] = dict(sorted(flyer_hash.flyer_hashes(list(rows.values())).items()))
    today = date.today().isoformat()
    note = (f"Admin decisions from event_duplicate_reviews, exported read-only on {today} by "
            "export_duplicate_labels.py: each pair as the admin saw it (event_snapshot, other_snapshot), keyed by "
            "listing id and decision time. corpus counts the live feed that day; corpus.flyers holds the dHash of "
            "each snapshot flyer still in storage (flyer_hash.py).")
    args.out.write_text(json.dumps({"note": note, "corpus": corpus, "rows": rows, "pairs": pairs},
                                   indent=1, ensure_ascii=False) + "\n")
    counts = {label: sum(pair["label"] == label for pair in pairs) for label in ("duplicate", "different")}
    print(f"{len(pairs)} admin decisions ({counts['duplicate']} duplicate, {counts['different']} different), "
          f"{len(corpus['flyers'])} flyers hashed -> {args.out}")


if __name__ == "__main__":
    main()
