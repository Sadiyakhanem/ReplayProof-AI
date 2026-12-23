import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { campaignStatus } from './campaign.js';
import { project, sha } from './local-campaign-quality.js';
import { loadCase } from './local-campaign-cases.js';

export const supportedRepository = {
  url: 'https://github.com/simple-statistics/simple-statistics',
  name: 'Simple Statistics', version: '8.0.0', revision: 'a9ec6767820e3fc7c29ab5f179778308c75a2f47',
  caseName: 'simple-statistics-v2', source: 'src/harmonic_mean.js',
} as const;
// Explicit review pins: a new accepted run never becomes publishable automatically.
export const reviewedRun = 'm5-simple-statistics-v2-20261221T111817056Z';
const reviewedPatch = '17cbce66bb419b00c7877ab0f4765202e902695e0e2cb6128186a7db643a2515';
const reviewedAnalysis = 'abdd4431-3d54-439d-9ce3-88ea1efc98cd';
export const runPattern = /^m5-(cart|simple-statistics(?:-v2)?)-\d{8}T\d{9}Z$/;
export type LaunchReceipt = { requestId: string; at: string; repository?: string; mode?: string };
export type ExitReceipt = { code: number | null; at: string; reason?: string };

type Outcome = { status: string; reason: string | null; at: string };
type TestReport = { status: string; files: string[]; counts: Record<string, number> | null;
  failures: { test: string; file: string | null; line: number | null; expected: string | null; actual: string | null; category: string }[];
  checkpoints: { task: string; outcome: string; at: string }[]; omega: { phase: string; at: string }[] };
type QualityReport = { coverage: { patchSha256: string; lcovSha256: string }; scan: { taskId?: string; analysisId?: string;
  gate?: { status: string; conditions: { metric: string; status: string; actual: string | null; threshold: string | null }[] } } };

export function localFile(directory: string, path: string): string | undefined {
  let current = directory;
  try {
    if (!lstatSync(current).isDirectory()) return;
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const stat = lstatSync(current);
      if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return;
      if (index === parts.length - 1 && stat.size > 4 * 1024 * 1024) return;
    }
    return current;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function artifact<T>(directory: string, path: string): T | null {
  const file = localFile(directory, path);
  return file ? JSON.parse(readFileSync(file, 'utf8')) as T : null;
}

export function runs(root: string) {
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && runPattern.test(entry.name))
    .map(entry => entry.name).sort((a, b) => b.slice(-19).localeCompare(a.slice(-19)) || a.localeCompare(b));
}

export function summary(root: string, id: string, active: string | null) {
  if (!runPattern.test(id)) return null;
  const directory = join(root, id);
  const result = artifact<Outcome>(directory, 'result.json');
  const launch = artifact<LaunchReceipt>(directory, 'dashboard-launch.json');
  const exit = artifact<ExitReceipt>(directory, 'dashboard-exit.json');
  const ledgerFile = localFile(directory, 'campaign.sqlite');
  if (!result && !launch && !ledgerFile) return null;
  const ledger = ledgerFile ? campaignStatus(directory) : null;
  const cart = id.startsWith('m5-cart-');
  const repository = cart ? { name: 'Owned shopping cart fixture', url: null, version: null, revision: null,
    caseName: 'cart', source: 'cart.js' } : { ...supportedRepository, caseName: id.startsWith('m5-simple-statistics-v2-') ? 'simple-statistics-v2' : 'simple-statistics' };
  const startedAt = ledger ? new Date(Number(ledger.campaign.start_at)).toISOString() : launch?.at ?? null;
  const publicResult = result && { status: known(result.status, ['accepted', 'no-repair-needed', 'rejected', 'blocked', 'verification-only']) ?? 'unconfirmed',
    reason: known(result.reason, [...reasons, 'baseline-defect-reproduced', 'baseline-verified', 'baseline-inconclusive']), at: timestamp(result.at) };
  const status = publicResult?.status ?? (active === id ? 'running' : exit ? 'incomplete' : 'unconfirmed');
  const durationMs = ledger ? active === id && !result ? Math.max(0, Date.now() - Number(ledger.campaign.start_at)) : ledger.timing.elapsedMs : null;
  const ids = new Map(ledger?.targets.map((target, index) => [target.id, `stage-${index + 1}`]));
  const publicLedger = ledger && {
    timing: { activeMs: ledger.timing.activeMs, idleMs: ledger.timing.idleMs, unobservedMs: ledger.timing.unobservedMs },
    targets: ledger.targets.map(target => ({ id: ids.get(target.id), parentId: ids.get(String(target.parentId)) ?? null,
      task: known(target.task, tasks), state: known(target.state, ['pending', 'running', 'retry', 'complete', 'blocked', 'rejected']) })),
    activity: ledger.activity.map(event => ({ at: typeof event.at === 'number' ? timestamp(event.at) : null,
      target_id: ids.get(String(event.target_id)) ?? null, event: known(event.event, events), reason: known(event.reason, reasons) }))
      .filter(event => event.event),
  };
  return { id, repository, kind: cart ? 'historical-demonstration' : 'public-repository', status,
    startedAt: timestamp(startedAt), durationMs, result: publicResult, exit: exit && { at: timestamp(exit.at) }, ledger: publicLedger };
}

