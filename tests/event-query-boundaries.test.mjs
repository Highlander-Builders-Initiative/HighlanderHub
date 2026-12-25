import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { importTsModule } from './helpers/import-ts-module.mjs';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://query-test.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test';
delete process.env.HIGHLANDERHUB_E2E_FIXTURES;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'next/cache') return { url: 'data:text/javascript,export const unstable_cache = (fn) => fn;', shortCircuit: true };
  if (specifier === 'next/server') return { url: 'data:text/javascript,export const NextResponse = { json: (body, init) => Response.json(body, init) };', shortCircuit: true };
  // The installed react (18) only exports cache() under Next's vendored React 19.
  if (specifier === 'react') return { url: 'data:text/javascript,export const cache = (fn) => fn;', shortCircuit: true };
  return next(specifier, context);
} });
const events = await importTsModule('src/lib/events/index.ts');
const calendarRoute = await importTsModule('src/app/api/events/calendar/route.ts');
const countsRoute = await importTsModule('src/app/api/events/counts/route.ts');
const eventsRoute = await importTsModule('src/app/api/events/route.ts');
const eventsApi = await importTsModule('src/lib/events/api.ts');
const icsRoute = await importTsModule('src/app/events/[id]/event.ics/route.ts');
const { PUBLIC_EVENT_COLUMNS } = await importTsModule('src/lib/events/map-event-row.ts');
hook.deregister();
const PUBLIC_SELECT = PUBLIC_EVENT_COLUMNS.join(',');

