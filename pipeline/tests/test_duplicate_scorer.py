"""The duplicate scorer: its shipped model, its decisions, and its report on admin decisions."""
import copy
import itertools
import json
import logging
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import db  # noqa: E402
import duplicate_scorer as scorer  # noqa: E402
import reconcile_events as reconcile  # noqa: E402

# Two co-hosts' posts for one meeting, and two clubs' unrelated speakers.
CARDS = (('Hands On Health Care X Project Sunshine: Cards For Kids', 'handsonhealthcare_ucr'),
         ('Cards for Kids: Project Sunshine x Hands on Healthcare Collab Meeting', 'psucriverside'))
SPEAKERS = (('TASC Guest Speaker: Joe Sabo', 'tasc_ucr'), ('UBA Guest Speaker: Logan Jones', 'ubaucr'))
DATA = json.loads((Path(__file__).parent / 'fixtures/duplicate-scorer-pairs.json').read_text())
ROWS, CORPUS = DATA['rows'], DATA['corpus']
MODEL = scorer.Scorer()
# The same weights, too cautious to merge or dismiss anything.
UNDECIDED = scorer.Scorer(MODEL.model | {'merge_at': 1.1, 'dismiss_below': 0.0, 'by_kind': {}})
NOW = datetime(2026, 11, 13, 22, tzinfo=timezone.utc)


def pair(a, b):
    return copy.deepcopy(ROWS[a]), copy.deepcopy(ROWS[b])


def titled(title, handle):
    return next(copy.deepcopy(row) for row in ROWS.values()
                if row['title'] == title and row['host_handle'] == handle)


