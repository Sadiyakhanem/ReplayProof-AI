import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import type { runLocalTesting } from '../src/local-testing.js';
import { tempDir } from './fixture.js';

function fixture(t: TestContext) {
  const workspace = tempDir(t);
  const root = join(workspace, 'owned-fixture');
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'unsupported-command' } }));
  return { root, reportPath: join(workspace, 'result.json') };
}

function invoke(root: string, reportPath: string, ...args: string[]) {
  // Exercise the standalone CLI outside the parent node:test context.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/local-testing.js', import.meta.url)), root, reportPath, ...args],
    { encoding: 'utf8', env });
  if (result.error) throw result.error;
  return result;
}

function runFixture(root: string, reportPath: string): Awaited<ReturnType<typeof runLocalTesting>> {
  const result = invoke(root, reportPath);
  assert.equal(result.stderr, '');
  const report: Awaited<ReturnType<typeof runLocalTesting>> = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(result.status, report.status === 'passed' ? 0 : 1);
  assert.equal(JSON.parse(result.stdout).status, report.status);
  assert(report.omega.length > 0);
  assert(report.omega.every(event => event.runId && event.id && Number.isFinite(Date.parse(event.at))));
  assert.equal(report.omega.at(-1)?.phase, 'finished');
  return report;
}

test('runs discovered Node tests and records calculation, validation and boundary assertions', async t => {
  const { root, reportPath } = fixture(t);
  writeFileSync(join(root, 'functions.js'), `
export const total = (a, b) => a - b;
export const accepts = value => typeof value === 'string';
export const fits = (value, max) => value < max;
`);
  writeFileSync(join(root, 'test', 'functions.test.js'), `
import test from 'node:test';
import assert from 'node:assert/strict';
import { total, accepts, fits } from '../functions.js';
test('calculation', () => assert.equal(total(5, 2), 7));
test('input validation', () => assert.equal(accepts(''), false));
test('inclusive boundary', () => assert.equal(fits(10, 10), true));
test('valid input', () => assert.equal(accepts('hello'), true));
test.skip('not exercised', () => assert.fail());
`);
  // Not named like a test; discovery must not execute arbitrary helpers within test/.
  writeFileSync(join(root, 'test', 'helper.js'), 'throw new Error("not a unit test");');
  const report = runFixture(root, reportPath);
  assert.equal(report.status, 'failed');
  assert.deepEqual(report.files, [join('test', 'functions.test.js').replaceAll('\\', '/')]);
  assert.deepEqual(report.failures.map(({ test, category, expected, actual }) => [test, category, expected, actual]), [
    ['calculation', 'functional-assertion', '7', '3'],
    ['input validation', 'functional-assertion', 'false', 'true'],
    ['inclusive boundary', 'functional-assertion', 'true', 'false'],
  ]);
  assert.equal(report.counts?.passed, 1);
  assert.equal(report.counts?.skipped, 1);
  assert.deepEqual(report.checkpoints.map(({ task, outcome }) => `${task}:${outcome}`),
    ['discover:running', 'discover:complete', 'execute:running', 'execute:failed', 'report:complete']);
  assert(report.checkpoints.every(({ at, durationMs }) => Number.isFinite(Date.parse(at)) && (durationMs ?? 0) >= 0));
  assert(report.durationMs >= 0);
  assert.deepEqual(JSON.parse(readFileSync(reportPath, 'utf8')), report);
  assert.deepEqual(runFixture(root, reportPath), report);
});

test('selected test files narrow discovery and are pinned on resume', t => {
  const { root, reportPath } = fixture(t);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'utility_test.js'), 'throw new Error("not an entry point");');
  writeFileSync(join(root, 'test', 'only.test.js'), 'import test from "node:test"; test("selected", () => {});');
  const chosen = invoke(root, reportPath, '--files', 'test/only.test.js');
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.deepEqual(JSON.parse(readFileSync(reportPath, 'utf8')).files, ['test/only.test.js']);
  assert.match(invoke(root, reportPath, '--files', 'src/utility_test.js').stderr, /does not match selected test files/);
  const missing = `${reportPath}.missing`;
  assert.equal(invoke(root, missing, '--files', 'test/absent.test.js').status, 1);
  assert.match(JSON.parse(readFileSync(missing, 'utf8')).problem, /not discovered/);
});

