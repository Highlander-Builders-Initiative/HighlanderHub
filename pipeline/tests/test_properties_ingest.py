"""Property-based tests for ingest, the post archive, classification and URLs.

Each test generalizes an invariant that a past fix restored (named by commit in
its docstring), or one the code's own docstrings state, over generated input.
Filesystem state lives in per-example temporary directories and every Supabase
or Apify call is a local fake, as in test_scrape_posts.py, test_hpix_posts.py
and test_event_retention.py. Nothing here touches the network.

A counterexample that once failed stays pinned with @example.
"""
from __future__ import annotations

import copy
import itertools
import logging
import string
import sys
import tempfile
import unicodedata
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from hypothesis import HealthCheck, assume, example, given, settings, strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import accounts as account_sources  # noqa: E402
import apify_posts as apify  # noqa: E402
import assessed_events  # noqa: E402
import cache_state  # noqa: E402
import category_inference  # noqa: E402
import classify  # noqa: E402
import content_assessment as assessment  # noqa: E402
import db  # noqa: E402
import event_retention  # noqa: E402
import extract_posts  # noqa: E402
import following_feed as feed  # noqa: E402
import hpix_contract  # noqa: E402
import post_archive  # noqa: E402
import post_recheck  # noqa: E402
import scrape_posts  # noqa: E402
from category_inference import infer_category_from_text  # noqa: E402
from classify import CONTENT_KINDS, classify_content_kind, detect_free_food  # noqa: E402
from url_utils import normalize_http_url, normalize_rsvp_url  # noqa: E402

_HEALTH = [HealthCheck.too_slow, HealthCheck.filter_too_much, HealthCheck.data_too_large]
FAST = settings(max_examples=200, deadline=None, database=None, suppress_health_check=_HEALTH)
MEDIUM = settings(max_examples=100, deadline=None, database=None, suppress_health_check=_HEALTH)
# Examples that write files or encrypt archives.
SLOW = settings(max_examples=40, deadline=None, database=None, suppress_health_check=_HEALTH)

UTC = timezone.utc
NOW = datetime(2026, 9, 20, 12, tzinfo=UTC)


def setUpModule():
    # Thousands of examples would each log the warning a single example test
    # expects ("activation is local-only", "refusing to restore", ...).
    logging.disable(logging.WARNING)


def tearDownModule():
    logging.disable(logging.NOTSET)

# ----------------------------------------------------------------- strategies

json_scalars = (st.none() | st.booleans() | st.integers(-2**70, 2**70)
                | st.floats(allow_nan=True, allow_infinity=True) | st.text(max_size=6))
json_values = st.recursive(
    json_scalars,
    lambda inner: st.lists(inner, max_size=3) | st.dictionaries(st.text(max_size=6), inner, max_size=3),
    max_leaves=8,
)
safe_json = st.recursive(
    st.none() | st.booleans() | st.integers(-10**6, 10**6)
    | st.floats(allow_nan=False, allow_infinity=False) | st.text(max_size=8),
    lambda inner: st.lists(inner, max_size=3) | st.dictionaries(st.text(max_size=6), inner, max_size=3),
    max_leaves=8,
)
handles = st.from_regex(r"[a-z0-9_][a-z0-9_.]{0,9}", fullmatch=True)
# Lowercase only: macOS filesystems fold case, so mixed-case directory names
# would collide on disk and test the filesystem instead of the code.
dir_handles = st.from_regex(r"[a-z][a-z0-9_]{0,7}", fullmatch=True)
media_ids = st.integers(1, 10**19).map(str)
instants = st.datetimes(datetime(2024, 1, 1), datetime(2027, 12, 31), timezones=st.just(UTC))


def iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat()


def phrases(vocab, min_size=0, max_size=8):
    """Join vocabulary items with ordinary separators."""
    return st.lists(st.tuples(st.sampled_from(vocab), st.sampled_from([" ", ". ", ", ", "! ", "\n"])),
                    min_size=min_size, max_size=max_size).map(
        lambda items: "".join(word + sep for word, sep in items).strip())


# =============================================================== url_utils

URL_HOSTS = ["example.com", "forms.gle", "bit.ly", "tinyurl.com", "www.instagram.com", "instagram.com",
             "instagr.am", "maps.google.com", "goo.gl", "www.google.com", "maps.app.goo.gl", "lu.ma",
             "docs.google.com", "WWW.Instagram.COM", "Maps.Apple.com", "waze.com", "ucr.zoom.us"]
URL_PATHS = ["", "/", "/abc123", "/maps", "/maps/place/x", "/forms/d/e/1", "/e/abc?x=1", "/r/abc#frag"]


@st.composite
def url_like(draw):
    scheme = draw(st.sampled_from(["", "http://", "https://", "//", "HTTPS://", "ftp://", "mailto:"]))
    host = draw(st.sampled_from(URL_HOSTS))
    path = draw(st.sampled_from(URL_PATHS))
    pad = draw(st.sampled_from(["", " ", "\n", "\t "]))
    return f"{pad}{scheme}{host}{path}{pad}"


class UrlNormalizationProperties(unittest.TestCase):
    @FAST
    @given(json_values | st.text() | url_like())
    def test_normalizers_never_raise(self, value):
        """9b8ca17: RSVP/CTA URL normalization accepts any model output and returns a URL or None."""
        for result in (normalize_http_url(value), normalize_rsvp_url(value),
                       normalize_rsvp_url(value, value if isinstance(value, str) else "")):
            self.assertTrue(result is None or isinstance(result, str))

    @FAST
    @given(st.text() | url_like())
    def test_http_normalization_is_idempotent_and_well_formed(self, value):
        """9b8ca17: a normalized URL is a fixed point with an http(s) scheme, a host and no whitespace."""
        normalized = normalize_http_url(value)
        if normalized is None:
            return
        self.assertEqual(normalized, normalize_http_url(normalized))
        self.assertRegex(normalized, r"(?i)^https?://\S+$")
        from urllib.parse import urlsplit
        self.assertTrue(urlsplit(normalized).netloc)

    @FAST
    @given(st.sampled_from(URL_HOSTS), st.sampled_from(URL_PATHS), st.sampled_from(["http://", "https://"]))
    def test_well_formed_urls_pass_through_and_bare_hosts_gain_https(self, host, path, scheme):
        """9b8ca17: existing schemes are preserved, // becomes https:, a bare host gets https://."""
        self.assertEqual(f"{scheme}{host}{path}", normalize_http_url(f"  {scheme}{host}{path}\n"))
        self.assertEqual(f"https://{host}{path}", normalize_http_url(f"{host}{path}"))
        self.assertEqual(f"https://{host}{path}", normalize_http_url(f"//{host}{path}"))

    @FAST
    @given(st.text() | url_like())
    def test_rsvp_without_ocr_only_filters_the_http_normalization(self, value):
        """9b8ca17: without OCR text an RSVP link is the normalized URL or nothing, and is a fixed point."""
        rsvp = normalize_rsvp_url(value)
        self.assertIn(rsvp, (None, normalize_http_url(value)))
        if rsvp is not None:
            self.assertEqual(rsvp, normalize_rsvp_url(rsvp))

    @FAST
    @given(url_like(), st.text(max_size=40))
    def test_rsvp_never_returns_instagram_maps_or_a_bare_shortener(self, value, ocr):
        """url_utils: Instagram, map directions and a shortener's homepage are never a signup link."""
        from urllib.parse import urlsplit
        rsvp = normalize_rsvp_url(value, ocr)
        if rsvp is None:
            return
        parts = urlsplit(rsvp)
        host = (parts.hostname or "").removeprefix("www.")
        self.assertFalse(host == "instagram.com" or host.endswith(".instagram.com") or host == "instagr.am")
        self.assertFalse(host in {"bit.ly", "tinyurl.com", "forms.gle"} and not parts.path.strip("/"))
        self.assertFalse(apify_is_map(host, parts.path))

    @FAST
    @given(st.sampled_from(["bit.ly", "tinyurl.com", "forms.gle"]),
           st.lists(st.from_regex(r"[A-Za-z0-9-]{1,5}", fullmatch=True), min_size=2, max_size=4),
           st.text(alphabet=string.ascii_letters + " \n", max_size=30))
    def test_short_link_repair_needs_the_whole_ocr_line(self, host, pieces, other_ocr):
        """url_utils: OCR-split short links are joined only when the spaced link is a whole OCR line."""
        spaced = f"{host}/{' '.join(pieces)}"
        assume(all(line.strip().casefold() != spaced.casefold() for line in other_ocr.splitlines()))
        self.assertIsNone(normalize_rsvp_url(spaced, other_ocr))
        self.assertEqual(f"https://{host}/{''.join(pieces)}",
                         normalize_rsvp_url(spaced, f"{other_ocr}\n  {spaced.upper()}  \n"))

    @FAST
    @example("https://forms.gle/abc​")
    @example("a\x00")
    @given(st.text(min_size=1, max_size=20))
    def test_normalized_urls_contain_no_control_or_invisible_characters(self, value):
        """9b8ca17: a normalized URL is well-formed, so it carries no control or format characters."""
        normalized = normalize_http_url(value)
        if normalized is not None:
            self.assertFalse([c for c in normalized if unicodedata.category(c) in {"Cc", "Cf"}], normalized)


