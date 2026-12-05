"""Property-based tests for event identity, deduplication and reconciliation.

Each test generalizes an invariant that a past fix restored, or one the code's
own docstrings state, over generated listings shaped like the fixtures in
test_follow_up_posts.py (one club's Instagram posts of one evening). Pools of
titles, venues and times are deliberately small so generated rows collide:
an invariant about merging says nothing over rows that never match.

Nothing here touches the network: reconciliation's planner, matcher and merge
are pure, and publication's _withhold_reconciled takes its registry and
canonical listings as arguments, as in test_repost_sources.py.
"""
import copy
import itertools
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from hypothesis import HealthCheck, assume, example, given, settings, strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import duplicate_scorer as scorer  # noqa: E402
from event_dates import PACIFIC_TZ  # noqa: E402
from event_identity import dedupe_event_rows, event_key, suppress_tombstoned_event_groups  # noqa: E402
from reconcile_events import (  # noqa: E402
    _SHORTCODE_ALPHABET, Reviews, _announces_change, _follow_up, _source_media, _video_cover,
    adopt_source, merge_duplicates, plan, prefer_repost_source, same_event)

SETTINGS = settings(max_examples=150, deadline=None, database=None,
                    suppress_health_check=[HealthCheck.too_slow, HealthCheck.filter_too_much])
FAST = settings(max_examples=200, deadline=None, database=None, suppress_health_check=[HealthCheck.too_slow])
SLOW = settings(max_examples=120, deadline=None, database=None,
                suppress_health_check=[HealthCheck.too_slow, HealthCheck.filter_too_much])

BASE_MEDIA = 4000000000000000000
ACCOUNTS = [('club', 'Club'), ('dance_ucr', 'Dance Club at UCR'), ('aspb_ucr', 'ASPB'),
            ('hikingclub', 'Hiking Club')]
TITLES = ['Diwali Night', 'Diwali Night 2026', 'diwali night', 'Game Night', 'General Meeting',
          'Info Night', 'Info Night #2', 'Trivia Night', 'Trivia at Trivia Night', 'Fall Social',
          'Resume Workshop', 'Cutie Hack', 'Cutie Hack 2026', 'Boba Social', 'Club Diwali Night',
          'Welcome Back Social', 'Boba at Boba Social']
# Purely generic titles: every word is in reconcile_events._GENERIC_WORDS.
GENERIC_TITLES = ['General Meeting', 'Weekly Meeting', 'General Body Meeting', 'Welcome Back Social',
                  'Fall Social', 'Open House', 'Workshop', 'Club Meeting', 'Orientation']
LOCATIONS = ['HUB 302', 'Highlander Union Building 302', 'hub 302', 'HUB 260', 'SSC 114',
             'Student Success Center 114', 'SSC114', 'Bell Tower', 'Belltower', '', 'TBA', 'Zoom']
# Spellings reconcile_events._VENUE_SPELLINGS treats as one venue (a46c76f).
VENUE_SPELLINGS = [['HUB 302', 'Highlander Union Building 302', 'hub 302', 'HUB302'],
                   ['SSC 114', 'Student Success Center 114', 'SSC114', 'ssc 114'],
                   ['Bell Tower', 'Belltower', 'bell tower'],
                   ['SBB 202', 'School of Business Building 202', 'School of Business 202'],
                   ['Pentland Bear Cave', 'Pentland Bearcave']]
REEL_CAPTION = ('This is THIS week!! Come through for food, music and dancing with all of us. '
                'Bring your friends, wear your best fit and get ready for the best night of the quarter.')
DESCRIPTIONS = ['Join us for {title}!', 'Come through!', REEL_CAPTION, '',
                'TIME CHANGE: doors now open later for {title}', 'Hosted with @club. See you there!']
RSVPS = [None, None, 'https://forms.example.com/diwali', 'https://forms.example.com/other']


def _utc(day: int, hour: int, minute: int = 0) -> datetime:
    """A Pacific wall-clock time in December 2026, as UTC."""
    return datetime(2026, 12, day, hour, minute, tzinfo=PACIFIC_TZ).astimezone(timezone.utc)


# (starts_at, all_day) choices: timed slots on two days and date-only days.
SLOTS = [(_utc(4, 18), False), (_utc(4, 18, 15), False), (_utc(4, 19), False),
         (_utc(5, 18), False), (_utc(4, 0), True), (_utc(5, 0), True)]


def _fixed(media, handle, host, title):
    start = _utc(4, 18)
    return {'id': f'ig_{handle}_p{BASE_MEDIA + media}', 'title': title, 'description': '',
            'starts_at': start.isoformat(), 'ends_at': (start + timedelta(hours=2)).isoformat(),
            'all_day': False, 'location': 'HUB 302', 'host': host, 'host_handle': handle,
            'content_kind': 'student_event', 'source': 'instagram', 'source_url': permalink(BASE_MEDIA + media),
            'image_url': None, 'image_is_video': None, 'has_free_food': False, 'rsvp_required': False,
            'rsvp_url': None, 'is_locked': False}


