"""Assess imported sources and reconcile their published event projections.

Instagram posts use this boundary. Raw OCR/extraction caches are retained as
source material; versioned assessments and publication ownership live in
source_assessments. Backfills never fetch media, run OCR, or send notifications.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Iterable, NamedTuple

from postgrest.exceptions import APIError

import content_assessment as semantic
from config import DATA_DIR, load_account_meta
from event_identity import dedupe_event_rows
from instagram_rows import POST_EVENT_ID, build_instagram_row, instagram_event_id

if TYPE_CHECKING:
    from reconcile_events import Reviews

log = logging.getLogger("pipeline.assessed_events")
CACHE_DIR = DATA_DIR / "assessments"
# A failed call is retried next run and assessment moves on; this many in a row
# means the model is down or the quota is spent, so stop spending calls.
MAX_CONSECUTIVE_FAILURES = 3
# More sessions than this in one post is a season schedule, not a week's plans.
MAX_SESSIONS = 10
# reconcile_source_assessments is one transaction. Statement timeout 57014
# aborts it, and the upserts/deletes converge if the same payload is sent again.
RPC_ATTEMPTS = 3
RPC_RETRY_SECONDS = 2
# Saved as the assessment of a post whose extraction failed: no model ran.
EXTRACTION_FAILED = {"status": "error", "error": "Post extraction failed"}


class AssessmentResult(NamedTuple):
    """Assessment payload plus invocation provenance that is never persisted."""

    payload: dict
    produced_live: bool


class UpdateResult(NamedTuple):
    update: dict | None
    produced_live: bool


def _cache_path(source_key: str) -> Path:
    return CACHE_DIR / f"{hashlib.sha256(source_key.encode()).hexdigest()}.json"


def _save_assessment(payload: dict) -> dict:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    path = _cache_path(payload["source"]["source_key"])
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2))
    temporary.replace(path)
    return payload


def assessment_source(payload: dict) -> dict:
    """Apply attributed visual OCR corrections without changing the raw source."""
    source = payload["source"]
    corrections = payload.get("ocr_corrections") if payload.get("method") == "reviewed" else None
    return {**source, "texts": {**source["texts"], **corrections}} if corrections else source


def record_review(source: dict, result: dict, *, reviewer: str,
                  ocr_corrections: dict[str, str] | None = None) -> dict:
    """Record an explicit source review without pretending a model ran.

    Reviewed decisions still validate, and expire when source text changes or a
    refresh is explicitly requested. Visual corrections retain the original
    OCR and bind to its fingerprint, so another machine can replay the review
    without replacing its extraction cache or making another model call.
    """
    if not reviewer.strip():
        raise ValueError("Review requires attribution")
    if ocr_corrections and any(not _SLIDE_FIELD.fullmatch(field) or field not in source["texts"]
                               or not isinstance(text, str) or not text.strip()
                               for field, text in ocr_corrections.items()):
        raise ValueError("Visual corrections require existing slide OCR fields and nonempty text")
    payload = {"version": semantic.VERSION, "method": "reviewed", "reviewer": reviewer,
                            "source_hash": semantic.fingerprint(source), "source": source,
                            "assessed_at": datetime.now(timezone.utc).isoformat(), "status": "complete"}
    if ocr_corrections:
        payload["ocr_corrections"] = dict(ocr_corrections)
    payload["result"] = semantic.validate(result, assessment_source(payload))
    return _save_assessment(payload)


# Filter values per request: about 50 characters each keeps the URL small.
REGISTRY_FILTER_CHUNK = 100
# Slim index of every Instagram assessment (~350 B/row vs ~6.5 KB/row full):
# lets publication read full JSONB payloads only for rows that are not already
# settled by the local cache or status flags, instead of downloading ~65 MB of
# full archive assessments every run.
REGISTRY_SUMMARY_SELECT = (
    "source_key,event_ids,known_event_ids,"
    "status:assessment->>status,"
    "source_hash:assessment->>source_hash,"
    "assessed_at:assessment->>assessed_at,"
    "deleted:assessment->>deleted,"
    "retryable:assessment->>retryable,"
    "method:assessment->>method,"
    "last_complete_at:last_complete_assessment->>assessed_at"
)
# When status == 'complete' (or last_complete_assessment is null), omitting
# last_complete_assessment avoids downloading a second copy of the same JSONB.
REGISTRY_WITHOUT_LAST_COMPLETE_SELECT = (
    "source_key,origin,assessment,event_ids,known_event_ids,updated_at"
)


def _read_local_assessment(source_key: str) -> dict | None:
    path = _cache_path(source_key)
    if not path.exists():
        return None
    try:
        loaded = json.loads(path.read_text())
    except (ValueError, OSError):
        return None
    return loaded if isinstance(loaded, dict) else None


def _bool_text(value: object) -> str | None:
    if value is True:
        return "true"
    if value is False:
        return "false"
    return None


def _local_assessment_is_past(local: dict, now: str) -> bool:
    result = local.get("result") or {}
    dates = result.get("occurrences") or []
    if result.get("schedule"):
        dates = [{"starts_at": result["schedule"].get("last_day")}]
    return bool(dates) and all(_event_relevance(row, now) is False for row in dates)


def _local_matches_unchanged_decision(local: dict, source: dict, summary: dict) -> bool:
    """Whether `local` proves an unchanged negative/refused decision in the DB."""
    if summary.get("event_ids") or summary.get("known_event_ids"):
        return False
    local_at = local.get("assessed_at")
    db_at = summary.get("assessed_at")
    if not isinstance(local_at, str) or not local_at or local_at != db_at:
        return False
    db_complete_at = summary.get("last_complete_at")
    if db_complete_at not in (None, "", db_at):
        return False
    if (local.get("status") != summary.get("status")
            or local.get("method") != summary.get("method")
            or _bool_text(local.get("retryable")) != summary.get("retryable")):
        return False
    digest = semantic.fingerprint(source)
    if local.get("source_hash") != digest or summary.get("source_hash") != digest:
        return False
    if local.get("status") == "complete":
        result = local.get("result")
        return isinstance(result, dict) and not result.get("occurrences") and not result.get("schedule")
    return local.get("status") == "error" and local.get("retryable") is False


def _load_registry_summary() -> dict[str, dict]:
    from db import client
    summaries: dict[str, dict] = {}
    for offset in range(0, 1_000_000, 1000):
        rows = (
            client()
            .table("source_assessments")
            .select(REGISTRY_SUMMARY_SELECT)
            .eq("origin", "instagram")
            .order("source_key")
            .range(offset, offset + 999)
            .execute()
            .data
            or []
        )
        summaries.update((row["source_key"], row) for row in rows)
        if len(rows) < 1000:
            return summaries
    raise RuntimeError("Source assessment pagination exceeded its safety limit")


def _load_registry_for_posts(processed: list[tuple[dict, dict]], now: str) -> dict[str, dict]:
    """Load only the full assessment rows that `processed` actually needs.

    Stage 1 fetches a small metadata index for every Instagram assessment so
    `supporters` and withdrawn-source checks stay exact across the whole table.
    Stage 2 fetches full payloads only for rows that cannot be resolved
    identically from Stage 1 metadata and the local assessment cache.
    """
    if not processed:
        return {}
    from db import client

    summaries = _load_registry_summary()
    records: dict[str, dict] = {}
    for key, summary in summaries.items():
        row: dict = {
            "source_key": key,
            "event_ids": summary.get("event_ids") or [],
            "known_event_ids": summary.get("known_event_ids") or [],
        }
        if summary.get("deleted") == "true":
            row["assessment"] = {"deleted": True}
        records[key] = row

    need_without_last_complete: set[str] = set()
    need_full: set[str] = set()

    def mark_needed(key: str, summary: dict) -> None:
        db_at = summary.get("assessed_at")
        db_complete_at = summary.get("last_complete_at")
        if db_complete_at is None or (summary.get("status") == "complete" and db_at and db_complete_at == db_at):
            need_without_last_complete.add(key)
        else:
            need_full.add(key)

    for record, cached in processed:
        media_id = record.get("media_id")
        key = f"instagram:post:{media_id}"
        summary = summaries.get(key)
        if summary is None:
            continue
        event_ids = summary.get("event_ids") or []
        known_ids = summary.get("known_event_ids") or []
        if any(not _own_listing(eid, media_id) for eid in (*event_ids, *known_ids)):
            mark_needed(key, summary)
            continue
        if summary.get("deleted") == "true":
            continue
        if cached.get("status") != "ok":
            continue
        source = post_source(record, cached)
        if not any(source["texts"].values()):
            continue
        local = _read_local_assessment(key)
        if local is None:
            mark_needed(key, summary)
            continue
        local_at = local.get("assessed_at") or ""
        latest_db_at = max(summary.get("assessed_at") or "", summary.get("last_complete_at") or "")
        if local_at and local_at >= latest_db_at and _local_assessment_is_past(local, now):
            continue
        if _local_matches_unchanged_decision(local, source, summary):
            records[key]["assessment"] = local
            if local.get("status") == "complete":
                records[key]["last_complete_assessment"] = local
            continue
        mark_needed(key, summary)

    log.info("Assessment registry: %d indexed, %d read in full",
             len(summaries), len(need_without_last_complete) + len(need_full))
    for keys_to_fetch, columns in (
        (sorted(need_without_last_complete), REGISTRY_WITHOUT_LAST_COMPLETE_SELECT),
        (sorted(need_full), "*"),
    ):
        for start in range(0, len(keys_to_fetch), REGISTRY_FILTER_CHUNK):
            chunk = keys_to_fetch[start:start + REGISTRY_FILTER_CHUNK]
            rows = (
                client()
                .table("source_assessments")
                .select(columns)
                .eq("origin", "instagram")
                .in_("source_key", chunk)
                .execute()
                .data
                or []
            )
            for row in rows:
                if columns == REGISTRY_WITHOUT_LAST_COMPLETE_SELECT:
                    summary = summaries.get(row["source_key"]) or {}
                    row["last_complete_assessment"] = (
                        None if summary.get("last_complete_at") is None else row.get("assessment")
                    )
                records[row["source_key"]] = row
    return records


def load_registry(*, keys: Iterable[str] | None = None,
                  event_ids: Iterable[str] | None = None,
                  known_event_ids: Iterable[str] | None = None,
                  processed: list[tuple[dict, dict]] | None = None,
                  now: str | None = None) -> dict[str, dict]:
    """Instagram source assessments: all of them, or only those a filter names.

    A full read is about 65 MB raw (~7.5 MB gzipped) and grows with every post,
    so callers that need a few sources pass the source keys or event IDs they
    care about, and publication passes `(processed, now)` to run a slim index
    scan plus targeted full-row reads. A filtered read returns every source
    named by key or owning one of the event IDs, in `event_ids` or in
    `known_event_ids` respectively.
    """
    if processed is not None:
        return _load_registry_for_posts(processed, now or datetime.now(timezone.utc).isoformat())
    from db import client
    records = {}
    if keys is not None or event_ids is not None or known_event_ids is not None:
        for column, values in (("source_key", keys), ("event_ids", event_ids),
                               ("known_event_ids", known_event_ids)):
            values = sorted(set(values or ()))
            for start in range(0, len(values), REGISTRY_FILTER_CHUNK):
                chunk = values[start:start + REGISTRY_FILTER_CHUNK]
                query = client().table("source_assessments").select("*").eq("origin", "instagram")
                query = query.in_(column, chunk) if column == "source_key" else query.overlaps(column, chunk)
                records.update((row["source_key"], row) for row in query.execute().data or [])
        return records
    for offset in range(0, 1_000_000, 1000):
        rows = client().table("source_assessments").select("*").eq("origin", "instagram").order("source_key").range(offset, offset + 999).execute().data or []
        records.update((row["source_key"], row) for row in rows)
        if len(rows) < 1000:
            return records
    raise RuntimeError("Source assessment pagination exceeded its safety limit")


def _assessment_candidates(source: dict, prior: dict | None) -> list[dict]:
    path = _cache_path(source["source_key"])
    candidates = [prior or {}]
    if path.exists():
        try:
            candidates.insert(0, json.loads(path.read_text()))
        except (ValueError, OSError):
            pass
    # A stale local file must not replace a newer correction in the registry.
    return sorted((item for item in candidates if isinstance(item, dict)),
                  key=lambda item: item.get("assessed_at") or "", reverse=True)


def cached_assessment(source: dict, prior: dict | None = None, stats: dict | None = None,
                      *, refresh: bool = False, persist: bool = True) -> AssessmentResult:
    """Reuse source-matched decisions until an explicit refresh or text change.

    Version and model are provenance only while automatic policy invalidation
    is paused. Do not revalidate old decisions under new rules here: a small
    validator change must not silently trigger a paid archive-wide rerun.
    Newly generated/reviewed decisions still pass semantic validation.
    The returned flag describes this invocation, separate from the saved payload.
    """
    key = source["source_key"]
    digest = semantic.fingerprint(source)
    for cached in [] if refresh else _assessment_candidates(source, prior):
        if cached.get("source_hash") != digest:
            continue
        if cached.get("status") == "complete" and isinstance(cached.get("result"), dict):
            if stats is not None:
                stats["assessment_cache_hits"] = stats.get("assessment_cache_hits", 0) + 1
            return AssessmentResult(cached, produced_live=False)
        # A refused answer is a decision about this exact text, not an outage.
        # Keep it until the text changes or a refresh is explicitly requested.
        if cached.get("status") == "error" and cached.get("retryable") is False:
            if stats is not None:
                stats["rejections_skipped"] = stats.get("rejections_skipped", 0) + 1
            return AssessmentResult(cached, produced_live=False)
    payload = {"version": semantic.VERSION, "model": semantic.MODEL, "source_hash": digest,
               "source": source, "assessed_at": datetime.now(timezone.utc).isoformat()}
    if stats is not None:
        stats["model_calls"] = stats.get("model_calls", 0) + 1
    try:
        payload.update(status="complete", result=semantic.assess(source))
    except semantic.GroundingRejected as exc:
        # The source was assessed and refused. Recorded as a decision so the
        # next run is not spent earning the same refusal.
        payload.update(status="error", error=f"{type(exc).__name__}: {exc}", retryable=False)
        payload["validation_attempts"] = exc.attempts
        log.warning("Assessment refused for %s: %s", key, payload["error"])
    except Exception as exc:
        # A failed call never becomes a negative classification. Publication
        # preserves the previous support set and retries next run.
        payload.update(status="error", error=f"{type(exc).__name__}: {exc}", retryable=True)
        log.warning("Assessment failed for %s: %s", key, payload["error"])
    return AssessmentResult(_save_assessment(payload) if persist else payload, produced_live=True)


def _event_relevance(row: dict, now: str) -> bool | None:
    """Today/future in campus time; None means no usable event date is known."""
    value = row.get("ends_at") or row.get("starts_at")
    if not isinstance(value, str) or not value:
        return None
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=semantic.PACIFIC)
        today = datetime.fromisoformat(now.replace("Z", "+00:00")).astimezone(semantic.PACIFIC).replace(
            hour=0, minute=0, second=0, microsecond=0)
        # Ends are exclusive: an event ending at today's midnight finished
        # yesterday. An event starting at that midnight belongs to today.
        return instant > today if row.get("ends_at") else instant >= today
    except ValueError:
        return None


def _source_is_past(source: dict, prior: dict | None, now: str) -> bool:
    """Skip known finished sources before any semantic call, including retries.

    Instagram uses its last assessment. A post's upload timestamp is never
    used as its event date. Undated/new content needs its first assessment.
    """
    dates = []
    previous = (prior or {}).get("last_complete_assessment") or (prior or {}).get("assessment")
    for candidate in _assessment_candidates(source, previous):
        result = candidate.get("result") or {}
        dates = result.get("occurrences") or []
        if result.get("schedule"):
            dates = [{"starts_at": result["schedule"].get("last_day")}]
        if dates:
            break
    return bool(dates) and all(_event_relevance(row, now) is False for row in dates)


# Carousel slides are numbered from 1 in the source text so a citation names a
# specific image. Keeping each slide in its own field is what makes activity,
# date, and location evidence attributable to the slide that actually printed it.
_SLIDE_FIELD = re.compile(r"^slide_(\d+)_ocr$")
# Labels of a member profile card: "HOBBIES", "FUN FACT", "FAVORITE ARTISTS",
# "Major:". A slide carrying two of them introduces a person; its hobbies
# ("Volleyball, pickleball", "rock climbing") are not the advertised activity.
_PROFILE_LABEL = re.compile(
    r"^\W*(hobbies|fun\s*fact|favou?rite\s+(?:artists?|foods?|songs?|movies?|animals?|bible\s+verse|"
    r"verse|accessory|street\s+food)|major|pronouns|career\s+aspiration|life\s+song|transferred\s+from)\b",
    re.I | re.M)


def _member_profile(text: str) -> bool:
    return len({re.sub(r"\W+", "", match.group(1).casefold()) for match in _PROFILE_LABEL.finditer(text)}) >= 2


def post_source(record: dict, cached: dict) -> dict:
    """A feed post as assessable source text: caption plus per-slide OCR.

    A post with no printed text at all is still assessable — the caption can
    carry the whole announcement — so an empty slide set is not a refusal here.
    """
    import extract_posts as posts
    texts = {"caption": record.get("caption") or ""}
    for slide in posts.ordered_slides(cached):
        texts[f"slide_{int(slide.get('index', 0)) + 1}_ocr"] = slide.get("ocr_text") or ""
    # Keep the empty occurrence field to preserve existing source fingerprints.
    return {"source_key": f"instagram:post:{record['media_id']}", "origin": "instagram",
            "posted_at": record.get("posted_at"), "texts": texts, "source_occurrences": []}


def assessment_occurrences(result: dict, source: dict) -> list[dict]:
    if result["schedule"]:
        return semantic.expand_schedule(result["schedule"], source, result)
    return result["occurrences"]


def _evidence_slides(result: dict, occurrence: dict) -> list[int]:
    """Zero-based indices of the slides cited as evidence, in slide order."""
    found: set[int] = set()
    for evidence in (occurrence.get("activity_evidence"), occurrence.get("date_evidence"), occurrence.get("location_evidence")):
        for item in evidence or []:
            match = _SLIDE_FIELD.match(str((item or {}).get("field") or "")) if isinstance(item, dict) else None
            if match:
                found.add(int(match.group(1)) - 1)
    return sorted(found)


def _session_text(source: dict, occurrence: dict, occurrences: list[dict]) -> str:
    """Policy evidence for this session, without sibling slides or captions.

    Shared timeline fields are sliced only at printed dates or named sessions.
    An ambiguous shared field supplies no badge/category evidence. The original
    caption remains the displayed description and the assessment stays intact.
    """
    from event_dates import _scan_printed_dates

    texts = source.get("texts") or {}
    if len({item.get("title") for item in occurrences}) < 2:
        return "\n".join(texts.values())
    fields = {item["field"] for key in ("activity_evidence", "date_evidence", "location_evidence")
              for item in occurrence.get(key) or [] if isinstance(item, dict) and item.get("field") in texts}
    local = datetime.fromisoformat(occurrence["starts_at"].replace("Z", "+00:00")).astimezone(semantic.PACIFIC)
    day = (local.month, local.day)
    normalize = lambda value: re.sub(r"\W+", " ", value.casefold()).strip()
    titles = {normalize(item["title"]) for item in occurrences}
    own_title = normalize(occurrence["title"])
    same_day = sum(datetime.fromisoformat(item["starts_at"].replace("Z", "+00:00")).astimezone(
        semantic.PACIFIC).date() == local.date() for item in occurrences)
    selected = []
    for field in sorted(fields):
        text = texts[field]
        users = {item["title"] for item in occurrences if any(
            citation.get("field") == field for key in ("activity_evidence", "date_evidence", "location_evidence")
            for citation in item.get(key) or [] if isinstance(citation, dict))}
        fundraising = re.compile(r"fundrais|\b(?:food|bake) sale\b", re.I)
        separate_fundraiser = (field == "caption" and len(occurrences) > 1
                              and not re.search(r"fundrais|\bsale\b", occurrence["title"], re.I)
                              and fundraising.search(text))
        if len(users) == 1:
            if separate_fundraiser:
                # The caption is otherwise this session's own: keep its date,
                # venue and offers ('Free pizza'), even when they never repeat
                # the title. Drop the sibling fundraiser's paragraphs, and its
                # lines within a paragraph that names this session.
                parts = [part for part in re.split(r"\n\s*\n", text)
                         if not fundraising.search(part) or own_title in normalize(part)]
                text = "\n\n".join("\n".join(line for line in part.splitlines() if not fundraising.search(line))
                                   for part in parts)
            selected.append(text)
            continue
        lines = text.splitlines()
        # A shared registration instruction ('Register by Monday, Oct. 5')
        # applies to the advertised sessions. Session-named instructions stay
        # with that session; 'RSVP to the fair' is not a global requirement.
        selected.extend(line for line in lines if re.match(
            r"\s*(?:please\s+)?(?:register|rsvp|sign[- ]?up)\s+(?:by|before|here|now|through|via|using|at)\b", line, re.I)
            and not any(title in normalize(line) for title in titles))
        anchors = []
        for index, line in enumerate(lines):
            dates = {(month, number) for _, month, number, _ in _scan_printed_dates(line)}
            names = {title for title in titles if title and title in normalize(line)}
            other_fundraiser = separate_fundraiser and fundraising.search(line)
            if dates or names or other_fundraiser:
                belongs = not other_fundraiser and (names == {own_title} if names else dates == {day} and same_day == 1)
                anchors.append((index, belongs))
        for position, (start, belongs) in enumerate(anchors):
            if belongs:
                end = anchors[position + 1][0] if position + 1 < len(anchors) else len(lines)
                selected.append("\n".join(lines[start:end]))
    return "\n".join(selected)


def _session_keys(occurrences: list[dict]) -> list[str | None]:
    """ID suffixes for the sessions of a post that lists several.

    A session is keyed by its UTC start minute, like legacy Instagram IDs. Two
    sessions starting together (an org fair and an open house at 4 PM) also
    carry their title. A post announcing one event keeps the post's own ID.
    """
    from event_dates import normalize_timestamptz

    if len(occurrences) < 2:
        return [None] * len(occurrences)
    stamps = []
    for occurrence in occurrences:
        starts_at = normalize_timestamptz(occurrence.get("starts_at"))
        stamps.append(datetime.fromisoformat(starts_at).astimezone(timezone.utc).strftime("%Y%m%dT%H%MZ")
                      if starts_at else None)
    keys = []
    for stamp, occurrence in zip(stamps, occurrences):
        if stamp is None or stamps.count(stamp) == 1:
            keys.append(stamp)
            continue
        title = re.sub(r"\s+", " ", str(occurrence.get("title") or "").casefold()).strip()
        keys.append(f"{stamp}-{hashlib.sha256(title.encode()).hexdigest()[:6]}")
    return keys


def post_rows(record: dict, cached: dict, payload: dict, meta: dict, now: str) -> tuple[list[dict], set[str]]:
    """Map one assessed post to its published event rows, one per session.

    A welcome-week carousel lists several sessions in one post; each becomes its
    own listing under the post's ID plus a session key, so the site's day and
    week views show every one of them. A post listing more than MAX_SESSIONS is
    a season schedule (every game, every info session) and publishes nothing.
    """
    import extract_posts as posts
    from event_dates import normalize_timestamptz

    known: set[str] = set()
    if payload["status"] != "complete":
        return [], known
    result = payload["result"]
    occurrences = assessment_occurrences(result, assessment_source(payload))
    if not occurrences:
        return [], known
    if len(occurrences) > MAX_SESSIONS:
        log.info("post %s: skipping %d sessions; a post listing more than %d is a season schedule",
                 record.get("media_id"), len(occurrences), MAX_SESSIONS)
        return [], known

    owner =str(record.get("owner_username") or record.get("handle") or "").strip().lower()
    slides = posts.ordered_slides(cached)
    by_index = {int(slide.get("index", position)): slide
                for position, slide in enumerate(slides)}
    caption = str(record.get("caption") or "")
    policy_source = assessment_source(payload) if payload.get("ocr_corrections") else post_source(record, cached)
    # A video slide is read from its cover frame, which is no flyer.
    video_slides = {str(entry.get("media_key")) for entry in posts._readable_slides(record)
                    if entry.get("is_video") and entry.get("media_key")}

    rows = []
    for occurrence, session in zip(occurrences, _session_keys(occurrences)):
        starts_at = normalize_timestamptz(occurrence.get("starts_at"))
        title = str(occurrence.get("title") or "").strip()
        if not starts_at or not title:
            continue
        event_id = instagram_event_id(owner, record.get("media_id"), session)
        if event_id:
            known.add(event_id)
        # The flyer is the first slide whose text was actually cited. A caption-only
        # event has no cited slide, so the post's lead image represents it.
        cited = [index for index in _evidence_slides(result, occurrence) if index in by_index]
        flyer = by_index.get(cited[0]) if cited else (slides[0] if slides else {})
        policy_text = _session_text(policy_source, occurrence, occurrences)
        category_source = {**policy_source, "texts": {
            field: text for field, text in (policy_source.get("texts") or {}).items()
            if not (_SLIDE_FIELD.match(field) and _member_profile(text))}}

        row = build_instagram_row(
            record, {**occurrence, "description": caption}, identity_handle=owner, host_handle=owner,
            account_meta=meta.get(owner) or meta.get(record.get("handle")) or {},
            text=policy_text, policy_text=policy_text,
            # Built from this project's URL: a cached link can name the project
            # the data was copied from, and publication stores the file here.
            image_url=posts.flyer_url(record, (flyer or {}).get("media_key")) or (flyer or {}).get("image_url"),
            image_is_video=str((flyer or {}).get("media_key") or "") in video_slides,
            qr_urls=[url for slide in (slides if len(occurrences) == 1 else [by_index[i] for i in cited])
                     for url in slide.get("qr_urls") or []],
            scraped_at=now, assessed_kind=result["kind"], session=session,
            classification_text=_session_text({'texts': {'caption': caption}}, occurrence, occurrences)
                                if session is not None else None,
            category_text=_session_text(category_source, occurrence, occurrences),
        )
        if row and row["content_kind"] in {"student_event", "student_deadline"}:
            rows.append(row)
    return rows, known


def make_update(source: dict, raw: dict, cached: dict | None, prior: dict | None, meta: dict,
                now: str, stats: dict | None = None, *, refresh: bool = False,
                persist: bool = True) -> UpdateResult:
    if _source_is_past(source, prior, now):
        if stats is not None:
            stats["past_sources_skipped"] = stats.get("past_sources_skipped", 0) + 1
        log.debug("Skipping finished source %s", source["source_key"])
        return UpdateResult(None, produced_live=False)
    payload, produced_live = cached_assessment(
        source, (prior or {}).get("assessment"), stats, refresh=refresh, persist=persist)
    try:
        rows, known = post_rows(raw, cached, payload, meta, now)
    except Exception as exc:
        payload = {**payload, "status": "error", "error": f"Mapping failed: {type(exc).__name__}: {exc}"}
        rows, known = [], set()
    # Local cache hits still need their first durable publication. Only an
    # identical registry decision proves that this update was already saved.
    # Keep complete updates with historical IDs: reconciliation may still need
    # to retire an old listing (including one whose lock was just removed).
    result = payload.get("result") or {}
    negative = (payload["status"] == "complete"
                and not result.get("occurrences") and not result.get("schedule")
                and (prior or {}).get("event_ids") == []
                and (prior or {}).get("known_event_ids") == [])
    refused = payload["status"] == "error" and payload.get("retryable") is False
    if (not rows and not known and payload == (prior or {}).get("assessment")
            and (negative or refused)):
        if stats is not None:
            stats["unchanged_decisions_skipped"] = stats.get("unchanged_decisions_skipped", 0) + 1
        return UpdateResult(None, produced_live=produced_live)
    # Proposed IDs are not historical aliases. Calling a replacement "known"
    # would bypass the RPC's protection for locked/deleted legacy identities.
    # The RPC records accepted row IDs itself and merges stored source aliases.
    return UpdateResult({
        "source_key": source["source_key"], "origin": source["origin"], "assessment": payload,
        "rows": dedupe_event_rows(rows),
        "known_event_ids": sorted(known - {row["id"] for row in rows}),
    }, produced_live=produced_live)


def publish(updates: list[dict]) -> dict:
    """One transaction updates support, saves rows and retires unsupported IDs.

    Error updates retain existing ownership. The RPC rechecks locks and admin
    tombstones within the transaction and serializes competing import batches.
    A statement timeout aborts that transaction, so the same payload is retried.
    """
    from db import client
    if not updates:
        return {"written": 0, "deleted": 0}
    for attempt in range(1, RPC_ATTEMPTS + 1):
        try:
            return client().rpc(
                "reconcile_source_assessments", {"updates": updates}).execute().data
        except APIError as exc:
            if exc.code != "57014" or attempt == RPC_ATTEMPTS:
                raise
            log.warning("reconcile_source_assessments failed (%s); retry %d/%d",
                        exc.code, attempt, RPC_ATTEMPTS - 1)
            time.sleep(RPC_RETRY_SECONDS * attempt)


def _complete(updates: list[dict], *, notify: bool) -> None:
    result = publish(updates)
    log.info("Assessed publication: %s", result)
    if notify:
        from db import get_event_rows_by_ids
        from discord_notify import notify_free_food_events
        candidate_ids = [
            row["id"]
            for item in updates
            if item["assessment"]["status"] == "complete"
            for row in item["rows"]
        ]
        try:
            published_rows = get_event_rows_by_ids(candidate_ids)
        except Exception as exc:  # noqa: BLE001 - notifications must not fail ingest.
            log.warning("Could not resolve published rows for Discord notification: %s", exc)
        else:
            notify_free_food_events(published_rows)
    # A refusal is a decision about this exact source text, not an outage. It is
    # already recorded, costs nothing to keep, and cannot change until the text
    # does or a refresh is asked for. Reporting it as a run failure would leave
    # every future run red — a refused source carries no occurrence dates, so
    # `_source_is_past` can never age it out — and bury the failures that a
    # rerun could still clear.
    refused = sorted({item["source_key"] for item in updates
                      if item["assessment"]["status"] == "error"
                      and item["assessment"].get("retryable") is False})
    if refused:
        log.info("%d source(s) stay refused and publish nothing: %s", len(refused), ", ".join(refused))
    unresolved = [item for item in updates if item["assessment"]["status"] == "error"
                  and item["assessment"].get("retryable") is not False]
    # Report each failure under the stage that failed: extraction or assessment.
    unextracted = [item["source_key"] for item in unresolved if item["assessment"] == EXTRACTION_FAILED]
    unresolved = [item for item in unresolved if item["assessment"] != EXTRACTION_FAILED]
    problems = []
    if unresolved:
        failed = [item["source_key"] for item in unresolved]
        problems.append(f"{len(failed)} source assessment(s) failed; existing listings, if any, retained: {', '.join(failed)}; "
                        f"first failure: {unresolved[0]['assessment'].get('error')}")
    if unextracted:
        problems.append(f"{len(unextracted)} post(s) could not be extracted, so were not assessed; "
                        f"existing listings, if any, retained: {', '.join(unextracted)}")
    if problems:
        raise RuntimeError("; ".join(problems))


def post_updates(processed: list[tuple[dict, dict]], meta: dict, now: str,
                 registry: dict | None = None, stats: dict | None = None,
                 *, stop_on_error: bool = False,
                 canonical: dict[str, dict] | None = None, reviews: Reviews | None = None) -> list[dict]:
    """Build publication updates for collected posts.

    A usable extraction (`ok`) and a retryable failure (`error`) produce an
    update, and so does a post whose text has been taken away: `no_text` on a
    source that still supports a listing publishes the absence, because an
    emptied caption is a content change and the listing it produced has no
    evidence left. Removing the announcement must withdraw the same listing
    whether the caption was replaced with other words or deleted outright.

    A post this version could not read emits nothing, and an earlier listing
    keeps its support: `unsupported_media` is a limit of this reader (an
    over-long carousel), `no_media` a defect in the archived record — a post
    always has at least one slide — and `expired_media` a saved image URL that
    expired before it was read, so none says anything about the event.
    """
    registry = load_registry(processed=processed, now=now) if registry is None else registry
    updates = []
    streak = 0
    for record, cached in processed:
        status = cached.get("status")
        if status not in {"ok", "error", "no_text"}:
            continue
        source = post_source(record, cached)
        prior = registry.get(source["source_key"])
        if ((prior or {}).get("assessment") or {}).get("deleted"):
            # post_recheck withdrew this listing because Instagram deleted the
            # post. The archive still holds it, so it must not be republished.
            continue
        if status == "no_text":
            # Nothing is left to assess, so the withdrawal is published directly
            # rather than asked of the model. Sources that never published stay
            # silent: there is no listing for an absence to withdraw.
            supported = sorted((prior or {}).get("event_ids") or [])
            if not supported:
                continue
            log.info("post %s: caption and slide text removed; withdrawing %s",
                     record.get("media_id"), ", ".join(supported))
            updates.append({"source_key": source["source_key"], "origin": "instagram",
                            "assessment": {"status": "complete",
                                           "reason": "Source text was removed: the post has no caption and no printed text"},
                            "rows": [], "known_event_ids": supported})
        elif status == "error":
            updates.append({"source_key": source["source_key"], "origin": "instagram",
                            "assessment": dict(EXTRACTION_FAILED),
                            "rows": [], "known_event_ids": []})
        elif any(source["texts"].values()):
            produced_live = False
            try:
                update, produced_live = make_update(source, record, cached, prior, meta, now, stats=stats)
            except (Exception, SystemExit) as exc:
                if not stop_on_error:
                    raise
                update = {"source_key": source["source_key"], "origin": "instagram",
                          "assessment": {"status": "error", "retryable": True,
                                         "error": f"{type(exc).__name__}: {exc}"},
                          "rows": [], "known_event_ids": []}
            if update is None and produced_live:
                streak = 0
            if update is not None:
                updates.append(update)
                failure = update.get("assessment") or {}
                if not (stop_on_error and failure.get("status") == "error"
                        and failure.get("retryable") is not False):
                    # Cached decisions say nothing about service recovery.
                    # A fresh response (even a grounding refusal) does.
                    if produced_live:
                        streak = 0
                    continue
                streak += 1
                if streak >= MAX_CONSECUTIVE_FAILURES:
                    log.error("Assessment stopped after %d failures in a row at %s: %s",
                              streak, source["source_key"], failure.get("error"))
                    break
                log.warning("Assessment failed for %s; continuing: %s", source["source_key"], failure.get("error"))
    if canonical is not None:
        updates = _withhold_reconciled(updates, registry, canonical, stats, reviews)
    return updates


def _withhold_reconciled(updates: list[dict], registry: dict, canonical: dict[str, dict],
                         stats: dict | None = None, reviews: Reviews | None = None) -> list[dict]:
    """Stop recreating repeat advertisements that reconciliation already merged.

    Reconciliation removes a duplicate and remaps its source onto the listing
    that survived. Republishing the same decision only recreates the duplicate
    until the next reconciliation removes it again. A source is withheld while
    its decision is unchanged, its canonical listing is live, and its row still
    matches that listing directly or through another withheld repeat. A changed
    decision, a missing listing, or a row that no longer matches publishes.

    A post listing several sessions withholds only the merged session and keeps
    publishing the rest, which ends its support for the merged listing. That is
    safe only while the listing survives without it: another post supports it,
    or it is locked. Otherwise the session republishes as before.

    A row an admin merged into the listing matches it whatever the rules say.

    Reconciliation can keep the older post's listing when the newer repeat
    lacks a detail. If post_recheck later withdraws that older post, the
    listing survives on the repeat's support but nothing republishes it, and
    it would keep linking to the deleted post. The newest withheld repeat then
    publishes the listing itself, under the listing's ID, with its own link,
    caption, flyer and any venue it names. A locked listing is left as it is,
    and a repeat an admin judged a different event never supplies it.
    """
    from reconcile_events import (Reviews, _CandidateIndex, _ambiguous_summaries,
                                  _source_media, _summary_group_conflict, adopt_source,
                                  merge_duplicates, prefer_repost_source, same_event)
    reviews = reviews or Reviews()
    # Current decisions supersede saved rows when checking whether a summary
    # still identifies only one event. A newly collected competing event must
    # be considered even before its first publication.
    context = {**canonical, **{row['id']: row for update in updates for row in update.get('rows') or []}}
    source_index = _CandidateIndex(list(context.values()))
    ambiguous = _ambiguous_summaries(list(context.values()))
    supporters: dict[str, set[str]] = {}
    for key, record in registry.items():
        for event_id in record.get("event_ids") or []:
            supporters.setdefault(event_id, set()).add(key)
    pending: dict[str, list[dict]] = {}
    for update in updates:
        prior = registry.get(update["source_key"]) or {}
        if update["assessment"] != prior.get("assessment"):
            continue
        rows, supported = update.get("rows") or [], prior.get("event_ids") or []
        known = prior.get("known_event_ids") or []
        if len(rows) == 1:
            if (len(supported) == 1 and supported[0] in canonical
                    and rows[0]["id"] != supported[0] and rows[0]["id"] in known):
                pending.setdefault(supported[0], []).append(rows[0])
            continue
        media = update["source_key"].rsplit(":", 1)[-1]
        listings = [event_id for event_id in dict.fromkeys([*supported, *known])
                    if event_id in canonical and not _own_listing(event_id, media)
                    and (canonical[event_id].get("is_locked")
                         or supporters.get(event_id, set()) - {update["source_key"]})]
        for row in rows:
            if row["id"] in known and row["id"] not in supported:
                for event_id in listings:
                    pending.setdefault(event_id, []).append(row)
    withheld: dict[str, list[dict]] = {}
    skipped: set[str] = set()
    for canonical_id, candidates in pending.items():
        group = [canonical[canonical_id]]
        # A session that could belong to several listings joins the first.
        # A saved review resolves ambiguity for its selected survivor only.
        candidates = [row for row in candidates if row["id"] not in skipped
                      and (row["id"] not in ambiguous or reviews.kept(row["id"]) == canonical_id)]
        while joined := [row for row in candidates
                         if reviews.kept(row["id"]) in {member["id"] for member in group}
                         or (any(same_event(row, member) for member in group)
                             and not _summary_group_conflict([*group, row]))]:
            group.extend(joined)
            candidates = [row for row in candidates if row not in joined]
        withheld[canonical_id] = group[1:]
        skipped.update(row["id"] for row in group[1:])
    # Withdrawn posts are skipped by post_updates, so every withheld row here
    # comes from a post that is still up.
    adopted: dict[str, dict] = {}
    for canonical_id, duplicates in withheld.items():
        listing = canonical[canonical_id]
        sources = [row for row in duplicates if not reviews.judged_distinct([listing, row])]
        if listing.get("is_locked") or not sources or not any(
                ((registry.get(f"instagram:post:{media}") or {}).get("assessment") or {}).get("deleted")
                for media in _source_media(listing)):
            continue
        source = max(sources, key=lambda row: (max(map(int, _source_media(row)), default=0), row["id"]))
        # The listing's fields in this source's row shape, stamped by this run.
        published = adopt_source(listing, source)
        adopted[source["id"]] = {key: value if key == "scraped_at" else published.get(key, value)
                                 for key, value in source.items()} | {"id": canonical_id}
    if stats is not None and skipped:
        stats["reconciled_duplicates_skipped"] = len(skipped)
    if stats is not None and adopted:
        stats["withdrawn_sources_replaced"] = len(adopted)
    kept = []
    for update in updates:
        rows = update.get("rows") or []
        if rows and all(row["id"] in skipped and row["id"] not in adopted for row in rows):
            continue
        # The canonical source republishes its own row every run. Keep what
        # reconciliation merged into it from these duplicates (free food, a
        # partner's signup, a missing end or image), or the merge is undone.
        # Hosts are left to reconciliation; publication does not write them.
        merged_rows = []
        for row in rows:
            if row['id'] in adopted:
                row = adopted[row['id']]
            elif row['id'] in skipped:
                continue
            duplicates = withheld.get(row['id']) or []
            merged = merge_duplicates(row, [row, *duplicates]) if duplicates else row
            # Several accepted reposts may spell the venue differently. Keep
            # the established spelling only while a current repost still
            # supplies it and this source's decision has not changed.
            previous = canonical.get(row['id']) or {}
            if (not merged.get('location') and previous.get('location')
                    and update['assessment'] == (registry.get(update['source_key']) or {}).get('assessment')
                    and any(other.get('location') == previous['location'] for other in duplicates)):
                merged['location'] = previous['location']
            merged_rows.append({key: value for key, value in merged.items() if key != 'hosts'}
                               if duplicates else merged)
        update['rows'] = merged_rows
        # Reapply source corrections from the saved announcements even when a
        # repeat was withheld, or past sessions no longer enter reconciliation.
        update['rows'] = [
            {key: value for key, value in prefer_repost_source(
                row, source_index.peers(row), reviews=reviews).items() if key != 'hosts'}
            if not canonical.get(row['id'], {}).get('is_locked') else row
            for row in update['rows']]
        kept.append(update)
    return kept


def _own_listing(event_id: str, media_id) -> bool:
    """Whether a listing is this post's own: its single event or one of its sessions."""
    match = POST_EVENT_ID.fullmatch(str(event_id))
    return bool(match) and match.group(2) == str(media_id)


