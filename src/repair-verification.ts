import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ingestRepository, verifyCheckout } from './ingest.js';
import { command } from './process.js';
import { ExperimentDocker, checkedBind, nodeImage } from './experiment-docker.js';
import { prepareDependencies } from './experiment-dependencies.js';
import { executeExperiment } from './experiment-runner.js';
import { classify, type ExperimentDefinition } from './experiments.js';
import { assertShareable, repairSource } from './repair-agent.js';

export async function putPatch(original: string, directory: string, commit: string, file: string, replacement: string,
  options: { readSource?: typeof repairSource; exactDiff?: boolean } = {}) {
  assertShareable(replacement);
  const source = (options.readSource ?? repairSource)(original, file);
  if (replacement === source || !replacement.trim() || replacement.includes('\0') || Buffer.byteLength(replacement) > 24 * 1024) {
    throw new Error('Replacement is empty, unchanged, binary, or oversized');
  }
  await verifyCheckout(original, commit);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const checkout = join(directory, 'checkout');
  await ingestRepository({ url: pathToFileURL(original).href, ref: commit, directory: checkout, pinnedCommit: commit, pin: () => {} });
  writeFileSync(join(checkout, file), replacement, 'utf8');
  const git = (args: string[], preserveOutput = false) => command('git', ['-c', 'core.fsmonitor=false', '-c', 'core.safecrlf=false', ...args],
    { cwd: checkout, timeout: 10_000, preserveOutput });
  if (await git(['status', '--porcelain', '--untracked-files=all']) !== `M ${file}`) throw new Error('Patch changed paths outside the repair target');
  const diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--', file], options.exactDiff);
  if (!diff.startsWith(`diff --git a/${file} b/${file}\n`) && !diff.startsWith(`diff --git a/${file} b/${file}\r\n`)) throw new Error('No scoped Git diff produced');
  assertShareable(diff);
  if (diff.split(/\r?\n/).some(line => /^\+(?!\+\+).*\b(?:NOSONAR|sonarignore|sonar-ignore)\b/i.test(line))) {
    throw new Error('Patch adds a SonarQube suppression');
  }
  return { checkout, diff };
}

export async function verifyRepair(input: { id: string; original: string; patched: string; directory: string; image: string; spec: ExperimentDefinition; testFiles: string[] }) {
  const { id, original, patched, directory, image, spec } = input;
  const files = input.testFiles.filter(path => /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:js|cjs|mjs)$/.test(path) && path !== spec.targetFile);
  if (files.length !== input.testFiles.length || !files.length || files.length > 64) throw new Error('Repair requires 1–64 discovered Node test files with supported paths');
  for (const file of files) {
    let current = original;
    for (const component of file.split('/')) {
      current = join(current, component);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Symlinked test paths are unsupported');
    }
    if (!lstatSync(current).isFile()) throw new Error('Discovered Node test is not a file');
  }
  const docker = new ExperimentDocker(id, await nodeImage(image));
  await docker.clean();
  let testBefore;
  let testAfter;
  try {
    const deps = await docker.volume('deps');
    const preparation = await prepareDependencies(docker, original, directory, deps);
    if (preparation.exitCode !== 0 || preparation.stop !== 'normal') return { accepted: false, reason: 'Test dependency preparation failed', preparation };
    const tests = (phase: string, path: string) => docker.run({ phase, args: ['--test', ...files.map(file => `/repo/${file}`)],
      timeoutMs: 30_000, nodePath: '/deps/deps/node_modules', mounts: [checkedBind(path, '/repo'), `type=volume,source=${deps},target=/deps,readonly`] });
    testBefore = await tests('original-tests', original);
    if (testBefore.exitCode !== 0 || testBefore.stop !== 'normal') return { accepted: false, reason: 'Original target tests did not pass', testBefore };
    testAfter = await tests('patched-tests', patched);
    if (testAfter.exitCode !== 0 || testAfter.stop !== 'normal') return { accepted: false, reason: 'Patched target tests did not pass', testBefore, testAfter };
  } finally {
    await docker.clean();
  }
  const evidence = await executeExperiment(id, patched, directory, spec, image, undefined, original);
  const verdict = classify(evidence);
  return { accepted: verdict.status === 'passed', reason: verdict.status === 'passed' ? 'Target tests and both fault trials passed' : 'Original invariants did not pass both fault trials', testBefore, testAfter, evidence, verdict };
}
