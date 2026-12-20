import { join } from 'node:path';
import { Checkpoints } from '../src/checkpoints.js';
import { discoverTargets } from '../src/discovery.js';
import { ingestRepository } from '../src/ingest.js';
import { investigate } from '../src/investigate.js';

const [workspace, id] = process.argv.slice(2);
const store = new Checkpoints(join(workspace, 'checkpoints.sqlite'));
try {
  await investigate(store, workspace, id, {
    ingest: ingestRepository,
    discover: discoverTargets,
    sandbox: () => new Promise(() => {
      // Block after the real SQLite 'running' commit until the parent kills this process.
      const deadline = setTimeout(() => process.exit(1), 35_000);
      deadline.unref();
      process.once('disconnect', () => process.exit(1));
      process.send?.('sandbox-started');
    }),
  });
} finally {
  store.close();
}
