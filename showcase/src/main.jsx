import React from 'react';
import { createRoot } from 'react-dom/client';
import evidence from '../evidence.json';
import './styles.css';
import ReportView from './report-view.jsx';
import { historicalReports, repositories, reportsFor, statistics, toolkit } from './reports.mjs';

const { overnight: o, repair: r, recovery: c } = evidence;
const num = new Intl.NumberFormat('en-US');
const n = value => num.format(value);
const elapsed = ms => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m ${s % 60}s`;
};
const stamp = t => `${t.slice(0, 10)} · ${t.slice(11, 19)} UTC`;
const links = [['overview', 'Overview'], ['overnight', 'Overnight'], ['repair', 'Repair'], ['recovery', 'Recovery'], ['architecture', 'Architecture'], ['report', 'Report']];
const blob = (content, type) => URL.createObjectURL(new Blob([content], { type }));
const jsonDownload = blob(JSON.stringify(evidence, null, 2), 'application/json');
const markdownDownload = blob(`# ReplayProof AI · Night Shift\n\nThree separate historical runs.\n\n## Overnight · ${o.id}\n${n(o.verified)} independently verified; ${n(o.inconclusive)} inconclusive. Termination: ${o.termination}.\nElapsed ${elapsed(o.timing.elapsedMs)}, active ${elapsed(o.timing.activeMs)}, idle ${elapsed(o.timing.idleMs)}, unobserved ${elapsed(o.timing.unobservedMs)}.\n${n(o.handoffs)} workflow handoffs, ${n(o.checkpoints)} Omega checkpoints, ${o.modelRequests} model requests.\n\n## Repair · ${r.id}\n${r.before.passed} passed / ${r.before.failed} failed before; ${r.after.passed} passed / ${r.after.failed} failed after.\nSonarQube ${r.gate}; ${r.newCoverage}% new code coverage. Analysis ${r.analysisId}. Decision: ${r.decision}.\n\n## Recovery · ${c.id}\n${c.preserved} preserved, ${c.added} newly completed, ${c.complete}/24 completed. ${n(c.distinct)} distinct tests; ${c.recommitted} recommitted batches. Verdict: ${c.verdict}.\n`, 'text/markdown');

function Badge({ children, tone = 'green' }) { return <span className={`badge ${tone}`}><i />{children}</span>; }
function Heading({ id, count, title, detail, run, status, tone }) {
  return <header className="section-head"><div><p className="eyebrow">{count} / {detail}</p><h2 id={`${id}-title`}>{title}</h2>{run && <code className="run">{run}</code>}</div>{status && <Badge tone={tone}>{status}</Badge>}</header>;
}
function Metric({ label, value, note }) { return <div className="metric"><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>; }
function Timeline({ rows, className = '' }) { return <ol className={`timeline ${className}`}>{rows.map(({ at, label }, i) => <li key={`${at}-${i}`}><div><time dateTime={at}>{stamp(at)}</time><strong>{label}</strong></div></li>)}</ol>; }

function Activity() {
  const scale = Math.ceil(Math.max(...o.bins.map(b => b.verified)) / 2000) * 2000;
  const [selected, setSelected] = React.useState(null);
  const current = selected === null ? null : o.bins[selected];
  return <figure className="panel activity"><figcaption><div><h3>Testing activity</h3><p>Independently verified checks per 10-minute UTC interval</p></div><span className="legend">Verified checks</span></figcaption>
    <div className="plot"><div className="axis" aria-hidden="true">{[scale, scale * .75, scale * .5, scale * .25, 0].map(v => <span key={v}>{n(v)}</span>)}</div>
      <div className="plot-body"><div className="bars" role="group" aria-label="Testing activity by interval">{o.bins.map((b, i) => <button type="button" key={b.at}
        aria-label={`${stamp(b.at)}, ${n(b.verified)} independently verified, ${n(b.inconclusive)} inconclusive`}
        aria-pressed={selected === i} onClick={() => setSelected(i)} onFocus={() => setSelected(i)}
        title={`${stamp(b.at)} · ${n(b.verified)} verified`}><span style={{ height: `${b.verified / scale * 100}%` }} /></button>)}</div>
      <div className="chart-labels"><time dateTime={o.start}>{o.start.slice(11, 16)} UTC</time><time dateTime={o.end}>{o.end.slice(11, 16)} UTC</time></div></div>
    </div><p className="readout" aria-live="polite">{current ? `${stamp(current.at)} · ${n(current.verified)} verified · ${n(current.inconclusive)} inconclusive` : 'Select a bar to inspect its recorded counts. The last interval is partial.'}</p>
  </figure>;
}

