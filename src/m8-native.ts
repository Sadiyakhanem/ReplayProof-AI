import { execFile } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFixture, stageFixture } from './local-campaign-cases.js';
import { sha } from './local-campaign-quality.js';
import { probeAssertion, type Probe, type Subject } from './omega-live-probe.js';
import type { runLocalTesting } from './local-testing.js';

export type NativeReport = Awaited<ReturnType<typeof runLocalTesting>>;
export type Case = { key: string; probe: Probe };
export type BatchObservation = { failed: string[]; digest: string; checkpoints: { phase: string; at: string }[] };
const testFile = 'contract.test.js';

export function checkBatch(report: NativeReport, keys: readonly string[]) {
  const names = new Set(keys);
  const counts = report.counts;
  if (names.size !== keys.length || !report.restrictTestProcess || report.files.length !== 1 || report.files[0] !== testFile ||
      report.omega.at(-1)?.phase !== 'finished' || report.omittedFailures || !counts || counts.tests !== keys.length ||
      counts.skipped || counts.cancelled || counts.todo || counts.passed + report.failures.length !== counts.tests ||
      report.status !== (report.failures.length ? 'failed' : 'passed')) return;
  const failures = report.failures.filter(failure => failure.category === 'functional-assertion' && failure.file === testFile && names.has(failure.test));
  if (failures.length !== report.failures.length || new Set(failures.map(failure => failure.test)).size !== failures.length) return;
  return failures.map(failure => failure.test);
}

export async function executeBatch(directory: string, subject: Subject, sources: Record<string, string>, cases: Case[], timeout: number): Promise<BatchObservation | undefined> {
  const code = ["import assert from 'node:assert/strict';", "import test from 'node:test';",
    `import { ${subject.symbol} as f } from './${subject.file}';`,
    ...cases.map(({ key, probe }) => `test(${JSON.stringify(key)}, () => { const args = ${JSON.stringify(probe.args)}; ${probeAssertion(subject, probe)} });`),
    '',
  ].join('\n');
  const files = { ...sources, 'package.json': '{"type":"module","private":true}\n', [testFile]: code };
  const fixture = stageFixture(join(directory, 'fixture'), files);
  const output = join(directory, 'native.json');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())));
  const read = () => {
    if (!lstatSync(output, { throwIfNoEntry: false })?.isFile()) return;
    const bytes = readFileSync(output);
    const report = JSON.parse(bytes.toString('utf8')) as NativeReport;
    const failed = report.fixture === fixture ? checkBatch(report, cases.map(item => item.key)) : undefined;
    if (failed) return { failed, digest: sha(bytes), checkpoints: report.omega.map(({ phase, at }) => ({ phase, at })) };
  };
  const verify = () => checkFixture(fixture, Object.fromEntries(Object.entries(files).map(([file, content]) => [file, sha(content)])));
  const prior = read();
  if (prior) { verify(); return prior; } // Durable native receipt: do not execute a completed batch again on recovery.
  const status = await new Promise<number | undefined>(resolve => {
    execFile(process.execPath, [join(import.meta.dirname, 'local-testing.js'), fixture, output, '--restricted-files', testFile],
      { cwd: fixture, env, timeout, windowsHide: true }, error => resolve(error ? typeof error.code === 'number' ? error.code : undefined : 0));
  });
  verify();
  if (status !== 0 && status !== 1) return;
  const observed = read();
  return observed && status === Number(observed.failed.length > 0) ? observed : undefined;
}
