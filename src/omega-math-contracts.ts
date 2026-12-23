// Reviewed contracts for the authorized Simple Statistics pin; no sample vectors are supplied here.
const moments = ['sum_nth_power_deviations', 'mean', 'sum'];
const quantiles = ['quantile', 'quantile_sorted', 'quickselect'];
const statistics = { checkout: 'm5-simple-statistics-8.0.0', revision: 'a9ec6767820e3fc7c29ab5f179778308c75a2f47',
  url: 'https://github.com/simple-statistics/simple-statistics', kind: 'default' } as const;
const src = (stem: string) => `src/${stem}.js`;
const define = <Name extends string>(symbol: Name, stem: string, min: number, description: string, dependencies: string[] = [], max = 32) =>
  ({ ...statistics, symbol, file: src(stem), closure: [stem, ...dependencies].map(src), min, max, description });
export const mathematicalSubjects = [
  define('sum', 'sum', 0, 'Sum of the elements; the empty sum is zero.'),
  define('mean', 'mean', 1, 'Arithmetic mean: sum divided by count.', ['sum']),
  define('median', 'median', 1, 'Middle value after sorting, or the average of the two middle values.', quantiles),
  define('min', 'min', 1, 'Minimum of a nonempty sample.'),
  define('max', 'max', 1, 'Maximum of a nonempty sample.'),
  define('product', 'product', 1, 'Product of the elements of a nonempty array.', [], 8),
  define('variance', 'variance', 1, 'Population variance: mean squared distance from the arithmetic mean.', moments),
  define('sampleVariance', 'sample_variance', 2, 'Sample variance: sum of squared deviations divided by n−1.', moments),
  define('standardDeviation', 'standard_deviation', 1, 'Square root of population variance.', ['variance', ...moments]),
  define('rootMeanSquare', 'root_mean_square', 1, 'Square root of the mean of squared entries.'),
] as const;
export type MathSubject = typeof mathematicalSubjects[number]['symbol'];
export const mathKinds = ['boundary', 'precision', 'permutation'] as const;
export type MathKind = typeof mathKinds[number];
export type MathBehavior = `${MathSubject}-${MathKind}`;
export const mathTestVersion = 'pinned-dyadic-v1';

const format = {
  boundary: 'Choose an array with the minimum permitted length (the empty sum or a singleton for sum).',
  precision: 'Choose two or more distinct values with at least one fractional entry. Explore rounding, cancellation, close values, or mixed magnitudes.',
  permutation: 'Choose a nonsymmetric array with at least two entries. Both the original and reversed ordering must agree with the independent reference.',
};
export const mathBehaviors = Object.fromEntries(mathematicalSubjects.flatMap(subject => mathKinds.map(kind => [
  `${subject.symbol}-${kind}`, { subject: subject.symbol, kind, contract: `${subject.description} ${format[kind]} ` +
    `Use ${subject.min}–${subject.max} finite entries, multiples of 1/256 with absolute value at most 1048576. Use check equals and propose a finite numerical expected value.` },
]))) as Record<MathBehavior, { subject: MathSubject; kind: MathKind; contract: string }>;

const grid = 256;
function onGrid(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= 1048576 && Number.isInteger(value * grid) && !Object.is(value, -0);
}
export function documentedMathInput(symbol: MathSubject, args: unknown): number[] | null {
  const subject = mathematicalSubjects.find(item => item.symbol === symbol)!;
  if (!Array.isArray(args) || args.length !== 1 || !Array.isArray(args[0])) return null;
  const values: unknown[] = args[0];
  return values.length >= subject.min && values.length <= subject.max && values.every(onGrid) ? values : null;
}

export function mathInput(behavior: MathBehavior, args: unknown): number[] | null {
  const lane = mathBehaviors[behavior];
  const subject = mathematicalSubjects.find(item => item.symbol === lane.subject)!;
  const values = documentedMathInput(lane.subject, args);
  if (!values) return null;
  if (lane.kind === 'boundary') return values.length === subject.min || lane.subject === 'sum' && values.length === 1 ? values : null;
  if (lane.kind === 'precision') return new Set(values).size > 1 && values.some(value => !Number.isInteger(value)) ? values : null;
  return values.some((value, i) => value !== values[values.length - i - 1]) ? values : null;
}

export type MathReference = { expected: number; tolerance: number; reverse: boolean };
export function mathReference(behavior: MathBehavior, values: number[]): MathReference {
  const { subject, kind } = mathBehaviors[behavior];
  return documentedMathReference(subject, values, kind === 'permutation');
}

export function documentedMathReference(subject: MathSubject, values: number[], reverse = false): MathReference {
  const units = values.map(value => BigInt(value * grid));
  const n = BigInt(units.length);
  const sum = units.reduce((total, value) => total + value, 0n);
  const ratio = (numerator: bigint, denominator: bigint) => Number(numerator) / Number(denominator);
  const scale = BigInt(grid);
  let expected: number;
  let tolerance = 0;
  if (subject === 'sum') expected = ratio(sum, scale);
  else if (subject === 'mean') expected = ratio(sum, n * scale);
  else if (subject === 'min' || subject === 'max' || subject === 'median') {
    const sorted = [...units].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    if (subject === 'min') expected = ratio(sorted[0], scale);
    else if (subject === 'max') expected = ratio(sorted.at(-1)!, scale);
    else expected = ratio(sorted[Math.floor((units.length - 1) / 2)] + sorted[Math.floor(units.length / 2)], 2n * scale);
  } else if (subject === 'product') {
    expected = ratio(units.reduce((total, value) => total * value, 1n), scale ** n);
    tolerance = 32 * Number.EPSILON * Math.abs(expected);
  } else {
    const squares = units.reduce((total, value) => total + value * value, 0n);
    if (subject === 'rootMeanSquare') expected = Math.sqrt(ratio(squares, n * scale * scale));
    else {
      const count = subject === 'sampleVariance' ? n - 1n : n;
      expected = ratio(n * squares - sum * sum, n * count * scale * scale);
      if (subject === 'standardDeviation') expected = Math.sqrt(expected);
    }
    // Allow rounding in bounded floating-point reductions, but never hide deviations from exact zero.
    if (expected !== 0) {
      tolerance = 128 * Number.EPSILON * Math.abs(expected);
      if (subject !== 'rootMeanSquare') {
        const centerError = 8 * Number.EPSILON * Math.max(...values.map(Math.abs));
        tolerance += subject === 'standardDeviation' ? centerError ** 2 / expected : centerError ** 2;
      }
    }
  }
  return { expected, tolerance, reverse };
}