def apify_is_map(host: str, path: str) -> bool:
    import url_utils
    return url_utils._is_map_url(host, path)


# =========================================================== classification

CLASSIFY_VOCAB = [
    "fundraiser", "bake sale", "proceeds", "donate", "fundraising chair", "vp of fundraising",
    "for a good cause", "$5", "students", "all students", "open to all students", "student org",
    "gbm", "general meeting", "workshop", "deadline", "apply by", "applications due",
    "applications are now open", "apply now", "program", "fellowship", "7-week", "summer program",
    "internship", "book your appointment", "1:1", "office hours", "closures", "awareness week",
    "prevention month", "3 pm", "free pizza", "no free pizza", "blood drive", "donate blood",
    "faculty", "staff", "lunch", "panel", "info", "join us", "tonight", "club", "event", "undergraduates",
    "percentage night", "food sale", "enrollment is limited", "how to apply", "cohort", "social",
]
TITLE_VOCAB = CLASSIFY_VOCAB + ["Mixer", "Study Jam", "Kickoff", "Hours", "Anniversary", "Gala"]
ORIGINS = ["instagram", "manual", "localist", "highlanderlink", "engage"]
ASSESSED = [None, *assessment.KINDS, "nonsense"]
RESTRICTED_AUDIENCES = ["Faculty & Staff", "Alumni", "Parents/Family", "Staff", "Employees", "Retirees",
                        "Donors", "Employers", "Emeriti"]
OPEN_AUDIENCES = ["General Public", "Everyone", "Campus Community", "All Audiences",
                  "General Public/Off-Campus Community"]
STUDENT_AUDIENCES = ["Students", "International Students", "Transfer Students", "Graduate Students"]
ANY_AUDIENCE = RESTRICTED_AUDIENCES + OPEN_AUDIENCES + STUDENT_AUDIENCES + ["", "Other", "student_staff"]


@st.composite
def classify_inputs(draw):
    return dict(
        origin=draw(st.sampled_from(ORIGINS)),
        title=draw(phrases(TITLE_VOCAB, max_size=4)),
        description=draw(phrases(CLASSIFY_VOCAB)),
        tags=draw(st.lists(st.sampled_from(CLASSIFY_VOCAB), max_size=3)),
        audiences=draw(st.lists(st.sampled_from(ANY_AUDIENCE), max_size=3)),
        ocr_text=draw(phrases(CLASSIFY_VOCAB, max_size=4)),
        assessed_kind=draw(st.sampled_from(ASSESSED)),
    )


class ContentKindProperties(unittest.TestCase):
    @FAST
    @given(classify_inputs())
    def test_kind_is_always_a_contract_value_and_deterministic(self, kwargs):
        """classify.CONTENT_KINDS is the shared database/app contract; classification is pure."""
        origin = kwargs.pop("origin")
        result = classify_content_kind(origin, **kwargs)
        self.assertIn(result, CONTENT_KINDS)
        self.assertEqual(result, classify_content_kind(origin, **copy.deepcopy(kwargs)))

    @FAST
    @given(st.sampled_from(ORIGINS), st.text(max_size=40), st.text(max_size=80), st.text(max_size=40),
           st.lists(st.text(max_size=10), max_size=3), st.lists(st.text(max_size=10), max_size=3))
    def test_arbitrary_text_never_raises(self, origin, title, description, ocr, tags, audiences):
        """classify: arbitrary Unicode in any field yields a contract kind rather than an error."""
        for kind in ASSESSED:
            self.assertIn(classify_content_kind(origin, title=title, description=description, tags=tags,
                                                audiences=audiences, ocr_text=ocr, assessed_kind=kind),
                          CONTENT_KINDS)

    @FAST
    @given(classify_inputs(), st.sampled_from(["announcement", "uncertain"]))
    def test_announcements_and_uncertain_assessments_are_never_listed(self, kwargs, kind):
        """classify: assessed announcement/uncertain content is 'other' whatever its text says."""
        kwargs["assessed_kind"] = kind
        origin = kwargs.pop("origin")
        self.assertEqual("other", classify_content_kind(origin, **kwargs))

    @FAST
    @given(classify_inputs(), st.lists(st.sampled_from(CLASSIFY_VOCAB), max_size=4))
    def test_tags_never_feed_text_matching(self, kwargs, other_tags):
        """classify docstring: tags remain accepted for existing callers but never feed text matching."""
        origin = kwargs.pop("origin")
        self.assertEqual(classify_content_kind(origin, **kwargs),
                         classify_content_kind(origin, **{**kwargs, "tags": other_tags}))

    @FAST
    @given(classify_inputs(), st.sampled_from(["instagram", "manual"]),
           st.lists(st.sampled_from(ANY_AUDIENCE), max_size=4))
    def test_student_origins_bypass_audience_filters(self, kwargs, origin, audiences):
        """c7a6f36: club/manual origins bypass audience and eligibility checks entirely."""
        kwargs.pop("origin")
        self.assertEqual(classify_content_kind(origin, **{**kwargs, "audiences": []}),
                         classify_content_kind(origin, **{**kwargs, "audiences": audiences}))

    @FAST
    @given(st.lists(st.sampled_from(ANY_AUDIENCE), max_size=5), st.randoms(use_true_random=False))
    def test_audience_stance_ignores_order(self, audiences, rng):
        """c7a6f36: audience cohorts are a set: student wins, public lifts restriction, order is irrelevant."""
        shuffled = list(audiences)
        rng.shuffle(shuffled)
        self.assertEqual(classify._audience_stance(audiences), classify._audience_stance(shuffled))

    @FAST
    @given(classify_inputs(), st.lists(st.sampled_from(RESTRICTED_AUDIENCES), min_size=1, max_size=3),
           st.sampled_from(["localist", "highlanderlink", "engage"]))
    def test_explicit_non_student_audience_outweighs_student_mentions(self, kwargs, audiences, origin):
        """c7a6f36: a Faculty & Staff (or alumni/parents) audience blocks student kinds, however often the text says students."""
        kwargs.pop("origin")
        kwargs["description"] += " open to all students. Students are welcome. student org"
        result = classify_content_kind(origin, **{**kwargs, "audiences": audiences})
        self.assertIn(result, {"other", "fundraiser"})

    @FAST
    @given(classify_inputs(), st.lists(st.sampled_from(OPEN_AUDIENCES), max_size=3),
           st.sampled_from(["localist", "highlanderlink", "engage"]))
    def test_open_audiences_neither_target_nor_exclude_students(self, kwargs, audiences, origin):
        """c7a6f36: an open/public audience leaves the call to the text, exactly as no audience does."""
        kwargs.pop("origin")
        self.assertEqual(classify_content_kind(origin, **{**kwargs, "audiences": []}),
                         classify_content_kind(origin, **{**kwargs, "audiences": audiences}))

    @FAST
    @given(classify_inputs())
    def test_classification_ignores_ascii_case(self, kwargs):
        """classify: every rule casefolds or matches IGNORECASE, so SHOUTED flyers classify the same."""
        origin = kwargs.pop("origin")
        upper = {**kwargs, **{key: kwargs[key].upper() for key in ("title", "description", "ocr_text")},
                 "audiences": [a.upper() for a in kwargs["audiences"]]}
        self.assertEqual(classify_content_kind(origin, **kwargs), classify_content_kind(origin, **upper))

    @FAST
    @example({"origin": "instagram", "title": "", "description": "bake sale", "tags": [],
              "audiences": [], "ocr_text": "", "assessed_kind": None})
    @given(classify_inputs())
    def test_classification_ignores_runs_of_spaces(self, kwargs):
        """classify: doubling a space inside a phrase should not change what the phrase means."""
        origin = kwargs.pop("origin")
        spaced = {**kwargs, **{key: kwargs[key].replace(" ", "  ") for key in ("title", "description", "ocr_text")}}
        self.assertEqual(classify_content_kind(origin, **kwargs), classify_content_kind(origin, **spaced))

    @FAST
    @given(classify_inputs(), st.sampled_from(classify._DEADLINE_TITLE_TERMS))
    def test_a_dated_cutoff_title_beats_program_application(self, kwargs, term):
        """285cee8: application checks run after the title cutoff, so 'Applications Due Friday' stays a deadline."""
        kwargs.update(origin="instagram", assessed_kind=None, title=f"{kwargs['title']} {term.title()} Friday")
        kwargs["description"] += " applications are now open for our 7-week summer program. apply now"
        origin = kwargs.pop("origin")
        self.assertIn(classify_content_kind(origin, **kwargs), {"student_deadline", "other", "fundraiser"})

    @FAST
    @given(phrases(TITLE_VOCAB, max_size=3),
           st.sampled_from(["Workshop", "Info Session", "Office Hours", "Mixer", "10 Year Anniversary",
                            "Lunch", "Panel", "Gala", "Tabling", "Watch Party", "Orientation"]),
           phrases(CLASSIFY_VOCAB))
    def test_an_occasion_noun_in_the_title_vetoes_program_application(self, title, occasion, text):
        """285cee8: 'Preparing for Internship Application Season' and '10 Year Anniversary' are events, not intakes."""
        full_title = f"{title} {occasion}"
        text += " applications are now open for our 7-week summer program. book your appointment 1:1"
        self.assertFalse(classify._is_program_application(full_title, f"{full_title} {text}"))
        result = classify_content_kind("instagram", title=full_title, description=text)
        self.assertNotEqual("student_application", result)

    ROLE_PHRASES = ([f"{a} {b}" for a in ("fundraising", "fundraiser", "donation", "donations")
                     for b in ("chair", "chairs", "co-chair", "coordinator", "director", "officer", "lead",
                               "manager", "committee", "position", "role", "intern")]
                    + [f"{c} {p} {f}" for c in ("vp", "vice president", "director", "head", "chair",
                                                 "coordinator", "officer")
                       for p in ("of", "for") for f in ("fundraising", "fundraiser")])
    FILLER = ["apply", "now", "join", "our", "board", "we are hiring", "positions open", "club",
              "applications", "e-board", "elections", "next week", "interested?"]

    @FAST
    @given(phrases(ROLE_PHRASES + FILLER, min_size=1))
    def test_recruiting_a_fundraising_officer_is_not_a_fundraiser(self, text):
        """classify: a board position named for fundraising ('VP of Fundraising') recruits an officer."""
        self.assertFalse(classify._mentions_fundraising(text))

    @FAST
    @given(phrases(["donate blood", "donating blood", "blood donation", "blood donations", "blood drive",
                    "join us", "save lives", "red cross", "hub 302"], min_size=1))
    def test_giving_blood_is_not_a_monetary_fundraiser(self, text):
        """classify: giving blood is participation in a drive, not a monetary fundraiser."""
        self.assertFalse(classify._mentions_fundraising(text))

    FOODS = ["pizza", "snacks", "boba", "tacos", "coffee", "refreshments", "lunch", "dinner", "drinks",
             "desserts", "ice cream", "kona ice", "poke bowls", "treats"]

    @FAST
    @given(st.sampled_from(FOODS), st.sampled_from(["", "join us! ", "Game night. ", "come by "]),
           st.sampled_from(["", " at the HUB", " and games", " for everyone"]))
    def test_a_free_food_offer_counts_and_its_negation_does_not(self, food, before, after):
        """classify.detect_free_food: an affirmative offer counts; 'no free X' is vetoed locally."""
        self.assertTrue(detect_free_food(f"{before}free {food}{after}"))
        self.assertFalse(detect_free_food(f"{before}no free {food}{after}"))
        # 'no pizza, but free tacos' still counts: offers are judged per clause.
        self.assertTrue(detect_free_food(f"{before}no free {food}, but free {food}{after}"))

    @FAST
    @given(st.lists(phrases(CLASSIFY_VOCAB + ["free", "boba", "provided", "admission", "$3"], max_size=5),
                    max_size=4))
    def test_free_food_never_joins_separate_fields(self, texts):
        """classify.detect_free_food: fields are judged separately ('free admission' + 'boba' is no offer)."""
        self.assertEqual(any(detect_free_food(text) for text in texts), detect_free_food(*texts))


