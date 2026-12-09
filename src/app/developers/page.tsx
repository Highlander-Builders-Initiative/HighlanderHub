import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { LegalDocumentLayout } from "@/components/layout/LegalDocumentLayout";
import {
  API_EVENT_KINDS,
  API_MAX_PAGE_SIZE,
  API_PAGE_SIZE,
  type ApiEvent,
} from "@/lib/api/v1";
import { HBI_INSTAGRAM_URL } from "@/lib/hbi";
import { absoluteUrl } from "@/lib/seo";
import { EVENT_CATEGORIES, EVENT_CATEGORY_LABELS } from "@/types/event";

export const metadata: Metadata = {
  title: "Events API",
  description:
    "A free JSON API for upcoming UC Riverside campus and club events. No key, open to browsers and servers.",
  alternates: { canonical: "/developers" },
};

const HBI_DISCORD = "https://discord.com/invite/QYCQwTTvfS";
const API_BASE = absoluteUrl("/api/v1");

// Typed as the API's own event, so a field that changes there fails the
// build here instead of leaving the page describing an old response.
const SAMPLE_EVENT: ApiEvent = {
  id: "ig_acm_ucr_p4051122334455667788",
  url: absoluteUrl("/events/ig_acm_ucr_p4051122334455667788"),
  kind: "event",
  title: "Winter Kickoff: Build Night",
  description:
    "Bring a laptop and a half-finished project. Pizza while it lasts.",
  startsAt: "2027-01-13T02:00:00+00:00",
  endsAt: "2027-01-13T04:00:00+00:00",
  allDay: false,
  location: "Winston Chung Hall 127",
  hosts: [{ name: "ACM at UCR", instagram: "acm_ucr" }],
  category: "career",
  tags: ["workshop"],
  freeFood: true,
  rsvpRequired: false,
  rsvpUrl: null,
  sourceUrl: "https://www.instagram.com/p/DgExampleAb1/",
  imageUrl: absoluteUrl(
    "/api/v1/flyers/instagram/acm_ucr/posts/4051122334455667788/flyer.jpg"
  ),
};

const SAMPLE_LIST = JSON.stringify(
  { events: [SAMPLE_EVENT], nextCursor: "WyIyMDI3LTAxLTEzVDAyOjAw..." },
  null,
  2
);

const PAGING_EXAMPLE = `const events = new Map();
let cursor = null;
do {
  const url = new URL("${API_BASE}/events");
  url.searchParams.set("limit", "${API_MAX_PAGE_SIZE}");
  if (cursor) url.searchParams.set("cursor", cursor);

  const page = await fetch(url).then((response) => response.json());
  for (const event of page.events) events.set(event.id, event);
  cursor = page.nextCursor;
} while (cursor);`;

const ERROR_EXAMPLE = JSON.stringify(
  {
    error: {
      code: "invalid_parameter",
      message: `limit must be a whole number from 1 to ${API_MAX_PAGE_SIZE}.`,
    },
  },
  null,
  2
);

type Entry = { name: string; type: string; children: ReactNode };

const PARAMETERS: Entry[] = [
  {
    name: "limit",
    type: "number",
    children: (
      <>
        Events per page, 1 to {API_MAX_PAGE_SIZE}. Defaults to {API_PAGE_SIZE}.
      </>
    ),
  },
  {
    name: "cursor",
    type: "string",
    children: (
      <>
        The <Code>nextCursor</Code> of the page before, to get the page after
        it. Keep the other parameters the same between pages.
      </>
    ),
  },
  {
    name: "from",
    type: "date",
    children: (
      <>
        Only events that start (or deadlines due) on or after this day, like{" "}
        <Code>2027-01-15</Code>. Days are campus days, in Pacific time.
      </>
    ),
  },
  {
    name: "to",
    type: "date",
    children: (
      <>
        Only events that start on or before this day. Use the same day for{" "}
        <Code>from</Code> and <Code>to</Code> to get one day.
      </>
    ),
  },
  {
    name: "category",
    type: "string",
    children: <>One category. The values are listed under Event fields.</>,
  },
  {
    name: "kind",
    type: "string",
    children: (
      <>
        <Code>event</Code> for things to attend, <Code>deadline</Code> for
        things due (applications, sign-ups). Both are returned by default.
      </>
    ),
  },
  {
    name: "freeFood",
    type: "true",
    children: <>Only events whose post mentions free food.</>,
  },
  {
    name: "host",
    type: "string",
    children: (
      <>
        Only events from one club, by Instagram handle, like{" "}
        <Code>acm_ucr</Code>. Co-hosted events count for each host.
      </>
    ),
  },
];

