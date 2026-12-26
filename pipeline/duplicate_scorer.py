"""Score how likely two listings are one occasion, and decide the sure ones.

reconcile_events merges only corroborated repeats. Every other same-day pair
of upcoming listings is scored here by a small logistic model over the
evidence the rules already compute. A pair scored at or above merge_at
merges; one below dismiss_below, or one that cannot be a single occasion at
all (comparable), stays apart. Deadlines and events have thresholds of their
own. Both thresholds come from held-out labels,
the admin's own decisions among them, and neither crosses a single one.
The pairs between them go to the admin queue.

main() is a report: how the shipped model scores every admin decision, so a
drift away from the admin's judgment shows in the run log.
"""
from __future__ import annotations

import json
import logging
import math
import re
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path
from typing import NamedTuple

import flyer_hash
import reconcile_events as rules
from event_dates import PACIFIC_TZ

log = logging.getLogger("pipeline.duplicate_scorer")
MODEL_FILE = Path(__file__).with_name("duplicate_scorer_model.json")
# As likely one occasion as not: an admin decision on the other side of it
# is worth a line in the report.
LIKELY = 0.5

# Words that mark a listing as one part of a larger occasion, or one role
# in it: the volunteers' shift, a club's table, the directors' application.
_PART_WORDS = {word: role for role, words in {
    "volunteer": "volunteer volunteers volunteering shift shifts",
    "table": "tabling booth",
    "ride": "ride rides carpool",
    "tailgate": "tailgate", "rehearsal": "rehearsal",
    "director": "director directors", "crew": "crew", "audition": "audition auditions",
    "performer": "performer performers", "giveaway": "giveaway giveaways",
    "checkin": "check checkin",
}.items() for word in words.split()}
# What a deadline asks a student to do. Two lines naming different actions
# are two deadlines, however alike the rest reads.
_DEADLINE_ACTIONS = {word: action for action, words in {
    "add": "add", "drop": "drop", "withdraw": "withdraw withdrawal",
    "register": "register registration", "waive": "waiver waivers",
}.items() for word in words.split()}
# Title words for opposite parts of one program. A team's abbreviation counts:
# "WBB" and "MBB" are the women's and the men's basketball teams.
_OPPOSITES = tuple({word: part for part, words in parts.items() for word in words.split()} for parts in (
    {"women": "women womens wbb wsoc wvb", "men": "men mens mbb msoc mvb"},
    {"morning": "morning", "afternoon": "afternoon", "evening": "evening"},
))
_SHIFT = re.compile(r"\bshift\s*#?\s*(\d+)\b", re.I)
# Posts of one event can print its doors and its start, up to an hour apart.
_ONE_START = timedelta(hours=1)
# A gathering to see a game or show on a screen, by either common name.
_WATCH_PARTY = re.compile(r"\b(?:watch|viewing)[\s-]+part(?:y|ies)\b", re.I)
_CAMPUS = frozenset("ucr uc riverside university california highlander highlanders".split())
# A word in more hosts' names than this names a kind of club ("lab",
# "academic"), not one club.
_HOST_WORD_ACCOUNTS = 2


def _title_words(row: dict) -> set[str]:
    return {word for word in re.findall(r"[a-z0-9]+", rules._title_text(str(row.get("title") or "")))
            if len(word) > 1} - rules._TITLE_NOISE


def _host_words(row: dict) -> set[str]:
    return rules._own_name_words(row) - _CAMPUS - rules._GENERIC_WORDS


def word_accounts(rows: list[dict]) -> dict:
    """How many accounts use each title word, and each word of a host's name.

    A word many accounts put in a title ("meeting", "guest", "night") names a
    format; a word few do ("Diwali", "Coro") names an occasion. Likewise a
    word in many hosts' names ("lab", "business", "student") names a kind of
    club, not one club. Counted from the listings themselves, so no stoplist
    needs keeping.
    """
    titles: dict[str, set[str]] = {}
    hosts: dict[str, set[str]] = {}
    texts: dict[str, set[str]] = {}
    for row in rows:
        account = rules._account(row) or str(row.get("id"))
        titles.setdefault(account, set()).update(_title_words(row))
        hosts.setdefault(account, set()).update(_host_words(row))
        texts.setdefault(account, set()).update(_text_words(row.get("title")), _text_words(row.get("description")))
    return {"accounts": len(titles),
            "words": dict(Counter(word for words in titles.values() for word in words)),
            "hosts": dict(Counter(word for words in hosts.values() for word in words)),
            "text": dict(Counter(word for words in texts.values() for word in words))}


