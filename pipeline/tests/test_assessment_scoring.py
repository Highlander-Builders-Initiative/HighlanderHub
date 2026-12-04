import json
import unittest
from pathlib import Path

import assessment_scoring as scoring

GOLDEN = Path(__file__).parent / "fixtures/assessment_golden.json"


def payload(kind, *occurrences):
    return {"status": "complete", "result": {"kind": kind, "occurrences": list(occurrences), "schedule": None}}


class AssessmentScoringTest(unittest.TestCase):
    def test_all_day_range_reads_back_as_the_inclusive_last_day(self):
        got = scoring.answer(payload("activity", {"title": "Exhibition", "all_day": True,
                                                  "starts_at": "2026-09-12T00:00:00-07:00",
                                                  "ends_at": "2026-12-21T00:00:00-08:00"}))
        assert got["listings"][0]["start"] == "2026-09-12"
        assert got["listings"][0]["end"] == "2026-12-20"


    def test_timed_listing_is_local_pacific_clock(self):
        got = scoring.answer(payload("activity", {"title": "GM", "all_day": False,
                                                  "starts_at": "2026-11-04T02:00:00+00:00", "ends_at": None}))
        assert got["listings"][0]["start"] == "2026-11-03 18:00"


    def test_publishing_a_post_that_should_drop_is_a_wrong_decision(self):
        got = scoring.answer(payload("activity", {"title": "x", "all_day": True,
                                                  "starts_at": "2026-10-01T00:00:00-07:00", "ends_at": None}))
        result = scoring.score({"kind": "announcement", "also_ok": [], "listings": []}, got)
        assert not result["decision_ok"] and not result["correct"] and result["listing_fp"] == 1


    def test_drop_kinds_agree_on_the_decision_but_not_the_kind(self):
        result = scoring.score({"kind": "announcement", "listings": []}, scoring.answer(payload("uncertain")))
        assert result["decision_ok"] and result["correct"] and not result["kind_ok"]


    def test_refusal_counts_as_a_drop(self):
        result = scoring.score({"kind": "activity", "listings": [{"start": "2026-10-01"}]},
                               scoring.answer({"status": "error", "retryable": False}))
        assert not result["decision_ok"] and result["listing_fn"] == 1


    def test_missing_session_makes_a_published_item_incorrect(self):
        label = {"kind": "activity", "listings": [{"start": "2026-10-01 18:00"}, {"start": "2026-10-02 18:00"}]}
        got = scoring.answer(payload("activity", {"title": "a", "all_day": False,
                                                  "starts_at": "2026-10-01T18:00:00-07:00", "ends_at": None}))
        result = scoring.score(label, got)
        assert result["decision_ok"] and not result["correct"]
        assert (result["listing_tp"], result["listing_fn"]) == (1, 1)


    def test_mcnemar_matches_exact_binomial(self):
        assert round(scoring.mcnemar(12, 3), 4) == 0.0352
        assert round(scoring.mcnemar(5, 2), 3) == 0.453
        assert scoring.mcnemar(0, 0) == 1.0


    def test_weighted_summary_ignores_unweighted_corrections(self):
        rows = [{**scoring.score({"kind": "announcement", "listings": []}, scoring.answer(payload("announcement"))), "weight": 10},
                {**scoring.score({"kind": "announcement", "listings": []},
                                 scoring.answer(payload("activity", {"title": "x", "all_day": True, "ends_at": None,
                                                                     "starts_at": "2026-10-01T00:00:00-07:00"}))), "weight": None}]
        summary = scoring.summary(rows)
        assert summary["correct"] == 0.5
        assert summary["est_correct"] == 1.0


    def test_golden_set_is_well_formed(self):
        data = json.loads(GOLDEN.read_text())
        keys = [item["source_key"] for item in data["items"]]
        assert len(keys) == len(set(keys))
        for item in data["items"]:
            assert item["split"] in {"dev", "test"}
            assert item["source"]["texts"]
            for label in filter(None, (item.get("prelabel"), item.get("label"))):
                assert label["kind"] in {"activity", "deadline", "service_schedule", "announcement", "application", "uncertain"}
                for listing in label.get("listings") or []:
                    assert len(listing["start"]) in (10, 16)


    def test_schedules_that_differ_by_weekday_compare_as_a_set(self):
        a = {"first_day": "2026-12-07", "last_day": "2026-12-11", "weekdays": [0, 2], "windows": [["10:00", "12:00"]]}
        b = {"first_day": "2026-12-07", "last_day": "2026-12-11", "weekdays": [1], "windows": [["13:00", "15:00"]]}
        label = {"kind": "service_schedule", "listings": [], "schedule": [a, b]}
        assert scoring.score(label, {"kind": "service_schedule", "listings": [], "schedule": [b, a]})["correct"]
        assert not scoring.score(label, {"kind": "service_schedule", "listings": [], "schedule": a})["correct"]


if __name__ == "__main__":
    unittest.main()