class ShippedModelTests(unittest.TestCase):
    def test_model_weighs_exactly_the_features_computed(self):
        self.assertEqual(set(scorer.FEATURES), set(MODEL.model['weights']))
        self.assertLess(MODEL.dismiss_below, 0.5)
        self.assertGreaterEqual(MODEL.merge_at, 0.95)

    def test_every_feature_is_a_fraction_and_scores_ignore_order(self):
        for labelled in DATA['pairs']:
            left, right = pair(labelled['a'], labelled['b'])
            values = scorer.features(left, right, CORPUS)
            self.assertEqual(set(scorer.FEATURES), set(values))
            for name, value in values.items():
                self.assertTrue(0.0 <= value <= 1.0, (name, value, labelled))
            self.assertAlmostEqual(MODEL.score(left, right, CORPUS), MODEL.score(right, left, CORPUS))

    def test_no_labelled_different_pair_would_merge(self):
        verdicts = {'duplicate': [], 'different': []}
        for labelled in DATA['pairs']:
            left, right = pair(labelled['a'], labelled['b'])
            if labelled['label'] in verdicts and labelled['source'] != 'rules':
                verdicts[labelled['label']].append(MODEL.verdict(MODEL.score(left, right, CORPUS),
                                                                 left.get('content_kind')))
        # Merging trades a rare wrong merge for an empty queue (FALSE_MERGE_COST
        # in train_duplicate_scorer.py); retraining may not add to the five it
        # makes here. Dismissing must never cross a label.
        self.assertLessEqual(verdicts['different'].count('merge'), 5)
        self.assertNotIn('dismiss', verdicts['duplicate'])
        # Most unrelated pairs are kept apart unasked.
        self.assertGreater(verdicts['different'].count('dismiss'), 0.7 * len(verdicts['different']))
        self.assertGreaterEqual(verdicts['duplicate'].count('merge'), 20)

    def test_known_pairs_land_where_a_person_would_put_them(self):
        self.assertEqual('merge', MODEL.verdict(MODEL.score(titled(*CARDS[0]), titled(*CARDS[1]), CORPUS)))
        self.assertEqual('dismiss', MODEL.verdict(MODEL.score(titled(*SPEAKERS[0]), titled(*SPEAKERS[1]), CORPUS)))
        # A stall at the fair shares the fair's name, slot and lawn.
        fair, stall = titled('Once Upon a Faire', 'aspb_ucr'), titled('Depop at UCR Pop-up at Once Upon a Faire',
                                                                       'ucrstylesociety')
        self.assertNotEqual('merge', MODEL.verdict(MODEL.score(fair, stall, CORPUS)))

    def test_pairs_that_cannot_be_one_occasion_score_zero(self):
        left, right = titled(*CARDS[0]), titled(*CARDS[1])
        self.assertGreater(MODEL.score(left, right, CORPUS), 0.9)
        for changed in (right | {'starts_at': '2026-11-04T00:30:00+00:00'},
                        right | {'content_kind': 'student_deadline'},
                        right | {'title': right['title'] + ' 2027'},
                        right | {'id': left['id']}, right | {'starts_at': None}):
            self.assertFalse(scorer.comparable(left, changed), changed)
            self.assertEqual(0.0, MODEL.score(left, changed, CORPUS))
        # A meeting number only one post prints rules nothing out; two
        # different numbers, or a session of a named occasion, still do.
        self.assertTrue(scorer.comparable(left, right | {'title': right['title'] + ' #1'}))
        self.assertGreater(MODEL.score(left, right | {'title': right['title'] + ' #1'}, CORPUS), 0.0)
        self.assertFalse(scorer.comparable(left | {'title': left['title'] + ' #2'},
                                           right | {'title': right['title'] + ' #1'}))
        self.assertFalse(scorer.comparable(left, right | {'title': right['title'] + ' Session 2'}))
        # Two sessions of one post share its caption and flyer.
        first = left | {'id': 'ig_club_p1-20261103T0030Z'}
        self.assertEqual(0.0, MODEL.score(first, first | {'id': 'ig_club_p1-20261103T0230Z'}, CORPUS))

    def test_rare_words_come_from_how_many_accounts_use_them(self):
        corpus = scorer.word_accounts([
            {'id': '1', 'host_handle': 'a', 'title': 'General Meeting'},
            {'id': '2', 'host_handle': 'a', 'title': 'General Meeting: Diwali'},
            {'id': '3', 'host_handle': 'b', 'title': 'General Meeting'},
            {'id': '4', 'host_handle': 'c', 'title': 'The Meeting'}])
        self.assertEqual(3, corpus['accounts'])
        self.assertEqual({'general': 2, 'meeting': 3, 'diwali': 1}, corpus['words'])
        self.assertGreater(scorer._rarity('diwali', corpus), scorer._rarity('meeting', corpus))
        # Host-name words are counted the same way, campus words aside.
        hosts = scorer.word_accounts([{'id': '1', 'host_handle': 'scdnlabucr', 'host': 'SCDN Lab at UCR'},
                                      {'id': '2', 'host_handle': 'ucrlibrelab', 'host': 'LIBRE Lab at UCR'}])
        self.assertEqual({'lab': 2, 'scdn': 1, 'libre': 1, 'scdnlabucr': 1, 'ucrlibrelab': 1}, hosts['hosts'])

    def test_captions_that_share_rare_words_read_alike(self):
        offering = 'Join us to build an ofrenda for Dia de los Muertos with pan dulce'
        left = listing('Ofrenda Night', 'chicanx', 'Chicanx Union', description=offering)
        right = listing('Día de los Muertos', 'csp_ucr', 'Chicano Student Programs',
                        description='Bring a photo for the ofrenda! Dia de los Muertos, pan dulce provided')
        other = listing('General Meeting', 'acm_ucr', 'ACM', description='Pizza and board games tonight')
        corpus = scorer.word_accounts([left, right, other])
        self.assertEqual(2, corpus['text']['ofrenda'])
        alike = scorer.features(left, right, corpus)
        unlike = scorer.features(left, other, corpus)
        self.assertGreater(alike['caption_similarity'], unlike['caption_similarity'])
        self.assertEqual(0.0, unlike['caption_rarest_shared'])
        self.assertGreater(alike['caption_rarest_shared'], 0.0)


class ThresholdTests(unittest.TestCase):
    def test_deadlines_and_events_each_have_their_own_thresholds(self):
        model = scorer.Scorer(MODEL.model | {'merge_at': 0.99, 'dismiss_below': 0.05, 'by_kind': {
            'student_deadline': {'merge_at': 0.9, 'dismiss_below': 0.2}}})
        self.assertEqual(('merge', 'review'), (model.verdict(0.95, 'student_deadline'), model.verdict(0.95, 'student_event')))
        self.assertEqual(('dismiss', 'review'), (model.verdict(0.1, 'student_deadline'), model.verdict(0.1, None)))
        self.assertIn('student_deadline', MODEL.model['by_kind'])

    def test_merge_at_weighs_a_wrong_merge_against_the_duplicates_it_misses(self):
        import train_duplicate_scorer as train

        def held(*scored):
            return [(score, {'y': y}) for score, y in scored]
        # One different pair among many duplicates: merging past it costs
        # FALSE_MERGE_COST; leaving fewer duplicates apart is cheaper.
        few = held((0.99, 1), (0.98, 1), (0.95, 0), (0.94, 1), (0.6, 1), (0.02, 0))
        self.assertEqual(0.951, train.thresholds(few)[0])
        many = held(*((0.9 + i / 1000, 1) for i in range(2 * train.FALSE_MERGE_COST)), (0.95, 0), (0.6, 1))
        self.assertLess(train.thresholds(many)[0], 0.95)
        # dismiss_below sits under every duplicate.
        self.assertLess(train.thresholds(few)[1], 0.6)


