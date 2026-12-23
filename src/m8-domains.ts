import type { Probe } from './omega-live-probe.js';
import { behaviors, type Behavior } from './omega-campaign-plan.js';
import { isToolkitSubject, toolkitExpected } from './omega-toolkit-contracts.js';
import { sha } from './local-campaign-quality.js';

export const domainVersion = 1;
export const campaignMs = 365 * 60_000;
export const batchSize = 64; // Within the native runner's 100-failure evidence bound.
export const modelBudget = 4;
const edges = [0, 1, -1, 2, -2, 31, -32, 32, 63, -63, 64, -64] as const;
const vectors = edges.length + edges.length ** 2 + edges.length ** 3 + edges.length ** 4 + 1;
const steps = [-1, -2, -3, -4, -7, -16, -31, -32];
const width = 129;

function vector(position: number): number[] {
  for (let length = 0; length <= 4; length++) {
    const size = edges.length ** length;
    if (position < size) {
      return Array.from({ length }, (_, i) => edges[Math.floor(position / edges.length ** i) % edges.length]);
    }
    position -= size;
  }
  throw new Error('Vector cursor outside domain');
}

// The queue enumerates bounded, documented combinations; no random retries or artificial work.
export const domains = {
  'chunk-functional': vectors * 5,
  'clamp-interval-functional': width ** 2 * edges.length,
  'clamp-upper-only': width ** 2,
  'difference-duplicate-exclusions': vectors * edges.length,
  'intersection-duplicate-membership': vectors * edges.length,
  'partition-numeric-threshold': vectors * edges.length,
  'range-descending': width ** 2 * steps.length,
  'range-right-descending': width ** 2 * steps.length,
} satisfies Partial<Record<Behavior, number>>;
export type Requirement = keyof typeof domains;
export const requirements = Object.keys(domains) as Requirement[];
export type Boundary = { lane: Requirement; pivot: number };
export type Strategy = { focus: Requirement[]; order: 'round-robin' | 'focus-first'; boundaries?: Boundary[] };
export const defaultStrategy: Strategy = { focus: [], order: 'round-robin' };
export function parseStrategy(value: unknown): Strategy | undefined {
  if (!value || typeof value !== 'object') return;
  const { focus, order, boundaries } = value as Record<string, unknown>;
  if (!Array.isArray(focus) || focus.length > requirements.length || new Set(focus).size !== focus.length ||
      !focus.every(lane => typeof lane === 'string' && Object.hasOwn(domains, lane)) ||
      (order !== 'round-robin' && order !== 'focus-first') || Object.keys(value).some(key => !['focus', 'order', 'boundaries'].includes(key))) return;
  if (boundaries !== undefined && (!Array.isArray(boundaries) || boundaries.length > 8 || boundaries.some(item => !item ||
      typeof item !== 'object' || Object.keys(item).length !== 2 || typeof item.lane !== 'string' || !Object.hasOwn(domains, item.lane) ||
      !Number.isSafeInteger(item.pivot) || Math.abs(item.pivot) > 64 || Object.is(item.pivot, -0)))) return;
  return { focus, order, ...(boundaries ? { boundaries } : {}) };
}

export function expectedProbe(lane: Requirement, args: Probe['args']): Probe | undefined {
  const subject = behaviors[lane].subject;
  const [a, b, c] = args;
  let expected: Probe['expected'];
  if (isToolkitSubject(subject)) expected = toolkitExpected(subject, args);
  else if (lane === 'chunk-functional') {
    if (!Array.isArray(a) || !a.every(value => typeof value === 'number') || typeof b !== 'number' || b < 1 || !Number.isInteger(b)) return;
    expected = Array.from({ length: Math.ceil(a.length / b) }, (_, i) => (a as number[]).slice(i * b, (i + 1) * b));
  } else if (typeof a === 'number' && typeof b === 'number') {
    if (lane === 'clamp-upper-only') expected = a <= b ? a : b;
    else if (typeof c === 'number' && b <= c) expected = a < b ? b : a <= c ? a : c;
  }
  if (expected === undefined) return;
  return { action: 'probe', subject, property: lane, rationale: 'Independent host calculation from the documented requirement.', args, check: 'equals', expected };
}