def _text_words(text) -> list[str]:
    return [word for word in re.findall(r"[a-z0-9]+", str(text or "").casefold())
            if len(word) > 2 and not word.isdigit()]


def _weighted(text, corpus: dict) -> dict[str, float]:
    """Each word of a title or caption, weighted by how few accounts write it
    anywhere (TF-IDF): "join" and "free" weigh little, "ofrenda" a lot."""
    return {word: count * _text_rarity(word, corpus) for word, count in Counter(_text_words(text)).items()}


def _text_rarity(word: str, corpus: dict) -> float:
    return math.log((corpus["accounts"] + 1) / (corpus["text"].get(word, 0) + 1))


def _cosine(a: dict[str, float], b: dict[str, float]) -> float:
    norm = math.sqrt(sum(x * x for x in a.values()) * sum(x * x for x in b.values()))
    return sum(weight * b.get(word, 0.0) for word, weight in a.items()) / norm if norm else 0.0


def _rarity(word: str, corpus: dict) -> float:
    return math.log((corpus["accounts"] + 1) / (corpus["words"].get(word, 0) + 1))


def _grams(words: set[str], size: int = 3) -> set[str]:
    return {word[i:i + size] for word in words for i in range(max(1, len(word) - size + 1))}


def _shingles(text: str) -> set[str]:
    words = re.findall(r"[a-z0-9]+", str(text or "").casefold())
    return {" ".join(words[i:i + 3]) for i in range(len(words) - 2)}


def _local(row: dict) -> datetime | None:
    start = rules._parse_instant(row.get("starts_at"))
    return start.astimezone(PACIFIC_TZ) if start else None


FEATURES = (
    "same_account", "same_start", "near_start", "far_start", "one_untimed", "both_untimed",
    "ends_conflict", "place_same", "place_conflict", "shared_venue", "same_signup",
    "title_rare_shared", "title_rare_jaccard", "title_subset", "title_spelling",
    "caption_overlap", "title_in_caption", "credited", "names_other_host",
    "held_at", "one_session", "both_session", "deadline",
    "same_title", "title_rare_unshared", "title_rare_extra", "both_own_named", "at_shared_occasion",
    "slot_venue_word", "account_start_word", "cross_far_start", "untimed_word",
    "cross_slot", "cross_slot_venue", "account_slot_line", "cross_generic", "account_start_unrelated",
    "caption_similarity", "title_similarity", "caption_rarest_shared", "title_in_other_caption",
    "same_flyer",
)


