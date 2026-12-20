import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const kind = process.argv[2];
if (process.argv.length !== 3 || !['vulnerable', 'corrected'].includes(kind)) {
  console.error('Usage: node scripts/crash-fixture.mjs vulnerable|corrected');
  process.exit(2);
}

const parent = fileURLToPath(new URL('../data/fixtures/', import.meta.url));
mkdirSync(parent, { recursive: true });
const directory = mkdtempSync(join(parent, `${kind}-`));
const template = readFileSync(new URL('../tests/fixtures/crash-workload.cjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
// Emit one implementation, not a switch that exposes the other fixture's implementation.
const source = template.replace('const useSeparateAcknowledgement = __REPLAYPROOF_LEDGER__;\n', '')
  .replace('useSeparateAcknowledgement ? acknowledgementsPath : effectsPath', kind === 'vulnerable' ? 'acknowledgementsPath' : 'effectsPath')
  .replace(kind === 'vulnerable' ? '} else if (useSeparateAcknowledgement) {' : ' else if (useSeparateAcknowledgement) {\n      persist(acknowledgementsPath, operation);\n    }', kind === 'vulnerable' ? '} else {' : '')
  .replace(kind === 'corrected' ? "const acknowledgementsPath = join(root, 'acknowledged.log');\n" : /^$/u, '');
writeFileSync(join(directory, 'workload.cjs'), source);
writeFileSync(join(directory, 'replayproof.experiment.json'), JSON.stringify({ version: 1, entry: 'workload.cjs', timeoutMs: 12_000 }));
const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.git/no-hooks', ...args], {
  cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 10_000,
}).trim();
git('init', '--quiet', '--initial-branch=main', '--template=');
copyFileSync(new URL('../tests/fixtures/workload.test.cjs', import.meta.url), join(directory, 'workload.test.cjs'));
git('add', '--', 'workload.cjs', 'workload.test.cjs', 'replayproof.experiment.json');
git('-c', 'user.name=ReplayProof fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Controlled ${kind} validation fixture`);
console.log(JSON.stringify({ fixture: kind, url: pathToFileURL(directory).href, commit: git('rev-parse', 'HEAD') }));
