import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { campaignStatus } from './campaign.js';
import { readJson, saveJson, sha } from './local-campaign-quality.js';
import { behaviors, readOmegaPlan, type Behavior, type OmegaPlan } from './omega-campaign-plan.js';
import type { Usage } from './omega-live-provider.js';

const stageNames = ['initial', 'probe-1', 'review-1', 'probe-2', 'review-2', 'probe-3', 'review-3', 'repair'];
const events = ['started', 'resumed', 'interrupted', 'dispatched', 'complete', 'blocked', 'rejected', 'retry', 'waiting', 'exhausted', 'handoff', 'dispatch-closed', 'deadline'];
const reasons = ['model-selected-probe', 'model-stopped', 'test-observed', 'behavior-passed', 'behavior-inconclusive', 'generated-expectation-incorrect', 'candidate-not-reproduced',
  'confirmed-no-repair-policy', 'repair-preauthorized', 'repair-scope-required', 'provider-failed', 'rate-limited', 'provider-preflight-unavailable',
  'provider-disabled-for-campaign', 'model-budget-exhausted', 'uncertain-dispatch-no-repeat', 'omega-decision-incomplete', 'deadline',
  'missing-test-plan', 'invalid-repeated-or-out-of-budget-probe', 'repair-not-authorized', 'repair-insufficient-time', 'repair-unresolved',
  'proposal-not-in-scope', 'independent-tests-did-not-pass', 'quality-gate-not-ok', 'accepted', 'no-repair-needed', 'insufficient-stage-time',
  'tirion-refused-unavailable-or-invalid-response', 'local-execution-or-evidence-error', 'functional-scope-complete', 'service-unavailable', 'policy-refused'];
const profiles = ['chatgpt', 'google'];
const recognized = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value) ? value : null;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
const regular = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const read = <T>(root: string, file: string) => regular(join(root, file)) ? readJson<T>(join(root, file)) : undefined;
type Decision = { result?: { outcome?: unknown; reason?: unknown }; usage?: Usage; ms?: number; candidate?: string;
  probe?: unknown; evidence?: { observation?: { verdict?: unknown; reportDigest?: unknown }; oracle?: unknown; reference?: { expected?: unknown; tolerance?: unknown; reverse?: unknown } } };
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null;
const utc = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : null;

function probeCheckpoints(root: string, stage: string, reportDigest: string | null) {
  const folder = join(root, stage);
  const file = join(folder, 'result.json');
  if (!reportDigest || !directory(folder) || !regular(file)) return [];
  const bytes = readFileSync(file);
  if (sha(bytes) !== reportDigest) return [];
  const { checkpoints } = JSON.parse(bytes.toString('utf8')) as { checkpoints?: { task?: unknown; outcome?: unknown; at?: unknown }[] };
  return Array.isArray(checkpoints) ? checkpoints.flatMap(row => {
    const at = utc(row?.at);
    const task = recognized(row?.task, ['discover', 'execute', 'report']);
    const outcome = recognized(row?.outcome, ['running', 'complete', 'failed', 'skipped', 'interrupted']);
    return at && task && outcome ? [{ at, task, outcome }] : [];
  }) : [];
}

const sixHoursMs = 21_600_000;
const usageKeys = ['modelSteps', 'attempts', 'inputTokens', 'outputTokens'] as const;

type Sample = { profile: string; durationMs: number; usage: Usage };
function estimateCapacity(samples: Sample[]) {
  return profiles.map(profile => {
    const measured = samples.filter(sample => sample.profile === profile);
    const productiveMs = measured.reduce((sum, sample) => sum + sample.durationMs, 0);
    const factor = productiveMs > 0 ? sixHoursMs / productiveMs : null;
    const required = (key: keyof Usage) => factor === null || measured.some(sample => sample.usage[key] === null) ? null :
      Math.ceil(factor * measured.reduce((sum, sample) => sum + (sample.usage[key] ?? 0), 0));
    return { profile, measuredProbes: measured.length, productiveMs,
      neededDistinctProbes: factor === null ? null : Math.ceil(factor * measured.length),
      neededAttempts: required('attempts'), neededInputTokens: required('inputTokens'), neededOutputTokens: required('outputTokens') };
  });
}
type Counts = { counts?: { tests?: number; passed?: number; failed?: number } };
const testCounts = (report?: Counts) => report?.counts ? { tests: count(report.counts.tests), passed: count(report.counts.passed), failed: count(report.counts.failed) } : null;