type DiffRow = { kind: 'context' | 'removed' | 'added'; text: string };
function lineDiff(before: string, after: string) {
  const original = before.replace(/\n$/, '').split('\n');
  const patched = after.replace(/\n$/, '').split('\n');
  let start = 0;
  let end = 0;
  while (start < Math.min(original.length, patched.length) && original[start] === patched[start]) start++;
  while (end < Math.min(original.length, patched.length) - start && original.at(-1 - end) === patched.at(-1 - end)) end++;
  const rows = (kind: DiffRow['kind'], lines: string[]): DiffRow[] => lines.map(text => ({ kind, text }));
  return { start: Math.max(0, start - 3) + 1, rows: [
    ...rows('context', original.slice(Math.max(0, start - 3), start)), ...rows('removed', original.slice(start, original.length - end)),
    ...rows('added', patched.slice(start, patched.length - end)), ...rows('context', original.slice(original.length - end, original.length - end + 3)),
  ] };
}

const tasks = ['initial', 'repair', 'verify', 'coverage', 'quality'];
const events = ['started', 'resumed', 'interrupted', 'dispatched', 'complete', 'handoff', 'blocked', 'rejected', 'retry', 'waiting', 'settled', 'dispatch-closed', 'exhausted', 'deadline'];
const reasons = ['accepted', 'no-repair-needed', 'completed', 'handoff', 'reported-rejected', 'proposal-not-in-scope',
  'independent-tests-did-not-pass', 'quality-gate-not-ok', 'proposal-unconfirmed-no-repeat', 'tirion-refused-unavailable-or-invalid-response'];
const metrics = ['new_reliability_rating', 'new_security_rating', 'new_maintainability_rating', 'new_coverage',
  'new_duplicated_lines_density', 'new_security_hotspots_reviewed'];
const known = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value) ? value : null;
const timestamp = (value: unknown) => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(+date) ? date.toISOString() : null;
};
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
const decimal = (value: unknown) => typeof value === 'string' && /^\d{1,3}(?:\.\d{1,6})?$/.test(value) ? value : null;
const findings = [
  ['discount applies at the $50 threshold', '500', '0'],
  ['customer name rejects whitespace-only input', 'false', 'true'],
  ['harmonic mean preserves the value of equal tiny positive inputs', '1e-308', '0'],
  ['harmonic mean remains accurate for mixed values when reciprocals overflow', 'true', 'false'],
];
function publicTests(report: TestReport | null, caseName: string) {
  if (!report) return null;
  const files = caseName === 'cart' ? ['test/cart.test.js', 'test/validation.test.js'] :
    ['test/harmonic-mean-920.test.js', 'test/harmonic-mean-v2.test.js', 'test/harmonic_mean.test.js'];
  return {
    status: known(report.status, ['running', 'passed', 'failed', 'inconclusive', 'no-tests']),
    files: report.files.filter(file => files.includes(file)),
    counts: report.counts && Object.fromEntries(['passed', 'failed', 'tests', 'skipped'].flatMap(key => {
      const count = report.counts?.[key];
      return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? [[key, count]] : [];
    })),
    failures: report.failures.flatMap(failure => {
      const tuple = findings.find(([name, expected, actual], index) => (caseName === 'cart') === (index < 2) &&
        failure.test === name && failure.expected === expected && failure.actual === actual);
      if (!tuple || failure.category !== 'functional-assertion') return [];
      const [test, expected, actual] = tuple;
      return [{ test, expected, actual, category: 'functional-assertion', file: known(failure.file?.replaceAll('\\', '/'), files),
        line: Number.isSafeInteger(failure.line) && Number(failure.line) > 0 ? failure.line : null }];
    }),
    omega: report.omega.flatMap(event => {
      const phase = known(event.phase, ['after_superstep', 'finished']);
      return phase ? [{ phase, at: timestamp(event.at) }] : [];
    }),
  };
}