def listing(title, handle, host, start='2026-12-02T01:00:00+00:00', end='2026-12-02T03:00:00+00:00', **extra):
    return {'id': f'ig_{handle}_p{abs(hash(title)) % 10**9}', 'title': title, 'host_handle': handle, 'host': host,
            'starts_at': start, 'ends_at': end, 'all_day': False, 'location': 'Bell Tower', 'description': '',
            'content_kind': 'student_event', 'rsvp_url': None, **extra}


def deadline(title, handle, host):
    return listing(title, handle, host, start='2026-12-01T08:00:00+00:00', end=None, content_kind='student_deadline')


class FeatureTests(unittest.TestCase):
    """Evidence that read the wrong way in the live feed (November 2026)."""

    def test_the_same_flyer_is_evidence_only_when_both_hashes_are_known(self):
        left = listing('Winter Social', 'club_a', 'Club A', image_url='https://x/a.jpg')
        right = listing('Holiday Mixer', 'club_b', 'Club B', image_url='https://x/b.jpg')
        corpus = scorer.word_accounts([left, right])
        for flyers, expected in (({'https://x/a.jpg': '0' * 16, 'https://x/b.jpg': '0' * 15 + 'f'}, 1.0),
                                 ({'https://x/a.jpg': '0' * 16, 'https://x/b.jpg': 'f' * 16}, 0.0),
                                 ({'https://x/a.jpg': '0' * 16}, 0.0)):
            vector = scorer.features(left, right, corpus | {'flyers': flyers})
            self.assertEqual(expected, vector['same_flyer'])

    def features(self, left, right, others=()):
        return scorer.features(left, right, scorer.word_accounts([left, right, *others]))

    def test_a_title_names_another_host_only_by_a_word_of_that_host_alone(self):
        shpe = listing('SHPE Solar Boat and SWE Circuit Building Workshop', 'shpeucr', 'SHPE UCR')
        swe = listing('SWE General Meeting', 'swe_ucr', 'Society of Women Engineers (SWE) at UCR')
        self.assertEqual(1.0, self.features(shpe, swe)['names_other_host'])
        # Each lab names itself; "lab" names neither the other lab nor any one host.
        scdn = deadline('Social Cognitive Developmental Neuroscience Lab Research Assistant Application Deadline',
                        'scdnlabucr', 'SCDN Lab at UCR')
        libre = deadline('LIBRE Lab Research Assistant Application Deadline', 'ucrlibrelab', 'LIBRE Lab at UCR')
        self.assertEqual(0.0, self.features(scdn, libre)['names_other_host'])
        # A word in three hosts' names fits a kind of club, not one club.
        grad = deadline('Winter 2027 Graduation Application Deadline', 'cnasadvising', 'CNAS Academic Advising')
        chair = deadline('AIChE Academic Chair Position Application', 'aicheucr', 'AIChE at UCR')
        others = [listing('Office Hours', f'adv{i}', f'Academic Center {i}') for i in range(2)]
        self.assertEqual(1.0, self.features(grad, chair)['names_other_host'])
        self.assertEqual(0.0, self.features(grad, chair, others)['names_other_host'])

    def test_deadlines_on_one_day_do_not_share_a_start(self):
        ron = deadline('Ron Brown Scholarship Deadline', 'eaopucr', 'UCR Early Academic Outreach Program')
        hagan = deadline('Hagan Scholarship Deadline', 'eaopucr', 'UCR Early Academic Outreach Program')
        values = self.features(ron, hagan)
        self.assertEqual((0.0, 0.0), (values['same_start'], values['account_start_word']))
        # Their shared boilerplate is not one name spelled two ways.
        self.assertEqual(0.0, values['title_spelling'])
        timed = [listing('Game Night', 'club', 'Club'), listing('Board Game Night', 'club', 'Club')]
        self.assertEqual(1.0, self.features(*timed)['same_start'])

    def test_spelling_finds_one_name_written_two_ways(self):
        for left, right in (('SWANACon', 'SWANA Con'), ('Cutie Hack', 'Cutie Hack 2026')):
            values = self.features(listing(left, 'cutiehack_ucr', 'Cutie Hack'),
                                   listing(right, 'cutiehack_ucr', 'Cutie Hack'))
            self.assertGreater(values['title_spelling'], 0.6, (left, right))

    def test_a_format_inside_another_clubs_title_is_not_its_name(self):
        # Rush week: every club's info night starts at 6.
        clubs = [listing('Info Night', f'club{i}', f'Club {i}') for i in range(8)]
        rush = listing('Rush LSU: Info Night', 'lsv.ucr', 'Lambda Sigma Upsilon')
        uer = listing('Info Night #2', 'uer_official_', 'Upsilon Eta Rho')
        self.assertLess(self.features(rush, uer, clubs)['title_spelling'], 0.2)
        # From one account the short title is the long one's teaser.
        teaser = listing('Info Night', 'lsv.ucr', 'Lambda Sigma Upsilon')
        self.assertEqual(1.0, self.features(rush, teaser, clubs)['title_spelling'])

    def test_a_club_at_another_hosts_occasion_is_its_table_there(self):
        fair = listing('Fall Involvement Fair', 'ucrstudentlife', 'UCR Student Life')
        table = listing('KDSAP at Involvement Fair', 'ucrkdsap', 'Kappa Delta Sigma Alpha Pi (KDSAP) at UCR')
        self.assertEqual(1.0, self.features(fair, table)['at_shared_occasion'])
        # From one account, its own name before "at" is its event at a venue.
        social = listing('Hoji X HIE Social', 'hiddenieats', 'Hidden IEats')
        venue = listing('Hidden IEats at Hoji Tea Room', 'hiddenieats', 'Hidden IEats')
        self.assertEqual(0.0, self.features(social, venue)['at_shared_occasion'])


