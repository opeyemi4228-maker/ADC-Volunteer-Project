import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DIR = 'memory://';
process.env.APP_SECRET = 'isolated-scale-test-secret';
process.env.SMS_PROVIDER = 'console';
for (const key of ['DATABASE_URL', 'DATABASE_URL_POOLED', 'APP_DATABASE_URL', 'SITE_URL', 'CRON_SECRET']) delete process.env[key];

let db, crypto, cache, memo, messages;
before(async () => {
  db = await import('../lib/db.js');
  crypto = await import('../lib/crypto.js');
  cache = await import('../lib/shared-cache.js');
  memo = await import('../lib/memo.js');
  messages = await import('../lib/messages.js');
});
after(() => db.closeDb());

test('a shared figure is worked out once for many callers, then served from the table', async () => {
  let runs = 0;
  const compute = async () => { runs += 1; await new Promise((r) => setTimeout(r, 30)); return { n: 42, at: '2026-12-05 10:00:00' }; };
  const results = await Promise.all(Array.from({ length: 10 }, () => cache.shared('test-once', 60_000, compute)));
  assert.equal(runs, 1);
  assert.ok(results.every((r) => r.n === 42 && r.at === '2026-12-05 10:00:00'), 'values survive the JSON round trip');

  // Another server (an empty local cache) reads the stored value without working it out again.
  memo.clearMemo();
  assert.deepEqual(await cache.shared('test-once', 60_000, compute), { n: 42, at: '2026-12-05 10:00:00' });
  assert.equal(runs, 1);
});

test('while one server refreshes a stale figure, the others serve the stored one', async () => {
  await cache.shared('test-stale', 60_000, async () => 'old');
  await db.run("UPDATE shared_cache SET computed_at = now() - interval '1 hour' WHERE key = 'test-stale'");
  // Someone else holds the lease: we must not compute.
  await db.run("UPDATE shared_cache SET lease_until = now() + interval '1 minute' WHERE key = 'test-stale'");
  memo.clearMemo();
  assert.equal(await cache.shared('test-stale', 60_000, async () => { throw new Error('must not run'); }), 'old');
  // Lease gone: this server refreshes it.
  await db.run("UPDATE shared_cache SET lease_until = NULL WHERE key = 'test-stale'");
  memo.clearMemo();
  assert.equal(await cache.shared('test-stale', 60_000, async () => 'new'), 'new');
});

test('a failed refresh keeps serving the last stored figure', async () => {
  await cache.shared('test-fail', 60_000, async () => 7);
  await db.run("UPDATE shared_cache SET computed_at = now() - interval '1 hour' WHERE key = 'test-fail'");
  memo.clearMemo();
  assert.equal(await cache.shared('test-fail', 60_000, async () => { throw new Error('database busy'); }), 7);
  assert.equal(await db.scalar("SELECT lease_until IS NULL FROM shared_cache WHERE key = 'test-fail'"), true, 'the lease is released');
});

test('cache keys name the exact query', () => {
  const a = cache.cacheKey('t', 'SELECT 1 WHERE x = :x', { x: 1 });
  assert.equal(a, cache.cacheKey('t', 'SELECT 1 WHERE x = :x', { x: 1 }));
  assert.notEqual(a, cache.cacheKey('t', 'SELECT 1 WHERE x = :x', { x: 2 }));
  assert.match(a, /^t:[\w-]{22}$/);
});

async function volunteers(n, prefix) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const id = `${prefix}-${i}`;
    const phone = `+234803${String(1000000 + i).slice(-7)}`;
    await db.run(
      `INSERT INTO volunteers (id, public_id, first_name, surname, name_key, gender, date_of_birth, phone_enc, phone_hash, vote_state_code, vote_lga_code, vote_ward_code, pvc_status)
       VALUES (:id, :pid, 'Ada', 'Okafor', 'ada okafor', 'female', '1990-01-01', :enc, :h, 'LAG', 'LAG-001', 'LAG-001-01', 'yes')`,
      { id, pid: `V-${id}`, enc: crypto.seal(phone), h: crypto.blind(`${prefix}${phone}`) },
    );
    ids.push(id);
  }
  return ids;
}

