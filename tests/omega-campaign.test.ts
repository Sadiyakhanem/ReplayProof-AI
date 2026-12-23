import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { omegaDashboard, saveOmegaRunEvidence } from '../src/omega-campaign-evidence.js';
import { independentExpectation, readOmegaPlan, type OmegaPlan } from '../src/omega-campaign-plan.js';
import { runOmegaLive } from '../src/omega-live.js';
import { loadCampaignSources, loadSources, parseProbe, runProbe, subjects } from '../src/omega-live-probe.js';
import { preauthorizedOmegaRepair } from '../src/omega-live-repair.js';
import { organization, project, saveJson, sha } from '../src/local-campaign-quality.js';
import { tempDir } from './fixture.js';

const data = resolve('data');
const absent = subjects.some(item => !existsSync(join(data, item.checkout)));
const usage = { modelSteps: 1, attempts: 1, inputTokens: 80, outputTokens: 12 };
const base: OmegaPlan = { version: 1, durationMinutes: 360, maxModelCalls: 8,
  workload: ['chunk-invalid-nonpositive-size', 'clamp-upper-only', 'chunk-input-preservation'], provider: { profile: 'chatgpt' }, repair: 'disabled' };
const launch = { data, durationMs: 21_600_000 };
const probe = { action: 'probe', subject: 'clamp', property: 'limits-value', rationale: 'The two-argument overload applies only the upper bound.',
  check: 'equals', args: [6, -2], expected: -2 };

test('plan binds an allowlisted unique workload, one provider and a six-hour maximum', t => {
  const path = join(tempDir(t), 'plan.json');
  saveJson(path, { ...base, provider: { profile: 'google', model: 'gemini-flash-lite' } });
  assert.equal(readOmegaPlan(path).provider.profile, 'google');
  for (const invalid of [{ durationMinutes: 361 }, { workload: ['../outside'] }, { workload: [...base.workload, base.workload[0]] },
    { maxModelCalls: 0 }, { provider: { profile: 'google', model: 'https://elsewhere.test' } },
    { provider: { profile: 'chatgpt', fallback: 'google' } }, { repair: 'arbitrary-patch' }]) {
    saveJson(path, { ...base, ...invalid });
    assert.throws(() => readOmegaPlan(path));
  }
});