def features(left: dict, right: dict, corpus: dict) -> dict[str, float]:
    """The evidence for and against one occasion, each between 0 and 1."""
    same_account = rules._same_account(left, right)
    caption_text = [_weighted(row.get("description"), corpus) for row in (left, right)]
    title_text = [_weighted(row.get("title"), corpus) for row in (left, right)]
    starts = [rules._parse_instant(row.get("starts_at")) for row in (left, right)]
    untimed = [rules._untimed(row) or not rules._specific_slot(row) for row in (left, right)]
    timed = not any(untimed)
    gap = abs((starts[0] - starts[1]).total_seconds()) / 60 if all(starts) else 0.0
    # Date-only listings (every deadline) "start" at midnight of their day,
    # which comparable() already requires: only a clock time is evidence.
    same_start = timed and starts[0] == starts[1]
    ends = {rules._parse_instant(row.get("ends_at")) for row in (left, right)} - {None}
    place = rules._same_place(left, right)
    # Two unrelated webinars are both "on Zoom"; that names no shared venue.
    if place == "same" and rules._place_words(left) | rules._place_words(right) <= {"virtual"}:
        place = "missing"

    own = rules._own_name_words(left) | rules._own_name_words(right)
    words = [_title_words(row) - own for row in (left, right)]
    shared, either = words[0] & words[1], words[0] | words[1]
    rare_shared = sum(_rarity(word, corpus) for word in shared)
    rare_either = sum(_rarity(word, corpus) for word in either)
    distinct = [{word for word in group if _rarity(word, corpus) >= 2.0} for group in words]
    subset = bool(distinct[0] and distinct[1] and (distinct[0] <= distinct[1] or distinct[1] <= distinct[0]))
    # Spelling: one title written inside the other ("Cutie Hack" and "Cutie
    # Hack 2026", host names included), or the words they do not share spelled
    # alike ("SWANACon" and "SWANA Con"). Shared boilerplate is not spelling:
    # "Ron Brown Scholarship Deadline" and "Hagan Scholarship Deadline" share
    # only that. From one account a short title inside a longer one is its
    # teaser ("Game Night" and "Rush LSU: Game Night"); across accounts it
    # counts only as far as the short title names something, since "Info
    # Night" sits inside every club's "Rush ...: Info Night".
    full = [_title_words(row) for row in (left, right)]
    grams = [_grams(group - (full[0] & full[1])) for group in full]
    if all(full) and (full[0] <= full[1] or full[1] <= full[0]):
        inner = min(full, key=len)
        spelling = 1.0 if same_account else min(sum(_rarity(word, corpus) for word in inner) / 12, 1.0)
    else:
        spelling = len(grams[0] & grams[1]) / min(len(grams[0]), len(grams[1])) if all(grams) else 0.0

    captions = [_shingles(row.get("description")) for row in (left, right)]
    overlap = (len(captions[0] & captions[1]) / min(len(captions[0]), len(captions[1]))
               if min(len(captions[0]), len(captions[1])) >= 15 else 0.0)
    signup = rules._rsvp_identity(left.get("rsvp_url"))
    # A title names the other host by a word of that host's own name that is
    # not the poster's own ("LIBRE Lab" names itself, not "SCDN Lab") and
    # that few hosts' names use ("business" fits a dozen clubs, "SWE" one).
    names_other = not same_account and any(
        corpus.get("hosts", {}).get(word, 0) <= _HOST_WORD_ACCOUNTS
        for row, other in ((left, right), (right, left))
        for word in (_host_words(other) - rules._own_name_words(row)) & _title_words(row))
    held_at = any(rules._held_at(row, rules._slot_title_words(other)) and bool(rules._slot_title_words(other))
                  for row, other in ((left, right), (right, left)))
    sessions = [rules._session_row(row) for row in (left, right)]
    rare = min(rare_shared / 12, 1.0)
    # Distinctive words each title has that the other lacks: "add a course"
    # and "withdraw from a course" share a deadline's wording, not its action.
    extra = [sum(_rarity(word, corpus) for word in group - shared) for group in words]
    # "GCAP Tabling" and "Turning Point USA Tabling": each club put its own
    # name on its own table.
    own_named = [bool((rules._own_name_words(row) - _CAMPUS - rules._GENERIC_WORDS) & _title_words(row))
                 for row in (left, right)]
    # "Flower Bouquets at SWANA Heritage Night": what the titles share is
    # where this listing happens, and it names something of its own first.
    # Across accounts the poster's own name counts ("KDSAP at Involvement
    # Fair" is the club's table at another host's fair); from one account it
    # does not ("Hidden IEats at Hoji Tea Room" is its own social, at a venue).
    at_shared = any(
        bool(shared & _title_words({"title": title[match.end():]}))
        and bool(_title_words({"title": title[:match.start()]}) - shared - (own if same_account else set()))
        for title in (rules._title_text(str(row.get("title") or "")) for row in (left, right))
        for match in re.finditer(r"\s(?:at|@)\s", title))
    cross_slot = not same_account and timed and same_start and len(ends) <= 1
    # One account's schedule line and its own post at the same clock time
    # ("Introduction & Periodic Table Bingo" and "First General Meeting"):
    # a club holds one event at a time.
    account_slot_line = same_account and timed and gap <= 15 and sessions[0] != sessions[1]
    # Across accounts, titles that share only words many clubs use for a
    # format ("Info Night", "Game Night") name no one occasion.
    cross_generic = not same_account and bool(shared) and max(_rarity(word, corpus) for word in shared) < 3.0
    return {
        "same_account": float(same_account),
        "same_start": float(same_start),
        "near_start": float(timed and not same_start and gap <= 60),
        "far_start": float(timed and gap > 60),
        "one_untimed": float(untimed[0] != untimed[1]),
        "both_untimed": float(all(untimed)),
        "ends_conflict": float(timed and len(ends) > 1),
        "place_same": float(place == "same"),
        "place_conflict": float(place == "conflicting"),
        "shared_venue": float(rules._shared_venue(left, right)),
        "same_signup": float(bool(signup) and signup == rules._rsvp_identity(right.get("rsvp_url"))),
        "title_rare_shared": rare,
        "title_rare_jaccard": rare_shared / rare_either if rare_either else 0.0,
        "title_subset": float(subset),
        "title_spelling": spelling,
        "caption_overlap": overlap,
        "title_in_caption": float(rules._title_phrase_in_description(left, right)
                                  or rules._title_phrase_in_description(right, left)),
        "credited": float(rules._credits(left, right) or rules._credits(right, left)),
        "names_other_host": float(names_other),
        "held_at": float(held_at),
        "one_session": float(sessions[0] != sessions[1]),
        "both_session": float(all(sessions)),
        "deadline": float(left.get("content_kind") == "student_deadline"),
        "same_title": float(bool(words[0]) and words[0] == words[1]),
        "title_rare_unshared": min(min(extra) / 12, 1.0),
        "title_rare_extra": min(max(extra) / 12, 1.0),
        "both_own_named": float(not same_account and all(own_named)),
        "at_shared_occasion": float(at_shared),
        # Evidence that only counts together.
        "slot_venue_word": float(same_start and place == "same") * rare,
        "account_start_word": float(same_account and same_start) * rare,
        "cross_far_start": float(not same_account and timed and gap > 60),
        "untimed_word": float(untimed[0] != untimed[1]) * rare,
        "cross_slot": float(cross_slot),
        "cross_slot_venue": float(cross_slot and place == "same"),
        "account_slot_line": float(account_slot_line),
        "cross_generic": float(cross_generic),
        "account_start_unrelated": float(same_account and same_start and not shared),
        # How alike the wording is, weighted by rarity: two captions about one
        # occasion share its rare words even when every title differs.
        "caption_similarity": _cosine(caption_text[0], caption_text[1]),
        "title_similarity": _cosine(title_text[0], title_text[1]),
        "caption_rarest_shared": max((_text_rarity(word, corpus) for word in set(caption_text[0]) & set(caption_text[1])),
                                     default=0.0) / math.log(corpus["accounts"] + 1),
        "title_in_other_caption": (_cosine(title_text[0], caption_text[1]) + _cosine(title_text[1], caption_text[0])) / 2,
        # The same flyer image (corpus["flyers"]: image_url -> hash, when known).
        "same_flyer": float(flyer_hash.same_flyer(*(corpus.get("flyers", {}).get(row.get("image_url"))
                                                    for row in (left, right)))),
    }


