// Controlled fixture tests: the ordinary API succeeds and duplicate requests are idempotent.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

test('acknowledged and repeated operations remain visible, and invalid input fails', t => {
  const home = mkdtempSync(join(tmpdir(), 'fixture-state-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [join(__dirname, 'workload.cjs'), ...args], { env: { HOME: home }, encoding: 'utf8', timeout: 2000 });
  assert.equal(run('apply', 'seed', 'normal').status, 0);
  assert.equal(run('apply', 'retry', 'normal').status, 0);
  assert.equal(run('apply', 'retry', 'normal').status, 0);
  const observation = run('inspect');
  assert.equal(observation.status, 0);
  assert.deepEqual(JSON.parse(observation.stdout.trim().slice('REPLAYPROOF_STATE '.length)), { valid: true, seed: 1, retry: 1 });
  assert.equal(run('invalid').status, 2);
});