const reviewedEvidence = {
  'baseline.json': '8ceff5069321ea51a6cbfad6ffc8d2cb4ad5881570e83c1cec396888e74ed5a8',
  'quality.json': 'e2e2bd349a79069e3a4e804bfedd6b3a023f85d8722baf827ff2bf654f89dc82',
  'verification.json': '860d540085294dd6f093873fe8829885f048f36934bf637d13acae69ec902c5f',
};
function matches(directory: string, name: string, expected: string) {
  const path = localFile(directory, name);
  return path !== undefined && sha(readFileSync(path)) === expected;
}
function reviewedDiff(directory: string) {
  if (!Object.entries(reviewedEvidence).every(([name, hash]) => matches(directory, name, hash))) return null;
  const proposal = artifact<{ source: string; patchSha256: string; id: string; profile: string; at: string }>(directory, 'proposal.json');
  const dispatch = artifact<{ id: string; profile: string }>(directory, 'provider-dispatched.json');
  const quality = artifact<QualityReport & { project: string }>(directory, 'quality.json');
  const binding = artifact<{ patchSha256: string; reportSha256: string }>(directory, 'verify-binding.json');
  const receipt = localFile(directory, 'scan/.scannerwork/report-task.txt');
  if (!proposal || !dispatch || !quality || !receipt || proposal.id !== dispatch.id || proposal.profile !== 'chatgpt' || dispatch.profile !== 'chatgpt' ||
      typeof proposal.source !== 'string' || sha(proposal.source) !== reviewedPatch || proposal.patchSha256 !== reviewedPatch ||
      binding?.patchSha256 !== reviewedPatch || binding.reportSha256 !== reviewedEvidence['verification.json'] ||
      quality.project !== project || quality.coverage.patchSha256 !== reviewedPatch || quality.scan.analysisId !== reviewedAnalysis ||
      quality.scan.gate?.status !== 'OK' || !readFileSync(receipt, 'utf8').split(/\r?\n/).includes(`ceTaskId=${quality.scan.taskId}`) ||
      !matches(directory, 'scan/lcov.info', quality.coverage.lcovSha256) ||
      !matches(directory, 'scan/source/harmonic_mean.js', reviewedPatch) || !matches(directory, 'working-copy/src/harmonic_mean.js', reviewedPatch)) return null;
  let scope;
  try { scope = loadCase('simple-statistics-v2'); } catch { return null; }
  if (!scope.accepts(proposal.source) || !Object.entries(scope.manifest).every(([file, hash]) =>
    matches(directory, `baseline-fixture/${file}`, hash) && matches(directory, `working-copy/${file}`, file === scope.source ? reviewedPatch : hash))) return null;
  return { profile: 'chatgpt', at: timestamp(proposal.at), digest: reviewedPatch, ...lineDiff(scope.original, proposal.source) };
}

export function detail(root: string, id: string, active: string | null) {
  const run = summary(root, id, active);
  if (!run) return null;
  const directory = join(root, id);
  const baseline = publicTests(artifact<TestReport>(directory, 'baseline.json'), run.repository.caseName);
  const verification = publicTests(artifact<TestReport>(directory, 'verification.json'), run.repository.caseName);
  const rawQuality = artifact<QualityReport>(directory, 'quality.json');
  const scan = rawQuality?.scan;
  const quality = rawQuality && { coverage: { patchSha256: digest(rawQuality.coverage?.patchSha256), lcovSha256: digest(rawQuality.coverage?.lcovSha256) }, scan: {
    analysisId: typeof scan?.analysisId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scan.analysisId) ? scan.analysisId : null,
    gate: scan?.gate && { status: known(scan.gate.status, ['OK', 'ERROR', 'WARN', 'NONE']), conditions: scan.gate.conditions.flatMap(item => {
      const metric = known(item.metric, metrics);
      return metric ? [{ metric, status: known(item.status, ['OK', 'ERROR', 'WARN', 'NONE']), actual: decimal(item.actual), threshold: decimal(item.threshold) }] : [];
    }) },
  } };
  const patch = id === reviewedRun && run.status === 'accepted' ? reviewedDiff(directory) : null;
  const rejected = artifact<{ at: string; sha256: string; retention?: string }>(directory, 'repair-rejected-proposal.json');
  return { ...run, baseline, verification, quality, patch,
    rejection: rejected && { at: timestamp(rejected.at), digest: digest(rejected.sha256), retention: known(rejected.retention, ['audit-only', 'withheld-size', 'withheld-sensitive-or-unsafe-text']) ?? 'digest-only' } };
}
