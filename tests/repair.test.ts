import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Checkpoints, steps } from '../src/checkpoints.js';
import { discoverTargets } from '../src/discovery.js';
import { nodeImage } from '../src/experiment-docker.js';
import { planExperiment, type ExperimentExecution } from '../src/experiments.js';
import { ingestRepository } from '../src/ingest.js';
import { putPatch, verifyRepair } from '../src/repair-verification.js';
import { repairWorkflow } from '../src/repair-workflow.js';
import { evaluateQuality } from '../src/sonar.js';
import type { QualityCheck } from '../src/sonar-scan.js';
import { fixtureRepo, tempDir } from './fixture.js';

async function seedMockJob(t: TestContext) {
  const workspace = tempDir(t);
  const repo = fixtureRepo(t);
  const file = 'adapter.cjs';
  writeFileSync(join(repo.directory, file), 'function apply() { writeFile("effect", "seed"); }\n');
  writeFileSync(join(repo.directory, 'replayproof.experiment.json'), JSON.stringify({ version: 1, entry: file, timeoutMs: 1000 }));
  repo.git('add', '--', '.');
  repo.git('commit', '-qm', 'Controlled mock repair input');
  const commit = repo.git('rev-parse', 'HEAD');
  const id = randomUUID();
  const checkout = join(workspace, 'runs', id, 'checkout');
  await ingestRepository({ url: repo.url, ref: commit, directory: checkout, pinnedCommit: null, pin: () => {} });
  const db = join(workspace, 'checkpoints.sqlite');
  const store = new Checkpoints(db);
  try {
    store.create(id, repo.url, commit);
    store.begin(id);
    store.pin(id, commit);
    const report = discoverTargets(checkout);
    for (const step of steps) store.finishStep(id, step, store.startStep(id, step)!, step === 'discover' ? { report } : {});
    store.finish(id);
    const jobs = store.experiments;
    jobs.create(id, id, null);
    const imageId = `sha256:${'1'.repeat(64)}`;
    const violations = ['duplicate-retried-operation'];
    const evidence: ExperimentExecution = { imageId, preparation: { phase: 'mock', exitCode: 0, stop: 'normal', stdout: '', stderr: '' },
      baseline: { phases: [], violations: [], incomplete: null }, trials: [0, 1].map(() => ({ phases: [], violations, incomplete: null })) };
    jobs.pinImage(id, imageId);
    jobs.finishStage(id, 'plan', jobs.start(id, 'plan')!, { value: planExperiment(checkout, report, ['replay', id]) });
    jobs.finishStage(id, 'execute', jobs.start(id, 'execute')!, { value: { evidence } });
    jobs.finishStage(id, 'validate', jobs.start(id, 'validate')!, { value: { status: 'confirmed', violations } });
    jobs.end(id);
  } finally { store.close(); }
  return { workspace, db, id, checkout, file };
}

test('mocked repair and verifier: reopening SQLite reuses the proposal and stops at two rejections', { timeout: 60_000 }, async t => {
  const { workspace, db, id, checkout, file } = await seedMockJob(t);
  const original = readFileSync(join(checkout, file), 'utf8');
  let calls = 0;
  const agent = async (prompt: string) => {
    assert.match(prompt, /duplicate-retried-operation/);
    if (++calls === 2) assert.match(prompt, /mock regression/);
    return `${original}\n// mock proposal ${calls}\n`;
  };
  const initial = new Checkpoints(db);
  try {
    await assert.rejects(repairWorkflow(initial, workspace, id, agent, async () => { throw new Error('mock interrupted verifier'); }), /mock interrupted verifier/);
    const saved = initial.repairs.get(id)!;
    assert(saved.attempts[0].diff);
    saved.stage = 'verify-1'; // Synthetic crash marker; this test does not kill a process.
    initial.repairs.save(id, saved);
  } finally { initial.close(); }
  const reopened = new Checkpoints(db);
  try {
    const result = await repairWorkflow(reopened, workspace, id, agent, async ({ patched }) => {
      assert.notEqual(patched, checkout);
      return { accepted: false, reason: 'mock regression' };
    });
    assert.equal(result.status, 'rejected');
    assert.equal(result.attempts.length, 2);
    assert.equal(calls, 2);
    assert(result.events.some(event => event.stage === 'verify-1' && event.outcome === 'interrupted'));
    assert.equal((await repairWorkflow(reopened, workspace, id, agent)).status, 'rejected');
    assert.equal(calls, 2);
    assert.equal(readFileSync(join(checkout, file), 'utf8'), original);
  } finally { reopened.close(); }
});

