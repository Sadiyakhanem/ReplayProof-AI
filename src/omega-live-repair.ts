import { join } from 'node:path';
import { runLocalCampaign } from './local-campaign.js';
import { checkFixture, plain, stageFixture, type LocalCase } from './local-campaign-cases.js';
import { permitsNumericExpression } from './local-expression-scope.js';
import { independentExpectation, permitsProbe } from './omega-campaign-plan.js';
import type { Observation, Probe, Subject } from './omega-live-probe.js';
import type { SonarConfig } from './sonar.js';
import { fileSha, organization, project, readJson, sha } from './local-campaign-quality.js';
import { sonarConfig } from './sonar.js';

export const repairBudgetMs = 18 * 60_000;
export function requireOmegaRepairConfig(): SonarConfig {
  const config = sonarConfig(process.env);
  if (config?.organization !== organization || config.project !== project) throw new Error('Authorized SonarQube scratch upload is unavailable');
  return config;
}

type Evidence = { probe: Probe; observation: Observation; stage: string };

/** Build independent acceptance tests and a single-expression policy, never a model-written harness or expected patch. */
export function clampRepairScope(subject: Subject, files: Record<string, string>, history: Evidence[]): LocalCase {
  const original = files[subject.file];
  const license = files.LICENSE;
  const matches = [...(original ?? '').matchAll(/return (Math\.(?:min|max)\(value, bound1\));/g)];
  const [match] = matches;
  if (subject.symbol !== 'clamp' || !license || matches.length !== 1 || !match ||
      history.length !== 2 || new Set(history.map(({ probe }) => JSON.stringify(probe.args))).size !== 2) {
    throw new Error('Pinned repair policy does not match');
  }
  const expression = match[1];
  const start = match.index + 'return '.length;
  const tests = history.map(({ probe, observation }, i) => {
    if (!permitsProbe('clamp-upper-only', probe) || independentExpectation('clamp-upper-only', probe) !== 'correct' ||
        observation.verdict !== 'assertion-failed' || !observation.reportDigest || observation.actual == null ||
        observation.expected !== String(probe.expected)) throw new Error('Unauthorized regression evidence');
    const name = `upper bound regression ${i + 1}`;
    return { name, args: probe.args, expected: observation.expected, actual: observation.actual };
  });
  const testFile = 'contract.test.js';
  const fixtures = { [subject.file]: original, LICENSE: license, ...(files.NOTICE ? { NOTICE: files.NOTICE } : {}), 'package.json': '{"type":"module","private":true}\n', [testFile]:
    `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { clamp } from './${subject.file}';\n` +
    `test('unchanged controls for both overloads', () => { assert.equal(clamp(-3, -3), -3); assert.equal(clamp(0, 1, 2), 1); assert.equal(clamp(3, 1, 2), 2); assert.equal(clamp(1.5, 1, 2), 1.5); });\n` +
    tests.map(({ name, args }) => `test('${name}', () => { const [value, upper] = ${JSON.stringify(args)}; assert.equal(clamp(value, upper), value > upper ? upper : value); });\n`).join('') };
  const manifest = Object.fromEntries(Object.entries(fixtures).map(([file, content]) => [file, sha(content)]));
  return { source: subject.file, original, revision: subject.revision, manifest, license,
    tests: [testFile], total: tests.length + 1, failures: tests.map(({ name, expected, actual }) => [name, expected, actual]),
    prepareBaseline: directory => stageFixture(join(directory, 'baseline-fixture'), fixtures),
    accepts: proposed => proposed !== original && permitsNumericExpression(original, proposed, {
      start, end: start + expression.length, inputs: ['value', 'bound1'], comparisons: true,
    }), boundaries: `Change only the return expression ${expression} in the upper-only overload. A primitive arithmetic or comparison conditional using only value and bound1 is allowed. No calls, member access, assignment, comments, or other edits.` };
}

