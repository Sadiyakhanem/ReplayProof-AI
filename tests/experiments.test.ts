import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Checkpoints } from '../src/checkpoints.js';
import { discoverTargets } from '../src/discovery.js';
import { ExperimentDocker, inspectExitStatus, nodeImage } from '../src/experiment-docker.js';
import { installationMetadata } from '../src/experiment-dependencies.js';
import { classify, planExperiment, type ExperimentExecution } from '../src/experiments.js';
import { command, CommandTimeout } from '../src/process.js';
import { repairPrompt } from '../src/repair-agent.js';
import { fixtureRepo, tempDir } from './fixture.js';

const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));
test('live Tirion subscription repairs only the generated vulnerable fixture', { skip: process.env.REPLAYPROOF_LIVE_REPAIR !== '1', timeout: 240_000 }, async t => {
  assert(await requireImages(t), 'Live demonstration requires both Docker images');
  const script = fileURLToPath(new URL('../../scripts/crash-fixture.mjs', import.meta.url));
  const generated = spawnSync(process.execPath, [script, 'vulnerable'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr);
  const fixture = JSON.parse(generated.stdout);
  const workspace = tempDir(t);
  const run = call(workspace, 'run', fixture.url);
  const initial = call(workspace, 'experiment', run.run.id);
  assert.equal(initial.job.validate.status, 'confirmed');
  const result = callWithExit(workspace, [0, 1], 'repair', initial.job.id);
  assert.equal(result.status, 'verified');
  assert.equal(result.repository.commit, fixture.commit);
  const attempt = result.attempts.find((item: { verification?: { accepted: boolean } }) => item.verification?.accepted);
  assert.equal(attempt.verification.testBefore.exitCode, 0);
  assert.equal(attempt.verification.testAfter.exitCode, 0);
  assert(!attempt.prompt.includes('useSeparateAcknowledgement'));
  assert(!attempt.prompt.includes('__REPLAYPROOF_LEDGER__'));
  const before = initial.job.execute.evidence.trials.map((trial: { phases: { stdout: string }[] }) => trial.phases.at(-1)?.stdout.trim());
  const after = attempt.verification.evidence.trials.map((trial: { phases: { stdout: string }[] }) => trial.phases.at(-1)?.stdout.trim());
  assert(before.every((line: string) => line.includes('"retry":2')));
  assert(after.every((line: string) => line.includes('"retry":1')));
  t.diagnostic(`LIVE TIRION: commit ${fixture.commit}; generation ${attempt.generationMs}ms; verification ${attempt.verificationMs}ms; tests 0 -> 0; ${before.join(' | ')} -> ${after.join(' | ')}\n${attempt.diff}`);
});

function call(workspace: string, ...args: string[]) {
  return callWithExit(workspace, [0], ...args);
}

function callWithExit(workspace: string, expected: number[], ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args, '--workspace', workspace], { encoding: 'utf8', timeout: 180_000, windowsHide: true });
  if (result.error) throw result.error;
  assert(result.status !== null && expected.includes(result.status), result.stderr);
  return JSON.parse(result.stdout);
}

function crashFixture(t: TestContext, vulnerable: boolean) {
  const source = fixtureRepo(t);
  const template = readFileSync(new URL('../../tests/fixtures/crash-workload.cjs', import.meta.url), 'utf8');
  writeFileSync(join(source.directory, 'workload.cjs'), template.replace('__REPLAYPROOF_LEDGER__', String(vulnerable)));
  writeFileSync(join(source.directory, 'replayproof.experiment.json'), JSON.stringify({ version: 1, entry: 'workload.cjs', timeoutMs: 12_000 }));
  source.git('add', '--', '.');
  source.git('commit', '--quiet', '-m', vulnerable ? 'Controlled duplicate-write defect' : 'Controlled idempotent correction');
  return source;
}

async function requireImages(t: TestContext): Promise<string | null> {
  try {
    const id = await nodeImage();
    await command('docker', ['image', 'inspect', 'alpine:3.22'], { timeout: 10_000 });
    return id;
  } catch (error) { t.skip(String(error)); return null; }
}

