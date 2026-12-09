"""Property-based tests for date and time evidence (event_dates, content_assessment, assessed_events).

Each property generalizes a fixed bug or an invariant the code states in its
comments. A counterexample that once failed stays pinned with @example.
"""
import sys
import unittest
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

from hypothesis import assume, example, given, settings, strategies as st

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import assessed_events as publication
import content_assessment as semantic
import event_dates as ed

PACIFIC = ed.PACIFIC_TZ
UTC = timezone.utc

MONTH_NAMES = {1: ["Jan", "January"], 2: ["Feb", "February"], 3: ["Mar", "March"], 4: ["Apr", "April"],
               5: ["May"], 6: ["Jun", "June"], 7: ["Jul", "July"], 8: ["Aug", "August"],
               9: ["Sep", "Sept", "September"], 10: ["Oct", "October"], 11: ["Nov", "November"],
               12: ["Dec", "December"]}
WEEKDAY_ALIASES = {0: ["Mon", "Monday"], 1: ["Tue", "Tues", "Tuesday"], 2: ["Wed", "Weds", "Wednesday"],
                   3: ["Thu", "Thur", "Thurs", "Thursday"], 4: ["Fri", "Friday"], 5: ["Sat", "Saturday"],
                   6: ["Sun", "Sunday"]}
# Caption filler with no digits, month or weekday words, prepositions or clocks.
FILLERS = ["", "Join us", "General Meeting", "Free pizza!", "RSVP at the link in bio", "Come hang out",
           "@ the HUB", "✨ Game night ✨", "Bring a friend"]


def _dst_days() -> list[date]:
    days, day = [], date(2025, 1, 1)
    while day <= date(2027, 12, 31):
        if (datetime.combine(day, time(0), PACIFIC).utcoffset()
                != datetime.combine(day, time(23), PACIFIC).utcoffset()):
            days += [day - timedelta(days=1), day, day + timedelta(days=1)]
        day += timedelta(days=1)
    return days


DST_DAYS = _dst_days()
# Any day 2025-2027, with DST transitions and their neighbours over-sampled.
campus_days = st.one_of(st.sampled_from(DST_DAYS), st.dates(date(2025, 1, 1), date(2027, 12, 31)))
casing = st.sampled_from([str, str.lower, str.upper, str.title])
fillers = st.sampled_from(FILLERS)
utc_instants = st.datetimes(datetime(2025, 1, 1), datetime(2027, 12, 31)).map(lambda d: d.replace(tzinfo=UTC))
offsets = st.one_of(st.just(None), st.integers(-12, 14).map(lambda h: timezone(timedelta(hours=h))))


def render(instant: datetime, zone) -> str:
    """The same instant written with another UTC offset (None = 'Z')."""
    if zone is None:
        return instant.astimezone(UTC).isoformat().replace("+00:00", "Z")
    return instant.astimezone(zone).isoformat()


def pacific_iso(day: date, clock: time) -> str:
    return datetime.combine(day, clock, PACIFIC).isoformat()


def ordinal(day: int) -> str:
    suffix = "th" if 11 <= day % 100 <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")
    return f"{day}{suffix}"


def valid(month: int, day: int) -> bool:
    try:
        date(2000, month, day)
    except ValueError:
        return False
    return True


@st.composite
def month_spelling(draw, month: int) -> str:
    name = draw(st.sampled_from(MONTH_NAMES[month]))
    if len(name) == 3 and draw(st.booleans()):
        name += "."
    return draw(casing)(name)


@st.composite
def weekday_alias(draw):
    weekday = draw(st.integers(0, 6))
    return weekday, draw(casing)(draw(st.sampled_from(WEEKDAY_ALIASES[weekday])))


def clock_text(hour: int, minute: int | None) -> str:
    return f"{hour}" if minute is None else f"{hour}:{minute:02d}"


def clock24(hour: int, minute: int | None, pm: bool) -> tuple[int, int]:
    return (hour % 12) + (12 if pm else 0), minute or 0


meridiems = st.sampled_from(["am", "pm", "AM", "PM", "a.m.", "p.m.", "A.M.", "P.M.", " pm", " AM"])
hours12 = st.integers(1, 12)
minutes = st.sampled_from([None, 0, 15, 30, 45])

