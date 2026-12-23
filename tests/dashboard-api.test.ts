import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDashboard, dashboardRunnerArgs } from '../src/dashboard-api.js';
import { reviewedRun, supportedRepository } from '../src/dashboard-evidence.js';
import { preparePublication } from '../src/dashboard-publication.js';
import { tempDir } from './fixture.js';
import { readOmegaPlan } from '../src/omega-campaign-plan.js';
import { runOmegaLive } from '../src/omega-live.js';
import { runAdaptive } from '../src/m8-adaptive.js';
import { runStatisticsBaseline } from '../src/local-campaign.js';

async function serve(t: TestContext, options: Parameters<typeof createDashboard>[0]) {
  const server = createDashboard(options).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const request = (path: string, options?: RequestInit) => fetch(`http://127.0.0.1:${address.port}/api${path}`, options);
  return Object.assign(request, { hostStatus: (host: string) => new Promise<number | undefined>((done, reject) => {
    get({ hostname: '127.0.0.1', port: address.port, path: '/api/dashboard', headers: { Host: host } }, response => {
      response.resume();
      response.once('end', () => done(response.statusCode));
    }).once('error', reject);
  }) });
}

const post = (repository = supportedRepository.url as string, requestId = randomUUID() as string, origin = 'http://127.0.0.1:5173') => ({
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ReplayProof-Launch': '1', Origin: origin },
  body: JSON.stringify({ repository, requestId }),
});

test('requires the authorized repository, loopback origin, and prerequisites; does not launch providers', async t => {
  const request = await serve(t, { root: tempDir(t), prerequisite: () => 'No scratch token.', launch: async () => assert.fail() });
  for (const url of ['https://github.com/other/repo', `${supportedRepository.url}?ref=other`, 'https://github.com@elsewhere.test/simple-statistics/simple-statistics']) {
    assert.equal((await request('/campaigns', post(url))).status, 422);
  }
  assert.equal((await request('/campaigns', post(undefined, undefined, 'https://elsewhere.test'))).status, 403);
  assert.equal(await request.hostStatus('elsewhere.test:4317'), 403);
  assert.equal((await request('/campaigns', { method: 'POST' })).status, 403);
  assert.equal((await request('/campaigns', post())).status, 503);
  assert.equal((await request('/campaigns/not-a-run')).status, 404);
});