export function omegaCampaignReport(root: string, workload: Behavior[]) {
  const ledger = campaignStatus(root);
  const roots = ledger.targets.filter(target => !target.parentId);
  const targets = new Map(ledger.targets.map(target => [target.id, { lane: workload[roots.findIndex(item => item.id === (target.parentId ?? target.id))],
    stage: recognized(target.task, stageNames), state: recognized(target.state, ['pending', 'running', 'retry', 'complete', 'blocked', 'rejected']) }]));
  const timeline = ledger.activity.flatMap(event => {
    const kind = recognized(event.event, events);
    if (!kind) return [];
    const target = targets.get(String(event.target_id));
    return [{ at: time(event.at), event: kind, lane: target?.lane ?? null, stage: target?.stage ?? null }];
  });
  const samples: Sample[] = [];
  const lanes = workload.map(lane => {
    const folder = join(root, lane);
    const stages = stageNames.flatMap(stage => {
      if (!directory(folder)) return [];
      const row = read<Decision>(folder, `${stage}.json`);
      const attempts = [stage, `${stage}-fallback`].flatMap(prefix => {
        const marker = read<{ profile?: unknown; at?: unknown }>(folder, `${prefix}-provider-dispatched.json`);
        if (!marker) return [];
        const receipt = read<{ status?: unknown; usage?: Usage }>(folder, `${prefix}-provider-receipt.json`);
        const raw = receipt?.usage ?? (marker.profile === undefined ? row?.usage : undefined);
        const usage = Object.fromEntries(usageKeys.map(key => [key, count(raw?.[key])])) as Usage;
        return [{ at: utc(marker.at), profile: recognized(marker.profile, profiles), status: recognized(receipt?.status, ['ok', ...reasons]), usage }];
      });
      if (!row && !attempts.length) return [];
      const verdict = row?.result?.reason === 'generated-expectation-incorrect' ? null :
        recognized(row?.evidence?.observation?.verdict, ['pass', 'assertion-failed', 'inconclusive']);
      const reportDigest = digest(row?.evidence?.observation?.reportDigest);
      const oracle = recognized(row?.evidence?.oracle, ['correct', 'wrong', 'unverified']);
      const independentReference = typeof row?.evidence?.reference?.expected === 'number' && Number.isFinite(row.evidence.reference.expected) ? {
        expected: row.evidence.reference.expected, tolerance: Number.isFinite(row.evidence.reference.tolerance) ? row.evidence.reference.tolerance as number : null,
        reverse: row.evidence.reference.reverse === true,
      } : null;
      return [{ stage, launched: attempts.length > 0, attempts, durationMs: count(row?.ms), generated: Boolean(row?.probe),
        reason: recognized(row?.result?.reason, reasons), outcome: recognized(row?.result?.outcome, ['complete', 'rejected', 'blocked']),
        verdict, oracle, independentReference, reportDigest, checkpoints: probeCheckpoints(folder, stage, reportDigest),
        independentlyVerified: Boolean(reportDigest && (verdict === 'pass' || verdict === 'assertion-failed') && (independentReference || oracle === 'correct')),
        candidate: digest(row?.candidate) }];
    });
    for (let i = 1; i <= 3; i++) {
      const probe = stages.find(row => row.stage === `probe-${i}`);
      const decision = stages.find(row => row.stage === (i === 1 ? 'initial' : `review-${i - 1}`));
      const attempt = decision?.attempts[0];
      if (probe?.independentlyVerified && probe.durationMs !== null && decision?.durationMs != null &&
          decision.generated && decision.attempts.length === 1 && attempt?.profile && attempt.status === 'ok') {
        samples.push({ profile: attempt.profile, durationMs: decision.durationMs + probe.durationMs, usage: attempt.usage });
      }
    }
    const repairRoot = join(folder, 'scoped-repair');
    const scanned = directory(folder) && directory(repairRoot);
    const quality = scanned ? read<{ coverage?: { patchSha256?: unknown; lcovSha256?: unknown; nativeLcovSha256?: unknown };
      scan?: { analysisId?: unknown; gate?: { status?: unknown } } }>(repairRoot, 'quality.json') : undefined;
    const patchSha256 = digest(quality?.coverage?.patchSha256);
    const lcovSha256 = digest(quality?.coverage?.lcovSha256);
    const nativeLcovSha256 = digest(quality?.coverage?.nativeLcovSha256);
    const repairCoverage = patchSha256 && lcovSha256 && nativeLcovSha256 ? { patchSha256, lcovSha256, nativeLcovSha256 } : null;
    const gate = recognized(quality?.scan?.gate?.status, ['OK', 'ERROR', 'WARN', 'NONE']);
    const result = scanned ? read<{ status?: unknown }>(repairRoot, 'result.json') : undefined;
    const repairStatus = result?.status === 'accepted' && gate === 'OK' ? 'accepted' : recognized(result?.status, ['rejected', 'blocked', 'no-repair-needed']);
    const repaired = scanned && regular(join(repairRoot, 'campaign.sqlite')) ? campaignStatus(repairRoot) : null;
    const qualityTask = repaired?.targets.find(target => target.task === 'quality')?.id;
    // Scanner polling uses timer waits inside its worker; exclude that entire stage from productive time.
    const repairActiveMs = repaired?.activity.reduce((sum, after, i, activity) => {
      const before = activity[i - 1];
      return before?.event === 'dispatched' && before.target_id === after.target_id && after.target_id !== qualityTask &&
        ['complete', 'blocked', 'rejected', 'retry'].includes(String(after.event)) ? sum + Number(after.at) - Number(before.at) : sum;
    }, 0) ?? 0;
    const analysis = quality?.scan?.analysisId;
    const analysisId = typeof analysis === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(analysis) ? analysis : null;
    const repairTimeline = repaired?.activity.flatMap(event => {
      const kind = recognized(event.event, events);
      if (!kind) return [];
      const target = repaired.targets.find(entry => entry.id === event.target_id);
      return [{ at: time(event.at), event: kind, lane, stage: recognized(target?.task, ['initial', 'repair', 'verify', 'coverage', 'quality']) }];
    }) ?? [];
    return { lane, subject: behaviors[lane].subject, contract: behaviors[lane].contract, stages, repairStatus, qualityGate: gate, analysisId, repairCoverage, repairActiveMs, repairTimeline,
      before: scanned ? testCounts(read<Counts>(repairRoot, 'baseline.json')) : null,
      after: scanned ? testCounts(read<Counts>(repairRoot, 'verification.json')) : null };
  });
  const stages = lanes.flatMap(lane => lane.stages);
  const work = { passedProbes: stages.filter(row => row.verdict === 'pass').length,
    assertionFailures: stages.filter(row => row.verdict === 'assertion-failed').length,
    independentlyVerifiedProbes: stages.filter(row => row.independentlyVerified).length,
    behaviorCoverage: { approved: lanes.length, conclusive: lanes.filter(lane => lane.stages.some(row => row.verdict === 'pass' || row.verdict === 'assertion-failed')).length,
      independentlyVerified: lanes.filter(lane => lane.stages.some(row => row.independentlyVerified)).length } };
  const calls = stages.flatMap(row => row.attempts);
  const measured = (key: keyof Usage) => ({ observed: calls.reduce((sum, row) => sum + (row.usage[key] ?? 0), 0),
    missingReceipts: calls.filter(row => row.usage[key] === null).length });
  const providerBlock = recognized(read<{ reason?: unknown }>(root, 'provider-block.json')?.reason, reasons);
  const change = read<{ from?: unknown; to?: unknown; reason?: unknown; at?: unknown }>(root, 'provider-switch.json');
  const from = recognized(change?.from, profiles);
  const to = recognized(change?.to, profiles);
  const reason = recognized(change?.reason, ['rate-limited', 'service-unavailable']);
  const providerSwitch = from && to && from !== to && reason ? { from, to, reason, at: utc(change?.at) } : null;
  return { startedAt: time(ledger.campaign.start_at), endedAt: time(ledger.campaign.ended_at),
    windowMs: count(ledger.campaign.duration_ms), termination: recognized(ledger.termination, events), timing: ledger.timing,
    productiveMs: stages.reduce((sum, row) => sum + (row.stage === 'repair' ? 0 : row.durationMs ?? 0), 0) + lanes.reduce((sum, lane) => sum + lane.repairActiveMs, 0),
    progress: ledger.counts, lanes, timeline: [...timeline, ...lanes.flatMap(lane => lane.repairTimeline)].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')),
    providerBlock, providerSwitch, launches: calls.length, work,
    sixHourEstimate: { status: 'projection-only' as const, targetMs: sixHoursMs, routes: estimateCapacity(samples) },
    verifiedRepairs: lanes.filter(lane => lane.repairStatus === 'accepted').length, rejectedRepairs: lanes.filter(lane => lane.repairStatus === 'rejected').length,
    usage: { modelSteps: measured('modelSteps'), attempts: measured('attempts'), inputTokens: measured('inputTokens'), outputTokens: measured('outputTokens') },
    probesGenerated: stages.filter(row => row.generated).length, probesExecuted: stages.filter(row => row.verdict && row.verdict !== 'inconclusive').length,
    inconclusive: stages.filter(row => row.verdict === 'inconclusive').length,
    incorrectModelExpectations: stages.filter(row => row.oracle === 'wrong').length,
    candidates: stages.filter(row => row.candidate).length,
    confirmedDefects: stages.filter(row => row.reason === 'repair-preauthorized' || row.reason === 'confirmed-no-repair-policy').length,
    unresolved: lanes.flatMap(lane => {
      const pending = [...targets.values()].filter(target => target.lane === lane.lane && !['complete', 'rejected'].includes(target.state ?? ''));
      const unsettled = lane.stages.some(row => row.candidate) && lane.repairStatus !== 'accepted';
      const measuredInconclusive = lane.stages.some(row => row.verdict === 'inconclusive' || row.verdict === 'assertion-failed' && (row.oracle === 'unverified' || !lane.stages.some(stage => stage.candidate)));
      return pending.length || unsettled || measuredInconclusive ? [{ lane: lane.lane, pending, candidateWithoutRepair: unsettled, inconclusive: measuredInconclusive }] : [];
    }),
  };
}