# Token soup: realistic date/time fragments in random order and spacing.
TOKENS = (["Oct", "October", "sept.", "May", "dec", "Thur", "Thurs", "Mon", "Friday", "tues", "weds", "this",
           "1", "5", "9", "12", "25", "31", "2026", "/", "-", "–", ":", "00", "30", "pm", "AM", "p.m.",
           "noon", "midnight", "on", "by", "through", "to", "room", "of", "price", "th", "st", "today",
           "tomorrow", "Events schedule", "MONTH DAY YEAR", "ET", "UTC", "Eastern Time", "·", "("])
token_soup = st.lists(st.tuples(st.sampled_from(TOKENS), st.sampled_from([" ", "", "\n", ", "])),
                      max_size=14).map(lambda parts: "".join(t + sep for t, sep in parts))
# Letters that Python's IGNORECASE matches to ASCII but that .lower() keeps.
CASEFOLD_TWINS = "ſıİK"  # long s, dotless i, dotted I, Kelvin sign


# No publication date: the generated days span 2025-2027 with printed years, and a
# post dated Jan 2026 would put later days past the 300-day wrong-year limit.
def occurrence_source(text: str, posted_at: str | None = None) -> dict:
    return {"source_key": "instagram:post:prop", "origin": "instagram", "posted_at": posted_at,
            "texts": {"ocr_text": text}, "source_occurrences": []}


def occurrence(text: str, starts_at: str, ends_at: str | None, *, all_day: bool, title="Workshop") -> dict:
    evidence = [{"field": "ocr_text", "quote": text}]
    return {"title": title, "starts_at": starts_at, "ends_at": ends_at, "all_day": all_day, "location": "",
            "activity_evidence": evidence, "date_evidence": evidence}


class MonthNameAndNumericDates(unittest.TestCase):
    @settings(max_examples=200, deadline=None)
    @given(st.data(), st.integers(1, 12), st.integers(1, 31), fillers, fillers,
           st.sampled_from(["plain", "ordinal", "year", "day_month", "day_of_month"]))
    def test_a_printed_month_and_day_is_read_in_every_spelling(self, data, month, day, before, after, form):
        """Calendar-day vocabulary (f7ab958 multiple-date fix; 'oet'/'Sept.' OCR spellings):
        '<Month> <day>', ordinals, a trailing year and '<day> of <Month>' each pin exactly
        that day; an impossible day (Feb 30, Apr 31) pins none."""
        name = data.draw(month_spelling(month))
        printed = {"plain": f"{name} {day}", "ordinal": f"{name} {ordinal(day)}",
                   "year": f"{name} {day}, 2026", "day_month": f"{ordinal(day)} {name.rstrip('.')}",
                   "day_of_month": f"the {ordinal(day)} of {name.rstrip('.')}"}[form]
        text = f"{before} {printed} {after}"
        self.assertEqual({(month, day)} if valid(month, day) else set(), ed.evidence_dates(text))

    @settings(max_examples=150, deadline=None)
    @given(st.data(), st.lists(st.tuples(st.integers(1, 12), st.integers(1, 28)), min_size=2, max_size=5,
                               unique=True), st.sampled_from([" & ", ", ", " and ", " | ", "; "]))
    def test_every_date_of_a_multi_date_post_is_read(self, data, days, separator):
        """f7ab958 ('events with multiple dates'): listing several dates on a line pins each
        of them and nothing else (the multi-session publication of d27f460 relies on it)."""
        text = "Info sessions " + separator.join(f"{data.draw(month_spelling(m))} {d}" for m, d in days)
        self.assertEqual(set(days), ed.evidence_dates(text))

    @settings(max_examples=200, deadline=None)
    @given(st.integers(1, 12), st.integers(1, 31), st.sampled_from(["/", "-", "."]),
           st.sampled_from(["2026", "26", "iso"]), fillers)
    def test_a_numeric_date_with_a_year_needs_no_corroboration(self, month, day, sep, year, before):
        """A numeric date carrying its year ('10/5/2026', '2026-10-05') is a date, not a
        fraction, so it counts without the bare-date corroboration rules."""
        printed = f"2026-{month:02d}-{day:02d}" if year == "iso" else f"{month}{sep}{day}{sep}{year}"
        self.assertEqual({(month, day)} if valid(month, day) else set(),
                         ed.evidence_dates(f"{before} {printed}"))

    @settings(max_examples=200, deadline=None)
    @given(st.integers(1, 12), st.integers(1, 31), st.sampled_from(["on", "until", "through", "thru", "by", "ON"]),
           fillers)
    def test_a_bare_slash_date_after_a_temporal_preposition_is_read(self, month, day, word, before):
        """'gonna do it again on 9/25' (caption all-day date): a temporal preposition
        corroborates a bare slash date; an impossible day still pins none ('Join on 2/30')."""
        text = f"{before} {word} {month}/{day}"
        self.assertEqual({(month, day)} if valid(month, day) else set(), ed.evidence_dates(text))

    @settings(max_examples=200, deadline=None)
    @given(token_soup, st.sampled_from(["", " ", "\n", "  \n\t"]), st.sampled_from(["", " ", "\n", "\t \n"]))
    def test_date_and_time_parsing_ignores_case_and_surrounding_whitespace(self, text, prefix, suffix):
        """Parsing is deterministic and insensitive to letter case and to whitespace around
        the text: OCR returns 'OCT 5' or 'oct 5' for the same flyer."""
        for variant in (text, text.upper(), text.lower(), prefix + text + suffix):
            self.assertEqual(ed.evidence_dates(text), ed.evidence_dates(variant), variant)
            self.assertEqual(ed.time_range(text), ed.time_range(variant), variant)
            self.assertEqual(ed.weekday_range_dates(text, year=2026), ed.weekday_range_dates(variant, year=2026), variant)
            self.assertEqual(semantic._named_weekdays(text), semantic._named_weekdays(variant), variant)


