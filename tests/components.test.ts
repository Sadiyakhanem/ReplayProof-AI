import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { ingestRepository, repositoryRef, repositoryUrl } from '../src/ingest.js';
import { command, type Command } from '../src/process.js';
import { probeSandbox, sandboxImage } from '../src/sandbox.js';
import { discoverTargets } from '../src/discovery.js';
import { fixtureRepo, tempDir } from './fixture.js';

test('ingestion checks out a branch, pins its hash and does not move on retry', async t => {
  const source = fixtureRepo(t);
  const directory = join(tempDir(t), 'checkout with spaces');
  let pin: string | null = null;
  const ingest = (ref: string) => ingestRepository({ url: source.url, ref, directory, pinnedCommit: pin, pin: value => { pin = value; } });
  assert.equal(await ingest('main'), source.commit);
  assert.equal(pin, source.commit);
  assert.match(readFileSync(join(directory, 'app.js'), 'utf8'), /db.insert/);
  const unpublishedPin = join(tempDir(t), 'published-before-pin');
  await assert.rejects(ingestRepository({ url: source.url, ref: 'main', directory: unpublishedPin, pinnedCommit: null,
    pin: () => { throw new Error('interrupted before pin'); } }), /interrupted before pin/);
  writeFileSync(join(source.directory, 'app.js'), 'different commit\n');
  source.git('commit', '-qam', 'Move branch');
  assert.notEqual(source.git('rev-parse', 'HEAD'), source.commit);
  assert.equal(await ingestRepository({ url: source.url, ref: 'main', directory: unpublishedPin, pinnedCommit: null,
    pin: value => { assert.equal(value, source.commit); } }), source.commit);
  assert.equal(await ingest('main'), source.commit);
  assert.match(readFileSync(join(directory, 'app.js'), 'utf8'), /db.insert/);
  assert.equal(await ingestRepository({ url: source.url, ref: source.commit, directory: join(tempDir(t), 'by hash'), pinnedCommit: null, pin: () => {} }), source.commit);
});

test('rejects unsupported transports, credentials, and ref argument injection', () => {
  for (const value of ['ext::command', 'ssh://example.com/a', 'https://user:pass@example.com/r', 'file://server/share', 'https://example.com/r#ref']) {
    assert.throws(() => repositoryUrl(value), /URL|HTTPS/);
  }
  for (const value of ['--upload-pack=x', 'main;exit', 'main:other', 'HEAD~1', 'refs/tags/v1', 'main..other', 'main@{1}']) {
    assert.throws(() => repositoryRef(value), /branch name/);
  }
});

test('discovery finds test metadata and candidate operations', t => {
  const source = fixtureRepo(t);
  mkdirSync(join(source.directory, 'nested'));
  writeFileSync(join(source.directory, 'nested', 'package.json'), '{');
  const report = discoverTargets(source.directory);
  assert.deepEqual(report.manifests[0].testScripts.map(script => script.name), ['test', 'test:unit']);
  assert.equal(report.manifests[1].warning, 'Invalid package.json');
  assert.deepEqual(report.testFiles, ['app.test.js']);
  assert.deepEqual(new Set(report.candidates.map(candidate => candidate.category)), new Set([
    'database-write', 'asynchronous-operation', 'file-persistence', 'retry', 'state-transition',
  ]));
  assert(report.candidates.every(candidate => candidate.classification === 'candidate-risk' && candidate.path === 'app.js'));
  assert.deepEqual(report.confirmedBugs, []);
});

test('test-file detection respects path-segment and filename boundaries', t => {
  const root = tempDir(t);
  const tests = ['tests/helper.js', 'nested/spec/helper.js', '__tests__/helper.js', 'nested/test_probe.ts', 'test_root.py', 'nested/worker.SPEC.cjs', 'worker_test.py', 'worker.test.js'];
  const unrelated = ['contest/helper.js', 'nested/specimen/helper.js', 'nested/attest_probe.ts', 'worker_test.extra.py', 'worker.test.js.txt'];
  for (const file of [...tests, ...unrelated]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
  assert.deepEqual(new Set(discoverTargets(root).testFiles), new Set(tests));
});

test('discovery does not follow directory symlinks', t => {
  const checkout = tempDir(t);
  const external = tempDir(t);
  writeFileSync(join(external, 'outside.js'), 'writeFile("secret");');
  try {
    symlinkSync(external, join(checkout, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('Creating a directory symlink/junction is not permitted in this environment');
    return;
  }
  assert.deepEqual(discoverTargets(checkout).topLevel, []);
});

test('sandbox requests isolation and removes only its labelled container, including after failure', async () => {
  const runId = randomUUID();
  const own = 'a'.repeat(64);
  const unrelated = 'b'.repeat(64);
  const name = `replayproof-${runId}`;
  const calls: string[][] = [];
  let exists = true;
  const runner: Command = async (program, args, options) => {
    assert.equal(program, 'docker');
    assert(options.timeout <= 20_000);
    calls.push(args);
    if (args[0] === 'context') return 'npipe:////./pipe/dockerDesktopLinuxEngine';
    if (args[0] === 'info') return 'linux';
    if (args[1] === 'ls') {
      assert(args.includes(`label=com.replayproof.run=${runId}`));
      return `${unrelated} unrelated\n${exists ? `${own} ${name}` : ''}`;
    }
    if (args[1] === 'rm') { assert.equal(args.at(-1), own); exists = false; return own; }
    if (args[1] === 'inspect') return `sha256:${'c'.repeat(64)}`;
    if (args[1] === 'create') { exists = true; return own; }
    if (args[1] === 'start') throw new Error('controlled container failure');
    throw new Error('Unexpected invocation');
  };
  await assert.rejects(probeSandbox(runId, 'C:/work area/checkout', runner), /controlled container failure/);
  const lifecycle = calls.filter(args => args[0] !== 'context');
  assert.deepEqual(lifecycle.map(args => args.slice(0, 2).join(' ')), [
    'info --format', 'container ls', 'container rm', 'image inspect', 'container create', 'container start', 'container ls', 'container rm',
  ]);
  const create = lifecycle[4];
  assert(create.includes(`sha256:${'c'.repeat(64)}`));
  for (const flag of ['--network=none', '--read-only', '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--cpus=0.5', '--memory=128m', '--pull=never']) {
    assert(create.includes(flag));
  }
  assert(!create.some(value => /docker\.sock|--privileged/.test(value)));
  assert.equal(create[create.indexOf('--mount') + 1], 'type=bind,source=C:/work area/checkout,target=/repo,readonly');
});

test('Docker Desktop / Linux daemon lifecycle with the real sandbox image', async t => {
  try {
    if (await command('docker', ['info', '--format', '{{.OSType}}'], { timeout: 10_000 }) !== 'linux') {
      t.skip('Requires Docker Linux container mode'); return;
    }
    await command('docker', ['image', 'inspect', sandboxImage], { timeout: 10_000 });
  } catch (error) { t.skip(String(error)); return; }
  const source = fixtureRepo(t);
  const checkout = join(tempDir(t), 'checkout');
  await ingestRepository({ url: source.url, ref: 'HEAD', directory: checkout, pinnedCommit: null, pin: () => {} });
  const runId = randomUUID();
  await probeSandbox(runId, checkout);
  const remaining = await command('docker', ['ps', '-aq', '--filter', `label=com.replayproof.run=${runId}`], { timeout: 10_000 });
  assert.equal(remaining, '');
});
