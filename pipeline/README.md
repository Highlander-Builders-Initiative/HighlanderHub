# Event ingestion pipeline

`python pipeline/run.py` runs gradual event retention, Apify post collection, all-slide
Google Vision OCR, grounded Gemini event assessment/publication, and event
reconciliation. Publication retains the existing evidence, deduplication,
admin-lock, deletion and notification rules. Failed collection still processes
the saved archive; partial collection permits extraction of newly saved posts.

## Migrations come first

Every migration from `20261204010000_migration_ledger.sql` on ends with
`select public.record_migration('<its version>');`. The first stage,
`supabase.migrations`, compares that ledger with `supabase/migrations/` and
stops the run, naming each file to apply, when this checkout's code needs a
migration the database lacks; the production app build does the same
(`scripts/check-migrations.mjs`). Both, and `npm test`, refuse a migration
whose last statement outside comments is not its own record call. No role can
write the ledger table directly; only applying a migration adds a row. Older notes below that say "apply X before deploying"
predate the ledger.

## GitHub Actions: every eight hours

Each run first deletes at most 50 oldest unlocked, non-manual events that ended
more than 30 days ago (using the later of start/end). It then removes up to
3000 unused `event-flyers` files through the Storage API, in batches of 500.
A file is unused when no event, submission or story points at it, and it is
2+ days old with its post's assessment complete, or 14+ days old whatever the
post's state; that covers failed or never-assessed posts and files from the
dropped stories pipeline. Other buckets are untouched. The free plan holds
1 GB; on 2026-11-14 the bucket held 3.1 GB, 2.7 GB of it slides no listing
showed, because extraction then stored every slide of every post.

Apply `supabase/migrations/20261114000000_old_event_flyers_speedup.sql` and
`20261114010000_unused_event_flyers.sql` before deploying the worker.
`20261114020000_shown_event_flyers_only.sql` stops protecting the other
slides of a live event's post; it is safe to apply before or after.
Retention has its own stage: a failure is reported while collection and
publication continue, and leftover files retry next run. Source/OCR caches,
checkpoints, admin deletion markers and notification history remain intact.

Extraction stores no flyers. Each published row names its chosen slide's
fixed bucket path; publication checks those paths in one call (the
`Event flyers:` log line) and uploads the missing ones from the CDN URL
extraction just read. A slide retention deleted is uploaded again the same
way when a reassessment picks it; when Instagram's copy has expired the row is
published without an image. A failed check stops publication rather than
writing rows that name unstored files. Flyers are stored as Instagram served
them; only a file over the bucket's 5 MB limit is re-encoded to fit.
Preview currently eligible files (no deletions) with
`python pipeline/event_retention.py --dry-run`.

The last stage, `supabase.usage`, logs database and file-storage size
(`Supabase usage:`) against the Free plan's 500 MB and 1 GB and fails the run
at 80% of either, so GitHub's failure email arrives before the project is
restricted. Apply `20261118000000_project_usage.sql` before deploying it.
Egress (5 GB a month) is not visible to SQL: the largest reader is the full
`source_assessments` read at publication (~5 MB compressed in November 2026);
recheck and reconcile read only the assessments they need.

`.github/workflows/scrape.yml` schedules `0 */8 * * *`: **00:00, 08:00 and 16:00
UTC**, with manual **Run workflow** support. GitHub schedules are best-effort.
The workflow must be on the repository's default branch for cron to run.
Concurrent workflow runs are serialized. Disable any old local launchd/cron
schedule before enabling this workflow against the same database.

Set these repository **Actions secrets**:

| Secret | Purpose |
| --- | --- |
| `APIFY_TOKEN` | Apify API token with access to run the actor and read its dataset |
| `SUPABASE_URL` | Existing project URL |
| `SUPABASE_SERVICE_KEY` | Existing service-role key |
| `GOOGLE_VISION_API_KEY` | Existing Vision key: first 1,000 OCR attempts each month |
| `GOOGLE_VISION_API_KEY_SECONDARY` | Optional second allowance: up to 1,000 OCR attempts each month |
| `GOOGLE_VISION_API_KEY_TERTIARY` | Optional third allowance: up to 1,000 OCR attempts each month |
| `GOOGLE_VISION_API_KEY_PRIMARY` | Newer Vision key: all remaining OCR attempts, including paid usage |
| `GEMINI_API_KEY` | Gemini assessment; alternatively use Vertex AI below |
| `PIPELINE_CACHE_KEY` | 32 random bytes encoded as 64 lowercase hex characters; encrypts private recovery state and diagnostics |

