import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Checkpoints } from '../src/checkpoints.js';
import { discoverTargets } from '../src/discovery.js';
import { ingestRepository } from '../src/ingest.js';
import { investigate } from '../src/investigate.js';
import { command } from '../src/process.js';
import { sandboxImage } from '../src/sandbox.js';
import { fixtureRepo, tempDir } from './fixture.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 90_000, windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

test('CLI help and invalid arguments return the correct status codes', () => {
  const help = cli('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);
  assert.equal(cli().status, 2);
  assert.equal(cli('run', 'ext::bad').status, 2);
  assert.equal(cli('resume', '../outside').status, 2);
  assert.equal(cli('run', 'https://example.com/repo', '--ref', 'one', '--ref', 'two').status, 2);
});

test('CLI failure is nonzero and the actual Git failure is persisted and inspectable', t => {
  const source = fixtureRepo(t);
  const workspace = tempDir(t);
  const run = cli('run', source.url, '--ref', 'does-not-exist', '--workspace', workspace);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /couldn't find remote ref/i);
  const id = /Run ID: ([a-f0-9-]+)/.exec(run.stderr)?.[1];
  assert(id);
  const status = cli('status', id, '--workspace', workspace);
  assert.equal(status.status, 0, status.stderr);
  const state = JSON.parse(status.stdout);
  assert.equal(state.run.status, 'failed');
  assert.equal(state.run.commit_hash, null);
  assert.equal(state.attempts[0].status, 'failed');
  assert.match(state.attempts[0].failure, /couldn't find remote ref/i);
  assert(state.omegaCheckpoints.some((record: { phase: string }) => record.phase === 'failed'));
});

test('corrupted or truncated checkpoint databases are never replaced', t => {
  const file = join(tempDir(t), 'checkpoints.sqlite');
  for (const content of ['', 'not a database']) {
    writeFileSync(file, content);
    assert.throws(() => new Checkpoints(file), /refusing to replace|refusing to reset/);
    assert.equal(readFileSync(file, 'utf8'), content);
  }
});

test('SIGKILL releases the SQLite process lock and resumes without a second ingest', { timeout: 45_000 }, async t => {
  const source = fixtureRepo(t);
  const workspace = tempDir(t);
  const file = join(workspace, 'checkpoints.sqlite');
  const id = randomUUID();
  const original = new Checkpoints(file);
  original.create(id, source.url, 'HEAD');
  original.close();

  const worker = fork(fileURLToPath(new URL('./interruption-worker.js', import.meta.url)), [workspace, id], { silent: true });
  let stderr = '';
  worker.stderr?.on('data', value => { stderr += value; });
  const exit = once(worker, 'exit');
  let current: Checkpoints | undefined;
  try {
    const firstEvent = await Promise.race([once(worker, 'message'), exit]);
    assert.equal(firstEvent[0], 'sandbox-started', stderr);
    current = new Checkpoints(file);
    assert.equal(current.run(id).commit_hash, source.commit);
    assert.deepEqual(current.snapshot(id).steps.map(step => step.status), ['succeeded', 'running', 'pending']);
    await assert.rejects(investigate(current, workspace, id), /already be active/);
    assert(worker.kill('SIGKILL'));
    assert.notDeepEqual(await exit, [0, null]);
    const result = await investigate(current, workspace, id, {
      ingest: async () => { throw new Error('completed ingest ran again'); },
      sandbox: async (_, checkout) => { assert.match(readFileSync(join(checkout, 'app.js'), 'utf8'), /db.insert/); },
      discover: discoverTargets,
    });
    assert.equal(result.run.status, 'succeeded');
    assert.equal(result.run.commit_hash, source.commit);
    assert.deepEqual(result.attempts.map(attempt => [attempt.step, attempt.status]), [
      ['ingest', 'succeeded'], ['sandbox', 'interrupted'], ['sandbox', 'succeeded'], ['discover', 'succeeded'],
    ]);
    assert(result.attempts.every(attempt => attempt.started_at && attempt.finished_at));
    assert(result.omegaCheckpoints.some(checkpoint => checkpoint.phase === 'finished'));
    assert(result.report?.candidates.length);
    assert.deepEqual(await investigate(current, workspace, id), result);
  } finally {
    current?.close();
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill('SIGKILL');
      await exit;
    }
  }
  const reopened = new Checkpoints(file);
  try { assert.equal(reopened.snapshot(id).run.status, 'succeeded'); }
  finally { reopened.close(); }
});

test('CLI runs to completion against a controlled repository and real Docker', { timeout: 120_000 }, async t => {
  try {
    if (await command('docker', ['info', '--format', '{{.OSType}}'], { timeout: 10_000 }) !== 'linux') {
      t.skip('Requires Docker Linux container mode'); return;
    }
    await command('docker', ['image', 'inspect', sandboxImage], { timeout: 10_000 });
  } catch (error) { t.skip(String(error)); return; }
  const source = fixtureRepo(t);
  const workspace = tempDir(t);
  const result = cli('run', source.url, '--ref', 'main', '--workspace', workspace);
  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(result.stdout);
  assert.equal(state.run.status, 'succeeded');
  assert.equal(state.run.commit_hash, source.commit);
  assert.deepEqual(state.report.confirmedBugs, []);
  assert(state.report.candidates.length > 0);
  const resumed = cli('resume', state.run.id, '--workspace', workspace);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(JSON.parse(resumed.stdout), state);
  t.diagnostic(`CLI: ${state.run.status}; commit ${state.run.commit_hash}; steps ${state.steps.map((step: { name: string; status: string }) => `${step.name}=${step.status}`).join(', ')}; ${state.report.candidates.length} candidates; resume returned the saved report`);
});
