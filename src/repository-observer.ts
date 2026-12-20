import { createHash, randomBytes } from 'node:crypto';
import { ExperimentDocker, checkedBind } from './experiment-docker.js';
import { assertRepositoryFile, deadlineTarget } from './repository-probe.js';

export const observerVersion = 'retry-deadline-stdio-v1';
const cases = ['original-deadline', 'control', 'retry', 'permanent', 'deadline-1', 'deadline-2'] as const;
type Case = typeof cases[number];
type Outcome = 'returned' | 'deadline' | 'permanent' | 'invalid' | 'inconclusive';
const expected: Record<Case, Outcome> = {
  'original-deadline': 'returned', control: 'returned', retry: 'returned', permanent: 'permanent',
  'deadline-1': 'deadline', 'deadline-2': 'deadline',
};

export interface ObserverBinding { commit: string; image: string; patchHash: string }
export interface ObserverEvidence extends ObserverBinding {
  observer: typeof observerVersion;
  observedAt: string;
  observations: { case: Case; outcome: Outcome }[];
}

export const repositoryPatchHash = (diff: string) => createHash('sha256').update(diff).digest('hex');

export function observerVerdict(value: unknown, binding: ObserverBinding): 'passed' | 'failed' | 'inconclusive' | 'invalid' {
  if (value == null) return 'inconclusive';
  const evidence = value as Partial<ObserverEvidence>;
  if (evidence.observer !== observerVersion || evidence.commit !== binding.commit || evidence.image !== binding.image ||
      evidence.patchHash !== binding.patchHash || typeof evidence.observedAt !== 'string' || !Number.isFinite(Date.parse(evidence.observedAt)) ||
      !Array.isArray(evidence.observations) || evidence.observations.length !== cases.length ||
      evidence.observations.some((item, i) => !item || item.case !== cases[i] ||
        !['returned', 'deadline', 'permanent', 'invalid', 'inconclusive'].includes(item.outcome))) return 'invalid';
  if (evidence.observations.some(item => item.outcome === 'invalid')) return 'invalid';
  if (evidence.observations.some(item => item.outcome === 'inconclusive')) return 'inconclusive';
  return evidence.observations.every(item => item.outcome === expected[item.case]) ? 'passed' : 'failed';
}

// This adapter only exposes calls and API responses. It never evaluates a case or receives the expected result.
// The host controls when each dependency call returns, and judges all observations outside Docker.
const applicationAdapter = `
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const next = lines.next.bind(lines);
const emit = process.stdout.write.bind(process.stdout);
const send = (message) => emit(JSON.stringify(message) + '\\n');
const receive = async () => JSON.parse((await next()).value);
try {
  const { retry, RetryTimeoutError } = await import('/repo/src/index.js');
  if (typeof retry !== 'function' || typeof RetryTimeoutError !== 'function') throw new Error('API missing');
  send(['ready']);
  const options = await receive();
  const value = await retry(async () => {
    send(['call']);
    const [kind, value] = await receive();
    if (kind === 'return') return value;
    throw Object.assign(new Error(value), kind === 'transient' ? { code: 'ECONNRESET' } : { status: 400 });
  }, options).then(value => ['return', value], error => error instanceof RetryTimeoutError
    ? ['deadline'] : ['error', error?.status, error?.message]);
  send(value);
} finally { input.close(); process.stdin.destroy(); }
`;

async function observeCase(docker: ExperimentDocker, checkout: string, name: Case): Promise<Outcome> {
  const slow = name.includes('deadline');
  const nonce = randomBytes(16).toString('hex');
  const budgetMs = name === 'deadline-2' ? 160 : 100;
  let callAt = 0;
  let entered = 0;
  let ready = false;
  let released = false;
  let invalid = false;
  let outcome: Outcome | undefined;
  let release: ReturnType<typeof setTimeout> | undefined;
  try {
    const process = await docker.run({ phase: `observe-${name}`, timeoutMs: 8_000, workdir: '/repo',
      args: ['--input-type=module', '-e', applicationAdapter], mounts: [checkedBind(checkout, '/repo')],
      dialogue: (line, write) => {
        if (invalid || outcome) { invalid = true; return; }
        let message: unknown;
        try { message = JSON.parse(line); } catch { invalid = true; return; }
        if (!Array.isArray(message)) { invalid = true; return; }
        const send = (data: unknown) => write(JSON.stringify(data));
        if (!ready && message.length === 1 && message[0] === 'ready') {
          ready = true;
          send({ retries: slow || name === 'control' ? 0 : 1, baseMs: 0, maxElapsedMs: slow ? budgetMs : 3_000, idempotent: true });
        } else if (ready && message.length === 1 && message[0] === 'call' && ++entered <= (name === 'retry' ? 2 : 1)) {
          if (slow) {
            callAt = performance.now();
            release = setTimeout(() => { released = true; send(['return', nonce]); }, 850);
          } else if (name === 'permanent') send(['permanent', nonce]);
          else if (name === 'retry' && entered === 1) send(['transient', nonce]);
          else { released = true; send(['return', nonce]); }
        } else if (ready && entered === (name === 'retry' ? 2 : 1)) {
          if (released && message.length === 2 && message[0] === 'return' && message[1] === nonce) outcome = 'returned';
          else if (slow && !released && message.length === 1 && message[0] === 'deadline') {
            // Allow transport jitter, but never accept an immediate rejection as deadline evidence.
            outcome = performance.now() - callAt >= budgetMs / 2 ? 'deadline' : 'inconclusive';
          }
          else if (name === 'permanent' && message.length === 3 && message[0] === 'error' && message[1] === 400 && message[2] === nonce) outcome = 'permanent';
          else invalid = true;
          clearTimeout(release);
        } else invalid = true;
      },
    });
    if (invalid) return 'invalid';
    if (process.stop !== 'normal' || process.exitCode !== 0 || !outcome) return 'inconclusive';
    if (!process.stdout.endsWith('\n')) return 'invalid';
    return outcome;
  } finally { clearTimeout(release); }
}

export async function observeRepositoryPatch(input: ObserverBinding & { id: string; original: string; patched: string }): Promise<ObserverEvidence> {
  const { id, original, patched, commit, image, patchHash } = input;
  assertRepositoryFile(original, deadlineTarget);
  assertRepositoryFile(patched, deadlineTarget);
  const docker = new ExperimentDocker(id, image);
  const observations: ObserverEvidence['observations'] = [];
  await docker.clean();
  try {
    for (const name of cases) {
      const outcome = await observeCase(docker, name === 'original-deadline' ? original : patched, name);
      observations.push({ case: name, outcome });
    }
    return { observer: observerVersion, observedAt: new Date().toISOString(), commit, image, patchHash, observations };
  } finally { await docker.clean(); }
}