def _roles(row: dict) -> set[str]:
    return {_PART_WORDS[word] for word in _title_words(row) if word in _PART_WORDS}


def _actions(row: dict) -> set[str]:
    words = re.findall(r"[a-z]+", rules._title_text(str(row.get("title") or "")))
    return {_DEADLINE_ACTIONS[word] for word in words if word in _DEADLINE_ACTIONS}


def _spans_day(row: dict) -> bool:
    """A listing of a whole day or more: a date, or a span of days."""
    start, end = rules._parse_instant(row.get("starts_at")), rules._parse_instant(row.get("ends_at"))
    return rules._untimed(row) or not rules._specific_slot(row) or bool(
        start and end and (end - start).total_seconds() >= 86400)


def _hours_apart(left: dict, right: dict) -> bool:
    """Two starts too far apart to be one event's doors and its show. A date
    or a span of days gives no hour to compare."""
    starts = [rules._parse_instant(row.get("starts_at")) for row in (left, right)]
    return bool(all(starts) and not _spans_day(left) and not _spans_day(right)
                and abs(starts[0] - starts[1]) > _ONE_START)


def _opposite_parts(left: dict, right: dict) -> bool:
    """Titles that name opposite parts: the women's game and the men's, the
    morning session and the afternoon's, "Shift 1" and "Shift 2".

    A part only one title names opposes nothing at one start: "UCR vs. CBU"
    is short for either game. Hours apart it does, or that repost of the 2 PM
    game would join the 6 PM "Men's Basketball" too, and both into one."""
    words = [_title_words(row) for row in (left, right)]
    named = [[{parts[word] for word in group if word in parts} for group in words] for parts in _OPPOSITES]
    named.append([{int(number) for number in _SHIFT.findall(str(row.get("title") or ""))} for row in (left, right)])
    if _hours_apart(left, right):
        return any(a != b for a, b in named)
    return any(a and b and not a & b for a, b in named)