def decision(status, rows):
    a, b = sorted(rows, key=lambda row: row['id'])
    return {'event_id': a['id'], 'other_event_id': b['id'], 'status': status,
            'event_snapshot': a, 'other_snapshot': b}


class DecideTests(unittest.TestCase):
    def setUp(self):
        self.merge = [titled(*CARDS[0]), titled(*CARDS[1])]
        self.apart = [titled(*SPEAKERS[0]), titled(*SPEAKERS[1])]
        self.rows = [*self.merge, *self.apart]
        self.before = min(reconcile._parse_instant(row['starts_at']) for row in self.rows)

    def decide(self, rows=None, now=None, model=MODEL, reviews=reconcile.Reviews()):
        return scorer.decide(rows or self.rows, now=now or self.before, reviews=reviews, scorer=model,
                             corpus=CORPUS)

    @staticmethod
    def ids(pairs):
        return [{left['id'], right['id']} for _, left, right in pairs]

    def test_merges_the_sure_pairs_and_keeps_the_unlikely_apart(self):
        decisions = self.decide()
        self.assertEqual([{row['id'] for row in self.merge}], self.ids(decisions.merge))
        self.assertEqual([], decisions.ask)
        self.assertEqual({frozenset(row['id'] for row in self.apart)}, decisions.apart)
        self.assertEqual(decisions.apart | {frozenset(row['id'] for row in self.merge)}, decisions.decided())
        # Between the thresholds, the pair is left to the queue.
        unsure = self.decide(model=UNDECIDED)
        self.assertEqual(([], set()), (unsure.merge, unsure.apart))
        self.assertEqual([{row['id'] for row in self.merge}, {row['id'] for row in self.apart}],
                         self.ids(unsure.ask))

    def test_ended_matched_and_decided_pairs_are_left_alone(self):
        self.assertEqual((([], [], set())), tuple(self.decide(now=NOW)))
        with patch.object(reconcile, 'same_event', return_value=True):
            self.assertEqual((([], [], set())), tuple(self.decide()))
        different = reconcile.Reviews.from_queue([decision('different', self.merge)])
        self.assertEqual([], self.decide(reviews=different).merge)
        # A listing an admin merged away joins its kept listing by itself.
        merged = reconcile.Reviews.from_queue([decision('duplicate', self.merge) | {
            'kept_event_id': self.merge[0]['id']}])
        self.assertEqual([], self.decide(reviews=merged).merge)

    def test_a_pair_that_cannot_be_one_occasion_is_kept_apart_unscored(self):
        moved = self.merge[1] | {'title': self.merge[1]['title'] + ' Volunteers'}
        decisions = self.decide(rows=[self.merge[0], moved])
        self.assertEqual(([], [], {frozenset((self.merge[0]['id'], moved['id']))}), tuple(decisions))


