import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMetadata } from './experiments.js';
import { checkedBind, type ExperimentDocker } from './experiment-docker.js';

const version = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const name = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/;
const registry = 'https://registry.npmjs.org/';

export function installationMetadata(checkout: string) {
  const source = readMetadata(checkout, 'package.json');
  if (source?.workspaces || source?.optionalDependencies || source?.overrides || source?.bundledDependencies || source?.bundleDependencies) {
    throw new Error('Workspaces, optional dependencies, overrides and bundles are unsupported in experiment preparation');
  }
  const deps = source?.dependencies ?? {};
  if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) throw new Error('Invalid dependencies');
  const dependencies = Object.fromEntries(Object.entries(deps));
  for (const [key, value] of Object.entries(dependencies)) {
    if (!name.test(key) || typeof value !== 'string' || !version.test(value)) throw new Error('Experiment dependencies must be exact public registry versions');
  }
  const manifest = { name: 'replayproof-preparation', version: '1.0.0', private: true, dependencies };
  const online = Object.keys(dependencies).length > 0;
  const packages: Record<string, unknown> = { '': manifest };
  if (online) {
    const lock = readMetadata(checkout, 'package-lock.json');
    if (lock?.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
      throw new Error('Experiment dependencies require a version 3 npm lockfile');
    }
    let count = 0;
    for (const [path, unknownEntry] of Object.entries(lock.packages)) {
      if (path === '') continue;
      if (++count > 128 || !path.startsWith('node_modules/') || !path.split('/').every(part => /^[a-zA-Z0-9@_.-]+$/.test(part) && part !== '.' && part !== '..') ||
          !unknownEntry || typeof unknownEntry !== 'object' || Array.isArray(unknownEntry)) throw new Error('Unsupported npm lock entry');
      const entry = unknownEntry as Record<string, unknown>;
      const url = typeof entry.resolved === 'string' ? URL.parse(entry.resolved) : null;
      if (entry.link || !url || url.origin !== 'https://registry.npmjs.org' || url.username || url.password || url.search || url.hash ||
          !url.pathname.endsWith('.tgz') || typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity) ||
          typeof entry.version !== 'string' || !version.test(entry.version)) throw new Error('Only integrity-locked npm registry tarballs are supported');
      const references = entry.dependencies ?? {};
      if (typeof references !== 'object' || references === null || Array.isArray(references) ||
          Object.entries(references).some(([key, value]) => !name.test(key) || typeof value !== 'string' || !/^[0-9xX*~^<>=| .+-]{1,80}$/.test(value))) {
        throw new Error('Only registry semver dependencies are supported in npm lock entries');
      }
      packages[path] = { version: entry.version, resolved: url.href, integrity: entry.integrity,
        dependencies: references, dev: entry.dev === true, optional: entry.optional === true, peer: entry.peer === true };
    }
  }
  return { manifest, lock: { name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true, packages }, online };
}

const installScript = `
const fs = require('node:fs');
const cp = require('node:child_process');
fs.mkdirSync('/home/node/deps', {recursive: true});
for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync('/input/' + name, '/home/node/deps/' + name);
const result = cp.spawnSync('/usr/local/bin/npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=${registry}', '--fetch-retries=0', ...(process.argv[1] === 'offline' ? ['--offline'] : [])], {cwd: '/home/node/deps', stdio: 'inherit'});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`;

export async function prepareDependencies(docker: ExperimentDocker, checkout: string, directory: string, volume: string) {
  const metadata = installationMetadata(checkout);
  const path = mkdtempSync(join(directory, 'prep-'));
  try {
    chmodSync(path, 0o755);
    writeFileSync(join(path, 'package.json'), JSON.stringify(metadata.manifest), { mode: 0o644 });
    writeFileSync(join(path, 'package-lock.json'), JSON.stringify(metadata.lock), { mode: 0o644 });
    return await docker.run({ phase: 'dependency-preparation', args: ['-e', installScript, metadata.online ? 'online' : 'offline'],
      mounts: [checkedBind(path, '/input'), `type=volume,source=${volume},target=/home/node`],
      onlinePreparation: metadata.online, timeoutMs: 60_000 });
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}