For Vertex AI instead of `GEMINI_API_KEY`, set `GOOGLE_CLOUD_PROJECT` and
`GOOGLE_APPLICATION_CREDENTIALS_B64` (base64 service-account JSON). Credentials
are decoded only when needed. No Instagram account, cookies, browser, password,
`IG_USERNAME` or `IG_SESSION_FILE_B64` is required.

Create the secret from the downloaded JSON key with `base64 -i service-account.json`
on macOS, or `base64 -w 0 service-account.json` on Linux. Paste the complete
output into the Actions secret; whitespace and missing trailing `=` padding are
accepted by the workflow, but the decoded value must still be a service-account
JSON object.

The service account identified by the key's `client_email` must have
`aiplatform.endpoints.predict` on the project named by `GOOGLE_CLOUD_PROJECT`.
The Vertex AI User role (`roles/aiplatform.user`) includes this permission;
a custom role can grant only the permissions needed. See Google's
[access-control guide](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/access-control).
A valid JSON key alone does not grant model access. A `403 IAM_PERMISSION_DENIED`
for this permission requires fixing the service account's access on that target
project; changing base64 formatting or rerunning the job will not resolve it.

### Every image in a post

OCR and QR scanning read every carousel image in order, including video cover
images. Each slide retains its own evidence field and can become the flyer. A failure
on any slide keeps the post retryable; completed image work is reused on retry.
Temporary Vision service, rate-limit, and network failures get up to three
attempts per image, waiting 1 then 2 seconds. This includes per-image errors
inside HTTP 200 responses. Every attempt reserves usage; permanent API errors
(including permission denials) fail immediately. Exhausted retries still leave
the post failed and its completed slides saved for the next run.
An expired image URL is the exception: saved posts are never re-requested, so
the post is recorded as `expired_media` and skipped rather than failing every
run. It publishes nothing new, its earlier listing (if any) keeps its support,
and it is read again only if its saved URL is refreshed. Apply
`supabase/migrations/20260926000000_post_extractions_expired_media.sql` so the
durable extraction cache accepts this status; until then only the local cache
records it.
Version 3 reopens saved first-slide extractions on the next normal extraction run,
reuses their OCR, and reads the remaining saved images. This can increase OCR
usage and reassess saved posts; it does not refresh their Instagram snapshots.

### Reviewed OCR corrections

When a saved flyer proves an OCR error, `assessed_events.record_review` accepts
an attributed `ocr_corrections` mapping for existing `slide_N_ocr` fields. Keep
the raw source and its fingerprint unchanged; validate the reviewed result and
its citations against `assessment_source(payload)`. Publication uses the
corrected text for date expansion and per-session policy checks. Caption
overrides, unknown slides and empty corrections are rejected.

The saved assessment carries the review across machines without another OCR
or model request. A source-text change or explicit assessment refresh expires
it. Inspect the actual flyer before recording a correction: joined text such
as `10/211:59pm` cannot safely establish October 2 versus October 21 by itself.
Saving a local review does not publish it; use the normal guarded publication
path to update durable source support and event rows.

### Monthly Vision key switching

Apply `supabase/migrations/20260921000000_vision_ocr_usage.sql` before running the
updated pipeline. Set `GOOGLE_VISION_API_KEY` and `GOOGLE_VISION_API_KEY_PRIMARY`
in Actions secrets and in `pipeline/.env` for local runs. Both keys are required.
Despite its name, the `_PRIMARY` secret is the overflow key; the database's
`primary` slot counts attempts on `GOOGLE_VISION_API_KEY`.

