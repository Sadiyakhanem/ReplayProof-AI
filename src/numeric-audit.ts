import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { campaignStatus, coordinateCampaign } from './campaign.js';
import { plain, repository, stageFixture, statisticsRoot } from './local-campaign-cases.js';
import { readJson, saveJson, sha } from './local-campaign-quality.js';
import type { runLocalTesting } from './local-testing.js';

type Report = Awaited<ReturnType<typeof runLocalTesting>> & { counts: { failed?: number } | null };
const revision = 'a9ec6767820e3fc7c29ab5f179778308c75a2f47';
export const auditId = 'm8-numerical-v1';
const pins = {
  mean: '4e97c82d8904d5e36a9bcba31eae1feb71a0b561b7ef57583120aa9bdb422baf',
  sum: 'f0391f6eaafe37d12838bcf2270b2965bad0dca37f1c48a4b22be6ee994d0c31',
  median: 'fd6fe893ec2c55a46143828f6c4f715ba2db8c8640a003a3b306138c5cbf1142',
  quantile: '4faed621a716705f5c3159bc17f2d83570d5a64e81d331d7d6a1d3e683553513',
  quantile_sorted: 'c4650a46a2c1a721e70d799bb2907969a1479579b51c0e18d3630cb65707f10d',
  quickselect: '64902798e69389ca532e2fa99f6fdce4c8be33481e1ac972b2012e8e326b8ddc',
  variance: '9be8753e9986942635de5bb9ccb7b0367a9414d2cf656a53e6467d96c10d5cbb',
  sum_nth_power_deviations: '8d3be8162425966d7877704e73e6b68482f5af8126d5d777ad3b1a986ff15788',
  standard_deviation: 'de85cd2f720b3d7a4c53bbd82bd7d8df120587d64c2a5d1143862e9b19d72c71',
};
const cases = [
  ['sum', 'sum identity and cancellation', 'assert.equal(f([]), 0); assert.equal(f([1e16, 1, -1e16]), 1);',
    'exact integer sum', 'assert.equal(f(xs), Number(xs.reduce((a,b) => a + BigInt(b), 0n)));'],
  ['mean', 'mean singleton and constant input', 'assert.equal(f([17]), 17); assert.equal(f([-3,-3]), -3);',
    'mean translation and bounds', 'const m = f(xs); near(f(xs.map(x => x + 13)), m + 13); assert(m >= Math.min(...xs) && m <= Math.max(...xs));'],
  ['median', 'median odd and even with ties', 'assert.equal(f([7, 3, 3]), 3); assert.equal(f([7, 1]), 4);',
    'median sorted oracle and nonmutation', 'const sorted = [...xs].sort((a,b) => a-b); const n = xs.length; const expected = (sorted[Math.floor((n-1)/2)] + sorted[Math.ceil((n-1)/2)]) / 2; assert.equal(f(xs), expected); assert.equal(f([...xs].reverse()), expected);'],
  ['quantile', 'quantile endpoints and probability bounds', 'assert.deepEqual(f([8, 2, 5], [0, 1]), [2, 8]); assert.throws(() => f([1], -0.1)); assert.throws(() => f([1], 1.1));',
    'quantile interpolation and nonmutation', 'const sorted = [...xs].sort((a,b) => a-b); const p = [0, 0.125, 0.5, 0.875, 1]; const observed = f(xs, p); for (const [i, q] of p.entries()) { const k = (xs.length-1)*q; const j = Math.floor(k); near(observed[i], sorted[j]*(1-(k-j)) + sorted[Math.ceil(k)]*(k-j)); }'],
  ['variance', 'variance singleton and constant input', 'assert.equal(f([1]), 0); assert.equal(f([2,2,2]), 0);',
    'population variance exact-moment oracle', 'const n = BigInt(xs.length); const s = xs.reduce((a,b) => a + BigInt(b), 0n); const ss = xs.reduce((a,b) => a + BigInt(b)**2n, 0n); near(f(xs), Number(n*ss-s*s)/Number(n*n));'],
  ['standard_deviation', 'standard deviation singleton and known pair', 'assert.equal(f([1]), 0); assert.equal(f([1,5]), 2);',
    'standard deviation positive scaling', 'const sd = f(xs); assert(sd >= 0); near(f(xs.map(x => 4*x)), 4*sd);'],
] as const;

function testSource(entry: typeof cases[number], property: boolean) {
  const [module, boundaryName, boundary, propertyName, check] = entry;
  const body = property ? `let seed = 5289;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let i = 0; i < 128; i++) {
      const xs = Array.from({ length: (next() >>> 16) % 24 + 1 }, () => ((next() >>> 16) % 201) - 100);
      const before = [...xs]; ${check} assert.deepEqual(xs, before);
    }` : boundary;
  return `import assert from 'node:assert/strict';
import test from 'node:test';
import f from './src/${module}.js';
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)));
test(${JSON.stringify(property ? propertyName : boundaryName)}, () => { ${body} });
`;
}