class TimeRanges(unittest.TestCase):
    @settings(max_examples=200, deadline=None)
    @given(hours12, minutes, hours12, minutes, meridiems, st.sampled_from(["-", "–", "—", " - ", " to ", "to"]),
           st.sampled_from(["", "Oct 5, ", "Friday ", "GBM · "]), st.sampled_from(["", " @ HUB 302", "!"]))
    def test_a_shared_meridiem_range_is_the_shorter_forward_span(self, h1, m1, h2, m2, mer, sep, before, after):
        """d27f460: in '11-3PM' the meridiem belongs to the end, and a start that would
        come after it crosses noon/midnight. So the end keeps the printed meridiem, the
        start keeps its printed 12-hour clock, and the span is (end - start) mod 12h."""
        text = f"{before}{clock_text(h1, m1)}{sep}{clock_text(h2, m2)}{mer}{after}"
        pm = "p" in mer.lower()
        parsed = ed.time_range(text)
        self.assertIsNotNone(parsed, text)
        start, end = parsed
        self.assertEqual(clock24(h2, m2, pm), end)
        self.assertEqual(((h1 % 12) * 60 + (m1 or 0)), (start[0] % 12) * 60 + start[1])
        span = (end[0] * 60 + end[1] - start[0] * 60 - start[1]) % 1440
        self.assertEqual(((h2 % 12) * 60 + (m2 or 0) - (h1 % 12) * 60 - (m1 or 0)) % 720, span)

    @settings(max_examples=200, deadline=None)
    @given(hours12, minutes, st.booleans(), hours12, minutes, st.booleans(),
           st.sampled_from(["-", " - ", " to ", " ", "–"]))
    def test_a_fully_marked_range_keeps_each_meridiem(self, h1, m1, pm1, h2, m2, pm2, sep):
        """Each end of '6pm-8pm' / '11pm to 1am' keeps its own meridiem (overnight allowed)."""
        text = f"{clock_text(h1, m1)}{'pm' if pm1 else 'am'}{sep}{clock_text(h2, m2)}{'PM' if pm2 else 'AM'}"
        self.assertEqual((clock24(h1, m1, pm1), clock24(h2, m2, pm2)), ed.time_range(text))

    @settings(max_examples=200, deadline=None)
    @given(hours12, hours12, st.sampled_from(["pm", "PM", "am", "p.m."]))
    def test_shared_meridiem_range_grounds_only_the_right_start(self, h1, h2, mer):
        """d27f460 (CALPIRG '11-3PM'): both printed ends are supported clocks, and the start
        read with the wrong meridiem is not."""
        text = f"Tabling {h1}-{h2}{mer}"
        start, end = ed.time_range(text)
        self.assertTrue(semantic._clock_supported(time(*start), text))
        self.assertTrue(semantic._clock_supported(time(*end), text))
        self.assertFalse(semantic._clock_supported(time((start[0] + 12) % 24, start[1]), text))

    @settings(max_examples=200, deadline=None)
    @given(hours12, st.sampled_from([0, 15, 30, 45]), hours12, minutes, st.sampled_from(["pm", "PM", "p.m."]))
    @example(h1=1, m1=0, h2=1, m2=None, mer="pm")
    @example(h1=6, m1=0, h2=8, m2=0, mer="PM")
    def test_shared_meridiem_range_with_minutes_grounds_only_the_right_start(self, h1, m1, h2, m2, mer):
        """d27f460 generalized to ranges printed with minutes ('6:00-8:00 PM')."""
        text = f"Tabling {h1}:{m1:02d}-{clock_text(h2, m2)}{mer}"
        start, _ = ed.time_range(text)
        self.assertFalse(semantic._clock_supported(time((start[0] + 12) % 24, start[1]), text), text)

    @settings(max_examples=200, deadline=None)
    @given(st.integers(1, 12), st.integers(1, 31), hours12, meridiems, st.sampled_from([" - ", " – ", "-"]))
    @example(month=1, day=1, hour=1, mer="am", dash=" - ")
    @example(month=10, day=12, hour=6, mer="pm", dash=" - ")
    def test_a_day_of_month_before_a_dash_is_not_a_clock(self, month, day, hour, mer, dash):
        """'Friday, Oct 12 - 6pm at HUB' prints one clock, so it has no time range."""
        assume(valid(month, day))
        text = f"{MONTH_NAMES[month][0]} {day}{dash}{hour}{mer}"
        self.assertIsNone(ed.time_range(text), text)