const source = Array.from({ length: 1101 }, (_, i) => ({
  id: `ig_${String(i).padStart(4, '0')}`, title: i === 1100 ? 'Boundary Match' : `Event ${i}`,
  description: '', starts_at: '2099-05-25T18:00:00Z', sort_at: '2099-05-25T18:00:00Z', ends_at: '2099-05-25T20:00:00Z',
  location: 'HUB', host: 'Club', host_handle: i === 1099 ? 'aacfucriverside' : 'club', hosts: [],
  category: i % 2 ? 'academic' : 'hangout',
  content_kind: i === 1098 ? 'student_deadline' : 'student_event', tags: [], has_free_food: i === 1100,
  source: 'instagram', rsvp_required: false, scraped_at: '2026-09-26T00:00:00Z',
}));
// Each test's table is its own version: the app keeps a list it has read for
// as long as the version stands.
let installs = 0;
function installApi(t, cap = 1000) {
  const updatedAt = `2026-09-26T00:00:00.${String((installs += 1)).padStart(6, '0')}+00:00`;
  const requests = [];
  const versionRequests = requests.versions = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const p = url.searchParams;
    // The calendar's version: the newest change in the range and its count.
    if (p.get('select') === 'updated_at') {
      assert.equal(p.get('order'), 'updated_at.desc');
      assert.equal(p.get('limit'), '1');
      versionRequests.push(p);
      return new Response(JSON.stringify([{ updated_at: updatedAt }]), {
        status: 200, headers: { 'Content-Type': 'application/json', 'Content-Range': `0-0/${source.length}` },
      });
    }
    // Detail by id: any kind, any date.
    if (p.get('id')?.startsWith('eq.')) {
      const found = source.filter(row => `eq.${row.id}` === p.get('id')).slice(0, 1);
      return new Response(JSON.stringify(found), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    assert.equal(p.get('order'), 'sort_at.asc,id.asc');
    assert.equal(p.get('content_kind'), 'in.(student_event,student_deadline)');
    let rows = source;
    if (p.has('id')) {
      const ids = p.get('id').slice(4, -1).split(',');
      rows = rows.filter(row => ids.includes(row.id));
    }
    if (p.has('category')) rows = rows.filter(row => `eq.${row.category}` === p.get('category'));
    if (p.has('has_free_food')) rows = rows.filter(row => `eq.${row.has_free_food}` === p.get('has_free_food'));
    for (const kind of p.getAll('content_kind').filter(value => value.startsWith('eq.'))) {
      rows = rows.filter(row => `eq.${row.content_kind}` === kind);
    }
    for (const value of p.getAll('or')) {
      const after = /^\(sort_at\.gt\."(.+)",and\(sort_at\.eq\."(.+)",id\.gt\."(.+)"\)\)$/.exec(value);
      if (after) rows = rows.filter(row => row.sort_at > after[1] || (row.sort_at === after[2] && row.id > after[3]));
    }
    for (const condition of p.getAll('starts_at')) {
      const [operator, ...value] = condition.split('.');
      rows = rows.filter(row => operator === 'gte' ? row.starts_at >= value.join('.') : row.starts_at < value.join('.'));
    }
    const offset = Number(p.get('offset') ?? 0);
    const limit = Math.min(Number(p.get('limit') ?? cap), cap);
    rows = rows.slice(offset, offset + limit);
    assert.notEqual(p.get('select'), '*', 'a public read names its columns');
    {
      const fields = p.get('select').split(',');
      rows = rows.map(row => Object.fromEntries(fields.map(key => [key, row[key]])));
    }
    requests.push({ params: p, rows: rows.length, bytes: Buffer.byteLength(JSON.stringify(rows)) });
    return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return requests;
}

test('search finds a row beyond the response cap in the shared upcoming rows', async t => {
  const requests = installApi(t, 1000);
  const page = await events.getEventsPage({ query: 'Boundary Match' });
  assert.deepEqual(page.events.map(row => row.id), ['ig_1100']);
  assert.equal(page.hasMore, false);
  // Batches of 500 after a cursor, each under the Data Cache's 2 MB item
  // limit, of only the columns the mapper reads.
  assert.deepEqual(requests.map(r => r.rows), [500, 500, 101]);
  assert.ok(requests.every(r => r.params.get('select') === PUBLIC_SELECT && r.params.get('limit') === '500'));
});

test('search pages stay disjoint when a matched row is gone before the next page', async t => {
  installApi(t);
  const first = await events.getEventsPage({ query: 'event', limit: 24 });
  // The next read of the rows no longer has ig_0003, which page one showed.
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const response = await fetch(...args);
    const url = new URL(args[0] instanceof Request ? args[0].url : args[0]);
    if (url.searchParams.get('select') === 'updated_at') return response;
    const rows = (await response.json()).filter(row => row.id !== 'ig_0003');
    return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const second = await events.getEventsPage({ query: 'event', after: first.cursor, limit: 24 });
  const firstIds = first.events.map(row => row.id);
  assert.deepEqual(firstIds.filter(id => second.events.some(row => row.id === id)), []);
  assert.deepEqual(first.cursor, { sortAt: '2099-05-25T18:00:00Z', id: 'ig_0023' });
  assert.equal(second.events[0].id, 'ig_0024');
});

test('events that end between page reads do not shift later events out of the feed', async t => {
  // Five early events end at 12:00; the rest stay active. Page one is read
  // just before, page two just after: a position count would skip five.
  const rows = Array.from({ length: 60 }, (_, i) => ({
    ...source[i], id: `ev_${String(i).padStart(2, '0')}`,
    starts_at: new Date(Date.UTC(2027, 0, 1, 10, i)).toISOString(),
    sort_at: new Date(Date.UTC(2027, 0, 1, 10, i)).toISOString(),
    ends_at: i < 5 ? '2027-01-01T12:00:00.000Z' : '2027-01-02T12:00:00.000Z',
  }));
  t.mock.method(globalThis, 'fetch', async (input) => {
    const p = new URL(input).searchParams;
    let page = rows;
    for (const filter of p.getAll('or')) {
      const active = /^\(ends_at\.gte\.([^,]+),/.exec(filter);
      if (active) page = page.filter(row => row.ends_at >= active[1]);
      const after = /^\(sort_at\.gt\."(.+)",and\(sort_at\.eq\."(.+)",id\.gt\."(.+)"\)\)$/.exec(filter);
      if (after) page = page.filter(row => row.sort_at > after[1] || (row.sort_at === after[2] && row.id > after[3]));
    }
    const offset = Number(p.get('offset') ?? 0);
    page = page.slice(offset, offset + Number(p.get('limit') ?? 1000));
    return new Response(JSON.stringify(page), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-01T11:58:00Z') });
  const first = await events.getEventsPage({ limit: 24 });
  t.mock.timers.setTime(Date.parse('2027-01-01T12:02:00Z'));
  const second = await events.getEventsPage({ after: first.cursor, limit: 24 });
  const shown = new Set([...first.events, ...second.events].map(row => row.id));
  assert.deepEqual(rows.slice(5, 48).map(row => row.id).filter(id => !shown.has(id)), []);
  assert.deepEqual(first.cursor, { sortAt: rows[23].sort_at, id: 'ev_23' });
  assert.equal(second.events[0].id, 'ev_24');
});

test('rows cached before midnight drop the deadlines that closed since they were read', async t => {
  // What a read at 11 PM Sunday saw; the cache serves it again at 12:05 AM.
  // In feed order: the date-only deadline sorts at its 11:59 PM cutoff.
  const rows = [
    { ...source[1], id: 'overnight', starts_at: '2026-09-28T04:00:00Z', sort_at: '2026-09-28T04:00:00Z',
      ends_at: '2026-09-28T09:00:00Z' },
    { ...source[0], id: 'by_sunday', content_kind: 'student_deadline',
      starts_at: '2026-09-27T07:00:00Z', sort_at: '2026-09-28T06:59:00Z', ends_at: '2026-09-28T07:00:00Z' },
    { ...source[2], id: 'sunday_1159pm', content_kind: 'student_deadline',
      starts_at: '2026-09-28T06:59:00Z', sort_at: '2026-09-28T06:59:00Z', ends_at: null },
  ];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const offset = Number(new URL(input).searchParams.get('offset') ?? 0);
    return new Response(JSON.stringify(rows.slice(offset)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-28T07:05:00Z') });
  const page = await events.getEventsPage({ limit: 24 });
  assert.deepEqual(page.events.map(event => event.id), ['overnight']);
  // The rows are filtered before they are paged, so the cursor is the last
  // event shown, and nothing follows it.
  assert.deepEqual(page.cursor, { sortAt: '2026-09-28T04:00:00Z', id: 'overnight' });
  assert.equal(page.hasMore, false);
});

test('the events API rejects a cursor it cannot read instead of starting over', async t => {
  const requests = installApi(t);
  // Page one would carry an equally unreadable cursor back: the feed would never advance.
  for (const query of ['after=yesterday&afterId=ig_0001', 'after=2099-05-25T18:00:00Z', 'afterId=ig_0001']) {
    const response = await eventsRoute.GET(new Request(`https://hub.test/api/events?${query}`));
    assert.equal(response.status, 400, query);
  }
  assert.equal(requests.length, 0);
  const next = await eventsRoute.GET(new Request('https://hub.test/api/events?after=2099-05-25T18:00:00Z&afterId=ig_0001&limit=2'));
  assert.deepEqual((await next.json()).events.map(event => event.id), ['ig_0002', 'ig_0003']);
});

test('the calendar API reads at most one six-week grid', async t => {
  const requests = installApi(t);
  const huge = await calendarRoute.GET(new Request('https://hub.test/api/events/calendar?start=2000-01-01&end=2100-12-31'));
  assert.equal(huge.status, 200);
  const [gte, lt] = requests[0].params.getAll('starts_at');
  assert.match(gte, /^gte\.2000-01-01T/);
  assert.match(lt, /^lt\.2000-02-12T/);
  // The version is read over the same clamped range as the rows.
  assert.deepEqual(requests.versions[0].getAll('starts_at'), [gte, lt]);
  assert.equal(requests.versions[0].get('content_kind'), 'in.(student_event,student_deadline)');
  // A well-formed but impossible date falls back like any other unusable value.
  const invalid = await calendarRoute.GET(new Request('https://hub.test/api/events/calendar?start=2026-99-99&end=2026-10-01'));
  assert.equal(invalid.status, 200);
});

test('a calendar range longer than a grid is fetched in contiguous grid-sized requests', async t => {
  const ranges = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input, 'https://hub.test');
    ranges.push([url.searchParams.get('start'), url.searchParams.get('end')]);
    return new Response(JSON.stringify({ events: [{ id: url.searchParams.get('start') }] }), { status: 200 });
  });
  const events = await eventsApi.fetchCalendarRange('2026-09-28', '2026-12-31');
  assert.deepEqual(ranges, [
    ['2026-09-28', '2026-11-08'],
    ['2026-11-09', '2026-12-20'],
    ['2026-12-21', '2026-12-31'],
  ]);
  assert.deepEqual(events.map(event => event.id), ['2026-09-28', '2026-11-09', '2026-12-21']);
});

test('category and date filters precede page ranges, including free food', async t => {
  installApi(t);
  const first = await events.getEventsPage({ category: 'hangout', limit: 24 });
  const second = await events.getEventsPage({ category: 'hangout', after: first.cursor, limit: 24 });
  assert.equal(first.events.length, 24);
  assert.equal(first.hasMore, true);
  assert.ok([...first.events, ...second.events].every(row => row.category === 'hangout'));
  assert.equal(new Set([...first.events, ...second.events].map(row => row.id)).size, 48);
  const food = await events.getEventsPage({ freeFood: true, dayWindow: 'today', todayKey: '2099-05-25' });
  assert.deepEqual(food.events.map(row => row.id), ['ig_1100']);
  // The day window counts from the caller's day.
  const otherDay = await events.getEventsPage({ freeFood: true, dayWindow: 'today', todayKey: '2099-05-26' });
  assert.deepEqual(otherDay.events, []);
  // Free food narrows a topic rather than replacing it.
  const hangoutFood = await events.getEventsPage({ category: 'hangout', freeFood: true });
  assert.deepEqual(hangoutFood.events.map(row => row.id), ['ig_1100']);
  const deadlines = await events.getEventsPage({ deadlines: true });
  assert.deepEqual(deadlines.events.map(row => row.id), ['ig_1098']);
});

test('Hosted by pages through the shared source, like search', async t => {
  installApi(t);
  const faith = await events.getEventsPage({ hostGroup: 'faith' });
  assert.deepEqual(faith.events.map(row => row.id), ['ig_1099']);
  assert.equal(faith.hasMore, false);
  const faithRoute = await eventsRoute.GET(new Request('https://hub.test/api/events?host=faith'));
  assert.deepEqual((await faithRoute.json()).events.map(row => row.id), ['ig_1099']);
});

test('counts and calendars exhaust even a server cap smaller than the batch', async t => {
  installApi(t, 137);
  assert.equal((await events.getEventFilterCountSource()).events.length, 1101);
  assert.equal((await events.getCalendarEvents({ startDayKey: '2099-05-01', endDayKey: '2099-05-31' })).events.length, 1101);
});

test('a failed continuation rejects the entire count result', async t => {
  installApi(t, 137);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const url = new URL(args[0]);
    // A batch after the first starts after a cursor.
    if (url.searchParams.getAll('or').some(value => value.startsWith('(sort_at.gt.'))) {
      return new Response(JSON.stringify({ message: 'offline' }), { status: 500 });
    }
    return fetch(...args);
  });
  await assert.rejects(events.getEventFilterCountSource(), /Unable to load upcoming events/);
});

test('the this-week count is the Week filter over the shared rows, not its own query', async t => {
  const requests = installApi(t);
  // 1 AM Pacific on May 25, 2099: every listing is later that day.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-05-25T08:00:00Z') });
  assert.equal(await events.getEventsUpcomingThisWeek(), 1101);
  assert.ok(requests.every(r => r.params.get('select') === PUBLIC_SELECT));
  assert.equal(requests.versions.length, 1);
});

test('the feed lists are kept for hours only at the URL of the version they are', async t => {
  installApi(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-05-25T19:00:00Z') });
  const brief = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';
  // Noon Pacific leaves 12 hours of the day, more than the policy's eight.
  const long = 'public, max-age=300, s-maxage=28800';
  const range = { startDayKey: '2099-05-01', endDayKey: '2099-05-31' };
  const lists = [
    [countsRoute, 'https://hub.test/api/events/counts?', (await events.getEventFilterCountSource()).version],
    [calendarRoute, 'https://hub.test/api/events/calendar?start=2099-05-01&end=2099-05-31&', (await events.getCalendarEvents(range)).version],
  ];
  for (const [route, url, version] of lists) {
    assert.ok(version);
    const cacheFor = async (v) =>
      (await route.GET(new Request(url + new URLSearchParams(v === null ? {} : { v })))).headers.get('cache-control');
    assert.equal(await cacheFor(version), long);
    // Another version's URL must never keep this version's data.
    assert.equal(await cacheFor('1:2099-01-01T00:00:00+00:00'), brief);
    assert.equal(await cacheFor(''), brief);
    assert.equal(await cacheFor(null), brief);
  }
});

test('feed, calendar and calendar-file responses let the CDN keep them briefly; errors are not kept', async t => {
  installApi(t);
  // Noon Pacific: far from midnight, so the policy applies in full. Short,
  // since an admin edit expires the Data Cache but not the CDN.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-05-25T19:00:00Z') });
  const edge = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';
  const feed = await eventsRoute.GET(new Request('https://hub.test/api/events?limit=2'));
  assert.equal(feed.status, 200);
  assert.equal(feed.headers.get('cache-control'), edge);
  const badCursor = await eventsRoute.GET(new Request('https://hub.test/api/events?after=yesterday&afterId=x'));
  assert.equal(badCursor.status, 400);
  assert.equal(badCursor.headers.get('cache-control'), 'no-store');
  const calendar = await calendarRoute.GET(new Request('https://hub.test/api/events/calendar?start=2099-05-01&end=2099-05-31'));
  assert.equal(calendar.headers.get('cache-control'), edge);

  const ics = (id) => icsRoute.GET(new Request(`https://hub.test/events/${id}/event.ics`), { params: Promise.resolve({ id }) });
  const found = await ics('ig_0001');
  assert.equal(found.status, 200);
  assert.equal(found.headers.get('cache-control'), edge);
  assert.match(found.headers.get('content-type'), /^text\/calendar/);
  const missing = await ics('made-up');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
});

test('a page resumes strictly after its cursor when the boundary row is gone', () => {
  const event = (id, sortAt) => ({ id, sortAt });
  const tied = '2026-05-25T18:00:00Z';
  const rows = ['a', 'b', 'c', 'd', 'e'].map(id => event(`event-${id}`, tied));
  rows.push(event('event-f', '2026-05-25T19:00:00Z'));
  const first = events.paginateEvents(rows, 3, null);
  assert.deepEqual(first.cursor, { sortAt: tied, id: 'event-c' });
  // The cursor's own row ends, or is deleted, before the next page.
  const remaining = rows.filter(row => row.id !== 'event-c');
  for (const limit of [1, 3]) {
    const next = events.paginateEvents(remaining, limit, first.cursor);
    assert.deepEqual(next.events.map(row => row.id), ['event-d', 'event-e', 'event-f'].slice(0, limit));
    // The cursor only moves forward.
    assert.ok(next.cursor.id > first.cursor.id);
  }
  // Rows microseconds apart keep Postgres's order across a page boundary.
  const close = [event('event-b', '2026-05-25T18:00:00.000100+00:00'), event('event-a', '2026-05-25T18:00:00.000200+00:00')];
  assert.deepEqual(events.paginateEvents(close, 1, { sortAt: close[0].sortAt, id: 'event-b' }).events.map(row => row.id), ['event-a']);
});

test('punctuation-bearing tied ids page without skipping even if SQL returns C-collation order', async t => {
  const tied = '2099-05-25T18:00:00+00:00';
  // Simulate Postgres C collation returning "-" < "." < "_"; getUpcomingEvents
  // normalizes to compareFeedOrder (en-US ICU) so cursors never skip tied rows.
  const rows = [
    { ...source[0], id: 'ig_org-event_p1', starts_at: tied, ends_at: null, sort_at: tied },
    { ...source[1], id: 'ig_org.event_p1', starts_at: tied, ends_at: null, sort_at: tied },
    { ...source[2], id: 'ig_org_event_p1', starts_at: tied, ends_at: null, sort_at: tied },
  ];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const params = new URL(input).searchParams;
    if (params.get('select') === 'updated_at') {
      return new Response(JSON.stringify([{ updated_at: '2026-11-05T00:00:00+00:00' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Range': `0-0/${rows.length}` },
      });
    }
    return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-05-25T12:00:00Z') });
  const seen = [];
  let after = null;
  for (let i = 0; i < 4; i += 1) {
    const page = await events.getEventsPage({ limit: 1, after });
    seen.push(...page.events.map(row => row.id));
    if (!page.hasMore) break;
    after = page.cursor;
  }
  assert.deepEqual(seen, ['ig_org_event_p1', 'ig_org-event_p1', 'ig_org.event_p1']);
});

test('nothing built from event reads is kept past the next Pacific midnight', async t => {
  const { eventsCacheControl, SITE_EVENTS_CACHE, PUBLIC_API_CACHE } = await importTsModule('src/lib/events/cache-control.ts');
  const at = (iso) => new Date(iso);
  // 11:59:00 PM PDT: a minute left, so a Today read cannot outlive the day.
  assert.equal(eventsCacheControl(SITE_EVENTS_CACHE, at('2026-09-28T06:59:00Z')), 'public, max-age=0, s-maxage=60');
  assert.equal(eventsCacheControl(SITE_EVENTS_CACHE, at('2026-09-28T06:58:30Z')), 'public, max-age=0, s-maxage=60, stale-while-revalidate=30');
  assert.equal(eventsCacheControl(PUBLIC_API_CACHE, at('2026-09-28T06:58:00Z')), 'public, max-age=60, s-maxage=120');
  assert.equal(eventsCacheControl(PUBLIC_API_CACHE, at('2026-09-28T19:00:00Z')), 'public, max-age=60, s-maxage=300');
  // 11:58 PM PST on Nov 1, 2026, the night after the clocks fell back: midnight is 08:00Z.
  assert.equal(eventsCacheControl(PUBLIC_API_CACHE, at('2026-11-02T07:58:00Z')), 'public, max-age=60, s-maxage=120');
  // 11:58 PM PDT on March 8, 2026, the day the clocks sprang forward: midnight is 07:00Z.
  assert.equal(eventsCacheControl(PUBLIC_API_CACHE, at('2026-03-09T06:58:00Z')), 'public, max-age=60, s-maxage=120');
  // A request started just before Pacific midnight that finishes after it must not be cached.
  assert.equal(
    eventsCacheControl(SITE_EVENTS_CACHE, at('2026-09-28T07:00:00.200Z'), at('2026-09-28T06:59:59.800Z')),
    'no-store'
  );
  // End-to-end on /api/events?when=today straddling midnight: returns no-store.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2099-05-26T06:59:59.800Z') });
  t.mock.method(globalThis, 'fetch', async (input) => {
    const params = new URL(input).searchParams;
    if (params.get('select') === 'updated_at') {
      return new Response(JSON.stringify([{ updated_at: '2026-11-05T00:00:00+00:00' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Range': '0-0/1' },
      });
    }
    // Cross Pacific midnight (07:00:00Z PDT) while the read is in flight.
    t.mock.timers.setTime(Date.parse('2099-05-26T07:00:00.200Z'));
    return new Response(JSON.stringify([source[0]]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const straddled = await eventsRoute.GET(new Request('https://hub.test/api/events?when=today'));
  assert.equal(straddled.headers.get('cache-control'), 'no-store');
});