def _hosts_disagree_on_time(left: dict, right: dict) -> bool:
    """Two accounts' events hours apart: the women's game and the men's that
    evening, each "UCR vs. CBU" on its own team's account. One account may
    differ from itself, since a club reposts its schedule with corrected times."""
    accounts = [rules._account(row) for row in (left, right)]
    return all(accounts) and accounts[0] != accounts[1] and _hours_apart(left, right)


def parts_of_one_occasion(left: dict, right: dict) -> bool:
    """Two listings that are different parts of one occasion, or different
    calls of one program: never one listing, however alike they read.

    - One role and another, or a role and the whole: "Potluck" and "Potluck
      Volunteers", "ACM Spark" and "ACM Spark Director" applications, a club's
      table and the fair it sits at. A club's own schedule line ("MAKING
      STRIDES") names what the club does there, so its volunteering post is
      the same outing.
    - Deadlines for different actions: adding a course and withdrawing.
    - One club's own activity at another host's occasion: "KDSAP at
      Involvement Fair" and "Fall Involvement Fair".
    - A watch party and the game it shows, at two venues. The party names the
      teams and shares the tip-off, so the pair scores as a duplicate.
      "Watch" alone proves nothing: "Watch UCR Basketball" promotes the game.
    - Opposite parts of one program: the women's game and the men's.
    - A post naming a whole day or days, and one timed session its account's
      schedule lists then ("RoseHack '27" and "RoseHack '27 Opening
      Ceremony").
    """
    if _opposite_parts(left, right):
        return True
    same_account = rules._same_account(left, right)
    roles = [_roles(row) for row in (left, right)]
    if roles[0] != roles[1]:
        plain = [row for row, role in zip((left, right), roles) if not role]
        if not (same_account and len(plain) == 1 and rules._session_row(plain[0])
                and plain[0].get("content_kind") != "student_deadline"):
            return True
    actions = [_actions(row) for row in (left, right)]
    if actions[0] and actions[1] and actions[0] != actions[1]:
        return True
    if not same_account and any(rules._slot_title_words(other) and rules._held_at(row, rules._slot_title_words(other))
                                for row, other in ((left, right), (right, left))):
        return True
    watch_party = [bool(_WATCH_PARTY.search(str(row.get("title") or ""))) for row in (left, right)]
    if watch_party[0] != watch_party[1] and rules._same_place(left, right) == "conflicting":
        return True
    if same_account:
        for whole, session in ((left, right), (right, left)):
            own = rules._own_name_words(whole)
            inner, outer = _title_words(whole) - own, _title_words(session) - own
            if (rules._session_row(session) and not rules._session_row(whole) and _spans_day(whole)
                    and not _spans_day(session) and bool(inner) and inner < outer):
                return True
    return False


