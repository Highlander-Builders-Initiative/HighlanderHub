# Labeling guide for the assessment test set

`tests/fixtures/assessment_golden.json` holds real Instagram posts with the
answer the assessment step *should* give. This guide is the specification
those answers follow. The prompt in `content_assessment.py` is one attempt to
implement it; when the two disagree, the guide decides, and a disagreement
worth keeping becomes a change to the guide first.

## The question

People open HighlanderHub to answer "what can I go to?" and, second, "what
do I need to do by when?" Every listing must pass one test:

> Can a UCR student act on this listing without leaving the site to work out
> the basics: go here on this day (ideally at this time and place), or do
> this by this date?

A real event can still fail the test. A roundup saying "Dance showings Nov 20
to Dec 4, more info on our website" names an event but not when to go, so it
is a pointer, not a listing. A post can pass for one item and fail for
another: list what passes and leave out the rest.

Judge only from what the assessment step sees: the caption, the OCR text of
each slide, and the local publication date. If the flyer image clearly says
more than its OCR captured, label from the text anyway and add the flag
`text_missing_info`. The test measures the prompt, which cannot see pixels.

Judge as of the moment it was posted, not today. A post about next Friday's
meeting is an activity even if that Friday is now past.

## Kinds

Published (they make calendar listings):