# ======================================================= category_inference

_CONCEPT_ALIASES = [(category, aliases, weights)
                    for category, concepts in category_inference._CATEGORY_CONCEPTS.items()
                    for aliases, weights in concepts]
ALL_ALIASES = sorted({alias for _, aliases, _ in _CONCEPT_ALIASES for alias in aliases})
CATEGORY_FILLER = ["join", "us", "for", "our", "fall", "at", "the", "hub", "club", "community", "with",
                   "free", "food", "on", "friday", "and", "state-of-the-art", "recruitment", "recruiting"]
HOST_TYPES = [None, "", "unknown", *category_inference._HOST_TYPE_ACTIVITY]
# Single-word aliases that count in a caption (weight 1 there).
CAPTION_WORDS = sorted({alias for _, aliases, weights in _CONCEPT_ALIASES if weights[1]
                        for alias in aliases if " " not in alias})
STRONG_TITLE_WORDS = sorted({(category, alias) for category, aliases, weights in _CONCEPT_ALIASES
                             if weights[0] == category_inference._TITLE_WEIGHT
                             for alias in aliases if " " not in alias})
category_text = phrases(ALL_ALIASES + CATEGORY_FILLER, max_size=6)
CATEGORIES = set(category_inference._CATEGORY_CONCEPTS) | {category_inference.UNCATEGORIZED}


class CategoryInferenceProperties(unittest.TestCase):
    @FAST
    @given(category_text, category_text, st.sampled_from(HOST_TYPES))
    def test_category_is_known_and_ignores_case(self, title, description, host):
        """d3bd58a: inference lowercases its input, so the category never depends on letter case."""
        result = infer_category_from_text(title, description, host)
        self.assertIn(result, CATEGORIES)
        self.assertEqual(result, infer_category_from_text(title.upper(), description.upper(), host))

    @FAST
    @given(category_text, category_text, st.sampled_from(HOST_TYPES),
           st.lists(st.sampled_from(["  ", "\n", "\t", " \n "]), min_size=1, max_size=4))
    def test_category_ignores_whitespace_runs(self, title, description, host, spaces):
        """d3bd58a: whole-word matching joins multi-word aliases with \\s+, so line breaks and double spaces don't matter."""
        cycle = itertools.cycle(spaces)
        respace = lambda text: "".join(next(cycle) if ch == " " else ch for ch in text)  # noqa: E731
        self.assertEqual(infer_category_from_text(title, description, host),
                         infer_category_from_text(respace(title), respace(description), host))

    @FAST
    @given(category_text, category_text, st.sampled_from(HOST_TYPES[3:]))
    def test_host_type_only_breaks_ties_toward_its_own_activity(self, title, description, host):
        """category_inference: a host type counts like one caption mention; it can only pull toward its own activity."""
        base = infer_category_from_text(title, description)
        self.assertIn(infer_category_from_text(title, description, host),
                      {base, category_inference._HOST_TYPE_ACTIVITY[host]})

    @FAST
    @given(st.sampled_from(STRONG_TITLE_WORDS), st.sampled_from(HOST_TYPES[3:]))
    def test_host_type_never_outweighs_an_activity_the_title_names(self, named, host):
        """category_inference: 'never outweighs an activity the title names' (a volleyball club's career talk is career)."""
        category, word = named
        assume(category_inference._HOST_TYPE_ACTIVITY[host] != category)
        self.assertEqual(category, infer_category_from_text(word.title(), "", host))

    @FAST
    @given(st.sampled_from(CAPTION_WORDS), st.sampled_from(HOST_TYPES))
    def test_one_caption_mention_needs_confirmation(self, word, host):
        """category_inference._MIN_SCORE: one caption mention files nothing unless the host type agrees."""
        category = next(c for c, aliases, weights in _CONCEPT_ALIASES if word in aliases and weights[1])
        expected = category if category_inference._HOST_TYPE_ACTIVITY.get(host or "") == category else "other"
        self.assertEqual(expected, infer_category_from_text("", f"join us: {word}!", host))

    @FAST
    @given(category_text, category_text)
    def test_greek_recruitment_is_not_career(self, title, description):
        """10524f3: 'recruitment'/'recruiting' (rush, sorority recruitment) never adds career score."""
        career = category_inference._CATEGORY_PATTERNS["career"]
        base = category_inference._score(career, title.lower(), description.lower())
        self.assertEqual(base, category_inference._score(
            career, f"{title} recruitment recruiting".lower(), f"recruiting {description} recruitment".lower()))

    @FAST
    @given(st.sampled_from(ALL_ALIASES), st.sampled_from(HOST_TYPES[:3]))
    def test_hyphen_attached_aliases_never_match(self, alias, host):
        """sep26 audit: hyphenated forms such as 'state-of-the-art' never match an alias inside them."""
        self.assertEqual("other", infer_category_from_text(f"zz-{alias}-zz", f"zz-{alias}-zz", host))


# =============================================================== post archive

