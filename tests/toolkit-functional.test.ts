import assert from 'node:assert/strict';
import test from 'node:test';
import { toolkitTest, toolkitWorkload } from '../src/toolkit-functional-contracts.js';
import { interpretToolkitReport } from '../src/toolkit-functional.js';

const requirements = toolkitWorkload.flatMap(batch => batch.checks.map(row => row.id));

test('offline worksheet binds distinct requirements, and confirmation selects only the failed requirement', () => {
  assert.equal(toolkitWorkload.length, 8);
  assert.equal(requirements.length, 24);
  assert.equal(new Set(requirements).size, requirements.length);
  for (const batch of toolkitWorkload) {
    const names = batch.checks.map(row => row.id);
    const baseline = toolkitTest(batch, names, false);
    const confirmation = toolkitTest(batch, [names[0]], true);
    assert.match(baseline, /const n = 3;/);
    assert.match(confirmation, /const n = 11;/);
    assert(confirmation.includes(`test('${names[0]}'`));
    assert(names.slice(1).every(name => !confirmation.includes(`test('${name}'`)));
  }
});

test('counts independently asserted passes beside a failure and refuses execution errors or ambiguous reports', () => {
  type Report = Parameters<typeof interpretToolkitReport>[0];
  const report = {
    restrictTestProcess: true, status: 'failed', files: ['contract.test.js'], omega: [{ phase: 'finished' }],
    omittedFailures: 0, counts: { tests: 2, passed: 1 },
    failures: [{ test: 'rejected-candidate', category: 'functional-assertion', file: 'contract.test.js' }],
  } as Report;
  const names = ['checked-candidate', 'rejected-candidate'];
  assert.deepEqual(interpretToolkitReport(report, names), { passed: ['checked-candidate'], failed: ['rejected-candidate'] });
  assert.equal(interpretToolkitReport({ ...report, failures: [{ ...report.failures[0], category: 'test-error' }] }, names), null);
  assert.equal(interpretToolkitReport({ ...report, omittedFailures: 1 }, names), null);
  assert.equal(interpretToolkitReport({ ...report, omega: [] }, names), null);
  assert.equal(interpretToolkitReport(report, ['checked-candidate', 'wrong-test']), null);
});
