import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { command } from './process.js';
import { assertShareable } from './repair-agent.js';
import { evaluateQuality, sonarClient, sonarConfig, sonarHost, SonarError, validId, type Quality, type Scan, type SonarConfig } from './sonar.js';

const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

async function snapshot(checkout: string, directory: string, token: string) {
  const raw = await command('git', ['ls-files', '-z'], { cwd: checkout, timeout: 10_000 });
  const paths = raw.split('\0').filter(file => sourceExtension.test(file));
  if (!paths.length || paths.length > 5000) throw new SonarError('unsupported-source-scope');
  let bytes = 0;
  for (const file of paths) {
    if (posix.normalize(file) !== file || !file.split('/').every(part => /^[\w.-]+$/.test(part) && !part.startsWith('.')) || file.includes(token)) {
      throw new SonarError('unsupported-source-path');
    }
    let source = checkout;
    for (const part of file.split('/')) {
      source = join(source, part);
      if (lstatSync(source).isSymbolicLink()) throw new SonarError('unsupported-source-path');
    }
    const stat = lstatSync(source);
    bytes += stat.size;
    if (!stat.isFile() || bytes > 32 * 1024 * 1024) throw new SonarError('unsupported-source-scope');
    const text = readFileSync(source, 'utf8');
    if (text.includes(token)) throw new SonarError('credential-like-source');
    try { assertShareable(text); } catch { throw new SonarError('credential-like-source'); }
    const target = join(directory, 'source', file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

export function launchScanner(directory: string, token: string): Promise<void> {
  const env: NodeJS.ProcessEnv = { SONAR_TOKEN: token };
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'JAVA_HOME', 'LOCALAPPDATA', 'APPDATA']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const windows = process.platform === 'win32';
  // Windows ships a batch wrapper. Only fixed words are passed to cmd; settings live in the controlled cwd.
  const program = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : 'sonar-scanner';
  return new Promise((resolve, reject) => execFile(program, windows ? ['/d', '/c', 'sonar-scanner.bat'] : [], {
    cwd: directory, env, timeout: 180_000, maxBuffer: 512 * 1024, windowsHide: true, shell: false,
  }, (error, stdout, stderr) => {
    if (!error) { resolve(); return; }
    const output = stderr + stdout;
    if (error.killed) reject(new SonarError('scanner-timeout'));
    else if (/\b(?:401|403)\b|not authorized|not authenticated/i.test(output)) reject(new SonarError('authentication-or-permission'));
    else if (/\b429\b/.test(output)) reject(new SonarError('rate-limited', Date.now() + 180_000));
    else reject(new SonarError('scanner-failed-or-unavailable'));
  }));
}

export function readScannerTask(text: string, config: SonarConfig): string {
  const field = (name: string) => text.split(/\r?\n/).find(line => line.startsWith(`${name}=`))?.slice(name.length + 1).trim();
  const id = field('ceTaskId');
  if (!validId(id) || id.includes(config.token) || field('projectKey') !== config.project || field('serverUrl')?.replace(/\/$/, '') !== sonarHost) {
    throw new SonarError('invalid-scanner-receipt');
  }
  // Never follow ceTaskUrl: the API client always uses the fixed official Cloud origin.
  return id;
}

function receipt(directory: string, config: SonarConfig) {
  try { return readScannerTask(readFileSync(join(directory, '.scannerwork', 'report-task.txt'), 'utf8'), config); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export type QualityCheck = (input: { original: string; patched: string; directory: string; targetFile: string; quality: Quality; save: () => void }) => Promise<Quality>;

export const scanQuality: QualityCheck = async ({ original, patched, directory, targetFile, quality, save }) => {
  async function advance(scan: Scan, checkout: string, label: 'baseline' | 'patched', config: SonarConfig) {
    if (scan.complete || (scan.problem?.retryAfter ?? 0) > Date.now()) return;
    const work = join(directory, label);
    try {
      delete scan.problem;
      if (!scan.taskId) {
        scan.taskId = receipt(work, config);
        if (!scan.taskId) {
          // No known receipt after submission: don't blindly upload again on resume.
          if (scan.submitted) throw new SonarError('submission-unconfirmed');
          mkdirSync(work, { recursive: true, mode: 0o700 });
          await snapshot(checkout, work, config.token);
          writeFileSync(join(work, 'sonar-project.properties'), [
            `sonar.organization=${config.organization}`, `sonar.projectKey=${config.project}`, `sonar.host.url=${sonarHost}`,
            'sonar.sources=source', 'sonar.sourceEncoding=UTF-8',
          ].join('\n') + '\n');
          scan.submitted = true;
          save();
          await launchScanner(work, config.token);
          scan.taskId = receipt(work, config);
        }
        if (!scan.taskId) throw new SonarError('missing-task-id');
        save();
      }
      await sonarClient(config).complete(scan, save);
    } catch (error) {
      scan.problem = problem(error);
      save();
    }
  }
  try {
    const config = sonarConfig(process.env);
    if (!config) throw new SonarError('upload-not-configured');
    const scope = `${config.organization}/${config.project}`;
    if (quality.scope && scope !== quality.scope) throw new SonarError('project-changed');
    quality.scope = scope;
    await advance(quality.baseline, original, 'baseline', config);
    if (quality.baseline.complete) await advance(quality.patched, patched, 'patched', config);
    return evaluateQuality(quality, targetFile);
  } catch (error) {
    return { ...quality, status: 'pending', patched: { ...quality.patched, problem: problem(error) }, handoff: null, newIssues: null };
  }
};

function problem(error: unknown) {
  return error instanceof SonarError ? { code: error.code, retryAfter: error.retryAfter } : { code: 'local-analysis-error' };
}