def permalink(media: int) -> str:
    code = ''
    while media:
        media, digit = divmod(media, 64)
        code = _SHORTCODE_ALPHABET[digit] + code
    return f'https://www.instagram.com/p/{code}/'


@st.composite
def event_rows(draw, *, media=None, account=None, title=None, kind=None, locked=None):
    """One Instagram listing, shaped like test_follow_up_posts.post()."""
    handle, host = account or draw(st.sampled_from(ACCOUNTS))
    media = BASE_MEDIA + (media if media is not None else draw(st.integers(1, 40)))
    title = title or draw(st.sampled_from(TITLES))
    start, all_day = draw(st.sampled_from(SLOTS))
    if all_day:
        end = start + timedelta(days=1)
    else:
        end = draw(st.sampled_from([None, start + timedelta(hours=2), start + timedelta(hours=3)]))
    session = draw(st.sampled_from(['', '', '', '', f'-{start.strftime("%Y%m%dT%H%MZ")}']))
    image = draw(st.sampled_from([None, f'https://example.org/{media}.jpg']))
    return {
        'id': f'ig_{handle}_p{media}{session}', 'title': title,
        'description': draw(st.sampled_from(DESCRIPTIONS)).format(title=title),
        'starts_at': start.isoformat(), 'ends_at': end.isoformat() if end else None, 'all_day': all_day,
        'location': draw(st.sampled_from(LOCATIONS)), 'host': host, 'host_handle': handle,
        'category': 'hangout',
        'content_kind': kind or draw(st.sampled_from(['student_event'] * 5 + ['student_deadline'])),
        'tags': [], 'source': 'instagram', 'source_url': permalink(media),
        'image_url': image, 'image_is_video': draw(st.sampled_from([None, None, True])) if image else None,
        'has_free_food': draw(st.booleans()), 'rsvp_required': draw(st.booleans()),
        'rsvp_url': draw(st.sampled_from(RSVPS)),
        'is_locked': draw(st.booleans()) if locked is None else locked,
        'scraped_at': '2026-11-20T00:00:00+00:00',
    }


def row_lists(min_size=1, max_size=5, **kwargs):
    # One row per post: media IDs (and so listing IDs) are unique.
    return st.lists(event_rows(**kwargs), min_size=min_size, max_size=max_size,
                    unique_by=lambda row: row['id'].split('_p')[-1].split('-')[0])


@st.composite
def clusters(draw, min_size=2, max_size=5, **kwargs):
    """Reposts of one listing: each copy is a later post of the first that
    changes a few fields, as reminders, reels, corrections and partners' relays
    do. Unlike independent rows, these mostly match, so merges get exercised."""
    only = kwargs.pop('account', None)
    base = draw(event_rows(media=1, account=only, **kwargs))
    rows = [base]
    for media in draw(st.lists(st.integers(2, 40), min_size=min_size - 1, max_size=max_size - 1, unique=True)):
        variant = draw(event_rows(media=media, account=only or draw(st.sampled_from(
            [(base['host_handle'], base['host'])] * 3 + ACCOUNTS)), **kwargs))
        changed = draw(st.sets(st.sampled_from(sorted(set(variant) - {'id', 'source_url', 'host', 'host_handle'})),
                               max_size=3))
        rows.append(base | {key: variant[key] for key in ('id', 'source_url', 'host', 'host_handle', *changed)})
    return rows


def listings(min_size=1, max_size=5, **kwargs):
    """Independent listings or one listing's reposts."""
    return st.one_of(row_lists(min_size=min_size, max_size=max_size, **kwargs),
                     clusters(min_size=max(min_size, 2), max_size=max_size, **kwargs))


def apply_plan(rows, result):
    updates, removed, _ = result
    survivors = {row['id']: row for row in rows if row['id'] not in removed}
    survivors.update({row['id']: row for row in updates})
    return survivors


def final_listing(event_id, replacements):
    while event_id in replacements:
        event_id = replacements[event_id]
    return event_id


# The same_event asymmetry documented on test_matching_is_symmetric.
BOBA_SOCIAL = (_fixed(1, 'club', 'Club', 'Boba Social'),
               _fixed(2, 'dance_ucr', 'Dance Club at UCR', 'Boba at Boba Social'))

# The replay counterexample documented on test_replanning_after_a_reschedule_changes_nothing.
RESCHEDULED_WITH_REMINDER = [
    _fixed(2, 'club', 'Club', 'Diwali Night') | {'starts_at': _utc(4, 18, 15).isoformat(), 'ends_at': None,
                                                  'description': 'Join us for Diwali Night!'},
    _fixed(3, 'club', 'Club', 'Diwali Night') | {'ends_at': None,
                                                  'description': 'TIME CHANGE: doors now open at 6 for Diwali Night'},
    _fixed(4, 'club', 'Club', 'Diwali Night') | {'ends_at': None, 'description': 'Join us for Diwali Night!'},
]