class PartsOfOneOccasionTests(unittest.TestCase):
    """Pairs admins kept apart however alike they read (2026-09 to 2026-12)."""

    def test_a_role_in_an_occasion_is_not_the_occasion(self):
        potluck = listing('Chicano Student Programs Annual December Potluck', 'csp_ucr', 'Chicano Student Programs')
        helpers = listing('Chicano Student Programs December Potluck Volunteers', 'csp_ucr',
                          'Chicano Student Programs', start='2026-12-04T08:00:00+00:00', end=None)
        self.assertTrue(scorer.parts_of_one_occasion(potluck, helpers))
        spark = deadline('ACM Spark Application Deadline', 'acm_ucr', 'ACM at UCR')
        directors = deadline('ACM Spark Director Application Deadline', 'acm_ucr', 'ACM at UCR')
        self.assertTrue(scorer.parts_of_one_occasion(spark, directors))
        fair = listing('Fall Involvement Fair', 'ucrstudentlife', 'UCR Student Life')
        table = listing('Involvement Fair Tabling', 'hallyucr', 'HALLYU at UCR')
        self.assertTrue(scorer.parts_of_one_occasion(fair, table))
        # One role on both sides is no contradiction.
        crew = deadline('AART Winter Production Crew Call Deadline', 'aart.ucr', 'AART')
        self.assertFalse(scorer.parts_of_one_occasion(
            crew, deadline('Winter Production Crew Application Deadline', 'aart.ucr', 'AART')))
        # A club's schedule line names its own outing; its volunteering post is that outing.
        line = listing('MAKING STRIDES AGAINST BREAST CANCER', 'ucracs', 'ACS at UCR',
                       start='2026-10-03T07:00:00+00:00', end=None) | {'id': 'ig_ucracs_p1-20261003T0700Z'}
        shift = listing('Making Strides Against Breast Cancer Volunteer Opportunity', 'ucracs', 'ACS at UCR')
        self.assertFalse(scorer.parts_of_one_occasion(line, shift))
        # Not across accounts: another club's line is that club's own outing.
        self.assertTrue(scorer.parts_of_one_occasion(line, shift | {'host_handle': 'ucrrelay'}))

    def test_a_clubs_own_activity_at_another_hosts_occasion_is_not_the_occasion(self):
        fair = listing('Fall Involvement Fair', 'ucrstudentlife', 'UCR Student Life')
        stall = listing('KDSAP at Involvement Fair', 'ucrkdsap', 'KDSAP at UCR')
        self.assertTrue(scorer.parts_of_one_occasion(fair, stall))
        # From the fair's own account, "at" names where the fair is.
        self.assertFalse(scorer.parts_of_one_occasion(fair, stall | {'host_handle': 'ucrstudentlife'}))

    def test_a_watch_party_is_not_the_game_it_shows(self):
        # December 22: the scorer merged these at 0.96, and the game left the site.
        tip_off = {'start': '2026-12-22T21:00:00+00:00', 'end': None}
        game = listing("UCR Men's Basketball at UCLA", 'ucralumni', 'UCR Alumni Association', **tip_off,
                       location='Pauley Pavilion')
        party = listing("UCR Men's Basketball Watch Party: UCR at UCLA", 'ucrmbb', "UCR Men's Basketball", **tip_off,
                        location='Buffalo Wild Wings, 12450 Day St, Moreno Valley, CA 92553')
        viewing = party | {'title': "UCR Men's Basketball Viewing Party: UCR at UCLA"}
        for label, left, right in (('two hosts', game, party), ('viewing party', game, viewing),
                                   ('one host', game | {'host_handle': 'ucrmbb', 'host': party['host']}, party)):
            with self.subTest(label):
                self.assertTrue(scorer.parts_of_one_occasion(left, right))
                self.assertTrue(scorer.parts_of_one_occasion(right, left))
                self.assertEqual(0.0, MODEL.score(left, right, CORPUS))
        for label, left, right in (
                ('a promotion of the game', game, game | {'title': "Watch UCR Men's Basketball at UCLA",
                                                          'host_handle': 'ucrmbb', 'location': 'Pasadena'}),
                ('two names for one party', party, viewing | {'host_handle': 'ucralumni', 'location': 'HUB 302'}),
                ('a party at the same venue', party, game | {'location': party['location']}),
                ('a post naming no venue', party, game | {'location': ''})):
            with self.subTest(label):
                self.assertFalse(scorer.parts_of_one_occasion(left, right))
                self.assertFalse(scorer.parts_of_one_occasion(right, left))

    def test_opposite_parts_of_one_program_are_two_events(self):
        # A December 5 doubleheader and an open house, each of which one post
        # lists as two sessions: every cross pair scored 0.92 or more.
        def game(title, start='2026-12-05T22:00:00+00:00'):
            return listing(title, 'ucr_athletics', 'UCR Athletics', start=start, end=None, location='SRC Arena')
        evening = '2026-12-06T02:00:00+00:00'
        for one, other in (("UCR vs. CBU Women's Basketball", "UCR vs CBU Men's Basketball Game"),
                           ('UCR vs. CBU Women’s Basketball', 'UCR vs. CBU Men’s Basketball'),
                           ('UCR WBB vs. CBU', 'UCR MBB vs. CBU'),
                           ('Open House: Morning Session', 'Open House - Afternoon Session'),
                           ('Route 66 Rendezvous Shift 1', 'Route 66 Rendezvous Volunteer Shift 2')):
            for start in (evening, game(one)['starts_at']):
                with self.subTest(one=one, start=start):
                    self.assertFalse(scorer.comparable(game(one), game(other, start)))
                    self.assertFalse(scorer.comparable(game(other, start), game(one)))
        for one, other in (("UCR vs. CBU Women's Basketball", 'UCR vs. CBU WBB'),
                           ('UCR vs. CBU', "UCR vs. CBU Men's Basketball"),
                           ("Women's and Men's Basketball vs. CBU", "Men's Basketball vs. CBU"),
                           ('Rendezvous Shift 1', 'Route 66 Rendezvous Shift 1'),
                           ('Rendezvous Shift 1', 'Rendezvous Shift 01')):
            with self.subTest(one=one, other=other):
                self.assertTrue(scorer.comparable(game(one), game(other)))

    def test_a_generic_repost_does_not_join_both_games(self):
        def game(title, media, start, session=None):
            row = listing(title, 'ucr_athletics', 'UCR Athletics', start=start, end=None, location='SRC Arena',
                          description=f'{title} at the SRC Arena. Free for students!')
            return row | {'id': f'ig_ucr_athletics_p{media}' + (f'-{session}' if session else '')}
        two, six = '2026-12-05T22:00:00+00:00', '2026-12-06T02:00:00+00:00'
        women = game("UCR vs CBU Women's Basketball Game", 4045138001313086495, two, '20261205T2200Z')
        men = game("UCR vs CBU Men's Basketball Game", 4045138001313086495, six, '20261206T0200Z')
        for title in ('UCR vs CBU Basketball Game', 'Afternoon Basketball Game: UCR vs CBU',
                      "UCR vs CBU Women's and Men's Basketball"):
            repost = game(title, 4045999999999999999, two)
            self.assertTrue(scorer.comparable(women, repost), title)
            self.assertFalse(scorer.comparable(men, repost), title)
            for rows in itertools.permutations((women, men, repost)):
                same = frozenset(frozenset((a['id'], b['id']))
                                 for _, a, b in scorer.decide(list(rows), now=NOW, corpus=CORPUS).merge)
                removed = reconcile.plan(list(rows), same=same)[1]
                self.assertNotIn(men['id'], removed, title)

    def test_two_hosts_events_hours_apart_are_never_merged_unasked(self):
        def verdict(left, right):
            self.assertTrue(scorer.comparable(left, right))
            verdicts = {eager.judge(*rows, CORPUS)[1] for rows in ((left, right), (right, left))}
            self.assertEqual(1, len(verdicts))
            return verdicts.pop()
        # Merges anything it is allowed to.
        eager = scorer.Scorer(MODEL.model | {'merge_at': 0.0, 'dismiss_below': 0.0, 'by_kind': {}})
        women = listing('UCR vs. CBU', 'ucrwbb', "UCR Women's Basketball", start='2026-12-05T22:00:00+00:00', end=None)
        men = listing('UCR vs. CBU', 'ucrmbb', "UCR Men's Basketball", start='2026-12-06T02:00:00+00:00', end=None)
        self.assertEqual('review', verdict(women, men))
        decisions = scorer.decide([women, men], now=NOW, scorer=eager, corpus=CORPUS)
        self.assertEqual(([], 1), (decisions.merge, len(decisions.ask)))
        for label, other in (
                ('doors an hour before', men | {'starts_at': '2026-12-05T23:00:00+00:00'}),
                # CSA's "(UPDATED)" welcome week moved Field Day from 8 PM to 6 PM.
                ('one account correcting itself', men | {'host_handle': 'ucrwbb'}),
                ('an unknown account', men | {'host_handle': None}),
                ('a date with no time', men | {'starts_at': '2026-12-05T08:00:00+00:00', 'all_day': True,
                                               'ends_at': '2026-12-06T08:00:00+00:00'}),
                ('a tournament spanning days', men | {'starts_at': '2026-12-05T08:00:00+00:00',
                                                      'ends_at': '2026-12-07T08:00:00+00:00'})):
            with self.subTest(label):
                self.assertEqual('merge', verdict(women, other))
        self.assertEqual('merge', verdict(*(row | {'content_kind': 'student_deadline'} for row in (women, men))))

    def test_deadlines_for_different_actions_are_two_deadlines(self):
        add = deadline('Last Day to add a course through Student Forms (no fee)', 'cnasadvising', 'CNAS Advising')
        withdraw = deadline('Last Day to Withdraw from a Course (no fee)', 'cnasadvising', 'CNAS Advising')
        self.assertTrue(scorer.parts_of_one_occasion(add, withdraw))
        self.assertFalse(scorer.parts_of_one_occasion(
            withdraw, deadline('Last Day to Withdraw from a Course with a $4 Fee', 'ucrbusiness', 'Business')))
        self.assertFalse(scorer.parts_of_one_occasion(
            deadline("Last Day to add/drop courses with no 'W'", 'cnasadvising', 'CNAS Advising'),
            deadline('Last Day to Add/Drop Courses Without a W', 'ucrbusiness', 'Business')))

    def test_a_whole_occasion_is_not_one_session_of_it(self):
        hackathon = listing("RoseHack '27", 'rosehackucr', 'RoseHack at UCR', start='2027-01-30T08:00:00+00:00',
                            end='2027-02-01T08:00:00+00:00')
        opening = listing("RoseHack '27 Opening Ceremony and Team Formation", 'rosehackucr', 'RoseHack at UCR',
                          start='2027-01-30T19:00:00+00:00', end=None) | {'id': 'ig_rosehackucr_p9-20270130T1900Z'}
        self.assertTrue(scorer.parts_of_one_occasion(hackathon, opening))
        self.assertFalse(scorer.comparable(hackathon, opening))
        # Its own post about that session is the session.
        self.assertFalse(scorer.parts_of_one_occasion(opening | {'id': 'ig_rosehackucr_p10'}, opening))


