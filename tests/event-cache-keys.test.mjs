import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { importTsModule } from './helpers/import-ts-module.mjs';

// unstable_cache keys an entry by its keyParts plus the serialized call args.
// Record those args to check that day-relative reads key on today's date.
// React's cache keeps one result per arguments for the length of a request;
// keyOn starts a new request by clearing it.
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://cache-key-test.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test';
delete process.env.HIGHLANDERHUB_E2E_FIXTURES;
globalThis.__cacheCalls = [];
globalThis.__requestMemos = [];
// What an admin edit replaces, by expiring the events tag.
globalThis.__editToken = 0;
const unstableCache = 'export const unstable_cache = (fn, keyParts, options) => (...args) => {'
  + ' if (keyParts[0] === "events-edit-token") { globalThis.__tokenTags = options.tags; return Promise.resolve(globalThis.__editToken); }'
  + ' globalThis.__cacheCalls.push({ key: keyParts.join(" "), args: JSON.stringify(args), revalidate: options.revalidate }); return fn(...args); };';
const reactCache = 'export const cache = (fn) => { const memo = new Map(); globalThis.__requestMemos.push(memo);'
  + ' return (...args) => { const key = JSON.stringify(args); if (!memo.has(key)) memo.set(key, fn(...args)); return memo.get(key); }; };';
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'next/cache') return { url: `data:text/javascript,${encodeURIComponent(unstableCache)}`, shortCircuit: true };
  if (specifier === 'react') return { url: `data:text/javascript,${encodeURIComponent(reactCache)}`, shortCircuit: true };
  return next(specifier, context);
} });
const events = await importTsModule('src/lib/events/index.ts');
const heldLists = await importTsModule('src/lib/events/held-lists.ts');
const { PUBLIC_EVENT_COLUMNS } = await importTsModule('src/lib/events/map-event-row.ts');
hook.deregister();

function emptyDb(t) {
  t.mock.method(globalThis, 'fetch', async () => new Response('[]', {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Content-Range': '*/0' },
  }));
}

/**
 * The Data Cache keys one request at `instant` reads, on a server process that
 * holds no list yet unless `warm`.
 */
async function keyOn(t, instant, read, { warm = false } = {}) {
  globalThis.__cacheCalls = [];
  if (!warm) globalThis.__editToken += 1;
  for (const memo of globalThis.__requestMemos) memo.clear();
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(instant) });
  await read();
  t.mock.timers.reset();
  return globalThis.__cacheCalls.map(call => `${call.key} ${call.args}`);
}

const upcomingKeys = (day) => [
  `upcoming-events-version ["${day}"]`,
  `upcoming-events 0: ["${day}",null]`,
];

test('the feed is cached per Pacific day, not reused the next morning', async t => {
  emptyDb(t);
  const read = () => events.getEventsPage({ dayWindow: 'today' });
  // 11:30 PM and 12:30 AM Pacific (PST) on either side of midnight.
  assert.deepEqual(await keyOn(t, '2026-11-05T07:30:00Z', read), upcomingKeys('2026-11-04'));
  assert.deepEqual(await keyOn(t, '2026-11-05T08:30:00Z', read), upcomingKeys('2026-11-05'));
  // A caller's own todayKey picks the day window, not which listings are read.
  const pinned = await keyOn(t, '2026-11-05T08:30:00Z', () => events.getEventsPage({ todayKey: '2026-12-01' }));
  assert.deepEqual(pinned, upcomingKeys('2026-11-05'));
});

test('the this-week count is cached per Pacific day', async t => {
  emptyDb(t);
  const saturday = await keyOn(t, '2026-11-08T07:30:00Z', () => events.getEventsUpcomingThisWeek());
  const sunday = await keyOn(t, '2026-11-08T08:30:00Z', () => events.getEventsUpcomingThisWeek());
  assert.deepEqual(saturday, upcomingKeys('2026-11-07'));
  assert.deepEqual(sunday, upcomingKeys('2026-11-08'));
});

test('every public list is one versioned read, shared by a whole request', async t => {
  emptyDb(t);
  // The events layout and page, the home page, the sitemap: one request
  // asking for all of them reads the version and the rows once.
  const keys = await keyOn(t, '2026-11-05T20:00:00Z', () => Promise.all([
    events.getEventsPage(),
    events.getEventsPage({ query: 'boba', hostGroup: 'faith' }),
    events.getEventFilterCountSource(),
    events.getEventsUpcomingThisWeek(),
    events.getSitemapEvents(),
    events.getUpcomingEvents(),
  ]));
  assert.deepEqual(keys, upcomingKeys('2026-11-05'));
  const [versionCall, rowsCall] = globalThis.__cacheCalls;
  // The version is checked every five minutes; the rows it names outlive
  // that until the next pipeline run (eight hours) or an admin edit.
  assert.equal(versionCall.revalidate, 300);
  assert.equal(rowsCall.revalidate, 28800);
});

test('a warm server process answers from the list it holds, without the Data Cache', async t => {
  emptyDb(t);
  const read = () => events.getEventsPage();
  const [versionKey, rowsKey] = upcomingKeys('2026-11-05');
  assert.deepEqual(await keyOn(t, '2026-11-05T20:00:00Z', read), [versionKey, rowsKey]);
  // The next views only check the version.
  assert.deepEqual(await keyOn(t, '2026-11-05T20:00:01Z', read, { warm: true }), [versionKey]);
  assert.deepEqual(await keyOn(t, '2026-11-05T20:59:00Z', read, { warm: true }), [versionKey]);
  // An hour bounds a write the version cannot see, and an admin edit in
  // any process replaces the token that every process keys by.
  assert.deepEqual(await keyOn(t, '2026-11-05T21:00:01Z', read, { warm: true }), [versionKey, rowsKey]);
  globalThis.__editToken += 1;
  assert.deepEqual(globalThis.__tokenTags, ['events']);
  assert.deepEqual(await keyOn(t, '2026-11-05T21:00:02Z', read, { warm: true }), [versionKey, rowsKey]);
});