# The co-host order counterexample documented on test_admin_decisions_do_not_make_the_plan_order_dependent.
ADMIN_MERGED_COHOSTS = [_fixed(3, 'club', 'Club', 'Diwali Night'),
                        _fixed(2, 'dance_ucr', 'Dance Club at UCR', 'Diwali Night'),
                        _fixed(1, 'aspb_ucr', 'ASPB', 'Diwali Night')]

CHECK_IN_WITH_PARTNER = [
    _fixed(1, 'dance_ucr', 'Dance Club at UCR', 'Diwali Night') | {
        'ends_at': None, 'rsvp_url': 'https://forms.example.com/diwali'},
    _fixed(3, 'club', 'Club', 'Diwali Night') | {'ends_at': None, 'rsvp_url': 'https://forms.example.com/diwali'},
    _fixed(4, 'dance_ucr', 'Dance Club at UCR', 'Diwali Night') | {
        'ends_at': None, 'rsvp_url': 'https://forms.example.com/diwali', 'starts_at': _utc(4, 18, 15).isoformat()},
]


# Rows and another order they could be read in; admin merge decisions over them.
READ_ORDERS = listings(min_size=2, max_size=5).flatmap(lambda rows: st.tuples(st.just(rows), st.permutations(rows)))
ADMIN_EDGES = st.lists(st.tuples(st.integers(0, 4), st.integers(0, 4)), max_size=3)


class EventKeyProperties(unittest.TestCase):
    """event_identity: the title/start key that groups imports (d31abee, fd7f875)."""

    @FAST
    @given(event_rows(), st.sampled_from([str.upper, str.lower, str.title, lambda s: f'  {s}  ',
                                          lambda s: s.replace(' ', '   ')]),
           st.sampled_from(['+00:00', 'Z', '-08:00']))
    def test_key_ignores_title_case_spacing_and_offset_spelling(self, row, respell, offset):
        """d31abee: event_key is a stable function of owner, normalized title and
        instant: casefolding/whitespace in the title and how the offset is
        written do not change it."""
        start = datetime.fromisoformat(row['starts_at'])
        if offset == 'Z':
            written = start.strftime('%Y-%m-%dT%H:%M:%SZ')
        elif offset == '-08:00':
            written = start.astimezone(timezone(timedelta(hours=-8))).isoformat()
        else:
            written = row['starts_at']
        self.assertEqual(event_key(row), event_key(row | {'title': respell(row['title']), 'starts_at': written}))

    @FAST
    @given(event_rows(), event_rows())
    def test_different_accounts_never_share_a_key(self, left, right):
        """d31abee/fd7f875: 'A generic title and time do not establish that two
        clubs posted the same event' - the key keeps the account prefix."""
        assume(left['host_handle'] != right['host_handle'])
        right = right | {'title': left['title'], 'starts_at': left['starts_at']}
        self.assertIsNotNone(event_key(left))
        self.assertNotEqual(event_key(left), event_key(right))

    @FAST
    @given(listings(max_size=6), st.randoms(use_true_random=False))
    def test_dedupe_is_idempotent_order_free_and_keeps_accounts_apart(self, rows, rng):
        """d31abee: dedupe_event_rows returns input rows only, one per key, is
        idempotent and does not depend on input order; rows of different
        accounts never collapse into one."""
        out = dedupe_event_rows(copy.deepcopy(rows))
        ids = sorted(row['id'] for row in out)
        self.assertTrue(all(row in rows for row in out))
        keys = [event_key(row) for row in out if event_key(row) is not None]
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual(ids, sorted(row['id'] for row in dedupe_event_rows(out)))
        shuffled = copy.deepcopy(rows)
        rng.shuffle(shuffled)
        self.assertEqual(ids, sorted(row['id'] for row in dedupe_event_rows(shuffled)))
        # Every account that had a row still has one.
        self.assertEqual({r['host_handle'] for r in rows}, {r['host_handle'] for r in out})

    @FAST
    @given(listings(max_size=6), st.data())
    def test_tombstones_suppress_their_group_only(self, rows, data):
        """d31abee: an admin-deleted id never survives, nor does a same-key
        sibling; rows with any other key and id are untouched."""
        dead = set(data.draw(st.lists(st.sampled_from([r['id'] for r in rows]), max_size=3)))
        out = suppress_tombstoned_event_groups(rows, dead)
        dead_keys = {event_key(r) for r in rows if r['id'] in dead} - {None}
        expected = [r for r in rows if r['id'] not in dead and event_key(r) not in dead_keys]
        self.assertEqual(expected, out)


