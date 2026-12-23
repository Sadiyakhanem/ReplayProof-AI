import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import Operator from './operator.jsx';

const readOnly = import.meta.env.MODE === 'public-export';
const stages = [['initial', 'Discover & test', 'Omega'], ['repair', 'Propose repair', 'Tirion'], ['verify', 'Independent tests', 'Omega'], ['coverage', 'Measure coverage', 'Node.js'], ['quality', 'Quality gate', 'SonarQube']];
const label = value => String(value ?? 'Not recorded').replaceAll('-', ' ').replaceAll('_', ' ');
const duration = ms => ms == null ? '—' : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}h ` : ''}${Math.floor(ms / 60_000) % 60}m ${Math.floor(ms / 1000) % 60}s`;
const time = value => value == null ? '—' : new Date(value).toLocaleString();
const supports = (value, targets) => targets?.some(target => target.url.toLowerCase() === value.trim().toLowerCase().replace(/\/$/, '').replace(/\.git$/, ''));

async function api(path, options) {
  const response = await fetch(`/api${path}`, options);
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('API unavailable. Start the ReplayProof backend.');
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error ?? 'Could not load campaign evidence.'), { id: data.id });
  return data;
}

const formatCount = value => typeof value === 'number' ? value.toLocaleString('en-US') : value;
function Badge({ value, text }) {
  return <span className={`badge badge-${value ?? 'pending'}${text ? ' badge-literal' : ''}`}>{text ?? label(value ?? 'not available')}</span>;
}
function Metric({ title, value, note }) {
  return <div className="metric"><span>{title}</span><strong>{formatCount(value)}</strong><small>{note}</small></div>;
}
function Panel({ title, tag, children }) {
  return <section className="panel"><header><h2>{title}</h2>{tag && <span className="tag">{tag}</span>}</header>{children}</section>;
}
function Tests({ title, report }) {
  return <div className="test-result"><div className="row"><b>{title}</b><Badge value={report?.status} /></div>{report?.counts ?
    <><div className="test-count"><strong>{report.counts.passed}</strong> passed <strong>{report.counts.failed ?? '—'}</strong> failed</div>
      <small>{report.counts.tests} tests · {report.files.length} files · {report.counts.skipped} skipped</small>
      {report.omega?.length > 0 && <div className="checkpoint">Omega · {report.omega.length} checkpoints · {label(report.omega.at(-1).phase)}</div>}</>
    : <p className="muted">No completed test counts yet.</p>}</div>;
}
function Timeline({ ledger }) {
  if (!ledger?.activity.length) return <p className="muted">No scheduler events yet.</p>;
  const tasks = Object.fromEntries(ledger.targets.map(target => [target.id, target]));
  return <ol className="timeline">{ledger.activity.map((event, i) => {
    const target = tasks[event.target_id];
    const stage = stages.find(([key]) => key === target?.task);
    const parent = tasks[target?.parentId];
    const previous = stages.find(([key]) => key === parent?.task);
    return <li key={`${event.at}-${i}`}><div className="row"><b>{event.event === 'handoff' && previous && stage ? `${previous[2]} → ${stage[2]}` : stage?.[1] ?? 'Scheduler'}</b><time>{time(event.at)}</time></div>
      <small>{label(event.event)}{event.event === 'handoff' && stage ? ` · ${stage[1]}` : ''}{event.reason ? ` · ${label(event.reason)}` : ''}</small></li>;
  })}</ol>;
}

