import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { OmegaRuntime } from '@future-agi/omega-core';
import { AgentWorkflowRunner, type AgentWorkflow } from '@future-agi/omega-core/workflow';
import { withRunLock } from './checkpoints.js';
import { campaignStatus } from './campaign.js';
import { plain, repository } from './local-campaign-cases.js';
import { readJson, saveJson, sha } from './local-campaign-quality.js';
import { behaviors, type Route } from './omega-campaign-plan.js';
import { campaignSubjects, loadCampaignSources, runProbe, type Observation, type Probe, type Subject } from './omega-live-probe.js';
import { tirionInvestigator, type Investigator, type Reply } from './omega-live-provider.js';
import { preauthorizedOmegaRepair, repairBudgetMs, requireOmegaRepairConfig } from './omega-live-repair.js';
import { toolkitTarget } from './toolkit-functional-contracts.js';
import { batchSize, campaignMs, domainVersion, domains, modelBudget, parseStrategy, requirements, type Requirement } from './m8-domains.js';
import { executeBatch, type BatchObservation } from './m8-native.js';
import { event, findingRows, nextBatch, openAdaptive, setState, settle, state, transaction, type Batch, type Finding } from './m8-adaptive-store.js';
import { adaptiveSnapshot, modelRows, writeAdaptiveEvidence } from './m8-adaptive-report.js';

export const adaptiveLivePattern = /^omega-m8-\d{8}T\d{9}Z$/;
const measurePattern = /^m8-throughput-\d{8}T\d{9}Z$/;
const maxBatchMs = 30_000;
const primary: Route = { profile: 'chatgpt' };
const backup: Route = { profile: 'google', model: 'gemini-3.5-flash-lite' };
const marks = [0, 8, 32]; // A strategy schedules many batches and never manufactures individual expected results.
const stages = ['requirements-analysis', 'strategy-generation', 'adaptive-follow-up', 'batched-execution', 'result-analysis', 'regression-verification', 'scoped-repair', 'final-reporting'] as const;
type Stage = typeof stages[number];
type Action = { stage: Stage; execute: () => unknown | Promise<unknown> };

async function omega(db: DatabaseSync, actions: Action[], lane: Requirement | null = null) {
  const runtime = new OmegaRuntime();
  for (const { stage, execute } of actions) runtime.tools.register({ name: stage, description: `M8 ${stage}`, mutating: true,
    inputSchema: { type: 'object', additionalProperties: false }, execute: async () => {
      event(db, stage, 'handoff', lane);
      await execute();
      return { checkpointed: true };
    } });
  const nodes = actions.map(({ stage }) => ({ id: stage, kind: 'tool' as const, config: { tool: stage, arguments: {} } }));
  const graph: AgentWorkflow = { id: 'm8-adaptive', version: '1', name: 'M8 adaptive testing', entryNodeIds: [nodes[0].id],
    outputNodeId: nodes.at(-1)!.id, nodes,
    edges: nodes.slice(1).map((node, i) => ({ id: `step-${i}`, source: nodes[i].id, target: node.id })) };
  const journey = await new AgentWorkflowRunner({ runtime, journal: false, durability: 'sync',
    onCheckpoint: record => event(db, actions[0].stage, 'omega-checkpoint', lane, 0, { phase: record.phase, checkpoint: record.id }) })
    .run(graph, { input: null, sessionId: randomUUID() });
  if (journey.status !== 'succeeded') throw new Error('Omega did not complete the checkpointed stage');
}

function verifyScanner() {
  const windows = process.platform === 'win32';
  const command = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : 'sonar-scanner';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/TOKEN|API_KEY|CREDENTIAL|SECRET/i.test(key)));
  const scan = spawnSync(command, windows ? ['/d', '/c', 'sonar-scanner.bat', '--version'] : ['--version'],
    { env, stdio: 'ignore', timeout: 30_000, windowsHide: true });
  if (scan.error || scan.status !== 0) throw new Error('SonarScanner is unavailable in the worker terminal');
}

type Options = { id: string; data: string; evidence: string; measurement?: number; gemini?: boolean;
  // Test seam for restricted integration tests. The production CLI never substitutes an investigator or scanner.
  open?: typeof tirionInvestigator; scanner?: () => void; windowMs?: number; sourceData?: string };