class SourceMediaProperties(unittest.TestCase):
    @FAST
    @given(st.integers(1, 2 ** 63 - 1), st.sampled_from(['p', 'reel', 'tv']),
           st.sampled_from(['', '?igsh=abc123', '?img_index=2', '#comments']),
           st.sampled_from(['', '-20261205T0200Z', '-a-b']), st.sampled_from(['club', 'dance_ucr', 'swe.ucr']))
    def test_listing_id_and_permalink_name_one_post(self, media, kind, suffix, session, handle):
        """fd7f875/180b862: a listing's post is read from its id
        (ig_<handle>_p<media>[-<session>]) or its feed permalink, and both
        spellings name the same media id; post order (_post_number) relies on it."""
        url = permalink(media).replace('/p/', f'/{kind}/') + suffix
        self.assertEqual({str(media)}, _source_media({'source_url': url}))
        self.assertEqual({str(media)}, _source_media({'id': f'ig_{handle}_p{media}{session}'}))
        self.assertEqual({str(media)}, _source_media({'id': f'ig_{handle}_p{media}{session}', 'source_url': url}))


class SameEventProperties(unittest.TestCase):
    """reconcile_events.same_event, the matching policy."""

    @FAST
    @given(event_rows())
    def test_a_listing_matches_its_own_republication(self, row):
        """fd7f875: 'A feed row and a retired story reshare are one post' - a row
        always matches a copy of itself (same media, same start)."""
        self.assertTrue(same_event(row, copy.deepcopy(row)))

    @SETTINGS
    @given(event_rows(), event_rows())
    @example(*BOBA_SOCIAL)
    def test_matching_is_symmetric(self, left, right):
        """Invariant: same_event names a relation between two listings, so it
        must not depend on argument order (the scorer's own test asserts the
        same of scores). plan() relies on it via id-sorted pair order."""
        self.assertEqual(same_event(left, right), same_event(right, left))

    @SETTINGS
    @given(event_rows(), event_rows(), st.sampled_from(VENUE_SPELLINGS), st.data())
    def test_venue_spelling_does_not_split_a_match(self, left, right, venue, data):
        """a46c76f: 'Merge duplicates split by venue spelling' - SSC 114 and
        Student Success Center 114, HUB and Highlander Union Building, Bell Tower
        and Belltower are one venue, so respelling either side's venue (within
        one venue's spellings) never changes the decision."""
        spell = st.sampled_from(venue)
        left, right = left | {'location': data.draw(spell)}, right | {'location': data.draw(spell)}
        expected = same_event(left, right)
        respelled = (left | {'location': data.draw(spell)}, right | {'location': data.draw(spell)})
        self.assertEqual(expected, same_event(*respelled))

    @SETTINGS
    @given(event_rows(), event_rows(), st.sampled_from([str.upper, str.lower, str.title, lambda s: f' {s} ']))
    def test_title_case_does_not_change_a_match(self, left, right, respell):
        """Invariant: titles are casefolded (and NFKD-stripped) before every
        comparison, so the capitalization of either title never matters."""
        self.assertEqual(same_event(left, right), same_event(left | {'title': respell(left['title'])}, right))

    @SETTINGS
    @given(event_rows(title='General Meeting'), event_rows(), st.sampled_from(GENERIC_TITLES),
           st.sampled_from(GENERIC_TITLES))
    def test_generic_titles_alone_never_join_two_accounts(self, left, right, title, other_title):
        """6a5e0e4/fd7f875: a title made only of generic words ('General
        Meeting', 'Welcome Back Social') names no occasion. Two accounts'
        such listings, without a shared signup form, are never one event -
        whatever the slot, venue or caption."""
        assume(left['host_handle'] != right['host_handle'] and left['source_url'] != right['source_url'])
        left, right = left | {'title': title}, right | {'title': other_title, 'content_kind': left['content_kind']}
        assume(not (left['rsvp_url'] and left['rsvp_url'] == right['rsvp_url']))
        self.assertFalse(same_event(left, right))

    @FAST
    @given(event_rows(), event_rows())
    def test_two_sessions_of_one_post_never_match(self, left, right):
        """fd7f875: 'Sessions of one post share its caption, link and flyer, and
        can share a start. They are still different events.'"""
        media = left['id'].split('_p')[-1].split('-')[0]
        a = left | {'id': f"ig_{left['host_handle']}_p{media}-a"}
        b = right | {'id': f"ig_{left['host_handle']}_p{media}-b", 'host_handle': left['host_handle'],
                     'source_url': left['source_url']}
        self.assertFalse(same_event(a, b))


