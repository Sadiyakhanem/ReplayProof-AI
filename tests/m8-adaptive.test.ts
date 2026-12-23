import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chooseStrategy, investigate, providerCutoff, runAdaptive } from '../src/m8-adaptive.js';
import { adaptiveDashboard, modelRows } from '../src/m8-adaptive-report.js';
import { findingRows, nextBatch, openAdaptive, setState, settle, state } from '../src/m8-adaptive-store.js';
import { batchSize, caseKey, domainProbe, domains, expectedProbe, parseStrategy, requirements } from '../src/m8-domains.js';
import { checkBatch, type NativeReport } from '../src/m8-native.js';
import { campaignSubjects } from '../src/omega-live-probe.js';
import type { Investigator, Reply } from '../src/omega-live-provider.js';
import { tempDir } from './fixture.js';

const data = resolve('data');
const pin = existsSync(join(data, 'm8-es-toolkit-1.53.2', '.git'));
const usage = { modelSteps: 1, attempts: 1, inputTokens: 1, outputTokens: 1 };

test('bounded ordinal domains are reproducible, independently asserted, and strategies are allowlisted', () => {
  assert.deepEqual(expectedProbe('clamp-interval-functional', [-3, -2, 1])?.expected, -2);
  assert.deepEqual(expectedProbe('chunk-functional', [[-3, 2, 1], 2])?.expected, [[-3, 2], [1]]);
  assert.deepEqual(expectedProbe('range-right-descending', [6, -7, -5])?.expected, [-4, 1, 6]);
  assert.equal(expectedProbe('clamp-interval-functional', [0, 2, 1]), undefined);
  for (const lane of requirements) {
    const keys = new Set<string>();
    for (let index = 0; index < domains[lane]; index += Math.ceil(domains[lane] / 80)) {
      const probe = domainProbe(lane, index);
      if (!probe) continue;
      const key = caseKey(lane, probe);
      assert.equal(keys.has(key), false);
      keys.add(key);
      assert.deepEqual(domainProbe(lane, index), probe);
    }
    assert.equal(domainProbe(lane, domains[lane]), undefined);
  }
  assert.deepEqual(parseStrategy({ focus: ['chunk-functional'], order: 'focus-first' }), { focus: ['chunk-functional'], order: 'focus-first' });
  assert(parseStrategy({ focus: [], order: 'round-robin', boundaries: [{ lane: 'range-descending', pivot: -64 }] }));
  for (const invalid of [{ focus: [], order: 'round-robin', boundaries: [{ lane: 'range-descending', pivot: 65 }] }, { focus: ['chunk-functional'], order: 'random' }, { focus: ['x'], order: 'round-robin' },
    { focus: ['chunk-functional', 'chunk-functional'], order: 'round-robin' }, { focus: [], order: 'round-robin', code: 'arbitrary' }]) {
    assert.equal(parseStrategy(invalid), undefined);
  }
});

test('SQLite retains an in-flight batch, never allocates its cases twice, and prioritizes a distinct follow-up', t => {
  const root = tempDir(t);
  let db = openAdaptive(root);
  const first = nextBatch(db)!;
  assert.equal(first.cases.length, batchSize);
  db.close();
  db = openAdaptive(root);
  try {
    assert.deepEqual(nextBatch(db), first);
    const key = first.cases.find(row => Array.isArray(row.probe.args[0]) && row.probe.args[0].some(value => value === -32))!.key;
    settle(db, first, { failed: [key], digest: 'receipt', checkpoints: [] }, 2);
    settle(db, first, { failed: [key], digest: 'receipt', checkpoints: [] }, 2);
    const follow = nextBatch(db)!;
    assert.equal(follow.purpose, 'follow-up');
    assert.equal(follow.lane, first.lane);
    assert(follow.cases.every(candidate => !first.cases.some(row => row.key === candidate.key)));
    settle(db, follow, { failed: [follow.cases[0].key], digest: 'follow-up', checkpoints: [] }, 2);
    assert.equal(findingRows(db)[0].status, 'regression-pending');
    assert.equal(db.prepare('SELECT failed FROM lanes WHERE name=?').get(first.lane)?.failed, 2);
    assert.notEqual(nextBatch(db)?.lane, first.lane);
  } finally { db.close(); }
});

