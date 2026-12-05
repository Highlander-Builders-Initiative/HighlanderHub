// Property-based tests (fast-check) for database invariants, over the full
// migration history in PGlite (see tests/integration/security-permissions for
// the setup). Run with PGLITE_MODULE pointing to @electric-sql/pglite's ESM
// entrypoint to use another build.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import fc from 'fast-check';
import { importTsModule } from '../helpers/import-ts-module.mjs';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const dates = await importTsModule('src/lib/dates.ts');

const db = new PGlite();
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean,
    file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (bucket_id text, name text, metadata jsonb,
    created_at timestamptz default now(), updated_at timestamptz default now());
`);
for (const file of (await readdir(migrations)).filter(f => f.endsWith('.sql')).sort()) {
  try { await db.exec(await readFile(new URL(file, migrations), 'utf8')); }
  catch (error) { throw new Error(`Migration failed: ${file}`, { cause: error }); }
}

// Independent Pacific-time oracle (US rules since 2007), as in tests/properties.
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const pad = n => String(n).padStart(2, '0');
function nthSunday(year, month, n) {
  let count = 0;
  for (let d = 1; d <= 31; d += 1) {
    if (new Date(Date.UTC(year, month, d)).getUTCDay() === 0 && ++count === n) return d;
  }
  throw new Error('unreachable');
}
function pacificOffsetHours(ms) {
  const year = new Date(ms - 8 * HOUR).getUTCFullYear();
  const dstStart = Date.UTC(year, 2, nthSunday(year, 2, 2), 10);
  const dstEnd = Date.UTC(year, 10, nthSunday(year, 10, 1), 9);
  return ms >= dstStart && ms < dstEnd ? -7 : -8;
}
function wall(ms) {
  const d = new Date(ms + pacificOffsetHours(ms) * HOUR);
  return { dayKey: d.toISOString().slice(0, 10), clock: d.toISOString().slice(11, 23) };
}
function midnight(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 8);
  return guess + (pacificOffsetHours(guess) === -7 ? -HOUR : 0);
}
const addDays = (dayKey, n) => new Date(Date.parse(`${dayKey}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const iso = ms => new Date(ms).toISOString();

// Rows that crowd the cases the migration distinguishes: date-only spans
// (one or several days, across DST changeovers), timed listings, midnights
// with no end, and starts a second off midnight.
const KINDS = ['student_event', 'student_deadline', 'student_application', 'fundraiser', 'other'];
const dayArb = fc.oneof(
  fc.integer({ min: Date.UTC(2010, 0, 1) / DAY, max: Date.UTC(2036, 0, 1) / DAY })
    .map(d => new Date(d * DAY).toISOString().slice(0, 10)),
  fc.tuple(fc.integer({ min: 2010, max: 2036 }), fc.boolean(), fc.integer({ min: -1, max: 1 }))
    .map(([y, spring, shift]) => addDays(spring ? `${y}-03-${pad(nthSunday(y, 2, 2))}` : `${y}-11-${pad(nthSunday(y, 10, 1))}`, shift)),
);
const rowArb = fc.record({
  kind: fc.constantFrom(...KINDS, 'student_deadline'),
  day: dayArb,
  shape: fc.constantFrom('date-only', 'date-only', 'timed', 'midnight-open', 'off-midnight', 'end-off-midnight'),
  days: fc.integer({ min: 1, max: 3 }),
  minutes: fc.integer({ min: 0, max: 24 * 60 - 1 }),
  length: fc.integer({ min: 0, max: 6 * 60 }),
}).map(({ kind, day, shape, days, minutes, length }) => {
  const open = midnight(day);
  const close = midnight(addDays(day, days));
  const [start, end] = {
    'date-only': [open, close],
    timed: [open + minutes * 60 * 1000, open + (minutes + length) * 60 * 1000],
    'midnight-open': [open, null],
    'off-midnight': [open + 1000, close],
    'end-off-midnight': [open, close - 60 * 1000],
  }[shape];
  return { kind, starts_at: iso(start), ends_at: end === null ? null : iso(end) };
});

async function insertRows(rows) {
  await db.query('delete from events');
  await db.query(`
    insert into events (id, title, description, starts_at, ends_at, location, host, category,
      content_kind, tags, source, has_free_food, rsvp_required, scraped_at)
    select 'ig_' || r.n, 't', '', r.starts_at, r.ends_at, '', 'Club', 'other', r.kind::event_content_kind,
      '{}', 'instagram', false, false, now()
    from jsonb_to_recordset($1::jsonb) as r(n int, starts_at timestamptz, ends_at timestamptz, kind text)`,
  [JSON.stringify(rows.map((row, n) => ({ n, ...row })))]);
  const { rows: stored } = await db.query(
    `select id, starts_at, ends_at, sort_at, content_kind from events order by substr(id, 4)::int`);
  return stored.map(r => ({ ...r, starts_at: iso(r.starts_at), ends_at: r.ends_at && iso(r.ends_at), sort_at: iso(r.sort_at) }));
}