const recordedReports = historicalReports(evidence);
function App() {
  const [repository, setRepository] = React.useState('');
  const [runId, setRunId] = React.useState('');
  const available = reportsFor(recordedReports, repository);
  const chosen = available.find(report => report.id === runId) ?? available[0];
  const es = !repository || repository === toolkit;
  const ss = !repository || repository === statistics;
  return <>
  <a className="skip" href="#overview">Skip to evidence</a>
  <div className="shell"><aside className="rail"><a className="brand" href="#overview"><span className="mark" aria-hidden="true">R</span><span>ReplayProof AI<small>Night Shift / Showcase</small></span></a>
    <nav aria-label="Evidence sections">{links.map(([id, label], i) => !((!es && ['overnight', 'recovery'].includes(id)) || (!ss && id === 'repair')) && <a key={id} href={`#${id}`}><span aria-hidden="true">0{i + 1}</span>{label}</a>)}</nav>
    <div className="rail-note"><Badge tone="cyan">Read-only archive</Badge><p>Three separate historical runs.<br />No live execution controls.</p></div></aside>
  <main>
    <section id="overview" aria-labelledby="overview-title" className="intro"><div className="intro-meta"><span className="eyebrow">Night Shift / Evidence dashboard</span><Badge tone="cyan">Historical evidence</Badge></div>
      <h1 id="overview-title">ReplayProof AI</h1><p className="subtitle">Autonomous Software Reliability Engineering</p><p>Recorded evidence of sustained functional testing, a verified repair, and recovery after an actual worker interruption. Each result belongs to its own run.</p>
      <div className="panel replay-picker"><h2>Explore a recorded campaign</h2><p>Select an approved repository and review its real results. This is historical replay only; nothing runs here.</p>
        <div className="replay-controls"><label>Repository <select value={repository} onChange={event => { setRepository(event.target.value); setRunId(''); }}><option value="">All repositories</option>{repositories.map(repo => <option key={repo.url} value={repo.url}>{repo.name}</option>)}</select></label>
        <label>Recorded campaign <select value={chosen.id} onChange={event => setRunId(event.target.value)}>{available.map(report => <option key={report.id} value={report.id}>{report.title}</option>)}</select></label><a href="#report">Read selected report</a></div></div>
      {es && <div className="metrics overview"><Metric label="Independently verified" value={n(o.verified)} note="Overnight functional checks" /><Metric label="Elapsed runtime" value={elapsed(o.timing.elapsedMs)} /><Metric label="Workflow handoffs" value={n(o.handoffs)} /><Metric label="Omega checkpoints" value={n(o.checkpoints)} /><Metric label="Requirements covered" value={`${o.requirements.covered}/${o.requirements.approved}`} /></div>}
    </section>
    {es && <section id="overnight" aria-labelledby="overnight-title"><Heading id="overnight" count="02" detail="es-toolkit v1.53.2" title="Overnight Campaign" run={o.id} status="Finished · inconclusive batch" tone="amber" />
      <div className="grid split"><Activity /><div className="panel"><h3>Execution timeline</h3><Timeline rows={o.milestones} /><div className="callout"><strong>{n(o.inconclusive)} inconclusive checks</strong><p>Excluded from the independently verified total.</p><code>{o.termination}</code></div></div></div>
      <div className="metrics three"><Metric label="Active" value={elapsed(o.timing.activeMs)} /><Metric label="Scheduled idle" value={elapsed(o.timing.idleMs)} /><Metric label="Unobserved" value={elapsed(o.timing.unobservedMs)} /></div>
      <div className="grid split"><div className="panel"><h3>Function-wise results</h3><table><thead><tr><th scope="col">Contract</th><th scope="col">Passed</th><th scope="col">Failed</th></tr></thead><tbody>{o.lanes.map(row => <tr key={row.name}><th scope="row">{row.name}</th><td>{n(row.passed)}</td><td>{n(row.failed)}</td></tr>)}</tbody></table></div>
      <div className="panel"><h3>Provider activity</h3><p><strong>{o.modelRequests} observed model requests</strong> · {n(o.inputTokens)} input / {n(o.outputTokens)} output tokens</p><Timeline rows={o.provider.map(p => ({ at: p.at, label: `${p.provider} · ${p.status === 'ok' ? 'response recorded' : p.status}` }))} /><p>No provider switch was recorded in this run. Model requests are not workflow handoffs.</p></div></div>
    </section>}
    {ss && <section id="repair" aria-labelledby="repair-title"><Heading id="repair" count="03" detail="Simple Statistics v8.0.0" title="Autonomous Repair" run={r.id} status={r.decision} />
      <div className="grid split"><div className="panel"><h3>Harmonic mean underflow to zero</h3><p>Reciprocal accumulation overflowed on tiny positive inputs. The regression expected <code>1e-308</code> for equal inputs, but the original implementation returned <code>0</code>.</p>
      <div className="comparison"><div><span>Before repair</span><strong>{r.before.passed} passed</strong><small className="amber-text">{r.before.failed} failed</small></div><div><span>Independent verification</span><strong className="green-text">{r.after.passed} passed</strong><small>{r.after.failed} failed</small></div></div>
      <div className="gate"><Badge>SonarQube gate {r.gate}</Badge><strong>{r.newCoverage}% new code coverage</strong><small>Analysis ID</small><code>{r.analysisId}</code></div></div>
      <div className="panel"><h3>Verified repair handoffs</h3><Timeline rows={r.timeline} /></div></div>
    </section>}
    {es && <section id="recovery" aria-labelledby="recovery-title"><Heading id="recovery" count="04" detail="Interrupted es-toolkit demonstration" title="Crash Recovery" run={c.id} status={`Verification ${c.verdict}`} />
      <div className="grid split"><div className="panel"><h3>Same run, preserved work</h3><div className="recovery-bar" role="img" aria-label={`${c.preserved} preserved batches and ${c.added} newly completed batches`}><span style={{ flex: c.preserved }} /><span style={{ flex: c.added }} /></div><div className="bar-labels"><span>{c.preserved} preserved</span><span>{c.added} newly completed</span></div><div className="comparison"><div><span>Completed batches</span><strong>{c.complete}/24</strong></div><div><span>Distinct checks</span><strong>{n(c.distinct)}</strong></div></div><p>{c.recommitted} recommitted batches. The original four native receipts remained unchanged.</p></div>
      <div className="panel"><h3>Interruption and resume</h3><Timeline rows={c.timeline} className="recovery-timeline" /></div></div>
    </section>}
    <section id="architecture" aria-labelledby="architecture-title"><Heading id="architecture" count="05" detail="Execution and verification" title="Agent Architecture" />
      <div className="architecture" aria-label="Omega coordinates verification and records checkpoints in SQLite. A scoped Tirion proposal goes through independent verification before SonarQube acceptance.">
        {[['01', 'Omega', 'Coordinates deterministic handoffs and local test batches.'], ['02', 'Independent verification', 'Computes expected results and checks actual behavior.'], ['03', 'SQLite', 'Persists completed work, case keys, and recovery checkpoints.'], ['04', 'Tirion', 'Requests a scoped repair only after a reproducible, authorized failure.'], ['05', 'SonarQube', 'Checks the independently verified repair snapshot before acceptance.']].map(([index, name, text]) => <article className="panel" key={index}><span className="eyebrow">{index}</span><h3>{name}</h3><p>{text}</p></article>)}
      </div><p className="panel architecture-note"><strong>Two paths, different responsibilities.</strong> During testing, Omega hands work to the verifier and persists results in SQLite. For a scoped repair, it delegates a proposal to Tirion, then reruns the unchanged tests before submitting the verified snapshot to SonarQube. A provider request is an AI call; an Omega handoff is a workflow event.</p>
    </section>
    <section id="report" aria-labelledby="report-title"><Heading id="report" count="06" detail="Reviewed evidence" title="Morning Report" /><ReportView report={chosen} />{!repository && <div className="panel report"><div><h3>Night Shift evidence package</h3><p>Sanitized results and timestamps for the three historical runs. No source, prompts, provider logs, or raw checkpoints are included.</p></div><div className="downloads"><a href={markdownDownload} download="replayproof-morning-report.md">Download report <small>MD</small></a><a href={jsonDownload} download="replayproof-evidence.json">Download evidence <small>JSON</small></a></div></div>}</section>
    <footer>ReplayProof AI <span>Night Shift · Historical evidence · UTC timestamps</span></footer>
  </main></div>
</>; }

createRoot(document.getElementById('root')).render(<App />);