class MediaKeyProperties(unittest.TestCase):
    @FAST
    @given(st.from_regex(r"[0-9]{3,12}_[0-9]{3,12}_n", fullmatch=True),
           st.sampled_from(["jpg", "webp", "heic"]),
           st.lists(st.tuples(st.sampled_from(["oh", "oe", "_nc_gid", "stp", "_nc_ht"]),
                              st.text(alphabet=string.ascii_letters + string.digits, max_size=8)), max_size=4),
           st.sampled_from(["scontent.cdninstagram.com", "instagram.fsnc1-1.fna.fbcdn.net"]),
           st.sampled_from(["", "#x"]))
    def test_media_key_ignores_url_signatures(self, name, ext, query, host, fragment):
        """post_archive.media_key: a re-signed CDN URL must key to the same image so OCR costs nothing."""
        base = f"https://{host}/v/t51.2885-15/{name}.{ext}"
        signed = base + ("?" + "&".join(f"{k}={v}" for k, v in query) if query else "") + fragment
        self.assertEqual(name, post_archive.media_key(base))
        self.assertEqual(name, post_archive.media_key(signed))

    @FAST
    @given(json_values | st.text())
    def test_media_key_never_raises_on_a_string(self, value):
        """post_archive.media_key: any value yields a string key (callers fall back on empty)."""
        try:
            self.assertIsInstance(post_archive.media_key(value), str)
        except ValueError:
            # urlsplit rejects malformed IPv6 netlocs; normalize() catches ValueError.
            pass


class ArchiveTestCase(unittest.TestCase):
    """Per-example archive roots under one temporary directory."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.counter = itertools.count()

    def fresh(self, name="posts") -> Path:
        path = self.root / f"{name}{next(self.counter)}"
        path.mkdir()
        return path


def archive_record(handle, media_id, caption="Flyer", fetched_at="2026-09-02T12:00:00+00:00"):
    return {"media_id": media_id, "handle": handle, "caption": caption, "fetched_at": fetched_at,
            "posted_at": "2026-09-02T09:00:00+00:00", "media": []}


class WritePostProperties(ArchiveTestCase):
    @MEDIUM
    @given(st.lists(st.tuples(st.sampled_from(["Flyer", "Flyer (edited)", None, ""]), instants),
                    min_size=1, max_size=6))
    def test_first_seen_is_kept_and_only_real_changes_count(self, observations):
        """post_archive.write_post: first_seen_at never moves and fetched_at alone is never a change."""
        with patch.object(post_archive, "POSTS_DIR", self.fresh()):
            stored = None
            for index, (caption, fetched) in enumerate(observations):
                outcome = post_archive.write_post(archive_record("club", "700", caption, iso(fetched)))
                expected = "new" if index == 0 else ("unchanged" if caption == stored else "updated")
                self.assertEqual(expected, outcome)
                stored = caption
            saved = post_archive.read_json(post_archive.post_path("club", "700"))
        self.assertEqual(iso(observations[0][1]), saved["first_seen_at"])
        self.assertEqual(observations[-1][0], saved["caption"])


class IterLocalPostsProperties(ArchiveTestCase):
    @MEDIUM
    @given(st.dictionaries(dir_handles, st.sets(media_ids, max_size=3), max_size=4),
           st.sets(dir_handles, max_size=4))
    def test_roster_filter_is_exact_and_empty_means_nobody(self, layout, roster):
        """2cd83d6: an empty roster filters to no accounts; None reads all; a set reads exactly its handles."""
        posts_dir = self.fresh()
        with patch.object(post_archive, "POSTS_DIR", posts_dir):
            for handle, ids in layout.items():
                (posts_dir / handle).mkdir()
                for media_id in ids:
                    post_archive.write_post(archive_record(handle, media_id))
            everything = {(r["handle"], r["media_id"]) for r in post_archive.iter_local_posts()}
            filtered = {(r["handle"], r["media_id"]) for r in post_archive.iter_local_posts(roster)}
            self.assertEqual([], list(post_archive.iter_local_posts(set())))
            self.assertEqual([], list(post_archive.iter_local_posts([])))
        self.assertEqual({(h, m) for h, ids in layout.items() for m in ids}, everything)
        self.assertEqual({(h, m) for h, m in everything if h in roster}, filtered)

    @SLOW
    @given(st.dictionaries(dir_handles, st.sets(media_ids, min_size=1, max_size=2), min_size=1, max_size=3),
           st.one_of(st.just(set()), st.sets(dir_handles, max_size=3)))
    def test_extraction_reads_only_the_roster_it_was_given(self, layout, roster):
        """2cd83d6: extract_all(set()) must not widen into the whole archive (every off-roster post OCR'd and published)."""
        posts_dir = self.fresh()
        with patch.object(post_archive, "POSTS_DIR", posts_dir), \
             patch.object(extract_posts, "ensure_post_dirs"), \
             patch.object(extract_posts, "hydrate_local_posts", return_value=0), \
             patch.object(extract_posts, "process_post", return_value={"status": "cached"}) as process, \
             patch.object(extract_posts, "load_accounts", side_effect=AssertionError("roster was given")), \
             patch.object(extract_posts, "log"):
            for handle, ids in layout.items():
                for media_id in ids:
                    post_archive.write_post(archive_record(handle, media_id))
            processed, _ = extract_posts.extract_all(roster, archive=Mock())
        self.assertTrue(all(record["handle"] in roster for record, _ in processed))
        self.assertEqual(sum(len(ids) for h, ids in layout.items() if h in roster), process.call_count)

    @FAST
    @given(st.lists(st.fixed_dictionaries({"handle": st.one_of(st.none(), st.just(""), handles)}), max_size=4))
    def test_a_loaded_roster_is_never_none(self, accounts):
        """2cd83d6: _known_handles returns a set, possibly empty, when the roster loaded; None only on failure."""
        with patch.object(extract_posts, "load_accounts", return_value=accounts):
            known = extract_posts._known_handles()
        self.assertEqual({a["handle"] for a in accounts if a["handle"]}, known)
        with patch.object(extract_posts, "load_accounts", side_effect=RuntimeError("unreadable")), \
             patch.object(extract_posts, "log"):
            self.assertIsNone(extract_posts._known_handles())


class FakeMirror:
    """The `instagram_posts` reads hydrate_local_posts makes (as in test_scrape_posts.py)."""

    def __init__(self, rows):
        self.rows = sorted(rows, key=lambda row: str(row["media_id"]))
        self._page = []

    def __call__(self):
        return self

    def table(self, name):
        assert name == "instagram_posts", name
        return self

    def select(self, columns):
        self._selected = [c.strip() for c in columns.split(",")]
        return self

    def order(self, field):
        return self

    def range(self, start, end):
        self._page = self.rows[start:end + 1]
        return self

    def in_(self, field, values):
        wanted = {str(v) for v in values}
        self._page = [row for row in self.rows if str(row[field]) in wanted]
        return self

    def execute(self):
        page, self._page = self._page, []
        return SimpleNamespace(data=[{c: row.get(c) for c in self._selected} for row in page])


path_tokens = st.one_of(dir_handles, st.sampled_from(["..", ".", "../x", "a/b", "", " ", "x y", "ok.name"]))


class HydrateProperties(ArchiveTestCase):
    @SLOW
    @given(st.dictionaries(media_ids, st.tuples(dir_handles, st.sampled_from(["local", "local edit"])), max_size=3),
           st.dictionaries(media_ids, st.tuples(path_tokens, st.sampled_from(["mirror", "stale"])), max_size=4),
           st.integers(1, 3))
    def test_restore_fills_gaps_and_never_overwrites(self, local, mirrored, page):
        """41bc3c6: the mirror fills missing posts, never overwrites a local file, and refuses non-path tokens."""
        posts_dir = self.fresh()
        rows = [{"media_id": m, "handle": h, "first_seen_at": "2026-09-01T00:00:00+00:00",
                 "record": archive_record(h, m, caption)} for m, (h, caption) in mirrored.items()]
        with patch.object(post_archive, "POSTS_DIR", posts_dir), patch.object(post_archive, "RESTORE_PAGE", page):
            for media_id, (handle, caption) in local.items():
                post_archive.write_post(archive_record(handle, media_id, caption))
            with patch.dict(sys.modules, {"db": SimpleNamespace(client=FakeMirror(rows))}):
                restored = post_archive.hydrate_local_posts(archive=post_archive.ArchiveIndex())
            after = {r["media_id"]: r for r in post_archive.iter_local_posts()}
        valid = {m for m, (h, _) in mirrored.items() if m not in local and post_archive._path_token(h)}
        self.assertEqual(len(valid), restored)
        self.assertEqual(set(local) | valid, set(after))
        for media_id, (handle, caption) in local.items():
            self.assertEqual((handle, caption), (after[media_id]["handle"], after[media_id]["caption"]))
        for media_id in valid:
            self.assertEqual("2026-09-01T00:00:00+00:00", after[media_id]["first_seen_at"])
        # Nothing escaped the archive root.
        for path in posts_dir.rglob("*"):
            self.assertTrue(path.resolve().is_relative_to(posts_dir.resolve()))

    @FAST
    @given(json_values | st.text())
    def test_path_tokens_are_single_safe_components(self, value):
        """41bc3c6: mirrored identifiers become one plain path component or are refused outright."""
        token = post_archive._path_token(value)
        if token:
            self.assertEqual(Path(token).name, token)
            self.assertNotIn(token, {".", ".."})
            self.assertEqual(str(value).strip(), token)


# ================================================================ checkpoints

checkpoint_entries = st.fixed_dictionaries(
    {"activated_at": instants.map(iso)},
    optional={"scanned_through": instants.map(iso), "backfill": st.booleans(),
              "last_status": st.sampled_from(["complete", "incomplete"])})
checkpoint_maps = st.dictionaries(handles, checkpoint_entries, max_size=4)


class CheckpointMergeProperties(ArchiveTestCase):
    def checkpoint_file(self):
        return patch.object(scrape_posts, "POST_CHECKPOINTS_FILE", self.fresh("cp") / "post_checkpoints.json")

    @MEDIUM
    @given(st.lists(checkpoint_maps, max_size=4))
    def test_writes_merge_into_the_keyed_store(self, writes):
        """6e1112a: each write updates only its rows; the file is the union, last writer wins, legacy markers retired."""
        expected = {}
        with self.checkpoint_file():
            for write in writes:
                scrape_posts.write_local_checkpoints(copy.deepcopy(write))
                expected.update(copy.deepcopy(write))
                # Merging an empty write is the identity.
                before = scrape_posts.load_local_checkpoints()
                scrape_posts.write_local_checkpoints({})
                self.assertEqual(before, scrape_posts.load_local_checkpoints())
            saved = scrape_posts.load_local_checkpoints()
        for entry in expected.values():
            entry.pop("backfill", None)
        self.assertEqual(expected, saved)

    @MEDIUM
    @given(checkpoint_maps, checkpoint_maps, st.sets(handles, max_size=4))
    def test_resolving_a_subset_keeps_every_other_account(self, local, remote, wanted):
        """6e1112a: a pilot run (--handle x) resolves only x and leaves every other checkpoint in the file."""
        with self.checkpoint_file():
            scrape_posts.write_local_checkpoints(copy.deepcopy(local))
            remote_rows = {h: {"handle": h, **row} for h, row in remote.items()}
            with patch.object(scrape_posts, "_load_remote_checkpoints", return_value=copy.deepcopy(remote_rows)), \
                 patch.object(scrape_posts, "_claim_remote_activation", return_value={}):
                resolved = scrape_posts.resolve_checkpoints(sorted(wanted), NOW)
            saved = scrape_posts.load_local_checkpoints()
        self.assertEqual(set(wanted), set(resolved))
        self.assertEqual(set(local) | set(wanted), set(saved))
        for handle, entry in local.items():
            if handle not in wanted:
                self.assertEqual({k: v for k, v in entry.items() if k != "backfill"}, saved[handle])
        for handle in wanted:
            local_row, remote_row = local.get(handle, {}), remote.get(handle, {})
            # The durable activation wins, then the local one, then now.
            self.assertEqual(remote_row.get("activated_at") or local_row.get("activated_at") or iso(NOW),
                             resolved[handle]["activated_at"])
            # The resume point is never later than either side's progress.
            through = resolved[handle].get("scanned_through")
            if through is not None:
                for side in (local_row, remote_row):
                    if side.get("scanned_through") and (side is remote_row or remote_row.get(
                            "activated_at") in (None, local_row.get("activated_at"))):
                        self.assertLessEqual(through, side["scanned_through"])

    @MEDIUM
    @example(corrupt={"old": None}, write={"acm": {"activated_at": "2026-09-01T00:00:00+00:00"}})
    @given(st.dictionaries(handles, json_values.filter(lambda v: not isinstance(v, dict)), min_size=1, max_size=2),
           checkpoint_maps)
    def test_a_malformed_checkpoint_entry_is_treated_as_absent(self, corrupt, write):
        """6e1112a / load_local_checkpoints: a misshapen checkpoint cache is treated as empty, never fatal to a write."""
        with self.checkpoint_file():
            post_archive.write_json(scrape_posts.POST_CHECKPOINTS_FILE, {"accounts": corrupt})
            scrape_posts.write_local_checkpoints(copy.deepcopy(write))
            saved = scrape_posts.load_local_checkpoints()
        for handle, entry in write.items():
            self.assertEqual({k: v for k, v in entry.items() if k != "backfill"}, saved[handle])

    @FAST
    @given(checkpoint_entries, instants)
    def test_scan_boundaries_never_cross_activation(self, entry, now):
        """scrape_posts.scan_boundary / apify_posts.boundary: activation is absolute; overlap never re-admits history."""
        activation = post_archive.parse_instant(entry["activated_at"])
        self.assertGreaterEqual(scrape_posts.scan_boundary(entry, now), activation)
        self.assertGreaterEqual(apify.boundary(entry), activation)
        through = post_archive.parse_instant(entry.get("scanned_through"))
        self.assertLessEqual(apify.boundary(entry), max(activation, through or activation))


# ================================================================ cache_state

relative_files = st.dictionaries(
    st.lists(st.from_regex(r"[a-z0-9]{1,5}", fullmatch=True), min_size=1, max_size=3).map("/".join),
    st.binary(max_size=64), max_size=5)


def _no_prefix_conflicts(*maps):
    names = set().union(*maps)
    return not any(other.startswith(name + "/") for name in names for other in names)


class CacheStateProperties(ArchiveTestCase):
    def write_tree(self, root: Path, files: dict):
        for name, content in files.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_bytes(content)

    def read_tree(self, root: Path) -> dict:
        return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}

    @SLOW
    @given(relative_files, relative_files, st.binary(min_size=32, max_size=32))
    def test_restore_round_trips_and_merges_into_existing_state(self, saved, existing, key):
        """cache_state: decrypt(encrypt(d)) restores every file and keeps destination files the archive lacks."""
        assume(_no_prefix_conflicts(saved, existing))
        source, destination = self.fresh("src"), self.fresh("dst")
        self.write_tree(source, saved)
        self.write_tree(destination, existing)
        archive = self.fresh("enc") / "state.enc"
        cache_state.encrypt(source, archive, key)
        cache_state.decrypt(archive, destination, key)
        self.assertEqual({**existing, **saved}, self.read_tree(destination))

    @SLOW
    @given(relative_files, relative_files, st.binary(min_size=32, max_size=32),
           st.binary(min_size=32, max_size=32), st.integers(0, 10**6))
    def test_a_wrong_key_or_tampered_archive_changes_nothing(self, saved, existing, key, other, flip):
        """cache_state: authenticate the whole archive before touching saved state."""
        assume(key != other and _no_prefix_conflicts(saved, existing))
        source, destination = self.fresh("src"), self.fresh("dst")
        self.write_tree(source, saved)
        self.write_tree(destination, existing)
        archive = self.fresh("enc") / "state.enc"
        cache_state.encrypt(source, archive, key)
        with self.assertRaises(Exception):
            cache_state.decrypt(archive, destination, other)
        payload = bytearray(archive.read_bytes())
        payload[flip % len(payload)] ^= 1
        archive.write_bytes(bytes(payload))
        with self.assertRaises(Exception):
            cache_state.decrypt(archive, destination, key)
        self.assertEqual(existing, self.read_tree(destination))


