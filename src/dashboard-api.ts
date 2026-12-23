import { spawn } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import express, { type ErrorRequestHandler } from 'express';
import { artifact, detail, runs, summary, supportedRepository, type LaunchReceipt, type ExitReceipt } from './dashboard-evidence.js';
import { loadCase, plain, repository } from './local-campaign-cases.js';
import { organization, project, saveJson } from './local-campaign-quality.js';
import { behaviors, readOmegaPlan, type OmegaPlan } from './omega-campaign-plan.js';
import { requireOmegaRepairConfig } from './omega-live-repair.js';
import { campaignSubjects, loadCampaignSources } from './omega-live-probe.js';
import { withRunLock } from './checkpoints.js';
import { auditId, numericProgress } from './numeric-audit.js';
import { expandedAuditId, expandedProgress } from './repository-numeric-audit.js';
import { m8RunPattern, omegaDashboardRun, omegaRunIds } from './omega-campaign-evidence.js';
import { latestToolkitCalibration } from './toolkit-functional.js';
import { adaptiveDashboard } from './m8-adaptive-report.js';
import { requirements } from './m8-domains.js';

export const dashboardPort = 4317;
const frontendOrigin = 'http://127.0.0.1:5173';
const apiOrigin = `http://127.0.0.1:${dashboardPort}`;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const repairRepository = { url: 'https://github.com/toss/es-toolkit', name: 'es-toolkit', version: '1.53.2',
  revision: '1913a7627a2995b095249d6b0b6453b900cdd4bc' } as const;
const targets = [supportedRepository, repairRepository] as const;
function authorizedTarget(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const url = value.trim().toLowerCase().replace(/\/$/, '').replace(/\.git$/, '');
  return targets.find(target => target.url.toLowerCase() === url);
}
export function supportedUrl(value: unknown): boolean { return Boolean(authorizedTarget(value)); }

const approvedPlan = join(repository, 'docs', 'm8-functional.json');
function planFor(target: typeof targets[number]): OmegaPlan {
  if (target === supportedRepository) {
    const plan = readOmegaPlan(approvedPlan);
    if (plan.scope !== 'simple-statistics' || plan.repair !== 'disabled' || plan.provider.profile === plan.fallback?.profile || !plan.fallback) throw new Error('Invalid dashboard plan');
    return plan;
  }
  if (process.env.REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR !== '1') throw new Error('Repair target disabled');
  const plan = readOmegaPlan(join(repository, 'docs', 'm8-es-toolkit-gpt.json'));
  if (plan.scope !== 'es-toolkit' || plan.repair !== 'clamp-upper-v1' || plan.provider.profile !== 'chatgpt' || plan.fallback || plan.maxModelCalls > 9) throw new Error('Invalid toolkit dashboard plan');
  requireOmegaRepairConfig();
  return plan;
}
function launchBlocker(): string | null {
  return process.env.REPLAYPROOF_M8_DASHBOARD_START === '1' ? null :
    'Set REPLAYPROOF_M8_DASHBOARD_START=1 in the API terminal only after verifying the selected plan’s provider access and quota.';
}

function scannerOnPath() {
  const name = process.platform === 'win32' ? 'sonar-scanner.bat' : 'sonar-scanner';
  return (process.env.PATH ?? '').split(delimiter).some(dir => dir &&
    statSync(join(dir.replace(/^"|"$/g, ''), name), { throwIfNoEntry: false })?.isFile());
}

type Mode = 'bounded' | 'adaptive' | 'local' | 'repair';
const validMode = (mode: unknown): mode is Mode => mode === 'bounded' || mode === 'adaptive' || mode === 'local' || mode === 'repair';