test('production readiness explains missing opt-ins without exposing credentials or dispatching', async t => {
  const keys = ['REPLAYPROOF_M8_DASHBOARD_START', 'REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR', 'REPLAYPROOF_GEMINI_NO_CHARGE', 'SONAR_TOKEN'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  keys.forEach(key => delete process.env[key]);
  process.env.SONAR_TOKEN = 'private-example-token';
  const request = await serve(t, { root: tempDir(t) });
  const text = await (await request('/dashboard')).text();
  assert(!text.includes(process.env.SONAR_TOKEN));
  const status = JSON.parse(text);
  assert.match(status.launchBlocker, /REPLAYPROOF_M8_DASHBOARD_START=1/);
  assert.deepEqual(status.launchOptions.map((item: any) => item.runner), ['omega-live', 'omega-live']);
  assert(status.launchOptions[1].checks.some((item: any) => item.label === 'Clamp-only repair opt-in' && item.state === 'blocked'));
  assert(status.launchOptions[0].checks.some((item: any) => item.label === 'Worker sign-ins and pinned files' && item.state === 'at-dispatch'));
  process.env.REPLAYPROOF_M8_DASHBOARD_START = '1';
  const response = await request('/campaigns', post());
  assert.equal(response.status, 503);
  assert.match(await response.text(), /REPLAYPROOF_GEMINI_NO_CHARGE=1/);
});

test('returns real saved SQLite handoffs, test results, a digest-bound diff and the gate', {
  skip: !existsSync(resolve('data/m5-simple-statistics-v2-20261221T111817056Z/campaign.sqlite')) && 'verified live evidence not present',
}, async t => {
  const request = await serve(t, { prerequisite: () => 'read-only test', launch: async () => assert.fail() });
  const id = 'm5-simple-statistics-v2-20261221T111817056Z';
  const dashboard = await (await request('/dashboard')).json() as any;
  assert(dashboard.history.some((item: any) => item.id === id && item.status === 'accepted'));
  const run = await (await request(`/campaigns/${id}`)).json() as any;
  assert.equal(run.ledger.activity.filter((event: any) => event.event === 'handoff').length, 4);
  assert.equal(run.baseline.counts.failed, 2);
  assert.equal(run.verification.counts.passed, 6);
  assert(run.patch.rows.some((row: any) => row.kind === 'added' && row.text.includes('reciprocalSum === Infinity')));
  assert.equal(run.patch.digest, run.quality.coverage.patchSha256);
  assert.equal(run.quality.scan.analysisId, 'abdd4431-3d54-439d-9ce3-88ea1efc98cd');
  assert.equal(run.quality.scan.gate.status, 'OK');
});

test('dispatches once, polls real launch state, and persists exit and idempotency across server restart', async t => {
  const root = tempDir(t);
  let release!: (value: { code: number }) => void;
  let launches = 0;
  const options = { root, prerequisite: () => null, launch: (id: string, path: string) => {
    assert.match(id, /^omega-m8-/);
    assert.equal(path, join(root, id, 'launch-plan.json'));
    const plan = readOmegaPlan(path);
    assert.equal(plan.durationMinutes, 360);
    assert.equal(plan.scope, 'simple-statistics');
    assert.equal(plan.repair, 'disabled');
    assert.equal(plan.provider.profile, 'chatgpt');
    assert.equal(plan.fallback?.profile, 'google');
    launches++;
    return new Promise<{ code: number }>(done => { release = done; });
  } };
  const request = await serve(t, options);
  const body = post();
  const first = await request('/campaigns', { ...body, body: JSON.stringify({ ...JSON.parse(body.body),
    plan: 'outside.json', repair: 'clamp-upper-v1', provider: 'untrusted' }) });
  assert.equal(first.status, 202);
  const { id } = await first.json() as { id: string };
  assert.equal((await request('/campaigns', body)).status, 200);
  assert.equal((await request('/campaigns', post())).status, 409);
  assert.equal(launches, 1);
  const status = async (call: typeof request) => (await (await call(`/campaigns/${id}`)).json() as { status: string }).status;
  assert.equal(await status(request), 'running');
  const restarted = await serve(t, options);
  assert.equal((await restarted('/campaigns', post())).status, 409);
  release({ code: 1 });
  assert.equal(await status(request), 'incomplete');
  assert.equal(await status(restarted), 'incomplete');
  assert.equal((await restarted('/campaigns', body)).status, 200);
  assert.equal(launches, 1);
});

test('es-toolkit Start requires explicit repair opt-in and the authorized SonarQube scratch destination', async t => {
  const url = 'https://github.com/toss/es-toolkit';
  const keys = ['REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR', 'REPLAYPROOF_SONAR_UPLOAD', 'SONAR_ORGANIZATION', 'SONAR_PROJECT_KEY', 'SONAR_TOKEN'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }));
  let dispatched: ReturnType<typeof readOmegaPlan> | undefined;
  const request = await serve(t, { root: tempDir(t), prerequisite: () => null, launch: async (_id, path) => {
    dispatched = readOmegaPlan(path);
    return { code: 0 };
  } });
  delete process.env.REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR;
  assert.equal((await request('/campaigns', post(url))).status, 422);
  process.env.REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR = '1';
  delete process.env.REPLAYPROOF_SONAR_UPLOAD;
  assert.equal((await request('/campaigns', post(url))).status, 503);
  process.env.REPLAYPROOF_SONAR_UPLOAD = 'public-source-only';
  process.env.SONAR_ORGANIZATION = 'sadiyakhanem';
  process.env.SONAR_PROJECT_KEY = 'incorrect-project';
  process.env.SONAR_TOKEN = 'test_token';
  assert.equal((await request('/campaigns', post(url))).status, 503);
  process.env.SONAR_PROJECT_KEY = 'sadiyakhanem_replayproof-scratch';
  assert.equal((await request('/campaigns', post(url))).status, 202);
  assert.equal(dispatched?.repair, 'clamp-upper-v1');
  assert.equal(dispatched?.scope, 'es-toolkit');
  assert.deepEqual(dispatched?.provider, { profile: 'chatgpt' });
  assert.equal(dispatched?.fallback, undefined);
  assert(dispatched?.workload.includes('clamp-upper-only'));
  const adaptive = await serve(t, { root: tempDir(t), prerequisite: () => null, launch: async (id, path, mode) => {
    assert.equal(mode, 'adaptive');
    assert.equal(existsSync(path), false);
    assert.deepEqual(dashboardRunnerArgs(id, path, mode).slice(1), ['--campaign', id]);
    return { code: 0 };
  } });
  const body = post(url);
  const adaptiveRequest = { ...body, body: JSON.stringify({ ...JSON.parse(body.body), mode: 'adaptive' }) };
  process.env.SONAR_PROJECT_KEY = 'incorrect-project';
  assert.equal((await adaptive('/campaigns', adaptiveRequest)).status, 503);
  process.env.SONAR_PROJECT_KEY = 'sadiyakhanem_replayproof-scratch';
  assert.equal((await adaptive('/campaigns', adaptiveRequest)).status, 202);
});

