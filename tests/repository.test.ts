import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { nodeImage } from '../src/experiment-docker.js';
import { discoverTargets } from '../src/discovery.js';
import type { ProcessEvidence } from '../src/experiments.js';
import { classifyRepositorySuite, pilotCommit, pilotUrl, repositoryTestPlan, runRepositorySuite } from '../src/repository-probe.js';
import { publicGitHubUrl, repositoryAcceptance, repositoryStatus, runRepositoryWorkflow } from '../src/repository-workflow.js';
import { campaignResult, campaignTargets, coordinateM5Campaign, sixHoursMs } from '../src/m5-cli.js';
import { Checkpoints } from '../src/checkpoints.js';
import { investigate } from '../src/investigate.js';
import { ingestRepository } from '../src/ingest.js';
import { fixtureRepo, tempDir } from './fixture.js';
import { DatabaseSync } from 'node:sqlite';
import { observeRepositoryPatch, observerVerdict, observerVersion, repositoryPatchHash, type ObserverEvidence } from '../src/repository-observer.js';

test('public intake accepts GitHub only, and campaign requires full pinned commits', t => {
  assert.equal(publicGitHubUrl(`${pilotUrl}.git`), pilotUrl);
  for (const url of ['https://github.com.evil.invalid/a/b', 'https://x@github.com/a/b', 'https://github.com/a/b/tree/main', 'file:///tmp/a', 'https://github.com:444/a/b']) {
    assert.throws(() => publicGitHubUrl(url));
  }
  const plan = join(tempDir(t), 'campaign.json');
  writeFileSync(plan, JSON.stringify({ version: 1, targets: [{ url: pilotUrl, ref: 'main' }] }));
  assert.throws(() => campaignTargets(plan), /full pinned commit/);
  writeFileSync(plan, JSON.stringify({ version: 1, targets: [{ url: pilotUrl, ref: pilotCommit }] }));
  assert.deepEqual(campaignTargets(plan), [{ url: pilotUrl, ref: pilotCommit }]);
});

test('native test discovery refuses package scripts, dependencies and unsupported paths; only the reviewed pilot gets a probe', t => {
  const root = tempDir(t);
  const manifest = join(root, 'package.json');
  const name = '@velkina/retry-ladder';
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'index.js'), 'export const retry = () => {};');
  writeFileSync(join(root, 'runner.test.js'), '');
  const plan = () => repositoryTestPlan(root, discoverTargets(root), pilotUrl, pilotCommit);
  writeFileSync(manifest, JSON.stringify({ name, scripts: { test: 'node --test && other-command' } }));
  assert.match(plan().reason!, /exact native/);
  writeFileSync(manifest, JSON.stringify({ name, scripts: { test: 'node --test' }, devDependencies: { tap: '1.0.0' } }));
  assert.equal(plan().dependencyCounts.devDependencies, 1);
  assert.match(plan().reason!, /Dependency installation/);
  writeFileSync(manifest, JSON.stringify({ name, scripts: { test: 'node --test' } }));
  assert.deepEqual(plan().files, ['runner.test.js']);
  assert.equal(plan().deadline, true);
  assert.equal(repositoryTestPlan(root, discoverTargets(root), 'https://github.com/another/repo', pilotCommit).deadline, false);
  assert.equal(repositoryTestPlan(root, discoverTargets(root), pilotUrl, 'a'.repeat(40)).deadline, false);
  writeFileSync(join(root, 'runner.test.ts'), '');
  assert(plan().files.includes('runner.test.ts'));
  writeFileSync(join(root, 'runner.test.py'), '');
  assert.match(plan().reason!, /complete discovery report/);
});

