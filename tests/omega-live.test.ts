import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { nextProbe, runOmegaLive } from '../src/omega-live.js';
import { parseProbe, subjects } from '../src/omega-live-probe.js';
import { parseInvestigatorReply } from '../src/omega-live-provider.js';
import { continueOmegaRepair } from '../src/omega-live-repair.js';
import type { LocalCase } from '../src/local-campaign-cases.js';
import { tempDir } from './fixture.js';

const proposal = { action: 'probe', subject: 'clamp', property: 'upper-only', rationale: 'A negative upper bound still limits the value.',
  check: 'equals', args: [6, -2], expected: -2 };
const data = resolve('data');
const absent = subjects.some(subject => !existsSync(join(data, subject.checkout)));
const usage = { modelSteps: 1, attempts: 1, inputTokens: 100, outputTokens: 25 };

test('only bounded typed values become test input; known findings and arbitrary JavaScript cannot be selected', () => {
  assert(parseProbe(proposal));
  for (const bad of [{ args: [6, 'process.exit(0)'] }, { args: [6, Infinity] }, { args: [6, -0] },
    { args: [6, 2, 1] }, { subject: 'harmonicMean' }, { subject: 'round' }, { expected: '1' },
    { subject: 'chunk', args: [Array(33).fill(1), 1], expected: [] }]) assert.equal(parseProbe({ ...proposal, ...bad }), null);
  assert(parseProbe({ ...proposal, subject: 'chunk', check: 'throws', args: [[1], 0.5], expected: undefined }));
  assert.equal(parseProbe({ ...proposal, subject: 'chunk', check: 'throws', args: [[1], 2], expected: undefined }), null);
});

test('only a new input on an unresolved failed property can revisit its subject', () => {
  const probe = parseProbe(proposal)!;
  const history = [{ probe, observation: { verdict: 'assertion-failed' as const }, stage: 'probe-1' as const }];
  assert.equal(nextProbe({ ...proposal, expected: 0 }, history), null);
  assert.equal(nextProbe({ ...proposal, property: 'different-slug', args: [3, -3] }, history), null);
  const follow = { ...proposal, args: [3, -3], expected: -3 };
  assert(nextProbe(follow, history));
  assert.equal(nextProbe(follow, history.map(row => ({ ...row, observation: { verdict: 'pass' } }))), null);
  assert.equal(nextProbe(follow, [...history, ...history]), null);
});

test('uses provider receipts rather than treating a child launch as a model call', () => {
  const result = { schema_version: 1, final_text: JSON.stringify(proposal), outcome: { status: 'completed' }, model_steps: 1,
    usage: { session: { input_tokens: 100, output_tokens: 25, provider_request_attempts: 1 } } };
  const parsed = { status: 'ok', answer: proposal, usage };
  assert.deepEqual(parseInvestigatorReply(JSON.stringify(result), '', false), parsed);
  assert.deepEqual(parseInvestigatorReply(JSON.stringify({ ...result, final_text: '', structured_output: proposal }), '', false), parsed);
  assert.deepEqual(parseInvestigatorReply(JSON.stringify({ ...result, final_text: `\`\`\`json\n${result.final_text}\n\`\`\`` }), '', false), parsed);
  const rateLimit = parseInvestigatorReply(JSON.stringify({ model_steps: 0, error: 'HTTP 429' }), '', true);
  assert.equal(rateLimit.status, 'rate-limited');
  assert.equal(rateLimit.usage.attempts, null);
  assert.equal(rateLimit.allowFallback, undefined);
  const failed = (error: string, reason = 'provider_error', stderr = '') => parseInvestigatorReply(JSON.stringify({
    schema_version: 1, outcome: { status: 'failed', reason }, error,
  }), stderr, true);
  assert.equal(failed('HTTP 429').allowFallback, true);
  assert.equal(failed('Provider returned HTTP status 503').status, 'service-unavailable');
  assert.equal(failed('Provider returned HTTP status 503').allowFallback, true);
  assert.equal(failed('provider stream failed: UNAVAILABLE: [503] This model is currently experiencing high demand').allowFallback, true);
  assert.equal(failed('provider stream failed: RESOURCE_EXHAUSTED: [429] Quota exhausted').allowFallback, true);
  for (const reply of [failed('HTTP 429: safety policy refusal'), failed('HTTP 503', 'permission_fail'),
    failed('HTTP 429', 'provider_error', 'content_filter')]) {
    assert.equal(reply.status, 'policy-refused');
    assert.equal(reply.allowFallback, undefined);
  }
  assert.equal(failed('HTTP 503', 'auth_rejected').allowFallback, undefined);
  assert.equal(failed('request timed out').allowFallback, undefined);
  assert.equal(failed("You've hit your ChatGPT usage limit").allowFallback, true);
  const connectionLost = { schema_version: 1, outcome: { status: 'failed' }, exit_code: 75, exit_classification: 'connection_lost', model_steps: 0 };
  assert.equal(parseInvestigatorReply(JSON.stringify(connectionLost), '', true).allowFallback, true);
  assert.equal(parseInvestigatorReply(JSON.stringify({ ...connectionLost, model_steps: 1 }), '', true).allowFallback, undefined);
  const interrupted = { schema_version: 1, outcome: { status: 'failed' }, error: 'UNAVAILABLE: [503]' };
  assert.equal(parseInvestigatorReply(JSON.stringify({ ...interrupted, final_text: 'I cannot comply' }), '', true).status, 'policy-refused');
  assert.equal(parseInvestigatorReply(JSON.stringify({ ...interrupted, structured_output: { action: 'refuse' } }), '', true).status, 'policy-refused');
  assert.equal(parseInvestigatorReply(JSON.stringify({ ...interrupted, final_text: '{"action":"probe"' }), '', true).allowFallback, true);
  assert.equal(parseInvestigatorReply('', 'HTTP 503', true).allowFallback, undefined);
});