test('Start drives M8 through the independent runner and exposes the finished report without model text', {
  skip: !existsSync(resolve('data/m5-simple-statistics-8.0.0/.git')),
}, async t => {
  const root = tempDir(t);
  let completed!: Promise<unknown>;
  const request = await serve(t, { root, prerequisite: () => null, launch: (id, path) => {
    const plan = readOmegaPlan(path);
    // Controlled provider, real dashboard route, pinned sources, scheduler, restricted runner and report.
    completed = runOmegaLive({ data: resolve('data'), directory: join(root, id), durationMs: plan.durationMinutes * 60_000, plan,
      open: async () => async prompt => ({ status: 'ok', usage: { modelSteps: 1, attempts: 1, inputTokens: null, outputTokens: null },
        answer: prompt.includes('"subject":"mean","contract":"Arithmetic mean') &&
          prompt.includes('"history":[]') ? { action: 'probe', subject: 'mean', property: 'singleton-mean',
            rationale: 'model-text-not-for-dashboard', args: [[0.75]], check: 'equals', expected: 0.75 } : { action: 'stop' } }),
    });
    return completed.then(() => ({ code: 0 }));
  } });
  const started = await request('/campaigns', post());
  assert.equal(started.status, 202);
  const { id } = await started.json() as { id: string };
  await completed;
  const response = await request(`/campaigns/${id}`);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert(!body.includes('model-text-not-for-dashboard'));
  const { status, reportReady, campaign } = JSON.parse(body);
  assert.equal(status, 'finished');
  assert.equal(reportReady, true);
  assert.equal(campaign.probesExecuted, 1);
  assert.equal(campaign.windowMs, 21_600_000);
  assert.equal(campaign.termination, 'exhausted');
  assert.equal(campaign.timing.idleMs, 0);
  const saved = JSON.parse(readFileSync(join(root, id, 'morning-report.json'), 'utf8'));
  assert.equal(saved.probesExecuted, 1);
});