function Campaign({ run }) {
  const gate = run.quality?.scan.gate;
  const coverage = gate?.conditions.find(condition => condition.metric === 'new_coverage');
  const settled = run.ledger?.targets.filter(target => ['complete', 'rejected', 'blocked'].includes(target.state)).length ?? 0;
  return <>
    <div className="run-header"><div><p className="eyebrow">{run.kind === 'historical-demonstration' ? 'HISTORICAL DEMONSTRATION' : 'PUBLIC REPOSITORY CAMPAIGN'}</p><h2>{run.repository.name}</h2><code>{run.id}</code></div><Badge value={run.status} /></div>
    <div className="metrics"><Metric title="Stages settled" value={`${settled} / ${stages.length}`} note="From SQLite scheduler" />
      <Metric title="Execution duration" value={duration(run.durationMs)} note={run.startedAt ? `Started ${time(run.startedAt)}` : 'Awaiting scheduler'} />
      <Metric title="Quality gate" value={gate?.status ?? '—'} note="Analysis-specific result" />
      <Metric title="New coverage" value={coverage?.actual != null ? `${coverage.actual}%` : '—'} note={coverage?.threshold != null ? `${coverage.threshold}% required` : 'Not reported'} /></div>
    <Panel title="Pipeline progress" tag="DURABLE WORKFLOW">{run.ledger?.timing && <p className="muted">Recorded active {duration(run.ledger.timing.activeMs)} · scheduled idle {duration(run.ledger.timing.idleMs)} · unobserved {duration(run.ledger.timing.unobservedMs)}</p>}<progress max={stages.length} value={settled} aria-label="Campaign stages settled" />
      <div className="stages">{stages.map(([key, title, owner]) => <div key={key}><small>{owner}</small><b>{title}</b><Badge value={run.ledger?.targets.find(target => target.task === key)?.state ?? 'not scheduled'} /></div>)}</div></Panel>
    <div className="columns"><Panel title="Agent activity" tag="SCHEDULER LEDGER"><Timeline ledger={run.ledger} /></Panel>
      <Panel title="Repository & defects" tag={run.repository.caseName}><p>{run.repository.url ? <a href={run.repository.url} target="_blank" rel="noreferrer">{run.repository.url}</a> : run.repository.name}</p>
        <dl><dt>Version</dt><dd>{run.repository.version ?? 'Owned fixture'}</dd><dt>Revision</dt><dd><code>{run.repository.revision ?? '—'}</code></dd><dt>Scoped source</dt><dd><code>{run.repository.source}</code></dd></dl>
        <h3>Discovered functional defects</h3>{run.baseline?.failures.filter(failure => failure.category === 'functional-assertion').map((failure, index) =>
          <div className="defect" key={index}><b>{failure.test}</b><small>{failure.file}{failure.line ? `:${failure.line}` : ''}</small><div>Expected <code>{failure.expected}</code> · Actual <code>{failure.actual}</code></div></div>)}
        {!run.baseline?.failures.some(failure => failure.category === 'functional-assertion') && <p className="muted">No functional assertions recorded.</p>}</Panel></div>
    <div className="columns"><Panel title="Functional verification" tag="INDEPENDENT NODE TESTS"><Tests title="Baseline" report={run.baseline} /><Tests title="Patched working copy" report={run.verification} /></Panel>
      <Panel title="SonarQube analysis" tag="EXACT ANALYSIS"><dl><dt>Gate</dt><dd><Badge value={gate?.status} /></dd><dt>Analysis ID</dt><dd><code>{run.quality?.scan.analysisId ?? '—'}</code></dd></dl>
        {gate?.conditions.map(item => <div className="condition row" key={item.metric}><span>{label(item.metric)} <small>{item.actual ?? '—'} / {item.threshold ?? '—'}</small></span><Badge value={item.status} /></div>)}</Panel></div>
    <Panel title="Tirion patch diff" tag={run.patch?.profile ?? 'PROPOSAL'}>{run.patch ? <><p className="muted hash">SHA-256 <code>{run.patch.digest}</code></p><pre className="diff" aria-label="Proposed patch diff"><code><span className="diff-label">{run.repository.source} · line {run.patch.start}</span>{run.patch.rows.map((row, i) => <span key={i} className={`diff-${row.kind}`}>{row.kind === 'added' ? '+ ' : row.kind === 'removed' ? '− ' : '  '}{row.text}</span>)}</code></pre></> : <p className="muted">{run.rejection ? `Rejected proposal · ${label(run.rejection.retention)} audit retained locally.` : 'No reviewed public-source diff available.'}</p>}</Panel>
    <Panel title="Final report" tag="CAMPAIGN OUTCOME"><div className="row"><Badge value={run.result?.status ?? run.status} /><small>{time(run.result?.at ?? run.exit?.at)}</small></div>
      <p>{run.result ? label(run.result.reason) : run.exit ? 'The runner exited without a final outcome. Inspect the saved evidence before retrying.' : 'Final outcome not recorded.'}</p><code>data/{run.id}/</code></Panel>
  </>;
}