test('only confirmed transient provider outcomes can switch and exhausted model quota leaves local work', async t => {
  const ok: Reply = { status: 'ok', usage, answer: { focus: ['range-descending'], order: 'focus-first', boundaries: [{ lane: 'range-descending', pivot: -64 }] } };
  for (const first of [{ status: 'rate-limited', allowFallback: true }, { status: 'policy-refused' }, { status: 'provider-failed' }] as const) {
    const db = openAdaptive(tempDir(t));
    try {
      const calls: string[] = [];
      const routes = new Map<string, Investigator>([['chatgpt', async () => { calls.push('chatgpt'); return { ...first, usage }; }],
        ['google', async () => { calls.push('google'); return ok; }]]);
      await chooseStrategy(db, routes, () => 120_000, () => Date.parse('2026-12-22T10:00:00Z'));
      assert.deepEqual(calls, first.status === 'rate-limited' ? ['chatgpt', 'google'] : ['chatgpt']);
      assert.equal(Boolean(state(db, 'switch')), first.status === 'rate-limited');
      if (first.status !== 'policy-refused') {
        const batch = nextBatch(db)!;
        assert(batch);
        if (first.status === 'rate-limited') {
          assert.equal(batch.lane, 'range-descending');
          assert(batch.cases.every(row => row.probe.args.includes(-64)));
        }
      }
      assert.equal(modelRows(db).length, calls.length);
    } finally { db.close(); }
  }
  const db = openAdaptive(tempDir(t));
  try {
    db.prepare("INSERT INTO models(profile,status) VALUES('chatgpt','dispatched')").run();
    await chooseStrategy(db, new Map([['chatgpt', async () => assert.fail('must not repeat uncertain dispatch')]]), () => 120_000);
    assert.equal(state(db, 'provider-block'), 'uncertain-dispatch-no-repeat');
    assert(nextBatch(db));
  } finally { db.close(); }
});

test('Gemini stops at the IST cutoff and GPT gets one reserved recovery check', async t => {
  let now = Date.parse('2026-12-22T13:59:30Z');
  const cutoff = Date.parse('2026-12-22T14:00:00Z');
  assert.equal(providerCutoff(now), cutoff);
  assert.equal(providerCutoff(Date.parse('2026-12-21T19:00:00Z')), cutoff);
  for (const recoveryStatus of ['ok', 'rate-limited', 'policy-refused'] as const) {
    now = cutoff - 30_000;
    const db = openAdaptive(tempDir(t));
    try {
      setState(db, 'start', now);
      const calls: [string, number][] = [];
      const routes = new Map<string, Investigator>([
        ['chatgpt', async (_prompt, timeout) => {
          calls.push(['chatgpt', timeout]);
          return { status: now < cutoff ? 'rate-limited' : recoveryStatus, usage, allowFallback: true };
        }],
        ['google', async (_prompt, timeout) => {
          calls.push(['google', timeout]);
          return { status: 'ok', usage };
        }],
      ]);
      const run = () => chooseStrategy(db, routes, () => 120_000, () => now);
      await run();
      assert.deepEqual(calls, [['chatgpt', 90_000], ['google', 30_000]]);
      const local = nextBatch(db)!;
      settle(db, local, { failed: [], checkpoints: [], digest: 'local-receipt' }, 10);
      await run();
      await run();
      await run(); // Exhausting the ordinary budget cannot consume the recovery reservation.
      assert.equal(calls.length, 4);
      now = cutoff;
      await run();
      await run();
      assert.deepEqual(calls.map(([profile]) => profile), ['chatgpt', 'google', 'google', 'google', 'chatgpt']);
      assert.equal(state(db, 'active-route'), recoveryStatus === 'ok' ? 'chatgpt' : 'google');
      const switches = db.prepare("SELECT detail FROM events WHERE event='provider-switch' ORDER BY id").all();
      assert.equal(switches.length, recoveryStatus === 'ok' ? 2 : 1);
      if (recoveryStatus === 'ok') assert.match(String(switches[1].detail), /gpt-recovered.*14:00:00.*"passed":64/);
      assert.equal(state(db, 'provider-block'), recoveryStatus === 'ok' ? null : recoveryStatus);
    } finally { db.close(); }
  }
});

