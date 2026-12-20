import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { campaignStatus, coordinateCampaign, type CampaignResult } from '../src/campaign.js';
import { runIdPattern } from '../src/checkpoints.js';
import { tempDir } from './fixture.js';

const sixHours = 6 * 60 * 60 * 1_000;
const first = { url: 'https://example.invalid/first', ref: 'main' };
const second = { url: 'https://example.invalid/second', ref: 'main' };
const complete = { outcome: 'complete', reason: 'done' } as const;

function ledger(directory: string, sql: string) {
  const db = new DatabaseSync(join(directory, 'campaign.sqlite'), { readOnly: true });
  try {
    return db.prepare(sql).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

function virtualClock(start = 10_000) {
  let at = start;
  const sleeps: number[] = [];
  return { now: () => at, advance: (ms: number) => { at += ms; }, sleeps,
    wait: async (ms: number) => { assert(ms > 0); sleeps.push(ms); at += ms; } };
}

test('ends a six-hour window early when work is exhausted without inventing idle time', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const start = clock.now();
  await coordinateCampaign({ directory, targets: [first], durationMs: sixHours, ...clock, run: async (target, id) => {
    assert.deepEqual(target, first);
    assert.match(id, runIdPattern);
    assert.deepEqual(ledger(directory, 'SELECT id,state FROM targets'), [{ id, state: 'running' }]);
    clock.advance(2_000);
    return complete;
  } });
  const end = start + 2_000;
  assert.equal(clock.now(), end);
  assert.deepEqual(clock.sleeps, []);
  assert.deepEqual(ledger(directory, 'SELECT start_at,deadline_at,ended_at FROM campaign'), [
    { start_at: start, deadline_at: start + sixHours, ended_at: end },
  ]);
  assert.deepEqual(ledger(directory, "SELECT at,event FROM activity WHERE phase='active' ORDER BY sequence"), [
    { at: start, event: 'dispatched' }, { at: start + 2_000, event: 'complete' },
  ]);
  assert.deepEqual(ledger(directory, 'SELECT phase,event FROM activity ORDER BY sequence DESC LIMIT 1'), [
    { phase: 'idle', event: 'exhausted' },
  ]);
  const report = JSON.parse(readFileSync(join(directory, 'campaign-report.json'), 'utf8'));
  assert.equal(report.termination, 'exhausted');
  assert.deepEqual(report.timing, { elapsedMs: 2_000, activeMs: 2_000, idleMs: 0, unobservedMs: 0 });
});

test('persists explicit future retries, blocks safely, and continues without a prompt', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const secret = 'private-test-credential';
  const third = { url: `https://example.invalid/${secret}`, ref: 'main' };
  const fourth = { ...first, ref: 'other' };
  const visited: Array<{ url: string; ref: string; at: number; id: string }> = [];
  let checkedBeforeSleeping = false;
  await coordinateCampaign({ directory, targets: [first, second, third, fourth], durationMs: 100, ...clock,
    wait: async ms => {
      if (!checkedBeforeSleeping) {
        assert.deepEqual(ledger(directory, 'SELECT state,retry_at FROM targets ORDER BY position'), [
          { state: 'retry', retry_at: 10_025 }, { state: 'blocked', retry_at: null },
          { state: 'blocked', retry_at: null }, { state: 'blocked', retry_at: null },
        ]);
        checkedBeforeSleeping = true;
      }
      await clock.wait(ms);
    },
    run: async ({ url, ref }, id): Promise<CampaignResult> => {
      visited.push({ url, ref, at: clock.now(), id });
      if (ref === 'other') return { outcome: 'retry', retryAt: clock.now(), reason: secret };
      if (url === second.url) return { outcome: 'blocked', reason: secret };
      if (url === third.url) throw new Error(secret);
      if (visited.length === 1) return { outcome: 'retry', retryAt: clock.now() + 25, reason: secret };
      return complete;
    },
  });
  assert(checkedBeforeSleeping);
  assert.deepEqual(visited.map(({ url, at }) => [url, at]), [
    [first.url, 10_000], [second.url, 10_000], [third.url, 10_000], [fourth.url, 10_000], [first.url, 10_025],
  ]);
  assert.equal(visited[0].id, visited[4].id);
  assert.deepEqual(ledger(directory, "SELECT reason FROM activity WHERE event='blocked' ORDER BY sequence"), [
    { reason: 'reported-blocked' }, { reason: 'run-error' }, { reason: 'invalid-retry-time' },
  ]);
  assert(!readFileSync(join(directory, 'campaign.sqlite')).includes(secret));
});