test('runs native TypeScript and distinguishes an ordinary thrown error from an assertion', async t => {
  const { root, reportPath } = fixture(t);
  writeFileSync(join(root, 'test', 'native.test.ts'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('typed test', () => { const value: number = 1; assert.equal(value, 1); });
test('throws', () => { throw new TypeError('unexpected input'); });
`);
  const report = runFixture(root, reportPath);
  assert.equal(report.status, 'failed');
  assert.equal(report.counts?.passed, 1);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].category, 'test-error');
  assert.equal(report.failures[0].message, 'unexpected input');
  assert.equal(report.failures[0].expected, null);
  assert.equal(report.failures[0].actual, null);
});

test('no tests and failed discovery are not successful runs', async t => {
  const { root, reportPath } = fixture(t);
  const empty = runFixture(root, reportPath);
  assert.equal(empty.status, 'no-tests');
  assert.deepEqual(empty.checkpoints.map(({ task, outcome }) => `${task}:${outcome}`),
    ['discover:running', 'discover:complete', 'execute:skipped', 'report:complete']);
  const missing = join(root, 'missing');
  const missingReport = `${reportPath}.missing`;
  const failed = runFixture(missing, missingReport);
  assert.equal(failed.status, 'inconclusive');
  assert(failed.problem);
  assert.deepEqual(failed.checkpoints.map(({ task, outcome }) => `${task}:${outcome}`),
    ['discover:running', 'discover:failed', 'execute:skipped', 'report:complete']);
  assert(existsSync(missingReport));
});

test('persists discovery and Omega progress before the unit-test body executes', t => {
  const { root, reportPath } = fixture(t);
  writeFileSync(join(root, 'test', 'progress.test.js'), `
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('progress is already on disk', () => {
  const saved = JSON.parse(readFileSync(${JSON.stringify(reportPath)}, 'utf8'));
  assert.equal(saved.status, 'running');
  assert.deepEqual(saved.files, ['test/progress.test.js']);
  assert.deepEqual(saved.checkpoints.map(({ task, outcome }) => task + ':' + outcome),
    ['discover:running', 'discover:complete', 'execute:running']);
  assert.ok(saved.omega.length > 0);
  assert.ok(!saved.omega.some(event => event.phase === 'finished'));
});`);
  const report = runFixture(root, reportPath);
  assert.equal(report.status, 'passed', JSON.stringify(report.failures));
  assert.deepEqual(report.checkpoints.map(({ task, outcome }) => `${task}:${outcome}`),
    ['discover:running', 'discover:complete', 'execute:running', 'execute:complete', 'report:complete']);
});

function restoreSnapshot(path: string, snapshot: object, checksum?: string) {
  const db = new DatabaseSync(`${path}.sqlite`);
  try {
    const payload = JSON.stringify(snapshot);
    db.prepare('UPDATE checkpoint SET payload=?, checksum=?').run(payload, checksum ?? createHash('sha256').update(payload).digest('hex'));
  } finally { db.close(); }
}

test('restart after a completed test run regenerates its report without rediscovering or rerunning', t => {
  const { root, reportPath } = fixture(t);
  const file = join(root, 'test', 'boundary.test.js');
  writeFileSync(file, `import test from 'node:test'; import assert from 'node:assert/strict';
test('sum', () => assert.equal(1 + 2, 4));`);
  const before = runFixture(root, reportPath);
  restoreSnapshot(reportPath, { ...before, omega: [], checkpoints: before.checkpoints.slice(0, -1) });
  rmSync(root, { recursive: true });
  rmSync(reportPath);
  const after = runFixture(root, reportPath);
  assert.equal(after.status, 'failed');
  assert.deepEqual(after.checkpoints.slice(0, -1), before.checkpoints.slice(0, -1));
  assert.equal(after.checkpoints.at(-1)?.task, 'report');
  assert.deepEqual(after.counts, before.counts);
  assert.deepEqual(after.failures, before.failures);
  assert(after.durationMs >= before.durationMs);
  assert.deepEqual(runFixture(root, reportPath), after);
});

test('restart retries an incomplete execution once using the saved discovery', t => {
  const { root, reportPath } = fixture(t);
  const marker = join(root, 'executions.txt');
  const file = join(root, 'test', 'boundary.test.js');
  writeFileSync(file, `import test from 'node:test'; import { appendFileSync } from 'node:fs';
test('ran', () => appendFileSync(${JSON.stringify(marker)}, 'run\\n'));`);
  const before = runFixture(root, reportPath);
  restoreSnapshot(reportPath, { ...before, status: 'running', counts: null, checkpoints: before.checkpoints.slice(0, 3) });
  writeFileSync(join(root, 'test', 'unrelated.test.js'), 'throw new Error("must not be discovered on resume");');
  const after = runFixture(root, reportPath);
  assert.equal(after.status, 'passed');
  assert.deepEqual(after.files, before.files);
  assert.equal(readFileSync(marker, 'utf8'), 'run\nrun\n');
  assert.deepEqual(after.checkpoints.map(({ task, outcome }) => `${task}:${outcome}`),
    ['discover:running', 'discover:complete', 'execute:running', 'execute:interrupted', 'execute:running', 'execute:complete', 'report:complete']);
  assert.equal(new Set(after.omega.map(event => event.runId)).size, 2);
});

test('rejects mismatched, corrupt and impossible checkpoint state without overwriting the report', t => {
  const { root, reportPath } = fixture(t);
  const unrelated = `${reportPath}.unrelated`;
  writeFileSync(unrelated, 'keep me');
  assert.match(invoke(root, unrelated).stderr, /EEXIST/);
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep me');
  assert(!existsSync(`${unrelated}.sqlite`));
  const original = runFixture(root, reportPath);
  const bytes = readFileSync(reportPath, 'utf8');
  assert.match(invoke(join(root, 'other'), reportPath).stderr, /does not match the requested fixture/);
  restoreSnapshot(reportPath, original, 'invalid-checksum');
  assert.match(invoke(root, reportPath).stderr, /Invalid local testing checkpoint data/);
  restoreSnapshot(reportPath, { ...original, checkpoints: original.checkpoints.slice(1) });
  assert.match(invoke(root, reportPath).stderr, /Invalid local testing checkpoint outcome/);
  assert.equal(readFileSync(reportPath, 'utf8'), bytes);
});

test('reports a passing run and does not convert a module load error to a functional failure', async t => {
  const { root, reportPath } = fixture(t);
  const file = join(root, 'test', 'basic.test.js');
  writeFileSync(file, 'import test from "node:test"; test("success", () => {});');
  assert.equal((runFixture(root, reportPath)).status, 'passed');
  writeFileSync(file, 'import "./missing.js";');
  const report = runFixture(root, `${reportPath}.error`);
  assert.equal(report.status, 'failed');
  assert.equal(report.failures[0].category, 'execution-error');
  assert.equal(report.failures[0].expected, null);
});