function sourcesFor(data: string) {
  return new Map(requirements.map(lane => {
    const subject = campaignSubjects.find(entry => entry.symbol === behaviors[lane].subject && entry.revision === toolkitTarget.revision);
    if (!subject) throw new Error('Unrecognized pinned requirement');
    return [lane, { subject, files: loadCampaignSources(data, subject, 'es-toolkit-expanded', lane === 'clamp-upper-only') }] as const;
  }));
}

const istOffset = 330 * 60_000;
export function providerCutoff(start: number) {
  const day = 86_400_000;
  return Math.floor((start + istOffset) / day) * day - istOffset + (19 * 60 + 30) * 60_000;
}

type Transient = 'rate-limited' | 'service-unavailable';
const transient = (reply: Reply): reply is Reply & { status: Transient } => reply.allowFallback === true &&
  (reply.status === 'rate-limited' || reply.status === 'service-unavailable');
const activeRoute = (db: DatabaseSync) => state<string>(db, 'active-route') ?? (state(db, 'switch') ? backup.profile : primary.profile);
const gptHold = (db: DatabaseSync) => state<Transient | null>(db, 'gpt-hold') ?? null;
const canUseGpt = (db: DatabaseSync) => activeRoute(db) === primary.profile && !gptHold(db) && !state(db, 'provider-block');
const recoveryDue = (db: DatabaseSync, now: number, cutoff: number) => Boolean(gptHold(db) && now >= cutoff && !state(db, 'gpt-recovery-attempted'));

function recordProviderOutcome(db: DatabaseSync, profile: string, reply: Reply, stage: Stage) {
  if (reply.status === 'rate-limited' || reply.status === 'service-unavailable') {
    event(db, stage, 'provider-limit', null, 0, { profile, status: reply.status, confirmed: transient(reply) });
  }
  if (reply.status === 'policy-refused') setState(db, 'provider-block', reply.status);
}