def _lists_sessions(prior: dict) -> bool:
    result = (prior.get("assessment") or {}).get("result") or {}
    return len(result.get("occurrences") or []) > 1 or bool(result.get("schedule"))


def _canonical_listings(processed: list[tuple[dict, dict]], registry: dict) -> dict[str, dict]:
    """Saved replacements, plus competing listings for incomplete schedules."""
    wanted = set()
    incomplete_sessions = False
    for record, _ in processed:
        prior = registry.get(f"instagram:post:{record.get('media_id')}") or {}
        event_ids = prior.get("event_ids") or []
        if _lists_sessions(prior):
            # Once a merged session is withheld, the listing it was merged into
            # leaves this post's support but stays among its known IDs.
            event_ids = [*event_ids, *(prior.get("known_event_ids") or [])]
        replacements = {event_id for event_id in event_ids
                        if not _own_listing(event_id, record.get("media_id"))}
        wanted.update(replacements)
        if replacements and _lists_sessions(prior):
            from reconcile_events import _place_words
            result = (prior.get('assessment') or {}).get('result') or {}
            occurrences = [*(result.get('occurrences') or []), *([result['schedule']] if result.get('schedule') else [])]
            incomplete_sessions |= any(row.get('all_day') is True or not _place_words(row)
                                       for row in occurrences)
    if not wanted:
        return {}
    if incomplete_sessions:
        # A formerly unique match can become ambiguous as other accounts are
        # collected. Reading only old replacements would hide that competitor.
        from db import get_imported_events
        return {row['id']: row for row in get_imported_events()}
    from db import get_event_rows_by_ids
    return {row["id"]: row for row in get_event_rows_by_ids(sorted(wanted))}