test('event_sort_at: a date-only deadline is due 11:59 PM Pacific on its first day; anything else sorts by its start', async () => {
  await fc.assert(fc.asyncProperty(fc.array(rowArb, { minLength: 1, maxLength: 12 }), async rows => {
    for (const r of await insertRows(rows)) {
      const start = Date.parse(r.starts_at);
      const end = r.ends_at && Date.parse(r.ends_at);
      const dateOnly = r.content_kind === 'student_deadline' && end > start &&
        wall(start).clock === '00:00:00.000' && wall(end).clock === '00:00:00.000';
      const due = midnight(addDays(wall(start).dayKey, 1)) - 60 * 1000;
      assert.equal(r.sort_at, iso(dateOnly ? due : start), JSON.stringify(r));
      // The due time is on the day the listing is filed under.
      assert.equal(dates.pacificDayKey(r.sort_at), dates.pacificDayKey(r.starts_at));
      assert.ok(Date.parse(r.sort_at) >= start);
    }
  }), { numRuns: 40 });
});

test('event_sort_at: the database and the app agree on which listings are date-only', async () => {
  await fc.assert(fc.asyncProperty(fc.array(rowArb, { minLength: 1, maxLength: 12 }), async rows => {
    for (const r of await insertRows(rows)) {
      const appAllDay = dates.formatAllDay(r.starts_at, r.ends_at ?? undefined) !== null;
      const dbDateOnly = r.sort_at !== r.starts_at;
      if (r.content_kind === 'student_deadline') assert.equal(dbDateOnly, appAllDay, JSON.stringify(r));
      else assert.equal(dbDateOnly, false);
      // A deadline's label is when it is due: 11:59 PM exactly when date-only.
      const label = dates.eventTimeLabel({ contentKind: r.content_kind, startsAt: r.starts_at,
        endsAt: r.ends_at ?? undefined, sortAt: r.sort_at }, 'start');
      if (r.content_kind === 'student_deadline' && dbDateOnly) assert.equal(label, '11:59 PM');
    }
  }), { numRuns: 40 });
});

test('event_sort_at: writers cannot set sort_at, and an edit recomputes it', async () => {
  await fc.assert(fc.asyncProperty(rowArb, rowArb, async (before, after) => {
    const [row] = await insertRows([before]);
    await assert.rejects(db.query(`update events set sort_at = now() where id = $1`, [row.id]));
    await db.query('update events set starts_at = $2, ends_at = $3, content_kind = $4::event_content_kind where id = $1',
      [row.id, after.starts_at, after.ends_at, after.kind]);
    const { rows: [edited] } = await db.query('select sort_at from events where id = $1', [row.id]);
    // Same result as inserting the edited row fresh.
    const [fresh] = await insertRows([after]);
    assert.equal(iso(edited.sort_at), fresh.sort_at);
  }), { numRuns: 30 });
});

// Admin sign-in: at most five attempts per key in a ten-minute window, a sixth
// is refused with a retry-after inside the window, and the key recovers once
// the window ends. Time is advanced by moving the stored reset_at back.
test('admin login rate limit: never more than five per window, recovers after it, keys independent', async () => {
  const keys = ['a', 'b'].map(c => c.repeat(64));
  const opArb = fc.oneof(
    { weight: 3, arbitrary: fc.record({ call: fc.constantFrom(0, 0, 1) }) },
    { weight: 1, arbitrary: fc.record({ advance: fc.integer({ min: 1, max: 12 }) }) },
  );
  await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 30 }), async ops => {
    await db.query('delete from admin_login_attempts');
    const model = keys.map(() => null); // { attempts, remaining minutes }
    const allowedInWindow = keys.map(() => 0);
    for (const op of ops) {
      if ('advance' in op) {
        await db.query(`update admin_login_attempts set reset_at = reset_at - make_interval(mins => $1)`, [op.advance]);
        for (const state of model) if (state) state.remaining -= op.advance;
        continue;
      }
      const k = op.call;
      if (model[k] && model[k].remaining <= 0) model[k] = null;
      if (!model[k]) { model[k] = { attempts: 1, remaining: 10 }; allowedInWindow[k] = 0; }
      else model[k].attempts = Math.min(model[k].attempts + 1, 6);
      const { rows: [{ result }] } = await db.query(
        'select public.check_admin_login_rate_limit($1) as result', [keys[k]]);
      const ok = model[k].attempts <= 5;
      assert.equal(result.ok, ok, JSON.stringify({ op, model }));
      if (ok) {
        allowedInWindow[k] += 1;
        assert.equal(result.retry_after_seconds, 0);
      } else {
        assert.ok(result.retry_after_seconds >= 1 && result.retry_after_seconds <= model[k].remaining * 60,
          JSON.stringify({ result, model }));
      }
      assert.ok(allowedInWindow[k] <= 5);
    }
  }), { numRuns: 40 });
});
