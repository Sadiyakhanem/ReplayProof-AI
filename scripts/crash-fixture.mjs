import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const kind = process.argv[2];
if (process.argv.length !== 3 || !['vulnerable', 'corrected'].includes(kind)) {
  console.error('Usage: node scripts/crash-fixture.mjs vulnerable|corrected');
  process.exit(2);
}

const parent = fileURLToPath(new URL('../data/fixtures/', import.meta.url));
mkdirSync(parent, { recursive: true });
const directory = join(parent, kind);
mkdirSync(directory); // Never overwrite or modify an existing repository.
const template = readFileSync(new URL('../tests/fixtures/crash-workload.cjs', import.meta.url), 'utf8');
writeFileSync(join(directory, 'workload.cjs'), template.replace('__REPLAYPROOF_LEDGER__', String(kind === 'vulnerable')));
writeFileSync(join(directory, 'replayproof.experiment.json'), JSON.stringify({ version: 1, entry: 'workload.cjs', timeoutMs: 12_000 }));
const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.git/no-hooks', ...args], {
  cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 10_000,
}).trim();
git('init', '--quiet', '--initial-branch=main', '--template=');
git('add', '--', 'workload.cjs', 'replayproof.experiment.json');
git('-c', 'user.name=ReplayProof fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Controlled ${kind} validation fixture`);
console.log(JSON.stringify({ fixture: kind, url: pathToFileURL(directory).href, commit: git('rev-parse', 'HEAD') }));