export async function chooseStrategy(db: DatabaseSync, investigators: Map<string, Investigator>, remaining: () => number, now = Date.now) {
  const rows = modelRows(db);
  if (rows.some(row => row.status === 'dispatched')) {
    db.prepare("UPDATE models SET status='uncertain-dispatch' WHERE status='dispatched'").run();
    setState(db, 'provider-block', 'uncertain-dispatch-no-repeat');
    event(db, 'strategy-generation', 'interrupted');
    return;
  }
  const cutoff = providerCutoff(state<number>(db, 'start') ?? now());
  const recovery = recoveryDue(db, now(), cutoff);
  const hold = gptHold(db);
  const firstFallback = hold && activeRoute(db) === primary.profile && investigators.has(backup.profile) && now() < cutoff ? hold : undefined;
  const strategyCalls = rows.length - Number(db.prepare("SELECT count(*) AS n FROM events WHERE stage='scoped-repair' AND event='provider-dispatched'").get()?.n);
  const blocked = state<string>(db, 'provider-block');
  const finalBlock = blocked && blocked !== 'rate-limited' && blocked !== 'service-unavailable';
  if (finalBlock || remaining() < 4_000 || strategyCalls >= modelBudget + Number(recovery) ||
      (!recovery && !firstFallback && (blocked || hold && (activeRoute(db) !== backup.profile || now() >= cutoff)))) return;
  const summary = db.prepare('SELECT name,passed,failed,inconclusive FROM lanes ORDER BY rowid').all();
  const prompt = 'Rank reusable domains for ordinary functional testing only. Never provide executable code, expectations, or individual test cases. ' +
    'Use boundary classes (membership, interval endpoints, threshold equality, or negative strides) and observed mismatch counts to choose requirements. ' +
    'Reply with JSON {"focus":["requirement-id"],"order":"round-robin","boundaries":[{"lane":"requirement-id","pivot":0}]} or use "focus-first". ' +
    'Suggest up to eight pivots, integers between -64 and 64, each representing a reusable boundary slice. The host owns the allowed domains, oracles, execution, and follow-up. ' +
    'Do not propose security, resource-exhaustion, cryptography, or undocumented behavior. ' + JSON.stringify({ requirements: requirements.map(lane => [lane, behaviors[lane].contract]), observed: summary });
  const switchRoute = (from: string, to: string, reason: string) => {
    const change = { from, to, reason, at: new Date(now()).toISOString() };
    setState(db, 'active-route', to);
    setState(db, 'switch', change);
    const counts = db.prepare('SELECT sum(passed) AS passed, sum(failed) AS failed FROM lanes').get();
    event(db, 'strategy-generation', 'provider-switch', null, 0, { ...change, passed: Number(counts?.passed ?? 0), failed: Number(counts?.failed ?? 0) });
  };
  const attempt = async (profile: string, switchReason?: Transient, checkingRecovery = false) => {
    const run = investigators.get(profile);
    const timeout = Math.min(90_000, remaining() - 1_000, profile === backup.profile ? cutoff - now() : Infinity);
    if (!run || timeout < 3_000) return;
    const started = performance.now();
    const id = transaction(db, () => {
      const dispatch = Number(db.prepare("INSERT INTO models(profile,status) VALUES(?,'dispatched')").run(profile).lastInsertRowid);
      if (switchReason) switchRoute(primary.profile, profile, switchReason);
      if (checkingRecovery) {
        setState(db, 'gpt-recovery-attempted', true);
        event(db, 'strategy-generation', 'gpt-recovery-check', null, 0, { profile, id: dispatch, cutoff: new Date(cutoff).toISOString() });
      }
      event(db, 'strategy-generation', 'provider-dispatched', null, 0, { profile, id: dispatch });
      return dispatch;
    });
    let reply: Reply;
    try { reply = await run(prompt, timeout); }
    catch { setState(db, 'provider-block', 'uncertain-dispatch-no-repeat'); return; }
    transaction(db, () => {
      db.prepare('UPDATE models SET status=?,usage=? WHERE id=?').run(reply.status, JSON.stringify(reply.usage), id);
      event(db, 'strategy-generation', 'provider-receipt', null, performance.now() - started, { id, profile, status: reply.status });
      recordProviderOutcome(db, profile, reply, 'strategy-generation');
      if (profile === primary.profile && transient(reply)) setState(db, 'gpt-hold', reply.status);
      if (checkingRecovery) {
        event(db, 'strategy-generation', 'gpt-recovery-result', null, 0, { profile, id, status: reply.status });
        if (reply.status === 'ok') {
          if (activeRoute(db) === backup.profile) switchRoute(backup.profile, primary.profile, 'gpt-recovered');
          setState(db, 'gpt-hold', null);
          setState(db, 'provider-block', null);
        }
      }
    });
    return reply;
  };
  const profile = recovery ? primary.profile : firstFallback ? backup.profile : activeRoute(db);
  let reply = await attempt(profile, firstFallback || undefined, recovery);
  if (!reply) return;
  if (!recovery && profile === primary.profile && transient(reply) && now() < cutoff && strategyCalls + 1 < modelBudget) {
    const fallback = await attempt(backup.profile, reply.status);
    if (fallback) reply = fallback;
    else if (state(db, 'provider-block') === 'uncertain-dispatch-no-repeat') return;
  }
  if (reply.status !== 'ok') { setState(db, 'provider-block', reply.status); return; }
  setState(db, 'provider-block', null);
  const strategy = parseStrategy(reply.answer);
  if (strategy) setState(db, 'strategy', strategy);
  event(db, 'strategy-generation', strategy ? 'strategy-accepted' : 'invalid-strategy');
}

export async function investigate(db: DatabaseSync, directory: string, finding: Finding, target: { subject: Subject; files: Record<string, string> },
  remaining: () => number, config?: ReturnType<typeof requireOmegaRepairConfig>) {
  const { lane, first, second } = finding;
  if (!second || remaining() < 4_000) return;
  const root = join(directory, 'regressions', lane);
  const began = performance.now();
  const history: { stage: string; probe: Probe; observation: Observation }[] = [];
  for (const [index, probe] of [first, second].entries()) {
    const timeout = Math.min(25_000, remaining() - 1_000);
    if (timeout < 1_000) return; // Keep the finding pending at the deadline.
    const stage = `probe-${index + 1}`;
    const observation = runProbe(join(root, stage), target.subject, target.files, probe, timeout);
    history.push({ stage, probe, observation });
  }
  const confirmed = history.every(row => row.observation.verdict === 'assertion-failed' && row.observation.reportDigest);
  const canRepair = confirmed && lane === 'clamp-upper-only' && config && canUseGpt(db) && remaining() > repairBudgetMs + 1_000;
  const stateName = confirmed ? canRepair ? 'repair-pending' : 'confirmed' :
    history.some(row => row.observation.verdict === 'inconclusive') ? 'regression-inconclusive' : 'not-reproduced';
  if (canRepair) saveJson(join(root, 'repair-handoff.json'), { disposition: 'preauthorized', sourceDigest: sha(target.files[target.subject.file]),
    revision: target.subject.revision, file: target.subject.file, reports: history.map(row => ({ stage: row.stage, digest: row.observation.reportDigest })) });
  transaction(db, () => {
    db.prepare('UPDATE findings SET status=? WHERE lane=?').run(stateName, lane);
    setState(db, 'regressions', (state<number>(db, 'regressions') ?? 0) + history.filter(row => row.observation.reportDigest).length);
    event(db, 'regression-verification', confirmed ? 'confirmed' : stateName, lane, performance.now() - began,
      { cases: history.map(row => ({ verdict: row.observation.verdict, digest: row.observation.reportDigest ?? null })) });
  });
  return history;
}

