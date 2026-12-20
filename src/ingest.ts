import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from './process.js';

const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function repositoryUrl(input: string): string {
  if (input.length > 2048 || /[\s\u0000-\u001f\u007f\\]/.test(input)) throw new Error('Invalid repository URL');
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.search || url.hash || !url.pathname || url.pathname === '/') {
    throw new Error('Expected a credential-free HTTPS URL or an explicit local file:// URL');
  }
  if (url.protocol === 'https:' && url.hostname) return url.href;
  if (url.protocol === 'file:' && !url.hostname) {
    const localPath = fileURLToPath(url);
    if (!localPath.startsWith('\\\\') && !localPath.startsWith('//')) return url.href;
  }
  throw new Error('Only HTTPS and local file:// Git URLs are supported');
}

export function repositoryRef(input: string): string {
  const branch = input.startsWith('refs/heads/') ? input.slice(11) : input;
  if (input.length > 240 || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(branch) ||
      input.startsWith('refs/') && input === branch || branch.includes('..') ||
      branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) {
    throw new Error('Expected HEAD, a branch name, or a full commit hash');
  }
  return input === 'HEAD' || commitPattern.test(input) ? input : `refs/heads/${branch}`;
}

function gitEnvironment(directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, '.git', 'replayproof-no-global-config'),
    GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1',
  };
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export async function verifyCheckout(directory: string, commit: string): Promise<void> {
  if (!commitPattern.test(commit)) throw new Error('Invalid pinned checkout commit');
  const git = (args: string[]) => command('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + join(directory, '.git', 'replayproof-no-hooks'), ...args],
    { cwd: directory, env: gitEnvironment(directory), timeout: 30_000 });
  if (await git(['rev-parse', '--verify', 'HEAD^{commit}']) !== commit ||
      await git(['status', '--porcelain', '--untracked-files=all', '--ignored=matching']) !== '') {
    throw new Error('Managed checkout differs from its pinned commit');
  }
}

export async function ingestRepository(options: {
  url: string;
  ref: string;
  directory: string;
  pinnedCommit: string | null;
  pin: (commit: string) => void;
}): Promise<string> {
  const url = repositoryUrl(options.url);
  const ref = repositoryRef(options.ref);
  const protocol = new URL(url).protocol.slice(0, -1);
  const git = (directory: string, args: string[]) => command('git', [
    '-c', 'protocol.allow=never', '-c', `protocol.${protocol}.allow=always`,
    '-c', 'http.followRedirects=false', '-c', 'core.hooksPath=' + join(directory, '.git', 'replayproof-no-hooks'),
    ...args,
  ], { cwd: directory, env: gitEnvironment(directory), timeout: 120_000 });
  if (options.pinnedCommit !== null && !commitPattern.test(options.pinnedCommit)) {
    throw new Error('Checkpoint contains an invalid Git commit hash');
  }

  const published = await lstat(options.directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const head = (directory: string) => git(directory, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (published) {
    if (!published.isDirectory() || published.isSymbolicLink()) throw new Error('Invalid existing checkout');
    const actual = await head(options.directory);
    if (!commitPattern.test(actual) || (options.pinnedCommit !== null && actual !== options.pinnedCommit)) {
      throw new Error('Existing checkout does not match the pinned commit');
    }
    // A crash after publishing but before recording the pin must not resolve a moving branch again.
    options.pin(actual);
    return actual;
  }

  const parent = dirname(options.directory);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.ingest-'));
  let renamed = false;
  try {
    await git(staging, ['init', '--quiet', '--template=']);
    await git(staging, ['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', url, options.pinnedCommit ?? ref]);
    const commit = await git(staging, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
    if (!commitPattern.test(commit) || (options.pinnedCommit !== null && commit !== options.pinnedCommit)) {
      throw new Error('Fetched commit does not match the requested pin');
    }
    await git(staging, ['checkout', '--quiet', '--detach', '--no-recurse-submodules', commit, '--']);
    const actual = await head(staging);
    if (actual !== commit) throw new Error('Checkout does not match the fetched commit');
    await chmod(staging, 0o755); // The containing run directory remains private; the sandbox sees only the mount.
    await rename(staging, options.directory);
    renamed = true;
    options.pin(actual);
    return actual;
  } finally {
    if (!renamed) await rm(staging, { recursive: true, force: true });
  }
}
