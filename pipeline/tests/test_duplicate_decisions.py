"""The scorer decides the pairs it is sure of, and what is recorded."""
import copy
import json
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import db  # noqa: E402
import duplicate_scorer as scorer  # noqa: E402
import flyer_hash  # noqa: E402
import reconcile_events as reconcile  # noqa: E402

DATA = json.loads((Path(__file__).parent / 'fixtures/duplicate-scorer-pairs.json').read_text())
CORPUS = DATA['corpus']
MODEL = scorer.Scorer()
UNDECIDED = scorer.Scorer(MODEL.model | {'merge_at': 1.1, 'dismiss_below': 0.0, 'by_kind': {}})


def titled(title, handle):
    return next(copy.deepcopy(row) for row in DATA['rows'].values()
                if row['title'] == title and row['host_handle'] == handle)


CARDS = [titled('Hands On Health Care X Project Sunshine: Cards For Kids', 'handsonhealthcare_ucr'),
         titled('Cards for Kids: Project Sunshine x Hands on Healthcare Collab Meeting', 'psucriverside')]
SPEAKERS = [titled('TASC Guest Speaker: Joe Sabo', 'tasc_ucr'), titled('UBA Guest Speaker: Logan Jones', 'ubaucr')]
BEFORE = min(reconcile._parse_instant(row['starts_at']) for row in [*CARDS, *SPEAKERS])


def key(a, b):
    return frozenset((a['id'], b['id']))


class MachineVerdictTests(unittest.TestCase):
    def verdicts(self, rows, model=MODEL, reviews=reconcile.Reviews()):
        with patch.object(scorer, 'Scorer', return_value=model), \
             patch.object(scorer, 'word_accounts', return_value=CORPUS):
            return reconcile.machine_verdicts(rows, reviews, BEFORE)

    def test_the_scorer_merges_and_keeps_apart_what_it_is_sure_of(self):
        verdicts = self.verdicts([*CARDS, *SPEAKERS])
        self.assertEqual({key(*CARDS)}, set(verdicts.same))
        self.assertEqual({key(*CARDS), key(*SPEAKERS)}, set(verdicts.settled))
        self.assertEqual([('duplicate', 'scorer')], [(r['status'], r['decided_by']) for r in verdicts.records])

    def test_a_pair_it_is_unsure_of_is_left_unsettled(self):
        verdicts = self.verdicts([*CARDS, *SPEAKERS], model=UNDECIDED)
        self.assertEqual((set(), set(), []), (set(verdicts.same), set(verdicts.settled), verdicts.records))

    def test_scorer_merges_go_through_plan_even_at_two_clock_times(self):
        # A schedule line at 6:50 and the trip's own post at 7:00 (TAPS, 2026-10-04).
        trip = CARDS[1] | {'id': 'ig_ucrtaps_p1-20261204T0250Z', 'host_handle': 'ucrtaps', 'title': 'Group Trip',
                           'starts_at': '2026-12-04T02:50:00+00:00', 'ends_at': None}
        ride = trip | {'id': 'ig_ucrtaps_p2', 'title': 'Ride to The Cheech', 'starts_at': '2026-12-04T03:00:00+00:00'}
        self.assertFalse(reconcile.same_event(trip, ride))
        self.assertEqual(([], set(), {}), reconcile.plan([trip, ride], now=BEFORE))
        _, removed, replacements = reconcile.plan([trip, ride], now=BEFORE, same=frozenset({key(trip, ride)}))
        self.assertEqual(1, len(removed))
        # An admin's "different" still wins over the scorer.
        distinct = reconcile.Reviews(distinct=frozenset({key(trip, ride)}))
        self.assertEqual(([], set(), {}), reconcile.plan([trip, ride], now=BEFORE, reviews=distinct,
                                                         same=frozenset({key(trip, ride)})))
        # What is recorded: the pair, the listing kept, and both as they were.
        verdicts = reconcile.Verdicts(same=frozenset({key(trip, ride)}), settled=frozenset({key(trip, ride)}),
                                      records=[{'pair': key(trip, ride), 'status': 'duplicate',
                                                'decided_by': 'scorer', 'reason': 'scored 0.997'}])
        [row] = reconcile.decision_rows(verdicts, [trip, ride], replacements)
        self.assertEqual((trip['id'], ride['id']), (row['event_id'], row['other_event_id']))
        self.assertIn(row['kept_event_id'], {trip['id'], ride['id']})
        self.assertNotIn(row['kept_event_id'], replacements)
        self.assertEqual((trip, ride, 'scorer', 'scored 0.997'),
                         (row['event_snapshot'], row['other_snapshot'], row['decided_by'], row['decision_reason']))
        # A duplicate that did not merge is not recorded as merged.
        self.assertEqual([], reconcile.decision_rows(verdicts, [trip, ride], {}))


