export const toolkit = 'https://github.com/toss/es-toolkit';
export const statistics = 'https://github.com/simple-statistics/simple-statistics';
export const repositories = [{ url: toolkit, name: 'es-toolkit', revision: '1913a7627a2995b095249d6b0b6453b900cdd4bc' },
  { url: statistics, name: 'Simple Statistics', revision: 'a9ec6767820e3fc7c29ab5f179778308c75a2f47' }];
export const count = value => Number.isFinite(value) ? value.toLocaleString('en-US') : 'Not recorded';
export function duration(ms) {
  if (ms == null) return 'Not recorded';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m ${s % 60}s`;
}
const totals = (passed, failed, inconclusive) => `${count(passed)} passed · ${count(failed)} failed · ${count(inconclusive)} inconclusive`;
const section = (title, ...lines) => ({ title, lines });

export function historicalReports({ overnight: o, repair: r, recovery: c }) {
  const passed = o.lanes.reduce((n, lane) => n + lane.passed, 0);
  const failed = o.lanes.reduce((n, lane) => n + lane.failed, 0);
  return [
    { id: o.id, repository: repositories[0], title: 'Overnight functional campaign', evidence: o,
      summary: `${o.timing.elapsedMs >= 21_600_000 ? 'Six-hour runtime achieved. ' : ''}${count(o.verified)} independently verified checks in ${duration(o.timing.elapsedMs)}.`, timeline: o.milestones,
      sections: [section('Functional requirements', `${o.requirements.covered}/${o.requirements.approved} covered.`,
        ...o.lanes.map(lane => `${lane.name}: ${count(lane.passed)} passed, ${count(lane.failed)} failed.`)),
      section('Functional outcomes and findings', totals(passed, failed, o.inconclusive), 'No functional assertion failures were recorded. Inconclusive checks are not counted as verified.'),
      section('Repair and quality decision', 'No repair or quality decision is demonstrated by this run.'),
      section('Execution and limitations', `Termination: ${o.termination}.`,
        `Productive: ${duration(o.timing.activeMs)} · scheduled idle: ${duration(o.timing.idleMs)} · unobserved: ${duration(o.timing.unobservedMs)}.`,
        `${count(o.handoffs)} workflow handoffs · ${count(o.checkpoints)} Omega checkpoints · ${count(o.modelRequests)} model requests.`),
      section('Recommended developer actions', 'Inspect the final native batch receipt before retrying unverified cases. Do not treat an inconclusive batch as a functional defect.')] },
    { id: r.id, repository: repositories[1], title: 'Harmonic mean repair', evidence: r, summary: 'Accepted after independent verification and an analysis-specific SonarQube gate.', timeline: r.timeline,
      sections: [section('Requirements and confirmed findings', 'The harmonic mean should remain positive for equal tiny positive inputs. The original returned 0 where the regression expected 1e-308.'),
        section('AI-generated repair and verification', 'Tirion proposed a scoped repair; the original regression suite was rerun against the isolated working copy.',
          `Before: ${r.before.passed} passed, ${r.before.failed} failed. After: ${r.after.passed} passed, ${r.after.failed} failed.`),
        section('Quality decision', `SonarQube: ${r.gate}; ${r.newCoverage}% new-code coverage. Analysis ${r.analysisId}. Decision: ${r.decision}.`),
        section('Recommended developer actions and limitations', 'Review the scoped fix and numerical regressions before any upstream submission. The scratch gate is evidence for this repair snapshot, not a repository-wide guarantee.')] },
    { id: c.id, repository: repositories[0], title: 'Interrupted-run recovery', evidence: c, summary: `Recovery verification ${c.verdict}: ${c.preserved} batches preserved, ${c.added} newly completed.`, timeline: c.timeline,
      sections: [section('Recovery outcomes', `${c.complete}/24 completed batches; ${count(c.distinct)} distinct checks; ${c.recommitted} recommitted batches.`),
        section('Recommended developer actions and limitations', 'Keep the interruption and resume receipts together. This is a local recovery demonstration, not the overnight campaign or a repair.')] },
  ];
}

export function reportMarkdown(report) {
  return [`# ${report.title}`, '', `${report.repository.name} · ${report.repository.revision ?? 'Revision not recorded'} · ${report.id}`, '',
    '## Executive summary', report.summary, '', '## Execution timeline', ...report.timeline.map(row => `- ${row.at}: ${row.label}`), '',
    ...report.sections.flatMap(({ title, lines }) => [`## ${title}`, ...lines.map(line => `- ${line}`), ''])].join('\n');
}