export async function runNumericAudit(directory: string) {
  plain(statisticsRoot, true);
  plain(join(statisticsRoot, 'src'), true);
  const sourceFiles = Object.fromEntries(Object.entries(pins).map(([name, hash]) => {
    const filename = `src/${name}.js`;
    const input = join(statisticsRoot, filename);
    plain(input, false);
    const bytes = readFileSync(input);
    if (sha(bytes) !== hash) throw new Error('Pinned numerical source changed');
    return [filename, bytes];
  }));
  const entries = cases.map(entry => ({ entry, ref: sha(JSON.stringify({ revision, pins,
    boundary: testSource(entry, false), property: testSource(entry, true) })) }));
  await coordinateCampaign({ directory, durationMs: 15 * 60_000, allowedFollowUps: ['property'],
    targets: entries.map(({ ref }) => ({ url: 'https://github.com/simple-statistics/simple-statistics', ref })),
    run: async ({ ref }, id, task) => {
      const item = entries.find(entry => entry.ref === ref);
      if (!item || !['initial', 'property'].includes(task)) return { outcome: 'blocked', reason: 'unknown-contract' };
      const property = task === 'property';
      const [module, boundaryName, , propertyName] = item.entry;
      const reportPath = join(directory, `${id}.json`);
      const stage = stageFixture(join(directory, id), { ...sourceFiles, 'package.json': '{"type":"module"}\n',
        'numerical.test.js': testSource(item.entry, property) });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())));
      const child = spawnSync(process.execPath, [join(import.meta.dirname, 'local-testing.js'), stage, reportPath],
        { env, stdio: 'ignore', timeout: 40_000 });
      if (child.error || (child.status !== 0 && child.status !== 1)) return { outcome: 'blocked', reason: 'test-runner-error' };
      const report = readJson<Report>(reportPath);
      const contract = property ? propertyName : boundaryName;
      const verdict = report.counts?.tests !== 1 || report.omega.at(-1)?.phase !== 'finished' ? 'inconclusive'
        : report.status === 'passed' && report.counts.passed === 1 ? 'pass'
        : report.status === 'failed' && report.failures.length === 1 && report.failures[0].category === 'functional-assertion' &&
          report.failures[0].test === contract ? 'assertion-failed' : 'inconclusive';
      saveJson(join(directory, `${id}-summary.json`), { at: new Date().toISOString(), module, contract, verdict,
        ...(verdict === 'assertion-failed' ? { finding: sha(`${revision}:${module}:${contract}`) } : {}) });
      return verdict === 'inconclusive' ? { outcome: 'blocked', reason: verdict }
        : { outcome: 'complete', reason: verdict, followUps: property ? [] : ['property'] };
    },
  });
  return numericProgress(directory);
}

export function numericProgress(directory: string) {
  const ledgerPath = join(directory, 'campaign.sqlite');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(ledgerPath, { throwIfNoEntry: false })?.isFile()) return null;
  const status = campaignStatus(directory);
  const contracts = new Set(cases.flatMap(entry => [entry[1], entry[3]] as string[]));
  const results = status.targets.flatMap(target => {
    const file = join(directory, `${target.id}-summary.json`);
    if (!/^[a-f0-9-]{36}$/.test(target.id) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    const item = readJson<{ at: string; module: string; contract: string; verdict: string; finding?: string }>(file);
    if (!cases.some(entry => entry[0] === item.module) || !contracts.has(item.contract) ||
      !['pass', 'assertion-failed', 'inconclusive'].includes(item.verdict) || !Number.isFinite(Date.parse(item.at))) return [];
    return [{ at: new Date(item.at).toISOString(), module: item.module, contract: item.contract, verdict: item.verdict,
      finding: item.verdict === 'assertion-failed' ? sha(`${revision}:${item.module}:${item.contract}`) : null }];
  });
  const termination = ['exhausted', 'deadline', 'dispatch-closed'].find(value => value === status.termination) ?? null;
  return { revision, mode: 'local-testing-only', termination, progress: status.counts, timing: status.timing,
    startedAt: new Date(Number(status.campaign.start_at)).toISOString(),
    finishedAt: status.campaign.ended_at == null ? null : new Date(Number(status.campaign.ended_at)).toISOString(),
    handoffs: status.activity.filter(item => item.event === 'handoff').length,
    completedChecks: results.filter(item => item.verdict !== 'inconclusive').length,
    findings: new Set(results.flatMap(item => item.finding ? [item.finding] : [])).size, acceptedRepairs: 0, rejectedRepairs: 0, results };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv.slice(2).join(' ') !== '--local-only') throw new Error('Use --local-only for the authorized numerical batch');
  const output = await runNumericAudit(join(repository, 'data', auditId));
  const directory = join(repository, 'runs');
  mkdirSync(directory, { recursive: true });
  plain(directory, true);
  saveJson(join(directory, `${auditId}.json`), output);
  console.log(JSON.stringify(output));
}
