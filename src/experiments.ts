import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InvestigationReport } from './discovery.js';

export const experimentId = 'commit-once-after-kill';
const contractFile = 'replayproof.experiment.json';
const relevant = new Set(['database-write', 'file-persistence', 'retry', 'state-transition']);

export interface ExperimentDefinition {
  id: string;
  targetFile: string;
  candidateLines: number[];
  hypothesis: string;
  workload: { entry: string; priorOperation: 'seed'; interruptedOperation: 'retry'; synchronization: 'REPLAYPROOF_READY' };
  faultType: 'kill-at-durable-effect-and-restart';
  expectedInvariant: string;
  timeoutMs: number;
  replay: string[];
}

export interface ExperimentPlan {
  supported: ExperimentDefinition | null;
  unsupported: { path: string; line: number; category: string; reason: string }[];
  reason: string | null;
}

export function readMetadata(root: string, name: string): Record<string, unknown> | undefined {
  const path = join(root, name);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) throw new Error(`Unsafe or oversized ${name}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected a JSON object in ${name}`);
  return value as Record<string, unknown>;
}

export function planExperiment(root: string, report: InvestigationReport, replay: string[]): ExperimentPlan {
  let supported: ExperimentDefinition | null = null;
  let reason: string | null = null;
  try {
    const contract = readMetadata(root, contractFile);
    if (!contract) throw new Error(`No opt-in ${contractFile} contract`);
    const { entry, version, timeoutMs } = contract;
    if (version !== 1 || typeof entry !== 'string' || !/^[a-zA-Z0-9_-]+\.cjs$/.test(entry) ||
        typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
      throw new Error('Expected contract v1, a root-level .cjs entry, and timeoutMs between 500 and 30000');
    }
    const target = lstatSync(join(root, entry));
    if (!target.isFile() || target.isSymbolicLink()) throw new Error('Experiment entry is not a regular file');
    const candidateLines = [...new Set(report.candidates.filter(c => c.path === entry && relevant.has(c.category)).map(c => c.line))];
    if (!candidateLines.length) throw new Error('The contract entry does not match a discovered persistence or retry candidate');
    supported = {
      id: experimentId, targetFile: entry, candidateLines,
      hypothesis: 'A durable effect written before acknowledgement may be lost or applied twice on restart and retry.',
      workload: { entry, priorOperation: 'seed', interruptedOperation: 'retry', synchronization: 'REPLAYPROOF_READY' },
      faultType: 'kill-at-durable-effect-and-restart',
      expectedInvariant: 'The persisted state is readable and valid; seed and retry each have exactly one effect after recovery.',
      timeoutMs, replay,
    };
  } catch (error) {
    reason = error instanceof Error ? error.message : 'Invalid experiment contract';
  }
  return {
    supported, reason,
    unsupported: report.candidates.filter(c => c.path !== supported?.targetFile || !relevant.has(c.category)).map(c => ({
      path: c.path, line: c.line, category: c.category,
      reason: reason ?? 'No supported invariant or synchronization point for this candidate',
    })),
  };
}

export interface ProcessEvidence {
  phase: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  stop: 'normal' | 'injected-kill' | 'timeout' | 'output-limit';
}

export interface TrialEvidence {
  phases: ProcessEvidence[];
  violations: string[];
  incomplete: string | null;
}

export interface ExperimentExecution {
  imageId: string;
  preparation: ProcessEvidence;
  baseline: TrialEvidence | null;
  trials: TrialEvidence[];
}

export function classify(execution: ExperimentExecution | null) {
  if (!execution) return { status: 'unsupported', violations: [] as string[] } as const;
  const { preparation, baseline, trials } = execution;
  const usable = preparation.exitCode === 0 && preparation.stop === 'normal' && baseline && !baseline.incomplete && !baseline.violations.length;
  if (!usable || trials.length !== 2 || trials.some(trial => trial.incomplete)) {
    return { status: 'inconclusive', violations: [] as string[] } as const;
  }
  const violations = trials[0].violations;
  if (violations.length && JSON.stringify(violations) === JSON.stringify(trials[1].violations)) {
    return { status: 'confirmed', violations } as const;
  }
  if (trials.some(trial => trial.violations.length)) return { status: 'not-reproduced', violations: [] as string[] } as const;
  return { status: 'passed', violations: [] as string[] } as const;
}
