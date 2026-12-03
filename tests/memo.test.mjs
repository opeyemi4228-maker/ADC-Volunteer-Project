import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { memo, clearMemo } from '../lib/memo.js';

beforeEach(() => clearMemo());

test('a flood of requests runs the query once', async () => {
  let runs = 0;
  const slow = () => new Promise((r) => setTimeout(() => r(++runs), 20));
  const answers = await Promise.all(Array.from({ length: 1000 }, () => memo('k', 60_000, slow)));
  assert.equal(runs, 1);
  assert.ok(answers.every((a) => a === 1));
  assert.equal(await memo('k', 60_000, slow), 1, 'still fresh: no new query');
  assert.equal(runs, 1);
});

test('when the database fails, the last good value is served instead of an error', async () => {
  assert.equal(await memo('k', 0, async () => 'good'), 'good');
  let calls = 0;
  const down = async () => { calls += 1; throw new Error('database unreachable'); };
  assert.equal(await memo('k', 0, down), 'good');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await memo('k', 0, down), 'good', 'still served while the database is down');
  assert.equal(calls, 1, 'retries wait 5 seconds rather than hammering a struggling database');
});

test('with nothing cached yet, a failure is reported to the caller', async () => {
  await assert.rejects(memo('k', 60_000, async () => { throw new Error('down'); }), /down/);
});