class PlanProperties(unittest.TestCase):
    """reconcile_events.plan: groups, winners, updates and removals."""

    @SLOW
    @given(listings(max_size=5), st.data())
    def test_plan_ignores_input_order_and_never_mutates(self, rows, data):
        """fd7f875 / test_duplicate_variants: real groups 'converge in every
        order'. The planner sorts candidates by id, so any order of the same
        rows yields the same plan, and the input rows are left untouched."""
        before = copy.deepcopy(rows)
        expected = plan(rows)
        self.assertEqual(before, rows)
        self.assertEqual(expected, plan(copy.deepcopy(data.draw(st.permutations(rows)))))

    @SLOW
    @given(listings(max_size=5))
    @example(RESCHEDULED_WITH_REMINDER)
    @example(CHECK_IN_WITH_PARTNER)
    def test_replanning_survivors_changes_nothing(self, rows):
        """fd7f875 / 180b862 / test_duplicate_variants: 'replay' - after the plan
        is applied, planning the survivors again merges nothing more, also when
        a group's posts give two times that one occasion legitimately has (a
        rescheduling, a check-in before departure)."""
        survivors = apply_plan(rows, plan(copy.deepcopy(rows)))
        self.assertEqual(([], set(), {}), plan(list(survivors.values())))

    @SLOW
    @given(listings(max_size=5))
    def test_locked_rows_are_never_removed_or_rewritten(self, rows):
        """Module docstring: 'locked and admin-deleted identities constrain the
        whole corroborated group'. A locked row is never removed, remapped or
        updated: the pipeline does not overwrite an admin's edits."""
        updates, removed, replacements = plan(rows)
        locked = {row['id'] for row in rows if row['is_locked']}
        self.assertFalse(locked & removed)
        self.assertFalse(locked & replacements.keys())
        self.assertFalse(locked & {row['id'] for row in updates})

    @SLOW
    @given(listings(max_size=5))
    def test_mappings_point_at_surviving_listings(self, rows):
        """fd7f875: plan returns explicit duplicate->canonical mappings that main()
        and _inherit_notifications follow without rematching; each target must
        be a live listing that survives, and every mapped id is removed.
        Updates keep their listing's id and only touch survivors."""
        updates, removed, replacements = plan(rows)
        ids = {row['id'] for row in rows}
        self.assertLessEqual(replacements.keys(), removed)
        for target in replacements.values():
            self.assertIn(target, ids)
            self.assertNotIn(target, removed)
        self.assertLessEqual({row['id'] for row in updates}, ids - removed)

    @SLOW
    @given(listings(min_size=2, max_size=5))
    def test_a_reel_never_takes_over_its_announcement(self, rows):
        """180b862: 'A reel ... no longer takes the listing over' - no unlocked
        announcement is ever mapped onto its own account's later reel."""
        _, _, replacements = plan(rows)
        by_id = {row['id']: row for row in rows}
        for duplicate, target in replacements.items():
            if not by_id[target]['is_locked']:
                self.assertFalse(_follow_up(by_id[target], by_id[duplicate]), (duplicate, target))

    @SLOW
    @given(listings(min_size=2, max_size=5), st.data())
    def test_a_pair_judged_different_is_never_merged(self, rows, data):
        """Reviews docstring: admin decisions 'override the rules': a pair judged
        different never merges, not even through a third listing."""
        pairs = data.draw(st.lists(st.sampled_from(list(itertools.combinations([r['id'] for r in rows], 2))),
                                   min_size=1, max_size=3))
        reviews = Reviews(distinct=frozenset(frozenset(pair) for pair in pairs))
        _, _, replacements = plan(rows, reviews=reviews)
        for a, b in pairs:
            self.assertNotEqual(final_listing(a, replacements), final_listing(b, replacements), (a, b))

    @SLOW
    @given(listings(min_size=2, max_size=5, locked=False), st.data())
    def test_an_admin_merge_is_always_applied(self, rows, data):
        """Reviews docstring / plan: 'a listing merged away that its source
        recreated joins the listing kept', whatever same_event says."""
        merged, kept = data.draw(st.permutations([r['id'] for r in rows]))[:2]
        reviews = Reviews({merged: kept})
        _, removed, replacements = plan(rows, reviews=reviews)
        self.assertIn(merged, removed)
        self.assertEqual(final_listing(kept, replacements), final_listing(merged, replacements))

    @SLOW
    @given(READ_ORDERS, ADMIN_EDGES)
    @example((ADMIN_MERGED_COHOSTS, [ADMIN_MERGED_COHOSTS[i] for i in (0, 2, 1)]), [(1, 0), (2, 0)])
    def test_admin_decisions_do_not_make_the_plan_order_dependent(self, orders, edges):
        """fd7f875 + Reviews: with admin merges in play the plan still does not
        depend on the order rows were read in."""
        rows, ordered = orders
        ids = [row['id'] for row in rows]
        reviews = Reviews({ids[a % len(ids)]: ids[b % len(ids)] for a, b in edges})
        self.assertEqual(plan(copy.deepcopy(rows), reviews=reviews), plan(copy.deepcopy(ordered), reviews=reviews))

    @SLOW
    @given(listings(min_size=1, max_size=5),
           st.lists(st.tuples(st.integers(0, 4), st.integers(0, 4)), max_size=4))
    def test_any_admin_merges_plan_without_error(self, rows, edges):
        """Reviews.kept follows chains and loops ('Decisions that loop back on
        themselves name no listing to keep'): arbitrary merge decisions, cycles
        included, never crash the planner, and kept() never names the listing
        itself."""
        ids = [row['id'] for row in rows]
        reviews = Reviews({ids[a % len(ids)]: ids[b % len(ids)] for a, b in edges})
        for event_id in ids:
            self.assertNotEqual(event_id, reviews.kept(event_id))
        plan(rows, reviews=reviews)

    @SLOW
    @given(listings(max_size=5), st.data())
    def test_a_deleted_identity_is_never_republished(self, rows, data):
        """d31abee/plan docstring: 'Removed IDs absent from replacements are
        exclusively tombstone suppression'. An unlocked row whose own id an
        admin deleted is removed outright, not remapped."""
        dead = data.draw(st.sampled_from(rows))
        _, removed, replacements = plan(rows, [copy.deepcopy(dead)])
        if not dead['is_locked']:
            self.assertIn(dead['id'], removed)
            self.assertNotIn(dead['id'], replacements)
        for event_id in removed - replacements.keys():
            self.assertFalse(next(r for r in rows if r['id'] == event_id)['is_locked'])


