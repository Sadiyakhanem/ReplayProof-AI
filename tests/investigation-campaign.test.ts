import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { classifyProbe, investigationId, investigationProgress } from '../src/investigation-campaign.js';
import { generateTest, hypotheses } from '../src/investigation-scope.js';

test('uses distinct initial and follow-up checks for the three allowlisted repositories', () => {
  assert.equal(new Set(hypotheses.map(item => item.url)).size, 3);
  assert.equal(new Set(hypotheses.map(item => item.id)).size, hypotheses.length);
  for (const item of hypotheses) {
    assert.match(item.revision, /^[0-9a-f]{40}$/);
    assert.equal(generateTest(item), generateTest(item));
    assert.notEqual(generateTest(item), generateTest(item, true));
  }
});

test('does not classify incomplete or unrestricted evidence as a finding', () => {
  const report = { files: ['contract.test.js'], counts: { tests: 1, passed: 0 }, status: 'failed',
    omega: [{ phase: 'finished' }], failures: [{ category: 'functional-assertion', test: 'contract' }] } as unknown as Parameters<typeof classifyProbe>[0];
  assert.equal(classifyProbe(report, 'contract'), 'inconclusive');
  report.restrictTestProcess = true;
  assert.equal(classifyProbe(report, 'other-contract'), 'inconclusive');
  assert.equal(classifyProbe(report, 'contract'), 'assertion-failed');
  report.failures[0].category = 'execution-error';
  assert.equal(classifyProbe(report, 'contract'), 'inconclusive');
});

const summary = resolve('runs', `${investigationId}.json`);
test('reads measured campaign handoffs and keeps repair eligibility fail-closed', { skip: !existsSync(summary) }, () => {
  const report = investigationProgress(resolve('data', investigationId));
  assert(report);
  assert.deepEqual(report, JSON.parse(readFileSync(summary, 'utf8')));
  assert.equal(report.termination, 'exhausted');
  assert.equal(report.progress.blocked, 0);
  assert.equal(report.modelRequests, 0);
  assert.equal(report.sonarRequests, 0);
  assert.equal(report.records.filter(row => row.stage === 'initial').length, hypotheses.length);
  assert(report.handoffs > hypotheses.length);
  assert(report.records.some(row => row.decision === 'known-repair-no-repeat'));
  assert(report.records.some(row => row.decision === 'new-repair-scope-required'));
});