test('held lists: failures are not kept, the least recently used goes first, and none can be changed', async () => {
  const { holdList } = heldLists;
  let reads = 0;
  const list = async () => { reads += 1; return [{ id: `r${reads}` }]; };
  await assert.rejects(holdList('a', async () => { throw new Error('offline'); }), /offline/);
  const first = await holdList('a', list);
  assert.equal(await holdList('a', list), first);
  assert.equal(reads, 1);
  assert.throws(() => first.push({ id: 'x' }), TypeError);
  for (const key of ['b', 'c', 'd', 'e', 'f']) await holdList(key, list);
  await holdList('a', list); // used again, so 'b' is now the oldest
  await holdList('g', list);
  assert.equal(reads, 7);
  assert.equal(await holdList('a', list), first);
  await holdList('b', list);
  assert.equal(reads, 8);
});

test('an event page reads its event once, from Supabase, never from a stored copy', async t => {
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    reads.push(new URL(input instanceof Request ? input.url : input).searchParams.get('id'));
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const visit = () => keyOn(t, '2026-11-05T20:00:00Z', async () => {
    // The page's metadata, then its body.
    await events.getEventById('ig_1');
    await events.getEventById('ig_1');
  });
  assert.deepEqual(await visit(), []);
  assert.deepEqual(reads, ['eq.ig_1']);
  await visit();
  assert.deepEqual(reads, ['eq.ig_1', 'eq.ig_1']);
});

test('while Supabase cannot answer, an event page shows what this process holds, at once', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const row = { ...Object.fromEntries(PUBLIC_EVENT_COLUMNS.map(column => [column, null])),
    id: 'ig_1', title: 'Boba night', description: '', location: 'HUB', host: 'ACM', host_handle: 'acm_ucr',
    hosts: [], tags: [], category: 'hangout', content_kind: 'student_event',
    starts_at: '2026-11-06T02:00:00+00:00', sort_at: '2026-11-06T02:00:00+00:00' };
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const params = new URL(input instanceof Request ? input.url : input).searchParams;
    if (params.get('id') === 'eq.ig_ended' && !offline) {
      return new Response(JSON.stringify([{ ...row, id: 'ig_ended', title: 'Last week' }]), {
        status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (params.get('id')) return new Response('{"message":"offline"}', { status: 503 });
    const version = params.get('select') === 'updated_at';
    return new Response(JSON.stringify([version ? { updated_at: 'outage' } : row]), {
      status: 200, headers: { 'Content-Type': 'application/json', 'Content-Range': '0-0/1' },
    });
  });
  await keyOn(t, '2026-11-05T20:00:00Z', async () => {
    await events.getEventById('ig_ended');
  });
  offline = true;
  const startedAt = performance.now();
  await keyOn(t, '2026-11-05T20:00:01Z', async () => {
    assert.equal((await events.getEventById('ig_1')).title, 'Boba night');
    // Not in the feed, but shown before.
    assert.equal((await events.getEventById('ig_ended')).title, 'Last week');
    // One the feed does not list is still an error, not a missing event.
    await assert.rejects(events.getEventById('ig_past'), /Unable to load event/);
  });
  // The Supabase client's own retries would sleep seven seconds a read.
  assert.ok(performance.now() - startedAt < 1000);
});

test('the month grid is cached under its version, so unchanged events are not sent again', async t => {
  const range = { startDayKey: '2026-11-01', endDayKey: '2026-12-12' };
  let version = { count: 3, updatedAt: '2026-11-05T00:00:00+00:00' };
  const rowReads = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const params = new URL(input instanceof Request ? input.url : input).searchParams;
    if (params.get('select') === 'updated_at') {
      return new Response(JSON.stringify([{ updated_at: version.updatedAt }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Range': `0-0/${version.count}` },
      });
    }
    rowReads.push(params.get('select'));
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const read = () => keyOn(t, '2026-11-05T08:30:00Z', () => events.getCalendarEvents(range));
  const args = JSON.stringify([range]);
  const batchArgs = JSON.stringify([range, null]);

  assert.deepEqual(await read(), [
    `calendar-version ${args}`,
    `calendar-events 3:2026-11-05T00:00:00+00:00 ${batchArgs}`,
  ]);
  // The rows outlive the five-minute version check that guards them.
  const [versionCall, rowsCall] = globalThis.__cacheCalls;
  assert.equal(versionCall.revalidate, 300);
  assert.equal(rowsCall.revalidate, 28800);
  // Only the columns the mapper reads, never `*`.
  assert.deepEqual(rowReads, [PUBLIC_EVENT_COLUMNS.join(',')]);

  // An edit moves updated_at; a delete or a move out of range moves the count.
  version = { count: 3, updatedAt: '2026-11-05T09:00:00+00:00' };
  assert.equal((await read())[1], `calendar-events 3:2026-11-05T09:00:00+00:00 ${batchArgs}`);
  version = { count: 2, updatedAt: '2026-11-05T09:00:00+00:00' };
  assert.equal((await read())[1], `calendar-events 2:2026-11-05T09:00:00+00:00 ${batchArgs}`);
});