For two additional keys, also apply
`supabase/migrations/20260925000000_add_vision_ocr_keys.sql` and set
`GOOGLE_VISION_API_KEY_SECONDARY` and `GOOGLE_VISION_API_KEY_TERTIARY` in
Actions secrets and `pipeline/.env`. These slots are optional; unset slots are
skipped. All configured keys must differ. The migration preserves existing counts.

The first 1,000 image OCR attempts of each calendar month use `GOOGLE_VISION_API_KEY`.
Then each configured secondary and tertiary key receives up to 1,000 attempts,
in that order. Once these allowances are exhausted, `GOOGLE_VISION_API_KEY_PRIMARY`
handles every remaining attempt, **continuing paid usage** even after that key
reaches 1,000. Months are determined by the database clock in
`America/Los_Angeles`; the next month starts with `GOOGLE_VISION_API_KEY` again.

Supabase's private `vision_ocr_usage` table shares counters between local runs
and GitHub Actions. Atomic reservations happen before each request, so concurrent
runs cannot both claim the last primary allowance. Failed or uncertain requests
keep their reservation conservatively. Cached OCR and image-download failures
consume no reservations. If accounting is unavailable, new OCR fails and stays
retryable; it never silently bypasses the counter. No keys are stored in this
table or included in request URLs.

This counts **this pipeline's attempts**, not Google's billable usage. Previous
use and other applications are not automatically discovered. Before starting,
include prior usage in the current month's `primary_requests` (for
`GOOGLE_VISION_API_KEY`), `secondary_requests`, or `tertiary_requests` as
appropriate (each capped at 1,000). Stable slots keep their counts when secrets
are replaced; keep the same slot assignments across machines using this database.
Overflow usage is intentionally uncapped and not backfilled.