# =================================================================== accounts

class AccountSourceProperties(ArchiveTestCase):
    @MEDIUM
    @given(st.lists(st.dictionaries(st.text(max_size=8), safe_json, max_size=4), max_size=5))
    def test_followed_account_cache_round_trips(self, accounts):
        """accounts: the followed-account cache returns exactly the accounts written to it."""
        path = self.fresh("acct") / "nested" / "followed_accounts.json"
        self.assertEqual([], account_sources.load_followed_accounts_cache(path))
        account_sources.write_followed_accounts_cache(path, accounts)
        self.assertEqual(accounts, account_sources.load_followed_accounts_cache(path))

    @FAST
    @given(st.sampled_from(sorted(account_sources.FOLLOWED_ACCOUNT_SOURCES | account_sources.CURATED_ACCOUNT_SOURCES)
                           + ["", "both", "Followed ", "instagram"]),
           st.sampled_from([str.lower, str.upper, str.title]))
    def test_account_source_names_are_case_insensitive_and_exclusive(self, name, case):
        """accounts: a source selects followed or curated accounts regardless of case, never both."""
        followed = account_sources.uses_followed_accounts(case(name))
        curated = account_sources.uses_curated_accounts(case(name))
        self.assertEqual(followed, account_sources.uses_followed_accounts(name))
        self.assertEqual(curated, account_sources.uses_curated_accounts(name))
        self.assertFalse(followed and curated)


# ============================================================ hpix / apify parsing

