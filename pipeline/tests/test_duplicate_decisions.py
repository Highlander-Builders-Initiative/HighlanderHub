"""The pipeline decides duplicate pairs itself: scorer, judge, and what is recorded."""
import copy
import json
import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import db  # noqa: E402
import duplicate_judge as judge  # noqa: E402
import duplicate_scorer as scorer  # noqa: E402
import reconcile_events as reconcile  # noqa: E402

DATA = json.loads((Path(__file__).parent / 'fixtures/duplicate-scorer-pairs.json').read_text())
CORPUS = DATA['corpus']
MODEL = scorer.Scorer()
UNDECIDED = scorer.Scorer(MODEL.model | {'merge_at': 1.1, 'dismiss_below': 0.0})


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
    def verdicts(self, rows, answers=None, model=MODEL, reviews=reconcile.Reviews()):
        asked = []

        def fake_judge(pairs):
            asked.extend(key(a, b) for a, b in pairs)
            return {pair: answer for pair, answer in (answers or {}).items() if pair in asked}
        with patch.object(scorer, 'Scorer', return_value=model), \
             patch.object(scorer, 'word_accounts', return_value=CORPUS):
            return reconcile.machine_verdicts(rows, reviews, BEFORE, judge=fake_judge), asked

    def test_the_scorer_merges_what_it_is_sure_of_and_asks_about_nothing_else(self):
        verdicts, asked = self.verdicts([*CARDS, *SPEAKERS])
        self.assertEqual(({key(*CARDS)}, set(), []), (set(verdicts.same), set(verdicts.different), asked))
        self.assertEqual({key(*CARDS), key(*SPEAKERS)}, set(verdicts.settled))
        self.assertEqual([('duplicate', 'scorer')], [(r['status'], r['decided_by']) for r in verdicts.records])

    def test_the_judge_decides_the_rest_and_an_unanswered_pair_stays_unsettled(self):
        answers = {key(*CARDS): (True, 'one collab meeting'), key(*SPEAKERS): (False, 'two clubs')}
        verdicts, asked = self.verdicts([*CARDS, *SPEAKERS], answers, model=UNDECIDED)
        self.assertEqual({key(*CARDS), key(*SPEAKERS)}, set(asked))
        self.assertEqual(({key(*CARDS)}, {key(*SPEAKERS)}), (set(verdicts.same), set(verdicts.different)))
        self.assertEqual({key(*CARDS), key(*SPEAKERS)}, set(verdicts.settled))
        self.assertEqual([('duplicate', 'judge', 'one collab meeting'), ('different', 'judge', 'two clubs')],
                         sorted(((r['status'], r['decided_by'], r['reason']) for r in verdicts.records),
                                key=lambda r: r[0], reverse=True))
        with self.assertLogs('pipeline.reconcile_events', level='WARNING') as logs:
            silent, _ = self.verdicts([*CARDS, *SPEAKERS], {}, model=UNDECIDED)
        self.assertEqual((set(), set(), set()), (set(silent.same), set(silent.different), set(silent.settled)))
        self.assertIn('2 pairs went unanswered', logs.output[0])

    def test_a_rescheduling_the_judge_confirms_merges_into_the_later_post(self):
        old = CARDS[0] | {'id': 'ig_club_p1', 'host_handle': 'club', 'starts_at': '2026-12-01T02:00:00+00:00',
                          'ends_at': None, 'description': 'General meeting', 'title': 'Board Game Night'}
        new = old | {'id': 'ig_club_p2', 'starts_at': '2026-12-03T02:00:00+00:00',
                     'description': 'Rescheduled! Board game night moved to Wednesday'}
        with patch.object(reconcile, 'retimed_candidates', return_value=[(old, new)]):
            verdicts, asked = self.verdicts([old, new], {key(old, new): (True, 'moved to Wednesday')})
        self.assertEqual([key(old, new)], asked)
        self.assertEqual(({'ig_club_p1': 'ig_club_p2'}, set()), (verdicts.moved, set(verdicts.same)))

    def test_judged_pairs_merge_in_plan_even_at_two_clock_times(self):
        # A schedule line at 6:50 and the trip's own post at 7:00 (TAPS, 2026-10-04).
        trip = CARDS[1] | {'id': 'ig_ucrtaps_p1-20261204T0250Z', 'host_handle': 'ucrtaps', 'title': 'Group Trip',
                           'starts_at': '2026-12-04T02:50:00+00:00', 'ends_at': None}
        ride = trip | {'id': 'ig_ucrtaps_p2', 'title': 'Ride to The Cheech', 'starts_at': '2026-12-04T03:00:00+00:00'}
        self.assertFalse(reconcile.same_event(trip, ride))
        self.assertEqual(([], set(), {}), reconcile.plan([trip, ride], now=BEFORE))
        _, removed, replacements = reconcile.plan([trip, ride], now=BEFORE, same=frozenset({key(trip, ride)}))
        self.assertEqual(1, len(removed))
        # An admin's "different" still wins over any verdict.
        distinct = reconcile.Reviews(distinct=frozenset({key(trip, ride)}))
        self.assertEqual(([], set(), {}), reconcile.plan([trip, ride], now=BEFORE, reviews=distinct,
                                                         same=frozenset({key(trip, ride)})))
        # What is recorded: the pair, the listing kept, and both as they were.
        verdicts = reconcile.Verdicts(same=frozenset({key(trip, ride)}), moved={}, different=frozenset(),
                                      settled=frozenset({key(trip, ride)}),
                                      records=[{'pair': key(trip, ride), 'status': 'duplicate',
                                                'decided_by': 'judge', 'reason': 'one trip'}])
        [row] = reconcile.decision_rows(verdicts, [trip, ride], replacements)
        self.assertEqual((trip['id'], ride['id']), (row['event_id'], row['other_event_id']))
        self.assertIn(row['kept_event_id'], {trip['id'], ride['id']})
        self.assertNotIn(row['kept_event_id'], replacements)
        self.assertEqual((trip, ride, 'judge', 'one trip'),
                         (row['event_snapshot'], row['other_snapshot'], row['decided_by'], row['decision_reason']))
        # A duplicate that did not merge is not recorded as merged.
        self.assertEqual([], reconcile.decision_rows(verdicts, [trip, ride], {}))