_FLYER_MARKER = "/storage/v1/object/public/event-flyers/"


def _flyer_path(url) -> str | None:
    """The event-flyers bucket path a public URL names, or None for any other URL."""
    if not isinstance(url, str):
        return None
    _, marker, path = url.rpartition(_FLYER_MARKER)
    return path or None if marker else None


def store_event_flyers(updates: list[dict], processed: list[tuple[dict, dict]]) -> dict[str, int]:
    """Store the flyer each published row names, uploading the ones not stored yet.

    Extraction stores nothing, so a new event's slide is uploaded here, from
    the CDN URL extraction just read. A slide retention deleted as unused (a
    reassessment picked another slide) is uploaded again the same way. When
    Instagram's copy has expired, the row is published without an image
    rather than with a broken one. A failed check stops publication: writing
    rows then could name files that were never stored.
    """
    wanted: dict[str, list[dict]] = {}
    for item in updates:
        for row in item.get("rows") or []:
            path = _flyer_path(row.get("image_url"))
            if path:
                wanted.setdefault(path, []).append(row)
    if not wanted:
        return {}
    from db import client
    missing = {row["name"] for row in
               client().rpc("missing_event_flyers", {"names": sorted(wanted)}).execute().data or []}
    import extract_posts as posts
    slides: dict[str, tuple[dict, str]] = {}
    for record, _ in processed:
        for slide in posts._readable_slides(record):
            key = str(slide.get("media_key") or "")
            path = posts._storage_object_path(record, key)
            if path in missing:
                slides[path] = (record, key)
    counts = {"flyers_stored": len(wanted) - len(missing), "flyers_uploaded": 0, "flyers_dropped": 0}
    for path in sorted(missing):
        if path in slides and posts.store_flyer(*slides[path]) == path:
            counts["flyers_uploaded"] += 1
            continue
        counts["flyers_dropped"] += 1
        log.warning("Flyer %s could not be stored; publishing without it", path)
        for row in wanted[path]:
            row["image_url"] = row["image_is_video"] = None
    log.info("Event flyers: %s", counts)
    return counts