@st.composite
def hpix_rows(draw, caption_mode=None):
    """A valid hpix 1.2.25+ feed row (shape of test_hpix_posts.row)."""
    owner = draw(handles)
    owner_id = str(draw(st.integers(1, 10**12)))
    pk = str(draw(st.integers(1, 10**19)))
    taken = draw(st.integers(1_600_000_000, int(NOW.timestamp())))
    media_type = draw(st.sampled_from([1, 2, 8]))
    mode = caption_mode or draw(st.sampled_from(["text", "null_absent", "null_present", "empty_text"]))
    text = draw(st.text(max_size=30)) if mode == "text" else ""
    caption = {"text": text} if mode in ("text", "empty_text") else None

    def image(index):
        return {"image_versions2": {"candidates": [
            {"url": f"https://cdn.example/{pk}_{index}_n.jpg?oh=x", "width": 1080, "height": 1080}]}}

    node = {"id": f"{pk}_{owner_id}", "pk": pk, "code": draw(st.from_regex(r"[A-Za-z0-9_-]{5,11}", fullmatch=True)),
            "taken_at": taken, "user": {"username": owner, "pk": owner_id}, "media_type": media_type,
            "coauthor_producers": [], "caption": caption, **image(0)}
    if media_type == 8:
        node["carousel_media"] = [{"media_type": draw(st.sampled_from([1, 2])), **image(i)}
                                  for i in range(draw(st.integers(1, 4)))]
    meta = {"shortcode": node["code"], "owner_id": owner_id,
            "owner_username": draw(st.sampled_from([owner, owner.upper()])),
            "taken_at": datetime.fromtimestamp(taken, UTC).isoformat().replace("+00:00", ".000Z"),
            "is_video": media_type == 2}
    if mode == "text" or mode == "empty_text":
        meta["caption"] = text
    elif mode == "null_present":
        meta["caption"] = draw(st.sampled_from([None, ""]))
    return {"kind": "post", "input": owner, "data": node, "metadata": meta}


CAUGHT = (ValueError, TypeError, KeyError, AttributeError, OverflowError, OSError)


def mutate(row, data):
    """Replace or drop fields of a valid row with arbitrary JSON."""
    row = copy.deepcopy(row)
    for _ in range(data.draw(st.integers(1, 3))):
        target = row["data"] if data.draw(st.booleans()) else row["metadata"]
        key = data.draw(st.sampled_from(sorted(set(target) | {"caption", "carousel_media", "image_versions2"})))
        if data.draw(st.booleans()):
            target.pop(key, None)
        else:
            target[key] = data.draw(json_values)
    return row


class HpixContractProperties(unittest.TestCase):
    @FAST
    @given(hpix_rows())
    def test_valid_rows_map_onto_the_native_contract_and_normalize(self, row):
        """323ee92 / hpix_contract: a consistent row (including a captionless one) maps and archives losslessly."""
        item = hpix_contract.hpix_item(copy.deepcopy(row))
        self.assertEqual({**row["data"], "scraped_username": row["input"]}, item)
        handle = row["input"]
        record = apify.normalize(item, {handle: {"instagram_user_id": row["data"]["user"]["pk"]}}, NOW)
        self.assertEqual(row["data"]["pk"], record["media_id"])
        caption = row["data"]["caption"]
        self.assertEqual(caption["text"] if caption else None, record["caption"])
        self.assertEqual(len(row["data"].get("carousel_media") or [None]), len(record["media"]))
        if caption is None:
            self.assertEqual([], record["caption_mentions"])

    @FAST
    @given(hpix_rows(caption_mode="text"))
    def test_a_missing_metadata_caption_is_rejected_when_raw_data_has_one(self, row):
        """323ee92: only an explicit null raw caption excuses an absent metadata.caption."""
        del row["metadata"]["caption"]
        with self.assertRaisesRegex(ValueError, "metadata.caption"):
            hpix_contract.hpix_item(row)

    @FAST
    @given(hpix_rows(), st.data())
    def test_every_required_field_is_required(self, row, data):
        """hpix_contract: absence of a guaranteed field is an incomplete row, never an empty value."""
        side, fields = data.draw(st.sampled_from([("data", hpix_contract.RAW_FIELDS),
                                                  ("metadata", hpix_contract.META_FIELDS)]))
        field = data.draw(st.sampled_from(fields))
        del row[side][field]
        with self.assertRaises(ValueError):
            hpix_contract.hpix_item(row)

    @FAST
    @given(hpix_rows(), st.data())
    def test_malformed_rows_fail_with_errors_the_collector_catches(self, row, data):
        """apify_posts: prepare_hpix/collect catch only ValueError, TypeError, KeyError, AttributeError, OverflowError, OSError."""
        broken = mutate(row, data)
        accounts = {row["input"]: {"instagram_user_id": row["data"]["user"]["pk"]}}
        try:
            item = hpix_contract.hpix_item(broken)
            apify.identity(item, accounts, NOW)
            apify.normalize(item, accounts, NOW)
        except CAUGHT:
            pass

    @FAST
    @given(st.dictionaries(st.sampled_from(["inputUrl", "timestamp", "type", "displayUrl", "id", "shortCode",
                                            "ownerUsername", "ownerId", "caption", "childPosts",
                                            "coauthorProducers", "scraped_username", "taken_at", "pk", "user",
                                            "media_type", "code", "carousel_media", "image_url"]),
                           json_values, max_size=10))
    def test_arbitrary_items_fail_with_errors_the_collector_catches(self, item):
        """apify_posts.collect: official_item/identity/normalize on any JSON raise only caught exception types."""
        accounts = {"club": {"instagram_user_id": 42}}
        for parse in (lambda: apify.official_item(item), lambda: apify.identity(item, accounts, NOW),
                      lambda: apify.normalize(item, accounts, NOW)):
            try:
                parse()
            except CAUGHT:
                pass

    @FAST
    @given(st.integers(1, 10**25), st.integers(1, 10**12), json_values)
    def test_the_composite_string_id_beats_a_rounded_pk(self, media, owner, pk):
        """apify_posts.identity: the legacy actor rounded numeric pk; its composite string id takes precedence."""
        item = {"scraped_username": "club", "id": f"{media}_{owner}", "pk": pk, "taken_at": 1_700_000_000}
        self.assertEqual(str(media), apify.identity(item, {"club": {}}, NOW)[1])

    @FAST
    @given(st.one_of(st.integers(2**53, 2**80), st.floats(1, 2**60)))
    def test_unsafe_numeric_pks_are_rejected(self, pk):
        """apify_posts.identity: a float or >2**53 numeric pk cannot be trusted as a media ID."""
        with self.assertRaisesRegex(ValueError, "unsafe"):
            apify.identity({"scraped_username": "club", "pk": pk, "taken_at": 1_700_000_000}, {"club": {}}, NOW)


log_handles = st.from_regex(r"[A-Za-z0-9_.]{1,8}", fullmatch=True)


class CompletionLogProperties(unittest.TestCase):
    @FAST
    @given(st.lists(st.tuples(st.sampled_from(["finished", "failed", "capped", "under", "noise"]), log_handles,
                              st.integers(0, 5), st.integers(1, 5)), max_size=8))
    def test_hpix_completion_excludes_failed_and_capped_profiles(self, lines):
        """hpix_contract.completed_profiles: only finished, never failed or capped, lowercase handles."""
        text_lines = []
        for kind, handle, count, limit in lines:
            text_lines.append({
                "finished": f"2026-09-20 INFO  Crawler: [{handle}] Finished scraping posts",
                "failed": f"ERROR Failed to scrape profile {handle}. The account may be private or restricted",
                "capped": f"INFO [{handle}] Scraped {limit + count}/{limit} posts",
                "under": f"INFO [{handle}] Scraped {max(0, limit - 1)}/{limit} posts",
                "noise": f"DEBUG [{handle}] something else",
            }[kind])
        text = "\n".join(text_lines)
        done = hpix_contract.completed_profiles(text)
        lower = lambda kinds: {h.lower() for k, h, _, _ in lines if k in kinds}  # noqa: E731
        self.assertEqual(lower({"finished"}) - lower({"failed", "capped"}), done)

    @FAST
    @given(st.lists(st.tuples(st.integers(0, 3), st.text(alphabet=string.ascii_letters + string.digits + "_.", min_size=1,
                                                         max_size=34)), max_size=6))
    def test_apify_completion_needs_an_explicit_valid_acknowledgement(self, lines):
        """apify_posts.completed_profiles_from_log: only an explicit per-profile line, with a valid handle, counts."""
        templates = [
            "INFO  No more posts within the wanted time range, finishing https://www.instagram.com/{}",
            "INFO  NO RESULTS: zero public posts for https://www.instagram.com/{} within the given requirements",
            "INFO  [END-OF-RESULTS]: {} confirmed end of results at pos 12",
            "INFO  Scraped https://www.instagram.com/{} partially",
        ]
        text = "\n".join(templates[kind].format(handle) for kind, handle in lines)
        done = apify.completed_profiles_from_log(text)
        valid = {h.lower() for k, h in lines if k < 3 and len(h) <= 30 and h[0] != "."}
        self.assertEqual(valid, done)


