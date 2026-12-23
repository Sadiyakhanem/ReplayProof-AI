import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { campaignStatus } from '../src/campaign.js';
import { runLocalCampaign } from '../src/local-campaign.js';
import { statisticsRoot } from '../src/local-campaign-cases.js';
import { organization, project, type QualityServices } from '../src/local-campaign-quality.js';
import { SonarError } from '../src/sonar.js';
import { tempDir } from './fixture.js';

const config = { project, organization, token: 'fake_test_token' };
function services(gate: 'OK' | 'ERROR', retryOnce = false, scanFile = 'cart.js') {
  const calls = { proposals: 0, scans: 0, polls: 0 };
  const quality: QualityServices = {
    launch: async directory => {
      calls.scans++;
      assert(readFileSync(join(directory, 'lcov.info'), 'utf8').split(/\r?\n/).includes(`SF:source/${scanFile}`));
      assert.match(readFileSync(join(directory, 'lcov.info'), 'utf8'), /^DA:\d+,[1-9]\d*$/m);
      mkdirSync(join(directory, '.scannerwork'));
      writeFileSync(join(directory, '.scannerwork', 'report-task.txt'),
        `projectKey=${project}\nserverUrl=https://sonarcloud.io\nceTaskId=test-task\n`);
    },
    complete: async (_config, scan, save) => {
      calls.polls++;
      assert.equal(scan.taskId, 'test-task');
      if (retryOnce && calls.polls === 1) throw new SonarError('request-timeout');
      Object.assign(scan, { analysisId: 'test-analysis', gate: { status: gate, conditions: [] }, complete: true });
      save();
    },
  };
  let now = 10_000;
  return { calls, quality, now: () => now, wait: async (ms: number) => { now += ms; },
    propose: async (prompt: string, _cwd: string, profile: string) => {
      calls.proposals++;
      assert.equal(profile, 'chatgpt');
      const { source } = JSON.parse(prompt.split('\n').at(-1)!);
      return source.replace('subtotalCents > 5000', 'subtotalCents >= 5000').replace('value.length', 'value.trim().length');
    } };
}

test('owned cart runs actual tests and LCOV, resumes quality polling, and schedules each stage once', async t => {
  const directory = tempDir(t);
  const mock = services('OK', true);
  assert.equal((await runLocalCampaign({ directory, config, ...mock })).status, 'accepted');
  const report = (file: string) => JSON.parse(readFileSync(join(directory, file), 'utf8'));
  assert.equal(report('baseline.json').counts.failed, 2);
  assert.equal(report('verification.json').counts.passed, 5);
  assert.equal(report('verification.json').omega.at(-1).phase, 'finished');
  assert.equal(report('quality.json').scan.analysisId, 'test-analysis');
  assert.equal(report('quality.json').coverage.patchSha256, report('verify-binding.json').patchSha256);
  const ledger = campaignStatus(directory);
  assert.deepEqual(ledger.targets.map(x => x.task), ['initial', 'repair', 'verify', 'coverage', 'quality']);
  assert.equal(ledger.termination, 'exhausted');
  assert.deepEqual(mock.calls, { proposals: 1, scans: 1, polls: 2 });
  assert.equal((await runLocalCampaign({ directory, config, ...mock })).status, 'accepted');
  assert.deepEqual(mock.calls, { proposals: 1, scans: 1, polls: 2 });
});

test('runs the pinned Simple Statistics regression and unchanged upstream tests through the shared campaign', {
  skip: !existsSync(statisticsRoot) && 'authorized v8.0.0 checkout not present',
}, async t => {
  const directory = tempDir(t);
  const mock = services('OK', false, 'harmonic_mean.js');
  const result = await runLocalCampaign({ directory, config, ...mock, caseName: 'simple-statistics', propose: async (prompt, _cwd, profile) => {
    mock.calls.proposals++;
    assert.equal(profile, 'chatgpt');
    const { file, source, failures, license } = JSON.parse(prompt.split('\n').at(-1)!);
    assert.equal(file, 'src/harmonic_mean.js');
    assert.deepEqual(failures, [['harmonic mean preserves the value of equal tiny positive inputs', '1e-308', '0']]);
    assert.match(license, /ISC License/);
    return source.replace('    // divide n by the reciprocal sum', `    if (reciprocalSum === Infinity) {
        let scale = x[0];
        for (let i = 1; i < x.length; i++) {
            if (x[i] < scale) scale = x[i];
        }
        let scaledSum = 0;
        for (let i = 0; i < x.length; i++) {
            scaledSum += scale / x[i];
        }
        return scale * (x.length / scaledSum);
    }

    // divide n by the reciprocal sum`);
  } });
  assert.equal(result.status, 'accepted', String(result.reason));
  const report = (file: string) => JSON.parse(readFileSync(join(directory, file), 'utf8'));
  assert.equal(report('baseline.json').counts.passed, 3);
  assert.equal(report('baseline.json').counts.failed, 1);
  assert.equal(report('verification.json').counts.passed, 4);
  assert.equal(report('quality.json').coverage.sourceFile, 'src/harmonic_mean.js');
  assert.equal(report('quality.json').scan.analysisId, 'test-analysis');
  assert.deepEqual(readFileSync(join(directory, 'working-copy', 'test/harmonic_mean.test.js')),
    readFileSync(join(statisticsRoot, 'test/harmonic_mean.test.js')));
  assert.deepEqual(mock.calls, { proposals: 1, scans: 1, polls: 1 });
});

