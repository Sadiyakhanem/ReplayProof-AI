import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow } from '@future-agi/omega-core/workflow';
import { OmegaRuntime } from '@future-agi/omega-core';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Checkpoints, runIdPattern, withRunLock } from './checkpoints.js';
import { experimentStages } from './experiment-store.js';
import { classify, planExperiment } from './experiments.js';
import { executeExperiment } from './experiment-runner.js';
import { errorText } from './process.js';
import { verifyCheckout } from './ingest.js';

const graph: AgentWorkflow = {
  id: 'replayproof-experiment', name: 'ReplayProof crash consistency experiment', version: '1',
  entryNodeIds: ['plan'], outputNodeId: 'validate',
  nodes: experimentStages.map(id => ({ id, kind: 'tool', config: { tool: `experiment_${id}`, arguments: {} } })),
  edges: experimentStages.slice(1).map((target, i) => ({ id: `next-${target}`, source: experimentStages[i], target })),
};

export function experimentReport(store: Checkpoints, id: string) {
  const evidence = store.experiments.snapshot(id);
  const run = store.run(evidence.job.run_id);
  return { schemaVersion: 1, repository: { url: run.url, ref: run.ref, commit: run.commit_hash }, ...evidence };
}

export async function runExperimentWorkflow(store: Checkpoints, workspace: string, id: string, execute = executeExperiment) {
  if (!runIdPattern.test(id)) throw new Error('Invalid experiment job ID');
  const jobs = store.experiments;
  const job = jobs.get(id);
  const run = store.snapshot(job.run_id);
  if (!run.report || !run.run.commit_hash || run.run.status !== 'succeeded') throw new Error('Run a successful Milestone 1 investigation first');
  const discovery = run.report;
  const commit = run.run.commit_hash;
  const checkout = join(workspace, 'runs', run.run.id, 'checkout');
  const directory = join(workspace, 'runs', run.run.id, 'experiments', id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return withRunLock(join(directory, 'process-lock.sqlite'), async () => {
    if (jobs.get(id).status === 'succeeded') return experimentReport(store, id);
    jobs.begin(id);
    try {
      const replay = ['node', 'dist/src/index.js', 'replay', id, '--workspace', workspace];
      const prior = job.replay_of ? jobs.get(job.replay_of) : null;
      const actions = {
        plan: async () => {
          const stat = lstatSync(checkout);
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Expected a real managed checkout');
          await verifyCheckout(checkout, commit);
          const original = prior?.plan;
          return original?.supported ? { ...original, supported: { ...original.supported, replay } } : planExperiment(checkout, discovery, replay);
        },
        execute: async () => {
          const plan = jobs.get(id).plan;
          if (!plan) throw new Error('Experiment plan is missing');
          if (!plan.supported) return { evidence: null };
          await verifyCheckout(checkout, commit);
          const image = jobs.get(id).pinned_image ?? prior?.pinned_image ?? undefined;
          return { evidence: await execute(id, checkout, directory, plan.supported, image, value => jobs.pinImage(id, value)) };
        },
        validate: async () => {
          const execution = jobs.get(id).execute;
          if (!execution) throw new Error('Experiment execution is missing');
          return classify(execution.evidence);
        },
      };
      const problems = validateAgentWorkflow(graph);
      if (problems.length) throw new Error(`Invalid experiment graph: ${JSON.stringify(problems)}`);
      const runtime = new OmegaRuntime();
      let failure: string | undefined;
      for (const stage of experimentStages) {
        runtime.tools.register({
          name: `experiment_${stage}`, description: `Run experiment ${stage}`, inputSchema: { type: 'object', additionalProperties: false },
          mutating: true, annotations: { idempotent: true }, execute: async () => {
            try {
              const attempt = jobs.start(id, stage);
              if (attempt === null) return { stage, status: 'already-completed' };
              let value: Awaited<ReturnType<typeof actions[typeof stage]>>;
              try {
                value = await actions[stage]();
              } catch (error) {
                jobs.finishStage(id, stage, attempt, { error: errorText(error) });
                throw error;
              }
              jobs.finishStage(id, stage, attempt, { value });
              return { stage, status: 'completed' };
            } catch (error) {
              failure = `${stage}: ${errorText(error)}`;
              throw error;
            }
          },
        });
      }
      const runner = new AgentWorkflowRunner({ runtime, journal: false, durability: 'sync',
        onCheckpoint: (checkpoint, context) => jobs.noteOmega(id, context.workflowRunId, checkpoint) });
      const result = await runner.run(graph, { input: null, sessionId: id });
      if (result.status !== 'succeeded') throw new Error(failure ?? `Experiment workflow ended with ${result.status}`);
      jobs.end(id);
      return experimentReport(store, id);
    } catch (error) {
      jobs.end(id, errorText(error));
      throw error;
    }
  });
}