class PlanningProperties(unittest.TestCase):
    @FAST
    @given(st.dictionaries(handles, instants, max_size=12), st.integers(1, 4))
    def test_jobs_partition_the_roster_by_hour(self, cutoffs, batch):
        """apify_posts._group_jobs: every handle in exactly one batch; nearby cutoffs only; cutoff precedes each boundary."""
        with patch.object(apify, "BATCH_SIZE", batch):
            jobs = apify._group_jobs(cutoffs)
        seen = [h for job in jobs for h in job["handles"]]
        self.assertEqual(sorted(cutoffs), sorted(seen))
        for job in jobs:
            self.assertLessEqual(len(job["handles"]), batch)
            hours = {cutoffs[h].replace(minute=0, second=0, microsecond=0) for h in job["handles"]}
            self.assertEqual(1, len(hours))
            cutoff = post_archive.parse_instant(job["cutoff"])
            self.assertTrue(all(cutoff < cutoffs[h] for h in job["handles"]))
            self.assertEqual({h: iso(cutoffs[h]) for h in job["handles"]}, job["boundaries"])

    @FAST
    @given(st.lists(st.integers(1, 120), min_size=1, max_size=8), st.integers(0, 50_000))
    def test_budget_allocation_never_exceeds_the_budget(self, sizes, extra):
        """apify_posts._allocate: every batch is funded at the minimum and the ceilings sum to the budget exactly."""
        jobs = [{"handles": [f"h{i}_{j}" for j in range(size)]} for i, size in enumerate(sizes)]
        cents = apify.MIN_BATCH_CENTS * len(jobs) + extra
        apify._allocate(jobs, cents)
        shares = [round(job["max_charge"] * 100) for job in jobs]
        self.assertEqual(cents, sum(shares))
        self.assertTrue(all(share >= apify.MIN_BATCH_CENTS for share in shares))
        with self.assertRaises(ValueError):
            apify._allocate([dict(job) for job in jobs], apify.MIN_BATCH_CENTS * len(jobs) - 1)


@st.composite
def priced_runs(draw):
    actor = draw(st.sampled_from([apify.HPIX_ACTOR_ID, apify.ACTOR_ID, "other-actor"]))
    price = lambda: draw(st.floats(0.0001, 0.01))  # noqa: E731
    events = {key: {"eventPriceUsd": price()} for key in (
        "post_scraped", "individual_post_scraped", "profile_scraped", "restricted_post_scraped",
        "apify-actor-start", "post", "post-details", "apify-default-dataset-item")}
    counts = {key: draw(st.integers(0, 300)) for key in draw(st.sets(st.sampled_from(sorted(events)), max_size=4))}
    run = {"actId": actor, "chargedEventCounts": counts,
           "pricingInfo": {"pricingPerEvent": {"actorChargeEvents": events}}}
    if draw(st.booleans()):
        run["options"] = {"maxTotalChargeUsd": draw(st.floats(0.01, 2))}
    return run


class ChargeLimitProperties(unittest.TestCase):
    @FAST
    @given(priced_runs(), st.floats(0.01, 2), st.integers(0, 500), st.integers(0, 500), st.booleans())
    def test_more_exported_rows_never_prove_more_coverage(self, run, max_charge, exported, more, details):
        """7a9eba6 / charge_limit_reason: a charge-limited verdict at n rows still holds at n+k rows."""
        before = apify.charge_limit_reason(run, max_charge, exported, details=details)
        after = apify.charge_limit_reason(run, max_charge, exported + more, details=details)
        if before is not None:
            self.assertIsNotNone(after)


# =========================================================== post_recheck

class RecheckClassifyProperties(unittest.TestCase):
    @FAST
    @given(st.lists(st.tuples(st.sampled_from(["AAA", "BBB", "CCC", "ZZZ"]),
                              st.sampled_from(["present", "deleted", "rate", "wrongkind"])), max_size=6),
           st.randoms(use_true_random=False))
    def test_presence_beats_deletion_in_any_row_order(self, spec, rng):
        """7a9eba6 / post_recheck.classify: only posts in the batch are judged, and a live row always wins."""
        rows = []
        for code, kind in spec:
            if kind == "present":
                rows.append({"kind": "post", "data": {"code": code}})
            elif kind == "wrongkind":
                rows.append({"kind": "profile", "data": {"code": code}})
            else:
                rows.append({"input": f"https://www.instagram.com/p/{code}/",
                             "error": "Deleted or restricted post" if kind == "deleted" else "Rate limited"})
        codes = {"AAA", "BBB", "CCC"}
        result = post_recheck.classify(rows, codes)
        shuffled = list(rows)
        rng.shuffle(shuffled)
        self.assertEqual(result, post_recheck.classify(shuffled, codes))
        self.assertLessEqual(set(result), codes)
        for code in result:
            present = any(c == code and k == "present" for c, k in spec)
            self.assertEqual("present" if present else "missing", result[code])


# ============================================================ following feed

@st.composite
def following_pages(draw):
    edges, expected = [], []
    for index in range(draw(st.integers(0, 8))):
        kind = draw(st.sampled_from(["media", "ad_media", "sponsored", "ad", "suggested", "explore", "end",
                                     "media_with_false_flags"]))
        item = {"pk": str(index), "code": f"C{index}"}
        if kind == "media":
            node = {"media": item}
            expected.append(item)
        elif kind == "media_with_false_flags":
            node = {"media": item, "ad": None, "suggested_users": [], "explore_story": {}}
            expected.append(item)
        elif kind == "ad_media":
            node = {"media": {**item, "ad_id": "1"}}
        elif kind == "sponsored":
            node = {"media": {**item, draw(st.sampled_from(["is_sponsored", "product_type"])): True}}
            node["media"]["product_type"] = "ad" if "product_type" in node["media"] else None
        else:
            key = {"ad": "ad", "suggested": "suggested_users", "explore": "explore_story",
                   "end": "end_of_feed_demarcator"}[kind]
            node = {key: {"x": 1}, "media": item} if draw(st.booleans()) else {key: {"x": 1}}
        edges.append({"node": node})
    more = draw(st.booleans())
    payload = {"data": {feed.CONNECTION: {"edges": edges, "page_info": {
        "has_next_page": more, "end_cursor": "cursor" if more else None}}}}
    return payload, expected


class FollowingFeedProperties(unittest.TestCase):
    @FAST
    @given(following_pages())
    def test_only_organic_media_is_collected_in_feed_order(self, generated):
        """following_feed.parse_page: ads, sponsored media and recommendations never enter the archive."""
        payload, expected = generated
        media, more, cursor = feed.parse_page(payload)
        self.assertEqual(expected, media)
        info = payload["data"][feed.CONNECTION]["page_info"]
        self.assertEqual((info["has_next_page"], info["end_cursor"]), (more, cursor))

    @FAST
    @given(st.lists(st.tuples(handles, st.integers(1, 10**9), instants), min_size=1, max_size=5, unique_by=lambda t: t[0]),
           st.randoms(use_true_random=False), st.text(max_size=8))
    def test_scope_key_ignores_roster_order(self, roster, rng, viewer):
        """following_feed.scope_key: the Following checkpoint scope is a set of (handle, id, activation)."""
        accounts = [{"handle": h, "instagram_user_id": uid} for h, uid, _ in roster]
        checkpoints = {h: {"activated_at": iso(at)} for h, _, at in roster}
        shuffled = list(accounts)
        rng.shuffle(shuffled)
        self.assertEqual(feed.scope_key(accounts, checkpoints, viewer),
                         feed.scope_key(shuffled, checkpoints, viewer))

    @FAST
    @given(st.lists(st.tuples(handles, st.one_of(st.none(), instants)), max_size=8, unique_by=lambda t: t[0]),
           st.integers(0, 10))
    def test_reconciliation_takes_the_oldest_attempts_first(self, roster, count):
        """following_feed.select_reconciliation: oldest attempt first, so one unreadable profile cannot starve the roster."""
        accounts = [{"handle": h} for h, _ in roster]
        checkpoints = {h: ({"last_scan_at": iso(at)} if at else {}) for h, at in roster}
        chosen = feed.select_reconciliation(accounts, checkpoints, count)
        self.assertEqual(min(count, len(accounts)), len(chosen))
        floor = datetime.min.replace(tzinfo=UTC)
        when = {h: at or floor for h, at in roster}
        rest = [a for a in accounts if a not in chosen]
        for picked in chosen:
            for other in rest:
                self.assertLessEqual(when[picked["handle"]], when[other["handle"]])

    @FAST
    @given(st.sampled_from([None, {"text": ""}, {"text": "Flyer @club and @other.club"}]),
           st.integers(1, 10**18), st.sampled_from([1, 2, 8]))
    def test_a_captionless_post_serializes_with_no_caption(self, caption, pk, media_type):
        """following_feed.serialize_media: a null caption is kept as None, never invented or mentioned."""
        slide = {"media_type": 1, "image_versions2": {"candidates": [{"url": f"https://cdn.example/{pk}_n.jpg"}]}}
        item = {"pk": pk, "code": f"C{pk}", "taken_at": 1_758_000_000, "media_type": media_type,
                "owner": {"pk": "42", "username": "Club"}, "caption": caption, **slide}
        if media_type == 8:
            item["carousel_media"] = [slide, slide]
        record = feed.serialize_media(item, "club", NOW)
        self.assertEqual(caption["text"] if caption else None, record["caption"])
        self.assertEqual(sorted({"club", "other.club"}) if caption and caption["text"] else [],
                         record["caption_mentions"])
        self.assertEqual(str(pk), record["media_id"])