class Weekdays(unittest.TestCase):
    @settings(max_examples=200, deadline=None)
    @given(weekday_alias(), weekday_alias(), st.sampled_from(["-", "–", " to ", " through ", "-\n"]),
           st.booleans())
    def test_every_weekday_spelling_is_named(self, first, last, dash, plural):
        """f95d638: 'Thur'/'Thurs' (and 'Tues', 'Weds') name their weekday, and a two-day
        range 'Mon-Thurs' fills in the days between, wrapping past Sunday."""
        (w1, a1), (w2, a2) = first, last
        self.assertEqual({w1}, semantic._named_weekdays(a1 + ("s" if plural and a1[-1] not in "sS" else "")))
        expected = {(w1 + i) % 7 for i in range((w2 - w1) % 7 + 1)}
        self.assertEqual(expected, semantic._named_weekdays(f"Open {a1}{dash}{a2} 10am-2pm"))

    @settings(max_examples=150, deadline=None)
    @given(weekday_alias(), st.integers(1, 12), st.integers(1, 28), fillers)
    @example(alias=(2, "Weds"), month=1, day=1, before="")
    @example(alias=(3, "Thur"), month=10, day=8, before="Info night")
    def test_a_weekday_beside_a_bare_date_corroborates_it(self, alias, month, day, before):
        """'Signups close Thursday (6/11)': a weekday printed beside a bare slash date makes it
        a date, in every spelling _named_weekdays accepts (f95d638 generalized)."""
        _, name = alias
        for text in (f"{before} {name} {month}/{day}", f"{before} {month}/{day} ({name})"):
            self.assertEqual({(month, day)}, ed.evidence_dates(text), text)

    @settings(max_examples=150, deadline=None)
    @given(utc_instants, weekday_alias(), st.sampled_from(["this", "This", "this coming"]))
    @example(posted=datetime(2025, 1, 1, tzinfo=UTC), alias=(2, "Weds"), this="this")
    def test_this_weekday_is_the_next_one_from_the_pacific_publication_date(self, posted, alias, this):
        """'This Friday' is the first Friday on/after the *Pacific* publication date
        (cb13993/4b6dc9a campus-day bucketing): posted_at is UTC, so an evening post already
        carries the next UTC date. Exactly one day in the surrounding fortnight qualifies."""
        weekday, name = alias
        reference = posted.astimezone(PACIFIC).date()
        src = {"posted_at": posted.isoformat()}
        text = f"Boba social {this} {name}!"
        supported = {reference + timedelta(days=k) for k in range(-7, 14)
                     if semantic._day_supported(reference + timedelta(days=k), text, src)}
        self.assertEqual({reference + timedelta(days=(weekday - reference.weekday()) % 7)}, supported)

    @settings(max_examples=150, deadline=None)
    @given(st.dates(date(2025, 1, 1), date(2027, 12, 24)), st.integers(0, 6), st.data())
    def test_a_consistent_weekday_range_supplies_each_day(self, first, length, data):
        """weekday_range_dates: 'Fri, Oct 9 - Sun, Oct 11' supplies every day of a short range
        whose printed weekdays match; a mislabeled range supplies nothing."""
        last = first + timedelta(days=length)
        assume(first.year == last.year)

        def endpoint(day: date, weekday: int) -> str:
            return f"{data.draw(st.sampled_from(WEEKDAY_ALIASES[weekday]))}, {MONTH_NAMES[day.month][0]} {day.day}"

        text = f"{endpoint(first, first.weekday())} - {endpoint(last, last.weekday())}"
        expected = {((first + timedelta(days=k)).month, (first + timedelta(days=k)).day) for k in range(length + 1)}
        self.assertEqual(expected, set(ed.weekday_range_dates(text, year=first.year)))
        wrong = f"{endpoint(first, (first.weekday() + 1) % 7)} - {endpoint(last, last.weekday())}"
        self.assertEqual({}, ed.weekday_range_dates(wrong, year=first.year))

    @settings(max_examples=100, deadline=None)
    @given(st.integers(2025, 2027), st.integers(1, 6), st.integers(0, 6))
    @example(year=2025, length=1, before_new_year=0)
    def test_a_weekday_range_over_new_year_supplies_each_day(self, year, length, before_new_year):
        """weekday_range_dates generalized across the year boundary."""
        first = date(year, 12, 31) - timedelta(days=min(before_new_year, length - 1))
        last = first + timedelta(days=length)
        names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
        text = (f"{names[first.weekday()]}, {MONTH_NAMES[first.month][0]} {first.day} - "
                f"{names[last.weekday()]}, {MONTH_NAMES[last.month][0]} {last.day}")
        self.assertIn((12, 31), ed.weekday_range_dates(text, year=first.year), text)


