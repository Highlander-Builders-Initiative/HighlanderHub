"""Draw the labeled test set for the assessment prompt from live data.

    set -a; source ~/highlanderhub-migrate.env; set +a
    python sample_assessment_golden.py --out tests/fixtures/assessment_golden.json

Reads production in a read-only transaction through psql (no pipeline
credentials needed). The sample is stratified by the model's saved verdict so
that dropped posts (announcement, uncertain, refused) are checked too: only
they can show missed events. Every post an admin deleted or locked is added,
since those are known corrections. Each item carries a weight, its bucket's
population over its sample size, so overall rates can be estimated.

The draw is deterministic for a given --seed and database state. An existing
output file keeps its labels: items already there are carried over unchanged.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import assessment_scoring as scoring

PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/libpq/bin/psql")
# Posts since the current model took over (2026-09-17) and the fall term began.
SINCE = "2026-09-20"
QUOTAS = {"activity": 50, "announcement": 45, "uncertain": 25, "deadline": 20,
          "application": 20, "service_schedule": 10, "refused": 20}
# 1 in 4 items is held out: never look at it while editing the prompt.
TEST_SHARE = 4

BUCKET_SQL = """case when assessment->>'status' = 'complete' then assessment->'result'->>'kind'
                     when assessment->>'retryable' = 'false' then 'refused' end"""


def query(sql: str):
    env = {**os.environ, "PGOPTIONS": "-c default_transaction_read_only=on"}
    done = subprocess.run([PSQL, os.environ["NEW_DB_URL"], "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql],
                          capture_output=True, text=True, env=env)
    if done.returncode:
        # Never re-raise with the command line: it holds the connection URL.
        raise SystemExit(f"psql failed: {done.stderr.strip()}")
    out = done.stdout.strip()
    return json.loads(out) if out else None


def verdict(assessment: dict) -> dict:
    """The saved model answer in label form, plus its stated reason."""
    if assessment.get("status") != "complete":
        return {"kind": "refused" if assessment.get("retryable") is False else "error", "listings": [],
                "schedule": None, "error": (assessment.get("error") or "")[:400]}
    return {**scoring.answer(assessment), "date_role": assessment["result"].get("date_role"),
            "reason": assessment["result"].get("reason")}


def split(source_key: str) -> str:
    return "test" if int(hashlib.sha256(source_key.encode()).hexdigest()[:8], 16) % TEST_SHARE == 0 else "dev"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--seed", default="golden-2026-12")
    args = parser.parse_args()

    population = {row["bucket"]: row["n"] for row in query(f"""
        select coalesce(json_agg(t), '[]') from (
          select {BUCKET_SQL} as bucket, count(*) as n from source_assessments
          where origin = 'instagram' and (assessment->'source'->>'posted_at')::timestamptz >= '{SINCE}'
          group by 1) t""") if row["bucket"]}

    picked: dict[str, dict] = {}
    for bucket, quota in QUOTAS.items():
        for row in query(f"""
            select coalesce(json_agg(t), '[]') from (
              select source_key, assessment from source_assessments
              where origin = 'instagram' and {BUCKET_SQL} = '{bucket}'
                and (assessment->'source'->>'posted_at')::timestamptz >= '{SINCE}'
              order by md5(source_key || '{args.seed}') limit {quota}) t"""):
            picked[row["source_key"]] = {"stratum": bucket, "assessment": row["assessment"],
                                         "weight": round(population.get(bucket, 0) / quota, 2)}

    # Known corrections: posts behind an event an admin deleted or locked.
    corrections = query("""
        select coalesce(json_agg(t), '[]') from (
          select s.source_key, c.reason, case when s.assessment ? 'source' then s.assessment
                 else s.last_complete_assessment end as assessment from (
            select 'instagram:post:' || substring(event_id from '_p(\\d+)') as key, 'admin deleted' as reason
              from deleted_events where event_id ~ '^ig_.*_p\\d+'
            union all
            select 'instagram:post:' || substring(id from '_p(\\d+)'), 'admin locked'
              from events where is_locked and id ~ '^ig_.*_p\\d+'
          ) c join source_assessments s on s.source_key = c.key
          where s.assessment ? 'source' or s.last_complete_assessment ? 'source') t""")
    for row in corrections:
        item = picked.setdefault(row["source_key"], {"stratum": "correction", "assessment": row["assessment"], "weight": None})
        item.setdefault("corrections", [])
        if row["reason"] not in item["corrections"]:
            item["corrections"].append(row["reason"])

    media_ids = [key.rsplit(":", 1)[1] for key in picked]
    posts = {row["media_id"]: row for row in query(f"""
        select coalesce(json_agg(t), '[]') from (
          select media_id, handle, owner_username, permalink from instagram_posts
          where media_id = any(array[{','.join(f"'{m}'" for m in media_ids)}])) t""")}
    events = {}
    for row in query(f"""
        select coalesce(json_agg(t), '[]') from (
          select s.source_key, e.id, e.title, e.image_url as flyer_url, e.content_kind from source_assessments s
          join events e on e.id = any(s.event_ids)
          where s.source_key = any(array[{','.join(f"'{k}'" for k in picked)}])) t"""):
        events.setdefault(row["source_key"], []).append({key: row[key] for key in ("id", "title", "flyer_url", "content_kind")})

    existing = {}
    if args.out.exists():
        existing = {item["source_key"]: item for item in json.loads(args.out.read_text())["items"]}
    items = []
    for key, item in sorted(picked.items()):
        if key in existing:
            items.append(existing[key])
            continue
        source, post = item["assessment"]["source"], posts.get(key.rsplit(":", 1)[1], {})
        items.append({
            "source_key": key, "split": split(key), "stratum": item["stratum"], "weight": item["weight"],
            "corrections": item.get("corrections", []),
            "handle": post.get("handle"), "owner": post.get("owner_username"), "permalink": post.get("permalink"),
            "source": source, "model_verdict": verdict(item["assessment"]), "published": events.get(key, []),
            # Filled by pre-labeling, then confirmed or corrected by a person.
            "prelabel": None, "label": None,
        })
    for key, item in existing.items():
        if key not in picked:
            items.append(item)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({
        "drawn_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "seed": args.seed, "since": SINCE,
        "quotas": QUOTAS, "population": population, "items": items}, indent=1, ensure_ascii=False) + "\n")
    counts = {}
    for item in items:
        counts[item["stratum"]] = counts.get(item["stratum"], 0) + 1
    print(f"{len(items)} items -> {args.out}: {counts}; test split {sum(i['split'] == 'test' for i in items)}")


if __name__ == "__main__":
    main()
