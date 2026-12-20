import { setTimeout as sleep } from 'node:timers/promises';

export const sonarHost = 'https://sonarcloud.io';
const metrics = ['software_quality_reliability_issues', 'software_quality_security_issues', 'software_quality_maintainability_issues'] as const;
export type SonarConfig = { organization: string; project: string; token: string };
export type Issue = { key: string; file: string; rule: string; line: number | null; type: string | null };
export type Condition = { metric: string; status: string; actual: string | null; threshold: string | null };
export type Scan = {
  taskId?: string; analysisId?: string; submitted?: boolean;
  gate?: { status: 'OK' | 'ERROR' | 'WARN' | 'NONE'; conditions: Condition[] };
  metrics?: Partial<Record<typeof metrics[number], number>>;
  issues?: { entries: Issue[]; complete: boolean };
  problem?: { code: string; retryAfter?: number };
  complete?: boolean;
};
export type Quality = { scope?: string; baseline: Scan; patched: Scan; status: 'pending' | 'failed' | 'passed';
  newIssues: Issue[] | null; handoff: { targetFile: string; findings: Issue[]; failedConditions: Condition[] } | null };

export class SonarError extends Error {
  constructor(readonly code: string, readonly retryAfter?: number) { super(code); }
}

export function sonarConfig(env: NodeJS.ProcessEnv): SonarConfig | null {
  if (env.REPLAYPROOF_SONAR_UPLOAD !== 'public-source-only') return null;
  const { SONAR_ORGANIZATION: organization, SONAR_PROJECT_KEY: project, SONAR_TOKEN: token } = env;
  if (!organization || !project || !token || !/^[A-Za-z0-9_.-]{1,120}$/.test(organization) ||
      !/^[A-Za-z0-9_.:-]{1,160}$/.test(project) || !/^[A-Za-z0-9_-]{8,256}$/.test(token) ||
      organization.includes(token) || project.includes(token)) throw new SonarError('invalid-configuration');
  return { organization, project, token };
}

const identifier = /^[A-Za-z0-9_.:-]{1,200}$/;
export function validId(value: unknown): value is string { return typeof value === 'string' && identifier.test(value); }
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const items = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const safeNumber = (value: unknown): string | null => typeof value === 'string' && /^-?\d{1,15}(?:\.\d{1,8})?$/.test(value) ? value : null;