export async function preauthorizedOmegaRepair(directory: string, subject: Subject, files: Record<string, string>, history: Evidence[],
  config: SonarConfig, services: Pick<Parameters<typeof runLocalCampaign>[0], 'propose' | 'quality'> = {}) {
  const receiptPath = join(directory, 'repair-handoff.json');
  plain(receiptPath, false);
  const receipt = readJson<{ disposition: string; sourceDigest: string; revision: string; file: string;
    reports: { stage: string; digest: string }[] }>(receiptPath);
  if (receipt.disposition !== 'preauthorized' || receipt.revision !== subject.revision || receipt.file !== subject.file ||
      receipt.sourceDigest !== sha(files[subject.file]) || receipt.reports.length !== 2) throw new Error('Preauthorized receipt mismatch');
  for (const [i, stage] of ['probe-1', 'probe-2'].entries()) {
    const file = join(directory, stage, 'result.json');
    plain(join(directory, stage), true);
    plain(file, false);
    if (receipt.reports[i].stage !== stage || history[i]?.stage !== stage || receipt.reports[i].digest !== history[i].observation.reportDigest ||
        receipt.reports[i].digest !== fileSha(file)) throw new Error('Preauthorized report changed');
  }
  const scope = clampRepairScope(subject, files, history);
  return runLocalCampaign({ directory: join(directory, 'scoped-repair'), config, ...services, reviewedScope: {
    binding: sha(JSON.stringify(['clamp-upper-v1', fileSha(receiptPath), scope.manifest])), scope, durationMs: repairBudgetMs - 2_000,
    stageBudget: { initial: 61_000, repair: 152_000, verify: 61_000, coverage: 31_000, quality: 710_000 },
  } });
}

export type OmegaRepairAuthorization = {
  // Exact receipt digest approved by a trusted operator after reviewing the contract, reports and source-sharing rights.
  handoffDigest: string;
  scope: LocalCase;
};

/** Explicitly authorized continuation, never called by the model or by the unattended investigation CLI. */
export async function continueOmegaRepair(directory: string, authorization: OmegaRepairAuthorization) {
  plain(directory, true);
  const handoff = join(directory, 'repair-handoff.json');
  plain(handoff, false);
  if (fileSha(handoff) !== authorization.handoffDigest) throw new Error('Omega repair handoff not authorized');
  const receipt = readJson<{ disposition: string; candidate: string; revision: string; file: string;
    sourceDigest: string; reports: { stage: string; digest: string }[] }>(handoff);
  const { scope } = authorization;
  if (receipt.disposition !== 'new-repair-scope-required' || !/^[a-f0-9]{64}$/.test(receipt.candidate) ||
      !/^[a-f0-9]{40}$/.test(receipt.revision) || receipt.revision !== scope.revision || receipt.file !== scope.source ||
      receipt.sourceDigest !== sha(scope.original) || scope.manifest[scope.source] !== receipt.sourceDigest ||
      !scope.tests.length || !scope.failures.length || scope.total <= scope.failures.length || !scope.license ||
      receipt.reports.length !== 2 || receipt.reports[0].stage === receipt.reports[1].stage) throw new Error('Omega repair scope mismatch');
  for (const { stage, digest } of receipt.reports) {
    if (!/^probe-[1-4]$/.test(stage)) throw new Error('Invalid Omega evidence location');
    plain(join(directory, stage), true);
    const file = join(directory, stage, 'result.json');
    plain(file, false);
    if (fileSha(file) !== digest) throw new Error('Omega repair evidence changed');
  }
  const config = sonarConfig(process.env);
  if (config?.organization !== organization || config.project !== project) throw new Error('Authorized SonarQube scratch upload is unavailable');
  return runLocalCampaign({ directory: join(directory, 'scoped-repair'), config, reviewedScope: {
    binding: authorization.handoffDigest, scope: { ...scope, prepareBaseline: work => {
      const root = scope.prepareBaseline(work);
      checkFixture(root, scope.manifest);
      return root;
    } },
  } });
}
