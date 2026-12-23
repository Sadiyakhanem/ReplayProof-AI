import React, { useEffect, useState } from 'react';
import { reportMarkdown } from './reports.mjs';

function Downloads({ report }) {
  const [files, setFiles] = useState(null);
  useEffect(() => {
    const create = (body, type) => URL.createObjectURL(new Blob([body], { type }));
    const next = [create(reportMarkdown(report), 'text/markdown'), create(JSON.stringify(report.evidence, null, 2), 'application/json')];
    setFiles(next);
    return () => next.forEach(url => URL.revokeObjectURL(url));
  }, [report]);
  return files && <div className="downloads"><a href={files[0]} download={`${report.id}-report.md`}>Download Markdown report</a>
    <a href={files[1]} download={`${report.id}-evidence.json`}>Download JSON evidence</a></div>;
}

export default function ReportView({ report }) {
  return <article className="panel report-document" key={report.id}>
    <header><div><h2>{report.title}</h2><p>{report.repository.name} · <code>{report.repository.revision ?? 'Revision not recorded'}</code></p><small><code>{report.id}</code></small></div></header>
    <section><h3>Executive summary</h3><p>{report.summary}</p></section>
    <section><h3>Execution timeline</h3>{report.timeline.length ? <ol className="timeline">{report.timeline.map((row, i) =>
      <li key={`${row.at}-${i}`}><time dateTime={row.at}>{row.at}</time> <strong>{row.label}</strong></li>)}</ol> : <p>No timeline events recorded.</p>}</section>
    {report.sections.map(({ title, lines }) => <section key={title}><h3>{title}</h3><ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul></section>)}
    <Downloads report={report} />
  </article>;
}
