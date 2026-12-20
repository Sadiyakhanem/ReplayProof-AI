import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const windows = process.platform === 'win32';
const localAbsolute = path => windows ? /^[a-z]:[\\/]/i.test(path ?? '') : isAbsolute(path ?? '');
const systemPath = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const unixTools = ['/usr/local/bin', '/opt/homebrew/bin', '/opt/local/bin', ...systemPath];

/** @param {string | undefined} root @param {...string} parts */
function under(root, ...parts) {
  return root && localAbsolute(root) ? [join(root, ...parts)] : [];
}

/**
 * Only operator-owned install locations and explicit operator configuration are trusted.
 * Neither an inherited PATH nor the child's working directory participates in lookup.
 * @param {'git' | 'docker' | 'tirion'} name
 * @param {NodeJS.ProcessEnv} [env]
 */
export function trustedTool(name, env = process.env) {
  const setting = `REPLAYPROOF_${name.toUpperCase()}_EXECUTABLE`;
  const override = env[setting];
  const executable = windows ? `${name}.exe` : name;
  const installDirs = windows ? {
    git: ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap(key =>
      under(env[key], ...(key === 'LOCALAPPDATA' ? ['Programs', 'Git', 'cmd'] : ['Git', 'cmd']))),
    docker: under(env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin'),
    tirion: [...under(env.LOCALAPPDATA, 'Programs', 'tirion'), ...under(env.ProgramFiles, 'Tirion')],
  }[name] : {
    git: unixTools,
    docker: [...unixTools, '/Applications/Docker.app/Contents/Resources/bin', '/snap/bin'],
    tirion: [...under(homedir(), '.local', 'bin'), ...unixTools],
  }[name];
  if (override !== undefined && (!localAbsolute(override) || (windows && !/\.exe$/i.test(override)))) {
    throw new Error(`${setting} must name an absolute local native executable`);
  }
  const candidates = override === undefined ? installDirs.map(dir => join(dir, executable)) : [override];
  for (const candidate of candidates) {
    if (dirname(candidate).includes(delimiter)) continue;
    try {
      const file = realpathSync(candidate);
      if (!localAbsolute(file) || dirname(file).includes(delimiter) || !statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      // Keep the installed basename (e.g. a packaged CLI symlink can dispatch on argv[0]).
      const dirs = [dirname(candidate), dirname(file), ...(windows
        ? under(env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows', 'System32') : systemPath)];
      const path = [...new Set(dirs.filter(dir => !dir.includes(delimiter)))].join(delimiter);
      return { file: candidate, path };
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error?.code)) throw error;
    }
  }
  throw new Error(`Trusted ${name} executable not found; install it in a standard location or set ${setting}`);
}

/** @param {{path: string}} tool @param {NodeJS.ProcessEnv} env */
export function toolEnvironment(tool, env) {
  const child = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !['PATH', 'NODEFAULTCURRENTDIRECTORYINEXEPATH'].includes(key.toUpperCase())));
  return { ...child, PATH: tool.path, ...(windows ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}) };
}

/** @param {{path: string}} tool @param {string} directory */
export function isolatedGitEnvironment(tool, directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())));
  return toolEnvironment(tool, { ...env, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(directory, '.git', 'replayproof-no-global-config'),
    GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' });
}