def publish_posts(processed: list[tuple[dict, dict]], now: str, *, notify: bool,
                  meta: dict | None = None) -> None:
    stats: dict[str, int] = {}
    registry = load_registry(processed=processed, now=now)
    canonical = _canonical_listings(processed, registry)
    # Source corrections also need admin decisions before choosing between
    # independently collected posts that have not yet been reconciled.
    reviews = None
    if canonical or len(processed) > 1:
        from reconcile_events import load_reviews
        reviews, _ = load_reviews()
    updates = post_updates(processed, meta if meta is not None else load_account_meta(), now,
                           registry=registry, stats=stats, stop_on_error=True,
                           canonical=canonical, reviews=reviews)
    log.info("Instagram publication: %d post source(s); %s",
             len(processed), dict(sorted(stats.items())) or "fully cached")
    store_event_flyers(updates, processed)
    _complete(updates, notify=notify)


def main() -> None:
    """Backfill today's/future listings; default dry-run, no scrape/OCR/notifications."""
    from db import get_imported_events

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--source", action="append", help="source key, e.g. instagram:post:3977797394086504274")
    parser.add_argument("--active", action="store_true", help="compatibility flag; backfills always select today's/future listings")
    parser.add_argument("--refresh", action="store_true", help="explicitly replace cached decisions for the selected today's/future listings")
    parser.add_argument("--retry-failed", action="store_true",
                        help="retry only failed assessments named by --source, including sources without a listing")
    parser.add_argument("--report", type=Path, default=DATA_DIR / "assessment-report.json")
    args = parser.parse_args()
    if args.retry_failed and not args.source:
        parser.error("--retry-failed requires at least one --source; archive-wide retries are not allowed")
    logging.basicConfig(level=logging.INFO)
    now = datetime.now(timezone.utc)
    meta = load_account_meta()
    existing = get_imported_events()
    active = [row for row in existing if _event_relevance(row, now.isoformat()) is True]
    active_ids = {row["id"] for row in active}
    selected = set(args.source or [])
    sources = []
    import extract_posts as igposts
    import post_archive
    # Reassessment names a source by key, so the post it names has to be on disk
    # — restore anything this machine is missing before deciding it is unknown.
    post_archive.hydrate_local_posts(archive=post_archive.ArchiveIndex())
    for record in post_archive.iter_local_posts():
        path = igposts._cache_path(str(record.get("media_id")))
        if path.exists():
            cached = igposts._read_json(path)
            if cached.get("status") == "ok":
                sources.append((post_source(record, cached), record, cached))
    if selected:
        registry = load_registry(keys=selected)
    else:
        url_match_keys = [
            source["source_key"]
            for source, raw, _ in sources
            if any(f"/p/{raw.get('shortcode')}/" in (row.get("source_url") or "") for row in active)
        ]
        registry = load_registry(keys=url_match_keys, event_ids=active_ids)
    updates = []
    usable = set()
    skipped = 0
    for source, raw, cached in sources:
        key = source["source_key"]
        if selected and key not in selected:
            continue
        if not any(source["texts"].values()):
            continue
        usable.add(key)
        if args.retry_failed:
            candidates = _assessment_candidates(source, registry.get(key, {}).get("assessment"))
            latest = next((item for item in candidates
                           if item.get("source_hash") == semantic.fingerprint(source)), {})
            if latest.get("status") != "error":
                skipped += 1
                continue
        prior_ids = set(registry.get(key, {}).get("event_ids", []))
        marker = f"/p/{raw.get('shortcode')}/"
        url_match = any(marker in (row.get("source_url") or "") for row in active)
        if not args.retry_failed and not (active_ids & prior_ids) and not url_match:
            skipped += 1
            continue
        log.info("Assessing %s", key)
        update, _ = make_update(source, raw, cached, registry.get(key), meta, now.isoformat(),
                             refresh=args.refresh or args.retry_failed,
                             persist=args.apply or not args.retry_failed)
        if update is None:
            skipped += 1
            continue
        # Bootstrap ownership using actual stored source URLs, including rows
        # generated by legacy versions whose identity cannot be reconstructed.
        update["known_event_ids"] = sorted(set(update["known_event_ids"]) | {
            row["id"] for row in existing if marker in (row.get("source_url") or "")})
        updates.append(update)
    missing = selected - usable
    if missing:
        raise RuntimeError(f"Requested sources have no usable saved evidence: {sorted(missing)}")
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(updates, ensure_ascii=False, indent=2))
    log.info("%s: %d sources; %d assessed rows; %d errors; report %s",
             "Applying" if args.apply else "Dry run", len(updates), sum(len(item["rows"]) for item in updates),
             sum(item["assessment"]["status"] == "error" for item in updates), args.report)
    log.info("Skipped %d sources outside the selected reassessment scope or already finished", skipped)
    if args.apply:
        store_event_flyers(updates, [(raw, cached) for _, raw, cached in sources])
        _complete(updates, notify=False)


if __name__ == "__main__":
    main()
