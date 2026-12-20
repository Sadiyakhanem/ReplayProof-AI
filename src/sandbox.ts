import { command, type Command } from './process.js';

export const sandboxImage = 'alpine:3.22';
const ownerLabel = 'com.replayproof.run';

export async function requireLocalDocker(run: Command = command): Promise<void> {
  const docker = (args: string[]) => run('docker', args, { timeout: 10_000 });
  let engine: string;
  try {
    const endpoint = !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST
      ? process.env.DOCKER_HOST
      : await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
    if (!/^(?:unix:\/\/\/(?!\/)|npipe:\/\/\/\/\.\/pipe\/)/i.test(endpoint)) {
      throw new Error('Only a local Unix socket or Windows named pipe is supported');
    }
    engine = await docker(['info', '--format', '{{.OSType}}']);
  } catch (cause) {
    throw new Error(`Docker is unavailable; start Docker Desktop or a local Linux engine. ${String(cause)}`, { cause });
  }
  if (engine !== 'linux') throw new Error('ReplayProof requires Docker in Linux container mode');
}

export async function probeSandbox(runId: string, checkout: string, run: Command = command): Promise<void> {
  if (!/^[a-f0-9-]{36}$/.test(runId) || /[,"\r\n]/.test(checkout)) {
    throw new Error('Invalid Docker run ID or checkout path (commas and quotes are unsupported)');
  }
  await requireLocalDocker(run);
  const docker = (args: string[], timeout = 10_000) => run('docker', args, { timeout });
  const name = `replayproof-${runId}`;
  const ownership = `${ownerLabel}=${runId}`;
  async function cleanOwnedContainer(): Promise<void> {
    const rows = await docker(['container', 'ls', '--all', '--no-trunc', '--filter', `label=${ownership}`, '--format', '{{.ID}} {{.Names}}']);
    for (const row of rows.split(/\r?\n/)) {
      const [id, found] = row.split(/\s+/);
      if (found === name && /^[a-f0-9]{64}$/.test(id)) await docker(['container', 'rm', '--force', id]);
    }
  }

  await cleanOwnedContainer();
  try {
    let imageId: string;
    try {
      imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', sandboxImage]);
    } catch (cause) {
      throw new Error(`Sandbox image is not available locally; run docker pull ${sandboxImage} first`, { cause });
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('Docker did not return a valid sandbox image ID');
    const proxyFlags = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY']
      .flatMap(key => ['--env', `${key}=`, '--env', `${key.toLowerCase()}=`]);
    const id = await docker([
      'container', 'create', '--pull=never', '--name', name, '--label', ownership,
      '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--cpus=0.5', '--memory=128m', '--memory-swap=128m', '--pids-limit=32',
      '--mount', `type=bind,source=${checkout},target=/repo,readonly`, ...proxyFlags,
      '--entrypoint', '/bin/busybox', imageId, 'timeout', '10', '/bin/busybox', 'test', '-r', '/repo',
    ]);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Docker did not return a valid container ID');
    await docker(['container', 'start', '--attach', id], 20_000);
  } catch (error) {
    try {
      await cleanOwnedContainer();
    } catch (cleanup) {
      throw new Error(`${String(error)}; sandbox cleanup also failed: ${String(cleanup)}`, { cause: error });
    }
    throw error;
  }
  await cleanOwnedContainer();
}
