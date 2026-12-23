import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { behaviors, independentExpectation, permitsProbe, readOmegaPlan, referenceFor, workloadFor, type OmegaPlan } from '../src/omega-campaign-plan.js';
import { loadSources, parseProbe, probeTest } from '../src/omega-live-probe.js';
import { mathematicalSubjects, mathBehaviors, mathInput, mathReference } from '../src/omega-math-contracts.js';
import { runOmegaLive } from '../src/omega-live.js';
import { tempDir } from './fixture.js';

const data = resolve('data');
const skip = !existsSync(join(data, mathematicalSubjects[0].checkout));
const proposal = (subject: string, values: number[], expected: number) => ({ action: 'probe', subject, property: 'mathematical-contract',
  rationale: 'Compare the function with the mathematical definition.', args: [values], check: 'equals', expected });

test('lanes bound the mathematical domain and distinguish boundary, precision and order checks', () => {
  assert.equal(Object.keys(mathBehaviors).length, 30);
  assert.deepEqual(workloadFor('simple-statistics').map(lane => behaviors[lane].subject), mathematicalSubjects.map(item => item.symbol));
  assert.deepEqual(mathInput('sum-boundary', [[]]), []);
  assert.deepEqual(mathInput('sum-boundary', [[0.5]]), [0.5]);
  assert.equal(mathInput('sampleVariance-boundary', [[0.5]]), null);
  assert.equal(mathInput('product-precision', [Array(9).fill(0.5)]), null);
  assert.equal(mathInput('mean-precision', [[1, 2]]), null);
  assert.equal(mathInput('mean-precision', [[0.1, 0.2]]), null);
  assert.equal(mathInput('mean-precision', [[Infinity, 0.5]]), null);
  assert.equal(mathInput('mean-permutation', [[2, 1, 2]]), null);
  assert.deepEqual(mathInput('mean-permutation', [[2, 1, 0]]), [2, 1, 0]);
  assert.equal(permitsProbe('mean-boundary', parseProbe(proposal('sum', [1], 1))!), false);
});

test('reference calculations use the mathematical definitions and replace the model oracle', () => {
  assert.equal(mathReference('median-precision', [-1, -0.5, 2, 4]).expected, 0.75);
  assert.equal(mathReference('min-precision', [0.5, 0, -2]).expected, -2);
  assert.equal(mathReference('max-precision', [0.5, 0, -2]).expected, 0.5);
  assert.equal(mathReference('sum-precision', [1048576, 1 / 256, -1048576]).expected, 1 / 256);
  assert.equal(mathReference('mean-precision', [0.5, 1]).expected, 0.75);
  assert.equal(mathReference('product-precision', [-0.5, 3, 2]).expected, -3);
  assert.equal(mathReference('variance-permutation', [1048575, 1048576]).expected, 0.25);
  assert.equal(mathReference('sampleVariance-permutation', [1048575, 1048576]).expected, 0.5);
  assert.equal(mathReference('standardDeviation-permutation', [1048575, 1048576]).expected, 0.5);
  assert.equal(mathReference('rootMeanSquare-permutation', [3, -4]).expected, Math.sqrt(12.5));
  const proof = parseProbe(proposal('mean', [2, 4], 120))!;
  assert.equal(independentExpectation('mean-permutation', proof), 'wrong');
  const reference = referenceFor('mean-permutation', proof)!;
  const code = probeTest(mathematicalSubjects.find(item => item.symbol === 'mean')!, proof, reference);
  assert.match(code, /const expected = 3;/);
  assert.match(code, /verify\(f\(\[\.\.\.values\]\.reverse\(\)\)\)/);
  assert(!code.includes('120'));
});

test('expanded workload validates against the production plan parser and authorized pin', { skip }, () => {
  const plan = readOmegaPlan('docs/m8-simple-statistics.overnight.json');
  assert.deepEqual(new Set(plan.workload), new Set(Object.keys(mathBehaviors)));
  assert.equal(plan.maxModelCalls, 60);
  assert.equal(plan.repair, 'disabled');
  for (const subject of mathematicalSubjects) {
    const files = loadSources(data, subject);
    assert.deepEqual(Object.keys(files), subject.closure);
    for (const source of Object.values(files)) {
      for (const match of source.matchAll(/^import .* from "\.\/(.+\.js)";/gm)) assert(Object.hasOwn(files, `src/${match[1]}`));
    }
  }
});

test('live campaign executes pinned dependency closures and records a bad model oracle without a defect', { skip }, async t => {
  const directory = tempDir(t);
  const plan: OmegaPlan = { version: 1, durationMinutes: 2, maxModelCalls: 3,
    workload: ['mean-precision', 'median-permutation', 'sampleVariance-boundary'], provider: { profile: 'chatgpt' }, repair: 'disabled' };
  const answers = [proposal('mean', [0.5, 2.5], 42), proposal('median', [4, 0, 3, 2], 2.5), proposal('sampleVariance', [0.5, 1.5], 0.5)];
  const options = { data, directory, durationMs: 120_000, plan, open: async () => async () => ({ status: 'ok' as const,
    usage: { modelSteps: 1, attempts: 1, inputTokens: null, outputTokens: null }, answer: answers.shift() }) };
  const report = await runOmegaLive(options);
  assert.equal(report.termination, 'exhausted');
  assert.equal(report.probesExecuted, 3);
  assert.equal(report.incorrectModelExpectations, 1);
  assert.equal(report.confirmedDefects, 0);
  assert.equal(report.launches, 3);
  assert(report.lanes.every(lane => lane.stages.some(stage => stage.verdict === 'pass' && stage.independentReference)));
  const saved = JSON.parse(readFileSync(join(directory, 'morning-report.json'), 'utf8'));
  assert.equal(saved.incorrectModelExpectations, 1);
  assert.equal((await runOmegaLive(options)).launches, 3);
  assert.equal(answers.length, 0);
});