async function message(id, ids) {
  await db.run(`INSERT INTO messages (id, channel, body, audience, recipient_count, estimated_cost, status) VALUES (:id, 'sms', 'Meeting at 4pm', '{}', :n, 0, 'sending')`, { id, n: ids.length });
  for (const v of ids) await db.run('INSERT INTO message_recipients (message_id, volunteer_id) VALUES (:id, :v)', { id, v });
}

test('a big message is sent in batches by parallel workers, each person once', async () => {
  const ids = await volunteers(450, 'bulk');
  await message('m-bulk', ids);
  const before = await db.scalar("SELECT COUNT(*) FROM outbox WHERE body = 'Meeting at 4pm'");
  // Three workers at once, as hand-overs can overlap.
  const states = await Promise.all([messages.deliverSome('m-bulk'), messages.deliverSome('m-bulk'), messages.deliverSome('m-bulk')]);
  assert.ok(states.includes('done'));
  assert.equal(await db.scalar("SELECT COUNT(*) FROM message_recipients WHERE message_id = 'm-bulk' AND status = 'sent'"), 450);
  assert.equal(await db.scalar("SELECT COUNT(*) FROM outbox WHERE body = 'Meeting at 4pm'") - before, 450, 'nobody got it twice');
  assert.equal(await db.scalar("SELECT status FROM messages WHERE id = 'm-bulk'"), 'sent');
});

test('a worker out of time says "more", and the next one finishes', async () => {
  const ids = await volunteers(30, 'slow');
  await message('m-slow', ids);
  assert.equal(await messages.deliverSome('m-slow', 0), 'more');
  assert.equal(await messages.deliverSome('m-slow'), 'done');
  assert.equal(await db.scalar("SELECT COUNT(*) FROM message_recipients WHERE message_id = 'm-slow' AND status = 'sent'"), 30);
});

test('a batch held by a live worker is left alone; one from a crashed worker is resent', async () => {
  const ids = await volunteers(5, 'crash');
  await message('m-crash', ids);
  await db.run("UPDATE message_recipients SET status = 'sending', claimed_at = now() WHERE message_id = 'm-crash'");
  assert.equal(await messages.deliverSome('m-crash'), 'busy');
  await db.run("UPDATE message_recipients SET claimed_at = now() - interval '11 minutes' WHERE message_id = 'm-crash'");
  assert.equal(await messages.deliverSome('m-crash'), 'done');
  assert.equal(await db.scalar("SELECT COUNT(*) FROM message_recipients WHERE message_id = 'm-crash' AND status = 'sent'"), 5);
});

test('recipients whose record is gone are marked failed, not retried forever', async () => {
  const ids = await volunteers(3, 'gone');
  await message('m-gone', [...ids, 'no-such-volunteer']);
  assert.equal(await messages.deliverSome('m-gone'), 'done');
  assert.equal(await db.scalar("SELECT status FROM message_recipients WHERE message_id = 'm-gone' AND volunteer_id = 'no-such-volunteer'"), 'failed');
});

test('name search uses the trigram indexes', async () => {
  const plan = (await db.all("EXPLAIN SELECT id FROM volunteers v WHERE v.first_name || ' ' || v.surname ILIKE '%okaf%'")).map((r) => Object.values(r)[0]).join('\n');
  await db.run('SET enable_seqscan = off');
  const forced = (await db.all("EXPLAIN SELECT id FROM volunteers v WHERE v.first_name || ' ' || v.surname ILIKE '%okaf%'")).map((r) => Object.values(r)[0]).join('\n');
  await db.run('SET enable_seqscan = on');
  // On a tiny table the planner may prefer a scan; the index must at least be usable.
  assert.match(plan + forced, /idx_vol_name_fs_trgm/);
});
