import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { behaviors } from './omega-campaign-plan.js';
import { saveJson } from './local-campaign-quality.js';
import { plain } from './local-campaign-cases.js';
import { toolkitTarget } from './toolkit-functional-contracts.js';
import { candidateCombinations, campaignMs, guaranteedCombinations, measurementSlots, modelBudget, priorCompleted } from './m8-domains.js';
import { findingRows, json, laneRows, openAdaptive, state, stateFile, type Finding, type LaneRow } from './m8-adaptive-store.js';
import type { Usage } from './omega-live-provider.js';

const utc = (ms: number) => new Date(ms).toISOString();
const ist = (ms: number) => new Date(ms + 19_800_000).toISOString().replace('Z', '+05:30');
const clock = (ms: number) => ({ utc: utc(ms), ist: ist(ms) });
const usageFields = ['modelSteps', 'attempts', 'inputTokens', 'outputTokens'] as const;
export type ModelRow = { id: number; profile: string; status: string; usage: Usage | null };
export const modelRows = (db: DatabaseSync): ModelRow[] => db.prepare('SELECT * FROM models ORDER BY id').all().map(row => ({ id: Number(row.id),
  profile: String(row.profile), status: String(row.status), usage: row.usage === null ? null : json(row.usage) }));
const projectEvent = (row: Record<string, unknown>) => ({ at: utc(Number(row.at)), atIst: ist(Number(row.at)), stage: String(row.stage),
  event: String(row.event), lane: row.lane as string | null,
  activeMs: row.event === 'idle' || row.stage === 'strategy-generation' && row.event === 'provider-receipt' ? 0 : Number(row.ms),
  ...(row.stage === 'strategy-generation' && row.event === 'provider-receipt' ? { concurrentProviderMs: Number(row.ms) } : {}),
  idleMs: row.event === 'idle' ? Number(row.ms) : 0, details: json<object>(row.detail) });

export function adaptiveSnapshot(db: DatabaseSync, id: string) {
  const start = state<number>(db, 'start');
  if (start === undefined) return null;
  const end = state<number>(db, 'end');
  const windowMs = state<number>(db, 'window') ?? campaignMs;
  const mode = state<string>(db, 'mode');
  const elapsedMs = Math.max(0, (end ?? Date.now()) - start);
  const activity = db.prepare(`SELECT
    coalesce(sum(ms) FILTER (WHERE event<>'idle' AND NOT (stage='strategy-generation' AND event='provider-receipt')),0) AS active,
    coalesce(sum(ms) FILTER (WHERE stage='strategy-generation' AND event='provider-receipt'),0) AS provider,
    coalesce(sum(ms) FILTER (WHERE event='idle'),0) AS idle,
    coalesce(sum(ms) FILTER (WHERE stage='result-analysis' AND event='checkpoint'),0) AS batch_active
    FROM events`).get();
  const activeMs = Number(activity?.active ?? 0);
  const idleMs = Number(activity?.idle ?? 0);
  // Strategy requests overlap native batches. Keep them separate rather than counting both as campaign-active time.
  const timing = { elapsedMs, activeMs, idleMs, concurrentProviderMs: Number(activity?.provider ?? 0), unobservedMs: Math.max(0, elapsedMs - activeMs - idleMs) };
  const rows = laneRows(db);
  const sum = (key: 'passed' | 'failed' | 'inconclusive') => rows.reduce((total, row) => total + row[key], 0);
  const passedProbes = sum('passed');
  const assertionFailures = sum('failed');
  const independentlyVerifiedProbes = passedProbes + assertionFailures;
  const covered = rows.filter(row => row.passed + row.failed > 0).length;
  const modelRuns = modelRows(db);
  const usage = Object.fromEntries(usageFields.map(key => [key, { observed: modelRuns.reduce((total, row) => total + (row.usage?.[key] ?? 0), 0),
    missingReceipts: modelRuns.filter(row => row.usage?.[key] == null).length }]));
  const findings = findingRows(db);
  const confirmed = findings.filter(row => row.status === 'confirmed');
  const laneStatus = (row: LaneRow, finding?: Finding) => finding?.status ?? (row.passed || row.failed ? 'testing' : row.inconclusive ? 'inconclusive' : 'pending');
  const batchMs = Number(activity?.batch_active ?? 0);
  const checksPerSecond = batchMs > 0 ? independentlyVerifiedProbes * 1000 / batchMs : null;
  const neededForWindow = checksPerSecond === null ? null : Math.ceil(checksPerSecond * campaignMs / 1000);
  const lowerBound = guaranteedCombinations - measurementSlots - priorCompleted.size;
  const timeline = db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 40').all().reverse().map(projectEvent);
  const providerEvents = db.prepare(`SELECT * FROM events WHERE event IN ('provider-switch','provider-limit','provider-dispatched',
    'provider-receipt','gpt-recovery-check','gpt-recovery-result','gemini-window-closed') ORDER BY id`).all().map(projectEvent);
  return { id, mode, target: toolkitTarget, termination: state<string>(db, 'termination') ?? null,
    startedAt: utc(start), endedAt: end === undefined ? null : utc(end), start: clock(start), end: end === undefined ? null : clock(end),
    windowMs, timing, productiveMs: activeMs, modelBudget, reservedGptRecoveryCalls: 1, launches: modelRuns.length, modelRuns, usage,
    strategy: state(db, 'strategy') ?? null, providerBlock: state<string>(db, 'provider-block') ?? null, preflightBlock: state<string>(db, 'preflight-block') ?? null,
    providerSwitch: state<{ from: string; to: string; reason: string; at: string }>(db, 'switch') ?? null, providerEvents,
    probesExecuted: independentlyVerifiedProbes, uniqueTestsExecuted: independentlyVerifiedProbes,
    work: { passedProbes, assertionFailures, independentlyVerifiedProbes, inconclusive: sum('inconclusive'),
      behaviorCoverage: { approved: rows.length, conclusive: covered, independentlyVerified: covered } },
    regressionChecks: state<number>(db, 'regressions') ?? 0, candidates: findings.length, confirmedDefects: confirmed.length,
    verifiedRepairs: confirmed.filter(row => row.repair?.status === 'accepted').length,
    unresolved: findings.filter(row => row.status !== 'confirmed' || row.repair?.status !== 'accepted').map(row => ({ lane: row.lane, status: row.status })),
    defects: confirmed.map(row => ({ lane: row.lane, inputs: [row.first.args, row.second?.args ?? null], repair: row.repair ?? null })),
    lanes: rows.map(row => {
      const finding = findings.find(item => item.lane === row.name);
      return { lane: row.name, subject: behaviors[row.name].subject, contract: behaviors[row.name].contract, passed: row.passed, failed: row.failed,
        qualityGate: finding?.repair?.gate ?? null, repairStatus: finding?.repair?.status ?? null, stages: [{ reason: laneStatus(row, finding) }] };
    }), timeline, sixHourEstimate: { routes: [], targetMs: campaignMs, batchActiveMs: batchMs, checksPerSecond, neededForWindow,
      nominalCandidatePositions: candidateCombinations, conservativeDistinctLowerBound: lowerBound,
      estimateMsAtObservedRate: checksPerSecond ? Math.round(lowerBound / checksPerSecond * 1000) : null },
  };
}

