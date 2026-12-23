import { lstatSync } from 'node:fs';
import { readJson } from './local-campaign-quality.js';
import type { Probe } from './omega-live-probe.js';
import { documentedMathInput, documentedMathReference, mathBehaviors, mathInput, mathematicalSubjects, mathReference, type MathBehavior, type MathSubject } from './omega-math-contracts.js';
import { isDeepStrictEqual } from 'node:util';
import { maxTargets } from './campaign.js';
import { isToolkitSubject, toolkitExpected, toolkitLiveBehaviors } from './omega-toolkit-contracts.js';

// These lanes constrain inputs and contract claims, not the model's hypotheses or test vectors.
const functionalMath = Object.fromEntries(mathematicalSubjects.map(subject => [`${subject.symbol}-functional`, {
  subject: subject.symbol, contract: `${subject.description} Use ${subject.min}–${subject.max} finite entries, multiples of 1/256 with absolute value at most 1048576.`,
}])) as Record<`${MathSubject}-functional`, { subject: MathSubject; contract: string }>;

export const behaviors = {
  ...functionalMath,
  ...mathBehaviors,
  ...toolkitLiveBehaviors,
  'chunk-functional': { subject: 'chunk', contract: 'Partition a readonly numeric array into consecutive chunks, including any final remainder, without changing the input. A size that is not a positive integer throws an Error.' },
  'clamp-interval-functional': { subject: 'clamp', contract: 'The three-argument overload limits the value to the inclusive ordered interval.' },
  'chunk-invalid-nonpositive-size': { subject: 'chunk', contract: 'A nonpositive size throws an Error.' },
  'chunk-input-preservation': { subject: 'chunk', contract: 'Chunking a readonly numeric array does not mutate it.' },
  'clamp-upper-only': { subject: 'clamp', contract: 'The two-argument overload returns the value or upper bound, whichever is smaller.' },
  'sum-finite-intermediate-overflow': { subject: 'sum', contract: 'Explore cancellation after intermediate overflow; exact rounding is not guaranteed.' },
} as const;
export type Behavior = keyof typeof behaviors;
export const isMathBehavior = (lane: Behavior): lane is MathBehavior => Object.hasOwn(mathBehaviors, lane);
export type Route = { profile: 'chatgpt' } | { profile: 'google'; model: string };
const baseToolkit: Behavior[] = ['chunk-functional', 'clamp-interval-functional', 'clamp-upper-only'];
const scopes = {
  'simple-statistics': Object.keys(functionalMath) as Behavior[],
  'es-toolkit': baseToolkit,
  'es-toolkit-expanded': [...baseToolkit, ...Object.keys(toolkitLiveBehaviors) as (keyof typeof toolkitLiveBehaviors)[]],
};
export type OmegaPlan = { version: 1; durationMinutes: number; maxModelCalls: number; workload: Behavior[]; provider: Route;
  repair: 'disabled' | 'clamp-upper-v1'; scope?: keyof typeof scopes; fallback?: Route };
export const workloadFor = (scope: keyof typeof scopes): Behavior[] => [...scopes[scope]];
const isFunctionalMath = (lane: Behavior): lane is keyof typeof functionalMath => Object.hasOwn(functionalMath, lane);
const has = (value: object, key: string) => Object.hasOwn(value, key);
const keys = (value: object, accepted: string[]) => Object.keys(value).every(key => accepted.includes(key));
const bounded = (value: number, max: number) => Number.isSafeInteger(value) && value > 0 && value <= max;
export const isBehavior = (value: unknown): value is Behavior => typeof value === 'string' && has(behaviors, value);
export const omegaRunPattern = /^omega-(?:live|m8)-\d{8}T\d{9}Z$/;