test('planner matches discovered evidence only when a supported contract exists', t => {
  const fixture = crashFixture(t, true);
  const report = discoverTargets(fixture.directory);
  const plan = planExperiment(fixture.directory, report, ['replay']);
  assert.equal(plan.supported?.targetFile, 'workload.cjs');
  assert(plan.supported?.candidateLines.length);
  assert(plan.unsupported.some(candidate => candidate.path === 'app.js'));
  const bare = fixtureRepo(t);
  const unsupported = planExperiment(bare.directory, discoverTargets(bare.directory), ['replay']);
  assert.equal(unsupported.supported, null);
  assert(unsupported.unsupported.length);
});

test('dependency preparation rejects unlocked and non-registry package sources', t => {
  const root = tempDir(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { foo: 'git+https://example.invalid/foo' } }));
  assert.throws(() => installationMetadata(root), /exact public registry versions/);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { foo: '1.0.0' } }));
  assert.throws(() => installationMetadata(root), /version 3/);
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/foo': { version: '1.0.0', resolved: 'https://example.invalid/foo.tgz' } } }));
  assert.throws(() => installationMetadata(root), /integrity-locked/);
});

test('repair input rejects credential-like material before it can be persisted or sent', () => {
  assert.throws(() => repairPrompt({ file: 'workload.cjs', source: '-----BEGIN PRIVATE KEY-----', commit: 'fixture', evidence: null, previous: null }), /Credential-like/);
});

test('classification rejects baseline failures, timeouts and non-reproduced violations', () => {
  const evidence: ExperimentExecution = { imageId: 'fixture', preparation: { phase: 'prepare', exitCode: 0, stop: 'normal', stdout: '', stderr: '' },
    baseline: { phases: [], violations: [], incomplete: null }, trials: [
      { phases: [], violations: ['duplicate-retried-operation'], incomplete: null },
      { phases: [], violations: [], incomplete: null },
    ] };
  assert.equal(classify(evidence).status, 'not-reproduced');
  evidence.trials[1].incomplete = 'configured timeout';
  assert.equal(classify(evidence).status, 'inconclusive');
  evidence.trials[1].incomplete = null;
  evidence.trials[1].violations = evidence.trials[0].violations;
  assert.equal(classify(evidence).status, 'confirmed');
  evidence.baseline!.violations = ['duplicate-retried-operation'];
  assert.equal(classify(evidence).status, 'inconclusive');
});

test('SQLite migrates a v1 ledger without dropping Milestone 1 runs', t => {
  const path = join(tempDir(t), 'db.sqlite');
  const id = randomUUID();
  const created = new Checkpoints(path);
  created.create(id, 'https://example.invalid/repo', 'HEAD');
  created.close();
  const old = new DatabaseSync(path);
  old.exec('DROP TABLE repair_jobs; DROP TABLE experiment_omega; DROP TABLE experiment_attempts; DROP TABLE experiment_jobs; PRAGMA user_version=1;');
  old.close();
  const upgraded = new Checkpoints(path);
  try {
    assert.equal(upgraded.run(id).status, 'pending');
    upgraded.experiments.create(id, id, null);
    assert.equal(upgraded.experiments.get(id).status, 'pending');
  } finally { upgraded.close(); }
});

