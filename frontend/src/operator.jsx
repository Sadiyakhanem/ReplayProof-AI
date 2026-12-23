import React, { useEffect, useRef, useState } from 'react';
import evidence from '../../showcase/evidence.json';
import './operator.css';
import ReportView from '../../showcase/src/report-view.jsx';
import { historicalReports, operatorReport, repositories, reportsFor, statistics, toolkit } from '../../showcase/src/reports.mjs';

const { overnight, repair, recovery } = evidence;
const cartId = 'm5-cart-20261221T093108053Z';
const pinned = new Set([overnight.id, repair.id, recovery.id, cartId]);
const sections = [['overview', 'Overview'], ['new', 'New Campaign'], ['activity', 'Live Activity'], ['history', 'Campaign History'],
  ['reports', 'Morning Reports'], ['recovery', 'Recovery Evidence'], ['settings', 'Settings']];
const featuredReports = historicalReports(evidence);
const modeNames = { adaptive: 'Autonomous adaptive testing', local: 'Local functional testing · no AI or uploads', bounded: 'Bounded functional investigation', repair: 'Scoped harmonic mean repair' };
const fmt = new Intl.NumberFormat('en-US');
const overnightStatus = overnight.termination === 'native-execution-inconclusive' ? 'Run ended — final batch inconclusive' : undefined;
const sectionFromHash = () => sections.some(([id]) => `#${id}` === location.hash) ? location.hash.slice(1) : 'overview';
const repositoryName = item => item.repository?.name ?? 'Repository not identified';

