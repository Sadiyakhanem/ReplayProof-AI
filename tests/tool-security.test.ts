import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolEnvironment, trustedTool } from '../scripts/trusted-tools.mjs';
import { command } from '../src/process.js';
import { tempDir } from './fixture.js';

const windows = process.platform === 'win32';
const gitName = windows ? 'git.exe' : 'git';

function fixtureScript(t: TestContext) {
  const root = tempDir(t);
  const assets = ['scripts/crash-fixture.mjs', 'scripts/trusted-tools.mjs', 'tests/fixtures/crash-workload.cjs', 'tests/fixtures/workload.test.cjs'];
  for (const file of assets) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(new URL(`../../${file}`, import.meta.url), destination);
  }
  const run = (args: string[], env = process.env, cwd = root) => {
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'crash-fixture.mjs'), ...args], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    if (result.error) throw result.error;
    return result;
  };
  return { root, run };
}

test('fixture CLI rejects path forms, option-like values, and extra arguments before creating files', t => {
  const { root, run } = fixtureScript(t);
  for (const args of [[], ['../corrected'], ['..\\vulnerable'], [join(root, 'corrected')], ['--help'], ['vulnerable', '--']]) {
    const result = run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, '');
  }
  assert(!existsSync(join(root, 'data')));
});

for (const linkedParent of ['data', 'fixtures']) {
  test(`fixture CLI refuses redirected ${linkedParent} directory`, t => {
    const { root, run } = fixtureScript(t);
    const outside = tempDir(t);
    const data = join(root, 'data');
    if (linkedParent === 'fixtures') mkdirSync(data, { mode: 0o700 });
    try {
      symlinkSync(outside, linkedParent === 'data' ? data : join(data, 'fixtures'), windows ? 'junction' : 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      t.skip('Creating junctions or directory symlinks is not permitted');
      return;
    }
    const result = run(['corrected']);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /not a link or redirect/);
    assert.deepEqual(readdirSync(outside), []);
  });
}

test('both fixture variants commit only the fixed files despite poisoned cwd, PATH and Git environment', async t => {
  const script = fileURLToPath(new URL('../../scripts/crash-fixture.mjs', import.meta.url));
  const root = realpathSync(join(dirname(script), '..'));
  const shadow = tempDir(t);
  writeFileSync(join(shadow, gitName), 'Not an executable', { mode: 0o700 });
  const rogueGitDir = join(shadow, 'other-repository');
  const path = [shadow, '.', 'relative-tools', ''].join(delimiter);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
    PATH: path, GIT_DIR: rogueGitDir, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true' };
  for (const kind of ['vulnerable', 'corrected']) {
    const result = spawnSync(process.execPath, [script, kind], { cwd: shadow, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.fixture, kind);
    const cwd = fileURLToPath(receipt.url);
    assert.equal(dirname(cwd), join(root, 'data', 'fixtures'));
    assert(basename(cwd).startsWith(`${kind}-`));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    assert.equal(await command('git', ['rev-parse', 'HEAD'], { cwd, timeout: 10_000 }), receipt.commit);
    assert.equal(await command('git', ['ls-tree', '--name-only', 'HEAD'], { cwd, timeout: 10_000 }),
      'replayproof.experiment.json\nworkload.cjs\nworkload.test.cjs');
    const workload = readFileSync(join(cwd, 'workload.cjs'), 'utf8');
    assert.doesNotMatch(workload, /useSeparateAcknowledgement|__REPLAYPROOF_LEDGER__/);
    assert(workload.includes(kind === 'vulnerable' ? 'const seen = read(acknowledgementsPath)' : 'const seen = read(effectsPath)'));
  }
  assert(!existsSync(rogueGitDir));
});

test('host tools ignore PATH entries and reject invalid explicit executable paths without falling back', t => {
  const shadow = tempDir(t);
  for (const toolName of ['git', 'docker', 'tirion'] as const) {
    const setting = `REPLAYPROOF_${toolName.toUpperCase()}_EXECUTABLE`;
    const candidate = join(shadow, windows ? `${toolName}.exe` : toolName);
    writeFileSync(candidate, 'Not an executable', { mode: 0o700 });
    const env = { ...process.env, [setting]: undefined, PATH: shadow, Path: shadow };
    assert.throws(() => trustedTool(toolName, { ...env, [setting]: `.${windows ? '\\' : '/'}${basename(candidate)}` }), /absolute local native executable/);
    assert.throws(() => trustedTool(toolName, { ...env, [setting]: join(shadow, 'missing.exe') }), /Trusted .* executable not found/);
    if (windows) assert.throws(() => trustedTool(toolName, { ...env, [setting]: join(shadow, 'tool.cmd') }), /native executable/);
    try {
      const selected = trustedTool(toolName, env);
      assert(isAbsolute(selected.file));
      assert.notEqual(selected.file, candidate);
      assert(!selected.path.split(delimiter).includes(shadow));
    } catch (error) {
      if (toolName === 'git') throw error;
      assert.match(String(error), /Trusted .* executable not found/);
    }
    const explicit = trustedTool(toolName, { ...env, [setting]: process.execPath });
    const childEnv = toolEnvironment(explicit, env);
    assert.equal(explicit.file, process.execPath);
    assert.equal(childEnv.PATH, explicit.path);
    assert(!Object.hasOwn(childEnv, 'Path'));
    assert(!childEnv.PATH.split(delimiter).includes(shadow));
  }
});
