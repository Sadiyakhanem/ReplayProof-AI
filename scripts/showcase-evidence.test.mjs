import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { projectEvidence } from './showcase-evidence.mjs';
import { historicalReports, operatorReport, reportMarkdown, reportsFor, statistics, toolkit } from '../showcase/src/reports.mjs';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

test('checked-in showcase data reproduces the three saved runs without exporting raw records', async () => {
  const snapshot = JSON.parse(await read('../showcase/evidence.json'));
  assert.deepEqual(snapshot, await projectEvidence());
  const { overnight, repair, recovery } = snapshot;
  assert.equal(new Set([overnight.id, repair.id, recovery.id]).size, 3);
  assert.deepEqual([overnight.verified, overnight.timing.elapsedMs, overnight.handoffs, overnight.checkpoints, overnight.inconclusive],
    [405304, 21899052, 25341, 31680, 64]);
  assert.deepEqual(overnight.requirements, { covered: 8, approved: 8 });
  assert.deepEqual(repair.before, { passed: 4, failed: 2 });
  assert.deepEqual(repair.after, { passed: 6, failed: 0 });
  assert.equal(repair.newCoverage, 100);
  assert.equal(repair.analysisId, 'e5b849ad-acba-4f30-807f-31bd038ad952');
  assert.deepEqual([recovery.preserved, recovery.added, recovery.complete, recovery.distinct, recovery.recommitted, recovery.verdict],
    [4, 20, 24, 1536, 0, 'PASS']);
  assert.doesNotMatch(JSON.stringify(snapshot), /provider-workspace|workflow_checkpoint_|[A-Z]:\\|SONAR_TOKEN|taskkillOutput|\.sqlite|harmonic_mean\.js/i);
});

test('repository selection scopes displayed and downloadable reports to independent runs', async () => {
  const snapshot = JSON.parse(await read('../showcase/evidence.json'));
  const reports = historicalReports(snapshot);
  const toolkitReports = reportsFor(reports, toolkit);
  const statisticsReports = reportsFor(reports, statistics);
  assert.deepEqual(toolkitReports.map(report => report.id), [snapshot.overnight.id, snapshot.recovery.id]);
  assert.deepEqual(statisticsReports.map(report => report.id), [snapshot.repair.id]);
  assert.match(reportMarkdown(toolkitReports[0]), /Six-hour runtime achieved.*405,304/);
  assert.match(reportMarkdown(toolkitReports[0]), /native-execution-inconclusive/);
  assert.doesNotMatch(reportMarkdown(toolkitReports[0]), /harmonic mean|new-code coverage/i);
  assert.match(reportMarkdown(statisticsReports[0]), /1e-308/);
  assert.doesNotMatch(reportMarkdown(statisticsReports[0]), /405,304|inconclusive checks were excluded/);
  assert.equal(operatorReport({ repository: statisticsReports[0].repository, kind: 'omega-m8', reportReady: false }), null);
});

test('built showcase contains only its static entry and assets, without operator API references', async () => {
  assert.deepEqual((await readdir(new URL('../showcase/dist/', import.meta.url))).sort(), ['assets', 'index.html']);
  const assets = await readdir(new URL('../showcase/dist/assets/', import.meta.url));
  assert.equal(assets.length, 2);
  for (const file of assets) {
    assert.match(file, /^index-[\w-]+\.(?:js|css)$/);
    assert.doesNotMatch(await read(`../showcase/dist/assets/${file}`), /\/api\/campaigns|127\.0\.0\.1:4317|SONAR_TOKEN|\.sqlite|sourceMappingURL|provider-workspace|REPLAYPROOF_DASHBOARD_|REPLAYPROOF_M8_DASHBOARD_|Start campaign/);
  }
  assert.match(await read('../showcase/dist/index.html'), /src="\.\/assets\//);
});