const FIELDS: Entry[] = [
  {
    name: "id",
    type: "string",
    children: (
      <>
        Stays the same for as long as the event is listed. Use it to match an
        event against the copy you already have.
      </>
    ),
  },
  {
    name: "url",
    type: "string",
    children: <>The event&rsquo;s page on Highlander Hub. Link to this.</>,
  },
  {
    name: "kind",
    type: "string",
    children: (
      <>
        <Code>{API_EVENT_KINDS[0]}</Code> or <Code>{API_EVENT_KINDS[1]}</Code>.
      </>
    ),
  },
  { name: "title", type: "string", children: <>A short name for the event.</> },
  {
    name: "description",
    type: "string",
    children: <>Plain text, usually the post&rsquo;s caption. May contain line breaks.</>,
  },
  {
    name: "startsAt",
    type: "string",
    children: (
      <>
        When the event starts or, for a deadline, when it is due. An ISO 8601
        instant with an offset; show it in <Code>America/Los_Angeles</Code>.
      </>
    ),
  },
  {
    name: "endsAt",
    type: "string or null",
    children: (
      <>
        When it ends. Null when the post gave no end time, and for every
        deadline.
      </>
    ),
  },
  {
    name: "allDay",
    type: "boolean",
    children: (
      <>
        True when the event has dates but no clock times. Then{" "}
        <Code>startsAt</Code> is midnight on its first day and{" "}
        <Code>endsAt</Code> is midnight after its last, so show the days and
        leave the times out.
      </>
    ),
  },
  {
    name: "location",
    type: "string",
    children: <>As written in the post, like a room or building. Empty when the post gave none.</>,
  },
  {
    name: "hosts",
    type: "array",
    children: (
      <>
        Who is running it: each with a <Code>name</Code> and an{" "}
        <Code>instagram</Code> handle (no @, or null). Usually one host, more
        for a co-hosted event, and sometimes none.
      </>
    ),
  },
  {
    name: "category",
    type: "string",
    children: (
      <>
        What you would be doing there:{" "}
        {EVENT_CATEGORIES.map((category, index) => (
          <span key={category}>
            {index > 0 && ", "}
            <Code>{category}</Code> ({EVENT_CATEGORY_LABELS[category]})
          </span>
        ))}
        .
      </>
    ),
  },
  { name: "tags", type: "array", children: <>Short labels. Often empty.</> },
  {
    name: "freeFood",
    type: "boolean",
    children: <>True when the post mentions free food.</>,
  },
  {
    name: "rsvpRequired",
    type: "boolean",
    children: <>True when the post asks people to sign up first.</>,
  },
  {
    name: "rsvpUrl",
    type: "string or null",
    children: <>The sign-up link, when the post had one we could read.</>,
  },
  {
    name: "sourceUrl",
    type: "string or null",
    children: <>The Instagram post the event was read from.</>,
  },
  {
    name: "imageUrl",
    type: "string or null",
    children: (
      <>
        The flyer, usually a JPEG. Fine to use directly in an image tag.
      </>
    ),
  },
];

const SECTION_HEADING =
  "font-display text-xl font-bold tracking-tight text-ink border-b border-ink/10 pb-2";
const LINK =
  "font-medium text-ink underline decoration-ink/20 underline-offset-4 hover:decoration-ink active:opacity-70";

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-ink/5 px-1 py-0.5 font-mono text-[0.875em] text-ink">
      {children}
    </code>
  );
}

function CodeBlock({ label, children }: { label: string; children: string }) {
  return (
    <pre
      // Wide lines scroll sideways, so the block has to be reachable by keyboard.
      tabIndex={0}
      aria-label={label}
      className="interactive-focus overflow-x-auto rounded-lg border border-ink/10 bg-surface p-4 font-mono text-[13px] leading-relaxed text-ink"
    >
      <code>{children}</code>
    </pre>
  );
}

