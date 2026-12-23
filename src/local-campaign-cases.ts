import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha } from './local-campaign-quality.js';
import { permitsNumericExpression } from './local-expression-scope.js';

const caseNames = ['cart', 'simple-statistics', 'simple-statistics-v2'] as const;
export type CaseName = typeof caseNames[number];
export function isCaseName(name: string): name is CaseName {
  return caseNames.some(value => value === name);
}
export type LocalCase = {
  source: string; tests: readonly string[]; total: number; failures: readonly (readonly string[])[];
  original: string; manifest: Record<string, string>; revision?: string; license?: string; prepareBaseline: (directory: string) => string;
  accepts: (proposed: string) => boolean; boundaries: string;
  expressionPolicy?: { version: string; template: string; start: number; end: number; inputs: readonly string[] };
};
export const repository = resolve(import.meta.dirname, '../..');
const data = join(repository, 'data');
const cartRoot = join(data, 'omega-demo-20261221T081454260Z', 'fixture');
export const statisticsRoot = join(data, 'm5-simple-statistics-8.0.0');
const cartFiles = {
  'cart.js': 'dab075f5d8d89019eeb53ad6e459af1d801b89c8151f9c9299c41a166eb0ada6',
  'package.json': '859f9b1522e04159b50ca0bf99552ca2e089b831a9ce6a3b1a9c0e21e2478f68',
  'test/cart.test.js': 'a1faad5bcfbb46ae242423e7e3a0d8d3852953710539eb6541bf0054e8280886',
  'test/validation.test.js': '1e9c93983f1b980d1de92ef9de799b34caaf0d6891721f5eeb1d962ab16c6ac9',
};
const statisticsFiles = {
  'src/harmonic_mean.js': 'c0bcedc78add016bd1f22ce9eb1a417363ac72d8cb5c0e7dfa4c74062a19f71d',
  'test/harmonic_mean.test.js': '18b6613a4fc16627b64347ba8381b68c2ab2b46d7bcf18bb005e9b9b510ad2fd',
  'LICENSE': '63b5b6a85bc21476ebee13febd48d0a52056a695754a73aaed1ed7eafb059f29',
};
const regressionName = 'harmonic mean preserves the value of equal tiny positive inputs';
const statisticsHarness = {
  'package.json': '{"type":"module","private":true}\n',
  'index.js': 'export { default as harmonicMean } from "./src/harmonic_mean.js";\n',
  'test/harmonic-mean-920.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { harmonicMean } from '../index.js';
test('${regressionName}', () => {
  assert.equal(harmonicMean([1e-308, 1e-308]), 1e-308);
  assert.equal(harmonicMean([Number.MIN_VALUE]), Number.MIN_VALUE);
  assert.ok(Math.abs(harmonicMean([2e-309, 1e-309]) / 1e-309 - 4 / 3) < 1e-12);
});
`,
};

export function plain(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error('unexpected-owned-fixture-path');
}

function pinnedBytes(root: string, file: string, expected: string) {
  plain(root, true);
  let at = root;
  for (const part of file.split('/').slice(0, -1)) { at = join(at, part); plain(at, true); }
  const path = join(root, file);
  plain(path, false);
  const bytes = readFileSync(path);
  if (sha(bytes) !== expected) throw new Error('owned-fixture-digest-mismatch');
  return bytes;
}

export function checkTree(root: string, paths: string[]) {
  plain(root, true);
  const names = new Set(paths.map(path => path.split('/')[0]));
  if (readdirSync(root).sort().join('\0') !== [...names].sort().join('\0')) throw new Error('unexpected-owned-fixture-files');
  for (const name of names) {
    const children = paths.filter(path => path.startsWith(`${name}/`)).map(path => path.slice(name.length + 1));
    if (children.length) checkTree(join(root, name), children);
    else plain(join(root, name), false);
  }
}

export function checkFixture(root: string, manifest: Record<string, string>) {
  checkTree(root, Object.keys(manifest));
  for (const [file, digest] of Object.entries(manifest)) pinnedBytes(root, file, digest);
}

export function stageFixture(root: string, files: Record<string, Buffer | string>) {
  mkdirSync(root, { recursive: true });
  plain(root, true);
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    let parent = root;
    for (const part of file.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (!existsSync(parent)) mkdirSync(parent);
      plain(parent, true);
    }
    if (existsSync(path)) plain(path, false);
    else writeFileSync(path, content, { flag: 'wx', flush: true });
  }
  checkFixture(root, Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, sha(bytes)])));
  return root;
}

export function loadCase(name: CaseName): LocalCase {
  if (name === 'cart') {
    const original = pinnedBytes(cartRoot, 'cart.js', cartFiles['cart.js']).toString('utf8');
    const approved = original.replace('subtotalCents > 5000', 'subtotalCents >= 5000')
      .replace("typeof value === 'string' && value.length", "typeof value === 'string' && value.trim().length");
    return { source: 'cart.js', original, manifest: cartFiles, tests: ['test/cart.test.js', 'test/validation.test.js'], total: 5,
      failures: [['discount applies at the $50 threshold', '500', '0'], ['customer name rejects whitespace-only input', 'false', 'true']],
      prepareBaseline: () => { checkFixture(cartRoot, cartFiles); return cartRoot; },
      accepts: source => source === approved, boundaries: 'Change only the inclusive threshold and trim whitespace for name validation.' };
  }
  if (name !== 'simple-statistics' && name !== 'simple-statistics-v2') throw new Error('Unapproved local case');
  const files: Record<string, Buffer | string> = { ...statisticsHarness, ...Object.fromEntries(Object.entries(statisticsFiles).map(([file, hash]) =>
    [file, pinnedBytes(statisticsRoot, file, hash)])) };
  const original = files['src/harmonic_mean.js'].toString('utf8');
  if (name === 'simple-statistics-v2') {
    const marker = '    // divide n by the reciprocal sum';
    if (original.split(marker).length !== 2) throw new Error('Missing pinned arithmetic region');
    // Trusted scaffold supplies primitive operands in the overflow path. Only the return expression is provider-editable.
    const [before, after] = original.split(marker);
    const prefix = `${before}    if (reciprocalSum === Infinity) {
        const count = x.length;
        let scale = x[0];
        for (let i = 1; i < count; i++) {
            if (x[i] < scale) scale = x[i];
        }
        let scaledSum = 0;
        for (let i = 0; i < count; i++) {
            scaledSum += scale / x[i];
        }
        return (`;
    const placeholder = '__ARITHMETIC__';
    const template = `${prefix}${placeholder});\n    }\n\n${marker}${after}`;
    const expressionPolicy = { version: 'harmonic-mean-overflow-expression-v2', template,
      start: prefix.length, end: prefix.length + placeholder.length, inputs: ['scale', 'count', 'scaledSum'] };
    const mixed = 'harmonic mean remains accurate for mixed values when reciprocals overflow';
    files['test/harmonic-mean-v2.test.js'] = `import assert from 'node:assert/strict';
import test from 'node:test';
import { harmonicMean } from '../index.js';
test('${mixed}', () => {
  assert.equal(Math.abs(harmonicMean([1e-309, 1, 2e-309]) / 1e-309 - 2) < 1e-12, true);
  assert.equal(Math.abs(harmonicMean([2e-309, 1, 1e-309]) / 1e-309 - 2) < 1e-12, true);
});
test('harmonic mean preserves the ordinary and large finite calculation paths', () => {
  assert.equal(harmonicMean([2, 4, 8]), 24 / 7);
  assert.ok(Math.abs(harmonicMean([1e308, 1e308]) / 1e308 - 1) < 1e-14);
});
`;
    return { source: 'src/harmonic_mean.js', original, revision: 'a9ec6767820e3fc7c29ab5f179778308c75a2f47',
      license: files.LICENSE.toString('utf8'), expressionPolicy,
      manifest: Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, sha(bytes)])),
      tests: ['test/harmonic-mean-920.test.js', 'test/harmonic-mean-v2.test.js', 'test/harmonic_mean.test.js'], total: 6,
      failures: [[regressionName, '1e-308', '0'], [mixed, 'true', 'false']],
      prepareBaseline: directory => stageFixture(join(directory, 'baseline-fixture'), files),
      accepts: source => permitsNumericExpression(template, source, expressionPolicy),
      boundaries: 'The supplied source contains a trusted overflow-only scaffold. Replace only __ARITHMETIC__ with a single arithmetic expression computing the harmonic mean. The primitive operands are scale (minimum input), count (number of inputs), and scaledSum (sum of scale divided by each input). Use only these operands, finite number literals, parentheses, and arithmetic operators. Leave every other character unchanged.' };
  }
  // Exact, reviewed numerical fallback. A successful model response is still required; never auto-apply this template.
  const approved = original.replace('    // divide n by the reciprocal sum', `    if (reciprocalSum === Infinity) {
        let scale = x[0];
        for (let i = 1; i < x.length; i++) {
            if (x[i] < scale) scale = x[i];
        }
        let scaledSum = 0;
        for (let i = 0; i < x.length; i++) {
            scaledSum += scale / x[i];
        }
        return scale * (x.length / scaledSum);
    }

    // divide n by the reciprocal sum`);
  return { source: 'src/harmonic_mean.js', original, revision: 'a9ec6767820e3fc7c29ab5f179778308c75a2f47', license: files.LICENSE.toString('utf8'),
    manifest: Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, sha(bytes)])),
    tests: ['test/harmonic-mean-920.test.js', 'test/harmonic_mean.test.js'], total: 4,
    failures: [[regressionName, '1e-308', '0']],
    prepareBaseline: directory => stageFixture(join(directory, 'baseline-fixture'), files),
    accepts: source => source === approved,
    boundaries: 'Preserve every original line. Insert an overflow-only fallback immediately above the final comment: if (reciprocalSum === Infinity), find the minimum with scale initialized to x[0] and a loop from i = 1 with a single-line conditional assignment. Then accumulate scale / x[i] in scaledSum (initialized to 0) in a second loop, and return scale * (x.length / scaledSum). Use the original four-space indentation, a blank line after the new block, and preserve the final newline.' };
}
