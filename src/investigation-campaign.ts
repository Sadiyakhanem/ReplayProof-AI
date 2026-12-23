import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { campaignStatus, coordinateCampaign } from './campaign.js';
import { checkFixture, plain, repository, stageFixture } from './local-campaign-cases.js';
import { readJson, saveJson, sha } from './local-campaign-quality.js';
import { generateTest, hypotheses, pinnedSources, type Hypothesis } from './investigation-scope.js';
import type { runLocalTesting } from './local-testing.js';

export const investigationId = 'm8-investigations-v1';
const stages = ['initial', 'generate', 'execute', 'investigate', 'follow-up', 'disposition'] as const;
type Stage = typeof stages[number];
type Report = Awaited<ReturnType<typeof runLocalTesting>> & { counts: { failed?: number } | null };
type Verdict = 'pass' | 'assertion-failed' | 'inconclusive';
const decisions = ['reviewed-contract-found', 'fixture-and-reference-generated', 'pass', 'assertion-failed', 'inconclusive',
  'independent-probe-selected', 'known-repair-no-repeat', 'new-repair-scope-required', 'not-reproduced'];
const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const digestFiles = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, value]) => [name, sha(value)]));
const phases = ['discovery', 'test-generation', 'execution', 'investigation', 'follow-up-verification', 'repair-eligibility'];

export function classifyProbe(report: Report, name: string): Verdict {
  if (report.restrictTestProcess !== true || report.omega.at(-1)?.phase !== 'finished' ||
      report.files.length !== 1 || report.files[0] !== 'contract.test.js' || report.counts?.tests !== 1 || report.omittedFailures) return 'inconclusive';
  if (report.status === 'passed' && report.counts.passed === 1 && !report.failures.length) return 'pass';
  if (report.status === 'failed' && report.failures.length === 1 && report.failures[0].category === 'functional-assertion' &&
      report.failures[0].test === name) return 'assertion-failed';
  return 'inconclusive';
}