function OmegaProgress({ campaign, statusText }) {
  return <Panel title={campaign.termination ? 'Recorded Omega campaign' : 'Omega campaign progress'} tag="M8 · LOCAL EVIDENCE">
    <div className="row"><code>{campaign.id}</code><Badge value={campaign.termination ?? 'in progress'} text={statusText} /></div>
    <p className="muted">Elapsed {duration(campaign.timing.elapsedMs)} · window {duration(campaign.windowMs)}.{campaign.termination ? <> Recorded termination: <code>{campaign.termination}</code>.</> : ' The scheduler ends when approved work is exhausted.'}</p>
    <div className="metrics">
      <Metric title="Passing probes" value={campaign.work.passedProbes} note={`${formatCount(campaign.work.independentlyVerifiedProbes)} independently verified checks · ${formatCount(campaign.work.assertionFailures)} assertion failures`} />
      <Metric title="Behavior coverage" value={`${campaign.work.behaviorCoverage.conclusive}/${campaign.work.behaviorCoverage.approved}`} note={`${campaign.work.behaviorCoverage.independentlyVerified} independently verified · not code coverage`} />
      <Metric title="Productive time" value={duration(campaign.productiveMs)} note={`Scheduled idle ${duration(campaign.timing.idleMs)}`} />
      <Metric title="Model calls" value={campaign.usage.modelSteps.observed} note={`${campaign.launches} launches · ${campaign.usage.modelSteps.missingReceipts} unmeasured`} />
      <Metric title="Confirmed defects" value={campaign.confirmedDefects} note={`${campaign.candidates} candidates · ${campaign.unresolved.length} unresolved lanes`} />
    </div>
    <p className="muted">Unobserved {duration(campaign.timing.unobservedMs)} · {formatCount(campaign.work.inconclusive ?? 0)} inconclusive checks</p>
    {campaign.sixHourEstimate.routes.filter(route => route.neededDistinctProbes !== null).map(route =>
      <p className="muted" key={route.profile}>{label(route.profile)}: six-hour estimate of {formatCount(route.neededDistinctProbes)} distinct probes and {formatCount(route.neededAttempts) ?? 'unknown'} requests, based on {formatCount(route.measuredProbes)} verified probes. Not a quota or readiness check.</p>)}
    {campaign.providerSwitch && <p>Provider fallback: {label(campaign.providerSwitch.from)} → {label(campaign.providerSwitch.to)} ({label(campaign.providerSwitch.reason)})</p>}
    {campaign.providerBlock && <p className="warning">Investigation provider: {label(campaign.providerBlock)}</p>}
    {campaign.lanes.map(lane => <div className="row condition" key={lane.lane}>
      <span><b>{lane.subject}</b> · {lane.contract}</span><Badge value={lane.qualityGate ?? lane.repairStatus ?? lane.stages.at(-1)?.reason ?? 'pending'} />
    </div>)}
    <h3>Recent handoffs and recovery</h3>
    <ol className="timeline">{campaign.timeline.filter(item => ['handoff', 'interrupted', 'resumed'].includes(item.event)).slice(-8).map((item, i) =>
      <li className="row" key={`${item.at}-${i}`}><span>{label(item.event)} · {item.lane == null ? 'Workflow-level event' : label(item.lane)} · {label(item.stage)}</span><time>{time(item.at)}</time></li>)}</ol>
  </Panel>;
}

