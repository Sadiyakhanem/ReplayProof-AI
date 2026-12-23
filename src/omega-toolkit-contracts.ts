import { toolkitTarget } from './toolkit-functional-contracts.js';

const entry = <T extends string>(symbol: T, file: string, contract: string) =>
  ({ ...toolkitTarget, symbol, subject: symbol, file: `src/${file}.ts`, kind: 'named' as const, contract });

export const toolkitLiveVersion = '1';
export const toolkitLiveBehaviors = {
  'difference-duplicate-exclusions': entry('difference', 'array/difference', 'Expect only first-array values absent from the second array, in original order. Use args [first, second] with a repeated value in second; test duplicate exclusion values, not the earlier composed inventory example.'),
  'intersection-duplicate-membership': entry('intersection', 'array/intersection', 'Expect first-array values present in the second array, in original order, without duplicating results due to repeated entries in second. Use args [first, second] with a repeated value in second.'),
  'partition-numeric-threshold': entry('partition', 'array/partition', 'Use args [values, threshold]. The host supplies the predicate value < threshold. Expect [accepted, remaining] in original order, with threshold-equal values in remaining.'),
  'range-descending': entry('range', 'math/range', 'Use args [start, exclusiveEnd, negativeStep] with start >= exclusiveEnd. Expect a descending sequence starting at start for a nonempty interval, with the exclusive end omitted.'),
  'range-right-descending': entry('rangeRight', 'math/rangeRight', 'Use args [start, exclusiveEnd, negativeStep] with start >= exclusiveEnd. Expect the reversed order of the descending half-open sequence, ending at start for a nonempty interval.'),
} as const;

type ToolkitSubject = typeof toolkitLiveBehaviors[keyof typeof toolkitLiveBehaviors]['symbol'];
export const toolkitLiveSubjects = Object.values(toolkitLiveBehaviors);
export function isToolkitSubject(value: string): value is ToolkitSubject {
  return toolkitLiveSubjects.some(subject => subject.symbol === value);
}

const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 64 && !Object.is(value, -0);
const vector = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 32 && value.every(integer);

/** Compute expected values using only bounded input data and the documented contract. */
export function toolkitExpected(subject: ToolkitSubject, args: unknown[]): number[] | number[][] | undefined {
  const [first, second, third] = args;
  if (subject === 'difference' || subject === 'intersection') {
    if (args.length !== 2 || !vector(first) || !vector(second) || !second.some((value, i) => second.indexOf(value) !== i)) return;
    return first.filter(value => (second.indexOf(value) !== -1) === (subject === 'intersection'));
  }
  if (subject === 'partition') {
    if (args.length !== 2 || !vector(first) || !integer(second)) return;
    return [first.filter(value => value < second), first.filter(value => value >= second)];
  }
  if (args.length !== 3 || !integer(first) || !integer(second) || !integer(third) || third >= 0 || first < second) return;
  const result: number[] = [];
  for (let value = first; value > second; value += third) {
    if (result.length === 32) return;
    if (subject === 'range') result.push(value);
    else result.unshift(value);
  }
  return result;
}