export default function Operator({ ui }) {
  const { api, label, duration, time, supports, Badge, Metric, Panel, Campaign, OmegaProgress } = ui;
  const [page, setPage] = useState(sectionFromHash);
  const [info, setInfo] = useState(null);
  const [run, setRun] = useState(null);
  const [picked, setPicked] = useState(null);
  const [input, setInput] = useState('');
  const [scope, setScope] = useState('');
  const [mode, setMode] = useState('adaptive');
  const [network, setNetwork] = useState('');
  const [detailError, setDetailError] = useState('');
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const request = useRef(null);
  useEffect(() => {
    const sync = () => setPage(sectionFromHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer;
    const controller = new AbortController();
    async function refresh() {
      try {
        const dashboard = await api('/dashboard', { signal: controller.signal });
        if (stopped) return;
        setInfo(dashboard);
        setNetwork('');
        const id = picked ?? (!scope || dashboard.activeRepository?.url === scope ? dashboard.active : null);
        if (!id) return;
        try {
          const query = scope ? `?repository=${encodeURIComponent(scope)}` : '';
          const detail = await api(`/campaigns/${encodeURIComponent(id)}${query}`, { signal: controller.signal });
          if (!stopped) { setRun(detail); setDetailError(''); }
        } catch (error) { if (!stopped) { setRun(null); setDetailError(error.message); } }
      } catch (error) { if (!stopped) setNetwork(error.message); }
      finally { if (!stopped) timer = setTimeout(refresh, 1500); }
    }
    refresh();
    return () => { stopped = true; clearTimeout(timer); controller.abort(); };
  }, [picked, scope]);
  function navigate(section) { setPage(section); location.hash = section; }
  function view(id, section = 'activity', repositoryUrl = scope) { setRun(null); setDetailError(''); setPicked(id); setScope(repositoryUrl); navigate(section); }
  function changeScope(url) { setScope(url); setRun(null); setPicked(null); setDetailError(''); setNotice(''); }
  function change(value) {
    setInput(value);
    const repo = repositories.find(item => supports(value, [item]));
    changeScope(repo?.url ?? '');
    setMode(repo?.url === statistics ? 'bounded' : 'adaptive');
  }
  const options = info?.launchOptions ?? [];
  const selected = options.find(option => supports(input, [option]));
  const launchMode = selected?.modes.find(item => item.mode === mode);
  const unmet = launchMode?.checks.filter(check => check.state === 'blocked') ?? [];
  const blocked = !selected || !launchMode || !info || info.active || network || sending || unmet.length > 0;
  const setupRequired = Boolean(network || unmet.length || (!selected && info?.launchBlocker));
  const launchSummary = setupRequired ? 'Setup required' : info?.active ? 'Another campaign is active or unconfirmed' :
    input && !selected && info ? 'URL not approved' : !info ? 'Checking local API' : !selected ? 'Select an approved repository' : 'Worker checks at dispatch';
  async function launch(event) {
    event.preventDefault();
    if (blocked) return;
    setSending(true);
    setNotice('');
    if (request.current?.repository !== selected.url || request.current.mode !== mode) request.current = { repository: selected.url, mode, requestId: crypto.randomUUID() };
    try {
      const output = await api('/campaigns', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ReplayProof-Launch': '1' },
        body: JSON.stringify(request.current) });
      request.current = null;
      view(output.id, 'activity', selected.url);
      setNotice(output.reused ? 'Existing launch recovered.' : 'Campaign dispatched. Progress will update from the persisted ledger.');
    } catch (error) { setNotice(/REPLAYPROOF_|SONAR_/.test(error.message) ? 'Setup required. Review this mode in Settings.' : error.message); }
    finally { setSending(false); }
  }
  const allRuns = [...(info?.omegaCampaigns ?? []), ...(info?.history ?? [])];
  const list = reportsFor(allRuns, scope).filter(item => !pinned.has(item.id) && item.id !== info?.active);
  const historical = reportsFor(featuredReports, scope);
  const selectedReport = picked ? historical.find(item => item.id === picked) ?? (run?.id === picked && (!scope || run.repository?.url === scope) ? operatorReport(run) : null) : null;
  const visibleRun = run && (!scope || run.repository?.url === scope) ? run : null;
  const showToolkit = !scope || scope === toolkit;
  const showStatistics = !scope || scope === statistics;
  const historyRows = items => items.length ? <div className="op-rows">{items.map(item => <button type="button" key={item.id} onClick={() => view(item.id)}>
    <strong>{repositoryName(item)}</strong><small>{time(item.startedAt)}</small><Badge value={item.termination ?? item.status ?? 'unconfirmed'} />
  </button>)}</div> : <p className="muted">No other readable runs.</p>;
  const recoverySummary = <><div className="metrics"><Metric title="Preserved" value={recovery.preserved} /><Metric title="Newly completed" value={recovery.added} />
    <Metric title="Distinct checks" value={fmt.format(recovery.distinct)} /><Metric title="Recommitted batches" value={recovery.recommitted} /></div>
    <p>{recovery.complete}/24 batches completed · verification <strong className="op-green">{recovery.verdict}</strong></p></>;

  return <div className="layout operator"><aside><a className="brand" href="#overview"><span>RP</span><div>ReplayProof AI<small>OPERATOR WORKSPACE</small></div></a>
    <nav aria-label="Operator sections">{sections.map(([id, name], i) => <a key={id} href={`#${id}`} aria-current={page === id ? 'page' : undefined}><small>0{i + 1}</small>{name}</a>)}</nav>
    <footer><span className="op-dot" /> LOOPBACK ONLY<br />Historical evidence and local operations</footer></aside>
    <main id="workspace"><div className="masthead"><div><p className="eyebrow">REPLAYPROOF AI / {sections.find(([id]) => id === page)[1].toUpperCase()}</p>
      <h1>{page === 'overview' ? 'Autonomous reliability' : sections.find(([id]) => id === page)[1]}</h1><p>Autonomous Software Reliability Engineering</p></div>
      <Badge value={network ? 'offline' : info ? 'connected' : 'connecting'} /></div>
    {network && <p className="warning" role="alert">Local API unavailable. Start the loopback API and refresh.</p>}
    {['overview', 'activity', 'history', 'reports', 'recovery'].includes(page) && <label className="op-filter">Repository evidence <select value={scope} onChange={event => changeScope(event.target.value)}><option value="">All repositories</option>{repositories.map(repo => <option key={repo.url} value={repo.url}>{repo.name}</option>)}</select></label>}
    {(page === 'overview' || page === 'new') && <Panel title="Start from a GitHub repository" tag="PINNED & AUTHORIZED">
      <p className="muted">Select a reviewed target. The URL selects an approved execution plan; it never clones or runs an arbitrary repository.</p>
      <form onSubmit={launch}><label htmlFor="repository">GitHub repository URL</label><div className="launch-row"><input id="repository" type="url" value={input}
        onChange={event => change(event.target.value)} placeholder="https://github.com/owner/repository" /><button disabled={Boolean(blocked)}>{sending ? 'Dispatching…' : 'Start campaign'}</button></div></form>
      <div className="op-examples" aria-label="Supported repository examples">{(options.length ? options : repositories).map(option => <button type="button" key={option.url} aria-pressed={selected?.url === option.url} onClick={() => change(option.url)}>{option.name} {option.version && <small>v{option.version}</small>}</button>)}</div>
      {selected && <label className="op-filter">Approved target: {selected.name} v{selected.version} <select value={mode} onChange={event => { setMode(event.target.value); setNotice(''); }}>{selected.modes.map(item => <option key={item.mode} value={item.mode}>{modeNames[item.mode]}</option>)}</select></label>}
      <details className="op-readiness"><summary>Launch requirements <span className={setupRequired ? 'op-setup' : 'muted'}>{launchSummary}</span></summary>
        {network && <p className="warning">The local API is unavailable. Launch checks cannot be confirmed.</p>}
        {info?.active && <p className="warning">Another run is active or has an unconfirmed exit. {(!scope || info.activeRepository?.url === scope) && <button type="button" className="op-link" onClick={() => view(info.active)}>Inspect campaign</button>}</p>}
        {input && !selected && info && <p className="warning">This URL is not an approved launch target.</p>}
        <p>{selected ? `${modeNames[mode]}. ${unmet.length ? 'This mode needs local setup before launch.' : 'The worker checks pinned inputs before execution.'}` : 'Select a supported repository to choose a campaign mode.'}</p>
        <a href="#settings">Open operator Settings</a>
      </details>
      {notice && <p role="status">{notice}</p>}
    </Panel>}
    {page === 'overview' && <>{showToolkit && <Panel title="Overnight autonomous campaign" tag="ES-TOOLKIT · HISTORICAL">
      {overnight.timing.elapsedMs >= 21_600_000 && <p className="op-green"><strong>Six-hour runtime achieved</strong></p>}
      <div className="metrics"><Metric title="Independently verified" value={fmt.format(overnight.verified)} /><Metric title="Elapsed" value={duration(overnight.timing.elapsedMs)} />
        <Metric title="Omega checkpoints" value={fmt.format(overnight.checkpoints)} /><Metric title="Approved requirements" value={`${overnight.requirements.covered}/${overnight.requirements.approved}`} /></div>
      <p className="muted">{fmt.format(overnight.handoffs)} deterministic workflow handoffs · {overnight.modelRequests} model requests.</p>
      <p className="warning"><strong>{overnightStatus ?? label(overnight.termination)}</strong><br />{fmt.format(overnight.lanes.reduce((n, lane) => n + lane.failed, 0))} assertion failures · {fmt.format(overnight.inconclusive)} inconclusive checks were excluded. Recorded termination: <code>{overnight.termination}</code>.</p>
      <p className="muted">Productive time: {duration(overnight.timing.activeMs)} · Unobserved time: {duration(overnight.timing.unobservedMs)}</p>
      <button className="op-link" onClick={() => view(overnight.id, 'reports', toolkit)}>Read overnight report</button></Panel>}
      <div className="columns">{showStatistics && <Panel title="Simple Statistics repair" tag="SEPARATE RUN"><p>{repair.before.passed} passed / {repair.before.failed} failed → {repair.after.passed} passed / {repair.after.failed} failed.</p>
        <p>SonarQube gate {repair.gate} · {repair.newCoverage}% new-code coverage · {repair.decision}.</p><button className="op-link" onClick={() => view(repair.id, 'reports', statistics)}>Read repair report</button></Panel>}
      {showToolkit && <Panel title="es-toolkit crash recovery" tag="SEPARATE RUN"><p><strong className="op-green">Verification {recovery.verdict}</strong> · {recovery.complete}/24 batches complete.</p><p>{recovery.preserved} batches preserved · {recovery.added} newly completed · {fmt.format(recovery.distinct)} distinct checks · {recovery.recommitted} recommitted.</p><a href="#recovery">Inspect recovery evidence</a></Panel>}</div></>}
    {page === 'activity' && <><Panel title="Selected workflow" tag="PERSISTED EVENTS"><p className="muted">Workflow handoffs are deterministic events, not model requests.</p>
      {notice && <p role="status">{notice}</p>}{info?.active && (!scope || info.activeRepository?.url === scope) && <button className="op-link" onClick={() => view(info.active)}>Follow current run</button>}
      {!visibleRun && !detailError && <p>No selected activity for this repository. Choose a run from Campaign History or start one from New Campaign.</p>}
      {detailError && <p className="warning">{detailError}</p>}</Panel>
      {visibleRun?.kind === 'omega-m8' ? <>{run.campaign && <OmegaProgress campaign={run.campaign} statusText={run.id === overnight.id && run.campaign.termination === overnight.termination ? overnightStatus : undefined} />}<Panel title="Campaign report" tag="LOCAL EVIDENCE">
        <div className="row"><code>{run.id}</code><Badge value={run.status} text={run.id === overnight.id && run.campaign?.termination === overnight.termination ? overnightStatus : undefined} /></div>{run.reportReady ? <p><button className="op-link" onClick={() => view(run.id, 'reports')}>Read morning report</button></p> : <p>{run.status === 'incomplete' ? 'Worker exited without a settled report.' : 'No settled report yet.'}</p>}</Panel></> : visibleRun ? <><Campaign run={visibleRun} />{visibleRun.result && <button className="op-link" onClick={() => view(visibleRun.id, 'reports')}>Read morning report</button>}</> : null}</>}
    {page === 'history' && <><Panel title="Featured repository runs" tag="HISTORICAL"><div className="op-rows">
      {historical.map(report => <button key={report.id} onClick={() => view(report.id, 'reports', report.repository.url)}><strong>{report.repository.name}</strong><small>{report.title}</small></button>)}</div></Panel>
      <details className="panel"><summary>Other repository runs · {list.filter(item => item.kind !== 'historical-demonstration').length}</summary>{historyRows(list.filter(item => item.kind !== 'historical-demonstration'))}</details>
      <details className="panel"><summary>Calibration and development evidence</summary>
        {[['es-toolkit calibration', showToolkit && info?.toolkitCalibration], ['Expanded numerical audit', showStatistics && info?.expandedNumericalAudit], ['M8 numerical audit', showStatistics && info?.numericalAudit]].map(([title, item]) => item &&
          <details className="condition" key={title}><summary>{title} · {label(item.termination ?? 'unconfirmed')}</summary><pre className="op-evidence">{JSON.stringify(item, null, 2)}</pre></details>)}
        <p className="muted">These are the API’s available audit summaries. Original run folders remain unchanged.</p></details>
      {!scope && <details className="panel"><summary>Historical Demonstrations</summary><div className="op-rows">
        <button onClick={() => view(cartId, 'activity', '')}><strong>Owned shopping cart fixture</strong><small>Historical demonstration</small><Badge value={info?.history.find(item => item.id === cartId)?.status} /></button></div>
        {historyRows(list.filter(item => item.kind === 'historical-demonstration'))}</details>}</>}
    {page === 'reports' && <><Panel title="Settled campaign reports" tag="RECORDED EVIDENCE"><div className="op-rows">
      {historical.map(report => <button key={report.id} onClick={() => view(report.id, 'reports', report.repository.url)}><strong>{report.repository.name}</strong><small>{report.title}</small></button>)}
      {list.filter(item => item.repository?.url && (item.termination || item.result)).map(item => <button key={item.id} onClick={() => view(item.id, 'reports', item.repository.url)}><strong>{repositoryName(item)}</strong><small>{time(item.startedAt)} · {label(item.termination ?? item.status)}</small></button>)}</div>
      {detailError && !selectedReport && <p className="warning">{detailError}</p>}</Panel>{selectedReport && <ReportView report={selectedReport} />}</>}
    {page === 'recovery' && (showToolkit ? <Panel title="es-toolkit crash recovery" tag="VERIFIED HISTORICAL EVIDENCE"><code>{recovery.id}</code>{recoverySummary}
      <ol className="timeline">{recovery.timeline.map(row => <li key={row.at}><strong>{row.label}</strong><small>{row.at}</small></li>)}</ol></Panel> :
      <Panel title="Recovery evidence"><p>No reviewed recovery demonstration for this repository.</p></Panel>)}
    {page === 'settings' && <Panel title="Local execution settings" tag="OPERATOR ONLY">
      <p>Configure Tirion profiles and SonarQube credentials in the local API environment. This page never reads or edits credential values, and no quota or remote gate is probed here.</p>
      {options.map(option => <details className="condition" key={option.url}><summary>{option.name}</summary>{option.modes.map(item => <div key={item.mode}>
        <h3>{modeNames[item.mode]}</h3>{item.mode === 'adaptive' && <p>Gemini fallback: {item.geminiEnabled ? 'operator-attested no-charge allowance; checked by the worker' : 'disabled'}</p>}
        <ul>{item.checks.map(check => <li key={check.label}><strong>{check.label}:</strong> {check.hint}</li>)}</ul></div>)}</details>)}
      {!options.length && <p>Start the local API to inspect configuration.</p>}</Panel>}
    {info?.unavailable.length > 0 && <p className="muted">{info.unavailable.length} evidence entries temporarily unreadable.</p>}
    </main></div>;
}
