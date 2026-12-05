// Run with PGLITE_MODULE pointing to @electric-sql/pglite's ESM entrypoint.
// Executes the admin decisions migration: a delete and a "different events"
// decision as single locked transactions, and a remap that honors decisions
// saved after reconciliation planned it. PGlite has one connection, so the
// interleavings themselves are checked by verification/admin-overrides.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const db = new PGlite();
await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
for (const name of ['20260513073310_init_schema.sql', '20260527000000_add_event_lock.sql',
  '20260528010000_discord_notifications.sql', '20260529000000_deleted_events.sql',
  '20260530000000_event_content_kind.sql', '20260531000000_event_has_free_food.sql',
  '20260531010000_discord_notification_stable_keys.sql',
  '20260909000000_event_content_kind_application.sql', '20260911000000_source_assessments.sql',
  '20260912000000_source_assessment_fanout_overrides.sql', '20260913000000_instagram_posts.sql',
  '20260916000000_instagram_only_publication.sql', '20260919000000_drop_event_is_free.sql',
  '20260922000000_event_duplicate_hosts.sql', '20260922010000_reconcile_legacy_duplicates.sql',
  '20260925010000_drop_highlander_link_reconcile.sql', '20260926010000_publication_noop_writes.sql',
  '20260927000000_duplicate_review_queue.sql', '20261125000000_follow_up_posts.sql',
  '20261204000000_admin_decisions_under_publication_lock.sql']) {
  await db.exec(await readFile(new URL(name, migrations), 'utf8'));
}

function row(id, extra = {}) {
  return { id, title: 'Workshop', description: 'An actual workshop',
    starts_at: '2026-12-10T22:00:00Z', ends_at: '2026-12-11T00:00:00Z', all_day: false,
    location: 'HUB', host: 'Club', host_handle: 'club', category: 'academic',
    content_kind: 'student_event', tags: [], source: 'instagram', has_free_food: false,
    rsvp_required: false, scraped_at: '2026-12-01T19:00:00Z', ...extra };
}
const update = (key, rows = []) => ({
  source_key: `instagram:${key}`, origin: 'instagram', assessment: { status: 'complete', reason: 'test' },
  rows, known_event_ids: [],
});
const publish = updates => db.query('select reconcile_source_assessments($1::jsonb)', [JSON.stringify(updates)]);
const ids = async () => (await db.query('select id from events order by id')).rows.map(r => r.id);
const event = async id => (await db.query('select * from events where id = $1', [id])).rows[0];
const remap = removals => db.query('select remap_assessed_event_sources($1::jsonb)', [JSON.stringify(removals)]);
async function reset() {
  await db.exec('truncate events, source_assessments, deleted_events, discord_notifications, event_duplicate_reviews');
}

test('a delete tombstones the listing and removes it, and its post cannot bring it back', async () => {
  await reset();
  await publish([update('post:1', [row('ig_a_p1')])]);
  await db.query("select delete_event('ig_a_p1')");

  assert.deepEqual(await ids(), []);
  const tombstones = (await db.query('select event_id from deleted_events')).rows.map(r => r.event_id);
  assert.deepEqual(tombstones, ['ig_a_p1']);
  await publish([update('post:1', [row('ig_a_p1', { title: 'Workshop, updated' })])]);
  assert.deepEqual(await ids(), []);

  // Deleting again, or a listing already gone, still leaves one tombstone.
  await db.query("select delete_event('ig_a_p1')");
  assert.equal((await db.query('select count(*)::int as n from deleted_events')).rows[0].n, 1);
});

test('a "different" decision saves both listings in byte order', async () => {
  await reset();
  await publish([update('post:1', [row('ig_b_p1')]), update('post:2', [row('ig_a_p2', { location: 'SSC' })])]);
  await db.query("select mark_events_different('ig_b_p1', 'ig_a_p2')");

  const [review] = (await db.query('select * from event_duplicate_reviews')).rows;
  assert.equal(review.event_id, 'ig_a_p2');
  assert.equal(review.other_event_id, 'ig_b_p1');
  assert.equal(review.status, 'different');
  assert.equal(review.kept_event_id, null);
  assert.equal(review.event_snapshot.location, 'SSC');
  assert.equal(review.other_snapshot.id, 'ig_b_p1');
  assert.ok(review.decided_at);
  assert.deepEqual(await ids(), ['ig_a_p2', 'ig_b_p1']);
});

test('a "different" decision replaces a pending flag and needs both listings', async () => {
  await reset();
  await publish([update('post:1', [row('ig_a_p1')]), update('post:2', [row('ig_b_p2')])]);
  await db.query("insert into event_duplicate_reviews(event_id, other_event_id) values ('ig_a_p1', 'ig_b_p2')");
  await db.query("select mark_events_different('ig_a_p1', 'ig_b_p2')");
  const reviews = (await db.query('select status from event_duplicate_reviews')).rows;
  assert.deepEqual(reviews, [{ status: 'different' }]);

  await assert.rejects(db.query("select mark_events_different('ig_a_p1', 'ig_a_p1')"), /two different/);
  await assert.rejects(db.query("select mark_events_different('ig_a_p1', 'ig_gone')"), /no longer exists/);
});

test('a merge planned before the pair was judged different aborts', async () => {
  await reset();
  await publish([update('post:1', [row('ig_a_p1')]), update('post:2', [row('ig_b_p2')])]);
  const removal = { id: 'ig_b_p2', replacement_id: 'ig_a_p1',
    updated_at: (await event('ig_b_p2')).updated_at.toISOString() };
  await db.query("select mark_events_different('ig_b_p2', 'ig_a_p1')");

  await assert.rejects(remap([removal]), /judged ig_b_p2 and ig_a_p1 different/);
  assert.deepEqual(await ids(), ['ig_a_p1', 'ig_b_p2']);
  const sources = (await db.query("select event_ids from source_assessments where source_key = 'instagram:post:2'")).rows[0];
  assert.deepEqual(sources.event_ids, ['ig_b_p2']);

  // A tombstone removal names no replacement, so a decision does not block it.
  await db.query("insert into deleted_events(event_id) values ('ig_b_p2')");
  await remap([{ ...removal, replacement_id: null }]);
  assert.deepEqual(await ids(), ['ig_a_p1']);
});

test('a merge of a pair nobody judged different still goes ahead', async () => {
  await reset();
  await publish([update('post:1', [row('ig_a_p1')]), update('post:2', [row('ig_b_p2')])]);
  await db.query("insert into event_duplicate_reviews(event_id, other_event_id) values ('ig_a_p1', 'ig_b_p2')");
  await remap([{ id: 'ig_b_p2', replacement_id: 'ig_a_p1',
    updated_at: (await event('ig_b_p2')).updated_at.toISOString() }]);
  assert.deepEqual(await ids(), ['ig_a_p1']);
});

test('public roles cannot delete or decide', async () => {
  await reset();
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`);
    try {
      await assert.rejects(db.query("select delete_event('ig_a_p1')"), /permission denied/);
      await assert.rejects(db.query("select mark_events_different('ig_a_p1', 'ig_b_p2')"), /permission denied/);
    } finally {
      await db.exec('reset role');
    }
  }
});