const v2Scenarios = [
  { name: 'accepts multiply by quotient', expression: 'scale * (count / scaledSum)', gate: 'OK', reason: 'accepted' },
  { name: 'accepts divide by reciprocal ratio', expression: 'scale / (scaledSum / count)', gate: 'OK', reason: 'accepted' },
  { name: 'rejects incorrect arithmetic despite passing scope', expression: 'scale', gate: 'OK', reason: 'independent-tests-did-not-pass' },
  { name: 'audits a prohibited call without executing it', expression: 'process.exit(0)', gate: 'OK', reason: 'proposal-not-in-scope' },
  { name: 'rejects a non-OK gate despite passing tests', expression: 'scale * (count / scaledSum)', gate: 'ERROR', reason: 'quality-gate-not-ok' },
] as const;
for (const { name, expression, gate, reason } of v2Scenarios) {
  test(`Simple Statistics v2 ${name}`, { skip: !existsSync(statisticsRoot) && 'authorized v8.0.0 checkout not present' }, async t => {
    const directory = tempDir(t);
    const mock = services(gate, false, 'harmonic_mean.js');
    const result = await runLocalCampaign({ directory, config, ...mock, caseName: 'simple-statistics-v2', propose: async prompt => {
      mock.calls.proposals++;
      const { source } = JSON.parse(prompt.split('\n').at(-1)!);
      assert(source.includes('return (__ARITHMETIC__);'));
      return source.replace('__ARITHMETIC__', expression);
    } });
    assert.equal(result.reason, reason);
    const read = (path: string) => JSON.parse(readFileSync(join(directory, path), 'utf8'));
    assert.equal(read('initial-scope.json').expressionPolicy.version, 'harmonic-mean-overflow-expression-v2');
    assert.equal(read('baseline.json').counts.failed, 2);
    assert.equal(mock.calls.proposals, 1);
    if (reason === 'proposal-not-in-scope') {
      assert(!existsSync(join(directory, 'working-copy')));
      assert.match(read('repair-rejected-proposal.json').text, /return \(process\.exit\(0\)\);/);
    } else {
      assert.deepEqual(readFileSync(join(directory, 'working-copy', 'test/harmonic_mean.test.js')),
        readFileSync(join(statisticsRoot, 'test/harmonic_mean.test.js')));
      const rejected = reason === 'independent-tests-did-not-pass';
      const verification = read('verification.json');
      assert.equal(verification.counts.passed, rejected ? 4 : 6);
      assert.equal(verification.counts.failed, rejected ? 2 : 0);
    }
    if (reason === 'accepted' || reason === 'quality-gate-not-ok') {
      const quality = read('quality.json');
      assert.equal(quality.scan.analysisId, 'test-analysis');
      assert.equal(quality.scan.gate.status, gate);
      assert.equal(quality.coverage.patchSha256, read('verify-binding.json').patchSha256);
      assert.equal(mock.calls.scans, 1);
    } else assert.equal(mock.calls.scans, 0);
  });
}

test('rejects a quality failure even after all unchanged tests pass', async t => {
  const directory = tempDir(t);
  const report = await runLocalCampaign({ directory, config, ...services('ERROR') });
  assert.equal(report.status, 'rejected');
  assert.equal(report.reason, 'quality-gate-not-ok');
  assert(existsSync(join(directory, 'verify-binding.json')));
});

test('does not execute a proposal outside the authorized edits or start downstream work', async t => {
  const directory = tempDir(t);
  const mock = services('OK');
  const report = await runLocalCampaign({ directory, config, ...mock, propose: async () => '/* out of scope */' });
  assert.equal(report.reason, 'proposal-not-in-scope');
  assert(!existsSync(join(directory, 'working-copy')));
  assert(!existsSync(join(directory, 'proposal.json')));
  const audit = JSON.parse(readFileSync(join(directory, 'repair-rejected-proposal.json'), 'utf8'));
  assert.equal(audit.retention, 'audit-only');
  assert.equal(audit.text, '/* out of scope */');
  assert.match(audit.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(campaignStatus(directory).targets.map(x => x.task), ['initial', 'repair']);
  assert.equal(mock.calls.scans, 0);
});

test('rejects a scanner receipt with no recorded submission', async t => {
  const directory = tempDir(t);
  const mock = services('OK');
  mkdirSync(join(directory, 'scan', '.scannerwork'), { recursive: true });
  writeFileSync(join(directory, 'scan', '.scannerwork', 'report-task.txt'),
    `projectKey=${project}\nserverUrl=https://sonarcloud.io\nceTaskId=unrelated-task\n`);
  const report = await runLocalCampaign({ directory, config, ...mock });
  assert.equal(report.reason, 'unexpected-scanner-receipt');
  assert.equal(mock.calls.scans, 0);
  assert.equal(mock.calls.polls, 0);
});

test('does not call Tirion again when a previous dispatch has no saved proposal', async t => {
  const directory = tempDir(t);
  const mock = services('OK');
  writeFileSync(join(directory, 'provider-dispatched.json'), '{}');
  const report = await runLocalCampaign({ directory, config, ...mock });
  assert.equal(report.reason, 'proposal-unconfirmed-no-repeat');
  assert.equal(mock.calls.proposals, 0);
  assert.equal(mock.calls.scans, 0);
});