class MainTests(unittest.TestCase):
    def run_main(self, rows, model, queue=(), offered=reconcile.OPTIONAL_REVIEWS):
        database = Mock()
        update = database.table.return_value.update.return_value
        update.eq.return_value = update
        update.execute.return_value.data = [{}]
        database.table.return_value.select.return_value.eq.return_value.in_.return_value.execute.return_value.data = []
        recorded, queued = [], []
        with patch.object(reconcile, '_reconciliation_rows', return_value=rows), \
             patch.object(reconcile, 'load_reviews', return_value=(reconcile.Reviews.from_queue(list(queue)),
                                                                   list(queue))), \
             patch.object(reconcile, '_tombstoned_candidates', return_value=[]), \
             patch.object(db, 'get_deleted_event_ids', return_value=set()), \
             patch.object(db, 'client', return_value=database), \
             patch.object(db, 'record_duplicate_decisions', side_effect=lambda rows: recorded.extend(rows)), \
             patch.object(db, 'queue_duplicate_reviews', side_effect=lambda pairs, _: queued.extend(pairs)), \
             patch.object(scorer, 'Scorer', return_value=model), \
             patch.object(scorer, 'word_accounts', return_value=CORPUS), \
             patch.object(flyer_hash, 'flyer_hashes', return_value={}), \
             patch.object(reconcile, 'OPTIONAL_REVIEWS', offered), \
             patch.object(reconcile, 'datetime') as clock:
            clock.now.return_value = BEFORE
            reconcile.main(notify=False)
        return database, recorded, queued

    def test_pairs_the_scorer_settles_never_reach_the_admin_queue(self):
        database, recorded, queued = self.run_main([*CARDS, *SPEAKERS], MODEL)
        self.assertEqual([], queued)
        [(name, args)] = [(c.args[0], c.args[1]) for c in database.rpc.call_args_list]
        self.assertEqual('remap_assessed_event_sources', name)
        [removal] = args['removals']
        self.assertIn(removal['id'], {row['id'] for row in CARDS})
        self.assertEqual([('duplicate', 'scorer')], [(row['status'], row['decided_by']) for row in recorded])

    def test_unsure_pairs_stay_apart_and_only_a_few_are_offered_for_review(self):
        database, recorded, queued = self.run_main([*CARDS, *SPEAKERS], UNDECIDED)
        self.assertEqual([], recorded)
        self.assertEqual([], database.rpc.call_args_list)
        self.assertIn(tuple(sorted(row['id'] for row in CARDS)), {tuple(sorted(pair)) for pair in queued})
        # The offer is capped; the likeliest duplicate comes first.
        _, _, queued = self.run_main([*CARDS, *SPEAKERS], UNDECIDED, offered=1)
        self.assertEqual([tuple(sorted(row['id'] for row in CARDS))], [tuple(sorted(pair)) for pair in queued])
        _, _, queued = self.run_main([*CARDS, *SPEAKERS], UNDECIDED, offered=0)
        self.assertEqual([], queued)


class RecordDecisionTests(unittest.TestCase):
    def test_a_queued_pair_becomes_decided_and_an_admin_decision_is_never_overwritten(self):
        database = Mock()
        update = database.table.return_value.update.return_value
        update.eq.return_value = update
        row = {'event_id': 'ig_a', 'other_event_id': 'ig_b', 'status': 'duplicate', 'kept_event_id': 'ig_a',
               'event_snapshot': {}, 'other_snapshot': {}, 'decided_by': 'scorer', 'decision_reason': 'scored 0.997'}
        update.execute.return_value.data = [row]
        with patch.object(db, 'client', return_value=database):
            db.record_duplicate_decisions([row])
        update.eq.assert_any_call('status', 'pending')
        self.assertEqual('scorer', database.table.return_value.update.call_args.args[0]['decided_by'])
        self.assertIn('decided_at', database.table.return_value.update.call_args.args[0])
        database.table.return_value.upsert.assert_not_called()
        # Not queued: inserted, but never over a decision already there.
        update.execute.return_value.data = []
        with patch.object(db, 'client', return_value=database):
            db.record_duplicate_decisions([row])
        self.assertEqual({'on_conflict': 'event_id,other_event_id', 'ignore_duplicates': True},
                         database.table.return_value.upsert.call_args.kwargs)


if __name__ == '__main__':
    unittest.main()
