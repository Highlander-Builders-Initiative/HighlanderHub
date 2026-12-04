"""Run the reviewed semantic cases through the actual model, without publishing.

    python evaluate_content_assessment.py --report /tmp/assessment-eval.json

Unlike contract tests, this measures real classification responses. The report
records failures and source evidence; it contains no credentials. Existing
versioned assessments are reused unless --fresh is supplied.

To trial another model, override it and also re-assess a sample of saved real
decisions. These are fresh calls; nothing is cached or published:

    python evaluate_content_assessment.py --report /tmp/eval.json \\
        --model gemini-3.5-flash-lite --archive 30

A saved decision is the current model's answer, not ground truth: archive
disagreements need a human look and do not fail the run.

The labeled test set (tests/fixtures/assessment_golden.json, labeled per
assessment_labeling.md) measures accuracy. Score what production already
decided, at no cost, or run a prompt fresh and compare it with an earlier run:

    python evaluate_content_assessment.py --golden --saved --report /tmp/saved.json
    python evaluate_content_assessment.py --golden --report /tmp/current.json
    python evaluate_content_assessment.py --golden --prompt /tmp/prompt-v12.txt \
        --report /tmp/v12.json --compare /tmp/current.json

--split defaults to dev. Look at test only to confirm a finished prompt.
"""
import argparse
import hashlib
import itertools
import json
import logging
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import assessment_scoring as scoring
import content_assessment as semantic

TOKEN_KEYS = ("prompt_token_count", "cached_content_token_count", "candidates_token_count", "thoughts_token_count")


def fresh_assessment(source: dict, usage: list) -> dict:
    try:
        return {"status": "complete", "result": semantic.assess(source, usage=usage)}
    except semantic.GroundingRejected as exc:
        return {"status": "error", "error": str(exc), "retryable": False, "validation_attempts": exc.attempts}


def decision(payload: dict) -> dict:
    """What publication acts on: kind, date role and dates, or a refusal."""
    if payload.get("status") != "complete":
        return {"status": "refused" if payload.get("retryable") is False else "error"}
    result, schedule = payload["result"], payload["result"].get("schedule")
    starts = (datetime.fromisoformat(item["starts_at"].replace("Z", "+00:00")) for item in result["occurrences"])
    return {"kind": result["kind"], "date_role": result["date_role"],
            "starts_at": sorted(start.astimezone(timezone.utc).isoformat() for start in starts),
            "schedule": schedule and [schedule["first_day"], schedule["last_day"], sorted(schedule["weekdays"])]}


def archive_sample(limit: int) -> list[dict]:
    """Saved model decisions, taken round-robin across kinds and refusals."""
    from assessed_events import CACHE_DIR

    groups = defaultdict(list)
    for path in sorted(CACHE_DIR.glob("*.json")):
        saved = json.loads(path.read_text())
        # Reviewed decisions are regressions, not model answers; only Instagram
        # sources are still assessed.
        if not saved.get("model") or saved["source"].get("origin") != "instagram":
            continue
        if saved.get("status") == "complete":
            groups[saved["result"]["kind"]].append(saved)
        elif saved.get("retryable") is False:
            groups["refused"].append(saved)
    return [saved for row in itertools.zip_longest(*groups.values()) for saved in row if saved][:limit]


GOLDEN = Path(__file__).parent / "tests/fixtures/assessment_golden.json"


def golden_items(split: str, *, prelabels: bool) -> list[dict]:
    """Labeled items in the split; prelabels stand in for unreviewed labels only on request."""
    items = []
    for item in json.loads(GOLDEN.read_text())["items"]:
        label = item.get("label") or (item.get("prelabel") if prelabels else None)
        if label and (split == "all" or item["split"] == split):
            items.append({**item, "expected": label})
    return items


def run_golden(args, usage: list) -> tuple[list[dict], dict]:
    items = golden_items(args.split, prelabels=args.prelabels)
    rows = []
    for item in items:
        started = time.monotonic()
        if args.saved:
            got = {key: item["model_verdict"].get(key) for key in ("kind", "listings", "schedule")}
            payload = None
        else:
            try:
                payload = fresh_assessment(item["source"], usage)
            except Exception as exc:
                payload = {"status": "error", "error": str(exc)}
            got = scoring.answer(payload)
        result = scoring.score(item["expected"], got)
        rows.append({"source_key": item["source_key"], "split": item["split"], "stratum": item["stratum"],
                     "weight": item["weight"], "permalink": item.get("permalink"), **result,
                     "expected": item["expected"], "got": got,
                     "seconds": round(time.monotonic() - started, 1), "assessment": payload})
        logging.info("%s %s %s -> %s", "PASS" if result["correct"] else "FAIL", item["source_key"],
                     item["expected"]["kind"], got["kind"])
    return rows, scoring.summary(rows)