class MergeProperties(unittest.TestCase):
    """merge_duplicates and the follow-up reel policy (180b862)."""

    @FAST
    @given(listings(min_size=1, max_size=4), st.data())
    def test_merge_never_invents_a_value(self, live, data):
        """180b862 ('never invents a flyer'): every field the merge sets comes
        from the winner or from one of the corroborated duplicates."""
        winner = data.draw(st.sampled_from(live))
        merged = merge_duplicates(winner, live)
        self.assertEqual(winner['id'], merged['id'])
        for key in ('image_url', 'image_is_video', 'location', 'rsvp_url', 'starts_at', 'all_day', 'title',
                    'description', 'source_url'):
            self.assertIn(merged.get(key), {winner.get(key), *(row.get(key) for row in live)}, key)
        end = merged.get('ends_at')
        if end is not None:
            self.assertIn(datetime.fromisoformat(end),
                          {datetime.fromisoformat(r['ends_at']) for r in live if r.get('ends_at')})
        self.assertEqual(any(r['has_free_food'] for r in live), merged['has_free_food'])

    @FAST
    @given(listings(min_size=1, max_size=4), st.data())
    def test_merging_again_adds_nothing(self, live, data):
        """Invariant behind the replay tests: merging a merged listing with the
        same duplicates again changes nothing. Excludes captions announcing a
        time change: _later_times compares donors with the winner's current
        time, so a merged (already retimed) winner can pick another donor. That
        is not reachable in the pipeline, which always merges from the source
        row (_withhold_reconciled) or a listing whose duplicates were removed.
        Deadlines are excluded for the same reason: a form the first merge
        copies from a later post becomes the 'same form' that lets that post
        correct the date on a second merge (_corrected_deadline)."""
        assume(not any(_announces_change(row) for row in live))
        assume(all(row['content_kind'] == 'student_event' for row in live))
        position = data.draw(st.integers(0, len(live) - 1))
        merged = merge_duplicates(live[position], live)
        again = [merged if i == position else row for i, row in enumerate(live)]
        self.assertEqual(merged, merge_duplicates(merged, again))

    @FAST
    @given(listings(min_size=1, max_size=4), st.data())
    def test_a_still_flyer_is_never_dropped(self, live, data):
        """180b862: 'the announcement keeps its ... flyer'. A winner whose image
        is a still keeps exactly that image whatever its duplicates carry."""
        winner = data.draw(st.sampled_from(live))
        assume(winner['image_url'] and not _video_cover(winner))
        merged = merge_duplicates(winner, live)
        self.assertEqual(winner['image_url'], merged['image_url'])
        self.assertEqual(winner['image_is_video'], merged['image_is_video'])

    @FAST
    @given(listings(min_size=2, max_size=4, account=ACCOUNTS[0]), st.data())
    def test_a_video_cover_gives_way_to_the_accounts_earliest_still(self, live, data):
        """180b862: 'A listing whose image is a video cover takes its account's
        earliest still instead.'"""
        position = data.draw(st.integers(0, len(live) - 1))
        live[position] = winner = live[position] | {'image_url': 'https://example.org/cover.jpg',
                                                     'image_is_video': True}
        stills = sorted((r for r in live if r['image_url'] and not _video_cover(r)),
                        key=lambda r: int(r['id'].split('_p')[-1].split('-')[0]))
        assume(stills)
        merged = merge_duplicates(winner, live)
        self.assertEqual(stills[0]['image_url'], merged['image_url'])
        self.assertFalse(_video_cover(merged))

    @SETTINGS
    @given(event_rows(media=1, account=ACCOUNTS[0], kind='student_event', locked=False), st.data())
    def test_announcement_survives_a_later_reel(self, announcement, data):
        """180b862: a reel the account posts after its flyer announcement never
        becomes the listing; the announcement keeps its id, caption, link and
        flyer, in every order, and the plan replays to nothing."""
        assume(not announcement['id'].count('-'))  # A schedule line is not an announcement.
        announcement |= {'image_url': 'https://example.org/flyer.jpg', 'image_is_video': None,
                         'all_day': False}
        start, _ = data.draw(st.sampled_from([s for s in SLOTS if not s[1]]))
        announcement['starts_at'] = start.isoformat()
        announcement['ends_at'] = data.draw(st.sampled_from([None, (start + timedelta(hours=2)).isoformat()]))
        media = BASE_MEDIA + data.draw(st.integers(2, 40))
        reel = announcement | {
            'id': f'ig_club_p{media}', 'source_url': permalink(media), 'image_url': f'https://example.org/{media}.mp4.jpg',
            'image_is_video': True, 'description': REEL_CAPTION,
            'ends_at': announcement['ends_at'] or (start + timedelta(hours=3)).isoformat(),
            'rsvp_url': data.draw(st.sampled_from(RSVPS)), 'has_free_food': data.draw(st.booleans())}
        assume(same_event(announcement, reel))
        rows = [announcement, reel]
        expected = plan(copy.deepcopy(rows))
        self.assertEqual(expected, plan(copy.deepcopy(rows[::-1])))
        survivors = apply_plan(rows, expected)
        self.assertEqual([announcement['id']], list(survivors))
        kept = survivors[announcement['id']]
        for key in ('image_url', 'description', 'source_url', 'image_is_video'):
            self.assertEqual(announcement[key], kept[key], key)
        self.assertEqual(reel['ends_at'] if not announcement['ends_at'] else announcement['ends_at'],
                         kept['ends_at'])
        self.assertEqual(([], set(), {}), plan([kept]))

    @SETTINGS
    @given(event_rows(media=1, account=ACCOUNTS[0], kind='student_event', locked=False), st.data())
    def test_a_reel_fills_the_time_a_date_only_announcement_lacked(self, announcement, data):
        """180b862: the announcement 'takes the time of day a date-only
        announcement lacked' from the reel, and keeps its flyer."""
        assume(not announcement['id'].count('-'))
        day = _utc(4, 0)
        announcement |= {'image_url': 'https://example.org/flyer.jpg', 'image_is_video': None,
                         'all_day': True, 'starts_at': day.isoformat(),
                         'ends_at': (day + timedelta(days=1)).isoformat()}
        start = data.draw(st.sampled_from([_utc(4, 18), _utc(4, 18, 15), _utc(4, 19)]))
        media = BASE_MEDIA + data.draw(st.integers(2, 40))
        reel = announcement | {
            'id': f'ig_club_p{media}', 'source_url': permalink(media), 'image_url': f'https://example.org/{media}.jpg',
            'image_is_video': True, 'description': REEL_CAPTION, 'all_day': False,
            'starts_at': start.isoformat(), 'ends_at': (start + timedelta(hours=2)).isoformat()}
        assume(same_event(announcement, reel))
        survivors = apply_plan([announcement, reel], plan(copy.deepcopy([announcement, reel])))
        self.assertEqual([announcement['id']], list(survivors))
        kept = survivors[announcement['id']]
        self.assertEqual((reel['starts_at'], reel['ends_at'], False),
                         (kept['starts_at'], kept['ends_at'], kept['all_day']))
        self.assertEqual(announcement['image_url'], kept['image_url'])


