import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createDashboard } from '../src/dashboard-api.js';
import { auditId, numericProgress } from '../src/numeric-audit.js';

const directory = resolve('data', auditId);
const summary = resolve('runs', `${auditId}.json`);
test('dashboard serves only the sanitized persisted numerical audit projection', {
  skip: !(existsSync(summary) && existsSync(join(directory, 'campaign.sqlite'))) && 'local audit evidence absent',
}, async t => {
  const metrics = numericProgress(directory);
  assert(metrics);
  assert.deepEqual(metrics, JSON.parse(readFileSync(summary, 'utf8')));
  assert.equal(metrics.completedChecks, 12);
  assert.equal(metrics.handoffs, 6);
  assert.equal(metrics.findings, 0);
  assert.equal(metrics.termination, 'exhausted');
  assert(metrics.timing.activeMs > 0);
  const server = createDashboard({ prerequisite: () => 'read-only', launch: async () => assert.fail() }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/dashboard`);
  assert.equal(response.status, 200);
  const data = await response.json() as { numericalAudit: unknown };
  assert.deepEqual(data.numericalAudit, metrics);
  assert(!/fixture|prompt|token|[a-z]:[/\\]/i.test(JSON.stringify(data.numericalAudit)));
});