test('reopens using the pinned configuration and never repeats completed targets', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const targets = [first, first, { ...first, ref: 'refs/heads/main' }, second];
  const options = { directory, targets, durationMs: 100, ...clock };
  const visited: string[] = [];
  await coordinateCampaign({ ...options, run: async ({ url }) => { visited.push(url); return complete; } });
  const activity = ledger(directory, 'SELECT * FROM activity ORDER BY sequence');
  const run = async (): Promise<CampaignResult> => { assert.fail('A terminal campaign must not dispatch'); };
  await coordinateCampaign({ ...options, targets: [first, second], run });
  assert.deepEqual(visited, [first.url, second.url]);
  assert.deepEqual(ledger(directory, 'SELECT * FROM activity ORDER BY sequence'), activity);
  for (const changed of [{ targets: [second, first] }, { targets: [first] }, { durationMs: 110 }]) {
    await assert.rejects(coordinateCampaign({ ...options, ...changed, run }), /persisted configuration/);
  }
  await assert.rejects(coordinateCampaign({ ...options, durationMs: sixHours + 1, run }), /6 hours/);
  await assert.rejects(coordinateCampaign({ ...options, targets: [{ ...first, url: 'https://id:secret@example.invalid/repo' }], run }), /credential-free/);
});

test('resumes in-flight work at the original deadline using the same ID and an exclusive lock', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const options = { directory, targets: [first, second], durationMs: 100, ...clock };
  let interrupted = false;
  let lockRejected = false;
  const ids: string[] = [];
  await assert.rejects(coordinateCampaign({ ...options, now: () => interrupted ? NaN : clock.now(),
    run: async ({ url }, id) => {
      if (url === second.url) {
        ids.push(id);
        await assert.rejects(coordinateCampaign({ ...options, run: async () => complete }), /already be active/);
        lockRejected = true;
        interrupted = true;
      }
      return complete;
    },
  }), /Invalid campaign clock/);
  assert(lockRejected);
  assert.deepEqual(ledger(directory, 'SELECT state FROM targets ORDER BY position'), [{ state: 'complete' }, { state: 'running' }]);
  clock.advance(25);
  const resumed: string[] = [];
  await coordinateCampaign({ ...options, run: async ({ url }, id) => { resumed.push(url); ids.push(id); return complete; } });
  assert.deepEqual(resumed, [second.url]);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(clock.now(), 10_025);
  assert.deepEqual(ledger(directory, "SELECT at,target_id FROM activity WHERE event='interrupted'"), [{ at: 10_025, target_id: ids[0] }]);
});

test('restarts a persisted retry at its original time without busy-waiting', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const options = { directory, targets: [first], durationMs: 100, ...clock };
  let idBefore = '';
  await assert.rejects(coordinateCampaign({ ...options, wait: async () => {}, run: async (_target, id) => {
    idBefore = id;
    return { outcome: 'retry', reason: 'later', retryAt: 10_060 };
  } }), /wait did not advance/);
  assert.deepEqual(ledger(directory, 'SELECT state,retry_at FROM targets'), [{ state: 'retry', retry_at: 10_060 }]);
  clock.advance(20);
  const calls: Array<[number, string]> = [];
  await coordinateCampaign({ ...options, run: async (_target, id) => { calls.push([clock.now(), id]); return complete; } });
  assert.deepEqual(calls, [[10_060, idBefore]]);
  assert.deepEqual(clock.sleeps, [40]);
  assert.deepEqual(campaignStatus(directory).timing, { elapsedMs: 60, activeMs: 0, idleMs: 40, unobservedMs: 20 });
});

