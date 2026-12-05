"""Instagram post row policy after occurrence and identity resolution."""
from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta
from typing import Any, Iterable

from category_inference import infer_category_from_text
from classify import classify_content_kind, detect_free_food, title_offers_boba
from event_dates import midnight_end, normalize_timestamptz, was_stale_when_posted
from url_utils import normalize_http_url, normalize_rsvp_url

log = logging.getLogger("pipeline.instagram_rows")

EVENT_CATEGORIES = ("hangout", "get_involved", "career", "academic", "sports", "arts", "volunteering", "other")
_ANONYMIZED_HOST_HANDLES = frozenset({"highlander_opps"})
# A bare "link in bio" shares anything, including a stream to watch, so it
# is not a signup term by itself ("RSVP at the link in bio" still is).
_RSVP_TERMS = re.compile(
    r"\b(rsvp|registration|register|sign[-\s]?ups?|tickets?|reservations?|reserve your|"
    r"limited (?:spots|slots|seats))\b", re.I)
# "No registration required", "RSVP not needed": the requirement is named in
# order to waive it.
_RSVP_WAIVED_BEFORE = re.compile(
    r"\b(?:no|without|no\s+need\s+to|(?:do|does|did)\s*(?:not|n't|nt)\s+(?:need\s+to|have\s+to|require)"
    r"|not\s+required\s+to)\s+(?:(?:an?|any|prior|advance)\s+)?$", re.I)
_RSVP_WAIVED_AFTER = re.compile(
    r"\s*(?:(?:is|are)\s+)?(?:not\s+(?:required|needed|necessary|mandatory)|optional|unnecessary"
    r"|(?:appreciated|encouraged|recommended)\s*,?\s*but\s+not\s+required)\b", re.I)
_CAPTION_URL = re.compile(r"https?://[^\s<>\"')\]\u200b-\u200f\u2060\ufeff]+|\b(?:tinyurl\.com|bit\.ly|forms\.gle)/[\w-]+", re.I)
# A direct meeting link ("ucr.zoom.us/j/949...") is how to join, not a
# registration; a Zoom webinar's /webinar/register/ page still is one.
_MEETING_JOIN_URL = re.compile(r"https?://(?:[\w-]+\.)*zoom\.us/j/", re.I)
_SIGNUP_URL = re.compile(
    r"https?://(?:docs\.google\.com/forms/|forms\.gle/|(?:[\w-]+\.)?forms\.office\.com/|"
    r"(?:www\.)?(?:lu\.ma|eventbrite\.com|signupgenius\.com)/)|"
    r"/(?:rsvp|register|registration|signup|sign-up|tickets?)(?:[/?#]|$)", re.I)
# A separate fundraiser after a meeting does not turn the meeting into one.
_FOLLOWUP_FUNDRAISER = re.compile(
    r"(?:followed by (?:a |an |the )?[^.!?\n]*fundraiser[^.!?\n]*|"
    r"[^\n.!?]*\b(?:fundraiser|funraiser)\s+after[^\n.!?]*|\bTBD\s+fundraiser)", re.I)
# Gratitude addressed to people who already took part ("thank you for
# participating", "thanks to everyone who came") recaps an occasion.
_RECAP = re.compile(
    r"\bthank(?:s|\s+you)\b[^.!?\n]{0,40}?\b(?:for|who)\s+"
    r"(?:participating|coming|attending|joining|stopping\s+by|showing\s+up|being\s+there"
    r"|came|attended|joined|participated|stopped\s+by|showed\s+up)\b", re.I)


def _clean_tags(value: Any) -> list[str]:
    return [tag for item in value if (tag := str(item).strip())] if isinstance(value, list) else []


