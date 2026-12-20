import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Checkpoints, runIdPattern } from './checkpoints.js';
import { repositoryRef, repositoryUrl } from './ingest.js';
import { errorText } from './process.js';

const usage = `Usage:
  npm start -- run <repository-url> [--ref <branch-or-full-commit>] [--workspace <directory>]
  npm start -- resume <run-id> [--workspace <directory>]
  npm start -- status <run-id> [--workspace <directory>]
  npm start -- experiment <run-id> [--workspace <directory>]
  npm start -- replay <experiment-job-id> [--workspace <directory>]
  npm start -- experiment-resume <experiment-job-id> [--workspace <directory>]
  npm start -- experiment-status <experiment-job-id> [--workspace <directory>]
  npm start -- repair <experiment-job-id> [--workspace <directory>]
  npm start -- repair-status <experiment-job-id> [--workspace <directory>]
  npm start -- quality <experiment-job-id> [--workspace <directory>]
  npm start -- m5 <public-github-url> [--ref <branch-or-full-commit>] [--workspace <directory>]
  npm start -- m5-resume <run-id> [--workspace <directory>]
  npm start -- m5-status <run-id> [--workspace <directory>]
  npm start -- m5-campaign <plan.json> [--workspace <directory>]
  npm start -- m5-campaign-status [--workspace <directory>]

Repositories: credential-free HTTPS URLs or explicit local file:// URLs.
Default workspace: ./data/replayproof`;

function parseCli(args: string[]) {
  const { positionals, values, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: { help: { type: 'boolean', short: 'h' }, ref: { type: 'string' }, workspace: { type: 'string' } },
  });
  if (values.help) return null;
  const [operation, subject] = positionals;
  const commands = ['run', 'resume', 'status', 'experiment', 'replay', 'experiment-resume', 'experiment-status', 'repair', 'repair-status', 'quality',
    'm5', 'm5-resume', 'm5-status', 'm5-campaign', 'm5-campaign-status'] as const;
  const command = commands.find(name => name === operation);
  if (!command || positionals.length !== (command === 'm5-campaign-status' ? 1 : 2)) throw new Error('Unexpected command or argument count');
  for (const name of ['workspace', 'ref']) {
    if (tokens.filter(token => token.kind === 'option' && token.name === name).length > 1) throw new Error(`Duplicate --${name}`);
  }
  if (command !== 'run' && command !== 'm5' && values.ref !== undefined) throw new Error('--ref is only valid with run or m5');
  if (values.workspace === '') throw new Error('--workspace must not be empty');
  const workspace = resolve(values.workspace ?? './data/replayproof');
  if (command === 'run') return { operation: command, workspace, url: repositoryUrl(subject), ref: repositoryRef(values.ref ?? 'HEAD') } as const;
  if (command === 'm5') return { operation: command, workspace, url: repositoryUrl(subject), ref: repositoryRef(values.ref ?? 'HEAD') } as const;
  if (command === 'm5-campaign') return { operation: command, workspace, plan: resolve(subject) } as const;
  if (command === 'm5-campaign-status') return { operation: command, workspace } as const;
  if (!runIdPattern.test(subject)) throw new Error('Expected a ReplayProof run ID');
  return { operation: command, workspace, id: subject } as const;
}

async function main() {
  let options: ReturnType<typeof parseCli>;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(errorText(error) + '\n\n' + usage);
    process.exitCode = 2;
    return;
  }
  if (!options) { console.log(usage); return; }
  let store: Checkpoints | undefined;
  try {
    const database = join(options.workspace, 'checkpoints.sqlite');
    if (options.operation === 'run' || options.operation === 'm5' || options.operation === 'm5-campaign') mkdirSync(options.workspace, { recursive: true, mode: 0o700 });
    else if (!existsSync(database)) throw new Error(`No checkpoint database exists at ${database}`);
    store = new Checkpoints(database);
    if (options.operation === 'm5-campaign-status') {
      const { readM5Campaign } = await import('./m5-cli.js');
      console.log(JSON.stringify(readM5Campaign(store, options.workspace), null, 2));
      return;
    }
    if (options.operation === 'm5' || options.operation === 'm5-resume' || options.operation === 'm5-status' || options.operation === 'm5-campaign') {
      const { runM5Cli } = await import('./m5-cli.js');
      if (options.operation === 'm5' || options.operation === 'm5-campaign') console.log(JSON.stringify(await runM5Cli(store, options), null, 2));
      else console.log(JSON.stringify(await runM5Cli(store, { operation: options.operation, id: options.id, workspace: options.workspace }), null, 2));
      return;
    }
    let id: string;
    if (options.operation === 'run') {
      id = randomUUID();
      store.create(id, options.url, options.ref);
    } else {
      id = options.id;
    }
    if (options.operation === 'repair' || options.operation === 'repair-status' || options.operation === 'quality') {
      const repair = await import('./repair-workflow.js');
      const value = options.operation === 'repair-status' ? repair.repairReport(store, id)
        : await repair.repairWorkflow(store, options.workspace, id, undefined, undefined, undefined, options.operation === 'quality');
      console.log(JSON.stringify(value, null, 2));
      if (options.operation !== 'repair-status' && value.decision !== 'accepted') process.exitCode = 1;
      return;
    }
    if (options.operation === 'experiment' || options.operation === 'replay' || options.operation.startsWith('experiment-')) {
      const experimental = await import('./experiment-workflow.js');
      if (options.operation === 'experiment') {
        if (store.run(id).status !== 'succeeded') throw new Error('Run a successful Milestone 1 investigation first');
        store.experiments.create(id, id, null);
      } else if (options.operation === 'replay') {
        const prior = store.experiments.get(id);
        if (!prior.plan?.supported || !prior.pinned_image) throw new Error('This job has no executed experiment to replay');
        id = randomUUID();
        store.experiments.create(id, prior.run_id, prior.id);
        store.experiments.pinImage(id, prior.pinned_image);
      }
      if (options.operation !== 'experiment-status') console.error(`Experiment job ID: ${id}`);
      const value = options.operation === 'experiment-status' ? experimental.experimentReport(store, id)
        : await experimental.runExperimentWorkflow(store, options.workspace, id);
      console.log(JSON.stringify(value, null, 2));
      return;
    }
    if (options.operation !== 'status') console.error(`Run ID: ${id}`);
    const result = options.operation === 'status'
      ? store.snapshot(id)
      : await (await import('./investigate.js')).investigate(store, options.workspace, id);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`ReplayProof: ${errorText(error)}`);
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}

void main();