function readiness(target: typeof targets[number], blocker: string | null, production: boolean, mode: Mode = 'bounded') {
  if (mode === 'local') return [
    { label: 'Local testing authorization', state: process.env.REPLAYPROOF_DASHBOARD_LOCAL_TESTING === '1' ? 'ready' : 'blocked',
      hint: 'Enable REPLAYPROOF_DASHBOARD_LOCAL_TESTING=1 in the local API terminal to authorize provider-free tests.' },
    { label: 'Pinned sources', state: 'at-dispatch', hint: 'The API verifies the approved checkout before dispatch; no provider or upload is used.' },
  ];
  const clamp = target === repairRepository;
  const usesScratch = clamp || mode === 'repair';
  const check = (label: string, ready: boolean, hint: string) => ({ label, state: ready ? 'ready' : 'blocked', hint });
  return [
    check('Launch authorization and provider attestation', blocker === null,
      blocker ?? (usesScratch ? 'Operator attested GPT subscription access and quota.' : 'Operator attested GPT and Gemini worker access and quota.')),
    ...(usesScratch ? [
      clamp ? check('Clamp-only repair opt-in', process.env.REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR === '1', 'Requires REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR=1.') :
        check('Harmonic mean repair opt-in', process.env.REPLAYPROOF_DASHBOARD_STATISTICS_REPAIR === '1', 'Requires REPLAYPROOF_DASHBOARD_STATISTICS_REPAIR=1.'),
      check('Scratch upload permission', process.env.REPLAYPROOF_SONAR_UPLOAD === 'public-source-only', 'Requires REPLAYPROOF_SONAR_UPLOAD=public-source-only.'),
      check('Authorized SonarQube organization', process.env.SONAR_ORGANIZATION === organization, `Requires SONAR_ORGANIZATION=${organization}.`),
      check('Authorized SonarQube project', process.env.SONAR_PROJECT_KEY === project, `Requires SONAR_PROJECT_KEY=${project}.`),
      check('SonarQube token configuration', /^[A-Za-z0-9_-]{8,256}$/.test(process.env.SONAR_TOKEN ?? ''), 'Requires a valid-shaped SONAR_TOKEN in the API terminal; its value is never returned.'),
      ...(production ? [check('SonarScanner CLI', scannerOnPath(), 'Scanner must be on the API terminal PATH. This does not verify live scratch access.')] : []),
    ] : production ? [check('Gemini no-charge attestation', process.env.REPLAYPROOF_GEMINI_NO_CHARGE === '1',
      'Set REPLAYPROOF_GEMINI_NO_CHARGE=1 only if the configured Gemini allowance is verified no-charge.')] : []),
    { label: 'Worker sign-ins and pinned files', state: 'at-dispatch', hint: 'The API checks the pinned source at launch. The worker checks its configured sign-ins before sending a request; quota is not probed here.' },
  ];
}

export function dashboardRunnerArgs(id: string, planPath: string, mode: Mode) {
  if (mode === 'local' && id.startsWith('m5-simple-statistics-v2-')) return [join(import.meta.dirname, 'local-campaign.js'), id, '--local-only'];
  if (mode === 'repair') return [join(import.meta.dirname, 'local-campaign.js'), id];
  return mode === 'bounded' ? [join(import.meta.dirname, 'omega-live.js'), '--campaign', id, planPath] :
    [join(import.meta.dirname, 'm8-adaptive.js'), mode === 'local' ? '--local-only' : '--campaign', id];
}

function startCampaign(id: string, planPath: string, mode: Mode): Promise<Pick<ExitReceipt, 'code' | 'reason'>> {
  return new Promise(resolveExit => {
    const child = spawn(process.execPath, dashboardRunnerArgs(id, planPath, mode),
      { cwd: repository, shell: false, windowsHide: true, stdio: 'ignore' });
    child.once('error', () => resolveExit({ code: null, reason: 'runner-start-failed' }));
    child.once('close', code => resolveExit({ code, ...(code === 0 ? {} : { reason: 'runner-did-not-exit-successfully' }) }));
  });
}