def _bool_or_default(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        value = value.strip().lower()
        if value in {"true", "1", "yes", "y"}:
            return True
        if value in {"false", "0", "no", "n"}:
            return False
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    return default


# A post's own listings: its single announcement, or each session of a post
# that lists several. Session suffixes never contain "_", so the owner prefix
# is still everything before the final "_" (see event_identity.event_key).
POST_EVENT_ID = re.compile(r"ig_(.+)_p(\d+)((?:-[0-9A-Za-z]+)*)")


def instagram_event_id(handle: str, media_id: str, session: str | None = None) -> str | None:
    """Identify a post's announcement independently of its event date.

    A post announcing one event is identified by the post alone. Each session of
    a post that lists several adds its own `session` key, so correcting, locking
    or deleting one session leaves its siblings' identities alone.
    Keep the owner prefix for repeat-ad reconciliation, including private hosts.
    Semantic duplicates are reconciled after publication, never by primary key.
    """
    if not media_id or not re.fullmatch(r"[0-9]+", str(media_id)):
        raise ValueError("Instagram publication requires a numeric post media_id")
    if session is not None and not re.fullmatch(r"[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*", session):
        raise ValueError(f"Invalid session key: {session!r}")
    if not handle:
        return None
    return f"ig_{handle}_p{media_id}" + (f"-{session}" if session else "")


def _requires_signup(text: str) -> bool:
    """True when some registration term in the text is not explicitly waived."""
    text = text.replace("’", "'")
    return any(
        not _RSVP_WAIVED_BEFORE.search(text[max(0, match.start() - 40):match.start()])
        and not _RSVP_WAIVED_AFTER.match(text, match.end())
        for match in _RSVP_TERMS.finditer(text)
    )


def _caption_rsvp_url(caption: str) -> str | None:
    for candidate in _CAPTION_URL.findall(caption):
        normalized = normalize_rsvp_url(candidate.rstrip(".,;:!?\"'"))
        if normalized:
            return normalized
    return None


def build_instagram_row(
    raw: dict, occurrence: dict, *, identity_handle: str, host_handle: str,
    account_meta: dict, text: str, image_url: str | None, qr_urls: Iterable,
    scraped_at: str, assessed_kind: str | None, session: str | None = None,
    policy_text: str | None = None,
    classification_text: str | None = None,
    category_text: str | None = None,
    image_is_video: bool = False,
) -> dict | None:
    """Apply date, host privacy, classification and RSVP rules to an assessed post.

    image_is_video marks image_url as a video's cover frame (a reel) rather
    than a still image; reconciliation never lets one replace a flyer."""
    title = str(occurrence.get("title") or "").strip()
    starts_at = normalize_timestamptz(occurrence.get("starts_at"))
    if not title or not starts_at:
        return None
    ends_at = midnight_end(text, starts_at, normalize_timestamptz(occurrence.get("ends_at")))
    if ends_at and datetime.fromisoformat(ends_at) <= datetime.fromisoformat(starts_at):
        ends_at = None
    if was_stale_when_posted(raw, starts_at, ends_at):
        log.info("instagram %s: skipping event already stale when media was posted (%s)",
                 raw.get("media_id") or raw.get("id"), starts_at)
        return None
    # The stale grace tolerates late reminders and date-only ends. A post
    # thanking participants for an occasion that had already ended by the
    # time it was published is a recap, whatever date it prints.
    if _RECAP.search(text) and was_stale_when_posted(raw, starts_at, ends_at, grace=timedelta(0)):
        log.info("instagram %s: skipping recap of an event that ended before it was posted (%s)",
                 raw.get("media_id") or raw.get("id"), starts_at)
        return None

    event_id = instagram_event_id(identity_handle, raw.get("media_id"), session)
    if not event_id:
        return None
    description = str(occurrence.get("description") or "")
    tags = _clean_tags(occurrence.get("tags"))
    policy = policy_text if policy_text is not None else f"{description}\n{text}"
    # Fundraising terms come from the title and caption, scoped to the session
    # when supplied, never flyer fine print (see classify_content_kind). A
    # sibling session of a
    # multi-session post drops a fundraiser held after it; a post announcing
    # 'our fundraiser after class' is that fundraiser.
    followup = session is not None and not re.search(r"fundrais|\bsale\b|\bsell", title, re.I)
    strip = (lambda value: _FOLLOWUP_FUNDRAISER.sub("", value)) if followup else (lambda value: value)
    classification_description = classification_text if classification_text is not None else description
    content_kind = classify_content_kind("instagram", title=title, description=strip(classification_description),
                                         tags=tags, ocr_text=strip(policy), assessed_kind=assessed_kind)

    destinations = {url for value in qr_urls if (url := normalize_rsvp_url(value))}
    rsvp_url = (
        (next(iter(destinations)) if len(destinations) == 1 else None)
        or normalize_rsvp_url(occurrence.get("rsvp_url"), text)
        or _caption_rsvp_url(policy if policy_text is not None else str(raw.get("caption") or ""))
    )
    if raw.get("handle") in _ANONYMIZED_HOST_HANDLES or host_handle in _ANONYMIZED_HOST_HANDLES:
        host, host_handle = "", None
    else:
        host = account_meta.get("label") or host_handle
    category = occurrence.get("category")
    if not isinstance(category, str) or category not in EVENT_CATEGORIES:
        category = infer_category_from_text(title, policy if category_text is None else category_text,
                                            host_type=account_meta.get("category"))

    return {
        "id": event_id, "title": title[:200], "description": description,
        "starts_at": starts_at, "ends_at": ends_at, "all_day": occurrence.get("all_day"),
        "location": str(occurrence.get("location") or "").strip(),
        "host": host, "host_handle": host_handle, "category": category,
        "content_kind": content_kind, "tags": tags, "source": "instagram",
        "source_url": normalize_http_url(raw.get("permalink")),
        "image_url": normalize_http_url(image_url),
        # True or null, never false: a false would rewrite every listing once.
        "image_is_video": True if image_is_video and normalize_http_url(image_url) else None,
        "has_free_food": detect_free_food(policy, title) or title_offers_boba(title, policy),
        "rsvp_required": bool(rsvp_url and _SIGNUP_URL.search(rsvp_url) and not _MEETING_JOIN_URL.match(rsvp_url))
                         or _bool_or_default(occurrence.get("rsvp_required"), False)
                         or _requires_signup(policy),
        "rsvp_url": rsvp_url, "scraped_at": scraped_at,
    }