export const m8RunPattern = /^omega-m8-\d{8}T\d{9}Z$/;

/** Keep raw checkpoints and model data in data/. runs/ receives only the reviewable projection. */
export function saveOmegaRunEvidence(root: string, id: string, plan: OmegaPlan, report: ReturnType<typeof omegaCampaignReport>) {
  if (!m8RunPattern.test(id) || !directory(root)) throw new Error('Expected an existing runs directory and M8 run ID');
  saveJson(join(root, `${id}.json`), { schemaVersion: 1, id, workloadSha256: sha(JSON.stringify(plan)),
    startedAt: report.startedAt, endedAt: report.endedAt, termination: report.termination, timing: report.timing,
    progress: report.progress, work: report.work, confirmedDefects: report.confirmedDefects, verifiedRepairs: report.verifiedRepairs,
    providerBlock: report.providerBlock, providerSwitch: report.providerSwitch, launches: report.launches, usage: report.usage,
    sixHourEstimate: report.sixHourEstimate, timeline: report.timeline,
    lanes: report.lanes.map(({ lane, subject, contract, stages, repairStatus, qualityGate, analysisId, repairCoverage, before, after }) => ({
      lane, subject, contract, repairStatus, qualityGate, analysisId, repairCoverage, before, after,
      stages: stages.map(({ stage, outcome, reason, verdict, independentlyVerified, reportDigest, candidate, checkpoints, attempts }) => ({
        stage, outcome, reason, verdict, independentlyVerified, reportDigest, candidate, checkpoints, attempts,
      })),
    })),
  });
}
export function omegaRunIds(root: string) {
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && m8RunPattern.test(entry.name))
    .map(entry => entry.name).sort().reverse();
}

/** Local dashboard projection; neither model output nor policy credentials are returned. */
export function omegaDashboardRun(root: string, id: string) {
  if (!m8RunPattern.test(id)) return null;
  const folder = join(root, id);
  if (!directory(folder)) return null;
  const path = join(folder, 'approved-workload.json');
  if (!regular(path) || !regular(join(folder, 'campaign.sqlite'))) return null;
  const plan = readOmegaPlan(path);
  return { id, scope: plan.scope, ...omegaCampaignReport(folder, plan.workload) };
}

export function omegaDashboard(root: string) {
  return omegaRunIds(root).slice(0, 8).flatMap(id => {
    try { const run = omegaDashboardRun(root, id); return run ? [run] : []; } catch { return []; }
  });
}
