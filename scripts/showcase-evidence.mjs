import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const overnightId = 'omega-m8-20261222T112043878Z';
const repairId = 'm5-simple-statistics-v2-20261222T180629052Z';
const recoveryId = 'm8-throughput-20261222T183447465Z';
const read = async (...path) => JSON.parse((await readFile(join(root, ...path), 'utf8')).replace(/^\uFEFF/, ''));
const number = n => { assert(Number.isSafeInteger(n) && n >= 0); return n; };
const utc = value => {
  assert(typeof value === 'number' || /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3,7}Z$/.test(value));
  return new Date(value).toISOString();
};
const counts = ({ counts: c }) => ({ passed: number(c.passed), failed: number(c.failed) });
const laneNames = new Map([['chunk-functional', 'chunk'], ['clamp-interval-functional', 'clamp · interval'],
  ['clamp-upper-only', 'clamp · upper bound'], ['difference-duplicate-exclusions', 'difference'],
  ['intersection-duplicate-membership', 'intersection'], ['partition-numeric-threshold', 'partition'],
  ['range-descending', 'range'], ['range-right-descending', 'rangeRight']]);

export async function projectEvidence() {
  const [o, baseline, verified, quality, repairReport, tirion, outcome, interruption, recovered] = await Promise.all([
    read('runs', overnightId, 'morning-report.json'), ...['baseline', 'verification', 'quality', 'campaign-report', 'provider-dispatched', 'result']
      .map(name => read('data', repairId, `${name}.json`)), read('runs', recoveryId, 'interruption.json'),
    read('runs', recoveryId, 'recovery-verification.json'),
  ]);
  assert.equal(o.id, overnightId);
  const start = utc(o.startedAt), end = utc(o.endedAt);
  const bins = Array.from({ length: Math.ceil(o.timing.elapsedMs / 600_000) }, (_, i) =>
    ({ at: utc(Date.parse(start) + i * 600_000), verified: 0, inconclusive: 0 }));
  const milestones = [{ at: start, label: 'Campaign started' }];
  const eventCounts = { handoffs: 0, checkpoints: 0 };
  const provider = [];
  const stream = createInterface({ input: createReadStream(join(root, 'runs', overnightId, 'execution.jsonl')), crlfDelay: Infinity });
  for await (const line of stream) {
    const row = JSON.parse(line);
    if (row.event === 'handoff') eventCounts.handoffs++;
    if (row.event === 'omega-checkpoint') eventCounts.checkpoints++;
    if (row.stage === 'result-analysis' && ['checkpoint', 'inconclusive'].includes(row.event)) {
      const index = Math.min(bins.length - 1, Math.floor((Date.parse(utc(row.at)) - Date.parse(start)) / 600_000));
      assert(index >= 0);
      bins[index].verified += number(row.details.passed) + number(row.details.failed);
      bins[index].inconclusive += number(row.details.inconclusive);
      if (row.event === 'inconclusive') milestones.push({ at: utc(row.at), label: 'Batch became inconclusive' });
    }
    if (row.event === 'provider-receipt' && ['chatgpt', 'google'].includes(row.details.profile) &&
      ['ok', 'rate-limited', 'service-unavailable', 'policy-refused', 'provider-failed'].includes(row.details.status)) {
      provider.push({ at: utc(row.at), provider: row.details.profile === 'chatgpt' ? 'GPT' : 'Gemini', status: row.details.status });
    }
  }
  assert.equal(o.termination, 'native-execution-inconclusive');
  milestones.push({ at: end, label: 'Campaign settled' });
  const verifiedCount = number(o.work.independentlyVerifiedProbes);
  const inconclusive = number(o.work.inconclusive);
  const lanes = o.lanes.map(row => {
    assert(laneNames.has(row.lane));
    return { name: laneNames.get(row.lane), passed: number(row.passed), failed: number(row.failed) };
  });
  assert.equal(bins.reduce((n, row) => n + row.verified, 0), verifiedCount);
  assert.equal(bins.reduce((n, row) => n + row.inconclusive, 0), inconclusive);
  assert.equal(lanes.reduce((n, row) => n + row.passed + row.failed, 0), verifiedCount);
  assert.equal(provider.length, number(o.launches));
  const timing = Object.fromEntries(['elapsedMs', 'activeMs', 'idleMs', 'unobservedMs'].map(key => [key, number(o.timing[key])]));
  const requirements = { covered: number(o.work.behaviorCoverage.independentlyVerified), approved: number(o.work.behaviorCoverage.approved) };
  assert.equal(requirements.approved, lanes.length);

  assert.equal(outcome.status, 'accepted');
  assert.equal(quality.scan.complete, true);
  assert.equal(quality.scan.gate.status, 'OK');
  assert.match(quality.scan.analysisId, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
  const coverage = quality.scan.gate.conditions.find(row => row.metric === 'new_coverage');
  assert.equal(coverage.status, 'OK');
  assert(/^\d{1,3}(?:\.\d+)?$/.test(coverage.actual) && Number(coverage.actual) <= 100);
  assert(baseline.failures.some(row => row.category === 'functional-assertion' && row.expected === '1e-308' && row.actual === '0'));
  const taskNames = new Map([['initial', 'Baseline regression tests'], ['repair', 'Scoped repair'], ['verify', 'Independent verification'],
    ['coverage', 'LCOV collection'], ['quality', 'SonarQube quality gate']]);
  const tasks = new Map(repairReport.targets.map(row => [row.id, taskNames.get(row.task)]));
  const repairTimeline = repairReport.activity.filter(row => row.event === 'dispatched' && tasks.get(row.target_id))
    .map(row => ({ at: utc(row.at), label: `Omega → ${tasks.get(row.target_id)}` }));
  assert.equal(tirion.profile, 'chatgpt');
  repairTimeline.push({ at: utc(tirion.at), label: 'Tirion dispatched via GPT' }, { at: utc(outcome.at), label: 'Repair accepted' });
  repairTimeline.sort((a, b) => a.at.localeCompare(b.at));

  assert.equal(interruption.runId, recoveryId);
  assert.equal(recovered.runId, recoveryId);
  assert.equal(recovered.passed, true);
  assert.equal(recovered.workerExitCode, 0);
  assert.equal(recovered.termination, 'measurement-complete');
  assert(Object.values(recovered.checks).every(v => v === true));
  assert.equal(recovered.failedChecks.length, 0);
  assert.equal(recovered.changedOrRecommittedBatches.length, 0);
  assert.equal(recovered.totalCaseKeys, recovered.distinctCaseKeys);
  assert.equal(recovered.completedBeforeRestart + recovered.newlyCompleted, recovered.completedAfterRestart);
  assert.equal(recovered.completedAfterRestart, 24);
  assert.equal(recovered.resumeEventsUtc.length, 1);

  return { schemaVersion: 1,
    overnight: { id: overnightId, start, end, timing, verified: verifiedCount, inconclusive, requirements, ...eventCounts,
      termination: o.termination, lanes, bins, milestones, provider, modelRequests: number(o.usage.attempts.observed),
      inputTokens: number(o.usage.inputTokens.observed), outputTokens: number(o.usage.outputTokens.observed) },
    repair: { id: repairId, before: counts(baseline), after: counts(verified), gate: 'OK', newCoverage: Number(coverage.actual),
      analysisId: quality.scan.analysisId, decision: 'Accepted', timeline: repairTimeline },
    recovery: { id: recoveryId, preserved: number(recovered.completedBeforeRestart), added: number(recovered.newlyCompleted),
      complete: number(recovered.completedAfterRestart), distinct: number(recovered.distinctCaseKeys), recommitted: 0, verdict: 'PASS',
      timeline: [{ at: utc(interruption.stoppedUtc), label: 'Worker interruption confirmed' },
        { at: utc(interruption.restartRequestedUtc), label: 'Same run ID restart requested' },
        { at: utc(recovered.resumeEventsUtc[0]), label: 'Resume committed to SQLite' },
        { at: utc(recovered.verifiedAtUtc), label: 'Recovery verification passed' }] },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(await projectEvidence(), null, 2)}\n`);
}
