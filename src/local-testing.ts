import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { inspect } from 'node:util';
import { run, type EventData } from 'node:test';
import { OmegaRuntime } from '@future-agi/omega-core';
import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow } from '@future-agi/omega-core/workflow';
import { discoverTargets } from './discovery.js';
import { assertRepositoryFile } from './repository-probe.js';
import { withRunLock } from './checkpoints.js';

const nativeTest = /(?:^|\/)(?:test(?:-[^/]+)?|[^/]+[.-](?:test|spec)|test_[^/]+|[^/]+_test)\.[cm]?[jt]s$/;
const display = (value: unknown) => inspect(value, { depth: 3, maxArrayLength: 16, maxStringLength: 512, colors: false, customInspect: false }).slice(0, 2048);

type Failure = {
  test: string; file: string | null; line: number | null; durationMs: number;
  category: 'functional-assertion' | 'test-error' | 'execution-error';
  expected: string | null; actual: string | null; message: string;
};

function describeFailure(root: string, event: EventData.TestFail): Failure | null {
  if (event.skip || event.todo) return null;
  const error = event.details.error as Error & { failureType?: string };
  if (error.failureType === 'subtestsFailed') return null; // Count the failing children, not their wrapper.
  const cause = error.cause as { code?: string; expected?: unknown; actual?: unknown; message?: unknown } | undefined;
  const fileWrapper = event.nesting === 0 && event.file !== undefined && resolve(event.name) === resolve(event.file);
  const assertion = !fileWrapper && cause?.code === 'ERR_ASSERTION';
  const name = event.file ? relative(root, event.file) : null;
  return {
    test: event.name.slice(0, 256), file: name && !name.startsWith('..') && !isAbsolute(name) ? name : null,
    line: event.line ?? null, durationMs: event.details.duration_ms,
    category: assertion ? 'functional-assertion' : !fileWrapper && error.failureType === 'testCodeFailure' ? 'test-error' : 'execution-error',
    expected: assertion && 'expected' in cause ? display(cause.expected) : null,
    actual: assertion && 'actual' in cause ? display(cause.actual) : null,
    message: (typeof cause?.message === 'string' ? cause.message : error.message).slice(0, 2048),
  };
}

const stages = ['discover', 'execute', 'report'] as const;
const graph: AgentWorkflow = {
  id: 'replayproof-local-testing', name: 'Standalone local testing', version: '1',
  entryNodeIds: ['discover'], outputNodeId: 'report',
  nodes: stages.map(id => ({ id, kind: 'tool', config: { tool: `local_test_${id}`, arguments: {} } })),
  edges: stages.slice(1).map((target, index) => ({ id: `next-${target}`, source: stages[index], target })),
};

interface Checkpoint {
  task: typeof stages[number];
  outcome: 'running' | 'complete' | 'failed' | 'skipped' | 'interrupted';
  at: string;
  durationMs?: number;
}

interface LocalReport {
  schemaVersion: 1;
  runId: string;
  fixture: string;
  status: 'running' | 'passed' | 'failed' | 'no-tests' | 'inconclusive';
  files: string[];
  selectedFiles?: readonly string[];
  restrictTestProcess?: true;
  checkpoints: Checkpoint[];
  omega: { runId: string; id: string; phase: string; at: string }[];
  counts: EventData.TestSummary['counts'] | null;
  failures: Failure[];
  omittedFailures: number;
  durationMs: number;
  problem?: string;
}

const applicationId = 0x52504c54;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Expected a regular local testing state file');
  return Boolean(stat);
}

function completedStages(report: LocalReport) {
  // A stage can be restarted only after an explicit interrupted attempt. Terminal outcomes
  // (including failed tests) are evidence and must not be replaced by a later attempt.
  let completed = 0;
  let running = false;
  for (const { task, outcome } of report.checkpoints) {
    if (task !== stages[completed]) throw new Error('Invalid local testing checkpoint order');
    if (outcome === 'running' && !running && task !== 'report') running = true;
    else if (outcome === 'interrupted' && running) running = false;
    else if ((running && (outcome === 'complete' || outcome === 'failed')) ||
      (!running && ((task === 'execute' && outcome === 'skipped') || (task === 'report' && outcome === 'complete')))) {
      running = false;
      completed++;
    } else throw new Error('Invalid local testing checkpoint outcome');
  }
  return { completed, running };
}