function App() {
  const [info, setInfo] = useState(null);
  const [run, setRun] = useState(null);
  const [picked, setPicked] = useState(null);
  const [input, setInput] = useState('');
  const [network, setNetwork] = useState('');
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const request = useRef(null);
  useEffect(() => {
    let mounted = true;
    let timer;
    async function refresh() {
      try {
        if (readOnly) {
          const response = await fetch('./snapshot.json');
          if (!response.ok) throw new Error('Reviewed public snapshot unavailable.');
          const snapshot = await response.json();
          if (mounted) { setInfo({ history: snapshot.history, unavailable: [] }); setRun(snapshot.history.find(item => item.id === picked) ?? snapshot.history[0]); setNetwork(''); }
        } else {
          const dashboard = await api('/dashboard');
          if (!mounted) return;
          setInfo(dashboard);
          const id = picked ?? dashboard.active ?? dashboard.omegaCampaigns[0]?.id ?? dashboard.history[0]?.id;
          const next = id ? await api(`/campaigns/${encodeURIComponent(id)}`) : null;
          if (mounted) { setRun(next); setNetwork(''); }
        }
      } catch (error) { if (mounted) setNetwork(error.message); }
      finally { if (mounted && !readOnly) timer = setTimeout(refresh, 1500); }
    }
    refresh();
    return () => { mounted = false; clearTimeout(timer); };
  }, [picked]);
  async function launch(event) {
    event.preventDefault();
    if (readOnly || !supports(input, info?.targets) || sending) return;
    setSending(true);
    setNotice('');
    request.current ??= crypto.randomUUID();
    try {
      const output = await api('/campaigns', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ReplayProof-Launch': '1' },
        body: JSON.stringify({ repository: input, requestId: request.current }) });
      setPicked(output.id);
      setNotice(output.reused ? 'Showing the existing launch.' : 'Campaign dispatched. Evidence will appear as stages complete.');
      request.current = null;
    } catch (error) {
      if (error.id) setPicked(error.id);
      setNotice(error.message);
    } finally { setSending(false); }
  }
  return <div className="layout"><aside><div className="brand"><span>RP</span><div>ReplayProof AI<small>RELIABILITY CONSOLE</small></div></div>
    <h2>Campaign history</h2>{!readOnly && info?.omegaCampaigns?.length > 0 && <section><h2>Omega campaigns</h2><nav aria-label="Omega campaigns">
      {info.omegaCampaigns.map(item => <button key={item.id} type="button" className={(picked ?? run?.id) === item.id ? 'selected' : ''} onClick={() => { setPicked(item.id); setRun(null); }}><b>{item.id}</b><small>{time(item.startedAt)} · {label(item.termination ?? 'in progress')}</small></button>)}
    </nav></section>}{[['public-repository', 'Public repository campaigns'], ['historical-demonstration', 'Historical demonstrations']].map(([kind, title]) => {
      const entries = info?.history.filter(item => item.kind === kind) ?? [];
      return entries.length > 0 && <section key={kind}><h2>{title}</h2><nav aria-label={title}>{entries.map(item => <button key={item.id} type="button" className={(picked ?? run?.id) === item.id ? 'selected' : ''} onClick={() => { setPicked(item.id); setRun(null); }}><b>{item.repository.name}</b><small>{time(item.startedAt)} · {label(item.status)}</small></button>)}</nav></section>;
    })}
    {info?.history.length === 0 && <p className="muted">No readable campaigns.</p>}{info?.unavailable.length > 0 && <p className="muted">{info.unavailable.length} campaign(s) temporarily unreadable.</p>}<footer>{readOnly ? 'PUBLIC READ-ONLY SNAPSHOT' : 'LOCAL OPERATOR WORKSPACE'}</footer></aside>
    <main><div className="masthead"><div><p className="eyebrow">OPERATIONS / FUNCTIONAL RELIABILITY</p><h1>Campaign dashboard</h1><p>Track every handoff, verify each repair, and review the evidence.</p></div><Badge value={network ? 'offline' : readOnly ? 'read-only' : info ? 'connected' : 'connecting'} /></div>
      {!readOnly && <Panel title="Launch a campaign" tag="AUTHORIZED TARGETS ONLY"><form onSubmit={launch}><label htmlFor="repository">GitHub repository URL</label><div className="launch-row"><input id="repository" type="url" value={input} onChange={event => setInput(event.target.value)} placeholder={info?.target.url ?? 'https://github.com/owner/repository'} /><button disabled={!info || !supports(input, info?.targets) || Boolean(info.active || info.launchBlocker || network) || sending}>{sending ? 'Launching…' : info?.active ? 'Campaign pending or running' : 'Start'}</button></div></form>
        <p className="muted">Pinned targets: {info?.targets.map(target => `${target.name} v${target.version}`).join(', ') ?? 'Simple Statistics'} · up to six hours. Only an enabled es-toolkit target permits scoped repair and SonarQube upload.</p>
        {input && !supports(input, info?.targets) && <p className="warning" role="status">This repository is not enabled for dashboard launch.</p>}
        {info?.launchBlocker && <p className="warning">{info.launchBlocker}</p>}{notice && <p role="status">{notice}</p>}</Panel>}
      {readOnly && <p className="muted">Reviewed public evidence only. This snapshot cannot launch campaigns.</p>}

      {!readOnly && info?.toolkitCalibration && <Panel title="es-toolkit calibration" tag="OFFLINE ONLY">
        <p className="muted"><code>{info.toolkitCalibration.id}</code> · {label(info.toolkitCalibration.termination ?? 'not settled')} · six-hour readiness not established</p>
        <div className="metrics">
          <Metric title="Passing requirements" value={info.toolkitCalibration.work.passed} note={`${info.toolkitCalibration.work.independentlyChecked}/${info.toolkitCalibration.work.planned} independently checked`} />
          <Metric title="Confirmed failures" value={info.toolkitCalibration.work.confirmedFailures} note={`${info.toolkitCalibration.work.failed} initial assertion failures`} />
          <Metric title="Recorded active" value={duration(info.toolkitCalibration.timing.activeMs)} note={`${info.toolkitCalibration.capacity.measuredBatches} measured batches · no provider requests`} />
        </div>
        {info.toolkitCalibration.batches.map(batch => <div className="row condition" key={batch.id}>
          <span>{label(batch.id)} · {batch.receipts[0]?.passed.length ?? 0}/{batch.requirements.length} passed · {batch.modules.length} scoped APIs</span><Badge value={batch.receipts[0]?.status ?? 'pending'} />
        </div>)}
      </Panel>}
      {!readOnly && info?.expandedNumericalAudit && <Panel title="Expanded numerical audit" tag="LOCAL TESTS ONLY">
        <div className="metrics"><Metric title="Completed batches" value={info.expandedNumericalAudit.progress.complete} note={`${info.expandedNumericalAudit.handoffs} investigation handoffs`} />
          <Metric title="Reproduced assertions" value={info.expandedNumericalAudit.confirmed} note="Not an authorization to repair" />
          <Metric title="Recorded active" value={duration(info.expandedNumericalAudit.timing.activeMs)} note={`Scheduled idle ${duration(info.expandedNumericalAudit.timing.idleMs)}`} />
          <Metric title="Scheduler" value={label(info.expandedNumericalAudit.termination ?? 'not settled')} note={`${info.expandedNumericalAudit.progress.blocked} blocked`} /></div>
        {info.expandedNumericalAudit.results.map(batch => <div className="row condition" key={`${batch.suite}-${batch.phase}`}>
          <span>{label(batch.suite)} · {batch.phase === 'initial' ? 'baseline' : 'investigation'} · {batch.passed} passed / {batch.failed} failed / {batch.skipped} skipped</span><Badge value={batch.status} /></div>)}
      </Panel>}
      {!readOnly && !info?.expandedNumericalAudit && info?.numericalAudit && <Panel title="M8 numerical audit" tag="LOCAL TESTS ONLY">
        <div className="metrics"><Metric title="Completed checks" value={info.numericalAudit.completedChecks} note={`${info.numericalAudit.handoffs} automatic handoffs`} />
          <Metric title="Assertion findings" value={info.numericalAudit.findings} note="No repairs or uploads authorized" />
          <Metric title="Recorded active" value={duration(info.numericalAudit.timing.activeMs)} note={`Scheduled idle ${duration(info.numericalAudit.timing.idleMs)}`} />
          <Metric title="Scheduler" value={label(info.numericalAudit.termination ?? 'not settled')} note={`${info.numericalAudit.progress.blocked} blocked`} /></div>
        {info.numericalAudit.results.map(item => <div className="row condition" key={item.contract}><span>{item.module} · {item.contract}</span><Badge value={item.verdict} /></div>)}
      </Panel>}
      {network && <p className="warning" role="alert">{network}</p>}
      {run?.kind === 'omega-m8' ? <>
        {run.campaign && <OmegaProgress campaign={run.campaign} />}
        <Panel title="Campaign report" tag="LOCAL EVIDENCE"><div className="row"><code>{run.id}</code><Badge value={run.status} /></div>
          {run.reportReady ? <p><a href={`/api/campaigns/${encodeURIComponent(run.id)}`}>View campaign evidence (JSON)</a> · <code>data/{run.id}/morning-report.json</code></p>
            : <p>{run.status === 'incomplete' ? 'The worker exited without a report. Inspect prerequisites before resuming.' : run.status === 'unconfirmed' ? 'The worker exit is unconfirmed. Inspect the ledger before attempting recovery.' : 'Waiting for the worker to persist evidence.'}</p>}
        </Panel>
      </> : run ? <Campaign run={run} /> : <div className="empty">{info ? 'Select a saved campaign to inspect its evidence.' : readOnly ? 'Loading reviewed evidence…' : 'Connecting to the local API…'}</div>}</main></div>;
}

createRoot(document.getElementById('root')).render(readOnly ? <App /> :
  <Operator ui={{ api, label, duration, time, supports, Badge, Metric, Panel, Campaign, OmegaProgress }} />);