class MainTests(unittest.TestCase):
    def run_main(self, rows, answers, queue=(), *, judging=True):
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
             patch.object(judge, 'available', return_value=judging), \
             patch.object(judge, 'judge', side_effect=lambda pairs: {
                 key(a, b): answers[key(a, b)] for a, b in pairs if key(a, b) in answers}), \
             patch.object(scorer, 'Scorer', return_value=UNDECIDED), \
             patch.object(scorer, 'word_accounts', return_value=CORPUS), \
             patch.object(reconcile, 'datetime') as clock:
            clock.now.return_value = BEFORE
            reconcile.main(notify=False)
        return database, recorded, queued

    def test_judged_pairs_never_reach_the_admin_queue(self):
        answers = {key(*CARDS): (True, 'one meeting'), key(*SPEAKERS): (False, 'two clubs')}
        database, recorded, queued = self.run_main([*CARDS, *SPEAKERS], answers)
        self.assertEqual([], queued)
        [(name, args)] = [(c.args[0], c.args[1]) for c in database.rpc.call_args_list]
        self.assertEqual('remap_assessed_event_sources', name)
        [removal] = args['removals']
        self.assertIn(removal['id'], {row['id'] for row in CARDS})
        self.assertEqual({('duplicate', 'judge'), ('different', 'judge')},
                         {(row['status'], row['decided_by']) for row in recorded})

    def test_an_unanswered_pair_waits_for_the_judge_not_an_admin(self):
        pending = [{'event_id': a, 'other_event_id': b, 'status': 'pending'}
                   for a, b in [sorted(row['id'] for row in CARDS)]]
        with self.assertLogs('pipeline.reconcile_events', level='WARNING') as logs:
            _, recorded, queued = self.run_main([*CARDS, *SPEAKERS], {}, pending)
        self.assertEqual(([], []), (recorded, queued))
        self.assertTrue(any('Waiting for the duplicate judge' in line for line in logs.output))

    def test_without_the_judge_the_rules_queue_stands(self):
        _, recorded, queued = self.run_main([*CARDS, *SPEAKERS], {}, judging=False)
        self.assertEqual([], recorded)
        self.assertIn(tuple(sorted(row['id'] for row in CARDS)), {tuple(sorted(pair)) for pair in queued})