def comparable(left: dict, right: dict) -> bool:
    """Whether a pair could be one occasion at all: one kind, one local day,
    not two sessions of one post, and titles that name no other occurrence.

    A meeting or schedule-day number only one title carries ("First Member
    Meeting" and "GM#1") rules nothing out, as in the rules' own
    _unnumbered_repeat: admins have called such pairs duplicates."""
    days = [_local(row) for row in (left, right)]
    return bool(all(days) and days[0].date() == days[1].date()
                and left.get("content_kind") == right.get("content_kind")
                and left.get("id") != right.get("id")
                and not rules._sibling_sessions(left, right)
                and not rules._contradicting_titles(left, right, numbered_once=True)
                and not parts_of_one_occasion(left, right))


class Scorer:
    def __init__(self, model: dict | None = None):
        self.model = model or json.loads(MODEL_FILE.read_text())
        self.merge_at, self.dismiss_below = self.model["merge_at"], self.model["dismiss_below"]

    def score(self, left: dict, right: dict, corpus: dict) -> float:
        """The probability that two comparable listings are one occasion."""
        if not comparable(left, right):
            return 0.0
        values = features(left, right, corpus)
        total = self.model["bias"] + sum(self.model["weights"][name] * values[name] for name in FEATURES)
        return 1 / (1 + math.exp(-max(-30.0, min(30.0, total))))

    def verdict(self, score: float, kind: str | None = None) -> str:
        """Merge, review or dismiss. Deadlines and events each have their own
        thresholds: a deadline's title is mostly boilerplate, so its scores
        spread differently."""
        limits = self.model.get("by_kind", {}).get(kind or "student_event", {})
        merge_at, dismiss_below = limits.get("merge_at", self.merge_at), limits.get("dismiss_below", self.dismiss_below)
        return "merge" if score >= merge_at else "dismiss" if score < dismiss_below else "review"

    def judge(self, left: dict, right: dict, corpus: dict) -> tuple[float, str]:
        """A comparable pair's score and what to do with it. Two hosts' events
        hours apart are never merged unasked, however alike they read: a
        doubleheader looks just like one event whose hosts print two times."""
        score = self.score(left, right, corpus)
        verdict = self.verdict(score, left.get("content_kind"))
        return score, "review" if verdict == "merge" and _hosts_disagree_on_time(left, right) else verdict


def _label(row: dict) -> str:
    return f"{row.get('id')} {row.get('title')!r} (@{row.get('host_handle')})"


class Decisions(NamedTuple):
    """What the scorer makes of the upcoming same-day pairs the rules left apart.

    merge and ask hold (score, left, right); apart holds the pairs it keeps
    apart without asking: scored below dismiss_below, or not comparable.
    """
    merge: list[tuple[float, dict, dict]]
    ask: list[tuple[float, dict, dict]]
    apart: set[frozenset[str]]

    def decided(self) -> set[frozenset[str]]:
        return self.apart | {frozenset((a["id"], b["id"])) for _, a, b in [*self.merge, *self.ask]}


def decide(rows: list[dict], *, now: datetime, reviews: rules.Reviews = rules.Reviews(),
           scorer: Scorer | None = None, corpus: dict | None = None, flyers: dict | None = None) -> Decisions:
    """Score every upcoming same-day pair of one kind that no rule merges and
    no admin decided. Pure: the caller acts on the result."""
    scorer = scorer or Scorer()
    # Word rarity needs the whole feed: among a handful of listings every
    # word looks equally rare.
    corpus = corpus or word_accounts(rows)
    if flyers is not None:
        corpus = {**corpus, "flyers": flyers}
    by_day: dict[tuple, list[dict]] = {}
    for row in rows:
        start = rules._parse_instant(row.get("starts_at"))
        # A listing an admin merged away joins its kept listing regardless.
        if (start and (rules._parse_instant(row.get("ends_at")) or start) >= now
                and not reviews.kept(row["id"])):
            by_day.setdefault((row.get("content_kind"), _local(row).date()), []).append(row)
    merge, ask, apart = [], [], set()
    for group in by_day.values():
        group.sort(key=lambda row: row["id"])
        for i, left in enumerate(group):
            for right in group[i + 1:]:
                if reviews.judged_distinct([left, right]) or rules.same_event(left, right):
                    continue
                if not comparable(left, right):
                    apart.add(frozenset((left["id"], right["id"])))
                    continue
                score, verdict = scorer.judge(left, right, corpus)
                if verdict == "merge":
                    merge.append((score, left, right))
                elif verdict == "review":
                    ask.append((score, left, right))
                else:
                    apart.add(frozenset((left["id"], right["id"])))
    order = lambda item: (-item[0], item[1]["id"], item[2]["id"])  # noqa: E731
    return Decisions(sorted(merge, key=order), sorted(ask, key=order), apart)


