import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { campaignStatus, coordinateCampaign } from './campaign.js';
import { plain, repository, stageFixture, statisticsRoot, checkFixture } from './local-campaign-cases.js';
import { readJson, saveJson, sha } from './local-campaign-quality.js';
import type { runLocalTesting } from './local-testing.js';
import { generatedContracts, harmonicInvestigation } from './numerical-contracts.js';

export const expandedAuditId = 'm8-numerical-v3';
const revision = 'a9ec6767820e3fc7c29ab5f179778308c75a2f47';
const url = 'https://github.com/simple-statistics/simple-statistics';
const upstreamPath = /^test\/[a-z0-9_-]+\.test\.js$/;
const sourcePath = /^src\/[a-z0-9_]+\.js$/;
const support = 'generated/harmonic-investigation.test.js';
const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const gitBlob = (bytes: Buffer) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
type Report = Awaited<ReturnType<typeof runLocalTesting>> & { counts: { failed?: number } | null };
type Result = { phase: 'initial' | 'investigate'; suite: string; counts: { tests: number; passed: number; failed: number; skipped: number };
  status: 'pass' | 'assertion-failed' | 'inconclusive'; files: string[]; suspects: { file: string; key: string }[]; confirmed: string[] };

function inventory() {
  plain(statisticsRoot, true);
  plain(join(statisticsRoot, '.git'), true);
  plain(join(statisticsRoot, 'src'), true);
  plain(join(statisticsRoot, 'test'), true);
  const git = (args: string[]) => execFileSync('git', ['-C', statisticsRoot, ...args], { encoding: 'utf8', timeout: 10_000 });
  if (git(['rev-parse', 'HEAD']).trim() !== revision) throw new Error('Incorrect upstream revision');
  const files: Record<string, Buffer> = {};
  for (const row of git(['ls-tree', '-rz', revision, '--', 'index.js', 'LICENSE', 'src', 'test']).split('\0')) {
    const match = /^100644 blob ([a-f0-9]{40})\t([^\n]+)$/.exec(row);
    if (!match) continue;
    const [, hash, name] = match;
    if (!upstreamPath.test(name) && !sourcePath.test(name) && !['index.js', 'LICENSE'].includes(name)) continue;
    const path = join(statisticsRoot, name);
    plain(path, false);
    const bytes = readFileSync(path);
    const canonical = Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'));
    const content = gitBlob(bytes) === hash ? bytes : canonical;
    if (gitBlob(content) !== hash) throw new Error('Pinned upstream inventory changed');
    files[name] = content;
  }
  if (!files['index.js'] || !files.LICENSE || !Object.keys(files).some(name => upstreamPath.test(name))) throw new Error('Incomplete pinned inventory');
  return files;
}

export function partition<T>(entries: T[], size: number): T[][] {
  if (!Number.isSafeInteger(size) || size < 1) throw new Error('Invalid batch size');
  return Array.from({ length: Math.ceil(entries.length / size) }, (_, i) => entries.slice(i * size, (i + 1) * size));
}

function findings(report: Report, files: string[]) {
  return report.failures.flatMap(failure => {
    const file = failure.file?.replaceAll('\\', '/');
    if (failure.category !== 'functional-assertion' || !file || !files.includes(file)) return [];
    return [{ file, key: sha(JSON.stringify([revision, file, failure.test, failure.line])) }];
  });
}

