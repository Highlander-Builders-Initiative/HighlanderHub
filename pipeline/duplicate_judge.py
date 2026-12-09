"""Decide the pairs the duplicate scorer cannot: one occasion, or two?

The scorer merges a pair its evidence makes certain and drops one it makes
impossible. Between the two the evidence is in the words: "Ride to The
Cheech" and "Group Trip to The Cheech Museum" are one outing; "Info Night"
from two clubs at six on rush week are two. A language model reads both
listings, captions included, and answers. It sees only what the public
listings show, as an admin would.

One call per pair, at temperature 0, and each answer is recorded by the
caller so no pair is asked twice. A pair the model cannot answer stays apart
and is asked again on the next run.
"""
from __future__ import annotations

import json
import logging
import os

import reconcile_events as rules
from event_dates import PACIFIC_TZ

log = logging.getLogger("pipeline.duplicate_judge")
# Each pair costs one call of the assessment's model: about 1,500 input
# tokens. A run that finds more than this many is unusual (a backlog after an
# outage); the rest wait for the next run.
MAX_CALLS = 60
CAPTION_CHARS = 1500

PROMPT = """You decide whether two listings on a university's student event calendar are the same occasion.
The calendar is built from Instagram posts by campus clubs and offices. The same occasion is often posted
more than once: by its host and a co-host, partner or campus office, as a line of a weekly or monthly schedule
post and in a post of its own, as a flyer and a later reminder or reel, with the title worded differently each
time. Those are the SAME occasion: a student needs one listing for it. In particular:
- A distinctively named occasion (a festival, a show, a homecoming, a conference, a named program) listed by
  several accounts on the same day is one occasion.
- Two listings of the same kind of activity in the same specific room at the same time are one occasion,
  whoever posted them.
- A schedule line, teaser or reminder often gives an approximate or outdated time, a theme or a nickname. A start
  an hour or less apart, or a date-only listing against a timed one on the same day, is no reason by itself to
  call them different.

They are DIFFERENT occasions, and both listings must stay, when any of these holds:
- Different hosts each hold their own event of a common kind (info night, game night, general meeting, guest
  speaker, tabling, study session) in different rooms or with no room given, and neither listing names or tags
  the other host as a partner.
- One is a part of the other, or a role in it: a volunteer shift or volunteer call and the event; one club's
  table or booth at a fair and the fair; one activity within a larger event (its check-in, opening ceremony, a
  workshop) and the whole event; a performer call time and the show.
- Deadlines for different things: different programs, positions or roles (a program's application and its
  director application), different scholarships, or different actions (adding a course and withdrawing).
- Different days that the captions do not explain as a correction, a reminder or a reschedule.

Read the titles, hosts, times, venues and captions. Answer with a short reason first.
"""

SCHEMA = {
    "type": "object",
    "properties": {
        "reason": {"type": "string"},
        "same_occasion": {"type": "boolean"},
    },
    "required": ["reason", "same_occasion"],
    "property_ordering": ["reason", "same_occasion"],
}


def _when(row: dict) -> str:
    start = rules._parse_instant(row.get("starts_at"))
    end = rules._parse_instant(row.get("ends_at"))
    if start is None:
        return "no date"
    local = start.astimezone(PACIFIC_TZ)
    if rules._untimed(row) or not rules._specific_slot(row):
        text = local.strftime("%A %B %-d, %Y (date only, no time given)")
    else:
        text = local.strftime("%A %B %-d, %Y %-I:%M %p")
    if end and end > start and not rules._untimed(row):
        text += " until " + end.astimezone(PACIFIC_TZ).strftime(
            "%-I:%M %p" if end.astimezone(PACIFIC_TZ).date() == local.date() else "%A %B %-d %-I:%M %p")
    return text


def describe(row: dict) -> dict:
    """What a reader of the calendar sees of one listing."""
    caption = str(row.get("description") or "").strip()
    return {
        "title": row.get("title"),
        "host": row.get("host"),
        "instagram_account": row.get("host_handle"),
        "kind": "deadline" if row.get("content_kind") == "student_deadline" else "event",
        "when": _when(row),
        "venue": row.get("location") or "",
        "one_line_of_a_schedule_post": rules._session_row(row),
        "caption": caption[:CAPTION_CHARS] + ("…" if len(caption) > CAPTION_CHARS else ""),
    }


def prompt(left: dict, right: dict) -> str:
    listings = {"listing_a": describe(left), "listing_b": describe(right)}
    return PROMPT + "\n" + json.dumps(listings, ensure_ascii=False, indent=1)


def _ask(text: str, usage: list | None):
    """One model call through the assessment's client: same model, billing and retries."""
    import content_assessment
    from config import GEMINI_API_KEY

    client = content_assessment._client(gemini_api=bool(GEMINI_API_KEY))
    if GEMINI_API_KEY:
        content_assessment._pace()
    response = client.models.generate_content(model=content_assessment.MODEL, contents=text, config={
        "response_mime_type": "application/json", "response_schema": SCHEMA,
        "temperature": content_assessment.TEMPERATURE})
    metadata = getattr(response, "usage_metadata", None)
    if usage is not None and metadata is not None:
        usage.append({key: getattr(metadata, key) or 0 for key in (
            "prompt_token_count", "cached_content_token_count", "candidates_token_count", "thoughts_token_count")})
    parsed = getattr(response, "parsed", None)
    if hasattr(parsed, "model_dump"):
        parsed = parsed.model_dump()
    if not isinstance(parsed, dict):
        parsed = json.loads(response.text)
    if not isinstance(parsed, dict) or not isinstance(parsed.get("same_occasion"), bool):
        raise ValueError(f"Judge answer is not a verdict: {parsed!r}")
    return parsed


def available() -> bool:
    """Whether this run may call the model: opted in (the scheduled workflow
    sets DUPLICATE_JUDGE=on), with credentials. Tests and local runs never
    call it by accident."""
    from config import GEMINI_API_KEY, GOOGLE_CLOUD_PROJECT
    return os.environ.get("DUPLICATE_JUDGE") == "on" and bool(
        GEMINI_API_KEY or GOOGLE_CLOUD_PROJECT or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"))


def judge(pairs: list[tuple[dict, dict]], *, usage: list | None = None,
          ask=None) -> dict[frozenset[str], tuple[bool, str]]:
    """Verdicts for as many pairs as this run may ask about: id pair -> (same, reason).

    A pair whose call fails is left out, to be asked again next run.
    """
    ask = ask or _ask
    verdicts = {}
    for left, right in pairs[:MAX_CALLS]:
        key = frozenset((left["id"], right["id"]))
        try:
            answer = ask(prompt(left, right), usage)
        except Exception:  # noqa: BLE001 - one failed call must not stop the others.
            log.exception("Duplicate judge failed on %s and %s; they stay apart until the next run",
                          left["id"], right["id"])
            continue
        verdicts[key] = (answer["same_occasion"], str(answer.get("reason") or "")[:500])
    if len(pairs) > MAX_CALLS:
        log.warning("Duplicate judge asked about %d of %d pairs; the rest wait for the next run",
                    MAX_CALLS, len(pairs))
    return verdicts
