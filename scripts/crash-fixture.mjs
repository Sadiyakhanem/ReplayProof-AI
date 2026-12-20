import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedGitEnvironment, trustedTool } from './trusted-tools.mjs';

function fixtureKind() {
  if (process.argv.length === 3) {
    switch (process.argv[2]) {
      case 'vulnerable': return { name: 'vulnerable', prefix: 'vulnerable-', message: 'Controlled vulnerable validation fixture' };
      case 'corrected': return { name: 'corrected', prefix: 'corrected-', message: 'Controlled corrected validation fixture' };
    }
  }
  console.error('Usage: node scripts/crash-fixture.mjs vulnerable|corrected');
  process.exit(2);
}

function ensureDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync(path)) !== '' ||
      (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
    throw new Error('Expected a private fixture directory, not a link or redirect');
  }
}

const fixture = fixtureKind();
const kind = fixture.name;
const tool = trustedTool('git');
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const data = join(root, 'data');
const parent = join(data, 'fixtures');
ensureDirectory(data);
ensureDirectory(parent);
const directory = mkdtempSync(join(parent, fixture.prefix));
const template = readFileSync(new URL('../tests/fixtures/crash-workload.cjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
// Emit one implementation, not a switch that exposes the other fixture's implementation.
const source = template.replace('const useSeparateAcknowledgement = __REPLAYPROOF_LEDGER__;\n', '')
  .replace('useSeparateAcknowledgement ? acknowledgementsPath : effectsPath', kind === 'vulnerable' ? 'acknowledgementsPath' : 'effectsPath')
  .replace(kind === 'vulnerable' ? '} else if (useSeparateAcknowledgement) {' : ' else if (useSeparateAcknowledgement) {\n      persist(acknowledgementsPath, operation);\n    }', kind === 'vulnerable' ? '} else {' : '')
  .replace(kind === 'corrected' ? "const acknowledgementsPath = join(root, 'acknowledged.log');\n" : /^$/u, '');
writeFileSync(join(directory, 'workload.cjs'), source);
writeFileSync(join(directory, 'replayproof.experiment.json'), JSON.stringify({ version: 1, entry: 'workload.cjs', timeoutMs: 12_000 }));
const gitOptions = { cwd: directory, env: isolatedGitEnvironment(tool, directory), encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000 };
const gitConfig = ['-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=.git/no-hooks'];
execFileSync(tool.file, [...gitConfig, 'init', '--quiet', '--initial-branch=main', '--template='], gitOptions);
copyFileSync(new URL('../tests/fixtures/workload.test.cjs', import.meta.url), join(directory, 'workload.test.cjs'));
execFileSync(tool.file, [...gitConfig, 'add', '--', 'workload.cjs', 'workload.test.cjs', 'replayproof.experiment.json'], gitOptions);
execFileSync(tool.file, [...gitConfig, '-c', 'user.name=ReplayProof fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', fixture.message], gitOptions);
const commit = execFileSync(tool.file, [...gitConfig, 'rev-parse', '--verify', 'HEAD^{commit}'], gitOptions).trim();
console.log(JSON.stringify({ fixture: kind, url: pathToFileURL(directory).href, commit }));