export async function runAdaptive(options: Options) {
  const { id, data, evidence, measurement, gemini } = options;
  const mode = measurement === undefined ? 'campaign' : 'measurement';
  const window = options.windowMs ?? campaignMs;
  const directory = join(data, id);
  mkdirSync(directory, { recursive: true });
  plain(directory, true);
  plain(evidence, true);
  return withRunLock(join(directory, 'adaptive.lock.sqlite'), async () => {
    const db = openAdaptive(directory);
    try {
      const targets = sourcesFor(options.sourceData ?? data);
      const fingerprint = sha(JSON.stringify([domainVersion, mode, measurement, Boolean(gemini), process.version, window, batchSize, modelBudget,
        [...targets].map(([lane, target]) => [lane, target.files])]));
      const existing = state<string>(db, 'binding');
      if (existing && existing !== fingerprint) throw new Error('Adaptive run configuration or pinned inputs changed; use the original launch parameters');
      if (state(db, 'end') !== undefined) return writeAdaptiveEvidence(db, id, directory, evidence);
      if (existing) event(db, 'requirements-analysis', 'resumed');
      else transaction(db, () => {
        setState(db, 'binding', fingerprint);
        setState(db, 'mode', mode);
        setState(db, 'window', window);
        setState(db, 'start', Date.now());
        event(db, 'requirements-analysis', 'started', null, 0, { mode, revision: toolkitTarget.revision });
      });
      const remaining = () => state<number>(db, 'start')! + window - Date.now();
      const investigators = new Map<string, Investigator>();
      let config: ReturnType<typeof requireOmegaRepairConfig> | undefined;
      let termination: string | undefined;
      const cwd = join(directory, 'provider-workspace');
      if (modelRows(db).some(row => row.status === 'dispatched')) {
        db.prepare("UPDATE models SET status='uncertain-dispatch' WHERE status='dispatched'").run();
        if (state(db, 'provider-block') !== 'policy-refused') setState(db, 'provider-block', 'uncertain-dispatch-no-repeat');
        event(db, 'strategy-generation', 'interrupted');
      }
      if (state(db, 'provider-block') === 'policy-refused') termination = 'policy-refused';
      try {
        if (remaining() < 1_000) termination ??= 'deadline';
        if (!termination) await omega(db, [{ stage: 'requirements-analysis', execute: async () => {
          const start = performance.now();
          if (measurement === undefined) {
            let prerequisite = 'sonarqube-scratch-config';
            try {
              config = requireOmegaRepairConfig();
              prerequisite = 'sonarscanner';
              (options.scanner ?? verifyScanner)();
              prerequisite = 'provider-authentication';
              mkdirSync(cwd, { recursive: true });
              plain(cwd, true);
              const routes = gemini ? [primary, backup] : [primary];
              await Promise.all(routes.map(async route => investigators.set(route.profile,
                await (options.open ?? tirionInvestigator)(cwd, Math.min(25_000, Math.max(1_000, remaining() - 1_000)), route))));
            } catch {
              termination = 'runtime-prerequisite-unavailable';
              event(db, 'requirements-analysis', 'preflight-blocked', null, performance.now() - start, { prerequisite });
              setState(db, 'preflight-block', prerequisite);
              return;
            }
          }
          event(db, 'requirements-analysis', 'checkpoint', null, performance.now() - start, { requirements: requirements.length, gemini: Boolean(gemini) });
        } }]);
        const cutoff = providerCutoff(state<number>(db, 'start')!);
        let strategyWork: Promise<void> | undefined;
        let strategyError = false;
        let recoveryScheduled = false;
        let fallbackScheduled = false;
        try {
        while (!termination) {
          if (remaining() < 1_000) { termination = 'deadline'; break; }
          if (state(db, 'provider-block') === 'policy-refused') { termination = 'policy-refused'; break; }
          const done = Number(db.prepare("SELECT count(*) AS n FROM batches WHERE state<>'pending'").get()?.n);
          if (measurement !== undefined && done >= measurement) { termination = 'measurement-complete'; break; }
          if (strategyError) throw new Error('Strategy workflow failed');
          const marker = marks.find(mark => mark <= done && !state(db, `strategy-${mark}`));
          const at = Date.now();
          if (activeRoute(db) === backup.profile && at >= cutoff && !state(db, 'gemini-window-closed')) {
            transaction(db, () => {
              setState(db, 'gemini-window-closed', true);
              event(db, 'strategy-generation', 'gemini-window-closed', null, 0, { cutoff: new Date(cutoff).toISOString() });
            });
          }
          const recover = recoveryDue(db, at, cutoff) && !recoveryScheduled;
          const repairFallback = !fallbackScheduled && gptHold(db) && activeRoute(db) === primary.profile && investigators.has(backup.profile) && at < cutoff - 3_000;
          if (!strategyWork && measurement === undefined && remaining() >= 4_000 && (recover || repairFallback || marker !== undefined && !state(db, 'provider-block'))) {
            if (recover) recoveryScheduled = true;
            else if (repairFallback) fallbackScheduled = true;
            else setState(db, `strategy-${marker}`, true);
            strategyWork = omega(db, [{ stage: 'strategy-generation', execute: () => chooseStrategy(db, investigators, remaining) }])
              .catch(() => { strategyError = true; }).finally(() => { strategyWork = undefined; });
          }
          const finding = findingRows(db).find(row => row.status === 'regression-pending' || row.status === 'repair-pending' && !strategyWork);
          if (finding && !strategyWork) {
            const target = targets.get(finding.lane)!;
            // A prior regression receipt is reused by the native Omega test workflow; it does not re-run a finished stage.
            const replayable = remaining() >= 4_000;
            if (!replayable) { termination = 'deadline'; break; }
            if (finding.status === 'regression-pending') {
              await omega(db, [{ stage: 'regression-verification', execute: () => investigate(db, directory, finding, target, remaining, config) }], finding.lane);
              continue;
            }
            await omega(db, [{ stage: 'scoped-repair', execute: async () => {
              const began = performance.now();
              let status = 'blocked', gate: string | null = null;
              let nestedIdle = 0;
              const root = join(directory, 'regressions', finding.lane);
              const nested = join(root, 'scoped-repair');
              if (finding.lane === 'clamp-upper-only' && config && finding.second && canUseGpt(db) && remaining() > repairBudgetMs + 1_000) {
                const history = [finding.first, finding.second].map((probe, i) => {
                  const stage = `probe-${i + 1}`;
                  return { stage, probe, observation: runProbe(join(root, stage), target.subject, target.files, probe, 25_000) };
                });
                const result = await preauthorizedOmegaRepair(root, target.subject, target.files, history, config, {
                  propose: async (prompt, repairWorkspace) => {
                    const run = await (options.open ?? tirionInvestigator)(repairWorkspace, 25_000, primary);
                    const launch = transaction(db, () => {
                      const dispatch = Number(db.prepare("INSERT INTO models(profile,status) VALUES(?,'dispatched')").run(primary.profile).lastInsertRowid);
                      event(db, 'scoped-repair', 'provider-dispatched', finding.lane, 0, { id: dispatch, profile: primary.profile });
                      return dispatch;
                    });
                    const reply = await run(prompt, Math.min(120_000, Math.max(1_000, remaining() - 1_000)));
                    transaction(db, () => {
                      db.prepare('UPDATE models SET status=?,usage=? WHERE id=?').run(reply.status, JSON.stringify(reply.usage), launch);
                      event(db, 'scoped-repair', 'provider-receipt', finding.lane, 0, { id: launch, status: reply.status });
                      recordProviderOutcome(db, primary.profile, reply, 'scoped-repair');
                      if (transient(reply)) {
                        setState(db, 'gpt-hold', reply.status);
                        setState(db, 'provider-block', reply.status);
                      }
                    });
                    const answer = reply.answer as { source?: unknown } | null | undefined;
                    if (reply.status !== 'ok' || typeof answer?.source !== 'string') throw new Error('No scoped repair proposal');
                    return answer.source;
                  },
                });
                status = result.status;
                const qualityPath = join(nested, 'quality.json');
                if (existsSync(qualityPath)) {
                  const reported = readJson<{ scan?: { gate?: { status?: string } } }>(qualityPath).scan?.gate?.status;
                  if (reported && ['OK', 'ERROR', 'WARN', 'NONE'].includes(reported)) gate = reported;
                }
                if (existsSync(join(nested, 'campaign.sqlite'))) nestedIdle = campaignStatus(nested).timing.idleMs;
              }
              transaction(db, () => {
                db.prepare("UPDATE findings SET status='confirmed',repair=? WHERE lane=?").run(JSON.stringify({ status, gate }), finding.lane);
                const total = Math.max(0, performance.now() - began);
                if (nestedIdle) event(db, 'scoped-repair', 'idle', finding.lane, Math.min(total, nestedIdle));
                event(db, 'scoped-repair', 'checkpoint', finding.lane, Math.max(0, total - nestedIdle), { status, gate });
              });
            } }], finding.lane);
            continue;
          }
          let batch: Batch | undefined;
          await omega(db, [{ stage: 'adaptive-follow-up', execute: () => { batch = nextBatch(db); } }]);
          if (!batch) { termination = 'work-exhausted'; break; }
          const current = batch as Batch;
          const target = targets.get(current.lane)!;
          const timeout = Math.min(maxBatchMs, remaining() - 1_000);
          if (timeout < 1_000) { termination = 'deadline'; break; }
          let observed: BatchObservation | undefined;
          const start = performance.now();
          await omega(db, [
            { stage: 'batched-execution', execute: async () => { observed = await executeBatch(join(directory, 'batches', String(current.id)), target.subject, target.files, current.cases, timeout); } },
            { stage: 'result-analysis', execute: () => { settle(db, current, observed, performance.now() - start); } },
          ], current.lane);
          if (!observed) { termination = 'native-execution-inconclusive'; break; }
        }
        } finally { await strategyWork; }
        if (state(db, 'provider-block') === 'policy-refused') termination = 'policy-refused';
        else if (strategyError) throw new Error('Strategy workflow failed');
      } catch {
        termination = 'execution-or-evidence-blocked';
        event(db, 'result-analysis', 'execution-blocked');
      }
      await omega(db, [{ stage: 'final-reporting', execute: () => {
        transaction(db, () => {
          setState(db, 'termination', termination);
          setState(db, 'end', Date.now());
          event(db, 'final-reporting', termination!);
        });
      } }]);
      return writeAdaptiveEvidence(db, id, directory, evidence);
    } finally { db.close(); }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [, , command, id, ...rest] = process.argv;
  const data = join(repository, 'data');
  const evidence = join(repository, 'runs');
  plain(data, true);
  const measurement = command === '--measure' && measurePattern.test(id ?? '') && !rest.length;
  const live = command === '--campaign' && adaptiveLivePattern.test(id ?? '') && !rest.length;
  const local = command === '--local-only' && adaptiveLivePattern.test(id ?? '') && !rest.length;
  if (!measurement && !live && !local) throw new Error('Use --campaign or --local-only with an omega-m8 run ID, or --measure with an m8-throughput run ID');
  const run = () => runAdaptive({ id, data, evidence, ...(measurement || local ? { measurement: 24 } : { gemini: process.env.REPLAYPROOF_GEMINI_NO_CHARGE === '1' }) });
  const report = measurement ? await run() : await withRunLock(join(data, 'm8-adaptive-worker.lock.sqlite'), run);
  console.log(JSON.stringify({ id, termination: report.termination, work: report.work, timing: report.timing, capacity: report.sixHourEstimate }));
  if (!report.probesExecuted || !['deadline', 'work-exhausted', 'measurement-complete'].includes(report.termination ?? '')) process.exitCode = 1;
}
