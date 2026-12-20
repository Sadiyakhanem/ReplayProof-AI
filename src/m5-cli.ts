import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Checkpoints } from './checkpoints.js';
import { repositoryRef } from './ingest.js';
import { campaignStatus, coordinateCampaign, type CampaignResult, type CampaignTarget } from './campaign.js';
import { publicGitHubUrl, repositoryStatus, runRepositoryWorkflow } from './repository-workflow.js';
import { sonarConfig } from './sonar.js';

export const sixHoursMs = 6 * 60 * 60 * 1000;

export function campaignTargets(file: string): CampaignTarget[] {
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16_384) throw new Error('Expected a small regular M5 campaign plan');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (config?.version !== 1 || !Array.isArray(config.targets) || !config.targets.length || config.targets.length > 32) {
    throw new Error('Expected campaign plan version 1 and 1–32 targets');
  }
  return config.targets.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('url' in entry) || typeof entry.url !== 'string' ||
        !('ref' in entry) || typeof entry.ref !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.ref)) {
      throw new Error('Campaign targets need a public GitHub URL and a full pinned commit hash');
    }
    return { url: publicGitHubUrl(entry.url), ref: repositoryRef(entry.ref) };
  });
}

type Report = Awaited<ReturnType<typeof runRepositoryWorkflow>>;

export function campaignResult(report: Pick<Report, 'blocked' | 'quality' | 'acceptance' | 'findingStatus' | 'original'>, now = Date.now()): CampaignResult {
  if (report.acceptance === 'rejected') return { outcome: 'rejected', reason: 'patch-rejected' };
  if (report.blocked === 'independent-verification-inconclusive') {
    // The proposal is already checkpointed. This retries only the local observation.
    return { outcome: 'retry', reason: 'independent-observation-inconclusive', retryAt: now + 60_000 };
  }
  const scan = report.quality?.baseline.complete ? report.quality.patched : report.quality?.baseline;
  if (report.blocked === 'sonar-quality-pending' && scan?.taskId && scan.problem &&
      ['analysis-timeout', 'rate-limited', 'service-unavailable', 'request-timeout'].includes(scan.problem.code)) {
    return { outcome: 'retry', reason: 'known-sonar-task-pending', retryAt: Math.max(now + 60_000, scan.problem.retryAfter ?? 0) };
  }
  if (report.blocked || (report.findingStatus === 'confirmed' && report.acceptance !== 'accepted')) {
    return { outcome: 'blocked', reason: report.blocked ?? 'confirmed-not-accepted' };
  }
  return { outcome: 'complete', reason: report.acceptance === 'accepted' ? 'patch-accepted' : report.original?.verdict ?? 'unsupported' };
}

export function readM5Campaign(store: Checkpoints, workspace: string) {
  const directory = join(workspace, 'm5-campaign');
  const status = campaignStatus(directory);
  return { directory, ...status, targets: status.targets.map(target => {
    if (!existsSync(join(workspace, 'runs', target.id, 'm5', 'm5.sqlite'))) return target;
    const report = repositoryStatus(store, workspace, target.id);
    return { ...target, findingStatus: report.findingStatus, repairStatus: report.repairStatus,
      verificationStatus: report.verificationStatus, acceptance: report.acceptance, blocked: report.blocked };
  }) };
}

export async function coordinateM5Campaign(store: Checkpoints, workspace: string, options: Pick<Parameters<typeof coordinateCampaign>[0],
  'targets' | 'durationMs' | 'now' | 'wait'>, workflow = runRepositoryWorkflow) {
  await coordinateCampaign({ ...options, directory: join(workspace, 'm5-campaign'), run: async (target, id) => {
    let existing;
    try { existing = store.run(id); }
    catch (error) { if (!(error instanceof Error) || !error.message.startsWith('Run not found:')) throw error; }
    if (!existing) store.create(id, target.url, target.ref);
    else if (existing.url !== target.url || existing.ref !== target.ref) throw new Error('Campaign target identity changed');
    return campaignResult(await workflow(store, workspace, id), options.now?.());
  } });
  return readM5Campaign(store, workspace);
}

export async function runM5Cli(store: Checkpoints, options: { workspace: string } & (
  { operation: 'm5'; url: string; ref: string } | { operation: 'm5-resume' | 'm5-status'; id: string } | { operation: 'm5-campaign'; plan: string })) {
  const { workspace, operation } = options;
  if (operation === 'm5-campaign') {
    const targets = campaignTargets(options.plan);
    const config = sonarConfig(process.env);
    const scope = process.env.REPLAYPROOF_M5_SONAR_SCOPE;
    if (!config || !scope || `${config.organization}/${config.project}` !== scope) {
      throw new Error('Authorize the dedicated SonarQube scratch project before launching an unattended campaign');
    }
    return coordinateM5Campaign(store, workspace, { targets, durationMs: sixHoursMs });
  }
  if (operation === 'm5') {
    const id = randomUUID();
    store.create(id, publicGitHubUrl(options.url), options.ref);
    console.error(`M5 run ID: ${id}`);
    return runRepositoryWorkflow(store, workspace, id);
  }
  publicGitHubUrl(store.run(options.id).url);
  return operation === 'm5-status' ? repositoryStatus(store, workspace, options.id) : runRepositoryWorkflow(store, workspace, options.id);
}