# ============================================================== retention

class FakeRetentionClient:
    """retire_old_events + unused_event_flyers + Storage remove, over an in-memory bucket."""

    def __init__(self, unused, shown):
        self.unused = list(unused)
        self.shown = set(shown)
        self.removed, self.remove_calls, self.retired_calls, self.listings = [], [], 0, []
        self.storage = SimpleNamespace(from_=self._bucket)

    def rpc(self, name, params=None):
        if name == "retire_old_events":
            self.retired_calls += 1
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=0))
        assert name == "unused_event_flyers", name
        self.listings.append(params["max_rows"])
        rows = [{"name": n, "bytes": 1000} for n in self.unused[:params["max_rows"]]]
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=rows))

    def _bucket(self, bucket):
        assert bucket == "event-flyers", bucket

        def remove(names):
            self.remove_calls.append(list(names))
            self.removed.extend(names)
            self.unused = [n for n in self.unused if n not in names]
            return [{"name": n} for n in names]
        return SimpleNamespace(remove=remove)


class RetentionProperties(unittest.TestCase):
    @FAST
    @given(st.sets(st.from_regex(r"[a-z]{1,6}\.jpg", fullmatch=True), max_size=15),
           st.sets(st.from_regex(r"[a-z]{1,6}\.jpg", fullmatch=True), max_size=5),
           st.integers(0, 20), st.integers(1, 5), st.booleans())
    def test_retention_deletes_only_unused_flyers_within_budget(self, unused, shown, max_flyers, batch, dry_run):
        """c1147fb: only files unused_event_flyers lists are deleted, at most max_flyers per run, nothing on a dry run."""
        unused = sorted(unused - shown)
        fake = FakeRetentionClient(unused, shown)
        with patch.object(event_retention, "client", return_value=fake), \
             patch.object(event_retention, "BATCH_SIZE", batch):
            result = event_retention.main(dry_run=dry_run, max_flyers=max_flyers)
        self.assertFalse(set(fake.removed) & fake.shown)
        self.assertLessEqual(set(fake.removed), set(unused))
        self.assertLessEqual(len(fake.removed), max_flyers)
        self.assertTrue(all(len(call) <= batch for call in fake.remove_calls))
        if dry_run:
            self.assertEqual(([], 0), (fake.removed, fake.retired_calls))
        else:
            self.assertEqual(min(len(unused), max_flyers), len(fake.removed))
            self.assertEqual(len(fake.removed), result["removed_flyers"])


# ============================================================== flyer links

class FlyerLinkProperties(unittest.TestCase):
    @FAST
    @given(st.sampled_from(["https://jhvujxksuieozdwgcqth.supabase.co", "https://qyxloj.supabase.co/",
                            "http://127.0.0.1:54321", "https://example.supabase.co"]),
           handles, media_ids, st.from_regex(r"[0-9]{3,20}_[0-9]{3,20}_n", fullmatch=True))
    def test_flyer_links_name_this_projects_bucket_path(self, base, handle, media_id, key):
        """86b5e56 / c1147fb: a flyer link is built from SUPABASE_URL and names exactly the stored object path."""
        # A handle of only "._" has no storage directory; Instagram has none either.
        assume(any(ch.isalnum() for ch in handle))
        record = {"handle": handle, "media_id": media_id}
        with patch.object(db, "SUPABASE_URL", base):
            url = extract_posts.flyer_url(record, key)
        path = extract_posts._storage_object_path(record, key)
        self.assertIsNotNone(path)
        self.assertTrue(url.startswith(base.rstrip("/") + "/storage/v1/object/public/event-flyers/"))
        self.assertEqual(path, assessed_events._flyer_path(url))
        with patch.object(db, "SUPABASE_URL", None):
            self.assertIsNone(extract_posts.flyer_url(record, key))


# ===================================================== content assessment rules

QUOTE_ALPHABET = string.ascii_letters + string.digits
# Characters _grounded_quote treats as part of a token: symbols (S*), marks and "_%/-".
ATTACHED = "_%/-+$^~=|<>"


class GroundingProperties(unittest.TestCase):
    @FAST
    @given(st.text(max_size=60))
    def test_quoting_the_entire_field_is_always_grounded(self, field):
        """content_assessment: 'quote the entire field' is always accepted when the field has any word."""
        has_word = any(ch.isalnum() for ch in assessment._normalized(field))
        self.assertEqual(has_word, assessment._grounded_quote(field, field))

    @FAST
    @given(st.text(alphabet=QUOTE_ALPHABET + " ", min_size=1, max_size=20),
           st.text(max_size=20), st.text(max_size=20))
    def test_an_intact_quote_is_grounded_wherever_it_sits(self, quote, before, after):
        """content_assessment._grounded_quote: an intact, space-delimited substring is grounded."""
        assume(any(ch.isalnum() for ch in quote))
        self.assertTrue(assessment._grounded_quote(quote, f"{before} {quote.upper()} {after}"))

    @FAST
    @given(st.text(alphabet=QUOTE_ALPHABET, min_size=1, max_size=12), st.sampled_from(list(ATTACHED) + list("abc19")))
    def test_a_fragment_of_a_token_is_never_grounded(self, quote, attached):
        """content_assessment._grounded_quote: never a fragment such as `21` inside `21+`."""
        self.assertFalse(assessment._grounded_quote(quote, quote + attached))
        self.assertFalse(assessment._grounded_quote(quote, attached + quote))

    @FAST
    @given(st.dictionaries(st.text(max_size=5), safe_json, max_size=6), st.randoms(use_true_random=False))
    def test_fingerprint_ignores_key_order(self, source, rng):
        """content_assessment.fingerprint: a cached assessment is keyed by content, not dict insertion order."""
        items = list(source.items())
        rng.shuffle(items)
        self.assertEqual(assessment.fingerprint(source), assessment.fingerprint(dict(items)))


ASSESSMENT_SOURCE = {"texts": {"caption": "General meeting Friday 6 PM in HUB 302", "dates": "2026-09-25"}}


@st.composite
def assessment_results(draw):
    evidence = st.lists(st.fixed_dictionaries({"field": st.sampled_from(["caption", "dates", "missing"]),
                                               "quote": st.sampled_from(["General meeting", "HUB 302", "Friday",
                                                                         "2026-09-25", "Taco night", ""])}),
                        max_size=2)
    return {"kind": draw(st.sampled_from([*assessment.KINDS, "event"])),
            "date_role": draw(st.sampled_from([*assessment.DATE_ROLES, "when"])),
            "reason": draw(st.sampled_from(["Because", "", "  "])),
            "activity_evidence": draw(evidence | json_values),
            "date_evidence": draw(evidence | json_values),
            "use_source_occurrences": draw(st.sampled_from([False, True, 0, None])),
            "occurrences": draw(st.sampled_from([[], [{}], "x"])),
            "schedule": draw(st.sampled_from([None, {}, {"location": 1}, "weekly"]))}


class AssessmentValidationProperties(unittest.TestCase):
    @FAST
    @given(assessment_results())
    def test_validation_fails_only_with_value_error(self, result):
        """content_assessment.validate: a bad model answer is a ValueError (retried), never a crash."""
        try:
            assessment.validate(copy.deepcopy(result), ASSESSMENT_SOURCE)
        except ValueError:
            pass

    @FAST
    @given(st.sampled_from(["announcement", "uncertain", "application"]), st.sampled_from(["none"]))
    def test_nonpublic_kinds_need_no_occurrence_or_evidence(self, kind, role):
        """content_assessment: announcements, uncertain content and applications publish nothing and need no dates."""
        result = {"kind": kind, "date_role": role, "reason": "r", "activity_evidence": [], "date_evidence": [],
                  "use_source_occurrences": False, "occurrences": [], "schedule": None}
        self.assertEqual(result, assessment.validate(copy.deepcopy(result), ASSESSMENT_SOURCE))

    @FAST
    @given(st.sampled_from(["activity", "deadline"]))
    def test_publishable_kinds_require_an_occurrence(self, kind):
        """content_assessment: an activity or deadline without a supported occurrence is rejected."""
        role = {"activity": "occurrence", "deadline": "cutoff"}[kind]
        evidence = [{"field": "caption", "quote": "General meeting"}]
        result = {"kind": kind, "date_role": role, "reason": "r", "activity_evidence": evidence,
                  "date_evidence": [{"field": "caption", "quote": "Friday"}],
                  "use_source_occurrences": False, "occurrences": [], "schedule": None}
        with self.assertRaisesRegex(ValueError, "requires a supported occurrence"):
            assessment.validate(result, ASSESSMENT_SOURCE)


if __name__ == "__main__":
    unittest.main()
