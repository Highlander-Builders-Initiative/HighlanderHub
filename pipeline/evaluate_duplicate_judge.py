"""Measure the duplicate judge on labelled pairs the scorer leaves to it.

    python evaluate_duplicate_judge.py                 # every such pair: one paid model call each
    python evaluate_duplicate_judge.py --limit 20
    python evaluate_duplicate_judge.py --prompts out.jsonl   # write the prompts only; no call

The pairs are the admin's decisions and the pairs read from public listings
(tests/fixtures), keeping those the shipped scorer neither merges nor keeps
apart: exactly what the judge decides in production. Prints each mistake and
the totals. Calls go through the assessment's client, so the same
credentials and billing apply (about 1,500 input tokens a pair).
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

import duplicate_judge
import duplicate_scorer
from train_duplicate_scorer import ADMIN_FILE, PAIRS_FILE


def band_pairs(paths: list[Path], scorer: duplicate_scorer.Scorer) -> list[dict]:
    found, seen = [], set()
    for path in paths:
        data = json.loads(path.read_text())
        for pair in data["pairs"]:
            left, right = data["rows"][pair["a"]], data["rows"][pair["b"]]
            ids = frozenset((left["id"], right["id"]))
            if pair["label"] == "unclear" or pair["source"] == "rules" or ids in seen:
                continue
            seen.add(ids)
            if scorer.verdict(scorer.score(left, right, data["corpus"])) == "review":
                found.append({"left": left, "right": right, "duplicate": pair["label"] == "duplicate",
                              "source": pair["source"]})
    return found


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--limit", type=int)
    parser.add_argument("--prompts", type=Path, help="write the prompts as JSON lines and call nothing")
    args = parser.parse_args()
    pairs = band_pairs([ADMIN_FILE, PAIRS_FILE], duplicate_scorer.Scorer())[:args.limit]
    if args.prompts:
        with args.prompts.open("w") as out:
            for i, pair in enumerate(pairs):
                out.write(json.dumps({"i": i, "duplicate": pair["duplicate"], "source": pair["source"],
                                      "prompt": duplicate_judge.prompt(pair["left"], pair["right"])},
                                     ensure_ascii=False) + "\n")
        print(f"wrote {len(pairs)} prompts to {args.prompts}")
        return
    usage: list = []
    # An evaluation asks about every pair, past the per-run cap.
    duplicate_judge.MAX_CALLS = len(pairs)
    verdicts = duplicate_judge.judge([(p["left"], p["right"]) for p in pairs], usage=usage)
    counts = Counter()
    for pair in pairs:
        key = frozenset((pair["left"]["id"], pair["right"]["id"]))
        if key not in verdicts:
            counts["unanswered"] += 1
            continue
        same, reason = verdicts[key]
        counts[("right" if same == pair["duplicate"] else "wrong", pair["source"] == "admin")] += 1
        if same != pair["duplicate"]:
            print(f"{'MERGED' if same else 'KEPT APART'} a labelled {'duplicate' if pair['duplicate'] else 'different'} "
                  f"pair [{pair['source']}]: {pair['left']['title']!r} (@{pair['left']['host_handle']}) / "
                  f"{pair['right']['title']!r} (@{pair['right']['host_handle']}): {reason}")
    answered = sum(v for k, v in counts.items() if k != "unanswered")
    right = counts[("right", True)] + counts[("right", False)]
    print(f"{len(pairs)} pairs; {answered} answered, {right} right ({right / max(1, answered):.1%}); "
          f"admin decisions {counts[('right', True)]} right, {counts[('wrong', True)]} wrong; "
          f"unanswered {counts['unanswered']}")
    tokens = sum(u["prompt_token_count"] for u in usage), sum(u["candidates_token_count"] for u in usage)
    print(f"tokens: {tokens[0]} in, {tokens[1]} out")


if __name__ == "__main__":
    main()
