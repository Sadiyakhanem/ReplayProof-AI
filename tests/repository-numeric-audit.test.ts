import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { generatedContracts } from '../src/numerical-contracts.js';
import { expandedAuditId, expandedProgress, partition } from '../src/repository-numeric-audit.js';

const output = resolve('runs', `${expandedAuditId}.json`);
test('plans bounded batches and emits deterministic distinct numerical contracts', () => {
  assert.deepEqual(partition([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.throws(() => partition([1], 0));
  const contracts = generatedContracts();
  assert.deepEqual(contracts, generatedContracts());
  assert.equal(Object.keys(contracts).length, 29);
  assert.equal(new Set(Object.values(contracts)).size, 29);
});

test('expanded audit accounts for all discovered files and genuine follow-up runs', {
  skip: !existsSync(output) && 'expanded run evidence not present',
}, () => {
  const summary = JSON.parse(readFileSync(output, 'utf8'));
  const report = expandedProgress(resolve('data', expandedAuditId));
  assert(report);
  assert.equal(report.termination, 'exhausted');
  assert.equal(report.progress.blocked, 0);
  assert(report.timing.activeMs > 0);
  const upstream = report.results.filter(x => x.phase === 'initial' && x.suite.startsWith('upstream-')).flatMap(x => x.files);
  assert.equal(upstream.length, summary.upstreamFiles);
  assert.equal(new Set(upstream).size, upstream.length);
  const generated = report.results.filter(x => x.phase === 'initial' && x.suite.startsWith('generated-')).flatMap(x => x.files);
  assert.deepEqual(generated.sort(), Object.keys(generatedContracts()).sort());
  assert.equal(report.handoffs, report.results.filter(x => x.phase === 'investigate').length);
  assert(report.results.some(x => x.phase === 'investigate' && x.files.includes('generated/harmonic-investigation.test.js') && x.confirmed.length > 0));
  assert.deepEqual(report.results, summary.results);
  for (const result of report.results) for (const file of result.files) assert.equal(file, join(file).replaceAll('\\', '/'));
});
