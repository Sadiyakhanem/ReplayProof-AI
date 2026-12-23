import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { campaignStatus } from '../src/campaign.js';
import { tempDir } from './fixture.js';

test('recovers a killed campaign worker without repeating an unconfirmed repair dispatch', { timeout: 45_000 }, async t => {
  const directory = tempDir(t);
  const worker = fileURLToPath(new URL('./fixtures/interrupted-local-campaign.js', import.meta.url));
  const start = (mode: string) => {
    const child = fork(worker, [directory, mode], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const exited = once(child, 'exit');
    const message = Promise.race([once(child, 'message').then(([value]) => value), exited.then(() => {
      throw new Error('Worker exited before sending its checkpoint');
    })]);
    return { child, exited, message };
  };
  const initial = start('interrupt');
  assert.equal(await initial.message, 'dispatch-marker-saved');
  const before = campaignStatus(directory);
  const baseline = readFileSync(join(directory, 'baseline.json'));
  const marker = readFileSync(join(directory, 'provider-dispatched.json'));
  assert.equal(before.targets.find(t => t.task === 'repair')?.state, 'running');
  assert(initial.child.kill('SIGKILL'));
  const [exitCode, signal] = await initial.exited;
  assert(exitCode !== 0 || signal !== null);
  const restarted = start('resume');
  const result = await restarted.message;
  assert.equal(result.reason, 'proposal-unconfirmed-no-repeat');
  assert.deepEqual(await restarted.exited, [0, null]);
  const after = campaignStatus(directory);
  assert.equal(after.campaign.deadline_at, before.campaign.deadline_at);
  assert.deepEqual(after.targets.map(t => t.id), before.targets.map(t => t.id));
  assert(after.activity.some(event => event.event === 'interrupted'));
  assert.deepEqual(readFileSync(join(directory, 'baseline.json')), baseline);
  assert.deepEqual(readFileSync(join(directory, 'provider-dispatched.json')), marker);
  assert(!existsSync(join(directory, 'proposal.json')));
  assert(!existsSync(join(directory, 'quality.json')));
});
