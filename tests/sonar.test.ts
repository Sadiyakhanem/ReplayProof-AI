import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateQuality, sonarClient, sonarConfig, SonarError, type Scan } from '../src/sonar.js';
import { readScannerTask } from '../src/sonar-scan.js';

const config = { organization: 'example-org', project: 'example-project', token: 'fixture_not_a_credential' };

test('Sonar upload requires explicit public-source opt-in and validates credentials without echoing them', () => {
  const env = { SONAR_ORGANIZATION: config.organization, SONAR_PROJECT_KEY: config.project, SONAR_TOKEN: config.token };
  assert.equal(sonarConfig(env), null);
  const result = sonarConfig({ ...env, REPLAYPROOF_SONAR_UPLOAD: 'public-source-only' });
  assert.deepEqual(result, config);
  assert.throws(() => sonarConfig({ ...env, SONAR_PROJECT_KEY: 'bad\nproperty', REPLAYPROOF_SONAR_UPLOAD: 'public-source-only' }), /^Error: invalid-configuration$/);
  assert.equal(readScannerTask('projectKey=example-project\nserverUrl=https://sonarcloud.io\nceTaskId=task-1\nceTaskUrl=https://example.invalid/', config), 'task-1');
  assert.throws(() => readScannerTask('projectKey=other\nserverUrl=https://sonarcloud.io\nceTaskId=task-1', config), /invalid-scanner-receipt/);
});

function mockApi(gate: 'OK' | 'ERROR', latest = 'analysis-1') {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://sonarcloud.io');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('Authorization'), `Bearer ${config.token}`);
    assert(!url.href.includes(config.token));
    requests.push(url.pathname);
    switch (url.pathname) {
      case '/api/ce/task':
        assert.equal(url.searchParams.get('id'), 'task-1');
        return Response.json({ task: { id: 'task-1', componentKey: config.project, status: requests.length === 1 ? 'PENDING' : 'SUCCESS', analysisId: 'analysis-1' } });
      case '/api/qualitygates/project_status':
        assert.equal(url.searchParams.get('analysisId'), 'analysis-1');
        assert.equal(url.searchParams.has('projectKey'), false);
        return Response.json({ projectStatus: { status: gate, conditions: [{ metricKey: 'new_maintainability_rating', status: gate, actualValue: '3', errorThreshold: '1' }] } });
      case '/api/project_analyses/search': return Response.json({ analyses: [{ key: latest }] });
      case '/api/measures/component': return Response.json({ component: { measures: [{ metric: 'software_quality_maintainability_issues', value: '1' }] } });
      case '/api/issues/search': return Response.json({ paging: { total: 1 }, issues: [{ key: 'issue-1', component: `${config.project}:source/workload.cjs`, rule: 'javascript:S1234', line: 9, type: 'CODE_SMELL', message: config.token }] });
      default: throw new Error('Unexpected request');
    }
  };
  return { fetcher, requests };
}

test('mocked Sonar gate fails with actionable new issues, or passes by exact analysis ID', async () => {
  for (const gate of ['ERROR', 'OK'] as const) {
    const { fetcher, requests } = mockApi(gate);
    const scan: Scan = { taskId: 'task-1' };
    const checkpoints: Scan[] = [];
    await sonarClient(config, fetcher).complete(scan, () => checkpoints.push(structuredClone(scan)), async () => {});
    assert.equal(requests.filter(path => path === '/api/ce/task').length, 2);
    assert.equal(checkpoints[0].analysisId, 'analysis-1');
    assert.equal(checkpoints[0].gate, undefined);
    assert.equal(scan.metrics?.software_quality_maintainability_issues, 1);
    assert.equal(scan.metrics?.software_quality_security_issues, undefined);
    assert(!JSON.stringify(scan).includes(config.token));
    const report = evaluateQuality({ baseline: { complete: true, issues: { entries: [], complete: true } }, patched: scan,
      status: 'pending', newIssues: null, handoff: null }, 'workload.cjs');
    assert.equal(report.newIssues?.[0].file, 'workload.cjs');
    assert.equal(report.status, gate === 'OK' ? 'passed' : 'failed');
    assert.equal(report.handoff?.findings[0].rule, gate === 'ERROR' ? 'javascript:S1234' : undefined);
  }
});

test('mocked Sonar recovery retains saved IDs and honors rate limits; superseded metrics stay unknown', async () => {
  const scan: Scan = { taskId: 'task-1', analysisId: 'analysis-1' };
  const now = Date.now();
  await assert.rejects(sonarClient(config, async () => new Response(config.token, { status: 429, headers: { 'Retry-After': '5' } })).complete(scan, () => {}),
    (error: unknown) => error instanceof SonarError && error.code === 'rate-limited' && error.retryAfter! >= now + 5000);
  assert.equal(scan.analysisId, 'analysis-1');
  assert.equal(Object.hasOwn(scan, 'gate'), false);
  const { fetcher, requests } = mockApi('OK', 'another-analysis');
  await sonarClient(config, fetcher).complete(scan, () => {});
  assert.deepEqual(requests, ['/api/qualitygates/project_status', '/api/project_analyses/search']);
  assert.equal(scan.gate?.status, 'OK');
  assert.equal(scan.metrics, undefined);
  assert.equal(scan.issues, undefined);
});

test('missing and malformed Retry-After values use fallback and past dates use the minimum delay', async () => {
  for (const [header, delay] of [[undefined, 180_000], ['invalid date', 180_000], ['Thu, 01 Jan 1970 00:00:00 GMT', 1000]] as const) {
    const start = Date.now();
    const client = sonarClient(config, async () => new Response(null, {
      status: 429, headers: header === undefined ? {} : { 'Retry-After': header },
    }));
    await assert.rejects(client.complete({ taskId: 'task-1' }, () => assert.fail('Rate-limited scan must not save')),
      (error: unknown) => error instanceof SonarError && error.code === 'rate-limited' &&
        error.retryAfter! >= start + delay && error.retryAfter! <= Date.now() + delay);
  }
});

test('mocked authentication, timeout and absent gate never produce a pass', async () => {
  const scan: Scan = { taskId: 'task-1' };
  await assert.rejects(sonarClient(config, async () => new Response(config.token, { status: 401 })).complete(scan, () => {}), /authentication-or-permission/);
  await assert.rejects(sonarClient(config, async () => Response.json({ task: { id: 'task-1', componentKey: config.project, status: 'PENDING' } })).complete(scan, () => {}, async () => {}, 2), /analysis-timeout/);
  const report = evaluateQuality({ baseline: { complete: true }, patched: { complete: true, gate: { status: 'NONE', conditions: [] } }, status: 'pending', newIssues: null, handoff: null }, 'workload.cjs');
  assert.equal(report.status, 'pending');
});
