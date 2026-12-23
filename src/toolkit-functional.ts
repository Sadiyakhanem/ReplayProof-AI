import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { campaignStatus, coordinateCampaign, type CampaignResult } from './campaign.js';
import { checkFixture, plain, repository, stageFixture } from './local-campaign-cases.js';
import { readJson, saveJson, sha } from './local-campaign-quality.js';
import { pinnedSources } from './investigation-scope.js';
import type { runLocalTesting } from './local-testing.js';
import { toolkitTarget, toolkitTest, toolkitWorkload } from './toolkit-functional-contracts.js';

type Report = Awaited<ReturnType<typeof runLocalTesting>>;
const phases = ['initial', 'confirm'] as const;
const testFile = 'contract.test.js';
const idPattern = /^toolkit-calibration-\d{8}T\d{9}Z$/;
const regular = (file: string) => lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
const folder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const windowMs = 15 * 60_000;
type Receipt = { id: string; ref: string; at: string; reportSha256: string | null; durationMs: number | null;
  passed: string[]; failed: string[]; status: 'pass' | 'assertion-failed' | 'inconclusive'; result: CampaignResult };

export function interpretToolkitReport(report: Report, names: readonly string[]) {
  const counts = report.counts;
  const failed = report.failures.filter(item => item.category === 'functional-assertion' && item.file === testFile && names.includes(item.test)).map(item => item.test);
  if (!report.restrictTestProcess || report.omega.at(-1)?.phase !== 'finished' ||
      report.files.length !== 1 || report.files[0] !== testFile || !counts || counts.tests !== names.length ||
      counts.skipped || counts.cancelled || counts.todo || report.omittedFailures || counts.passed + failed.length !== names.length ||
      failed.length !== report.failures.length || new Set(failed).size !== failed.length ||
      report.status !== (failed.length ? 'failed' : 'passed')) return null;
  return { failed, passed: names.filter(name => !failed.includes(name)) };
}

export async function runToolkitCalibration(data: string, directory: string, requirement?: string) {
  const workload = selectedWorkload(requirement);
  const plans = workload.map(batch => {
    const sourceFiles = [...batch.modules, ...batch.support].map(file => `src/${file}.ts`);
    const pinned = pinnedSources(data, { ...toolkitTarget, closure: [...sourceFiles, 'LICENSE', 'NOTICE'], file: sourceFiles[0], symbol: '', kind: 'named' });
    const names = batch.checks.filter(row => !requirement || row.id === requirement).map(row => row.id);
    const ref = sha(JSON.stringify({ policy: 'toolkit-offline-calibration-v1', node: process.version, revision: toolkitTarget.revision, pinned,
      batch, baseline: toolkitTest(batch, names, false), confirmation: toolkitTest(batch, names, true) }));
    return { batch, pinned, names, ref };
  });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  plain(directory, true);
  const receiptPath = (name: string, phase: string) => join(directory, `${name}-${phase}.json`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(name.toUpperCase())));
  await coordinateCampaign({ directory, durationMs: windowMs, targets: plans.map(({ ref }) => ({ ref, url: toolkitTarget.url })), allowedFollowUps: ['confirm'],
    run: async ({ ref }, id, phase) => {
      const plan = plans.find(item => item.ref === ref);
      if (!plan || !phases.some(stage => stage === phase)) return { outcome: 'blocked', reason: 'invalid-toolkit-stage' };
      const { batch, pinned, names } = plan;
      const scope = join(directory, 'selected-requirement.json');
      if (requirement && !regular(scope)) saveJson(scope, requirement);
      const output = receiptPath(batch.id, phase);
      if (regular(output)) {
        const prior = readJson<Receipt>(output);
        return prior.id === id && prior.ref === ref ? prior.result : { outcome: 'blocked', reason: 'checkpoint-mismatch' };
      }
      const confirm = phase === 'confirm';
      const suspects = confirm ? readJson<Receipt>(receiptPath(batch.id, 'initial')).failed : names;
      if (!suspects.length || !suspects.every(name => names.includes(name))) return { outcome: 'blocked', reason: 'invalid-confirmation-scope' };
      const files = { ...pinned, 'package.json': '{"type":"module","private":true}\n', [testFile]: toolkitTest(batch, suspects, confirm) };
      const fixture = stageFixture(join(directory, id, 'fixture'), files);
      const timeout = Math.min(45_000, Number(campaignStatus(directory).campaign.deadline_at) - Date.now() - 1_000);
      if (timeout < 1_000) return { outcome: 'blocked', reason: 'deadline' };
      const reportPath = join(directory, id, 'omega.json');
      const child = spawnSync(process.execPath, [join(import.meta.dirname, 'local-testing.js'), fixture, reportPath, '--restricted-files', testFile],
        { cwd: fixture, env, stdio: 'ignore', timeout, windowsHide: true });
      checkFixture(fixture, Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha(bytes)])));
      const bytes = !child.error && [0, 1].includes(child.status ?? -1) && regular(reportPath) ? readFileSync(reportPath) : null;
      const report = bytes ? JSON.parse(bytes.toString('utf8')) as Report : null;
      const observed = report && report.fixture === fixture && child.status === (report.status === 'passed' ? 0 : 1) ? interpretToolkitReport(report, suspects) : null;
      const status = !observed ? 'inconclusive' : observed.failed.length ? 'assertion-failed' : 'pass';
      const result: CampaignResult = !observed ? { outcome: 'blocked', reason: status } : {
        outcome: 'complete', reason: status, ...(!confirm && observed.failed.length ? { followUps: ['confirm'] } : {}),
      };
      const duration = report?.checkpoints.find(item => item.task === 'execute' && item.durationMs !== undefined)?.durationMs;
      saveJson(output, { id, ref, at: new Date().toISOString(), reportSha256: bytes ? sha(bytes) : null,
        durationMs: duration === undefined ? null : Math.round(duration), ...(observed ?? { passed: [], failed: [] }), status, result } satisfies Receipt);
      return result;
    },
  });
  const report = toolkitProgress(directory, requirement);
  saveJson(join(directory, 'morning-report.json'), report);
  return report;
}