test('provider-free es-toolkit uses restricted adaptive batches and binds reports to the requested repository', {
  skip: !existsSync(resolve('data/m8-es-toolkit-1.53.2/.git')),
}, async t => {
  const root = tempDir(t), evidence = tempDir(t);
  const toolkit = 'https://github.com/toss/es-toolkit';
  const variable = 'REPLAYPROOF_DASHBOARD_LOCAL_TESTING';
  const prior = process.env[variable];
  t.after(() => { if (prior === undefined) delete process.env[variable]; else process.env[variable] = prior; });
  delete process.env[variable];
  let completed: ReturnType<typeof runAdaptive> | undefined;
  const request = await serve(t, { root, prerequisite: () => 'AI setup unavailable', launch: (id, path, mode) => {
    assert.equal(mode, 'local');
    assert.deepEqual(dashboardRunnerArgs(id, path, mode).slice(1), ['--local-only', id]);
    assert.match(dashboardRunnerArgs(id, path, 'adaptive')[0], /m8-adaptive\.js$/);
    assert.match(dashboardRunnerArgs('m5-simple-statistics-v2-example', path, 'repair')[0], /local-campaign\.js$/);
    completed = runAdaptive({ id, data: root, sourceData: resolve('data'), evidence, measurement: 1,
      open: async () => assert.fail('offline mode must not open providers'), scanner: () => assert.fail('offline mode must not open scanner') });
    return completed.then(() => ({ code: 0 }));
  } });
  const postMode = (url: string, mode: string, requestId = randomUUID()) => {
    const body = post(url, requestId);
    return { ...body, body: JSON.stringify({ repository: url, mode, requestId }) };
  };
  assert.equal((await request('/campaigns', postMode(toolkit, 'local'))).status, 503);
  process.env[variable] = '1';
  assert.equal((await request('/campaigns', postMode(supportedRepository.url, 'adaptive'))).status, 422);
  assert.equal((await request('/campaigns', postMode(toolkit, 'arbitrary'))).status, 422);
  const requestId = randomUUID();
  const started = await request('/campaigns', postMode(toolkit, 'local', requestId));
  assert.equal(started.status, 202);
  const { id } = await started.json() as { id: string };
  const query = (url: string) => `/campaigns/${id}?repository=${encodeURIComponent(url)}`;
  assert.equal((await request(query(supportedRepository.url))).status, 404);
  assert.equal((await request('/campaigns', postMode(toolkit, 'local', requestId))).status, 200);
  const settled = await completed;
  assert.equal(settled?.uniqueTestsExecuted, 64);
  assert.equal(settled?.launches, 0);
  const response = await (await request(query(toolkit))).json() as any;
  assert.equal(response.repository.url, toolkit);
  assert.equal(response.reportReady, true);
  assert.equal(response.status, 'finished');
  assert.equal(response.campaign.termination, 'measurement-complete');
  assert.equal((await request(query(supportedRepository.url))).status, 404);
});

test('Simple Statistics local mode runs only the pinned baseline and rejects cross-repository report access', {
  skip: !existsSync(resolve('data/m5-simple-statistics-8.0.0/.git')),
}, async t => {
  const root = tempDir(t);
  const previous = process.env.REPLAYPROOF_DASHBOARD_LOCAL_TESTING;
  process.env.REPLAYPROOF_DASHBOARD_LOCAL_TESTING = '1';
  t.after(() => { if (previous === undefined) delete process.env.REPLAYPROOF_DASHBOARD_LOCAL_TESTING; else process.env.REPLAYPROOF_DASHBOARD_LOCAL_TESTING = previous; });
  let work: ReturnType<typeof runStatisticsBaseline> | undefined;
  const request = await serve(t, { root, prerequisite: () => 'No model access', launch: (id, path, mode) => {
    assert.equal(mode, 'local');
    assert.match(id, /^m5-simple-statistics-v2-/);
    assert.deepEqual(dashboardRunnerArgs(id, path, mode).slice(1), [id, '--local-only']);
    work = runStatisticsBaseline(join(root, id));
    return work.then(() => ({ code: 0 }));
  } });
  const body = post();
  const started = await request('/campaigns', { ...body, body: JSON.stringify({ ...JSON.parse(body.body), mode: 'local' }) });
  assert.equal(started.status, 202);
  const { id } = await started.json() as { id: string };
  assert.equal((await work)?.reason, 'baseline-defect-reproduced');
  const query = `/campaigns/${id}?repository=`;
  const run = await (await request(query + encodeURIComponent(supportedRepository.url))).json() as any;
  assert.equal(run.status, 'verification-only');
  assert.equal(run.baseline.counts.passed, 4);
  assert.equal(run.baseline.counts.failed, 2);
  assert.equal(run.verification, null);
  assert.equal(run.quality, null);
  assert(!existsSync(join(root, id, 'provider-dispatched.json')));
  assert.equal((await request(query + encodeURIComponent('https://github.com/toss/es-toolkit'))).status, 404);
});