def compare(rows: list[dict], earlier: Path) -> dict:
    """Paired flips against an earlier golden report: what this run fixed and broke."""
    before = {row["source_key"]: row for row in json.loads(earlier.read_text()).get("golden", [])}
    fixed = [row["source_key"] for row in rows if row["source_key"] in before
             and row["correct"] and not before[row["source_key"]]["correct"]]
    broke = [row["source_key"] for row in rows if row["source_key"] in before
             and not row["correct"] and before[row["source_key"]]["correct"]]
    return {"against": str(earlier), "paired": sum(row["source_key"] in before for row in rows),
            "fixed": fixed, "broke": broke, "p_value": scoring.mcnemar(len(fixed), len(broke))}


def print_golden(summary: dict, comparison: dict | None) -> None:
    def pct(value):
        return "n/a" if value is None else f"{value:.1%}"
    print(f"golden: {summary['items']} items; correct {pct(summary['correct'])}, "
          f"decision {pct(summary['decision_accuracy'])}, publish precision {pct(summary['publish_precision'])}, "
          f"recall {pct(summary['publish_recall'])}")
    print(f"  estimated over all posts: correct {pct(summary['est_correct'])}, "
          f"publish precision {pct(summary['est_publish_precision'])}, recall {pct(summary['est_publish_recall'])}")
    print(f"  listings: precision {pct(summary['listing_precision'])}, recall {pct(summary['listing_recall'])}, "
          f"ends {pct(summary['listing_end_accuracy'])}; exact kind {pct(summary['kind_accuracy'])}")
    if comparison:
        print(f"  vs {comparison['against']}: fixed {len(comparison['fixed'])}, broke {len(comparison['broke'])} "
              f"of {comparison['paired']} paired (McNemar p={comparison['p_value']:.3f})")
        for name in ("fixed", "broke"):
            for key in comparison[name]:
                print(f"    {name}: {key}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--fresh", action="store_true")
    parser.add_argument("--synthetic", action="store_true", help="only authored test examples; exclude saved real source content")
    parser.add_argument("--model", help=f"trial this model instead of {semantic.MODEL} (implies --fresh)")
    parser.add_argument("--temperature", type=float, help=f"instead of {semantic.TEMPERATURE} (implies --fresh)")
    parser.add_argument("--flex", action="store_true", help="use Flex PayGo (implies --fresh)")
    parser.add_argument("--archive", type=int, default=0, metavar="N",
                        help="also re-assess N saved real decisions and report agreement (implies --fresh)")
    parser.add_argument("--golden", action="store_true", help="score against the labeled test set instead of the reviewed cases")
    parser.add_argument("--split", choices=("dev", "test", "all"), default="dev", help="golden split (default dev)")
    parser.add_argument("--saved", action="store_true", help="golden: score production's saved answers; no model calls")
    parser.add_argument("--prelabels", action="store_true", help="golden: use unreviewed pre-labels where no reviewed label exists")
    parser.add_argument("--prompt", type=Path, help="golden: use this prompt text instead of content_assessment.PROMPT")
    parser.add_argument("--compare", type=Path, metavar="REPORT", help="golden: report flips against an earlier golden report")
    args = parser.parse_args()
    if args.golden:
        logging.basicConfig(level=logging.INFO)
        semantic.MODEL = args.model or semantic.MODEL
        semantic.TEMPERATURE = semantic.TEMPERATURE if args.temperature is None else args.temperature
        semantic.FLEX = args.flex or semantic.FLEX
        if args.prompt:
            semantic.PROMPT = args.prompt.read_text()
        usage = []
        rows, summary = run_golden(args, usage)
        comparison = compare(rows, args.compare) if args.compare else None
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({
            "model": semantic.MODEL, "temperature": semantic.TEMPERATURE, "saved": args.saved,
            "prompt": str(args.prompt) if args.prompt else "content_assessment.PROMPT",
            "prompt_sha256": hashlib.sha256(semantic.PROMPT.encode()).hexdigest()[:12], "split": args.split,
            "model_calls": len(usage), "tokens": {key: sum(call[key] for call in usage) for key in TOKEN_KEYS},
            "summary": summary, "comparison": comparison, "golden": rows}, indent=2, ensure_ascii=False))
        print_golden(summary, comparison)
        print(args.report)
        return
    if args.synthetic and args.archive:
        parser.error("--archive re-assesses saved real sources; it cannot be combined with --synthetic")
    logging.basicConfig(level=logging.INFO)
    semantic.MODEL = args.model or semantic.MODEL
    semantic.TEMPERATURE = semantic.TEMPERATURE if args.temperature is None else args.temperature
    semantic.FLEX = args.flex or semantic.FLEX
    fresh = args.fresh or bool(args.model or args.temperature is not None or args.flex or args.archive)
    cases = json.loads((Path(__file__).parent / "tests/fixtures/content_assessment_cases.json").read_text())
    if args.synthetic:
        cases = [case for case in cases if case.get("synthetic", False)]
    # Imported here so the golden set can be scored without pipeline dependencies.
    from assessed_events import cached_assessment

    usage, results, archive = [], [], []
    for case in cases:
        started = time.monotonic()
        try:
            payload = fresh_assessment(case["source"], usage) if fresh else cached_assessment(case["source"]).payload
            kind = payload.get("result", {}).get("kind")
            # A reminder can name today's service session or its whole service
            # schedule. Either interpretation must produce individual sessions.
            # A list accepts any of several readings that all publish the same.
            expected = set(case["expected_kind"]) if isinstance(case["expected_kind"], list) else {case["expected_kind"]}
            if "service_schedule" in expected:
                expected.add("activity")
            passed = payload["status"] == "complete" and kind in expected
            if "expected_date_role" in case:
                passed &= payload.get("result", {}).get("date_role") == case["expected_date_role"]
            if "expected_starts_at" in case:
                passed &= sorted(item["starts_at"] for item in payload.get("result", {}).get("occurrences", [])) == sorted(case["expected_starts_at"])
        except Exception as exc:
            payload, passed = {"status":"error", "error":str(exc)}, False
        results.append({"name":case["name"], "expected_kind":case["expected_kind"], "passed":passed,
                        "expected_date_role":case.get("expected_date_role"),
                        "expected_starts_at":case.get("expected_starts_at"),
                        "seconds":round(time.monotonic() - started, 1), "assessment":payload})
        logging.info("%s %s", "PASS" if passed else "FAIL", case["name"])
    for saved in archive_sample(args.archive):
        started = time.monotonic()
        try:
            payload = fresh_assessment(saved["source"], usage)
        except Exception as exc:
            payload = {"status":"error", "error":str(exc)}
        before, after = decision(saved), decision(payload)
        archive.append({"source_key":saved["source"]["source_key"], "agrees":before == after, "saved":before,
                        "trial":after, "seconds":round(time.monotonic() - started, 1), "assessment":payload})
        logging.info("%s %s", "SAME" if before == after else "DIFF", saved["source"]["source_key"])
    tokens = {key: sum(call[key] for call in usage) for key in TOKEN_KEYS}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps({"model":semantic.MODEL, "temperature":semantic.TEMPERATURE, "flex":semantic.FLEX,
                                       "model_calls":len(usage), "tokens":tokens, "cases":results, "archive":archive},
                                      indent=2, ensure_ascii=False))
    failed = sum(not item["passed"] for item in results)
    print(f"{semantic.MODEL} temperature={semantic.TEMPERATURE} flex={semantic.FLEX}: "
          f"{len(results)-failed}/{len(results)} semantic cases passed")
    if archive:
        refusals = [sum(item[side].get("status") == "refused" for item in archive) for side in ("saved", "trial")]
        errors = sum(item["trial"].get("status") == "error" for item in archive)
        print(f"{sum(item['agrees'] for item in archive)}/{len(archive)} saved decisions unchanged; "
              f"refusals {refusals[0]} -> {refusals[1]}; {errors} call errors")
    if usage:
        seconds = [item["seconds"] for item in results + archive]
        print(f"{len(usage)} model calls in {sum(seconds):.0f}s (slowest {max(seconds):.0f}s); "
              + ", ".join(f"{key.removesuffix('_token_count')} {value}" for key, value in tokens.items()))
    print(args.report)
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