class RepostSourceProperties(unittest.TestCase):
    """prefer_repost_source / adopt_source (a656126, 180b862)."""

    @FAST
    @given(event_rows(), event_rows())
    def test_adopting_a_source_keeps_the_listing_identity(self, listing, source):
        """a656126: adopt_source republishes the listing 'under its existing ID,
        with the repeat's link, caption and flyer, plus its venue when it names
        one'; title and time stay the listing's."""
        adopted = adopt_source(listing, source)
        self.assertEqual(listing['id'], adopted['id'])
        for key in ('source_url', 'description', 'image_url', 'image_is_video'):
            self.assertEqual(source[key], adopted[key], key)
        for key in ('title', 'starts_at', 'ends_at', 'all_day', 'host_handle', 'is_locked'):
            self.assertEqual(listing[key], adopted[key], key)
        self.assertIn(adopted['location'], {listing['location'], source['location']})
        if source['location'] in ('', 'TBA'):
            self.assertEqual(listing['location'], adopted['location'])

    @SETTINGS
    @given(listings(min_size=2, max_size=5), st.data())
    def test_repost_preference_is_idempotent_and_respects_locks(self, rows, data):
        """a656126 / test_repost_sources: 'source repair preserves identity and
        is idempotent'; a locked listing is returned unchanged; a reel never
        replaces the announcement's flyer (180b862)."""
        winner = data.draw(st.sampled_from(rows))
        rows = [row for row in rows if row['id'] != winner['id']]
        fixed = prefer_repost_source(winner, [winner, *rows])
        self.assertEqual(winner['id'], fixed['id'])
        self.assertEqual(fixed, prefer_repost_source(fixed, [winner, *rows]))
        if winner['is_locked']:
            self.assertEqual(winner, fixed)
        if fixed['source_url'] != winner['source_url'] and winner['image_url'] and not _video_cover(winner):
            self.assertFalse(_video_cover(fixed))

    @SETTINGS
    @given(st.sampled_from([None, 'https://example.org/new.jpg']), st.sampled_from(DESCRIPTIONS),
           st.sampled_from(['', 'TBA', 'HUB 302', 'SSC 114']), st.booleans())
    def test_withdrawn_listing_relinks_to_the_surviving_repeat(self, image, description, location, locked):
        """a656126: when the kept post is withdrawn, the newest withheld repeat
        republishes the listing under the listing's id with its own link,
        caption and flyer; a locked listing is left alone."""
        from test_repost_sources import WithdrawnSourceTests
        case = WithdrawnSourceTests()
        old, new, listing, registry = case.merged()
        new = new | {'image_url': image, 'description': description.format(title=new['title']),
                     'location': location}
        case.withdraw(registry)
        listing = listing | {'is_locked': locked}
        result = case.republish(new, registry, {old['id']: listing})
        rows = [row for update in result for row in update['rows']]
        if not same_event(new, listing):
            # 'A row that no longer matches publishes' as its own listing.
            self.assertEqual([new['id']], [row['id'] for row in rows])
            return
        if locked:
            self.assertEqual([], rows)
            return
        [row] = rows
        self.assertEqual(old['id'], row['id'])
        for key in ('source_url', 'description', 'image_url'):
            self.assertEqual(new[key], row[key], key)
        for key in ('title', 'starts_at'):
            self.assertEqual(listing[key], row[key], key)


