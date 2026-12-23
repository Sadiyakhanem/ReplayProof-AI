import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { posix, join } from 'node:path';
import { launchScanner, readScannerTask } from './sonar-scan.js';
import { sonarClient, sonarHost, SonarError, validId, type Scan, type SonarConfig } from './sonar.js';

export const organization = 'sadiyakhanem';
export const project = 'sadiyakhanem_replayproof-scratch';
export const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const fileSha = (path: string) => sha(readFileSync(path));
export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8'));
export function saveJson(path: string, data: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', flush: true });
  renameSync(temp, path);
}

export type Coverage = { sourceFile?: string; licenseSha256?: string; patchSha256: string; nativeLcovSha256: string; lcovSha256: string; tapSha256: string; configSha256: string };

function scanFilename(file: string) {
  assert.match(file, /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.[cm]?[jt]s$/);
  return posix.basename(file);
}
export type QualityServices = { launch: typeof launchScanner; complete: (config: SonarConfig, scan: Scan, save: () => void) => Promise<void> };
export const liveQuality: QualityServices = {
  launch: launchScanner,
  complete: (config, scan, save) => sonarClient(config).complete(scan, save),
};

export function generateCoverage(working: string, directory: string, patchSha256: string,
  sourceFile: string, tests: readonly string[], total: number, license?: string): Coverage {
  const filename = scanFilename(sourceFile);
  const scan = join(directory, 'scan');
  const tapPath = join(directory, 'coverage.tap');
  const nativePath = join(directory, 'native.lcov');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['NODE_TEST_CONTEXT', 'SONAR_TOKEN'].includes(key.toUpperCase())));
  const result = spawnSync(process.execPath, ['--test', '--experimental-test-coverage', '--test-reporter=tap',
    `--test-reporter-destination=${tapPath}`, '--test-reporter=lcov', `--test-reporter-destination=${nativePath}`,
    ...tests], { cwd: working, env, timeout: 30_000, windowsHide: true });
  if (result.status !== 0) throw new Error('coverage-tests-failed');
  const tap = readFileSync(tapPath, 'utf8').split(/\r?\n/);
  for (const field of [`tests ${total}`, `pass ${total}`, 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0']) assert(tap.includes(`# ${field}`));
  const native = readFileSync(nativePath, 'utf8').replaceAll('\r\n', '\n');
  const records = native.split(/(?<=end_of_record\n)/).filter(record =>
    record.split('\n').some(line => line.startsWith('SF:') && line.slice(3).replaceAll('\\', '/') === sourceFile));
  assert.equal(records.length, 1);
  assert.match(records[0], /^DA:\d+,[1-9]\d*\r?$/m);
  assert.match(records[0], /^end_of_record\r?$/m);
  const source = readFileSync(join(working, sourceFile));
  assert.equal(sha(source), patchSha256);
  mkdirSync(join(scan, 'source'), { recursive: true });
  writeFileSync(join(scan, 'source', filename), source, { flush: true });
  if (license) writeFileSync(join(scan, 'source', 'LICENSE'), license, { flush: true });
  writeFileSync(join(scan, 'lcov.info'), records[0].replace(/^SF:.*$/m, `SF:source/${filename}`), { flush: true });
  const properties = join(scan, 'sonar-project.properties');
  writeFileSync(properties, [`sonar.host.url=${sonarHost}`, `sonar.organization=${organization}`, `sonar.projectKey=${project}`,
    'sonar.sourceEncoding=UTF-8', 'sonar.scm.disabled=true', 'sonar.scm.exclusions.disabled=true',
    'sonar.javascript.lcov.reportPaths=lcov.info', ''].join('\n'), { flush: true });
  return { sourceFile, ...(license ? { licenseSha256: sha(license) } : {}), patchSha256, nativeLcovSha256: fileSha(nativePath), lcovSha256: fileSha(join(scan, 'lcov.info')),
    tapSha256: fileSha(tapPath), configSha256: fileSha(properties) };
}

export async function checkQuality(directory: string, coverage: Coverage, config: SonarConfig, services: QualityServices): Promise<Scan> {
  const work = join(directory, 'scan');
  assert.deepEqual(readdirSync(work).filter(file => file !== '.scannerwork').sort(), ['lcov.info', 'sonar-project.properties', 'source']);
  const filename = scanFilename(coverage.sourceFile ?? 'cart.js');
  assert.deepEqual(readdirSync(join(work, 'source')).sort(), coverage.licenseSha256 ? ['LICENSE', filename] : [filename]);
  if (coverage.licenseSha256) assert.equal(fileSha(join(work, 'source', 'LICENSE')), coverage.licenseSha256);
  assert.equal(fileSha(join(work, 'source', filename)), coverage.patchSha256);
  assert.equal(fileSha(join(work, 'lcov.info')), coverage.lcovSha256);
  assert.equal(fileSha(join(work, 'sonar-project.properties')), coverage.configSha256);
  assert.equal(fileSha(join(directory, 'native.lcov')), coverage.nativeLcovSha256);
  assert.equal(fileSha(join(directory, 'coverage.tap')), coverage.tapSha256);
  if (config.project !== project || config.organization !== organization) throw new SonarError('scratch-project-mismatch');
  const path = join(directory, 'quality.json');
  const stored = existsSync(path) ? readJson<{ coverage: Coverage; scan: Scan; project: string }>(path) : undefined;
  if (stored && (stored.project !== project || JSON.stringify(stored.coverage) !== JSON.stringify(coverage))) throw new SonarError('analysis-input-changed');
  const scan = stored?.scan ?? {};
  const save = () => saveJson(path, { at: new Date().toISOString(), project, coverage, scan });
  const receipt = join(work, '.scannerwork', 'report-task.txt');
  if (!scan.taskId) {
    if (existsSync(receipt) && !scan.submitted) throw new SonarError('unexpected-scanner-receipt');
    if (!existsSync(receipt)) {
      // A crash before a receipt could have happened after submission. Never resubmit blindly.
      if (scan.submitted) throw new SonarError('submission-unconfirmed');
      scan.submitted = true;
      save();
      await services.launch(work, config.token);
    }
    scan.taskId = readScannerTask(readFileSync(receipt, 'utf8'), config);
    save();
  } else if (readScannerTask(readFileSync(receipt, 'utf8'), config) !== scan.taskId) {
    throw new SonarError('analysis-task-changed');
  }
  if (!scan.complete) await services.complete(config, scan, save);
  if (!scan.complete || !validId(scan.analysisId) || !scan.gate) throw new SonarError('analysis-incomplete');
  return scan;
}