test('Docker exit status retries only one timed-out read of the same container', async () => {
  const id = 'a'.repeat(64);
  let reads = 0;
  const timeout = new CommandTimeout('Docker inspect timed out');
  assert.equal(await inspectExitStatus(id, async (program, args, options) => {
    assert.equal(program, 'docker');
    assert.deepEqual(args, ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', id]);
    assert.equal(options.timeout, 10_000);
    if (++reads === 1) throw timeout;
    return 'exited 137';
  }), 'exited 137');
  assert.equal(reads, 2);

  reads = 0;
  await assert.rejects(inspectExitStatus(id, async () => { reads++; throw timeout; }), error => error === timeout);
  assert.equal(reads, 2);

  for (const failure of [new Error('Permission denied'), new Error('Output limit exceeded')]) {
    reads = 0;
    await assert.rejects(inspectExitStatus(id, async () => { reads++; throw failure; }), error => error === failure);
    assert.equal(reads, 1);
  }
});

test('real Docker process timeout is recorded, not mistaken for injected termination', { timeout: 30_000 }, async t => {
  const image = await requireImages(t);
  if (!image) return;
  const docker = new ExperimentDocker(randomUUID(), image);
  const result = await docker.run({ phase: 'deliberate-timeout', args: ['-e', 'setInterval(() => {}, 1000)'], mounts: [], timeoutMs: 2500 });
  assert.equal(result.stop, 'timeout');
  assert.equal(result.exitCode, 137);
});

test('controlled duplicate-write fixture is confirmed in two real Docker trials and independently replayed', { timeout: 240_000 }, async t => {
  if (!await requireImages(t)) return;
  const fixture = crashFixture(t, true);
  const workspace = tempDir(t);
  const run = call(workspace, 'run', fixture.url, '--ref', 'main');
  const first = call(workspace, 'experiment', run.run.id);
  assert.equal(first.repository.commit, run.run.commit_hash);
  assert.equal(first.job.validate.status, 'confirmed', JSON.stringify(first.job.execute));
  assert.deepEqual(first.job.validate.violations, ['duplicate-retried-operation']);
  assert.equal(first.job.execute.evidence.baseline.violations.length, 0);
  for (const trial of first.job.execute.evidence.trials) {
    assert(trial.phases.some((phase: { stop: string; exitCode: number }) => phase.stop === 'injected-kill' && phase.exitCode === 137));
    assert.match(trial.phases.at(-1).stdout, /"seed":1,"retry":2/);
  }
  assert.equal(first.job.plan.supported.replay[3], first.job.id);
  assert(first.omegaCheckpoints.some((record: { phase: string }) => record.phase === 'finished'));
  const replay = call(workspace, 'replay', first.job.id);
  assert.notEqual(replay.job.id, first.job.id);
  assert.equal(replay.job.pinned_image, first.job.pinned_image);
  assert.deepEqual(replay.job.validate, first.job.validate);
  assert.deepEqual(call(workspace, 'experiment-status', replay.job.id), replay);
  t.diagnostic(`CONTROLLED DEFECT: commit ${first.repository.commit}; baseline passed; both killed (137); retry count 2 twice; independent replay ${replay.job.validate.status}`);
});

test('controlled corrected fixture survives a worker kill, releases stale resources, and is not flagged', { timeout: 180_000 }, async t => {
  const image = await requireImages(t);
  if (!image) return;
  const fixture = crashFixture(t, false);
  const workspace = tempDir(t);
  const run = call(workspace, 'run', fixture.url, '--ref', 'main');
  const id = run.run.id;
  const database = new Checkpoints(join(workspace, 'checkpoints.sqlite'));
  database.experiments.create(id, id, null);
  database.close();
  const worker = fork(fileURLToPath(new URL('./experiment-interruption-worker.js', import.meta.url)), [workspace, id], { silent: true });
  const exit = once(worker, 'exit');
  let stderr = '';
  worker.stderr?.on('data', part => { stderr += part; });
  const volumes = () => command('docker', ['volume', 'ls', '--filter', `label=com.replayproof.experiment=${id}`, '--format', '{{.Name}}'], { timeout: 10_000 });
  try {
    const event = await Promise.race([once(worker, 'message'), exit]);
    assert.equal(event[0], 'execution-started', stderr);
    assert.match(await volumes(), /-first$/);
    assert(worker.kill('SIGKILL'));
    assert.notDeepEqual(await exit, [0, null]);
    const corrected = call(workspace, 'experiment-resume', id);
    assert.equal(corrected.job.validate.status, 'passed', JSON.stringify(corrected.job.execute));
    assert.deepEqual(corrected.job.validate.violations, []);
    assert.deepEqual(corrected.attempts.map((attempt: { stage: string; status: string }) => [attempt.stage, attempt.status]), [
      ['plan', 'succeeded'], ['execute', 'interrupted'], ['execute', 'succeeded'], ['validate', 'succeeded'],
    ]);
    for (const trial of corrected.job.execute.evidence.trials) assert.match(trial.phases.at(-1).stdout, /"seed":1,"retry":1/);
    assert.equal(await volumes(), '');
    t.diagnostic(`CONTROLLED CORRECTION: commit ${corrected.repository.commit}; interrupted execution retried; retry count 1 twice; stale volumes removed; ${corrected.job.validate.status}`);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) { worker.kill('SIGKILL'); await exit; }
    await new ExperimentDocker(id, image).clean();
  }
});