test('six-hour ledger exhausts actual work, distinguishes oracles, and resumes without replay', { skip: absent }, async t => {
  const root = tempDir(t);
  const directory = join(root, 'omega-m8-20261221T120000000Z');
  // A staged fixture sealed with a mismatched file cannot be executed. Other lanes still run real tests.
  const fixture = join(directory, base.workload[0], 'probe-1', 'fixture');
  mkdirSync(fixture, { recursive: true });
  writeFileSync(join(fixture, 'contract.test.js'), 'must not execute');
  let calls = 0;
  const open = async () => async (prompt: string) => {
    calls++;
    const answer = prompt.includes('Investigate only this previously authorized behavior: clamp') ? { ...probe, expected: 6 } :
      prompt.includes('does not mutate') ? { ...probe, subject: 'chunk', check: 'preserves-input', args: [[1, 2], 1], expected: undefined } :
        { ...probe, subject: 'chunk', check: 'throws', args: [[1], 0], expected: undefined };
    return { status: 'ok' as const, usage, answer };
  };
  const options = { ...launch, directory, plan: base, open };
  const report = await runOmegaLive(options);
  assert.equal(report.windowMs, 21_600_000);
  assert.equal(report.termination, 'exhausted');
  assert(report.timing.elapsedMs < 21_600_000);
  assert.equal(report.timing.idleMs, 0);
  assert.equal(report.inconclusive, 1);
  assert.equal(report.probesGenerated, 3);
  assert.equal(report.probesExecuted, 2);
  assert.equal(report.confirmedDefects, 0);
  assert.deepEqual(report.work, { passedProbes: 1, assertionFailures: 1, independentlyVerifiedProbes: 1,
    behaviorCoverage: { approved: 3, conclusive: 2, independentlyVerified: 1 } });
  const [gpt, gemini] = report.sixHourEstimate.routes;
  assert.equal(gpt.measuredProbes, 1);
  assert.equal(gpt.neededAttempts, Math.ceil(21_600_000 / gpt.productiveMs));
  assert.equal(gpt.neededInputTokens, Math.ceil(21_600_000 * usage.inputTokens / gpt.productiveMs));
  assert.equal(gemini.neededAttempts, null);
  const runId = 'omega-m8-20261221T120000000Z';
  saveOmegaRunEvidence(root, runId, base, report);
  const projection = readFileSync(join(root, `${runId}.json`), 'utf8');
  const evidence = JSON.parse(projection);
  assert.deepEqual(evidence.work, report.work);
  assert.equal(evidence.endedAt, report.endedAt);
  assert.match(evidence.lanes[2].stages[1].reportDigest, /^[a-f0-9]{64}$/);
  assert.match(evidence.lanes[2].stages[0].attempts[0].at, /Z$/);
  const checkpoints = evidence.lanes[2].stages[1].checkpoints;
  assert(checkpoints.some((row: { task: string; outcome: string; at: string }) =>
    row.task === 'execute' && row.outcome === 'complete' && row.at.endsWith('Z')));
  const resultFile = join(directory, base.workload[2], 'probe-1', 'result.json');
  writeFileSync(resultFile, `${readFileSync(resultFile, 'utf8')}\n`);
  assert.deepEqual(omegaDashboard(root)[0].lanes[2].stages[1].checkpoints, []);
  assert(!/independentReference|rationale|fixture|provider-workspace/.test(projection));
  assert.throws(() => saveOmegaRunEvidence(root, '../unsafe', base, report));
  assert.deepEqual(report.lanes.map(lane => lane.stages.at(-1)?.reason), ['behavior-inconclusive', 'generated-expectation-incorrect', 'behavior-passed']);
  assert.equal(report.usage.modelSteps.observed, 3);
  assert.equal(report.timeline.filter(event => event.event === 'handoff').length, 6);
  assert.equal(JSON.parse(readFileSync(join(directory, 'morning-report.json'), 'utf8')).probesExecuted, 2);
  assert.deepEqual(omegaDashboard(root)[0].progress, report.progress);
  await runOmegaLive(options);
  assert.equal(calls, 3);
  await assert.rejects(runOmegaLive({ ...options, plan: { ...base, maxModelCalls: 1 } }), /differs from the persisted configuration/);
});