function EntryList({ entries }: { entries: Entry[] }) {
  return (
    <dl className="divide-y divide-ink/10 border-y border-ink/10">
      {entries.map(({ name, type, children }) => (
        <div key={name} className="grid gap-x-6 gap-y-1 py-3 sm:grid-cols-[11rem_1fr]">
          <dt className="flex flex-wrap items-baseline gap-x-2 sm:block">
            <code className="font-mono text-sm font-semibold text-ink">{name}</code>
            <span className="text-[13px] text-muted sm:block">{type}</span>
          </dt>
          <dd className="text-[0.9375rem] leading-relaxed">{children}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function DevelopersPage() {
  return (
    <LegalDocumentLayout
      kicker="For developers"
      title="Highlander Hub Events API"
      revisedDate="DECEMBER 8, 2026"
    >
      <section className="mt-8 space-y-4 text-base leading-relaxed text-ink/80">
        <p>
          Every upcoming event on Highlander Hub, as JSON. It is free to read
          and needs no key or sign-up. Requests work from a server or straight
          from a page in the browser.
        </p>
        <CodeBlock label="Example request">{`curl "${API_BASE}/events?limit=5"`}</CodeBlock>
      </section>

      <div className="mt-12 space-y-10 text-base leading-relaxed text-ink/80">
        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>List upcoming events</h2>
          <div className="mt-4 space-y-4">
            <p>
              <Code>GET /api/v1/events</Code> returns every event that has not
              ended yet, soonest first. That includes events already under
              way, such as a week-long drive. Every parameter is optional.
            </p>
            <EntryList entries={PARAMETERS} />
            <p>
              The response holds one page of <Code>events</Code> and a{" "}
              <Code>nextCursor</Code>, which is null on the last page.
            </p>
            <CodeBlock label="Example response">{SAMPLE_LIST}</CodeBlock>
          </div>
        </section>

        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>Get every page</h2>
          <div className="mt-4 space-y-4">
            <p>
              Pass each <Code>nextCursor</Code> back as <Code>cursor</Code>{" "}
              until it comes back null. Keep events by <Code>id</Code> as you
              go: if the list changes between two requests, a page can repeat
              an event from the page before.
            </p>
            <CodeBlock label="Paging example in JavaScript">{PAGING_EXAMPLE}</CodeBlock>
          </div>
        </section>

        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>Get one event</h2>
          <div className="mt-4 space-y-4">
            <p>
              <Code>GET /api/v1/events/&#123;id&#125;</Code> returns one event
              as <Code>&#123; &quot;event&quot;: &#123;...&#125; &#125;</Code>.
              It answers 404 once the event has ended or been removed, so
              treat a 404 as &ldquo;no longer listed&rdquo;.
            </p>
          </div>
        </section>

        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>Event fields</h2>
          <div className="mt-4 space-y-4">
            <p>
              Every field is always present. We may add fields to version 1,
              but we will not rename or remove one, or change what it means.
            </p>
            <EntryList entries={FIELDS} />
          </div>
        </section>

        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>Errors</h2>
          <div className="mt-4 space-y-4">
            <p>
              A failed request answers with a matching HTTP status and a JSON
              body. The <Code>code</Code> is one of{" "}
              <Code>invalid_parameter</Code>, <Code>invalid_cursor</Code>,{" "}
              <Code>not_found</Code> or <Code>internal_error</Code>; the{" "}
              <Code>message</Code> says what to fix. A filter value we do not
              recognize is an error, not an unfiltered list.
            </p>
            <CodeBlock label="Example error">{ERROR_EXAMPLE}</CodeBlock>
          </div>
        </section>

        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>How fresh the data is</h2>
          <div className="mt-4 space-y-4">
            <ul className="list-disc space-y-2 pl-5">
              <li>
                We read club Instagram posts about every eight hours, so a new
                post usually shows up within a day.
              </li>
              <li>
                Responses are cached for about five minutes. Asking more often
                than that returns the same answer, so there is no reason to.
              </li>
              <li>
                Events change after they are listed: clubs move rooms, we
                correct mistakes, and two listings for the same event get
                merged into one. Fetch the list again rather than keeping
                your copy forever, and drop events that are no longer in it.
              </li>
              <li>
                Only upcoming events are served. Past events are not
                available.
              </li>
            </ul>
          </div>
        </section>

        <section className="scroll-mt-10">
          <h2 className={SECTION_HEADING}>Using the data</h2>
          <div className="mt-4 space-y-4">
            <ul className="list-disc space-y-2 pl-5">
              <li>
                Link each event to its <Code>url</Code> and say the listing
                comes from Highlander Hub.
              </li>
              <li>
                Listings are read from posts automatically and can be wrong.
                The API comes with no guarantee of accuracy or uptime, the
                same as the site (see the{" "}
                <Link href="/terms" className={LINK}>
                  Terms of Service
                </Link>
                ).
              </li>
              <li>
                Flyers and descriptions belong to the clubs that posted them.
              </li>
              <li>
                Only the routes on this page are meant for other apps. The
                site&rsquo;s other <Code>/api</Code> routes change without
                notice.
              </li>
            </ul>
            <p>
              Building something with it, or need a field that is not here?
              Tell us on the{" "}
              <a href={HBI_DISCORD} target="_blank" rel="noopener noreferrer" className={LINK}>
                HBI Discord
              </a>{" "}
              or{" "}
              <a
                href={HBI_INSTAGRAM_URL}
                target="_blank"
                rel="noopener noreferrer"
                className={LINK}
              >
                Instagram
              </a>
              .
            </p>
          </div>
        </section>
      </div>
    </LegalDocumentLayout>
  );
}