test('model decision hands off to real restricted Omega runner, returns evidence to model, and resumes without replay', { skip: absent }, async t => {
  const directory = tempDir(t);
  let requests = 0;
  const open = async () => async (prompt: string) => {
    assert.match(prompt, /return Math\.min\(value, bound1\)/);
    if (requests++) assert.match(prompt, /"verdict":"pass"/);
    return { status: 'ok' as const, usage, answer: requests === 1 ? proposal : { action: 'stop' } };
  };
  const options = { data, directory, durationMs: 30_000, open };
  const report = await runOmegaLive(options);
  assert.deepEqual(report.rows.map(row => row.reason), ['model-selected-probe', 'test-observed', 'model-stopped']);
  assert.equal(report.conclusiveTests, 1);
  assert.equal(report.schedulerHandoffs, 2);
  assert.deepEqual(report.modelSteps, { observed: 2, missingReceipts: 0 });
  assert.deepEqual(report.inputTokens, { observed: 200, missingReceipts: 0 });
  const runner = JSON.parse(readFileSync(join(directory, 'probe-1', 'result.json'), 'utf8'));
  assert.equal(runner.restrictTestProcess, true);
  assert.equal(runner.omega.at(-1).phase, 'finished');
  await runOmegaLive(options);
  assert.equal(requests, 2);
});

test('unusable provider preflight dispatches no model or follow-up; a rate limit ends the run without retry', { skip: absent }, async t => {
  const base = { data, durationMs: 15_000 };
  const blocked = await runOmegaLive({ ...base, directory: tempDir(t), open: async () => { throw new Error('not signed in'); } });
  assert.equal(blocked.providerLaunches, 0);
  assert.equal(blocked.rows[0].reason, 'provider-preflight-unavailable');
  const limited = await runOmegaLive({ ...base, directory: tempDir(t), open: async () => async () =>
    parseInvestigatorReply(JSON.stringify({ model_steps: 0, error: 'HTTP 429' }), '', true) });
  assert.equal(limited.rateLimits, 1);
  assert.equal(limited.providerLaunches, 1);
  assert.equal(limited.requestAttempts.missingReceipts, 1);
  assert.equal(limited.schedulerHandoffs, 0);
});

test('two distinct assertion failures plus model review queue a scope request without dispatching repair or Sonar', { skip: absent }, async t => {
  const directory = tempDir(t);
  // Deliberately wrong model oracles prove that this is only a candidate, not an accepted bug or repair.
  const answers = [{ ...proposal, expected: 6 }, { ...proposal, args: [8, -3], expected: 8 },
    { action: 'candidate', subject: proposal.subject, property: proposal.property }];
  const report = await runOmegaLive({ data, directory, durationMs: 35_000, open: async () => async () =>
    ({ status: 'ok', usage, answer: answers.shift() }) });
  assert.equal(report.candidateFindings, 1);
  assert.equal(report.repairScopeRequests, 1);
  assert.equal(report.repairDispatches, 0);
  assert.equal(report.sonarSubmissions, 0);
  assert.deepEqual(report.rows.flatMap(row => row.verdict ? [row.verdict] : []), ['assertion-failed', 'assertion-failed']);
  const handoff = JSON.parse(readFileSync(join(directory, 'repair-handoff.json'), 'utf8'));
  assert.equal(handoff.disposition, 'new-repair-scope-required');
  assert.equal(handoff.reports.length, 2);
});

test('a handoff is not repair or upload authorization', async t => {
  const directory = tempDir(t);
  writeFileSync(join(directory, 'repair-handoff.json'), '{}');
  await assert.rejects(continueOmegaRepair(directory, { handoffDigest: 'wrong', scope: {} as LocalCase }), /not authorized/);
});