test('fallback is restricted, both providers preflight, and attempts share the campaign budget', { skip: absent }, async t => {
  let calls = 0;
  const limited = await runOmegaLive({ ...launch, directory: tempDir(t), plan: base, open: async () => async () => {
    calls++;
    return { status: 'rate-limited', usage };
  } });
  assert.equal(calls, 1);
  assert.equal(limited.providerBlock, 'rate-limited');
  assert.equal(limited.lanes[1].stages[0].reason, 'provider-disabled-for-campaign');
  const capped = await runOmegaLive({ ...launch, directory: tempDir(t), plan: { ...base, maxModelCalls: 1,
    workload: ['clamp-upper-only', 'chunk-input-preservation'] }, open: async () => async () => ({ status: 'ok', usage, answer: probe }) });
  assert.equal(capped.launches, 1);
  assert.equal(capped.lanes[1].stages[0].reason, 'model-budget-exhausted');
  assert.equal(capped.probesExecuted, 1);

  const dual: OmegaPlan = { ...base, provider: { profile: 'google', model: 'gemini-flash-lite' }, fallback: { profile: 'chatgpt' },
    maxModelCalls: 2, workload: ['clamp-upper-only', 'chunk-input-preservation'] };
  for (const first of [{ status: 'service-unavailable' as const, allowFallback: true as const }, { status: 'policy-refused' as const }]) {
    const opened: string[] = [];
    const sent: string[] = [];
    const directory = tempDir(t);
    const options = { ...launch, plan: dual, directory, open: async (_cwd: string, _timeout: number, route?: OmegaPlan['provider']) => {
      const profile = route!.profile;
      opened.push(profile);
      return async () => {
        sent.push(profile);
        return profile === 'google' ? { ...first, usage } : { status: 'ok' as const, usage, answer: probe };
      };
    } };
    const report = await runOmegaLive(options);
    const switched = first.status === 'service-unavailable';
    assert.deepEqual(opened, ['google', 'chatgpt']);
    assert.deepEqual(sent, switched ? opened : ['google']);
    assert.equal(report.launches, sent.length);
    assert.equal(report.usage.modelSteps.observed, sent.length);
    assert.equal(report.probesExecuted, Number(switched));
    assert.equal(report.providerSwitch?.to, switched ? 'chatgpt' : undefined);
    if (switched) assert.match(report.providerSwitch?.at ?? '', /Z$/);
    assert.equal(report.providerBlock, switched ? null : 'policy-refused');
    assert.equal(report.lanes[1].stages[0].reason, switched ? 'model-budget-exhausted' : 'provider-disabled-for-campaign');
    await runOmegaLive(options);
    assert.equal(sent.length, switched ? 2 : 1);
  }
  const noFallbackBudget = await runOmegaLive({ ...launch, directory: tempDir(t), plan: { ...dual, maxModelCalls: 1 },
    open: async (_cwd, _timeout, route) => async () => {
      assert.equal(route?.profile, 'google');
      return { status: 'rate-limited', allowFallback: true, usage };
    } });
  assert.equal(noFallbackBudget.launches, 1);
  assert.equal(noFallbackBudget.providerSwitch, null);
  assert.equal(noFallbackBudget.providerBlock, 'rate-limited');
  const toolkit = readOmegaPlan(resolve('docs/m8-es-toolkit-gpt.json'));
  assert.deepEqual(toolkit.provider, { profile: 'chatgpt' });
  assert.equal(toolkit.fallback, undefined);
  assert.equal(toolkit.repair, 'clamp-upper-v1');
  const toolkitDual = readOmegaPlan(resolve('docs/m8-es-toolkit-dual.json'));
  assert.deepEqual(toolkitDual, { ...toolkit, fallback: { profile: 'google', model: 'gemini-3.5-flash-lite' } });
  const toolkitOpen: string[] = [];
  const gptOnly = await runOmegaLive({ ...launch, directory: tempDir(t), plan: { ...toolkit, repair: 'disabled' },
    open: async (_cwd, _timeout, route) => {
      toolkitOpen.push(route!.profile);
      return async () => ({ status: 'rate-limited', allowFallback: true, usage });
    } });
  assert.deepEqual(toolkitOpen, ['chatgpt']);
  assert.equal(gptOnly.launches, 1);
  assert.equal(gptOnly.providerSwitch, null);
  assert.equal(gptOnly.providerBlock, 'rate-limited');
  const noAuth = await runOmegaLive({ ...launch, plan: dual, directory: tempDir(t), open: async (_cwd, _timeout, route) => {
    if (route?.profile === 'chatgpt') throw new Error('missing auth');
    return async () => assert.fail('must not issue requests while either profile is unauthenticated');
  } });
  assert.equal(noAuth.providerBlock, 'provider-preflight-unavailable');
  assert.equal(noAuth.launches, 0);
});

test('expanded toolkit accepts only bounded documented inputs and verifies expectations before executing', { skip: absent }, async t => {
  const expanded = readOmegaPlan(resolve('docs/m8-es-toolkit-expanded.json'));
  assert.equal(expanded.workload.length, 8);
  const records = {
    difference: { args: [[2, 1, 3, 2], [2, -4, 2]], expected: [1, 3] },
    intersection: { args: [[7, 5, 7, 0], [5, 7, 5]], expected: [7, 5, 7] },
    partition: { args: [[4, -1, 5, -3], 4], expected: [[-1, -3], [4, 5]] },
    range: { args: [3, -6, -4], expected: [3, -1, -5] },
    rangeRight: { args: [12, 3, -4], expected: [4, 8, 12] },
  };
  const proposal = { action: 'probe', property: 'bounded-example', check: 'equals', rationale: 'Subtract a fixed step or use documented ordered membership.' };
  assert.equal(parseProbe({ ...proposal, subject: 'difference', args: [[1], [1]], expected: [] }), null);
  assert.equal(parseProbe({ ...proposal, subject: 'partition', args: [[1], 'value => true'], expected: [[], []] }), null);
  assert.equal(parseProbe({ ...proposal, subject: 'range', args: [64, -64, -1], expected: [] }), null);
  assert.equal(parseProbe({ ...proposal, subject: 'rangeRight', args: [1, 0, 0], expected: [] }), null);
  assert.equal(independentExpectation('range-right-descending', parseProbe({ ...proposal, subject: 'rangeRight', ...records.rangeRight, expected: [12, 8, 4] })!), 'wrong');

  const directory = tempDir(t);
  const sent = new Set<string>();
  const report = await runOmegaLive({ ...launch, directory, plan: { ...expanded, repair: 'disabled' }, open: async () => async prompt => {
    const subject = /exact subject (\w+)/.exec(prompt)?.[1] as keyof typeof records;
    if (!Object.hasOwn(records, subject) || sent.has(subject)) return { status: 'ok', usage, answer: { action: 'stop' } };
    sent.add(subject);
    return { status: 'ok', usage, answer: { ...proposal, subject, ...records[subject], ...(subject === 'intersection' ? { expected: [5, 7] } : {}) } };
  } });
  assert.equal(report.work.passedProbes, 4);
  assert.equal(report.work.independentlyVerifiedProbes, 4);
  assert.equal(report.incorrectModelExpectations, 1);
  assert.equal(report.confirmedDefects, 0);
  assert.equal(existsSync(join(directory, 'intersection-duplicate-membership', 'probe-1', 'fixture')), false);
  assert.match(readFileSync(join(directory, 'range-right-descending', 'probe-1', 'fixture', 'LICENSE'), 'utf8'), /MIT License/);
  assert(report.productiveMs > 0);
  t.diagnostic(`Measured orchestration and restricted probes with stubbed provider latency: ${report.productiveMs} ms for 4 distinct passes (not live quota or six-hour capacity)`);
});