export function sonarClient(config: SonarConfig, fetcher: typeof fetch = fetch) {
  const key = (value: unknown): value is string => validId(value) && !value.includes(config.token);
  async function get(path: string, query: Record<string, string>) {
    const url = new URL(path, sonarHost);
    url.search = new URLSearchParams(query).toString();
    let response: Response;
    const signal = AbortSignal.timeout(10_000);
    try { response = await fetcher(url, { headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' }, redirect: 'error', signal }); }
    catch { throw new SonarError(signal.aborted ? 'request-timeout' : 'service-unavailable'); }
    if (response.status === 401 || response.status === 403) throw new SonarError('authentication-or-permission');
    if (response.status === 429) {
      const raw = response.headers.get('retry-after');
      const delay = raw && /^\d+$/.test(raw) ? Number(raw) * 1000 : raw ? Date.parse(raw) - Date.now() : Number.NaN;
      throw new SonarError('rate-limited', Date.now() + (Number.isFinite(delay) ? Math.max(1000, delay) : 180_000));
    }
    if (!response.ok) throw new SonarError(response.status >= 500 ? 'service-unavailable' : `http-${response.status}`);
    try { return object(await response.json()); } catch { throw new SonarError(signal.aborted ? 'request-timeout' : 'invalid-response'); }
  }
  async function isLatest(analysisId: string) {
    const response = await get('/api/project_analyses/search', { project: config.project, ps: '1' });
    return object(items(response.analyses)[0]).key === analysisId;
  }
  async function complete(scan: Scan, save: () => void, poll = () => sleep(2500), maxPolls = 32) {
    if (scan.complete) return;
    if (!key(scan.taskId)) throw new SonarError('missing-task-id');
    const taskId = scan.taskId;
    if (!scan.analysisId) {
      for (let i = 0; i < maxPolls; i++) {
        const { task: raw } = await get('/api/ce/task', { id: taskId });
        const task = object(raw);
        if (task.id !== taskId || task.componentKey !== config.project) throw new SonarError('unexpected-task');
        if (task.status === 'SUCCESS' && key(task.analysisId)) { scan.analysisId = task.analysisId; save(); break; }
        if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') throw new SonarError('analysis-failed-or-invalid');
        if (i + 1 < maxPolls) await poll();
      }
    }
    if (!key(scan.analysisId)) throw new SonarError('analysis-timeout');
    const analysisId = scan.analysisId;
    if (!scan.gate) {
      const gate = object((await get('/api/qualitygates/project_status', { analysisId })).projectStatus);
      if (gate.status !== 'OK' && gate.status !== 'ERROR' && gate.status !== 'WARN' && gate.status !== 'NONE') throw new SonarError('unknown-gate');
      scan.gate = { status: gate.status, conditions: items(gate.conditions).slice(0, 50).flatMap(raw => {
        const c = object(raw);
        return key(c.metricKey) && key(c.status) ? [{ metric: c.metricKey, status: c.status, actual: safeNumber(c.actualValue), threshold: safeNumber(c.errorThreshold) }] : [];
      }) };
      save();
    }
    // Issues and measures are current-branch queries, not historical analysis queries.
    if (await isLatest(analysisId)) {
      let observed: Scan['metrics'];
      try {
        const result = await get('/api/measures/component', { component: config.project, metricKeys: metrics.join(',') });
        observed = {};
        for (const raw of items(object(result.component).measures)) {
          const m = object(raw);
          const name = metrics.find(value => value === m.metric);
          const value = safeNumber(m.value);
          if (name && value !== null) observed[name] = Number(value);
        }
      } catch (error) { if (!(error instanceof SonarError) || !['http-400','http-404'].includes(error.code)) throw error; }
      const result = await get('/api/issues/search', { componentKeys: config.project, issueStatuses: 'OPEN,CONFIRMED', ps: '100' });
      const rawIssues = items(result.issues);
      const entries: Issue[] = rawIssues.slice(0, 100).flatMap(raw => {
        const i = object(raw);
        const prefix = `${config.project}:`;
        const file = typeof i.component === 'string' && i.component.startsWith(`${prefix}source/`) ? i.component.slice(prefix.length + 'source/'.length) : '';
        if (!key(i.key) || !key(i.rule) || !file || !/^[\w./-]{1,250}$/.test(file) || file.includes(config.token)) return [];
        return [{ key: i.key, file, rule: i.rule, type: key(i.type) ? i.type : null, line: typeof i.line === 'number' && Number.isSafeInteger(i.line) && i.line > 0 ? i.line : null }];
      });
      const total = object(result.paging).total;
      if (await isLatest(analysisId)) {
        scan.metrics = observed;
        scan.issues = { entries, complete: Array.isArray(result.issues) && total === entries.length && rawIssues.length === entries.length };
      }
    }
    scan.complete = true;
    save();
  }
  return { complete };
}

export function evaluateQuality(quality: Quality, targetFile: string): Quality {
  const { baseline, patched } = quality;
  const previous = new Set(baseline.issues?.entries.map(issue => issue.key));
  const newIssues = baseline.issues?.complete && patched.issues?.complete ? patched.issues.entries.filter(issue => !previous.has(issue.key)) : null;
  const gate = patched.gate?.status;
  const status = !baseline.complete || !patched.complete ? 'pending' : gate === 'OK' ? 'passed' : gate === 'ERROR' || gate === 'WARN' ? 'failed' : 'pending';
  const findings = (newIssues ?? patched.issues?.entries ?? []).filter(issue => issue.file === targetFile).slice(0, 10);
  const failedConditions = patched.gate?.conditions.filter(condition => condition.status === 'ERROR' || condition.status === 'WARN') ?? [];
  return { ...quality, status, newIssues, handoff: status === 'failed' && findings.length ? { targetFile, findings, failedConditions } : null };
}
