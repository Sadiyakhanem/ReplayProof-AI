import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow } from '@future-agi/omega-core/workflow';
import { OmegaRuntime } from '@future-agi/omega-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Checkpoints, runIdPattern, withRunLock } from './checkpoints.js';
import { assertShareable, repairPrompt, repairSource, tirionRepair, type RepairAgent } from './repair-agent.js';
import { putPatch, verifyRepair } from './repair-verification.js';
import type { RepairState } from './repair-store.js';
import { errorText } from './process.js';
import { scanQuality, type QualityCheck } from './sonar-scan.js';

const ids = ['repair-1', 'verify-1', 'quality-1', 'repair-2', 'verify-2', 'quality-2', 'decision'] as const;
const graph: AgentWorkflow = {
  id: 'replayproof-repair', name: 'Isolated repair and verification', version: '2', entryNodeIds: [ids[0]], outputNodeId: 'decision',
  nodes: ids.map(id => ({ id, kind: 'tool', config: { tool: id.replace('-', '_'), arguments: {} } })),
  edges: ids.slice(1).map((target, index) => ({ id: `next-${target}`, source: ids[index], target })),
};

export function repairReport(store: Checkpoints, id: string) {
  const repair = store.repairs.get(id);
  if (!repair) throw new Error('No repair job exists for this experiment');
  const job = store.experiments.get(id);
  const repository = store.run(job.run_id);
  return { schemaVersion: 1, experimentId: id, repository: { commit: repository.commit_hash },
    original: { result: job.validate, image: job.pinned_image, experiment: job.plan?.supported, execution: job.execute?.evidence },
    ...repair, decision: repair.decision ?? 'pending', attempts: repair.attempts.map(({ source: _source, ...attempt }) => attempt) };
}

type RepairVerifier = (input: Parameters<typeof verifyRepair>[0]) => Promise<{ accepted: boolean; reason: string; [key: string]: unknown }>;

function compactFeedback(verification: RepairState['attempts'][number]['verification']) {
  if (!verification) return null;
  const detailed = verification as Awaited<ReturnType<typeof verifyRepair>>;
  return { reason: verification.reason, verdict: detailed.verdict,
    trials: detailed.evidence?.trials.map(trial => ({ violations: trial.violations, incomplete: trial.incomplete,
      phases: trial.phases.map(({ phase, exitCode, stop }) => ({ phase, exitCode, stop })) })),
    tests: [detailed.testBefore, detailed.testAfter].filter(Boolean).map(result => ({ phase: result?.phase, exitCode: result?.exitCode, stop: result?.stop })) };
}

