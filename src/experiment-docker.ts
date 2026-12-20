import { spawn } from 'node:child_process';
import { toolEnvironment, trustedTool } from '../scripts/trusted-tools.mjs';
import { command, CommandTimeout, type Command } from './process.js';
import { requireLocalDocker } from './sandbox.js';
import { runIdPattern } from './checkpoints.js';
import type { ProcessEvidence } from './experiments.js';

export const experimentImage = 'node:22-alpine';
const ownership = 'com.replayproof.experiment';
const maxLogBytes = 64 * 1024;
const proxyFlags = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY']
  .flatMap(key => ['--env', `${key}=`, '--env', `${key.toLowerCase()}=`]);

const docker = (args: string[], timeout = 10_000) => command('docker', args, { timeout });

export async function nodeImage(pinned?: string): Promise<string> {
  await requireLocalDocker();
  const reference = pinned ?? experimentImage;
  if (pinned && !/^sha256:[a-f0-9]{64}$/.test(pinned)) throw new Error('Invalid pinned Node image ID');
  const id = await docker(['image', 'inspect', '--format', '{{.Id}}', reference]);
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || (pinned && id !== pinned)) throw new Error('Could not resolve the required local Node image');
  return id;
}

export function checkedBind(directory: string, target: '/repo' | '/input'): string {
  if (/[,"\r\n]/.test(directory)) throw new Error('Unsupported Docker bind path (comma, quote, or newline)');
  return `type=bind,source=${directory},target=${target},readonly`;
}

export class ExperimentDocker {
  private readonly prefix: string;
  private readonly label: string;

  constructor(id: string, private readonly image: string) {
    if (!runIdPattern.test(id) || !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Invalid Docker experiment identity');
    this.prefix = `rp-exp-${id}-`;
    this.label = `${ownership}=${id}`;
  }

  async clean(): Promise<void> {
    const ids = await docker(['container', 'ls', '-a', '--no-trunc', '--filter', `label=${this.label}`, '--format', '{{.ID}} {{.Names}}']);
    for (const row of ids.split(/\r?\n/)) {
      const [id, name] = row.split(' ');
      if (/^[a-f0-9]{64}$/.test(id) && name === `${this.prefix}work`) await docker(['container', 'rm', '--force', id]);
    }
    const volumes = await docker(['volume', 'ls', '--filter', `label=${this.label}`, '--format', '{{.Name}}']);
    const names = new Set(['deps', 'base', 'first', 'second'].map(value => this.prefix + value));
    for (const volume of volumes.split(/\r?\n/)) {
      if (names.has(volume)) await docker(['volume', 'rm', volume]);
    }
  }

  async volume(kind: 'deps' | 'base' | 'first' | 'second'): Promise<string> {
    const name = this.prefix + kind;
    await docker(['volume', 'create', '--driver', 'local', '--label', this.label, name]);
    const value = await docker(['volume', 'inspect', '--format', `{{index .Labels "${ownership}"}}`, name]);
    if (`${ownership}=${value}` !== this.label) throw new Error('Docker volume is not owned by this experiment');
    return name;
  }

  async run(options: {
    phase: string; args: string[]; mounts: string[]; nodePath?: string; onlinePreparation?: boolean;
    marker?: string; timeoutMs: number; workdir?: '/repo';
    dialogue?: (line: string, reply: (message: string) => void) => void;
  }): Promise<ProcessEvidence> {
    const id = await docker([
      'container', 'create', '--pull=never', '--name', `${this.prefix}work`, '--label', this.label,
      `--network=${options.onlinePreparation ? 'bridge' : 'none'}`, '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--user=1000:1000', '--cpus=0.5', '--memory=256m',
      '--memory-swap=256m', '--pids-limit=64', '--ulimit', 'fsize=16777216:16777216',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m', '--log-driver=local', '--log-opt', 'max-size=1m',
      '--log-opt', 'max-file=1', '--log-opt', 'compress=false', '--env', 'HOME=/home/node', ...proxyFlags,
      ...(options.nodePath ? ['--env', `NODE_PATH=${options.nodePath}`] : []),
      ...(options.workdir ? ['--workdir', options.workdir] : []),
      ...options.mounts.flatMap(mount => ['--mount', mount]),
      ...(options.dialogue ? ['--interactive'] : []),
      '--entrypoint', '/usr/local/bin/node', this.image, ...options.args,
    ]);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid Docker container ID');
    try {
      return await attach(id, options);
    } finally {
      await docker(['container', 'rm', '--force', id]);
    }
  }
}

export async function inspectExitStatus(id: string, run: Command = command): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid Docker container ID');
  const inspect = () => run('docker', ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', id], { timeout: 10_000 });
  try { return await inspect(); }
  catch (error) {
    if (!(error instanceof CommandTimeout)) throw error;
    // Retry only the read, never container start or fault injection.
    return inspect();
  }
}

async function attach(id: string, options: { phase: string; marker?: string; timeoutMs: number;
  dialogue?: (line: string, reply: (message: string) => void) => void }): Promise<ProcessEvidence> {
  const tool = trustedTool('docker');
  const child = spawn(tool.file, ['container', 'start', '--attach', ...(options.dialogue ? ['--interactive'] : []), id], {
    env: toolEnvironment(tool, process.env), windowsHide: true, shell: false, stdio: [options.dialogue ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (!child.stdout || !child.stderr) {
    child.kill();
    throw new Error('Docker attach did not provide output streams');
  }
  const control: { stop: ProcessEvidence['stop'] } = { stop: 'normal' };
  let killing: Promise<void> | undefined;
  let killAcknowledged = false;
  const terminate = (reason: ProcessEvidence['stop']) => {
    if (control.stop !== 'normal') return;
    control.stop = reason;
    killing = docker(['container', 'kill', '--signal=KILL', id], 5_000).then(() => { killAcknowledged = true; }, () => { child.kill(); });
  };
  child.stdin?.on('error', () => {});
  const reply = (message: string) => {
    if (control.stop === 'normal' && child.stdin?.writable) child.stdin.write(`${message}\n`);
  };
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let used = 0;
  let partial = '';
  function collect(target: Buffer[], chunk: Buffer): void {
    const remaining = maxLogBytes - used;
    if (remaining > 0) target.push(chunk.subarray(0, remaining));
    used += chunk.length;
    if (used > maxLogBytes) terminate('output-limit');
    if (target === stdout && (options.marker || options.dialogue) && control.stop === 'normal') {
      const lines = (partial + chunk.toString('utf8')).split('\n');
      partial = lines.pop() ?? '';
      if (options.marker && lines.some(line => line.trimEnd() === options.marker)) terminate('injected-kill');
      if (options.dialogue) for (const line of lines) options.dialogue(line.replace(/\r$/, ''), reply);
    }
  }
  child.stdout.on('data', chunk => collect(stdout, chunk));
  child.stderr.on('data', chunk => collect(stderr, chunk));
  const timer = setTimeout(() => terminate('timeout'), options.timeoutMs);
  const deadline = setTimeout(() => child.kill(), options.timeoutMs + 7_000);
  try {
    const attachExit = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    await killing;
    const { stop } = control;
    if (stop === 'injected-kill' && !killAcknowledged) throw new Error('Docker did not acknowledge the fault injection');
    const details = await inspectExitStatus(id);
    const match = /^exited (\d+)$/.exec(details);
    if (!match && stop === 'normal') {
      const diagnostic = Buffer.concat(stderr).toString('utf8').trim().slice(0, 2000);
      throw new Error(`Container ${options.phase} did not exit (${details}; attach exit ${attachExit}): ${diagnostic}`);
    }
    return { phase: options.phase, stop, exitCode: match ? Number(match[1]) : -1,
      stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
  }
}