test('mocked quality stage resumes without repair calls, then hands a gate failure to the second proposal', { timeout: 60_000 }, async t => {
  const { workspace, db, id, checkout, file } = await seedMockJob(t);
  const source = readFileSync(join(checkout, file), 'utf8');
  let proposals = 0;
  let functional = 0;
  let scans = 0;
  const agent = async (prompt: string) => {
    if (++proposals === 2) assert.match(prompt, /javascript:S1234/);
    return `${source}\n// proposal ${proposals}`;
  };
  const verify = async () => { functional++; return { accepted: true, reason: 'mock functional pass' }; };
  const scan: QualityCheck = async ({ quality, targetFile, save }) => {
    scans++;
    if (scans === 1) {
      quality.baseline = { complete: true, analysisId: 'baseline-analysis', issues: { entries: [], complete: true } };
      quality.patched.taskId = 'saved-task';
      save();
      return quality;
    }
    if (scans === 2) {
      assert.equal(quality.patched.taskId, 'saved-task');
      assert.equal(quality.baseline.analysisId, 'baseline-analysis');
      quality.patched = { ...quality.patched, complete: true, analysisId: 'failed-analysis', gate: { status: 'ERROR', conditions: [] },
        issues: { complete: true, entries: [{ key: 'new-issue', file: targetFile, rule: 'javascript:S1234', line: 1, type: 'CODE_SMELL' }] } };
    } else {
      quality.baseline = { complete: true, analysisId: 'second-baseline' };
      quality.patched = { complete: true, analysisId: 'passed-analysis', gate: { status: 'OK', conditions: [] } };
    }
    return evaluateQuality(quality, targetFile);
  };
  const initial = new Checkpoints(db);
  try { assert.equal((await repairWorkflow(initial, workspace, id, agent, verify, scan)).decision, 'pending'); }
  finally { initial.close(); }
  const resumed = new Checkpoints(db);
  try {
    const failed = await repairWorkflow(resumed, workspace, id, agent, verify, scan, true);
    assert.equal(failed.decision, 'pending');
    assert.equal(failed.attempts[0].quality?.status, 'failed');
    assert.equal(proposals, 1);
    const result = await repairWorkflow(resumed, workspace, id, agent, verify, scan);
    assert.equal(result.decision, 'accepted');
    assert.equal(result.attempts[1].quality?.patched.analysisId, 'passed-analysis');
    assert.equal(proposals, 2);
    assert.equal(functional, 2);
    assert.equal(scans, 3);
  } finally { resumed.close(); }
});

test('SQLite v2 upgrades to v3 without resetting existing runs', t => {
  const file = join(tempDir(t), 'ledger.sqlite');
  const original = new Checkpoints(file);
  const id = randomUUID();
  original.create(id, 'https://example.invalid/local-test-metadata', 'HEAD');
  original.experiments.create(id, id, null);
  original.close();
  const old = new DatabaseSync(file);
  try { old.exec('DROP TABLE repair_jobs; PRAGMA user_version=2;'); } finally { old.close(); }
  const upgraded = new Checkpoints(file);
  try { assert.equal(upgraded.experiments.get(id).run_id, id); assert.equal(upgraded.repairs.get(id), null); }
  finally { upgraded.close(); }
});

test('real Docker verifier rejects a regression and accepts a known local test patch, without Tirion', { timeout: 150_000 }, async t => {
  let image: string;
  try { image = await nodeImage(); } catch (error) { t.skip(String(error)); return; }
  const script = fileURLToPath(new URL('../../scripts/crash-fixture.mjs', import.meta.url));
  const generated = spawnSync(process.execPath, [script, 'vulnerable'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr);
  const fixture = JSON.parse(generated.stdout);
  const original = fileURLToPath(fixture.url);
  t.after(() => rmSync(original, { recursive: true, force: true }));
  const discovery = discoverTargets(original);
  const spec = planExperiment(original, discovery, []).supported;
  assert(spec);
  assert.deepEqual(discovery.testFiles, ['workload.test.cjs']);
  const source = readFileSync(join(original, spec.targetFile), 'utf8');
  assert.doesNotMatch(source, /useSeparateAcknowledgement|__REPLAYPROOF_LEDGER__/);
  assert.match(source, /const seen = read\(acknowledgementsPath\)/);
  const workspace = tempDir(t);
  const verify = async (name: string, replacement: string) => {
    const directory = join(workspace, name);
    const patch = await putPatch(original, directory, fixture.commit, spec.targetFile, replacement);
    return verifyRepair({ id: randomUUID(), original, patched: patch.checkout, directory, image, spec, testFiles: discovery.testFiles });
  };
  const regression = await verify('regression', source.replace('process.exitCode = 2', 'process.exitCode = 0'));
  assert.equal(regression.accepted, false);
  assert.equal(regression.reason, 'Patched target tests did not pass');
  assert.equal(regression.testBefore?.exitCode, 0);
  assert.equal(regression.testAfter?.exitCode, 1);
  // Deliberate test input, not a model response and not read from the corrected fixture.
  const known = await verify('known-patch', source.replace('const seen = read(acknowledgementsPath)', 'const seen = read(effectsPath)'));
  assert.equal(known.accepted, true, JSON.stringify(known));
  assert.equal(known.testBefore?.exitCode, 0);
  assert.equal(known.testAfter?.exitCode, 0);
  assert.equal(known.evidence?.trials.length, 2);
  for (const trial of known.evidence!.trials) {
    assert(trial.phases.some(phase => phase.stop === 'injected-kill' && phase.exitCode === 137));
    assert.match(trial.phases.at(-1)!.stdout, /"seed":1,"retry":1/);
  }
  assert.equal(readFileSync(join(original, spec.targetFile), 'utf8'), source);
  t.diagnostic('LOCAL VERIFIER: error-suppression patch rejected (target tests 0 -> 1); known patch accepted (0 -> 0, two kills at 137, retry=1 twice); no model invoked');
});