function selectedWorkload(requirement?: string) {
  const batches = toolkitWorkload.filter(batch => !requirement || batch.checks.some(row => row.id === requirement));
  if (!batches.length) throw new Error('Unknown reviewed toolkit requirement');
  return batches;
}

function toolkitProgress(directory: string, requirement?: string) {
  const ledger = campaignStatus(directory);
  const settledActiveMs = new Map(ledger.activity.flatMap((event, index, activity) => {
    const before = activity[index - 1];
    return event.event === 'complete' && before?.event === 'dispatched' && event.target_id === before.target_id ?
      [[String(event.target_id), Number(event.at) - Number(before.at)] as const] : [];
  }));
  const batches = selectedWorkload(requirement).map(batch => {
    const receipts = phases.flatMap(phase => {
      const path = join(directory, `${batch.id}-${phase}.json`);
      if (!regular(path)) return [];
      const { id, at, status, passed, failed, durationMs, reportSha256 } = readJson<Receipt>(path);
      return [{ phase, at, status, passed, failed, durationMs, activeMs: settledActiveMs.get(id) ?? null, reportSha256 }];
    });
    const failed = receipts.find(row => row.phase === 'initial')?.failed ?? [];
    const confirmation = receipts.find(row => row.phase === 'confirm');
    return { id: batch.id, modules: batch.modules, requirements: batch.checks.filter(row => !requirement || row.id === requirement)
      .map(({ id, behavior }) => ({ id, behavior })), receipts,
      confirmedFailures: failed.filter(name => confirmation?.failed.includes(name)), unreproducedFailures: failed.filter(name => confirmation?.passed.includes(name)),
      unresolvedFailures: failed.filter(name => !confirmation?.failed.includes(name) && !confirmation?.passed.includes(name)) };
  });
  const executed = batches.flatMap(batch => batch.receipts.filter(row => row.phase === 'initial' && row.status !== 'inconclusive'));
  const passed = executed.reduce((sum, receipt) => sum + receipt.passed.length, 0);
  const failed = executed.reduce((sum, receipt) => sum + receipt.failed.length, 0);
  const planned = batches.reduce((sum, batch) => sum + batch.requirements.length, 0);
  const executionMs = executed.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
  const batchActiveMs = executed.reduce((sum, row) => sum + (row.activeMs ?? 0), 0);
  return { schemaVersion: 1, mode: 'offline-calibration', target: toolkitTarget, node: process.version,
    ...(requirement ? { selectedRequirement: requirement } : {}), workloadSha256: sha(JSON.stringify(requirement ? [selectedWorkload(requirement), requirement] : toolkitWorkload)), startedAt: new Date(Number(ledger.campaign.start_at)).toISOString(),
    endedAt: ledger.campaign.ended_at == null ? null : new Date(Number(ledger.campaign.ended_at)).toISOString(),
    timing: ledger.timing, progress: ledger.counts, termination: ledger.termination, providerRequests: 0, sonarRequests: 0, repairs: 0,
    work: { planned, passed, failed, independentlyChecked: passed + failed, confirmedFailures: batches.reduce((sum, batch) => sum + batch.confirmedFailures.length, 0) },
    coverage: { requirements: { checked: passed + failed, planned }, code: 'not-measured' },
    capacity: { measuredBatches: executed.length, measuredExecutionMs: executionMs, measuredBatchActiveMs: batchActiveMs,
      distinctBatchesForSixHoursAtMeasuredRate: batchActiveMs > 0 && executed.every(row => row.activeMs !== null) ? Math.ceil(21_600_000 * executed.length / batchActiveMs) : null,
      sixHourReadiness: 'not-established' }, batches };
}

export function latestToolkitCalibration(root: string) {
  if (!folder(root)) return null;
  const id = readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory() && idPattern.test(item.name))
    .map(item => item.name).sort().reverse().find(name => regular(join(root, name, 'morning-report.json')) &&
      !regular(join(root, name, 'selected-requirement.json')));
  if (!id) return null;
  const directory = join(root, id);
  const { workloadSha256 } = readJson<{ workloadSha256: string }>(join(directory, 'morning-report.json'));
  if (!/^[a-f0-9]{64}$/.test(workloadSha256)) return null;
  return { id, ...toolkitProgress(directory), workloadSha256 };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [, , option, id, ...extra] = process.argv;
  if (option !== '--calibrate-local' || !idPattern.test(id ?? '') ||
      (extra.length && (extra.length !== 2 || extra[0] !== '--requirement'))) {
    throw new Error('Use --calibrate-local toolkit-calibration-YYYYMMDDTHHMMSSmmmZ [--requirement <reviewed-id>]');
  }
  const data = join(repository, 'data');
  const runs = join(repository, 'runs');
  plain(data, true);
  plain(runs, true);
  const report = await runToolkitCalibration(data, join(data, id), extra[1]);
  saveJson(join(runs, `${id}.json`), { id, ...report });
  console.log(JSON.stringify({ id, work: report.work, timing: report.timing, capacity: report.capacity, progress: report.progress }));
  if (report.termination !== 'exhausted' || report.progress.blocked || report.work.failed || report.work.independentlyChecked !== report.work.planned) process.exitCode = 1;
}
