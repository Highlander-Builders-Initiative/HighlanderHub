# Agent notes

Before finishing, run `npm run lint`, `npm run typecheck` and `npm test`; for pipeline changes,
`cd pipeline && PYTHON_DOTENV_DISABLED=1 python -m unittest discover -s tests -p 'test_*.py'`.

Never run paid collection (Apify, Vision, Gemini), publish data, or apply migrations against
production. Write a migration and say it needs applying.

# Rules and what enforces them

When the operator corrects you, fix the mistake and add its rule here. A rule
that is already here with nothing enforcing it is a repeat: enforce it in the
same change, with architecture, a type, or a check whose error names the fix.
Drop a rule once its mistake can no longer happen.

| Rule | Enforced by |
| --- | --- |
| A migration reaches production before the code that needs it. Every new migration ends with `select public.record_migration('<its version>');`. | `npm test` (`tests/migration-ledger.test.mjs`) fails a migration whose last statement, outside comments, is not its own record call; `pipeline/db.py` applies the same rule, tested on the same cases. `require_migrations()` stops every pipeline run, and `scripts/check-migrations.mjs` fails a production deploy (`npm run deploy`), naming each file to apply. |
| Ask the user before applying a migration to production. | Nothing: the user decides. |
| Edit the club roster in `pipeline/accounts.json` only. `src/lib/public-clubs.json` is generated. | The generated file is built on install, dev, build and test and is gitignored; `tests/public-club-build.test.mjs` fails if it is committed. |
| Never widen `images.remotePatterns` in `next.config.js` to `**`. Render flyers from any other host with `EventFlyerImage`. | `tests/image-allowlist.test.mjs`, `tests/flyer-host-allowlist.test.mjs`. |
| Never write `events.sort_at`. | Postgres: it is a generated column and rejects writes. |
| Do not add one-incident sentences to the assessment prompt in `pipeline/content_assessment.py`; measure prompt changes on labeled cases. | Nothing yet. |
| Branch before committing; never commit to `main`. No attribution lines in commits or PRs. | Nothing in the repo. |
| Read `node_modules/next/dist/docs/` before changing Next.js code. | Nothing: judgment. |
| Keep the public header, footer, colors and primary actions consistent across Home, Events, About, documentation and error pages. Home topic names follow the Events filters. | `tests/e2e/public-layout.spec.ts` compares public pages and topic labels. `tests/ui-contracts.test.mjs` checks error styling. |
| Use the campus skyline on the landing page and above the Events calendar. Open About with a single column about the students and why they built the site. Keep hero artwork and calls to action out of the introduction. Show real flyers and their listings in the calendar explanation, with pause and reduced motion. | `tests/design-system.test.mjs` checks the artwork. `tests/e2e/about.spec.ts` checks the intro, navigation and motion. |
| Base the HBI description on [its own About page](https://highlander.builders/about). Include the organization’s technical and creative work across disciplines. | `tests/about-page.test.mjs` checks the source link and scope. |
| Show a clock beside event times and an hourglass beside deadlines in the card view. | `tests/feed-view.test.mjs` checks the card icons. |
| With a 150px flyer slot, let a one-line title, host, location and tag fill that height naturally. Keep the vertical padding at 14px. | `tests/e2e/browse-detail.spec.ts` measures the text and padding on desktop and tablet. |
| Event day headings show a relative label or date followed by the weekday. Keep Today and Tomorrow free of extra dates and divider lines. | `tests/feed-view.test.mjs` checks the day heading. |

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