- **activity**: the post invites the reader to attend or take part in a
  specific occasion on a date it gives (or a relative date: "tonight", "this
  Friday"). Meetings, socials, workshops, games, performances, screenings,
  trips, tabling, live online sessions, conferences and festivals. Nothing
  runs longer than 7 days as one listing: an exhibition's run is not a
  listing, but its opening reception or artist talk is. A dated club
  meeting with no clock time is still an activity (date only). A call for volunteers,
  vendors or performers at a dated occasion is an activity titled for the
  role ("Fall Festival Volunteers").
  - A recap or spotlight that ends with a specific next date ("next GM is
    Nov 23", "see you at Nooners 11/18") is an invitation: list that date.
  - A standing pattern plus one named day ("we meet every Thursday, see you
    Thursday!") lists that one day.
- **deadline**: a dated cutoff to act: apply by, register by, submit by,
  nominations due, add/drop. A program pitch that prints its application
  deadline is a deadline, not an application. An "RSVP by" or "register by"
  for an event in the same post is a detail of that event, not a separate
  deadline listing. A separate action in the same post (a scholarship, a
  committee application, a ride form for a later trip) is its own deadline
  listing. A post with both activities and deadlines takes the kind of its
  main item and lists both; put the other kind in `also_ok`.
  - When the event itself has no date, its "register by" is the listing:
    it is the only thing a student can act on.
  - A call for presenters or proposals is a deadline at the submission
    cutoff, not an activity on the occasion's date.
  - A table of cutoffs that differ only by option (carrier, shipping speed,
    payment plan) is one listing at the cutoff the post headlines; the
    table is detail. Different actions remain separate listings.
  - Not deadlines: donation appeals ("give before midnight"), staff or
    faculty job postings (their "priority deadline" included), and store
    promotions (a discount code's expiry, a giveaway or drawing's entry
    cutoff, a prize-claim cutoff). Student jobs, internships, and
    student-leader or club-officer applications with a dated cutoff are
    deadlines.
- **service_schedule**: an office, facility or service's hours (advising,
  pantry, library, tutoring center) with dates and times. Sessions a club
  holds for people to join (runs, practices) are activities, not services.

Dropped (no listings):

- **announcement**: information, not an invitation. This includes:
  - coverage *about* an occasion: reviews, press, features, interviews,
    spotlights, "check out this article";
  - reports that invite no one: recaps, photo dumps, thank-yous,
    year-in-reviews, results, a team or staff trip ("Business trip for the
    staff");
  - a video, episode or post being released ("new episode out Friday");
  - "we're open today / come by" with no hours and no special occasion;
  - awareness months and weeks, holidays, greetings, closures;
  - board introductions, merch, giveaways, discount codes and other store
    promotions, generic resource notices. A sale held at a venue on its
    printed dates (a surplus sale) is still an activity;
  - a standing pattern with no dates ("we meet every Monday") and no
    specific first session;
  - a date range that only says something happens *sometime* within it
    (end-of-quarter showings, "recruitment 10/5-10/8" with no schedule). A
    range is a listing only when the thing runs the whole time and lasts at
    most 7 days: a festival, fair, conference, retreat, hackathon or trip.
    A longer run (an exhibition, an 11-day "Finals Week Stress Relief") is
    an announcement; list a specific occasion inside it (an opening
    reception, one performance or study session) instead;
  - anything aimed at people who are not UCR students, even with a dated
    cutoff: scholarships and programs for high-school, community-college or
    prospective students, K-12 outreach, sessions only for members of other
    schools, invite-only rounds. Leave those sessions out of a lineup that
    has open ones;
  - someone else's off-campus event that the post only promotes: a pro
    boxer's own fight, an outside conference, recruiting session or open
    mat with no club trip. The poster is a campus group, so its own
    off-campus plans in the first person ("join us at", "we are hosting",
    "we compete", "ride with us") stay activities.
- **application**: a pitch for a program, fellowship, internship, cohort or
  membership with no dated cutoff.
- **uncertain**: a careful human reading the same text could not tell what
  happens when: dates missing or ambiguous, OCR too garbled, times that
  conflict without a correction, or a weekday that contradicts its date
  ("Tuesday, December 2" when Dec 2 is a Wednesday). Leave such a session
  out; the post is uncertain only if nothing else remains.

When two kinds would publish the same listings, put the second in `also_ok`. Never
mix a published kind with a dropped one there: decide whether the post
publishes, and lower `confidence` if that is the hard part
(for example a pantry's single dated session: `service_schedule`, also
`activity`). Drop kinds are scored together for the main metric; the exact
drop kind is secondary.

Fundraising is a downstream policy, not the prompt's job. Label an
attendable bake sale as an activity and flag it `fundraiser`; another rule
removes it later, and the test should not punish the prompt for it. Audience
and distance have no downstream rule, so the labels apply them. A far-away
event a UCR group hosts, competes in or takes a group to (a club ski trip)
passes the test: list it and flag it `far_from_campus` when it is outside
the Inland Empire; the flag is a note, and nothing removes the listing. When
a flag fits only some listings, put it on those listings
(`"flags": ["fundraiser"]` inside the listing) instead of the whole post.

## Listings

One listing per separately attendable session. For each:

- `title`: short and specific, as a calendar would show it.
- `start`: local Pacific time, `YYYY-MM-DD HH:MM`, or `YYYY-MM-DD` when no
  clock time is printed (all day).
- `end`: same form; `null` when no end is printed. For a date-only range, the
  last day (inclusive), e.g. a three-day festival on Oct 9 to 11 is
  `start 2026-10-09`, `end 2026-10-11`.
- `location`: the venue as printed, or `""`.

Never infer AM/PM, an end time, or a year the text doesn't support. No
listing starts more than 300 days after the post: one that does has the
wrong year (a caption typo "December 18th, 2025" on a Nov 2026 post is not
Dec 2027). A clock
range with no AM/PM anywhere ("3:30-4:30") makes that listing date only. A
yearless date is its next occurrence on or after the post date, or the
nearest one for something already running. Relative dates resolve from the
local publication date. A lineup for "this week" is dated within the week of
the post (Sunday first). Leave out sessions that ended before the post went
up; keep one still under way. An academic "Week 3" is never turned into dates.

A deadline has one listing at the cutoff (`start` only). Recurring service
hours with a bounded date range use `schedule` instead of listings:
`{"first_day", "last_day", "weekdays" (0=Mon), "windows": [["10:00","14:00"]]}`.
When the hours differ by weekday, give a list of schedules, one per pattern.
The model can return only one schedule, so such a post scores as a miss
until the output format grows; that miss is real.

## Fields

```json
{
  "kind": "activity",
  "also_ok": [],
  "listings": [{"title": "…", "start": "2026-10-03 18:00", "end": null, "location": "HUB 302"}],
  "schedule": null,
  "flags": [],
  "confidence": "high",
  "notes": "one line: why"
}
```

Flags: `text_missing_info`, `fundraiser`, `far_from_campus`, `ocr_garbled`,
`policy_question` (the guide doesn't settle it; say how in `notes`). A
listing may carry its own `flags`.
Confidence is `high`, `medium` or `low`; low means a second look is needed.