export function reportsFor(reports, url) {
  return url ? reports.filter(report => report.repository?.url === url) : reports;
}

export function operatorReport(run) {
  if (!run?.repository || !(run.kind === 'omega-m8' ? run.reportReady && run.campaign : run.result)) return null;
  const c = run.campaign;
  const w = c?.work;
  const gate = run.quality?.scan;
  const before = run.baseline?.counts;
  const after = run.verification?.counts;
  const testCounts = (title, value) => `${title}: ${count(value?.passed)} passed, ${count(value?.failed)} failed.`;
  const lanes = c?.lanes ?? [];
  const findings = run.baseline?.failures?.filter(row => row.category === 'functional-assertion') ?? [];
  return { id: run.id, repository: run.repository, evidence: run, title: c || run.result?.status === 'verification-only' ? 'Functional campaign report' : 'Repair and verification report',
    summary: c ? `${count(w.independentlyVerifiedProbes)} independently verified checks. Termination: ${c.termination ?? 'not recorded'}.` : run.result.status === 'verification-only' ? 'The pinned baseline was verified locally. No repair or upload was attempted.' : `Run outcome: ${run.result.status}.`,
    timeline: (c?.timeline ?? run.ledger?.activity ?? []).filter(row => row.at != null).map(row => ({ at: new Date(row.at).toISOString(), label: [row.stage ?? row.task, row.event].filter(Boolean).join(' · ') })),
    sections: [section('What was tested', ...(c ? [`${w.behaviorCoverage.conclusive}/${w.behaviorCoverage.approved} requirements covered.`,
      ...lanes.map(row => `${row.subject}: ${row.contract}`)] : [run.repository.source ?? 'Scoped regression suite'])),
    section('Functional outcomes and confirmed findings', ...(c ? [totals(w.passedProbes, w.assertionFailures, w.inconclusive),
      `${count(c.confirmedDefects)} confirmed defects.`, ...(c.defects ?? []).map(row => `${row.lane}: reproduced mismatch.`)] :
      [testCounts('Baseline', before), ...findings.map(row => `${row.test}: expected ${row.expected}; observed ${row.actual}.`)])),
    section('AI repairs, verification and quality', ...(c ? [`${count(c.verifiedRepairs)} verified repairs.`, ...lanes.filter(row => row.repairStatus || row.qualityGate).flatMap(row => [
      `${row.subject}: repair ${row.repairStatus ?? 'not recorded'}; gate ${row.qualityGate ?? 'not recorded'}.${row.analysisId ? ` Analysis ${row.analysisId}.` : ''}`,
      ...(row.before || row.after ? [testCounts('Before', row.before), testCounts('After', row.after)] : []),
    ])] : [testCounts('After repair', after), `SonarQube: ${gate?.gate?.status ?? 'not recorded'}.${gate?.analysisId ? ` Analysis ${gate.analysisId}.` : ''}`])),
    section('Execution and limitations', ...(c ? [`Elapsed: ${duration(c.timing.elapsedMs)} · productive: ${duration(c.productiveMs)} · unobserved: ${duration(c.timing.unobservedMs)}.`,
      `Provider outcome: ${c.providerBlock ?? 'no provider block recorded'}.`] : ['Acceptance applies only to the recorded regression and quality evidence.'])),
    section('Recommended developer actions', 'Review confirmed failures and any inconclusive evidence before retrying. Review any accepted patch independently before publication.')],
  };
}