export function adaptiveDashboard(root: string, id: string) {
  const directory = join(root, id);
  if (!existsSync(join(directory, stateFile))) return null;
  plain(directory, true);
  const db = openAdaptive(directory, true);
  try {
    db.exec('BEGIN'); // One read snapshot even while the worker is committing batches.
    try { return adaptiveSnapshot(db, id); } finally { db.exec('ROLLBACK'); }
  } finally { db.close(); }
}

export function writeAdaptiveEvidence(db: DatabaseSync, id: string, data: string, runs: string) {
  const report = adaptiveSnapshot(db, id);
  if (!report) throw new Error('Missing adaptive run');
  const directory = join(runs, id);
  mkdirSync(directory, { recursive: true });
  plain(directory, true);
  saveJson(join(runs, `${id}.json`), report);
  const finalJson = join(directory, 'morning-report.json');
  saveJson(finalJson, report);
  const md = [`# ReplayProof M8 — ${id}`, '', `Mode: ${report.mode}. Termination: **${report.termination}**.`, '',
    `- Start: ${report.start.utc} UTC / ${report.start.ist} IST`, `- End: ${report.end?.utc} UTC / ${report.end?.ist} IST`,
    `- Unique conclusive checks: ${report.uniqueTestsExecuted} (${report.work.passedProbes} passed, ${report.work.assertionFailures} failed). Inconclusive: ${report.work.inconclusive}.`,
    `- Covered requirements: ${report.work.behaviorCoverage.conclusive}/${report.work.behaviorCoverage.approved}.`,
    `- Active: ${report.timing.activeMs} ms. Scheduled idle: ${report.timing.idleMs} ms. Unobserved: ${report.timing.unobservedMs} ms.`,
    `- Model dispatches: ${report.launches}. Confirmed defects: ${report.confirmedDefects}. Accepted repairs: ${report.verifiedRepairs}.`,
    '', '## Provider timeline', '',
    ...(report.providerEvents.length ? report.providerEvents.map(row => `- ${row.at} / ${row.atIst}: ${row.event} ${JSON.stringify(row.details)}`) : ['- No provider activity.']), '', '## Functional results', '',
    ...report.lanes.map(row => `- ${row.lane}: ${row.passed} passed, ${row.failed} failed; repair ${row.repairStatus ?? 'none'}, SonarQube ${row.qualityGate ?? 'not run'}.`), ''].join('\n');
  const atomic = (name: string, emit: (fd: number) => void) => {
    const dest = join(directory, name);
    const temp = `${dest}.${randomUUID()}.tmp`;
    const fd = openSync(temp, 'wx');
    try { emit(fd); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, dest);
  };
  atomic('morning-report.md', fd => { writeFileSync(fd, md); });
  atomic('execution.jsonl', fd => {
    for (const row of db.prepare('SELECT * FROM events ORDER BY id').iterate()) writeSync(fd, `${JSON.stringify(projectEvent(row))}\n`);
  });
  saveJson(join(data, 'morning-report.json'), report); // Dashboard ready marker comes last.
  return report;
}