export async function runExpandedAudit(directory: string) {
  const files = inventory();
  const generated = generatedContracts();
  const discovered = Object.keys(files).filter(name => upstreamPath.test(name)).sort();
  const excluded = discovered.filter(name => /\bfrom ['"]random-js['"]/.test(files[name].toString('utf8')));
  const upstream = discovered.filter(name => !excluded.includes(name));
  const selected = [...partition(upstream, 16), ...partition(Object.keys(generated).sort(), 8)];
  const base = { 'package.json': '{"type":"module"}\n', ...Object.fromEntries(Object.entries(files).filter(([name]) => !upstreamPath.test(name))) };
  const inventoryDigest = sha(JSON.stringify(Object.entries(files).map(([name, contents]) => [name, sha(contents)])));
  const plans = selected.map((tests, index) => ({ tests, suite: `${index < Math.ceil(upstream.length / 16) ? 'upstream' : 'generated'}-${index + 1}`,
    ref: sha(JSON.stringify({ revision, inventoryDigest, node: process.version, tests: tests.map(name => [name, generated[name] ?? sha(files[name])]),
      investigationVersion: 1, harmonicInvestigation })) }));
  mkdirSync(directory, { recursive: true });
  plain(directory, true);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())));
  await coordinateCampaign({ directory, durationMs: 15 * 60_000, allowedFollowUps: ['investigate'],
    targets: plans.map(({ ref }) => ({ url, ref })),
    run: async ({ ref }, id, phase) => {
      const plan = plans.find(item => item.ref === ref);
      if (!plan || (phase !== 'initial' && phase !== 'investigate')) return { outcome: 'blocked', reason: 'invalid-audit-stage' };
      const output = join(directory, `${plan.suite}-${phase}.json`);
      const prior = phase === 'investigate' ? readJson<Result>(join(directory, `${plan.suite}-initial.json`)) : undefined;
      const suspects = prior?.suspects ?? [];
      const focused = prior ? plan.tests.filter(file => suspects.some(item => item.file === file)) : plan.tests;
      const tests = focused.includes('generated/harmonic-tiny.test.js') && prior ? [...focused, support].sort() : focused;
      if (!tests.length) return { outcome: 'blocked', reason: 'invalid-audit-follow-up' };
      const staged = { ...base, ...Object.fromEntries(tests.map(name => [name, name === support ? harmonicInvestigation : generated[name] ?? files[name]])) };
      const fixture = stageFixture(join(directory, id), staged);
      const reportPath = join(directory, `${id}.json`);
      const child = spawnSync(process.execPath, [join(import.meta.dirname, 'local-testing.js'), fixture, reportPath, '--files', ...tests],
        { env, stdio: 'ignore', timeout: 90_000, windowsHide: true });
      checkFixture(fixture, Object.fromEntries(Object.entries(staged).map(([name, contents]) => [name, sha(contents)])));
      if (child.error || ![0, 1].includes(child.status ?? -1) || !isFile(reportPath)) return { outcome: 'blocked', reason: 'audit-runner-error' };
      const report = readJson<Report>(reportPath);
      const count = report.counts;
      const observed = findings(report, tests);
      const status = !count || count.tests < 1 || report.omega.at(-1)?.phase !== 'finished' ||
        JSON.stringify(report.files) !== JSON.stringify(tests) || !!count.cancelled || !!count.todo ||
        report.failures.length !== observed.length || (report.status !== 'passed' && report.status !== 'failed') ? 'inconclusive'
        : observed.length ? 'assertion-failed' : report.status === 'passed' ? 'pass' : 'inconclusive';
      const result: Result = { suite: plan.suite, phase, status, files: tests, counts: { tests: count?.tests ?? 0,
        passed: count?.passed ?? 0, failed: count?.failed ?? 0, skipped: count?.skipped ?? 0 }, suspects: observed,
        confirmed: prior && status === 'assertion-failed' ? suspects.filter(item => observed.some(next => item.key === next.key)).map(item => item.key) : [] };
      saveJson(output, result);
      return status === 'inconclusive' ? { outcome: 'blocked', reason: 'audit-inconclusive' } :
        { outcome: 'complete', reason: status, followUps: phase === 'initial' && observed.length ? ['investigate'] : [] };
    },
  });
  const projection = expandedProgress(directory);
  return { ...projection, inventoryDigest, upstreamFiles: upstream.length, excludedUpstreamFiles: excluded, generatedContracts: Object.keys(generated).length, node: process.version };
}

export function expandedProgress(directory: string) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || !isFile(join(directory, 'campaign.sqlite'))) return null;
  const ledger = campaignStatus(directory);
  const knownFiles = new Set([...Object.keys(generatedContracts()), support]);
  const results = Array.from({ length: 32 }, (_, i) => [`upstream-${i+1}`, `generated-${i+1}`]).flat().flatMap(suite =>
    (['initial', 'investigate'] as const).flatMap(phase => {
      const file = join(directory, `${suite}-${phase}.json`);
      if (!isFile(file)) return [];
      const item = readJson<Result>(file);
      const count = (x: number) => Number.isSafeInteger(x) && x >= 0 ? x : 0;
      return [{ suite, phase, status: ['pass', 'assertion-failed', 'inconclusive'].find(x => x === item.status) ?? 'inconclusive',
        files: item.files.filter(x => upstreamPath.test(x) || knownFiles.has(x)), tests: count(item.counts.tests), passed: count(item.counts.passed),
        failed: count(item.counts.failed), skipped: count(item.counts.skipped),
        confirmed: item.confirmed.filter(key => /^[a-f0-9]{64}$/.test(key)) }];
    }));
  return { revision, mode: 'local-testing-only', startedAt: new Date(Number(ledger.campaign.start_at)).toISOString(),
    finishedAt: ledger.campaign.ended_at == null ? null : new Date(Number(ledger.campaign.ended_at)).toISOString(),
    termination: ['exhausted', 'deadline', 'dispatch-closed'].find(x => x === ledger.termination) ?? null,
    progress: ledger.counts, timing: ledger.timing, handoffs: ledger.activity.filter(event => event.event === 'handoff').length,
    confirmed: new Set(results.flatMap(item => item.confirmed)).size, results };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--local-only') throw new Error('Use --local-only for the expanded audit');
  const result = await runExpandedAudit(join(repository, 'data', expandedAuditId));
  const runs = join(repository, 'runs');
  mkdirSync(runs, { recursive: true });
  plain(runs, true);
  saveJson(join(runs, `${expandedAuditId}.json`), result);
  console.log(JSON.stringify(result));
}