export async function runInvestigations(data: string, directory: string) {
  mkdirSync(directory, { recursive: true });
  plain(directory, true);
  const scoped = hypotheses.map(task => ({ task, ref: sha(JSON.stringify({ task, node: process.version, policy: 'local-v1-restricted',
    tests: [generateTest(task), generateTest(task, true)] })) }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(name.toUpperCase()))), TZ: 'UTC' };
  const path = (task: Hypothesis, stage: Stage) => join(directory, `${task.id}-${stage}.json`);
  const fixture = (task: Hypothesis, follow: boolean) => ({ 'package.json': '{"type":"module"}\n',
    ...pinnedSources(data, task), 'contract.test.js': generateTest(task, follow) });
  await coordinateCampaign({ directory, durationMs: 15 * 60_000, allowedFollowUps: [...stages.slice(1)],
    targets: scoped.map(({ task, ref }) => ({ url: task.url, ref })),
    run: async ({ ref }, id, name) => {
      const record = scoped.find(item => item.ref === ref);
      const stage = stages.find(stage => stage === name);
      if (!record || !stage) return { outcome: 'blocked', reason: 'invalid-investigation-stage' };
      const { task } = record;
      const output = path(task, stage);
      const agent = phases[stages.indexOf(stage)];
      const startedAt = new Date().toISOString();
      const tick = performance.now();
      function decide(decision: string, next?: Stage, evidence: object = {}) {
        const result = { outcome: decision === 'inconclusive' ? 'blocked' : 'complete', reason: decision,
          followUps: next ? [next] : [] } as const;
        saveJson(output, { id, ref, stage, agent, engine: 'reviewed-local-rules',
          startedAt, at: new Date().toISOString(), durationMs: performance.now() - tick, decision, result, ...evidence });
        return result;
      }
      if (isFile(output)) {
        const saved = readJson<{ id: string; ref: string; result: ReturnType<typeof decide> }>(output);
        if (saved.id !== id || saved.ref !== ref) return { outcome: 'blocked', reason: 'evidence-mismatch' };
        return saved.result;
      }
      if (stage === 'initial') {
        const sources = pinnedSources(data, task);
        if (!new RegExp(`\\b${task.symbol}\\s*\\(`).test(sources[task.file])) return decide('inconclusive');
        return decide('reviewed-contract-found', 'generate', { oracle: task.oracle, revision: task.revision, source: task.file, symbol: task.symbol });
      }
      if (stage === 'generate' || stage === 'investigate') {
        const follow = stage === 'investigate';
        const files = fixture(task, follow);
        stageFixture(join(directory, `${task.id}-${follow ? 'follow-up' : 'baseline'}`), files);
        return decide(follow ? 'independent-probe-selected' : 'fixture-and-reference-generated', follow ? 'follow-up' : 'execute',
          { files: digestFiles(files), ...(follow ? { basis: 'baseline-assertion; alternative inputs and controls', original: path(task, 'execute').split(/[\\/]/).at(-1) } : {}) });
      }
      if (stage === 'disposition') {
        const follow = readJson<{ decision: Verdict }>(path(task, 'follow-up'));
        if (follow.decision !== 'assertion-failed') return decide('not-reproduced');
        // This authorization is local only. Existing M5 live repair and quality adapters are not invoked here.
        return decide('knownRepair' in task ? 'known-repair-no-repeat' : 'new-repair-scope-required', undefined,
          { externalRequests: 0, ...( 'knownRepair' in task ? { existingCase: task.knownRepair } : {}) });
      }
      const follow = stage === 'follow-up';
      const files = fixture(task, follow);
      const root = join(directory, `${task.id}-${follow ? 'follow-up' : 'baseline'}`);
      const manifest = digestFiles(files);
      const generation = readJson<{ files: Record<string, string> }>(path(task, follow ? 'investigate' : 'generate'));
      if (JSON.stringify(generation.files) !== JSON.stringify(manifest)) return decide('inconclusive');
      checkFixture(root, manifest);
      const reportPath = join(directory, `${id}.omega.json`);
      const child = spawnSync(process.execPath, [join(import.meta.dirname, 'local-testing.js'), root, reportPath,
        '--restricted-files', 'contract.test.js'], { cwd: root, env, stdio: 'ignore', timeout: 45_000, windowsHide: true });
      checkFixture(root, manifest);
      if (child.error || ![0, 1].includes(child.status ?? -1) || !isFile(reportPath)) return decide('inconclusive');
      const report = readJson<Report>(reportPath);
      const verdict = classifyProbe(report, `${task.id}${follow ? '-follow-up' : ''}`);
      return decide(verdict, verdict === 'inconclusive' ? undefined : follow ? 'disposition' : verdict === 'assertion-failed' ? 'investigate' : undefined,
        { reportSha256: sha(readFileSync(reportPath)), omegaRunId: report.runId });
    },
  });
  return investigationProgress(directory);
}

export function investigationProgress(directory: string) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || !isFile(join(directory, 'campaign.sqlite'))) return null;
  const ledger = campaignStatus(directory);
  const records = hypotheses.flatMap(task => stages.flatMap((stage, index) => {
    const file = join(directory, `${task.id}-${stage}.json`);
    if (!isFile(file)) return [];
    const record = readJson<{ decision: string; at: string; durationMs: number }>(file);
    const decision = decisions.find(value => value === record.decision);
    if (!decision || !Number.isFinite(Date.parse(record.at)) || !Number.isFinite(record.durationMs) || record.durationMs < 0) return [];
    return [{ hypothesis: task.id, revision: task.revision, repository: task.url, stage, agent: phases[index], decision,
      at: new Date(record.at).toISOString(), durationMs: Math.round(record.durationMs) }];
  }));
  return { mode: 'reviewed-local-rules', termination: ['exhausted', 'deadline', 'dispatch-closed'].find(state => state === ledger.termination) ?? null,
    timing: ledger.timing, progress: ledger.counts, handoffs: ledger.activity.filter(event => event.event === 'handoff').length,
    modelRequests: 0, sonarRequests: 0, records };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--local-only') throw new Error('Use --local-only');
  const data = join(repository, 'data');
  plain(data, true);
  const result = await runInvestigations(data, join(data, investigationId));
  const runs = join(repository, 'runs');
  mkdirSync(runs, { recursive: true });
  plain(runs, true);
  saveJson(join(runs, `${investigationId}.json`), result);
  if (!result || result.progress.blocked) process.exitCode = 1;
  console.log(JSON.stringify({ termination: result?.termination, timing: result?.timing, progress: result?.progress, handoffs: result?.handoffs }));
}