export function domainProbe(lane: Requirement, index: number): Probe | undefined {
  if (!Number.isSafeInteger(index) || index < 0 || index >= domains[lane]) return;
  if (lane === 'chunk-functional') {
    const values = vector(Math.floor(index / 5));
    const size = index % 5 + 1;
    if (size <= values.length + 1) return expectedProbe(lane, [values, size]);
  } else if (lane === 'partition-numeric-threshold' || lane === 'difference-duplicate-exclusions' || lane === 'intersection-duplicate-membership') {
    const values = vector(Math.floor(index / edges.length));
    const edge = edges[index % edges.length];
    if (lane === 'partition-numeric-threshold') return expectedProbe(lane, [values, edge]);
    return expectedProbe(lane, [values, [edge, edge]]);
  } else if (lane === 'clamp-upper-only') {
    return expectedProbe(lane, [(index % width) - 64, Math.floor(index / width) - 64]);
  } else if (lane === 'clamp-interval-functional') {
    return expectedProbe(lane, [edges[index % edges.length], Math.floor(index / edges.length) % width - 64, Math.floor(index / (edges.length * width)) - 64]);
  } else {
    return expectedProbe(lane, [Math.floor(index / steps.length) % width - 64, Math.floor(index / (steps.length * width)) - 64, steps[index % steps.length]]);
  }
}

/** Exact structural lower bound before prior-work exclusions. The remaining filtered domains only add work. */
export const guaranteedCombinations = domains['clamp-upper-only'] + width * (width + 1) / 2 * edges.length +
  3 * vectors * edges.length + 5 * edges.length ** 4;
export const candidateCombinations = Object.values(domains).reduce((sum, count) => sum + count, 0);
export const measurementSlots = Object.values(domains).reduce((sum, count) => sum + Math.ceil(count / 32), 0);
export const caseKey = (lane: Requirement, probe: Probe) => sha(JSON.stringify([lane, probe.args]));

// Previously completed calibration examples are not recycled into the generated queue.
export const priorCompleted = new Set([
  caseKey('difference-duplicate-exclusions', expectedProbe('difference-duplicate-exclusions', [[2, 1, 3, 2], [2, -4, 2]])!),
  caseKey('partition-numeric-threshold', expectedProbe('partition-numeric-threshold', [[4, -1, 5, -3], 4])!),
  caseKey('range-descending', expectedProbe('range-descending', [3, -6, -4])!),
  caseKey('range-right-descending', expectedProbe('range-right-descending', [12, 3, -4])!),
]);

/** Reusable model-selected input slice, evaluated lazily against the host-owned domain. */
export function* boundaryProbes({ lane, pivot }: Boundary): Generator<Probe> {
  for (let ordinal = 0; ordinal < domains[lane]; ordinal++) {
    if (ordinal % 32 === 0) continue;
    const probe = domainProbe(lane, ordinal);
    if (probe?.args.some(value => typeof value === 'number' ? value === pivot : (value as number[]).includes(pivot))) yield probe;
  }
}

/** A distinct boundary/sensitivity variant, consumed ahead of ordinary work when a mismatch warrants it. */
export function* nearbyProbes(lane: Requirement, probe: Probe): Generator<Probe> {
  for (let position = 0; position < probe.args.length; position++) {
    const value = probe.args[position];
    for (const delta of [-1, 1]) {
      const args = structuredClone(probe.args);
      if (typeof value === 'number' && Math.abs(value + delta) <= 64) args[position] = value + delta;
      else if (Array.isArray(value) && typeof value[0] === 'number' && Math.abs(value[0] + delta) <= 64) args[position] = [value[0] + delta, ...(value as number[]).slice(1)];
      else continue;
      const generated = expectedProbe(lane, args);
      if (generated) yield generated;
    }
  }
}