test('after the cutoff a GPT quota response never dispatches Gemini', async t => {
  const db = openAdaptive(tempDir(t));
  try {
    const now = Date.parse('2026-12-22T14:01:00Z');
    setState(db, 'start', now);
    const routes = new Map<string, Investigator>([['chatgpt', async () => ({ status: 'rate-limited', allowFallback: true, usage })],
      ['google', async () => assert.fail('Gemini must not dispatch after cutoff')]]);
    await chooseStrategy(db, routes, () => 120_000, () => now);
    assert.equal(modelRows(db).length, 1);
    assert.equal(state(db, 'switch'), undefined);
    assert(nextBatch(db));
  } finally { db.close(); }
});

test('native assessment separates failed assertions from incomplete or execution-error receipts', () => {
  const report = { restrictTestProcess: true, files: ['contract.test.js'], omega: [{ phase: 'finished' }],
    omittedFailures: 0, status: 'failed', counts: { tests: 2, passed: 1, failed: 1 },
    failures: [{ category: 'functional-assertion', file: 'contract.test.js', test: 'second' }] } as unknown as NativeReport;
  assert.deepEqual(checkBatch(report, ['first', 'second']), ['second']);
  assert.equal(checkBatch({ ...report, omittedFailures: 1 }, ['first', 'second']), undefined);
  assert.equal(checkBatch({ ...report, failures: [{ ...report.failures[0], category: 'execution-error' }] }, ['first', 'second']), undefined);
  assert.equal(checkBatch(report, ['first', 'unrelated']), undefined);
});

test('production batch driver writes atomic reports and live dashboard evidence; finished runs retain completed work', { skip: !pin }, async t => {
  const parent = tempDir(t);
  const evidence = join(parent, 'runs');
  mkdirSync(evidence);
  const id = 'omega-m8-20261222T123456789Z';
  const actual = { id, data: parent, sourceData: data, evidence, measurement: 1 };
  const report = await runAdaptive(actual);
  assert.equal(report.termination, 'measurement-complete');
  assert.equal(report.uniqueTestsExecuted, batchSize);
  assert.equal(report.work.passedProbes, batchSize);
  assert.equal(report.launches, 0);
  assert.equal(report.timing.idleMs, 0);
  assert(report.sixHourEstimate.checksPerSecond! > 0);
  assert.match(report.start.ist, /\+05:30$/);
  assert.match(report.end!.utc, /Z$/);
  assert.equal(adaptiveDashboard(parent, id)?.uniqueTestsExecuted, batchSize);
  const log = readFileSync(join(evidence, id, 'execution.jsonl'), 'utf8');
  assert.match(log, /native-checkpoint/);
  assert.match(log, /final-reporting/);
  assert(!/provider-workspace|fixture|token/i.test(log));
  assert.match(readFileSync(join(evidence, id, 'morning-report.md'), 'utf8'), /measurement-complete/);
  assert.deepEqual(await runAdaptive(actual), report);
});

test('distinct failures must reproduce in restricted native processes before a non-clamp finding is retained', async t => {
  const root = tempDir(t);
  const db = openAdaptive(root);
  try {
    const lane = 'partition-numeric-threshold';
    const subject = campaignSubjects.find(row => row.symbol === 'partition')!;
    const first = expectedProbe(lane, [[-2, 5], 0])!;
    const second = expectedProbe(lane, [[-3, 6], 1])!;
    db.prepare('INSERT INTO findings VALUES (?,?,?,?,NULL)').run(lane, JSON.stringify(first), JSON.stringify(second), 'regression-pending');
    await investigate(db, root, findingRows(db)[0], { subject, files: { [subject.file]: 'export function partition(values) { return [[], values]; }\n' } }, () => 90_000);
    assert.equal(findingRows(db)[0].status, 'confirmed');
    assert.equal(findingRows(db)[0].repair, undefined);
    assert.equal(state(db, 'regressions'), 2);
  } finally { db.close(); }
});
