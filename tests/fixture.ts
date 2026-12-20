import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import type { TestContext } from 'node:test';
import { isolatedGitEnvironment, trustedTool } from '../scripts/trusted-tools.mjs';

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'replayproof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function fixtureRepo(t: TestContext) {
  const directory = tempDir(t);
  const tool = trustedTool('git');
  const env = isolatedGitEnvironment(tool, directory);
  const git = (...args: string[]) => execFileSync(tool.file, ['-c', 'core.hooksPath=.git/no-hooks', '-c', 'core.fsmonitor=false', ...args],
    { cwd: directory, env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000 }).trim();
  git('init', '--quiet', '--initial-branch=main', '--template=');
  git('config', 'user.name', 'ReplayProof fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', 'test:unit': 'node --test unit', start: 'node app.js' } }));
  writeFileSync(join(directory, 'app.js'), 'async function run() {\n  await db.insert({});\n  writeFile("result", "ok");\n  retry(run);\n  state = "done";\n}\n');
  writeFileSync(join(directory, 'app.test.js'), '/* fixture test metadata, never executed */\n');
  git('add', '--', '.');
  git('commit', '--quiet', '-m', 'Initial fixture');
  return { directory, git, url: pathToFileURL(directory).href, commit: git('rev-parse', 'HEAD') };
}