test('preauthorized repair binds two restricted reports, verifies unchanged tests, and accepts only by Sonar gate', { skip: absent }, async t => {
  const directory = tempDir(t);
  const subject = subjects.find(item => item.symbol === 'clamp')!;
  const pinned = loadCampaignSources(data, subject, 'es-toolkit', true);
  assert.match(pinned.LICENSE, /MIT License/);
  assert(pinned.NOTICE);
  // Synthetic regression only, kept in the temporary owned fixture. No authorization for upstream edits.
  const original = pinned[subject.file].replace('Math.min(value, bound1)', 'Math.max(value, bound1)');
  const files = { ...pinned, [subject.file]: original };
  const proposals = [probe, { ...probe, args: [-7, 2], expected: -7 }];
  const history = proposals.map((plan, index) => {
    const stage = `probe-${index + 1}`;
    const parsed = parseProbe(plan)!;
    return { stage, probe: parsed, observation: runProbe(join(directory, stage), subject, { [subject.file]: original }, parsed, 25_000) };
  });
  assert(history.every(item => item.observation.verdict === 'assertion-failed'));
  const handoff = { disposition: 'preauthorized', sourceDigest: sha(original), file: subject.file, revision: subject.revision,
    reports: history.map(({ stage, observation }) => ({ stage, digest: observation.reportDigest })) };
  saveJson(join(directory, 'repair-handoff.json'), handoff);
  let submissions = 0;
  const result = await preauthorizedOmegaRepair(directory, subject, files, history, { project, organization, token: 'test_token' }, {
    propose: async (_prompt, _cwd, profile) => {
      assert.equal(profile, 'chatgpt');
      return original.replace('Math.max(value, bound1)', '(value > bound1 ? bound1 : value)');
    },
    quality: {
      launch: async work => {
        submissions++;
        assert.match(readFileSync(join(work, 'lcov.info'), 'utf8'), /SF:source\/clamp.ts/);
        mkdirSync(join(work, '.scannerwork'));
        writeFileSync(join(work, '.scannerwork', 'report-task.txt'), `projectKey=${project}\nserverUrl=https://sonarcloud.io\nceTaskId=test-task\n`);
      },
      complete: async (_config, scan, save) => {
        Object.assign(scan, { analysisId: 'test-analysis', gate: { status: 'OK', conditions: [] }, complete: true });
        save();
      },
    },
  });
  assert.equal(result.status, 'accepted', String(result.reason));
  assert.equal(submissions, 1);
  const read = (name: string) => readFileSync(join(directory, 'scoped-repair', name));
  assert.deepEqual(read('baseline-fixture/contract.test.js'), read('working-copy/contract.test.js'));
  for (const name of ['LICENSE', 'NOTICE']) {
    assert.equal(read(`baseline-fixture/${name}`).toString(), pinned[name]);
    assert.equal(read(`working-copy/${name}`).toString(), pinned[name]);
  }
  assert.equal(JSON.parse(read('baseline.json').toString()).counts.failed, 2);
  assert.equal(JSON.parse(read('verification.json').toString()).counts.passed, 3);
  assert.equal(loadSources(data, subject)[subject.file], pinned[subject.file]);
});