test('never exposes rejected proposal text over polling endpoints', async t => {
  const root = tempDir(t);
  const id = 'm5-simple-statistics-v2-20261221T111817056Z';
  const run = join(root, id);
  mkdirSync(run);
  const secret = 'private-source-marker';
  const absolute = 'C:/Users/operator/private/harmonic_mean.js';
  writeFileSync(join(run, 'result.json'), JSON.stringify({ status: 'rejected', reason: secret, folder: absolute }));
  writeFileSync(join(run, 'dashboard-exit.json'), JSON.stringify({ code: 1, reason: absolute }));
  writeFileSync(join(run, 'repair-rejected-proposal.json'), JSON.stringify({ sha256: 'a'.repeat(64), text: secret, retention: absolute }));
  writeFileSync(join(run, 'proposal.json'), JSON.stringify({ source: secret }));
  writeFileSync(join(run, 'repair-prompt.json'), JSON.stringify({ prompt: secret }));
  writeFileSync(join(run, 'baseline.json'), JSON.stringify({ status: 'failed', files: [absolute], counts: { failed: 1, extra: secret },
    failures: [{ test: secret, file: absolute, expected: secret, actual: secret, category: 'functional-assertion' }], omega: [], fixture: absolute }));
  writeFileSync(join(run, 'quality.json'), JSON.stringify({ coverage: { extra: absolute }, scan: { taskId: secret,
    analysisId: absolute, issues: [secret], gate: { status: 'OK', conditions: [{ metric: 'new_coverage', status: 'OK', actual: secret, threshold: '80' }] } } }));
  const request = await serve(t, { root });
  const response = await request(`/campaigns/${id}`);
  assert.equal(response.status, 200);
  const text = await response.text();
  const history = await (await request('/dashboard')).text();
  for (const payload of [text, history]) {
    assert(!payload.includes(secret));
    assert(!payload.includes(absolute));
  }
  assert.equal(JSON.parse(text).rejection.digest, 'a'.repeat(64));
  assert.equal(JSON.parse(text).patch, null);
  assert.throws(() => preparePublication(root), /missing or inconsistent/);
});

test('prepares only the reviewed public campaign, a reproduction, and a unified patch', {
  skip: !existsSync(resolve('data', reviewedRun, 'campaign.sqlite')) && 'reviewed live evidence not present',
}, () => {
  const output = preparePublication(resolve('data'));
  assert.deepEqual(output.snapshot.history.map(run => [run.id, run.kind]), [[reviewedRun, 'public-repository']]);
  assert.match(output.issue, /1e-308/);
  assert(output.pr.includes(supportedRepository.revision));
  assert.match(output.pr, /abdd4431-3d54-439d-9ce3-88ea1efc98cd/);
  assert.match(output.diff, /^diff --git a\/src\/harmonic_mean.js b\/src\/harmonic_mean.js/m);
  assert.match(output.diff, /^\+.*scale \* \(count \/ scaledSum\)/m);
  assert(!JSON.stringify(output).includes('baseline-fixture'));
});
