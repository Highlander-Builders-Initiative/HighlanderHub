// The public API (/api/v1, documented at /developers): its contract, and the
// promise that no way of calling it makes Supabase send the events again.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { importTsModule } from './helpers/import-ts-module.mjs';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://api-test.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test';
delete process.env.NEXT_PUBLIC_SITE_URL;
delete process.env.HIGHLANDERHUB_E2E_FIXTURES;

// A Data Cache that really keeps entries, by keyParts and arguments as
// unstable_cache does, so a second read of an unchanged list is visible.
globalThis.__dataCache = new Map();
const unstableCache = 'export const unstable_cache = (fn, keyParts) => (...args) => {'
  + ' const key = JSON.stringify([keyParts, args]);'
  + ' if (!globalThis.__dataCache.has(key)) globalThis.__dataCache.set(key, fn(...args));'
  + ' return globalThis.__dataCache.get(key); };';
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'next/cache') return { url: `data:text/javascript,${encodeURIComponent(unstableCache)}`, shortCircuit: true };
  if (specifier === 'react') return { url: 'data:text/javascript,export const cache = (fn) => fn;', shortCircuit: true };
  return next(specifier, context);
} });
const api = await importTsModule('src/lib/api/v1.ts');
const listRoute = await importTsModule('src/app/api/v1/events/route.ts');
const eventRoute = await importTsModule('src/app/api/v1/events/[id]/route.ts');
const flyerRoute = await importTsModule('src/app/api/v1/flyers/[...path]/route.ts');
const { eventRowToCampusEvent } = await importTsModule('src/lib/events/map-event-row.ts');
hook.deregister();

const NOW = '2027-01-12T20:00:00Z'; // noon Pacific
const FLYER = 'https://api-test.supabase.co/storage/v1/object/public/event-flyers/instagram/club/posts/1/a.jpg';
const row = (overrides) => ({
  id: 'ig_event', title: 'Event', description: '', location: 'HUB',
  starts_at: '2027-01-13T02:00:00+00:00', sort_at: '2027-01-13T02:00:00+00:00', ends_at: '2027-01-13T04:00:00+00:00',
  host: 'Club', host_handle: 'club', hosts: [], category: 'hangout', content_kind: 'student_event',
  tags: [], source: 'instagram', source_url: 'https://www.instagram.com/p/abc/', image_url: FLYER,
  has_free_food: false, rsvp_required: false, rsvp_url: null, scraped_at: '2027-01-01T00:00:00+00:00',
  ...overrides,
});