class PacificOffsetsAndDst(unittest.TestCase):
    DECOYS = ["Sunset hike up Mt. Rubidoux", "HanWave FALL MT", "Middle Eastern Student Center",
              "Taco night on Central Ave", "Club EST. 2009", "Soirée et danse", "Mountain biking club"]

    @settings(max_examples=120, deadline=None)
    @given(campus_days, st.integers(1, 12), st.lists(st.sampled_from(DECOYS), max_size=3))
    def test_zone_like_words_never_lift_the_pacific_offset_check(self, day, hour, decoys):
        """f95d638: 'Mt.', 'MT', 'EST. 2009', 'Central Ave', 'et' do not name a zone, so a
        timed occurrence must carry the Pacific offset of its own date: the right offset is
        accepted and the other DST offset (an hour off) is rejected, on every date."""
        text = f"{' '.join(decoys)} Workshop {MONTH_NAMES[day.month][-1]} {day.day}, {day.year} at {hour} PM"
        self.assertEqual([], semantic._named_zones(text))
        local = datetime.combine(day, time(hour % 12 + 12), PACIFIC)
        good = occurrence(text, local.isoformat(), None, all_day=False)
        semantic.validate_occurrence(good, occurrence_source(text))
        other = timezone(local.utcoffset() + timedelta(hours=-1 if local.dst() else 1))  # the other DST offset
        wrong = occurrence(text, local.replace(tzinfo=other).isoformat(), None, all_day=False)
        with self.assertRaisesRegex(ValueError, "offset disagrees"):
            semantic.validate_occurrence(wrong, occurrence_source(text))

    @settings(max_examples=100, deadline=None)
    @given(st.sampled_from([("ET", "America/New_York"), ("Eastern Time", "America/New_York"),
                            ("CT", "America/Chicago"), ("Central Time", "America/Chicago"),
                            ("MT", "America/Denver"), ("Mountain Time", "America/Denver")]),
           campus_days, st.integers(1, 11))
    def test_a_zone_printed_for_the_time_allows_that_zones_offset_on_that_date(self, zone, day, hour):
        """f95d638: a zone printed for a time ('5 PM ET') may use that zone's offset for that
        date, never the zone's other DST offset."""
        from zoneinfo import ZoneInfo
        label, name = zone
        text = f"Webinar {MONTH_NAMES[day.month][-1]} {day.day}, {day.year} at {hour} PM {label}"
        self.assertTrue(semantic._named_zones(text))
        local = datetime.combine(day, time(hour + 12), ZoneInfo(name))
        semantic.validate_occurrence(occurrence(text, local.isoformat(), None, all_day=False), occurrence_source(text))

    @settings(max_examples=150, deadline=None)
    @given(campus_days, st.booleans())
    def test_an_all_day_occurrence_ends_at_the_next_pacific_midnight(self, day, end_written_as_2359):
        """A date-only deadline is all-day: it runs to the next local midnight, which carries
        that next date's own Pacific offset (DST-safe), whether the model left ends_at empty
        or wrote it as 23:59:59. (The site's 11:59 PM sort key is the SQL column events.sort_at.)"""
        text = f"Applications due {MONTH_NAMES[day.month][-1]} {day.day}, {day.year}"
        ends = pacific_iso(day, time(23, 59, 59)) if end_written_as_2359 else None
        item = occurrence(text, pacific_iso(day, time(0)), ends, all_day=True, title="Applications due")
        semantic.validate_occurrence(item, occurrence_source(text))
        self.assertEqual(pacific_iso(day, time(0)), item["starts_at"])
        self.assertEqual(pacific_iso(day + timedelta(days=1), time(0)), item["ends_at"])

    @settings(max_examples=150, deadline=None)
    @given(campus_days)
    @example(day=date(2025, 3, 9))
    @example(day=date(2026, 11, 1))
    def test_an_all_day_start_written_as_2359_normalizes_on_every_date(self, day):
        """The code's own rule: an all-day 23:59:59 start 'has one reading: midnight on the
        first day', on every date including DST transitions."""
        text = f"Applications due {MONTH_NAMES[day.month][-1]} {day.day}, {day.year}"
        item = occurrence(text, pacific_iso(day, time(23, 59, 59)), None, all_day=True, title="Applications due")
        semantic.validate_occurrence(item, occurrence_source(text))
        self.assertEqual(pacific_iso(day, time(0)), item["starts_at"])

    @settings(max_examples=150, deadline=None)
    @given(campus_days, st.integers(12, 23), st.sampled_from(["{h}PM-12AM", "{h} PM – 12 AM", "{h}pm to 12am"]))
    def test_a_printed_midnight_end_moves_to_the_next_pacific_day(self, day, hour, form):
        """midnight_end: 'September 19, 2026 5PM-12AM' with a same-day 00:00 end becomes
        00:00 of the next Pacific day (correct offset across DST), later than the start, and
        repairing again changes nothing."""
        text = f"{MONTH_NAMES[day.month][-1]} {day.day}, {day.year} " + form.format(h=hour - 12 or 12)
        start, invalid_end = pacific_iso(day, time(hour)), pacific_iso(day, time(0))
        repaired = ed.midnight_end(text, start, invalid_end)
        expected = datetime.combine(day + timedelta(days=1), time(0), PACIFIC)
        self.assertEqual(expected.astimezone(UTC).isoformat(), repaired)
        self.assertGreater(datetime.fromisoformat(repaired), datetime.fromisoformat(start))
        self.assertEqual(repaired, ed.midnight_end(text, start, repaired))

    @settings(max_examples=200, deadline=None)
    @given(token_soup, campus_days, st.integers(0, 23), st.integers(0, 23))
    def test_midnight_end_only_ever_adds_one_day(self, text, day, start_hour, end_hour):
        """midnight_end repairs nothing but a same-day midnight end: whatever the text, it
        returns ends_at unchanged or exactly one Pacific day later."""
        start, end = pacific_iso(day, time(start_hour)), pacific_iso(day, time(end_hour))
        result = ed.midnight_end(text, start, end)
        next_day = datetime.combine(day + timedelta(days=1), time(end_hour), PACIFIC)
        self.assertIn(datetime.fromisoformat(result), {datetime.fromisoformat(end), next_day})

    @settings(max_examples=60, deadline=None)
    @given(campus_days, st.integers(0, 60), st.sets(st.integers(0, 6), min_size=1, max_size=4))
    def test_schedule_expansion_keeps_pacific_wall_clock_across_dst(self, first, span, weekdays):
        """expand_schedule: each session of 'Mon, Wed 10am-2pm' runs 10:00-14:00 Pacific wall
        time with that date's Pacific offset, including weeks that cross a DST change."""
        last = first + timedelta(days=span)
        names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
        text = (f"Open {MONTH_NAMES[first.month][-1]} {first.day}, {first.year} through "
                f"{MONTH_NAMES[last.month][-1]} {last.day}, {last.year}\n"
                f"{', '.join(names[w] for w in sorted(weekdays))} 10am-2pm")
        assessment = {"kind": "service_schedule", "date_evidence": [{"field": "ocr_text", "quote": text}],
                      "activity_evidence": [{"field": "ocr_text", "quote": text}]}
        schedule = {"title": "Office hours", "location": "", "first_day": first.isoformat(),
                    "last_day": last.isoformat(), "weekdays": sorted(weekdays),
                    "windows": [{"start": "10:00", "end": "14:00"}]}
        sessions = semantic.expand_schedule(schedule, occurrence_source(text), assessment)
        expected_days = [first + timedelta(days=k) for k in range(span + 1)
                         if (first + timedelta(days=k)).weekday() in weekdays]
        self.assertEqual([pacific_iso(d, time(10)) for d in expected_days], [s["starts_at"] for s in sessions])
        for session in sessions:
            start, end = (datetime.fromisoformat(session[k]) for k in ("starts_at", "ends_at"))
            self.assertEqual(start.utcoffset(), start.replace(tzinfo=PACIFIC).utcoffset())
            self.assertEqual(timedelta(hours=4), end - start)


