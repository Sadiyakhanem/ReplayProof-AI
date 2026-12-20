import { ExperimentDocker, checkedBind, nodeImage } from './experiment-docker.js';
import { prepareDependencies } from './experiment-dependencies.js';
import type { ExperimentDefinition, ExperimentExecution, ProcessEvidence, TrialEvidence } from './experiments.js';

interface State { valid: boolean; seed: number; retry: number }

function readState(stdout: string): State | null {
  const lines = stdout.split(/\r?\n/).filter(line => line.startsWith('REPLAYPROOF_STATE '));
  if (lines.length !== 1) return null;
  try {
    const parsed = JSON.parse(lines[0].slice('REPLAYPROOF_STATE '.length));
    if (!parsed || typeof parsed.valid !== 'boolean' || !Number.isSafeInteger(parsed.seed) || parsed.seed < 0 ||
        !Number.isSafeInteger(parsed.retry) || parsed.retry < 0) return null;
    return { valid: parsed.valid, seed: parsed.seed, retry: parsed.retry };
  } catch { return null; }
}

function check(state: State, retry: number | null): string[] {
  if (!state.valid) return ['corrupted-persistence'];
  const problems: string[] = [];
  if (state.seed !== 1) problems.push(state.seed === 0 ? 'lost-acknowledged-state' : 'duplicate-acknowledged-operation');
  if (retry !== null && state.retry !== retry) problems.push(state.retry < retry ? 'lost-retried-operation' : 'duplicate-retried-operation');
  return problems;
}

const succeeded = (result: ProcessEvidence) => result.stop === 'normal' && result.exitCode === 0;

export async function executeExperiment(jobId: string, checkout: string, directory: string, spec: ExperimentDefinition, pinnedImage?: string, pin?: (id: string) => void, originalOracle?: string): Promise<ExperimentExecution> {
  const imageId = await nodeImage(pinnedImage);
  pin?.(imageId);
  const docker = new ExperimentDocker(jobId, imageId);
  const checkoutBind = checkedBind(checkout, '/repo');
  await docker.clean();
  try {
    const deps = await docker.volume('deps');
    const preparation = await prepareDependencies(docker, checkout, directory, deps);
    const evidence: ExperimentExecution = { imageId, preparation, baseline: null, trials: [] };
    if (!succeeded(preparation)) return evidence;
    async function runTrial(kind: 'base' | 'first' | 'second'): Promise<TrialEvidence> {
      const state = await docker.volume(kind);
      const phases: ProcessEvidence[] = [];
      const violations = new Set<string>();
      const incomplete = (reason: string): TrialEvidence => ({ phases, violations: [...violations].sort(), incomplete: reason });
      const done = (): TrialEvidence => ({ phases, violations: [...violations].sort(), incomplete: null });
      async function invoke(phase: string, args: string[], marker?: string) {
        const inspectOriginal = originalOracle && args[0] === 'inspect';
        const result = await docker.run({ phase, timeoutMs: spec.timeoutMs, marker,
          args: ['--', `${inspectOriginal ? '/input' : '/repo'}/${spec.workload.entry}`, ...args], nodePath: '/deps/deps/node_modules',
          mounts: [inspectOriginal ? checkedBind(originalOracle, '/input') : checkoutBind, `type=volume,source=${deps},target=/deps,readonly`, `type=volume,source=${state},target=/home/node`],
        });
        phases.push(result);
        return result;
      }
      const apply = (phase: string, operation: 'seed' | 'retry', mode = 'normal') => invoke(phase, ['apply', operation, mode], mode === 'pause' ? spec.workload.synchronization : undefined);
      async function inspect(phase: string) {
        const result = await invoke(phase, ['inspect']);
        return succeeded(result) ? readState(result.stdout) : null;
      }
      const empty = await inspect('inspect-initial');
      if (!empty || !empty.valid || empty.seed !== 0 || empty.retry !== 0) return incomplete('invalid or nonempty initial state');
      if (!succeeded(await apply('acknowledged-operation', 'seed'))) return incomplete('acknowledged operation did not succeed');
      const before = await inspect('inspect-before-fault');
      if (!before || !before.valid || before.seed !== 1 || before.retry !== 0) return incomplete('prior operation was not persisted exactly once');
      if (kind === 'base') {
        if (!succeeded(await apply('baseline-operation', 'retry')) || !succeeded(await apply('baseline-repeat', 'retry'))) return incomplete('baseline workload failed');
      } else {
        const killed = await apply('kill-at-durable-effect', 'retry', 'pause');
        if (killed.stop !== 'injected-kill' || killed.exitCode !== 137) return incomplete(`fault was not observed as intended (${killed.stop}, ${killed.exitCode})`);
        const interrupted = await inspect('inspect-after-kill');
        if (!interrupted) return incomplete('state adapter did not report after kill');
        for (const violation of check(interrupted, originalOracle ? 1 : null)) violations.add(violation);
        const retry = await apply('recovery-retry', 'retry');
        if (retry.stop !== 'normal' || retry.exitCode >= 125) return incomplete('retry timed out or was terminated');
        if (retry.exitCode !== 0) violations.add('recovery-process-failed');
      }
      const after = await inspect('inspect-final');
      if (!after) return incomplete('state adapter did not report after recovery');
      for (const violation of check(after, 1)) violations.add(violation);
      return done();
    }
    evidence.baseline = await runTrial('base');
    if (!evidence.baseline.incomplete && !evidence.baseline.violations.length) {
      evidence.trials.push(await runTrial('first'), await runTrial('second'));
    }
    return evidence;
  } finally {
    await docker.clean();
  }
}