Google's [free allowances are per billing account](https://docs.cloud.google.com/free/docs/free-cloud-features),
not per API key. Two keys attached to the same billing account do not provide
two free allowances. [Vision pricing](https://cloud.google.com/vision/pricing)
applies after the eligible allowance is consumed.

Optional repository **Actions variables**:

| Variable | Default | Meaning |
| --- | --- | --- |
| `APIFY_POSTS_PER_PROFILE` | `100` | Actor export cap per profile, 1–500 |
| `APIFY_TIMEOUT_SECONDS` | `3600` | Shared collection time allowance in seconds, 60–3600; unfinished paid work resumes next invocation |
| `APIFY_MAX_CHARGE_USD` | `10` | Combined charge ceilings for all batches in one collection cycle; excludes Google API costs |
| `APIFY_DISCOVERY_OVERLAP_SECONDS` | `300` | Discovery overlap behind each successful checkpoint (0–3600 seconds) |
| `APIFY_INCOMPLETE_RETRY_HOURS` | `8` | Wait before retrying a profile whose discovery was incomplete (at least 8 hours) |
| `APIFY_RECHECK_ENABLED` | `false` | Run the deleted-post recheck (lookups were broken through hpix 1.2.27 and again on 1.2.29–1.2.32 from 2026-11-19; 1.2.33 works) |

New collection uses [hpix/instagram-scraper](https://apify.com/hpix/instagram-scraper),
ID `JER1eC8E7teQWMN3p`, pinned to build `1.2.27`, with 1 GB memory.
Single-post lookups (collaboration details and the deleted-post recheck) use
build `1.2.33`: 1.2.27, and from 2026-11-19 builds 1.2.29–1.2.32, report live
posts as deleted.
It requests profile posts and reels, raw media data, and no profile records.
Both `scrape_detailed_data` and `scrape_restricted_posts` are explicitly false:
their documented restricted-post event costs $0.10 per result. Club avatar runs
(`club_avatars.py`) stay on build `1.2.17`, the last one verified for profiles.

`fromDate` accepts only `YYYY-MM-DD`. A verified server-side `custom_functions`
`shouldSkip` checks the native post timestamp against the precise checkpoint
before export/billing. `fromDate` provides the coarse pagination boundary and,
on the pinned build, walks past old pinned posts (the log says `Skipping pinned
post X (taken at T, newer posts follow)`). Build 1.2.25 stopped at them
instead: every row there reports `is_pinned: false`, so a club whose pin
predated the cutoff came back empty. The hooks receive only the raw media node
(no profile, no position), so the walk cannot be steered per profile from our
side; `shouldContinue` always returns true. Unknown or malformed timestamps are
exported for validation rather than silently skipped. If the actor exports
anything older than the precise paid cutoff, collection halts.

Since 1.2.25 each row's raw `data` is Instagram's v1 media object (`pk`,
`code`, `taken_at`, `user`, `caption.text`, `coauthor_producers`,
`carousel_media`, `image_versions2`), the same shape individual-post lookups
return. hpix guarantees only the mapped `metadata` block and warns that raw
data follows Meta's API. Raw data is still needed for carousel slides and the
exact media ID, so `hpix_contract.hpix_item` requires every row to agree with
`metadata` on shortcode, media ID, timestamp, owner, caption and video flag.
A missing field or any disagreement fails the row; if no row in a batch
validates, collection halts rather than spending on later batches.

The v1 feed lists accepted coauthors by numeric ID only, apart from invited
ones. A post owned by someone else counts for the club when the club is its
owner or an accepted coauthor, matched by handle or, when no handle is given,
by the roster's `instagram_user_id`. A new post whose owner differs from the
requested club, and whose coauthors do not include the club's roster ID, gets
one individual-post lookup per shortcode in that batch to recover accepted
coauthors. Saved media IDs skip enrichment and processing. Details must
preserve the exact media ID, shortcode and timestamp and pass the same
ownership and media validation. A valid unrelated repost is skipped; a feed
containing only unrelated reposts cannot establish ownership coverage. Multiple
club associations are not yet persisted: the archive still stores one routing
handle per media ID. Since 2026-10-30 individual-post lookups answer "Deleted or
restricted post" for live posts on every build, so a club whose batch needs one
stays incomplete and is retried; most collaborations no longer need one.

A profile advances only after `Finished scraping posts`, durable archival, and
no failure or cap. Null/error profile rows override completion, even if the
actor run says `SUCCEEDED`. `Scraped N/N posts` also prevents checkpoint advance.
That log counter counts emitted posts, so heavy `shouldSkip` filtering can hide
a truncated feed walk below the apparent cap. The whole-date `fromDate` bounds
the walk during routine discovery; exhaustive backfill coverage still requires
independent verification when skipped nodes could exhaust the cap.
No automatic quarantine follows a lookup failure: known real accounts failed
in the evaluation. Check failed clubs again on the normal eight-hour cadence;
use the diagnostic errors to investigate roster problems.

Already-paid official (`apify/instagram-post-scraper`, build `0.0.599`) and
legacy runs are still resumed and ingested with their own adapters and billing
checks. Official runs retain `no_items` plus explicit completion as the sole
benign error case. New paid starts use hpix. Tokens stay in Authorization headers.

The previous actor, `sones/instagram-posts-scraper-lowcost`
(`Y5mzw9TLFReI0d6gQ`), treated its `newerThan` as a pagination hint and exported
old boundary-page posts: of 5,199 billed items on 2026-09-20, 5,160 were
flagged `is_newer_than_cutoff: false`, reaching back to 2016. Its datasets also
used flattened `image_url` fields and rounded `pk` past 2**53. Both shapes are
still read so already-paid datasets stay ingestible; the composite `id` takes
precedence over `pk` because only it preserves the exact media ID.
A later test of the same build with `postsPerProfile: 5` returned exactly five
posts per profile, contradicting its documented whole-page soft limit. It
still exported old posts and an old pin; reducing the cap is not a date filter.

## Accounts and incremental collection

Edit `pipeline/accounts.json`; it is now the default roster for collection and
publication. Handles are required; existing numeric Instagram IDs are checked
when present. Accepted coauthors can match the roster, while invited coauthors
and tagged users cannot establish ownership. Public profiles only are supported
by this actor. The old followed-account cache is available only through explicit
`PIPELINE_ACCOUNT_SOURCE=followed`; the scheduled workflow uses `accounts_json`.

Existing Supabase `instagram_post_checkpoints` and `instagram_posts` are reused;
no schema migration is required. A new account activates before its first fetch
and only imports posts from activation onward. Existing accounts keep their
activation and progress, with a five-minute overlap by default. A new deployment therefore
**does not automatically import historical posts**.

The current actor's `onlyPostsNewerThan`, together with `skipPinnedPosts`, filters
exported posts by date. The legacy actor's `newerThan` only controlled pagination.
The adapter also checks each post's timestamp. Discovery groups accounts whose individual cutoffs fall in the
same UTC hour, using the oldest cutoff within that group. Grouping adds less than
an hour of lookback, and an account stalled weeks ago cannot pull current
accounts back with it. This replaces the former shared seven-day/old-event scan.

**Discovery only: saved posts are never scheduled for rechecks.** Each dataset
is checked against the durable `instagram_posts` media IDs. Already saved IDs
are ignored even if Apify returns a changed caption or image URL. Their original
snapshot is preserved, so incidental duplicates cannot trigger an edit-based OCR
or Gemini rerun. A failed durable ID lookup stops collection before starting a
paid actor rather than treating every post as new.

There is no live-event refresh queue, daily post recheck, or separate request to
renew an expired image URL. New posts still receive all-slide OCR, assessment
and publication. Cached results and unfinished processing can be retried from
saved data; that does not request another scrape of the post. If an image expires
before initial extraction succeeds, this policy leaves that post as
`expired_media` until explicit maintenance. Missing posts do not imply cancellation.

The event detail flyer already links to the original Instagram post. Visitors
can use that link to check for edits or cancellations. Opening an event does not
trigger an API refresh; HighlanderHub shows the saved event information.

The five-minute overlap is for discovering new posts near the previous boundary,
not for refreshing known posts. By default an incomplete profile becomes eligible
again after eight hours, retaining its previous checkpoint. Healthy profiles
remain eligible every eight hours. An explicitly configured longer retry interval
still takes precedence; clear an old Actions variable set to `24` to use `8`.

**Zero duplicate Apify charges are not guaranteed.** The current actor has no
known-post exclusion list. Overlap, shared batch cutoffs, and incomplete scans
can return already-saved posts and bill them again. The old actor also billed
historical boundary-page posts. A five-minute overlap can miss posts first exposed by Instagram later than
that overlap; increase it if monitoring shows late visibility.

Raw posts are mirrored before local processing. Failed/aborted/timed-out runs,
missing profiles, malformed records, and profiles
hitting the export limit do not advance the affected checkpoints. Saved valid
posts can still be published, but the workflow exits nonzero. An empty dataset
alone does not prove coverage; the current adapter additionally requires the
explicit per-profile log acknowledgements described above. Unacknowledged
profiles remain incomplete.

A cap failure needs investigation or a larger `APIFY_POSTS_PER_PROFILE` (maximum
500); repeating the same capped input cannot recover deeper history. Missing
posts never imply cancellation. The historical maintenance setting
`PIPELINE_POST_BACKFILL_SINCE=YYYY-MM-DD` remains local-only and opt-in; clear it
after maintenance. The scheduled workflow always leaves it blank.

## Failure recovery and costs

An account's first incomplete hpix scan logs a warning without failing the
collection stage. A second consecutive incomplete scan of that same account
fails collection; a successful scan resets its failure history. The existing
durable checkpoint status carries this history across workflow runs. Failed
accounts retain their scan boundary and wait for the normal next eligible cycle;
there is no extra same-run retry. Replaying the same paid run after an
interruption does not count as another failure. Warnings remain in the actor-run
diagnostics. Actor failures, charge/post caps, malformed output and intentional
safety halts still fail immediately.

`data/apify_plan.json` stores a cycle of discovery batches. Each has its own file under `data/apify_runs/`. Completed batches are
skipped on recovery; unfinished batches resume their existing actor run and
replay its dataset. A consumed dataset is never billed again merely because the
plan update was interrupted. A saved pre-batching `apify_run.json` is finished
once before switching to this planner. If an older saved plan contains refresh
jobs, they are marked skipped without starting, polling or ingesting them.
A refresh actor that was already running externally may still finish and incur
its existing charge; skipping the job does not abort it in Apify.

The total `APIFY_MAX_CHARGE_USD` ceiling is split across the whole plan, **not
multiplied by the number of actors**. All of it is available to discovery,
with a $0.25 floor per batch and the remainder divided by profile count. The
floor reserves $0.20 for the feed and $0.05 for details; it is a spending ceiling,
not a minimum charge. At the pinned rates this allows about 200 feed posts or
32 detail lookups with headroom, before additional profile-failure charges.
Unused ceilings are not reallocated. A budget below $0.25 times the number of
groups fails before any new paid run and reports the minimum required budget.
The 60-minute collection time allowance is also shared across the plan; remaining
batches resume next invocation. If a successful feed leaves less than 60 seconds
for required details, its batch stays pending without advancing checkpoints.
The next invocation reuses that paid feed dataset and attempts enrichment before
starting later batches. A successful actor status does not establish
complete coverage if its charge ceiling was reached. Such results are saved but
do not advance collection checkpoints.

New hpix runs reserve 80% of each batch ceiling for discovery and 20% for
conditional details. The detail run has its own durable `*-details.json` intent
and ID. Recovery resumes that paid request, even when some posts were already
saved; it never launches a replacement because the remaining shortcode set shrank.
Detail intents deliberately stay unconsumed, including terminal failures. Fresh
UUID cycle filenames let a later eligible discovery plan retry failed details;
reusing those filenames across cycles would keep replaying the failed request.
Unused detail budget is not spent. Detail failures retain affected checkpoints.
Headroom uses events that the run can emit: feed post/profile charges for
discovery and individual-post charges for details. Delayed billing counters use
the corresponding row price as an output-based lower bound. Missing coauthor
data in details cannot establish that a post is an unrelated repost.

Measured rates: $0.00099/profile post, $0.00149/individual-post lookup,
$0.00005/start at 1 GB, and zero post/profile events for a successful quiet scan.
Some lookup failures can bill $0.00299/profile despite `scrape_profile_data: false`.
New plans use up to 100 profiles per batch, grouped within the same cutoff
hour and ordered oldest first, including within each hour. For 647 aligned
profiles this needs seven feed starts, about $0.0315/month at three passes/day.
The local 647-profile checkpoint snapshot produces nine batches instead of 28;
its smallest batch receives $0.30 under the default $10 cycle ceiling. Other
cutoff groups, details, failures and overlap add costs. At the observed 1,320
new posts/month, post fees would be $1.31 before those additions; this is a
projection, not a verified monthly bill or guaranteed $0 invoice.

The 369-second roster probe used one actor run. Runtime for the new 100-profile
production batch plan has not been measured live. Saved plans retain their
original batch sizes, ordering and reservations so already-paid recovery is
preserved; the new grouping and budget floor apply when the next plan is built.

Charges settle asynchronously; usage read immediately after `SUCCEEDED` can
understate the final total. Batch reports include separate feed/detail run IDs
and usage. `APIFY_MAX_CHARGE_USD` covers both and remains a per-cycle ceiling.

Collection halts rather than continuing to spend when a run is aborted, when
every relevant record fails the output contract, or when the actor exports a
post older than the cutoff that was paid for. The halt is recorded in
`data/apify_plan.json` and no further batches start until it is cleared with
`apify_posts.py --resume-halted`.

A run-start intent is saved **before** the creation POST. If the response is
ambiguous, automatic attempts stop instead of risking a second paid creation.
Inspect Apify Console, then populate that intent file with the confirmed `id`
and `started_at` plus its saved input metadata, or remove it only after verifying
that no run started. The pipeline never automatically retries that creation POST.

Actions encrypts `pipeline/data` with AES-256-GCM even after failure, then saves
only `.pipeline-cache/state.enc` to caches and diagnostic artifacts. Fork pull
requests can read base-branch caches, so plaintext recovery state must never be
cached. Diagnostics can be decrypted locally with
`PIPELINE_CACHE_KEY=... python pipeline/cache_state.py decrypt state.enc --directory /private/path`.
Load the key securely from your secret store rather than entering it in shell history.
Supabase remains authoritative for activations, post records and extraction
caches. The saved plan and pending actor IDs depend on the Actions cache: eviction
or loss of the encryption key can lose these and cause new charges.
`APIFY_MAX_CHARGE_USD` is a per-cycle ceiling, not a
monthly budget, and does not include Google OCR/Gemini or other service charges.

Before the first encrypted run, create `PIPELINE_CACHE_KEY` with a password manager
or `openssl rand -hex 32` and retain a private recovery copy. On the default branch,
manually run **Collect Instagram events** with **migrate_plaintext_cache** selected.
It restores existing recovery state before encrypting it and skips paid collection,
OCR, assessment, and publication. If the legacy cache is missing, it stops rather
than discarding unknown paid intent. Scheduled collection
fails closed until an encrypted cache exists. Verify the encrypted save and paid
run recovery before deleting every legacy `pipeline-apify-v1-*` cache and old
plaintext `pipeline-report-*` artifact. Keep the migration input disabled thereafter.
Changing the key requires decrypting and reencrypting the last saved state with
the old and new keys before running collection again.

Switching **Apify accounts** is separate from cache encryption. A new account's
token may return `403 Forbidden` for a saved run owned by the previous account;
neither `migrate_plaintext_cache` nor `resume_halted` changes those permissions.
Prefer recovering the paid run with access to the original account. If that is
unavailable and the error is in `instagram.recheck`, manually run **Collect
Instagram events** on the default branch with **retire_recheck_run_id** set to
the exact run ID in that error. Leave the other inputs disabled. This recovery-only
run archives `post_recheck_run-details.json` under a name containing the old ID,
then encrypts and saves all state without collection, OCR, assessment or publication.
It refuses a mismatched or already-consumed run. Verify **Save encrypted pipeline
state** succeeds, then run normally with the ID field empty and both checkboxes off.
Existing posts, extraction caches, assessments and deletion-check history are
preserved. The old actor is not cancelled and its unread output is not recovered;
replacement rechecks may incur new charges. Discovery-run access errors need
separate review; this option only retires the saved recheck run.

## Duplicate scorer

`reconcile_events.py` merges only corroborated repeats. Every other pair of
upcoming listings on one day goes to `duplicate_scorer.py` before `plan()`:

1. A pair that cannot be one occasion stays apart unscored (`comparable()`:
   another day or kind, two sessions of one post, different numbers, or
   `parts_of_one_occasion()`: a role and the event, a club's table or its own
   activity at another host's fair, deadlines for different actions, a whole
   day and one session of it).
2. The rest are scored by a small logistic model over evidence the rules
   already compute (start, venue, sign-up link, title words weighted by how
   few accounts use them, co-host naming, "X at Y" titles, schedule lines),
   how alike the titles and captions read, each word weighted by how few
   accounts write it (TF-IDF), and whether both show the same flyer image
   (`flyer_hash.py`: a 64-bit dHash per stored flyer, cached in
   `event_flyer_hashes`, at most 150 new downloads a run). At or above
   `merge_at` the pair merges; below `dismiss_below` it is recorded as kept
   apart. Deadlines and events each have their own thresholds. Each merge
   is recorded in `event_duplicate_reviews` with `decided_by = 'scorer'` and
   its score; an admin's decision is never overwritten, and an admin's
   "different" still blocks any merge.
3. Every other pair stays apart. The admin page's "Unsure duplicates" list
   offers the few the scorer was least sure of (`OPTIONAL_REVIEWS` in
   `reconcile_events.py`: reschedulings first, then the highest scores).
   Answering is optional: it corrects the site and becomes a training label.

The model costs nothing to run: no model calls at run time. Its labels are
the admin's decisions (`tests/fixtures/duplicate-admin-decisions.json`, each
pair as the admin saw it), public listings Claude read
(`tests/fixtures/duplicate-scorer-pairs.json`), and every undecided same-day
pair on the calendar labelled by Claude Opus
(`tests/fixtures/duplicate-opus-labels.json`; pairs it was unsure of are left
out). Every few weeks, or after a batch of answers on the admin page,
refresh the admin labels and refit:

    python export_duplicate_labels.py && python train_duplicate_scorer.py --write

Add files of the same shape with `--pairs`. Every pair is scored by a model
that never saw its day. `merge_at` is the cut with the least expected cost on
those held-out scores, a wrong merge counting `FALSE_MERGE_COST` (10) missed
duplicates, since a wrong merge hides a real listing while a missed one only
shows twice. `dismiss_below` sits under every held-out duplicate, with a
margin. The trainer prints the held-out wrong merges it accepts.

The stage `events.duplicate_report` logs how the shipped model scores every
admin decision (`Duplicate scorer on N admin 'duplicate' / 'different'
decisions: merge, undecided, keep apart`, and a warning naming any it
contradicts), so drift shows in the run log. Reconcile logs each merge as
`Duplicate scorer merges (score): …` and a `Duplicate scorer:` total.

## Local setup and tests

```bash
cd pipeline
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
# Put the same API credentials in pipeline/.env (gitignored).
.venv/bin/python run.py
```

Local limits use the same environment variables; `APIFY_TIMEOUT_SECONDS` defaults
to 3600. Never schedule local runs and Actions concurrently against one database.

The old direct collectors (`scrape_posts.py`, `following_feed.py` and login
utilities) are retained for manual rollback only. `run.py` never imports them;
production requirements no longer install Instaloader or Safari cookie tooling.
Their regression tests require the separate legacy dependencies:

```bash
.venv/bin/pip install -r requirements-legacy.txt
PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m unittest discover -s tests -v
```


## Deleted-post recheck

Off unless the repository variable `APIFY_RECHECK_ENABLED` is `true`. From
2026-10-30 hpix's individual-post lookup reported live posts as deleted on every
build up to 1.2.27, and two such answers withdrew a live listing. Build 1.2.29
(2026-11-01) returns them again: probe run `6iIN1a4uZBJmee9zA` got four live
posts back as posts and a made-up shortcode as "Deleted or restricted post".
On 2026-11-19 every lookup on 1.2.29 and 1.2.32 broke the same way; the outage
guard rejected run `6zCHJFSOltVbGaACg` (13 of 14 "deleted") and nothing was
withdrawn. Build 1.2.33 (2026-11-20) fixed it: probe run `hzi8q36FK0GstWsOu`
got five live posts back and a really deleted one as deleted.
Before turning the recheck on after any lookup build change, repeat that probe.

`post_recheck.py` (stage `instagram.recheck`) looks up each source post once,
when its event is within `APIFY_RECHECK_DAYS` (default 3), using the same hpix
single-post lookup as collaboration details (about $0.0015 per post, capped per
run by `APIFY_RECHECK_MAX_CHARGE_USD`, default $0.25). A post is treated as
deleted only when the actor returns an explicit "deleted" error row for it, and
its listings are withdrawn after two such answers in separate runs. The outage
guard judges only first-time lookups: when a batch has at least four posts with
no earlier deletion report and over half of those come back deleted, the run is
treated as an outage and changes nothing. Posts on their second check are left
out, because a confirmation batch is mostly posts already reported deleted and
is expected to come back that way. Such a batch with fewer than four first-time
posts is not guarded, and the two-answer rule is the only protection.
Withdrawn sources carry `assessment.deleted`, which publication skips so the
archived copy is not republished. A listing another live post still claims is
not deleted with it. That happens when reconciliation kept the older post's
listing because the newer repeat lacked a detail (an image, an end, a venue).
Publication then has the newest such repeat republish the listing under its
existing ID, with that post's link, caption and flyer (none, if it has none),
and its venue when it names one. Title, times and the other merged details
stay. A locked listing is left alone, and so is one an admin judged a
different event from the repeat. Progress is kept in `data/post_rechecks.json`.
A post is checked once, so a deletion after the check is not seen.
Each batch saves its check results before marking the paid run consumed.
An interrupted batch reuses its original run and post list; completed batches
use the next due list. Replaying a run cannot count as a second deletion
confirmation. Empty or unrelated output stops further batches and retains the
paid run for investigation rather than silently buying the same lookup again.