/** Runs only operator-owned, trusted fixtures. Process separation is not an untrusted-code sandbox. */
export async function runLocalTesting(fixture: string, output: string, files?: readonly string[], restrictTestProcess = false): Promise<LocalReport> {
  if (files && (!files.length || files.length > 64 || new Set(files).size !== files.length ||
      files.some(file => !/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.[cm]?[jt]s$/.test(file) || !nativeTest.test(file)))) {
    throw new Error('Invalid selected test files');
  }
  const selectedFiles = files?.slice().sort();
  const path = resolve(output);
  const lock = `${path}.lock.sqlite`;
  regularFile(lock);
  return withRunLock(lock, async () => {
    const statePath = `${path}.sqlite`;
    const exists = regularFile(statePath);
    const reportExists = regularFile(path);
    if (!exists && reportExists) throw new Error('EEXIST: Report path already exists without a matching checkpoint');
    const db = new DatabaseSync(statePath);
    try { return await coordinateLocalTesting(resolve(fixture), path, db, exists, reportExists, selectedFiles, restrictTestProcess); }
    finally { db.close(); }
  });
}

async function coordinateLocalTesting(root: string, path: string, db: DatabaseSync, exists: boolean, reportExists: boolean,
  selectedFiles: readonly string[] | undefined, restrictTestProcess: boolean) {
  const start = performance.now();
  let report: LocalReport;
  db.exec('PRAGMA synchronous=FULL');
  if (exists) {
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId ||
        db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw new Error('Invalid local testing checkpoint database');
    const row = db.prepare('SELECT output, payload, checksum FROM checkpoint WHERE singleton=1').get();
    if (row?.output !== path || typeof row.payload !== 'string' || digest(row.payload) !== row.checksum) {
      throw new Error('Invalid local testing checkpoint data');
    }
    report = JSON.parse(row.payload);
    if (report.schemaVersion !== 1 || report.fixture !== root || typeof report.runId !== 'string') {
      throw new Error('Checkpoint does not match the requested fixture');
    }
    if (Boolean(report.restrictTestProcess) !== restrictTestProcess) throw new Error('Checkpoint does not match test process restrictions');
    if (JSON.stringify(report.selectedFiles) !== JSON.stringify(selectedFiles)) throw new Error('Checkpoint does not match selected test files');
    if (reportExists && JSON.parse(readFileSync(path, 'utf8'))?.runId !== report.runId) {
      throw new Error('EEXIST: Report does not belong to this checkpoint');
    }
  } else {
    report = { schemaVersion: 1, runId: randomUUID(), fixture: root, status: 'running', files: [], checkpoints: [],
      ...(selectedFiles ? { selectedFiles } : {}), ...(restrictTestProcess ? { restrictTestProcess: true } : {}), omega: [], counts: null, failures: [], omittedFailures: 0, durationMs: 0 };
    db.exec(`BEGIN IMMEDIATE; PRAGMA application_id=${applicationId}; PRAGMA user_version=1;
      CREATE TABLE checkpoint (singleton INTEGER PRIMARY KEY CHECK(singleton=1), output TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)), checksum TEXT NOT NULL) STRICT;`);
    const initial = JSON.stringify(report);
    db.prepare('INSERT INTO checkpoint VALUES (1,?,?,?)').run(path, initial, digest(initial));
    db.exec('COMMIT');
  }
  const { completed, running } = completedStages(report);
  const previousDuration = report.durationMs;
  const json = () => `${JSON.stringify(report, null, 2)}\n`;
  const save = db.prepare('UPDATE checkpoint SET payload=?, checksum=? WHERE singleton=1');
  if (!reportExists) writeFileSync(path, json(), { flag: 'wx', mode: 0o600 });
  function persistProjection() {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, json(), { flag: 'wx', mode: 0o600 });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }

  function persist() {
    report.durationMs = previousDuration + performance.now() - start;
    const payload = JSON.stringify(report);
    save.run(payload, digest(payload));
    persistProjection();
  }

  function checkpoint(task: Checkpoint['task'], outcome: Checkpoint['outcome'], began?: number) {
    report.checkpoints.push({ task, outcome, at: new Date().toISOString(),
      ...(began === undefined ? {} : { durationMs: performance.now() - began }) });
    persist();
    return { outcome };
  }

  if (completed === stages.length) {
    persistProjection();
    return report;
  }
  if (running) checkpoint(stages[completed], 'interrupted');

  function discover() {
    const began = performance.now();
    checkpoint('discover', 'running');
    try {
      const discovery = discoverTargets(root);
      const eligible = discovery.testFiles.filter(file => nativeTest.test(file)).sort();
      if (selectedFiles?.some(file => !eligible.includes(file))) throw new Error('Selected test file was not discovered');
      report.files = selectedFiles ? [...selectedFiles] : eligible;
      if (discovery.limitsReached.length || report.files.length > 64) throw new Error('Test discovery exceeded its supported limits');
      for (const file of report.files) assertRepositoryFile(root, file);
    } catch (error) {
      report.status = 'inconclusive';
      report.problem = error instanceof Error ? error.message : 'Test discovery failed';
    }
    return checkpoint('discover', report.problem ? 'failed' : 'complete', began);
  }

  async function execute() {
    if (!report.files.length || report.problem) {
      if (!report.problem) report.status = 'no-tests';
      return checkpoint('execute', 'skipped');
    }
    const executionStart = performance.now();
    checkpoint('execute', 'running');
    let summary: EventData.TestSummary | undefined;
    try {
      if (!lstatSync(root).isDirectory()) throw new Error('Expected a regular fixture directory');
      const files = report.files.map(file => assertRepositoryFile(root, file));
      const execArgv = ['--experimental-strip-types'];
      if (restrictTestProcess) execArgv.push('--permission', `--allow-fs-read=${root}`);
      const stream = run({ files, concurrency: 1, isolation: 'process', execArgv });
      stream.on('test:summary', event => { if (event.file === undefined) summary = event; });
      stream.on('test:fail', event => {
        const failure = describeFailure(root, event);
        if (failure && report.failures.length < 100) report.failures.push(failure);
        else if (failure) report.omittedFailures++;
      });
      for await (const ignored of stream) { void ignored; }
      if (!summary) throw new Error('Node test runner returned no aggregate summary');
      report.counts = summary.counts;
      report.status = !summary.success ? 'failed' : summary.counts.passed > 0 ? 'passed' : 'no-tests';
    } catch (error) {
      report.status = 'inconclusive';
      report.problem = error instanceof Error ? error.message : 'Test execution failed';
    }
    return checkpoint('execute', report.status === 'failed' || report.problem ? 'failed' : 'complete', executionStart);
  }

  // Test failures are report data, not graph failures; the report node still runs.
  const actions = { discover, execute, report: () => checkpoint('report', 'complete') };
  try {
    if (validateAgentWorkflow(graph).length) throw new Error('Invalid local testing workflow');
    const runtime = new OmegaRuntime();
    for (const [index, stage] of stages.entries()) {
      runtime.tools.register({ name: `local_test_${stage}`, description: `Local testing: ${stage}`, mutating: true,
        inputSchema: { type: 'object', additionalProperties: false }, execute: async () => index < completed ? { outcome: 'retained' } : actions[stage]() });
    }
    const runner = new AgentWorkflowRunner({ runtime, journal: false, durability: 'sync',
      onCheckpoint: (event, context) => {
        report.omega.push({ runId: context.workflowRunId, id: event.id, phase: event.phase, at: event.createdAt });
        persist();
      } });
    const result = await runner.run(graph, { input: null, sessionId: randomUUID() });
    if (result.status !== 'succeeded') throw new Error(`Local testing workflow ended with ${result.status}`);
  } catch (error) {
    // Do not overwrite a checkpointed test result with an orchestration/storage error.
    throw new Error('Local testing workflow could not finish; restart with the same arguments', { cause: error });
  }
  return report;
}

// Keep the standalone command separate from the repository/campaign CLI.
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [, , fixture, output, ...extra] = process.argv;
  if (!fixture || !output || (extra.length && (!['--files', '--restricted-files'].includes(extra[0]) || extra.length < 2))) {
    console.error('Usage: node dist/src/local-testing.js <trusted-local-fixture> <new-report.json> [--files|--restricted-files <relative-test>...]');
    process.exitCode = 2;
  } else {
    try {
      const report = await runLocalTesting(fixture, output, extra.length ? extra.slice(1) : undefined, extra[0] === '--restricted-files');
      console.log(JSON.stringify({ status: report.status, report: resolve(output) }));
      process.exitCode = report.status === 'passed' ? 0 : 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
