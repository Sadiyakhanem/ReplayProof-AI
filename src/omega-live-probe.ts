import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyProbe } from './investigation-campaign.js';
import { hypotheses, pinnedSources } from './investigation-scope.js';
import { checkFixture, stageFixture } from './local-campaign-cases.js';
import { readJson, sha } from './local-campaign-quality.js';
import type { runLocalTesting } from './local-testing.js';
import { assertShareable } from './repair-agent.js';
import { mathematicalSubjects, type MathReference } from './omega-math-contracts.js';
import { toolkitTarget } from './toolkit-functional-contracts.js';
import { isToolkitSubject, toolkitExpected, toolkitLiveSubjects } from './omega-toolkit-contracts.js';

export const subjects = hypotheses.filter(item => item.symbol === 'sum' || item.symbol === 'clamp' || item.symbol === 'chunk');
export type Subject = typeof subjects[number] | typeof mathematicalSubjects[number] | typeof toolkitLiveSubjects[number];
export const campaignSubjects: readonly Subject[] = [...subjects, ...mathematicalSubjects.filter(item => item.symbol !== 'sum'), ...toolkitLiveSubjects];
type Value = number | number[] | number[][];
export type Probe = { action: 'probe'; subject: string; property: string; rationale: string; args: Value[];
  check: 'equals' | 'throws' | 'preserves-input'; expected?: Value };
export type Observation = { verdict: ReturnType<typeof classifyProbe>; expected?: string | null; actual?: string | null;
  reportDigest?: string };
export const loadSources = pinnedSources;
export function loadCampaignSources(data: string, subject: Subject, scope?: string, clampRepair = false) {
  if ((scope === 'es-toolkit' || scope === 'es-toolkit-expanded') && subject.url === toolkitTarget.url && subject.revision === toolkitTarget.revision) {
    return pinnedSources(data, { ...subject, closure: [subject.file, 'LICENSE', 'NOTICE'] });
  }
  return loadSources(data, subject, clampRepair && subject.symbol === 'clamp');
}
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0);
const list = (v: unknown): v is number[] => Array.isArray(v) && v.length <= 32 && v.every(number);
const matrix = (v: unknown): v is number[][] => Array.isArray(v) && v.length <= 32 && v.every(list) && v.flat().length <= 32;

export function parseProbe(value: unknown): Probe | null {
  if (!value || typeof value !== 'object') return null;
  const { action, subject, property, rationale, args, check, expected } = value as Record<string, unknown>;
  if (action !== 'probe' || typeof subject !== 'string' || typeof property !== 'string' ||
      !/^[a-z][a-z0-9-]{2,63}$/.test(property) || typeof rationale !== 'string' || !rationale.trim() || rationale.length > 480 ||
      !Array.isArray(args)) return null;
  try { assertShareable(rationale); } catch { return null; }
  const [a, b, c] = args;
  if (subject === 'clamp' && (args.length === 2 || args.length === 3) && args.every(number) &&
      (c === undefined || b <= c) && check === 'equals' && number(expected)) return { action, subject, property, rationale, args, check, expected };
  if (mathematicalSubjects.some(item => item.symbol === subject) && args.length === 1 && list(a) && check === 'equals' && number(expected)) {
    return { action, subject, property, rationale, args, check, expected };
  }
  if (isToolkitSubject(subject) && check === 'equals' && toolkitExpected(subject, args) !== undefined &&
      (subject === 'partition' ? matrix(expected) : list(expected))) {
    return { action, subject, property, rationale, args, check, expected: expected as Value };
  }
  if (subject === 'chunk' && args.length === 2 && list(a) && number(b)) {
    const validSize = Number.isInteger(b) && b > 0;
    if (validSize && check === 'equals' && matrix(expected)) return { action, subject, property, rationale, args, check, expected };
    if (expected === undefined && (validSize ? check === 'preserves-input' : check === 'throws')) {
      return { action, subject, property, rationale, args, check: validSize ? 'preserves-input' : 'throws' };
    }
  }
  return null;
}

export function probeAssertion(subject: Subject, probe: Probe, reference?: MathReference) {
  return reference ? `const expected = ${reference.expected}; const tolerance = ${reference.tolerance};
    const verify = actual => { if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) assert.equal(actual, expected); };
    const [values] = args;
    verify(f([...values]));${reference.reverse ? ' verify(f([...values].reverse()));' : ''}` : probe.check === 'throws' ? 'assert.throws(() => f(...args), Error);' : probe.check === 'preserves-input'
    ? 'const before = structuredClone(args); f(...args); assert.deepEqual(args, before);'
    : `assert.deepEqual(${subject.symbol === 'partition' ? 'f(args[0], value => value < args[1])' : 'f(...args)'}, ${JSON.stringify(probe.expected)});`;
}

export function probeTest(subject: Subject, probe: Probe, reference?: MathReference) {
  const statement = probeAssertion(subject, probe, reference);
  return `import assert from 'node:assert/strict';\nimport test from 'node:test';\n` +
    `import ${subject.kind === 'named' ? `{ ${subject.symbol} as f }` : 'f'} from './${subject.file}';\n` +
    `test('live-contract', () => { const args = ${JSON.stringify(probe.args)}; ${statement} });\n`;
}

export function runProbe(directory: string, subject: Subject, sources: Record<string, string>, probe: Probe, timeout: number, reference?: MathReference): Observation {
  const files = { ...sources, 'package.json': '{"type":"module","private":true}\n', 'contract.test.js': probeTest(subject, probe, reference) };
  const root = stageFixture(join(directory, 'fixture'), files);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase()))), TZ: 'UTC' };
  const reportPath = join(directory, 'result.json');
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'local-testing.js'), root, reportPath,
    '--restricted-files', 'contract.test.js'], { cwd: root, env, stdio: 'ignore', timeout, windowsHide: true });
  checkFixture(root, Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, sha(bytes)])));
  if (child.error || ![0, 1].includes(child.status ?? -1)) return { verdict: 'inconclusive' };
  const report = readJson<Awaited<ReturnType<typeof runLocalTesting>>>(reportPath);
  if (report.fixture !== root || child.status !== (report.status === 'passed' ? 0 : 1)) return { verdict: 'inconclusive' };
  const verdict = classifyProbe(report, 'live-contract');
  const { expected, actual } = verdict === 'assertion-failed' ? report.failures[0] : {};
  return { verdict, expected, actual, reportDigest: sha(readFileSync(reportPath)) };
}