test('caps scheduled retries and does not start work inside the deadline margin', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const visited: Array<[string, number]> = [];
  await coordinateCampaign({ directory, targets: [first, second], durationMs: 1_000, ...clock,
    run: async ({ url }) => {
      visited.push([url, clock.now()]);
      return { outcome: 'retry', reason: 'later', retryAt: clock.now() + (url === first.url ? 1 : 990) };
    },
  });
  assert.deepEqual(visited, [[first.url, 10_000], [second.url, 10_000], [first.url, 10_001], [first.url, 10_002]]);
  assert.deepEqual(ledger(directory, 'SELECT state,retries,reason,retry_at FROM targets ORDER BY position'), [
    { state: 'blocked', retries: 2, reason: 'retry-limit', retry_at: null },
    { state: 'retry', retries: 1, reason: 'scheduled-retry', retry_at: 10_990 },
  ]);
  assert.equal(clock.now(), 10_002);
  assert.deepEqual(ledger(directory, "SELECT at FROM activity WHERE event='dispatch-closed'"), [{ at: 10_002 }]);
});

test('status distinguishes rejected, blocked, and completed targets without exposing caller text', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  await coordinateCampaign({ directory, targets: [first, second, { ...first, ref: 'other' }], durationMs: 100, ...clock,
    run: async ({ url, ref }) => ({ outcome: ref === 'other' ? 'complete' : url === first.url ? 'rejected' : 'blocked', reason: 'test-only detail' }) });
  const status = campaignStatus(directory);
  assert.deepEqual(status.targets.map(target => target.state), ['rejected', 'blocked', 'complete']);
  assert.equal(status.counts.rejected, 1);
  assert.equal(status.counts.blocked, 1);
  assert.equal(status.counts.complete, 1);
  assert(status.activity.some(event => event.event === 'rejected'));
  assert(!JSON.stringify(status).includes('test-only detail'));
});

test('queues only authorized follow-ups, reuses an interrupted task ID, and never requeues completed work', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  const options = { directory, targets: [first], allowedFollowUps: ['regression', 'review'], durationMs: 1_000, ...clock };
  let interrupted = false;
  const calls: Array<[string, string]> = [];
  await assert.rejects(coordinateCampaign({ ...options, now: () => interrupted ? NaN : clock.now(),
    run: async (target, id, task) => {
      assert.deepEqual(target, first);
      calls.push([task, id]);
      clock.advance(10);
      if (task === 'initial') return { ...complete, followUps: ['regression', 'unauthorized', 'regression'] };
      interrupted = true;
      return { ...complete, followUps: ['review'] };
    },
  }), /Invalid campaign clock/);
  assert.deepEqual(campaignStatus(directory).targets.map(task => [task.task, task.state]), [
    ['initial', 'complete'], ['regression', 'running'],
  ]);
  await assert.rejects(coordinateCampaign({ ...options, allowedFollowUps: ['changed'], run: async () => complete }), /persisted configuration/);
  clock.advance(20);
  await coordinateCampaign({ ...options, run: async (_target, id, task) => {
    calls.push([task, id]);
    clock.advance(10);
    return { ...complete, followUps: ['review', 'regression'] };
  } });
  assert.deepEqual(calls.map(([task]) => task), ['initial', 'regression', 'regression', 'review']);
  assert.equal(calls[1][1], calls[2][1]);
  const report = JSON.parse(readFileSync(join(directory, 'campaign-report.json'), 'utf8'));
  assert.deepEqual(report, JSON.parse(JSON.stringify(campaignStatus(directory))));
  assert.deepEqual(report.targets.slice(1).map((row: { parentId: string }) => row.parentId), [calls[0][1], calls[0][1]]);
  assert.deepEqual(report.timing, { elapsedMs: 60, activeMs: 30, idleMs: 0, unobservedMs: 30 });
  assert.equal(report.termination, 'exhausted');
  assert.deepEqual(clock.sleeps, []);
});

test('lets an in-flight stage finish beyond the deadline without dispatching another', async t => {
  const directory = tempDir(t);
  const clock = virtualClock();
  await coordinateCampaign({ directory, targets: [first, second], durationMs: 100, ...clock,
    run: async () => { clock.advance(150); return complete; },
  });
  assert.equal(clock.now(), 10_150);
  assert.deepEqual(clock.sleeps, []);
  assert.deepEqual(ledger(directory, 'SELECT state FROM targets ORDER BY position'), [{ state: 'complete' }, { state: 'pending' }]);
  assert.deepEqual(ledger(directory, 'SELECT deadline_at,ended_at FROM campaign'), [{ deadline_at: 10_100, ended_at: 10_150 }]);
});