class CampusDayBucketing(unittest.TestCase):
    @settings(max_examples=200, deadline=None)
    @given(utc_instants, st.integers(-4 * 24 * 60, 4 * 24 * 60), offsets, offsets, st.booleans())
    def test_event_relevance_uses_the_pacific_day_and_exclusive_ends(self, now, delta_minutes, zone_a, zone_b, has_end):
        """cb13993/4b6dc9a + bb563de: an event stays listed through its end, judged by the
        Pacific calendar day of 'now' whatever offset either timestamp is written in. A
        start-only event is today's if it starts on today's Pacific date; an end is
        exclusive, so an end at today's Pacific midnight finished yesterday."""
        instant = now + timedelta(minutes=delta_minutes)
        today = now.astimezone(PACIFIC).date()
        local = instant.astimezone(PACIFIC)
        if has_end:
            row = {"starts_at": render(instant - timedelta(hours=30), zone_a), "ends_at": render(instant, zone_b)}
            expected = local.date() > today or (local.date() == today and local.time() > time(0))
        else:
            row = {"starts_at": render(instant, zone_b)}
            expected = local.date() >= today
        self.assertIs(expected, publication._event_relevance(row, render(now, zone_a)))

    @settings(max_examples=150, deadline=None)
    @given(utc_instants, st.sampled_from([("today", 0), ("tonight", 0), ("tomorrow", 1)]))
    def test_today_and_tomorrow_count_from_the_pacific_publication_date(self, posted, word):
        """cb13993-style bucketing in the validator: 'today'/'tonight'/'tomorrow' resolve
        from the post's Pacific date, not the UTC date in posted_at, and name one day only."""
        name, offset = word
        reference = posted.astimezone(PACIFIC).date()
        src = {"posted_at": posted.isoformat().replace("+00:00", "Z")}
        text = f"Boba social {name} at 7pm"
        supported = {reference + timedelta(days=k) for k in range(-3, 4)
                     if semantic._day_supported(reference + timedelta(days=k), text, src)}
        self.assertEqual({reference + timedelta(days=offset)}, supported)

    @settings(max_examples=200, deadline=None)
    @given(utc_instants, st.integers(1, 12), st.integers(1, 31))
    def test_a_yearless_date_is_its_upcoming_or_nearest_occurrence(self, posted, month, day):
        """_day_supported year rollover: a yearless 'May 27' is its next occurrence on/after the
        Pacific publication date, or the nearest one; never two future years ('May 27' posted
        May 26, 2026 is never May 27, 2027) and never more than a year away."""
        assume(valid(month, day) and (month, day) != (2, 29))
        reference = posted.astimezone(PACIFIC).date()
        text = f"Club fair {MONTH_NAMES[month][-1]} {day}"
        src = {"posted_at": posted.isoformat()}
        accepted = {date(y, month, day) for y in range(reference.year - 2, reference.year + 3)
                    if semantic._day_supported(date(y, month, day), text, src)}
        upcoming = min(date(y, month, day) for y in (reference.year, reference.year + 1)
                       if date(y, month, day) >= reference)
        self.assertIn(upcoming, accepted)
        self.assertLessEqual(len([d for d in accepted if d >= reference]), 1)
        self.assertTrue(all(abs((d - reference).days) <= 366 for d in accepted))

    @settings(max_examples=100, deadline=None)
    @given(st.sampled_from([2024, 2028, 2032]), utc_instants)
    @example(leap_year=2024, posted=datetime(2026, 1, 2, tzinfo=UTC))
    def test_day_supported_returns_a_bool_for_every_valid_day(self, leap_year, posted):
        """_day_supported is a predicate: it answers True/False for any real calendar day."""
        result = semantic._day_supported(date(leap_year, 2, 29), "Leap day party Feb 29", {"posted_at": posted.isoformat()})
        self.assertIsInstance(result, bool)

    @settings(max_examples=200, deadline=None)
    @given(utc_instants, utc_instants, offsets, offsets, st.integers(0, 72))
    def test_staleness_compares_instants_not_written_offsets(self, posted, ends, zone_a, zone_b, grace_hours):
        """was_stale_when_posted: an event is stale exactly when it ended more than the grace
        before posting, however posted_at and ends_at are written."""
        grace = timedelta(hours=grace_hours)
        result = ed.was_stale_when_posted({"posted_at": render(posted, zone_a)}, render(ends - timedelta(hours=1), zone_b),
                                          render(ends, zone_b), grace)
        self.assertIs(ends < posted - grace, result)

    @settings(max_examples=200, deadline=None)
    @given(utc_instants, offsets, offsets)
    def test_timestamps_and_session_keys_ignore_the_written_offset(self, instant, zone_a, zone_b):
        """normalize_timestamptz/_session_keys (d27f460 session IDs keyed by UTC start minute):
        one instant written with any offset normalizes to one UTC value and one session key;
        a timestamp without an offset is refused."""
        a, b = render(instant, zone_a), render(instant, zone_b)
        self.assertEqual(ed.normalize_timestamptz(a), ed.normalize_timestamptz(b))
        self.assertEqual(ed.normalize_timestamptz(a), ed.normalize_timestamptz(ed.normalize_timestamptz(a)))
        self.assertIsNone(ed.normalize_timestamptz(instant.replace(tzinfo=None).isoformat()))
        later = render(instant + timedelta(hours=2), zone_b)
        self.assertEqual(publication._session_keys([{"starts_at": a}, {"starts_at": later}]),
                         publication._session_keys([{"starts_at": b}, {"starts_at": later}]))