class AdminAgreementTests(unittest.TestCase):
    def setUp(self):
        self.merge = [titled(*CARDS[0]), titled(*CARDS[1])]
        self.apart = [titled(*SPEAKERS[0]), titled(*SPEAKERS[1])]

    def report(self, reviews, model=MODEL):
        return scorer.admin_agreement(list(reviews), CORPUS, scorer=model)

    def test_admin_decisions_are_scored_on_their_snapshots(self):
        reviews = [decision('duplicate', self.merge), decision('different', self.apart),
                   {'event_id': 'ig_a', 'other_event_id': 'ig_b', 'status': 'pending',
                    'event_snapshot': None, 'other_snapshot': None},
                   {'event_id': 'ig_c', 'other_event_id': 'ig_d', 'status': 'duplicate',
                    'event_snapshot': None, 'other_snapshot': None}]
        report = self.report(reviews)
        self.assertEqual({'duplicate': {'merge': 1}, 'different': {'dismiss': 1}}, report['agreement'])
        self.assertEqual([], report['disagreements'])
        self.assertGreaterEqual(report['scores']['duplicate'][0], MODEL.merge_at)
        self.assertLess(report['scores']['different'][0], MODEL.dismiss_below)
        flipped = self.report([decision('different', self.merge), decision('duplicate', self.apart)])
        self.assertEqual({'duplicate': {'dismiss': 1}, 'different': {'merge': 1}}, flipped['agreement'])
        self.assertEqual(['different', 'duplicate'], sorted(d[0] for d in flipped['disagreements']))
        self.assertEqual(([], []), (report['leaning'], flipped['leaning']))
        unsure = self.report([decision('different', self.merge), decision('duplicate', self.apart)],
                             model=UNDECIDED)
        self.assertEqual({'duplicate': {'review': 1}, 'different': {'review': 1}}, unsure['agreement'])
        self.assertEqual(['different', 'duplicate'], [status for status, *_ in unsure['leaning']])
        moved = [self.merge[0], self.merge[1] | {'starts_at': '2026-12-01T02:00:00+00:00'}]
        apart = self.report([decision('duplicate', moved), decision('different', moved)])
        self.assertEqual({'duplicate': {'not comparable': 1}, 'different': {'not comparable': 1}},
                         apart['agreement'])
        self.assertEqual([{row['id'] for row in moved}], [{a['id'], b['id']} for a, b in apart['ruled_out']])

    def test_no_admin_decision_is_contradicted(self):
        """The shipped thresholds cross no admin decision: the zero-error
        promise the scorer acts on, checked against the admin's own record."""
        data = json.loads((Path(__file__).parent / 'fixtures/duplicate-admin-decisions.json').read_text())
        reviews = [{'status': pair['label'], 'event_snapshot': data['rows'][pair['a']],
                    'other_snapshot': data['rows'][pair['b']]} for pair in data['pairs']]
        report = scorer.admin_agreement(reviews, data['corpus'])
        self.assertEqual([], [(status, a['title'], b['title']) for status, _, a, b in report['disagreements']])
        self.assertGreater(len(reviews), 100)

    def test_stage_logs_and_writes_nothing(self):
        decided = [decision('different', self.apart),
                   decision('duplicate', (self.apart[0], self.apart[1] | {'starts_at': None}))]
        database = Mock()
        with patch.object(reconcile, '_reconciliation_rows', return_value=self.merge), \
             patch.object(db, 'get_decided_duplicate_reviews', return_value=decided), \
             patch.object(db, 'client', return_value=database), \
             patch.object(scorer, 'word_accounts', return_value=CORPUS), \
             self.assertLogs('pipeline.duplicate_scorer', level='INFO') as logs:
            scorer.main()
        self.assertEqual([], database.mock_calls)
        text = '\n'.join(logs.output)
        self.assertIn("on 1 admin 'different' decisions: merge 0, undecided 0, keep apart 1, not comparable 0", text)
        self.assertRegex(text, r"scores for admin 'different' decisions: 0\.\d{3}")
        self.assertIn("on 1 admin 'duplicate' decisions: merge 0, undecided 0, keep apart 0, not comparable 1", text)
        self.assertIn("scores for admin 'duplicate' decisions: none", text)
        self.assertIn("cannot compare admin decision 'duplicate': ", text)

    def test_stage_never_fails_the_run(self):
        with patch.object(db, 'get_decided_duplicate_reviews', side_effect=RuntimeError('database down')), \
             self.assertLogs('pipeline.duplicate_scorer', level='ERROR') as logs:
            scorer.main()
        self.assertIn('nothing was changed', logs.output[0])

    def test_decided_reviews_page_through_admin_decisions_only(self):
        query = Mock()
        query.table.return_value = query.select.return_value = query.neq.return_value = query
        query.eq.return_value = query.order.return_value = query.range.return_value = query
        query.execute.return_value.data = [{'event_id': 'ig_a', 'other_event_id': 'ig_b', 'status': 'different'}]
        with patch.object(db, 'client', return_value=query):
            self.assertEqual(query.execute.return_value.data, db.get_decided_duplicate_reviews())
        query.table.assert_called_once_with('event_duplicate_reviews')
        query.neq.assert_called_once_with('status', 'pending')
        # The pipeline's own decisions are no evidence about the scorer.
        query.eq.assert_called_once_with('decided_by', 'admin')
        self.assertIn('event_snapshot', query.select.call_args.args[0])


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO)
    unittest.main()