export function readOmegaPlan(file: string): OmegaPlan {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error('M8 needs a small regular plan file');
  const plan = readJson<OmegaPlan>(file);
  if (!plan || typeof plan !== 'object' || !keys(plan, ['version', 'durationMinutes', 'maxModelCalls', 'workload', 'provider', 'repair', 'scope', 'fallback']) ||
      plan.version !== 1 || !bounded(plan.durationMinutes, 360) || !bounded(plan.maxModelCalls, 1000)) throw new Error('Invalid M8 scope or budget');
  const scope = plan.scope;
  if (scope !== undefined && (typeof scope !== 'string' || !has(scopes, scope))) throw new Error('Invalid functional scope');
  const workload = scope ? workloadFor(scope) : plan.workload;
  if (!Array.isArray(workload) || !workload.length || workload.length > maxTargets || !workload.every(isBehavior) ||
      new Set(workload).size !== workload.length || !['disabled', 'clamp-upper-v1'].includes(plan.repair) ||
      (scope !== 'es-toolkit-expanded' && workload.some(lane => Object.hasOwn(toolkitLiveBehaviors, lane))) ||
      (scope && plan.workload !== undefined && !isDeepStrictEqual(plan.workload, workload)) ||
      (plan.repair === 'clamp-upper-v1' && !workload.includes('clamp-upper-only'))) throw new Error('Invalid M8 scope or budget');
  const validRoute = (route: Route | undefined) => route && typeof route === 'object' && (route.profile === 'chatgpt' && keys(route, ['profile']) ||
    route.profile === 'google' && keys(route, ['profile', 'model']) && typeof route.model === 'string' &&
    /^gemini-[a-z0-9][a-z0-9.-]{1,48}$/.test(route.model));
  const requiresFallback = scope !== undefined && !((scope === 'es-toolkit' || scope === 'es-toolkit-expanded') && plan.provider?.profile === 'chatgpt');
  if (!validRoute(plan.provider) || (requiresFallback || plan.fallback !== undefined) &&
      (!validRoute(plan.fallback) || plan.fallback?.profile === plan.provider.profile)) throw new Error('Invalid M8 provider route');
  return { version: 1, durationMinutes: plan.durationMinutes, maxModelCalls: plan.maxModelCalls, workload,
    provider: plan.provider, repair: plan.repair, ...(scope ? { scope } : {}), ...(plan.fallback ? { fallback: plan.fallback } : {}) };
}

export function permitsProbe(lane: Behavior, probe: Probe): boolean {
  if (probe.subject !== behaviors[lane].subject) return false;
  if (isToolkitSubject(probe.subject)) return probe.check === 'equals' && toolkitExpected(probe.subject, probe.args) !== undefined;
  if (isMathBehavior(lane)) return probe.check === 'equals' && mathInput(lane, probe.args) !== null;
  if (isFunctionalMath(lane)) return probe.check === 'equals' && documentedMathInput(functionalMath[lane].subject, probe.args) !== null;
  if (lane === 'chunk-functional') return true; // parseProbe bounds argument shape and assertion kind.
  if (lane === 'clamp-interval-functional') return probe.args.length === 3;
  if (lane === 'clamp-upper-only') return probe.args.length === 2;
  if (lane === 'chunk-input-preservation') return probe.check === 'preserves-input';
  if (lane === 'chunk-invalid-nonpositive-size') return probe.check === 'throws' && (probe.args[1] as number) <= 0;
  // Require actual overflow in an independent left-to-right accumulator and both signs.
  const values = probe.args[0] as number[];
  let partial = 0;
  let overflow = false;
  for (const value of values) {
    partial += value;
    if (!Number.isFinite(partial)) overflow = true;
  }
  return overflow && values.some(value => value > 0) && values.some(value => value < 0);
}

export function referenceFor(lane: Behavior, probe: Probe) {
  if (!permitsProbe(lane, probe)) return undefined;
  const values = probe.args[0] as number[];
  if (isMathBehavior(lane)) return mathReference(lane, values);
  if (isFunctionalMath(lane)) return documentedMathReference(functionalMath[lane].subject, values);
}

export function independentExpectation(lane: Behavior, probe: Probe): 'correct' | 'wrong' | 'unverified' {
  if (lane === 'sum-finite-intermediate-overflow') return 'unverified';
  if (isMathBehavior(lane) || isFunctionalMath(lane)) {
    const reference = referenceFor(lane, probe);
    return reference && typeof probe.expected === 'number' && Math.abs(probe.expected - reference.expected) <= reference.tolerance ? 'correct' : 'wrong';
  }
  if (lane === 'clamp-upper-only') {
    const [value, upper] = probe.args as number[];
    return Object.is(value > upper ? upper : value, probe.expected) ? 'correct' : 'wrong';
  }
  if (!permitsProbe(lane, probe)) return 'wrong';
  if (isToolkitSubject(probe.subject)) return isDeepStrictEqual(toolkitExpected(probe.subject, probe.args), probe.expected) ? 'correct' : 'wrong';
  if (lane === 'clamp-interval-functional') {
    const [value, lower, upper] = probe.args as number[];
    return Object.is(value < lower ? lower : value > upper ? upper : value, probe.expected) ? 'correct' : 'wrong';
  }
  if (lane === 'chunk-functional' && probe.check === 'equals') {
    const [values, size] = probe.args as [number[], number];
    const expected: number[][] = [];
    for (const [index, value] of values.entries()) {
      if (index % size === 0) expected.push([]);
      expected.at(-1)!.push(value);
    }
    return isDeepStrictEqual(expected, probe.expected) ? 'correct' : 'wrong';
  }
  return 'correct';
}