class NoCrashes(unittest.TestCase):
    @staticmethod
    def parse_everything(text: str) -> None:
        src = {"posted_at": "2026-10-05T17:00:00Z"}
        assert isinstance(ed.evidence_dates(text), set)
        assert isinstance(ed.weekday_range_dates(text, year=2026), dict)
        assert ed.time_range(text) is None or len(ed.time_range(text)) == 2
        assert semantic._named_weekdays(text) <= set(range(7))
        assert isinstance(semantic._named_zones(text), list)
        assert isinstance(semantic._clock_supported(time(18), text), bool)
        assert isinstance(semantic._day_supported(date(2026, 10, 9), text, src), bool)
        assert isinstance(ed.midnight_end(text, "2026-10-09T18:00:00-07:00", "2026-10-09T00:00:00-07:00"), str)

    @settings(max_examples=200, deadline=None)
    @given(st.one_of(st.text(max_size=80), token_soup,
                     st.lists(st.one_of(st.sampled_from(TOKENS), st.text(max_size=3))).map("".join)))
    def test_date_parsers_never_raise_on_arbitrary_text(self, text):
        """No exceptions on arbitrary caption/OCR text (letters Python's IGNORECASE folds to
        ASCII are covered by the expected failure below)."""
        assume(not any(char in text for char in CASEFOLD_TWINS))
        self.parse_everything(text)

    @settings(max_examples=200, deadline=None)
    @given(st.sampled_from(["April", "August", "Sept", "September", "Sat", "Sun", "Tues", "Friday", "Thursday"]),
           st.integers(1, 28), st.sampled_from(CASEFOLD_TWINS), st.sampled_from(["{w} {d}", "{d} of {w}", "this {w}"]))
    @example(word="April", day=5, twin="\u0131", form="{w} {d}")
    @example(word="August", day=5, twin="\u017f", form="{w} {d}")
    def test_date_parsers_never_raise_on_casefold_twin_letters(self, word, day, twin, form):
        """No-crash generalized to letters that IGNORECASE folds onto ASCII."""
        plain = {"ſ": "s", "ı": "i", "İ": "i", "K": "k"}[twin]
        assume(plain in word.lower())
        index = word.lower().index(plain)
        self.parse_everything(form.format(w=word[:index] + twin + word[index + 1:], d=day))


if __name__ == "__main__":
    unittest.main()