class JudgeTests(unittest.TestCase):
    def test_the_prompt_shows_what_a_reader_sees(self):
        left = CARDS[0] | {'description': 'x' * 2000}
        text = judge.prompt(left, CARDS[1])
        listings = json.loads(text[text.index('{'):])
        self.assertEqual(['listing_a', 'listing_b'], list(listings))
        self.assertEqual(CARDS[1]['title'], listings['listing_b']['title'])
        self.assertEqual(judge.CAPTION_CHARS + 1, len(listings['listing_a']['caption']))
        self.assertIn('PM', listings['listing_a']['when'])
        date_only = judge.describe(CARDS[0] | {'starts_at': '2026-12-01T08:00:00+00:00', 'ends_at': None,
                                               'content_kind': 'student_deadline'})
        self.assertEqual(('deadline', True), (date_only['kind'], 'date only' in date_only['when']))
        self.assertTrue(judge.describe(CARDS[0] | {'id': 'ig_a_p1-20261204T0250Z'})['one_line_of_a_schedule_post'])

    def test_each_pair_is_asked_once_and_a_failure_waits_for_the_next_run(self):
        calls = []

        def ask(text, usage):
            calls.append(text)
            if len(calls) == 2:
                raise RuntimeError('overloaded')
            return {'reason': 'same flyer', 'same_occasion': len(calls) == 1}
        pairs = [tuple(CARDS), tuple(SPEAKERS), (CARDS[0], SPEAKERS[0])]
        with self.assertLogs('pipeline.duplicate_judge', level='ERROR'):
            verdicts = judge.judge(pairs, ask=ask)
        self.assertEqual({key(*CARDS): (True, 'same flyer'), key(CARDS[0], SPEAKERS[0]): (False, 'same flyer')},
                         verdicts)
        with patch.object(judge, 'MAX_CALLS', 1), self.assertLogs('pipeline.duplicate_judge', level='WARNING'):
            self.assertEqual(1, len(judge.judge(pairs, ask=lambda text, usage: {'reason': '', 'same_occasion': False})))

    def test_only_an_opted_in_run_with_credentials_calls_the_model(self):
        import config
        with patch.dict(os.environ, {'DUPLICATE_JUDGE': 'on'}), patch.object(config, 'GEMINI_API_KEY', 'k'):
            self.assertTrue(judge.available())
        with patch.dict(os.environ, {'DUPLICATE_JUDGE': ''}), patch.object(config, 'GEMINI_API_KEY', 'k'):
            self.assertFalse(judge.available())
        with patch.dict(os.environ, {'DUPLICATE_JUDGE': 'on', 'GOOGLE_APPLICATION_CREDENTIALS': ''}), \
             patch.object(config, 'GEMINI_API_KEY', None), patch.object(config, 'GOOGLE_CLOUD_PROJECT', None):
            self.assertFalse(judge.available())

    def test_an_answer_that_is_no_verdict_is_a_failure(self):
        response = Mock(parsed={'reason': 'unsure'}, usage_metadata=None)
        client = Mock()
        client.models.generate_content.return_value = response
        with patch('content_assessment._client', return_value=client), \
             patch('config.GEMINI_API_KEY', None):
            with self.assertRaisesRegex(ValueError, 'not a verdict'):
                judge._ask('prompt', None)
            response.parsed = {'reason': 'same flyer', 'same_occasion': True}
            usage = []
            self.assertTrue(judge._ask('prompt', usage)['same_occasion'])
        request = client.models.generate_content.call_args.kwargs
        self.assertEqual((0, judge.SCHEMA), (request['config']['temperature'], request['config']['response_schema']))


class RecordDecisionTests(unittest.TestCase):
    def test_a_queued_pair_becomes_decided_and_an_admin_decision_is_never_overwritten(self):
        database = Mock()
        update = database.table.return_value.update.return_value
        update.eq.return_value = update
        row = {'event_id': 'ig_a', 'other_event_id': 'ig_b', 'status': 'different', 'kept_event_id': None,
               'event_snapshot': {}, 'other_snapshot': {}, 'decided_by': 'judge', 'decision_reason': 'two clubs'}
        update.execute.return_value.data = [row]
        with patch.object(db, 'client', return_value=database):
            db.record_duplicate_decisions([row])
        update.eq.assert_any_call('status', 'pending')
        self.assertEqual('judge', database.table.return_value.update.call_args.args[0]['decided_by'])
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