def admin_agreement(reviews: list[dict], corpus: dict, *, scorer: Scorer | None = None) -> dict:
    """How the model scores every decision an admin made, on the listings as
    the admin saw them. Pure: returns what main() logs."""
    scorer = scorer or Scorer()
    agreement: dict[str, Counter] = {"duplicate": Counter(), "different": Counter()}
    scores: dict[str, list[float]] = {"duplicate": [], "different": []}
    disagreements, leaning, ruled_out = [], [], []
    for review in reviews:
        left, right = review.get("event_snapshot"), review.get("other_snapshot")
        if review["status"] not in agreement or not isinstance(left, dict) or not isinstance(right, dict):
            continue
        # A pair that is not comparable is kept apart. A duplicate among them
        # is one the scorer could never have merged.
        if not comparable(left, right):
            agreement[review["status"]]["not comparable"] += 1
            if review["status"] == "duplicate":
                ruled_out.append((left, right))
            continue
        score, verdict = scorer.judge(left, right, corpus)
        agreement[review["status"]][verdict] += 1
        scores[review["status"]].append(score)
        if (review["status"], verdict) in {("duplicate", "dismiss"), ("different", "merge")}:
            disagreements.append((review["status"], score, left, right))
        # Short of contradicting the admin, the scorer can still sit on the
        # wrong side of even odds: these are its hardest pairs.
        elif (score >= LIKELY) != (review["status"] == "duplicate"):
            leaning.append((review["status"], score, left, right))
    leaning.sort(key=lambda item: (item[0], item[1] if item[0] == "duplicate" else -item[1]))
    return {"agreement": {status: dict(counts) for status, counts in agreement.items()},
            "scores": {status: sorted(values, reverse=True) for status, values in scores.items()},
            "disagreements": disagreements, "leaning": leaning, "ruled_out": ruled_out}


def main() -> None:
    """Log how the model scores every admin decision. Never raises."""
    try:
        from db import get_decided_duplicate_reviews
        report = admin_agreement(get_decided_duplicate_reviews(), word_accounts(rules._reconciliation_rows()))
    except Exception:  # noqa: BLE001 - a report must not fail the run.
        log.exception("Duplicate scorer report failed; nothing was changed")
        return
    for status, score, left, right in report["disagreements"]:
        log.warning("Duplicate scorer contradicts admin decision %r (%.3f): %s and %s",
                    status, score, _label(left), _label(right))
    for status, score, left, right in report["leaning"]:
        log.info("Duplicate scorer leans against admin decision %r (%.3f): %s and %s",
                 status, score, _label(left), _label(right))
    for left, right in report["ruled_out"]:
        log.warning("Duplicate scorer cannot compare admin decision 'duplicate': %s and %s",
                    _label(left), _label(right))
    for status, counts in report["agreement"].items():
        log.info("Duplicate scorer on %d admin %r decisions: merge %d, undecided %d, keep apart %d, not comparable %d",
                 sum(counts.values()), status, counts.get("merge", 0), counts.get("review", 0),
                 counts.get("dismiss", 0), counts.get("not comparable", 0))
        # Every score, so another threshold can be judged from the logs.
        log.info("Duplicate scorer scores for admin %r decisions: %s", status,
                 " ".join(f"{score:.3f}" for score in report["scores"][status]) or "none")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    main()