/** A PostgREST that answers the two reads the API makes: its version and its batches. */
function installDb(t, rows) {
  globalThis.__dataCache.clear();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
  const reads = { version: 0, batches: [], updatedAt: '2027-01-12T00:00:00+00:00' };
  t.mock.method(globalThis, 'fetch', async (input) => {
    const p = new URL(input instanceof Request ? input.url : input).searchParams;
    assert.equal(p.get('content_kind'), 'in.(student_event,student_deadline)');
    // Still on today: measured from Pacific midnight, not from the clock.
    const since = '2027-01-12T08:00:00.000Z';
    assert.ok(p.getAll('or').includes(`(ends_at.gte.${since},and(ends_at.is.null,starts_at.gte.${since}))`));
    let found = rows.filter(r => (r.ends_at ?? r.starts_at) >= since.replace('.000Z', '+00:00'));
    if (p.get('select') === 'updated_at') {
      reads.version += 1;
      return new Response(JSON.stringify([{ updated_at: reads.updatedAt }]), {
        status: 200, headers: { 'Content-Type': 'application/json', 'Content-Range': `0-0/${found.length}` },
      });
    }
    assert.equal(p.get('order'), 'sort_at.asc,id.asc');
    for (const value of p.getAll('or')) {
      const after = /^\(sort_at\.gt\."(.+)",and\(sort_at\.eq\."(.+)",id\.gt\."(.+)"\)\)$/.exec(value);
      if (after) found = found.filter(r => r.sort_at > after[1] || (r.sort_at === after[2] && r.id > after[3]));
    }
    found = found.slice(0, Number(p.get('limit')));
    reads.batches.push(found.length);
    return new Response(JSON.stringify(found), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return reads;
}

const get = async (route, path, params) => {
  const response = await route.GET(new Request(`https://highlanderhub.app${path}`), { params: Promise.resolve(params) });
  return { status: response.status, headers: response.headers, body: await response.json() };
};
const list = (query = '') => get(listRoute, `/api/v1/events${query}`);

test('an event leaves as the documented shape, with our flyer URL in place of storage', () => {
  const event = api.toApiEvent(eventRowToCampusEvent(row({
    hosts: [{ host: 'Other Club', host_handle: '@Other_Club' }], has_free_food: true,
  })));
  assert.deepEqual(event, {
    id: 'ig_event',
    url: 'https://highlanderhub.app/events/ig_event',
    kind: 'event',
    title: 'Event',
    description: '',
    startsAt: '2027-01-13T02:00:00+00:00',
    endsAt: '2027-01-13T04:00:00+00:00',
    allDay: false,
    location: 'HUB',
    hosts: [{ name: 'Club', instagram: 'club' }, { name: 'Other Club', instagram: 'other_club' }],
    category: 'hangout',
    tags: [],
    freeFood: true,
    rsvpRequired: false,
    rsvpUrl: null,
    sourceUrl: 'https://www.instagram.com/p/abc/',
    // Storage sends every view from the origin; this route is CDN-cached.
    imageUrl: 'https://highlanderhub.app/api/v1/flyers/instagram/club/posts/1/a.jpg',
  });
});

test('a flyer hosted elsewhere keeps its own URL, and a missing one is null', () => {
  const elsewhere = 'https://scontent.cdninstagram.com/v/flyer.jpg';
  assert.equal(api.toApiEvent(eventRowToCampusEvent(row({ image_url: elsewhere }))).imageUrl, elsewhere);
  assert.equal(api.toApiEvent(eventRowToCampusEvent(row({ image_url: null }))).imageUrl, null);
});

test('a deadline has one time, when it is due; an all-day event says so', () => {
  // "Apply by Jan 15": stored midnight to midnight, due 11:59 PM that day.
  const deadline = api.toApiEvent(eventRowToCampusEvent(row({
    content_kind: 'student_deadline', starts_at: '2027-01-15T08:00:00+00:00',
    ends_at: '2027-01-16T08:00:00+00:00', sort_at: '2027-01-16T07:59:00+00:00',
  })));
  assert.deepEqual(
    [deadline.kind, deadline.startsAt, deadline.endsAt, deadline.allDay],
    ['deadline', '2027-01-16T07:59:00+00:00', null, false]
  );
  const allDay = api.toApiEvent(eventRowToCampusEvent(row({
    starts_at: '2027-01-15T08:00:00+00:00', sort_at: '2027-01-15T08:00:00+00:00', ends_at: '2027-01-18T08:00:00+00:00',
  })));
  assert.deepEqual([allDay.kind, allDay.allDay, allDay.endsAt], ['event', true, '2027-01-18T08:00:00+00:00']);
});

test('a host that asked not to be named is not named by the API either', () => {
  const event = api.toApiEvent(eventRowToCampusEvent(row({ host: 'Highlander Opps', host_handle: 'highlander_opps' })));
  assert.deepEqual(event.hosts, []);
  assert.doesNotMatch(JSON.stringify(event), /opps/i);
});

test('the list pages through every upcoming event without a gap or a repeat', async t => {
  const rows = Array.from({ length: 230 }, (_, i) => row({
    id: `ig_${String(i).padStart(4, '0')}`,
    // Several events share each start, so the cursor's id half is exercised.
    starts_at: `2027-01-${String(13 + Math.floor(i / 20)).padStart(2, '0')}T02:00:00+00:00`,
    sort_at: `2027-01-${String(13 + Math.floor(i / 20)).padStart(2, '0')}T02:00:00+00:00`,
    ends_at: null,
  }));
  installDb(t, rows);
  const seen = [];
  let query = '?limit=100';
  for (let pages = 0; ; pages += 1) {
    const { status, body } = await list(query);
    assert.equal(status, 200);
    seen.push(...body.events.map(event => event.id));
    if (!body.nextCursor) break;
    assert.ok(pages < 5, 'paging did not end');
    query = `?limit=100&cursor=${body.nextCursor}`;
  }
  assert.deepEqual(seen, rows.map(r => r.id));
  const first = await list();
  assert.equal(first.body.events.length, 50);
  // About five minutes, as /developers says (at noon the midnight cap is far).
  assert.equal(first.headers.get('cache-control'), 'public, max-age=60, s-maxage=300');
});

test('however the list is asked for, Supabase sends the events once per change', async t => {
  const rows = Array.from({ length: 1101 }, (_, i) => row({
    id: `ig_${String(i).padStart(4, '0')}`, category: i % 2 ? 'career' : 'hangout',
  }));
  const reads = installDb(t, rows);
  await list();
  // Batches of 500, each starting after the last: under the 2 MB cache item limit.
  assert.deepEqual(reads.batches, [500, 500, 101]);

  let cursor = (await list('?limit=7&category=career')).body.nextCursor;
  for (const query of ['?limit=100', '?kind=deadline', '?from=2027-01-12&to=2027-01-13', '?host=club&freeFood=true',
    `?limit=7&category=career&cursor=${cursor}`, `?cursor=${api.encodeCursor({ sortAt: '2030-01-01T00:00:00Z', id: 'made-up' })}`]) {
    assert.equal((await list(query)).status, 200, query);
  }
  assert.equal((await get(eventRoute, '/api/v1/events/ig_0500', { id: 'ig_0500' })).status, 200);
  assert.equal((await get(eventRoute, '/api/v1/events/made-up', { id: 'made-up' })).status, 404);
  assert.deepEqual(reads.batches, [500, 500, 101]);
  assert.equal(reads.version, 1);
});

test('a changed event is read again; an ended one drops out without a read', async t => {
  const rows = [
    row({ id: 'ig_morning', starts_at: '2027-01-12T17:00:00+00:00', sort_at: '2027-01-12T17:00:00+00:00', ends_at: '2027-01-12T19:00:00+00:00' }),
    row({ id: 'ig_tonight' }),
  ];
  const reads = installDb(t, rows);
  // The morning event is still on today (the cached rows hold it) but ended an hour ago.
  assert.deepEqual((await list()).body.events.map(event => event.id), ['ig_tonight']);
  assert.equal((await get(eventRoute, '/api/v1/events/ig_morning', { id: 'ig_morning' })).status, 404);
  assert.deepEqual(reads.batches, [2]);

  // An edit stamps updated_at. The version is checked again once its own
  // five-minute entry lapses, and only then are the rows read again.
  rows[1] = row({ id: 'ig_tonight', title: 'Moved to HUB 302' });
  reads.updatedAt = '2027-01-12T20:00:00+00:00';
  assert.equal((await list()).body.events[0].title, 'Event');
  for (const key of globalThis.__dataCache.keys()) {
    if (key.includes('upcoming-events-version')) globalThis.__dataCache.delete(key);
  }
  assert.equal((await list()).body.events[0].title, 'Moved to HUB 302');
  assert.deepEqual(reads.batches, [2, 2]);
});

test('a filter keeps only what it names', async t => {
  installDb(t, [
    row({ id: 'ig_a', category: 'career', has_free_food: true, hosts: [{ host: 'ACM', host_handle: 'acm_ucr' }] }),
    row({ id: 'ig_b', content_kind: 'student_deadline', starts_at: '2027-01-15T08:00:00+00:00',
      ends_at: '2027-01-16T08:00:00+00:00', sort_at: '2027-01-16T07:59:00+00:00' }),
    // 11 PM Pacific on Jan 20: Jan 21 in UTC, but a Jan 20 event on campus.
    row({ id: 'ig_c', starts_at: '2027-01-21T07:00:00+00:00', sort_at: '2027-01-21T07:00:00+00:00', ends_at: null }),
  ]);
  const ids = async (query) => (await list(query)).body.events.map(event => event.id);
  assert.deepEqual(await ids(''), ['ig_a', 'ig_b', 'ig_c']);
  assert.deepEqual(await ids('?category=career'), ['ig_a']);
  assert.deepEqual(await ids('?freeFood=true'), ['ig_a']);
  assert.deepEqual(await ids('?kind=deadline'), ['ig_b']);
  assert.deepEqual(await ids('?kind=event'), ['ig_a', 'ig_c']);
  // A co-host counts, and the handle is matched as Instagram writes it or not.
  assert.deepEqual(await ids('?host=@ACM_UCR'), ['ig_a']);
  assert.deepEqual(await ids('?from=2027-01-15&to=2027-01-15'), ['ig_b']);
  assert.deepEqual(await ids('?from=2027-01-20&to=2027-01-20'), ['ig_c']);
  assert.deepEqual(await ids('?from=2027-01-21'), []);
});

test('a value the API cannot read is a 400 that says why, not an unfiltered list', async t => {
  installDb(t, [row({})]);
  for (const [query, code] of [
    ['?category=carer', 'invalid_parameter'], ['?kind=party', 'invalid_parameter'],
    ['?limit=0', 'invalid_parameter'], ['?limit=101', 'invalid_parameter'], ['?limit=ten', 'invalid_parameter'],
    ['?freeFood=1', 'invalid_parameter'], ['?host=@', 'invalid_parameter'],
    ['?from=2027-13-01', 'invalid_parameter'], ['?to=tomorrow', 'invalid_parameter'],
    ['?from=2027-01-02&to=2027-01-01', 'invalid_parameter'],
    ['?cursor=zzz', 'invalid_cursor'], ['?cursor=', 'invalid_cursor'],
  ]) {
    const { status, body, headers } = await list(query);
    assert.equal(status, 400, query);
    assert.equal(body.error.code, code, query);
    assert.ok(body.error.message.length > 10, query);
    assert.equal(headers.get('cache-control'), 'no-store');
  }
});

test('a database failure is the JSON error the docs describe', async t => {
  globalThis.__dataCache.clear();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('{"message":"down"}', { status: 500 }));
  const { status, body, headers } = await list();
  assert.equal(status, 500);
  assert.equal(body.error.code, 'internal_error');
  assert.equal(headers.get('cache-control'), 'no-store');
  globalThis.__dataCache.clear();
});

test('the flyer route serves only the flyer bucket, and lets the CDN keep it', async t => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    requested.push(url);
    return url.endsWith('a.jpg')
      ? new Response('jpeg bytes', { status: 200, headers: { 'Content-Type': 'image/jpeg' } })
      // Storage answers 400 with a JSON body for an object it does not have.
      : new Response('{"error":"not_found"}', { status: 400, headers: { 'Content-Type': 'application/json' } });
  });
  const flyer = (path) => flyerRoute.GET(new Request('https://highlanderhub.app/api/v1/flyers/x'), { params: Promise.resolve({ path }) });

  const found = await flyer(['instagram', 'club', 'posts', '1', 'a.jpg']);
  assert.equal(found.status, 200);
  assert.equal(await found.text(), 'jpeg bytes');
  assert.equal(found.headers.get('content-type'), 'image/jpeg');
  assert.equal(found.headers.get('cache-control'), 'public, max-age=86400, s-maxage=31536000, immutable');

  assert.equal((await flyer(['instagram', 'club', 'missing.jpg'])).status, 404);
  for (const path of [['..', '..', '..', '..', 'rest', 'v1', 'events'], ['..', 'other-bucket', 'a.jpg'],
    ['../../../../rest/v1/events'], ['instagram', '.', 'a.jpg']]) {
    assert.equal((await flyer(path)).status, 404, path.join('/'));
  }
  const prefix = 'https://api-test.supabase.co/storage/v1/object/public/event-flyers/';
  assert.ok(requested.every(url => url.startsWith(prefix) && !new URL(url).pathname.includes('/../')), requested.join('\n'));
  // A slash inside one segment stays inside it: it cannot name another path.
  assert.ok(requested.includes(`${prefix}..%2F..%2F..%2F..%2Frest%2Fv1%2Fevents`));
});

test('browsers on any site may read the API: CORS headers cover every /api/v1 response', async () => {
  const nextConfig = createRequire(import.meta.url)('../next.config.js');
  const rule = (await nextConfig.headers()).find(entry => entry.source === '/api/v1/:path*');
  const headers = Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]));
  assert.equal(headers['Access-Control-Allow-Origin'], '*');
  assert.match(headers['Access-Control-Allow-Methods'], /GET/);
});

test('the docs page names every field and parameter the API has', () => {
  const page = readFileSync(new URL('../src/app/developers/page.tsx', import.meta.url), 'utf8');
  const documented = new Set([...page.matchAll(/name: "(\w+)"/g)].map(match => match[1]));
  const fields = Object.keys(api.toApiEvent(eventRowToCampusEvent(row({}))));
  const parameters = ['limit', 'cursor', 'from', 'to', 'category', 'kind', 'freeFood', 'host'];
  assert.deepEqual([...fields, ...parameters].filter(name => !documented.has(name)), []);
  // And nothing the API does not have.
  assert.deepEqual([...documented].filter(name => !fields.includes(name) && !parameters.includes(name)), []);
});
