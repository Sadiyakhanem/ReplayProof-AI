import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detail, reviewedRun } from './dashboard-evidence.js';
import { repository } from './local-campaign-cases.js';

export function preparePublication(root: string) {
  const run = detail(root, reviewedRun, null);
  if (!run?.patch || run.status !== 'accepted' || run.kind !== 'public-repository' ||
      run.baseline?.counts?.failed !== 2 || run.verification?.counts?.passed !== 6 ||
      run.verification.counts.failed !== 0 || run.quality?.scan.gate?.status !== 'OK') {
    throw new Error('Reviewed campaign evidence missing or inconsistent');
  }
  const { repository: target, patch } = run;
  const path = target.source;
  const before = patch.rows.filter(row => row.kind !== 'added').length;
  const after = patch.rows.filter(row => row.kind !== 'removed').length;
  const diff = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -${patch.start},${before} +${patch.start},${after} @@`, ...patch.rows.map(row =>
      `${row.kind === 'added' ? '+' : row.kind === 'removed' ? '-' : ' '}${row.text}`), ''].join('\n');
  const title = 'Harmonic mean returns zero for tiny positive inputs';
  const reproduction = [
    `On Simple Statistics ${target.version} at revision \`${target.revision}\`, run from the upstream checkout root:`, '',
    '```powershell', `node --input-type=module -e "import harmonicMean from './src/harmonic_mean.js'; console.log(harmonicMean([1e-308, 1e-308]));"`,
    '```', '', 'Observed: `0`. Expected: `1e-308`.',
  ].join('\n');
  const newCoverage = run.quality.scan.gate.conditions.find(item => item.metric === 'new_coverage')?.actual;
  const evidence = [
    `- Repository: ${target.url}`, `- Pinned revision: \`${target.revision}\``,
    '- Baseline scoped tests: 4 passed, 2 failed. Independent patched tests: 6 passed, 0 failed, 0 skipped.',
    '- Tests: unchanged upstream harmonic-mean tests plus ReplayProof numerical regressions. No full upstream suite was run.',
    `- SonarQube scratch analysis: \`${run.quality.scan.analysisId}\`; gate **OK**; new coverage ${newCoverage ?? 'not reported'}${newCoverage ? '%' : ''}.`,
    `- Verified patched source SHA-256: \`${patch.digest}\`.`,
    `- Campaign: \`${reviewedRun}\`.`,
  ].join('\n');
  return {
    snapshot: { history: [run] }, diff,
    issue: `# ${title}\n\nDraft only. Related upstream report: [#920](${target.url}/issues/920). Review the existing issue before posting anything.\n\n## Reproduce\n\n${reproduction}\n\n## Verification evidence\n\n${evidence}\n`,
    pr: `# Fix harmonic mean when reciprocal sums overflow\n\nDraft only. The patch keeps the normal path and uses scaled reciprocals when the original sum overflows.\n\n## Reproduce\n\n${reproduction}\n\n## Verification evidence\n\n${evidence}\n\nReview \`harmonic-mean.patch\` against the pinned revision. The diff is source-only; check applicability and review the regression before submitting upstream.\n`,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    const mode = process.argv[2];
    if (process.argv.length !== 3 || (mode !== 'drafts' && mode !== 'snapshot')) throw new Error('Use drafts or snapshot');
    const output = preparePublication(join(repository, 'data'));
    if (mode === 'drafts') {
      const directory = join(repository, 'data', `m7-drafts-${new Date().toISOString().replaceAll(/[-:.]/g, '')}`);
      mkdirSync(directory);
      for (const [name, text] of [['issue.md', output.issue], ['pull-request.md', output.pr], ['harmonic-mean.patch', output.diff]]) {
        writeFileSync(join(directory, name), text, { flag: 'wx' });
      }
      console.log(`Drafts saved: data/${directory.split(/[\\/]/).at(-1)}/`);
    } else {
      writeFileSync(join(repository, 'frontend', 'dist-public', 'snapshot.json'), `${JSON.stringify(output.snapshot, null, 2)}\n`, { flag: 'wx' });
      console.log('Read-only snapshot saved: frontend/dist-public/snapshot.json');
    }
  } catch {
    console.error('Publication preparation stopped; verify the reviewed evidence and use a fresh output. Nothing was published.');
    process.exitCode = 1;
  }
}