export function createDashboard(options: {
  root?: string; launch?: typeof startCampaign; prerequisite?: () => string | null;
} = {}) {
  const { root = join(repository, 'data'), launch = startCampaign, prerequisite = launchBlocker } = options;
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  let active: string | null = null;
  const receipt = (id: string) => artifact<LaunchReceipt>(join(root, id), 'dashboard-launch.json');
  const finished = (id: string) => {
    const folder = join(root, id);
    return Boolean(artifact<ExitReceipt>(folder, 'dashboard-exit.json') || artifact(folder, m8RunPattern.test(id) ? 'morning-report.json' : 'result.json'));
  };
  const outstanding = () => active ?? [...omegaRunIds(root), ...runs(root)].find(id => {
    if (receipt(id) && !finished(id)) return true;
    if (!m8RunPattern.test(id)) return false;
    try { return adaptiveDashboard(root, id)?.termination === null; } catch { return false; }
  }) ?? null;
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    if (!/^127\.0\.0\.1:\d{1,5}$/.test(req.get('host') ?? '')) return res.status(403).json({ error: 'Loopback host required.' });
    const origin = req.get('origin');
    if (origin && origin !== frontendOrigin && origin !== apiOrigin) return res.status(403).json({ error: 'Untrusted origin.' });
    return next();
  });
  app.use(express.json({ limit: '2kb' }));

  const omega = (id: string) => {
    const campaign = adaptiveDashboard(root, id) ?? omegaDashboardRun(root, id);
    const target = campaign && ('mode' in campaign || campaign.scope?.startsWith('es-toolkit')) ? repairRepository :
      campaign?.scope === 'simple-statistics' ? supportedRepository : authorizedTarget(receipt(id)?.repository);
    return { campaign, repository: target ?? null };
  };
  app.get('/api/dashboard', (_req, res) => {
    const unavailable: string[] = [];
    const history = runs(root).flatMap(id => {
      try {
        const entry = summary(root, id, active);
        if (!entry) return [];
        const { ledger: _ledger, ...item } = entry;
        return [item];
      } catch { unavailable.push(id); return []; }
    });
    let numericalAudit = null;
    try { numericalAudit = numericProgress(join(root, auditId)); }
    catch { unavailable.push(auditId); }
    let expandedNumericalAudit = null;
    try { expandedNumericalAudit = expandedProgress(join(root, expandedAuditId)); }
    catch { unavailable.push(expandedAuditId); }
    const omegaCampaigns = omegaRunIds(root).map(id => {
      try { const entry = omega(id); return entry.campaign ? { ...entry.campaign, repository: entry.repository } : null; } catch { unavailable.push(id); return null; }
    }).filter(item => item !== null);
    let toolkitCalibration = null;
    try { toolkitCalibration = latestToolkitCalibration(root); }
    catch { unavailable.push('es-toolkit calibration'); }
    const blocker = prerequisite();
    const activeId = outstanding();
    const activeRepository = activeId ? authorizedTarget(receipt(activeId)?.repository) ??
      omegaCampaigns.find(item => item.id === activeId)?.repository ?? history.find(item => item.id === activeId)?.repository ?? null : null;
    res.json({ target: supportedRepository, targets: process.env.REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR === '1' ? targets : [supportedRepository],
      launchOptions: targets.map(target => ({ ...target, runner: 'omega-live',
        workload: target === repairRepository ? 'Bounded es-toolkit · GPT · clamp-only repair' : 'Bounded Simple Statistics · GPT with eligible Gemini fallback · verification only',
        checks: readiness(target, blocker, launch === startCampaign),
        modes: (target === repairRepository ? ['adaptive', 'local', 'bounded'] as const : ['bounded', 'repair', 'local'] as const).map(mode => ({ mode,
          checks: readiness(target, blocker, launch === startCampaign, mode),
          ...(mode === 'adaptive' ? { geminiEnabled: process.env.REPLAYPROOF_GEMINI_NO_CHARGE === '1' } : {}),
        })) })),
      launchBlocker: blocker, active: activeId, activeRepository, history, unavailable, numericalAudit, expandedNumericalAudit, omegaCampaigns, toolkitCalibration });
  });
  app.get('/api/campaigns/:id', (req, res) => {
    const id = req.params.id;
    const matches = (url: string | null | undefined) => req.query.repository === undefined ||
      Boolean(url && authorizedTarget(req.query.repository)?.url === url);
    if (m8RunPattern.test(id)) {
      const launch = receipt(id);
      const { campaign, repository: target } = omega(id);
      if (!matches(target?.url)) return res.status(404).json({ error: 'Campaign not found for this repository.' });
      if (!launch && !campaign) return res.status(404).json({ error: 'Campaign not found.' });
      const exit = artifact<ExitReceipt>(join(root, id), 'dashboard-exit.json');
      const exited = exit !== null;
      const code = typeof exit?.code === 'number' ? exit.code : null;
      const reportReady = Boolean(artifact(join(root, id), 'morning-report.json'));
      const adaptive = campaign && 'mode' in campaign;
      const completed = adaptive ? ['deadline', 'work-exhausted', 'measurement-complete'].includes(campaign.termination ?? '') && Boolean(campaign.probesExecuted) :
        !campaign?.providerBlock && Boolean(campaign?.probesExecuted);
      const status = reportReady ? (completed ? 'finished' : 'incomplete') :
        exited ? 'incomplete' : (active === id || adaptive && !campaign.endedAt) ? 'running' : 'unconfirmed';
      return res.json({ id, kind: 'omega-m8', status, code, reportReady, campaign, repository: target, mode: launch?.mode ?? null });
    }
    const run = detail(root, id, active);
    return run && matches(run.repository.url) ? res.json(run) : res.status(404).json({ error: 'Campaign not found.' });
  });
  app.post('/api/campaigns', async (req, res) => {
    if (req.get('x-replayproof-launch') !== '1' || !req.is('application/json')) {
      return res.status(403).json({ error: 'Dashboard launch header and JSON body required.' });
    }
    const target = authorizedTarget(req.body?.repository);
    const mode: unknown = req.body?.mode === undefined ? 'bounded' : req.body.mode;
    if (!validMode(mode) || !target || (mode === 'adaptive' && target !== repairRepository) ||
        (mode === 'repair' && target !== supportedRepository) ||
        (target === repairRepository && mode !== 'local' && process.env.REPLAYPROOF_M8_DASHBOARD_CLAMP_REPAIR !== '1')) {
      return res.status(422).json({ error: 'Repository is not enabled for dashboard launch.' });
    }
    const requestId: unknown = req.body?.requestId;
    if (typeof requestId !== 'string' || !uuid.test(requestId)) return res.status(400).json({ error: 'A launch request ID is required.' });
    plain(root, true);
    return withRunLock(join(root, 'dashboard-launch.lock.sqlite'), async () => {
      for (const id of [...omegaRunIds(root), ...runs(root)]) {
        const prior = receipt(id);
        if (prior?.requestId === requestId) {
          if (prior.repository && (prior.repository !== target.url || prior.mode !== mode)) return res.status(409).json({ error: 'Launch request belongs to a different repository or mode.' });
          return res.status(200).json({ id, reused: true });
        }
      }
      const unconfirmed = outstanding();
      if (unconfirmed) return res.status(409).json({ error: 'A campaign is running or has no confirmed exit. Inspect it before starting another.', id: unconfirmed });
      const blocker = prerequisite();
      if (blocker && mode !== 'local') return res.status(503).json({ error: blocker });
      const missing = readiness(target, blocker, launch === startCampaign, mode).find(item => item.state === 'blocked');
      if (missing) return res.status(503).json({ error: missing.hint });
      let plan: OmegaPlan | undefined;
      try {
        if (target === supportedRepository && mode !== 'bounded') {
          if (mode === 'repair') requireOmegaRepairConfig();
          if (launch === startCampaign) loadCase('simple-statistics-v2');
        } else {
          if (mode === 'bounded') plan = planFor(target);
          else if (mode === 'adaptive') requireOmegaRepairConfig();
          const workload = mode === 'bounded' ? plan!.workload : requirements;
          // The submitted URL selects a fixed scope; it is never passed to a fetch or subprocess.
          for (const lane of workload) {
            const subject = campaignSubjects.find(item => item.symbol === behaviors[lane].subject);
            if (!subject || subject.url !== target.url || subject.revision !== target.revision) throw new Error();
            if (launch === startCampaign) loadCampaignSources(root, subject, mode === 'bounded' ? plan!.scope : 'es-toolkit-expanded',
              mode === 'bounded' ? plan?.repair === 'clamp-upper-v1' : lane === 'clamp-upper-only');
          }
        }
      } catch { return res.status(503).json({ error: 'The approved plan, pinned sources, or required SonarQube scratch configuration is unavailable.' }); }
      const at = new Date().toISOString();
      const id = `${target === supportedRepository && mode !== 'bounded' ? 'm5-simple-statistics-v2' : 'omega-m8'}-${at.replaceAll(/[-:.]/g, '')}`;
      const directory = join(root, id);
      mkdirSync(directory);
      const planPath = join(directory, 'launch-plan.json');
      if (mode === 'bounded') saveJson(planPath, plan);
      saveJson(join(directory, 'dashboard-launch.json'), { requestId, at, repository: target.url, mode });
      active = id;
      void Promise.resolve().then(() => launch(id, planPath, mode)).catch(() => ({ code: null, reason: 'runner-start-failed' })).then(exit => {
        try { saveJson(join(directory, 'dashboard-exit.json'), { ...exit, at: new Date().toISOString() }); }
        catch { console.error('Dashboard could not persist the runner exit; inspect the campaign before another launch.'); }
        finally { active = null; }
      });
      return res.status(202).json({ id });
    });
  });
  app.use((_req, res) => res.status(404).json({ error: 'Dashboard endpoint not found.' }));
  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error?.status === 400 || error?.status === 413) return res.status(error.status).json({ error: 'Invalid dashboard request body.' });
    return res.status(503).json({ error: 'Campaign evidence temporarily unavailable. No action was retried.' });
  };
  app.use(onError);
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  createDashboard().listen(dashboardPort, '127.0.0.1', () => console.log(`ReplayProof API: ${apiOrigin}`));
}