export async function repairWorkflow(store: Checkpoints, workspace: string, id: string, agent: RepairAgent = tirionRepair, verify: RepairVerifier = verifyRepair,
  qualityCheck: QualityCheck = scanQuality, qualityOnly = false) {
  if (!runIdPattern.test(id)) throw new Error('Invalid experiment job ID');
  const job = store.experiments.get(id);
  const run = store.snapshot(job.run_id);
  const spec = job.plan?.supported;
  const before = job.execute?.evidence;
  const commit = run.run.commit_hash;
  const image = job.pinned_image;
  if (job.status !== 'succeeded' || job.validate?.status !== 'confirmed' || !spec || !before || !commit || !image || !run.report) {
    throw new Error('Repair requires a completed experiment with a confirmed failure');
  }
  const files = run.report.testFiles;
  if (!files.length) throw new Error('Repair requires existing target tests for before/after verification');
  const original = join(workspace, 'runs', run.run.id, 'checkout');
  const directory = join(workspace, 'runs', run.run.id, 'repairs', id);
  const agentDirectory = join(directory, 'agent');
  mkdirSync(agentDirectory, { recursive: true, mode: 0o700 });
  return withRunLock(join(directory, 'process-lock.sqlite'), async () => {
    const state: RepairState = store.repairs.get(id) ?? { profile: 'chatgpt', status: 'running', stage: null, attempts: [], events: [], omega: [] };
    if (state.decision === 'accepted' || state.decision === 'rejected' || state.status === 'rejected') return repairReport(store, id);
    if (qualityOnly && !state.attempts.some(attempt => attempt.verification?.accepted)) {
      throw new Error('Quality-only resume requires a previously functionally verified proposal');
    }
    const save = () => store.repairs.save(id, state);
    const event = (stage: string, outcome: string) => state.events.push({ stage, outcome, time: new Date().toISOString() });
    if (state.stage) event(state.stage, 'interrupted');
    state.status = 'running';
    state.stage = null;
    save();
    const runtime = new OmegaRuntime();
    let failure: string | undefined;
    for (const stage of ids) {
      const index = stage.endsWith('1') ? 0 : 1;
      runtime.tools.register({ name: stage.replace('-', '_'), description: stage,
        inputSchema: { type: 'object', additionalProperties: false }, execute: async () => {
          if (stage === 'decision') {
            const last = state.attempts.at(-1);
            const accepted = state.attempts.some(attempt => attempt.verification?.accepted === true &&
              attempt.quality?.status === 'passed' && attempt.quality.patched.gate?.status === 'OK' && attempt.quality.patched.analysisId);
            state.decision = accepted ? 'accepted' : last?.verification?.accepted
              ? last.quality?.status === 'failed' && (state.attempts.length === 2 || !last.quality.handoff) ? 'rejected' : 'pending'
              : state.attempts.length === 2 && last?.verification ? 'rejected' : 'pending';
            event(stage, state.decision);
            save();
            return { status: state.decision };
          }
          const previous = state.attempts[index - 1];
          if (previous?.verification?.accepted && !(previous.quality?.status === 'failed' && previous.quality.handoff)) return { status: 'skipped' };
          if (qualityOnly && !stage.startsWith('quality')) return { status: 'skipped' };
          if (stage.startsWith('quality') && !state.attempts[index]?.verification?.accepted) return { status: 'skipped' };
          const started = Date.now();
          state.stage = stage;
          save();
          try {
            if (stage.startsWith('repair')) {
              const attempt = state.attempts[index] ??= { prompt: repairPrompt({ file: spec.targetFile,
                source: repairSource(original, spec.targetFile), commit,
                evidence: { invariant: spec.expectedInvariant, workload: spec.workload, fault: spec.faultType, timeoutMs: spec.timeoutMs,
                  reproduction: spec.replay.slice(0, 4), violations: job.validate?.violations, trials: before.trials.map(trial => ({
                    violations: trial.violations, phases: trial.phases.map(phase => ({ phase: phase.phase, stop: phase.stop, exitCode: phase.exitCode })) })) },
                previous: previous ? { diff: previous.diff, verification: compactFeedback(previous.verification), sonar: previous.quality?.handoff } : null,
              }) };
              save();
              if (attempt.source === undefined) {
                const source = await agent(attempt.prompt, agentDirectory, state.profile);
                assertShareable(source);
                attempt.source = source;
                attempt.generationMs = Date.now() - started;
              }
            } else if (stage.startsWith('quality')) {
              const attempt = state.attempts[index];
              if (attempt.quality?.status !== 'passed' && attempt.quality?.status !== 'failed') {
                if (!attempt.source || !attempt.diff) throw new Error('Verified proposal is missing source or diff');
                const qualityDir = join(directory, `quality-${index + 1}`);
                const scan = attempt.quality ??= { status: 'pending', baseline: {}, patched: {}, newIssues: null, handoff: null };
                // Rebuild from the saved proposal, not a mutable prior verification checkout.
                const patch = await putPatch(original, join(directory, `scan-input-${index + 1}`), commit, spec.targetFile, attempt.source);
                if (patch.diff !== attempt.diff) throw new Error('Quality input differs from the functionally verified patch');
                attempt.quality = await qualityCheck({ original, patched: patch.checkout, directory: qualityDir, targetFile: spec.targetFile, quality: scan, save });
                if (attempt.quality?.handoff) event(stage, 'sonar-handoff');
              }
            } else {
              const attempt = state.attempts[index];
              if (attempt.source === undefined) throw new Error('No generated source to verify');
              if (!attempt.verification) {
                const attemptDir = join(directory, `attempt-${index + 1}`);
                let patch: Awaited<ReturnType<typeof putPatch>> | undefined;
                try {
                  patch = await putPatch(original, attemptDir, commit, spec.targetFile, attempt.source);
                } catch (error) {
                  attempt.verification = { accepted: false, reason: errorText(error) };
                }
                if (patch) {
                  attempt.diff = patch.diff;
                  save();
                  attempt.verification = await verify({ id, original, patched: patch.checkout, directory: attemptDir, image, spec, testFiles: files });
                }
                attempt.verificationMs = Date.now() - started;
              }
            }
            event(stage, 'complete');
            state.stage = null;
            save();
            return { status: 'complete' };
          } catch (error) {
            failure = errorText(error);
            const attempt = state.attempts[index];
            if (attempt) {
              attempt.error = failure;
              if (stage.startsWith('repair')) attempt.generationMs = Date.now() - started;
              else if (stage.startsWith('verify')) attempt.verificationMs = Date.now() - started;
            }
            event(stage, failure);
            state.stage = null;
            save();
            throw error;
          }
        } });
    }
    if (validateAgentWorkflow(graph).length) throw new Error('Invalid repair workflow graph');
    const runner = new AgentWorkflowRunner({ runtime, journal: false, durability: 'sync', onCheckpoint: checkpoint => {
      state.omega.push({ id: checkpoint.id, phase: checkpoint.phase, time: checkpoint.createdAt });
      save();
    } });
    try {
      const result = await runner.run(graph, { input: null, sessionId: id });
      if (result.status !== 'succeeded') throw new Error(failure ?? `Omega repair ended with ${result.status}`);
      state.status = state.attempts.some(item => item.verification?.accepted) ? 'verified' : store.repairs.get(id)?.decision === 'rejected' ? 'rejected' : 'blocked';
    } catch (error) {
      state.status = 'blocked';
      save();
      throw error;
    }
    save();
    return repairReport(store, id);
  });
}