test('native TypeScript tests run from the read-only checkout in Docker', { timeout: 30_000 }, async t => {
  let image: string;
  try { image = await nodeImage(); }
  catch (error) { t.skip(String(error)); return; }
  const root = tempDir(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
  writeFileSync(join(root, 'native.test.ts'), `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
test('native TypeScript in the repository', () => {
  const n: number = 3;
  assert.equal(n, 3);
  assert.equal(process.cwd(), '/repo');
  assert.throws(() => writeFileSync('/repo/forbidden', 'no'), { code: 'EROFS' });
});`);
  const plan = repositoryTestPlan(root, discoverTargets(root), pilotUrl, 'a'.repeat(40));
  const report = await runRepositorySuite(randomUUID(), root, image, plan);
  assert.equal(report.verdict, 'suspected-only', report.tests.stderr + report.tests.stdout);
  assert.deepEqual(report.trials, []);
});

const output = (stdout: string, options: Partial<ProcessEvidence> = {}): ProcessEvidence => ({
  phase: 'test', exitCode: 0, stop: 'normal', stdout, stderr: '', ...options,
});

test('native baseline and two agreeing independent observations are required for a finding', () => {
  const tests = output('# pass 10\n# fail 0\n');
  const late = output('REPLAYPROOF_DEADLINE late-success\n');
  const fixed = output('REPLAYPROOF_DEADLINE deadline-rejected\n');
  assert.equal(classifyRepositorySuite(tests, [late, late], true).verdict, 'confirmed');
  assert.equal(classifyRepositorySuite(tests, [fixed, fixed], true).verdict, 'passed');
  assert.equal(classifyRepositorySuite(tests, [late, late], false).verdict, 'suspected-only');
  for (const trials of [[late], [late, fixed], [late, output(late.stdout + late.stdout)], [late, output(late.stdout, { stop: 'timeout' })]]) {
    assert.equal(classifyRepositorySuite(tests, trials, true).verdict, 'inconclusive');
  }
  assert.equal(classifyRepositorySuite(output('# pass 0\n# fail 0\n'), [late, late], true).verdict, 'inconclusive');
});

test('acceptance requires independent verification and a completed passing patched analysis with identity', () => {
  const base = { baseline: {}, newIssues: null, handoff: null };
  const passing = { ...base, status: 'passed' as const, patched: { complete: true, gate: { status: 'OK' as const, conditions: [] }, analysisId: 'real-id' } };
  assert.equal(repositoryAcceptance(true, passing), 'accepted');
  assert.equal(repositoryAcceptance(false, passing), 'pending');
  assert.equal(repositoryAcceptance(true, { ...passing, patched: { ...passing.patched, analysisId: undefined } }), 'pending');
  assert.equal(repositoryAcceptance(true, { ...passing, patched: { ...passing.patched, complete: false } }), 'pending');
  assert.equal(repositoryAcceptance(true, { ...base, status: 'pending', patched: {} }), 'pending');
  assert.equal(repositoryAcceptance(true, { ...base, status: 'failed', patched: { gate: { status: 'ERROR', conditions: [] } } }), 'rejected');
});

function fixtureObservation(binding: Pick<ObserverEvidence, 'commit' | 'image' | 'patchHash'>): ObserverEvidence {
  const { commit, image, patchHash } = binding;
  return { commit, image, patchHash, observer: observerVersion, observedAt: new Date().toISOString(), observations: [
    { case: 'original-deadline', outcome: 'returned' }, { case: 'control', outcome: 'returned' },
    { case: 'retry', outcome: 'returned' }, { case: 'permanent', outcome: 'permanent' },
    { case: 'deadline-1', outcome: 'deadline' }, { case: 'deadline-2', outcome: 'deadline' },
  ] };
}

test('observer classifies absent, truncated, misbound and inconclusive evidence separately', () => {
  const binding = { commit: 'a'.repeat(40), image: `sha256:${'c'.repeat(64)}`, patchHash: 'b'.repeat(64) };
  const evidence = fixtureObservation(binding);
  assert.equal(observerVerdict(undefined, binding), 'inconclusive');
  assert.equal(observerVerdict({ ...evidence, observations: evidence.observations.slice(1) }, binding), 'invalid');
  assert.equal(observerVerdict(evidence, { ...binding, patchHash: 'c'.repeat(64) }), 'invalid');
  evidence.observations[4].outcome = 'inconclusive';
  assert.equal(observerVerdict(evidence, binding), 'inconclusive');
  evidence.observations[4].outcome = 'returned';
  assert.equal(observerVerdict(evidence, binding), 'failed');
});

function localWorkflow(t: TestContext) {
  const fixture = fixtureRepo(t);
  const original = `export class RetryTimeoutError extends Error {}
export async function retry(fn, options) {
  for (let i = 0; ; i++) {
    try { return await execute(fn, options); }
    catch (error) { if (error.code !== 'ECONNRESET' || i >= options.retries) throw error; }
  }
}
const execute = (fn) => fn();
`;
  const replacement = original.replace('const execute = (fn) => fn();', `const execute = async (fn, options) => {
  let timer;
  try {
    return await Promise.race([fn(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RetryTimeoutError()), options.maxElapsedMs);
    })]);
  } finally { clearTimeout(timer); }
};`);
  mkdirSync(join(fixture.directory, 'src'));
  writeFileSync(join(fixture.directory, 'src/index.js'), original);
  writeFileSync(join(fixture.directory, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
  writeFileSync(join(fixture.directory, 'app.test.js'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { retry } from './src/index.js';
test('returns successful results and preserves permanent failures', async () => {
  assert.equal(await retry(() => 'ok', { retries: 1, maxElapsedMs: 3_000 }), 'ok');
  await assert.rejects(retry(async () => { throw new Error('ordinary failure'); }, { retries: 1, maxElapsedMs: 3_000 }), /ordinary failure/);
});`);
  fixture.git('add', '--', 'src/index.js', 'package.json', 'app.test.js');
  fixture.git('commit', '-m', 'Add synthetic repair target');
  const target = { url: fixture.url, ref: fixture.git('rev-parse', 'HEAD') };
  const workspace = mkdtempSync(join(tmpdir(), 'replayproof-m5-'));
  let store: Checkpoints | undefined;
  t.after(() => {
    store?.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  store = new Checkpoints(join(workspace, 'checkpoints.sqlite'));
  const calls: string[] = [];
  const tests = output('# tests 1\n# pass 1\n# fail 0\n');
  const services: NonNullable<Parameters<typeof runRepositoryWorkflow>[3]> = {
    investigate: (db, dir, id) => investigate(db, dir, id, { ingest: ingestRepository, sandbox: async () => {}, discover: discoverTargets }),
    plan: () => ({ files: ['app.test.js'], deadline: true, dependencyCounts: {}, reason: null }),
    image: async () => `sha256:${'a'.repeat(64)}`,
    suite: async (_id, path) => {
      const changed = readFileSync(join(path, 'src/index.js'), 'utf8') !== original;
      calls.push(changed ? 'patched-tests' : 'original-tests');
      const marker = output(`REPLAYPROOF_DEADLINE ${changed ? 'deadline-rejected' : 'late-success'}\n`);
      return classifyRepositorySuite(tests, [marker, marker], true);
    },
    scope: () => 'synthetic/scratch',
    agent: async () => { calls.push('agent'); return replacement; },
    independentVerify: async input => {
      calls.push('observer');
      assert.equal(readFileSync(join(input.original, 'src/index.js'), 'utf8'), original);
      assert.equal(readFileSync(join(input.patched, 'src/index.js'), 'utf8'), replacement);
      return fixtureObservation(input);
    },
    quality: async () => { assert.fail('No live quality service may be called in a local test'); },
  };
  return { target, workspace, store, calls, services };
}

test('campaign hands off automatically to the real observer and resumes a known scan without re-running repair or verification', { timeout: 90_000 }, async t => {
  let image: string;
  try { image = await nodeImage(); }
  catch (error) { t.skip(String(error)); return; }
  const { target, workspace, store, calls, services } = localWorkflow(t);
  services.image = async () => image;
  services.suite = (id, checkout, imageId, plan) => {
    calls.push(plan.deadline ? 'original-tests' : 'patched-tests');
    return runRepositorySuite(id, checkout, imageId, plan);
  };
  services.independentVerify = input => { calls.push('observer'); return observeRepositoryPatch(input); };
  let now = 10_000;
  services.quality = async ({ quality, save }) => {
    calls.push('quality');
    if (!quality.patched.taskId) {
      quality.baseline = { complete: true };
      quality.patched = { taskId: 'fixture-task', problem: { code: 'rate-limited', retryAfter: 130_000 } };
      save();
      return quality;
    }
    assert.equal(quality.patched.taskId, 'fixture-task');
    assert.equal(now, 130_000);
    return { ...quality, status: 'passed', patched: { ...quality.patched, complete: true, problem: undefined,
      analysisId: 'fixture-analysis', gate: { status: 'OK', conditions: [] } } };
  };
  const options = { targets: [target], durationMs: sixHoursMs, now: () => now, wait: async (ms: number) => { now += ms; } };
  const workflow: typeof runRepositoryWorkflow = (db, dir, id) => runRepositoryWorkflow(db, dir, id, services);
  const campaign = await coordinateM5Campaign(store, workspace, options, workflow);
  assert.equal(now, 130_000); // The scheduler ends as soon as no legitimate work remains.
  assert.equal(campaign.counts.complete, 1);
  assert.equal(campaign.counts.rejected, 0);
  const [entry] = campaign.targets;
  assert.equal(entry.retries, 1);
  assert.deepEqual(calls, ['original-tests', 'agent', 'patched-tests', 'observer', 'quality', 'quality']);
  const report = repositoryStatus(store, workspace, entry.id);
  assert.equal(report.findingStatus, 'confirmed');
  assert.equal(report.verificationStatus, 'verified');
  assert.equal(report.repairStatus, 'accepted');
  assert.equal(report.patchedTestsPassed, true);
  assert.equal(report.patched?.tests.counts.pass, 1);
  assert.deepEqual(report.patched?.trials, []);
  assert.equal(report.quality?.patched.analysisId, 'fixture-analysis');
  assert(report.artifacts.patch && existsSync(report.artifacts.patch));
  assert.equal(repositoryPatchHash(readFileSync(report.artifacts.patch, 'utf8')), report.independent?.patchHash);
  assert.deepEqual(report.independent?.observations.map(item => item.outcome), ['returned', 'returned', 'returned', 'permanent', 'deadline', 'deadline']);
  await coordinateM5Campaign(store, workspace, options, async () => assert.fail('Completed campaign must not dispatch again'));
});

test('a passing in-process marker cannot authorize a repair without independent evidence', { timeout: 45_000 }, async t => {
  const { target, workspace, store, calls, services } = localWorkflow(t);
  const id = randomUUID();
  store.create(id, target.url, target.ref);
  const absent = await runRepositoryWorkflow(store, workspace, id, { ...services, independentVerify: null });
  assert.equal(absent.blocked, 'independent-verifier-required');
  assert.deepEqual(calls, ['original-tests']);
  const failed = await runRepositoryWorkflow(store, workspace, id, { ...services, independentVerify: async input => ({
    ...fixtureObservation(input), patchHash: 'invalid-binding',
  }) });
  assert.equal(failed.patched?.verdict, 'passed');
  assert.equal(failed.verificationStatus, 'invalid');
  assert.equal(failed.repairStatus, 'blocked');
  assert.equal(failed.acceptance, 'pending');
  assert.equal(failed.artifacts.patch, undefined);
  const db = new DatabaseSync(join(workspace, 'runs', id, 'm5', 'm5.sqlite'));
  try {
    db.prepare(`UPDATE state SET data=json_set(json_remove(data,'$.independent'), '$.quality', json(?))`).run(JSON.stringify({
      status: 'passed', patched: { complete: true, analysisId: 'legacy', gate: { status: 'OK' } },
    }));
  } finally { db.close(); }
  assert.equal(repositoryStatus(store, workspace, id).acceptance, 'pending', 'Legacy weak evidence must not accept a patch');
});

test('inconclusive evidence blocks quality and artifacts, then a local resume reuses the proposal', { timeout: 45_000 }, async t => {
  const { target, workspace, store, calls, services } = localWorkflow(t);
  const id = randomUUID();
  store.create(id, target.url, target.ref);
  const first = await runRepositoryWorkflow(store, workspace, id, { ...services, independentVerify: async input => {
    const evidence = fixtureObservation(input);
    evidence.observations[5].outcome = 'inconclusive';
    return evidence;
  } });
  assert.equal(first.verificationStatus, 'inconclusive');
  assert.equal(first.acceptance, 'pending');
  assert.equal(first.artifacts.patch, undefined);
  const resumed = await runRepositoryWorkflow(store, workspace, id, { ...services, scope: () => null });
  assert.equal(resumed.verificationStatus, 'verified');
  assert.equal(resumed.acceptance, 'pending');
  assert.equal(calls.filter(call => call === 'agent').length, 1);
});

test('verification checkpoint resumes a saved proposal after interruption without calling the agent again', { timeout: 45_000 }, async t => {
  const { target, workspace, store, calls, services } = localWorkflow(t);
  const id = randomUUID();
  store.create(id, target.url, target.ref);
  const first = await runRepositoryWorkflow(store, workspace, id, { ...services, independentVerify: async () => { throw new Error('Synthetic interruption'); } });
  assert.equal(first.blocked, 'workflow-stage-failed');
  assert.equal(first.delegation, 'received');
  const resumed = await runRepositoryWorkflow(store, workspace, id, { ...services, scope: () => null });
  assert.equal(resumed.verificationStatus, 'verified');
  assert.equal(resumed.repairStatus, 'blocked');
  assert.equal(resumed.blocked, 'scratch-authorization-required');
  assert.equal(calls.filter(call => call === 'agent').length, 1);
  assert.equal(resumed.artifacts.patch, undefined);
});

test('campaign result keeps rejected gates and uncertain submissions out of completed targets', () => {
  const report = { original: undefined, blocked: undefined, quality: undefined, findingStatus: 'confirmed', acceptance: 'rejected' } as const;
  assert.equal(campaignResult(report).outcome, 'rejected');
  assert.equal(campaignResult({ ...report, acceptance: 'pending', blocked: 'sonar-quality-pending' }).outcome, 'blocked');
  assert.deepEqual(campaignResult({ ...report, acceptance: 'pending', blocked: 'independent-verification-inconclusive' }, 100),
    { outcome: 'retry', reason: 'independent-observation-inconclusive', retryAt: 60_100 });
  assert.equal(campaignResult({ ...report, acceptance: 'pending', blocked: 'independent-verification-invalid' }).outcome, 'blocked');
  assert.equal(campaignResult({ ...report, findingStatus: 'suspected', acceptance: 'pending' }).outcome, 'complete');
});
