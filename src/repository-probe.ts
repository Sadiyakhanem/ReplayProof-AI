import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { InvestigationReport } from './discovery.js';
import { ExperimentDocker, checkedBind } from './experiment-docker.js';
import { readMetadata, type ProcessEvidence } from './experiments.js';

export const pilotUrl = 'https://github.com/VelkinaStudio/retry-ladder';
export const pilotCommit = 'cb9feb4c558ff302ddc931d6a1ec56174302edfb';
export const deadlineTarget = 'src/index.js';
export const deadlineInvariant = 'A documented hard maxElapsedMs deadline must reject with RetryTimeoutError before a slow in-flight attempt succeeds.';

const manifestKinds = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const nodePathPattern = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[cm]?[jt]s$/;

export function assertRepositoryFile(root: string, path: string): string {
  if (!nodePathPattern.test(path)) throw new Error('Unsupported repository source path');
  let current = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = lstatSync(current);
    const last = index === parts.length - 1;
    if (info.isSymbolicLink() || (last ? !info.isFile() : !info.isDirectory())) throw new Error('Expected a regular repository path');
  }
  return current;
}

export function repositoryTestPlan(root: string, report: InvestigationReport, url: string, commit: string) {
  const pkg = readMetadata(root, 'package.json');
  const dependencyCounts = Object.fromEntries(manifestKinds.map(kind => {
    const value = pkg?.[kind] ?? {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${kind} metadata`);
    return [kind, Object.keys(value).length];
  }));
  const scripts = pkg?.scripts;
  const testScript = scripts && typeof scripts === 'object' && 'test' in scripts ? scripts.test : undefined;
  const files = report.testFiles.filter(file => nodePathPattern.test(file));
  let reason: string | null = null;
  if (!pkg) reason = 'No root Node package manifest';
  else if (Object.values(dependencyCounts).some(Boolean) || pkg.workspaces || pkg.bundleDependencies || pkg.bundledDependencies || pkg.overrides) {
    reason = 'Dependency installation or a workspace is outside this M5 runner';
  } else if (testScript !== 'node --test') reason = 'Only an exact native node --test declaration is supported; package scripts are not executed';
  else if (!files.length || files.length > 64 || files.length !== report.testFiles.length || report.limitsReached.length) {
    reason = 'Expected a complete discovery report with 1–64 supported native Node test files';
  }
  if (!reason) for (const file of files) assertRepositoryFile(root, file);
  const deadline = !reason && url.toLowerCase() === pilotUrl.toLowerCase() && commit === pilotCommit && pkg?.name === '@velkina/retry-ladder';
  if (deadline) assertRepositoryFile(root, deadlineTarget);
  return { files, dependencyCounts, reason, deadline };
}

const deadlineProbe = `
import { retry, RetryTimeoutError } from '/repo/src/index.js';
import { setTimeout as delay } from 'node:timers/promises';
let outcome = 'invalid';
let entered = 0;
let finished = false;
try {
  const control = await retry(() => 'control', { retries: 0, maxElapsedMs: 500 });
  if (control === 'control') {
    try {
      const value = await retry(async () => {
        entered++;
        await delay(400);
        finished = true;
        return 'late-value';
      }, { maxElapsedMs: 30, retries: 0, idempotent: true });
      if (value === 'late-value' && entered === 1 && finished) outcome = 'late-success';
    } catch (error) {
      if (error instanceof RetryTimeoutError && entered === 1 && !finished) outcome = 'deadline-rejected';
    }
  }
} catch {}
console.log('REPLAYPROOF_DEADLINE ' + outcome);
`;

export function nativeTestPassed(evidence: ProcessEvidence): boolean {
  return evidence.stop === 'normal' && evidence.exitCode === 0 && /^# pass [1-9]\d*\r?$/m.test(evidence.stdout) && /^# fail 0\r?$/m.test(evidence.stdout);
}

function probeOutcome(evidence: ProcessEvidence) {
  const markers = evidence.stdout.split(/\r?\n/).filter(line => line.startsWith('REPLAYPROOF_DEADLINE '));
  if (evidence.stop !== 'normal' || evidence.exitCode !== 0 || markers.length !== 1) return 'invalid';
  if (markers[0] === 'REPLAYPROOF_DEADLINE late-success') return 'late-success';
  if (markers[0] === 'REPLAYPROOF_DEADLINE deadline-rejected') return 'deadline-rejected';
  return 'invalid';
}

export function classifyRepositorySuite(tests: ProcessEvidence, trials: ProcessEvidence[], deadline: boolean) {
  const observed = trials.map(probeOutcome);
  const verdict = !nativeTestPassed(tests) ? 'inconclusive' : !deadline ? 'suspected-only' :
    observed.length === 2 && observed.every(item => item === 'late-success') ? 'confirmed' :
    observed.length === 2 && observed.every(item => item === 'deadline-rejected') ? 'passed' : 'inconclusive';
  return { tests, trials, observed, verdict } as const;
}

export async function runRepositorySuite(id: string, checkout: string, image: string, plan: ReturnType<typeof repositoryTestPlan>) {
  if (plan.reason) throw new Error('Refusing to run an unsupported repository test plan');
  for (const file of plan.files) assertRepositoryFile(checkout, file);
  if (plan.deadline) assertRepositoryFile(checkout, deadlineTarget);
  const docker = new ExperimentDocker(id, image);
  const mounts = [checkedBind(checkout, '/repo')];
  await docker.clean();
  try {
    const tests = await docker.run({ phase: 'upstream-tests', args: ['--experimental-strip-types', '--test', ...plan.files.map(file => `/repo/${file}`)],
      mounts, timeoutMs: 30_000, workdir: '/repo' });
    const trials: ProcessEvidence[] = [];
    if (plan.deadline && nativeTestPassed(tests)) {
      for (let i = 0; i < 2; ++i) trials.push(await docker.run({ phase: `deadline-${i + 1}`,
        args: ['--input-type=module', '-e', deadlineProbe], mounts, timeoutMs: 10_000 }));
    }
    return classifyRepositorySuite(tests, trials, plan.deadline);
  } finally { await docker.clean(); }
}