class ScorerFeatureProperties(unittest.TestCase):
    """duplicate_scorer.features (624ff45, 6a5e0e4); the model is not retrained."""

    @classmethod
    def corpus(cls, rows):
        # Many clubs' generic meetings and info nights make those words common.
        clubs = [{'title': title, 'host': f'Club {i}', 'host_handle': f'club{i}'}
                 for i in range(8) for title in ('Info Night', 'General Meeting', 'Game Night', 'Social')]
        return scorer.word_accounts([*clubs, *rows])

    @FAST
    @given(event_rows(), event_rows())
    def test_features_are_fractions_and_scores_ignore_order(self, left, right):
        """test_duplicate_scorer: 'every feature is a fraction and scores ignore
        order', for any pair, not only the labelled ones."""
        # Features are only computed for comparable pairs, which share a kind.
        right = right | {'content_kind': left['content_kind']}
        corpus = self.corpus([left, right])
        values = scorer.features(left, right, corpus)
        self.assertEqual(set(scorer.FEATURES), set(values))
        for name, value in values.items():
            self.assertTrue(0.0 <= value <= 1.0, (name, value))
        self.assertEqual(values, scorer.features(right, left, corpus))
        self.assertEqual(scorer.comparable(left, right), scorer.comparable(right, left))
        model = scorer.Scorer()
        self.assertAlmostEqual(model.score(left, right, corpus), model.score(right, left, corpus))

    @FAST
    @given(event_rows(), event_rows())
    def test_same_start_needs_a_clock_time(self, left, right):
        """624ff45: 'same_start fired for date-only listings, so every deadline
        on one day started together. It now needs a clock time.'"""
        values = scorer.features(left, right, self.corpus([left, right]))
        if left['all_day'] or right['all_day'] or left['content_kind'] == 'student_deadline' \
                or right['content_kind'] == 'student_deadline':
            self.assertEqual(0.0, values['same_start'])
            self.assertEqual(0.0, values['cross_slot'])

    @FAST
    @given(event_rows(), event_rows(), st.sampled_from(['Info Night', 'Game Night', 'General Meeting']),
           st.sampled_from(['Rush LSU: {}', '{} #2', 'Fall {}', 'Spring Rush {}']))
    def test_a_format_inside_another_clubs_title_is_not_its_name(self, left, right, inner, outer):
        """6a5e0e4: a short title inside a longer one counts in full only from
        one account; across accounts only as far as its words are rare, so a
        common format ('Info Night') scores well below full spelling credit."""
        left, right = left | {'title': inner}, right | {'title': outer.format(inner)}
        corpus = self.corpus([left, right])
        spelling = scorer.features(left, right, corpus)['title_spelling']
        if left['host_handle'] == right['host_handle']:
            self.assertEqual(1.0, spelling)
        else:
            rarity = sum(scorer._rarity(word, corpus) for word in scorer._title_words(left))
            self.assertLessEqual(spelling, min(rarity / 12, 1.0) + 1e-9)
            self.assertLess(spelling, 0.5)

    @FAST
    @given(event_rows(), event_rows(), st.sampled_from(GENERIC_TITLES), st.sampled_from(GENERIC_TITLES))
    def test_own_name_is_not_another_host(self, left, right, title, other_title):
        """624ff45: names_other_host 'fired on the poster's own name'. A title
        made of the poster's own name and generic words never names the other
        host, nor does any pair from one account."""
        left = left | {'title': f"{left['host']} {title}"}
        right = right | {'title': other_title}
        values = scorer.features(left, right, self.corpus([left, right]))
        self.assertEqual(0.0, values['names_other_host'])
        same = right | {'host': left['host'], 'host_handle': left['host_handle'], 'title': f"{left['host']} x"}
        self.assertEqual(0.0, scorer.features(left, same, self.corpus([left, same]))['names_other_host'])


if __name__ == '__main__':
    unittest.main()
