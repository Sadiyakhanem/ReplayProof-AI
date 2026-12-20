import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow } from '@future-agi/omega-core/workflow';
import { OmegaRuntime } from '@future-agi/omega-core';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Checkpoints, runIdPattern, steps, withRunLock, type Step } from './checkpoints.js';
import { discoverTargets, type InvestigationReport } from './discovery.js';
import { ingestRepository } from './ingest.js';
import { ExecutionLogger } from './logger.js';
import { probeSandbox } from './sandbox.js';
import { errorText } from './process.js';

const graph: AgentWorkflow = {
  id: 'replayproof-investigation', name: 'ReplayProof repository investigation', version: '1',
  entryNodeIds: ['ingest'], outputNodeId: 'discover',
  nodes: steps.map(id => ({ id, kind: 'tool', config: { tool: `replayproof_${id}`, arguments: {} } })),
  edges: steps.slice(1).map((target, index) => ({ id: `next-${target}`, source: steps[index], target })),
};

export interface InvestigationOperations {
  ingest: typeof ingestRepository;
  sandbox: typeof probeSandbox;
  discover: typeof discoverTargets;
}

const defaultOperations: Readonly<InvestigationOperations> = {
  ingest: ingestRepository, sandbox: probeSandbox, discover: discoverTargets,
};

export async function investigate(
  store: Checkpoints,
  workspace: string,
  id: string,
  operations: Readonly<InvestigationOperations> = defaultOperations,
) {
  if (!runIdPattern.test(id)) throw new Error('Invalid ReplayProof run ID');
  store.run(id);
  const directory = join(workspace, 'runs', id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return withRunLock(join(directory, 'process-lock.sqlite'), async () => {
    if (store.run(id).status === 'succeeded') return store.snapshot(id);
    const logger = new ExecutionLogger(join(directory, 'logs'), console.error);
    const checkout = join(directory, 'checkout');
    const requireCheckout = () => {
      const info = lstatSync(checkout);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected an existing ReplayProof checkout directory');
    };
    const actions: Record<Step, () => Promise<InvestigationReport | undefined>> = {
      ingest: async () => {
        const run = store.run(id);
        await operations.ingest({ url: run.url, ref: run.ref, directory: checkout, pinnedCommit: run.commit_hash, pin: commit => store.pin(id, commit) });
        return undefined;
      },
      sandbox: async () => { requireCheckout(); await operations.sandbox(id, checkout); return undefined; },
      discover: async () => { requireCheckout(); return operations.discover(checkout); },
    };
    store.begin(id);
    try {
      const issues = validateAgentWorkflow(graph);
      if (issues.length) throw new Error(`Invalid Omega workflow: ${JSON.stringify(issues)}`);
      const runtime = new OmegaRuntime();
      let failedStep: string | undefined;
      for (const step of steps) {
        runtime.tools.register({
          name: `replayproof_${step}`, description: `Run ReplayProof ${step}`, mutating: true,
          annotations: { idempotent: true }, inputSchema: { type: 'object', additionalProperties: false },
          execute: async () => {
            try {
              const attempt = store.startStep(id, step);
              if (attempt === null) return { step, status: 'already-completed' };
              let report: InvestigationReport | undefined;
              try {
                logger.log('INFO', `Starting ${step}`);
                report = await actions[step]();
              } catch (error) {
                store.finishStep(id, step, attempt, { failure: errorText(error) });
                throw error;
              }
              store.finishStep(id, step, attempt, { report });
              logger.log('CHECKPOINT', `Saved ${step}`);
              return { step, status: 'completed' };
            } catch (error) {
              failedStep = `${step}: ${errorText(error)}`;
              throw error;
            }
          },
        });
      }
      const runner = new AgentWorkflowRunner({
        runtime, journal: false, durability: 'sync',
        onCheckpoint: (checkpoint, context) => store.noteOmega(id, context.workflowRunId, checkpoint),
      });
      const result = await runner.run(graph, { input: null, sessionId: id });
      if (result.status !== 'succeeded') throw new Error(failedStep ?? `Omega workflow ended with status: ${result.status}`);
      store.finish(id);
      return store.snapshot(id);
    } catch (error) {
      store.finish(id, errorText(error));
      throw error;
    }
  });
}
