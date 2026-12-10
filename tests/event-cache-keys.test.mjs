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
const unstableCache = 'export const unstable_cache = (fn, keyParts, options) => (...args) => {'
  + ' globalThis.__cacheCalls.push({ key: keyParts.join(" "), args: JSON.stringify(args), revalidate: options.revalidate }); return fn(...args); };';
const reactCache = 'export const cache = (fn) => { const memo = new Map(); globalThis.__requestMemos.push(memo);'
  + ' return (...args) => { const key = JSON.stringify(args); if (!memo.has(key)) memo.set(key, fn(...args)); return memo.get(key); }; };';
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'next/cache') return { url: `data:text/javascript,${encodeURIComponent(unstableCache)}`, shortCircuit: true };
  if (specifier === 'react') return { url: `data:text/javascript,${encodeURIComponent(reactCache)}`, shortCircuit: true };
  return next(specifier, context);
} });
const events = await importTsModule('src/lib/events/index.ts');
const { PUBLIC_EVENT_COLUMNS } = await importTsModule('src/lib/events/map-event-row.ts');
hook.deregister();

function emptyDb(t) {
  t.mock.method(globalThis, 'fetch', async () => new Response('[]', {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Content-Range': '*/0' },
  }));
}

/** The Data Cache keys one request at `instant` reads. */
async function keyOn(t, instant, read) {
  globalThis.__cacheCalls = [];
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

test('an event page reads its event once for its metadata and its body', async t => {
  emptyDb(t);
  const keys = await keyOn(t, '2026-11-05T20:00:00Z', async () => {
    await events.getEventById('ig_1');
    await events.getEventById('ig_1');
  });
  assert.deepEqual(keys, ['event-by-id ["ig_1"]']);
  // A new request reads it again.
  assert.deepEqual(await keyOn(t, '2026-11-05T20:00:00Z', () => events.getEventById('ig_1')), keys);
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

  assert.deepEqual(await read(), [
    `calendar-version ${args}`,
    `calendar-events 3:2026-11-05T00:00:00+00:00 ${args}`,
  ]);
  // The rows outlive the five-minute version check that guards them.
  const [versionCall, rowsCall] = globalThis.__cacheCalls;
  assert.equal(versionCall.revalidate, 300);
  assert.equal(rowsCall.revalidate, 28800);
  // Only the columns the mapper reads, never `*`.
  assert.deepEqual(rowReads, [PUBLIC_EVENT_COLUMNS.join(',')]);

  // An edit moves updated_at; a delete or a move out of range moves the count.
  version = { count: 3, updatedAt: '2026-11-05T09:00:00+00:00' };
  assert.equal((await read())[1], `calendar-events 3:2026-11-05T09:00:00+00:00 ${args}`);
  version = { count: 2, updatedAt: '2026-11-05T09:00:00+00:00' };
  assert.equal((await read())[1], `calendar-events 2:2026-11-05T09:00:00+00:00 ${args}`);
});
