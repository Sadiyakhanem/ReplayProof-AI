import { join } from 'node:path';
import { Checkpoints } from '../src/checkpoints.js';
import { ExperimentDocker, nodeImage } from '../src/experiment-docker.js';
import { runExperimentWorkflow } from '../src/experiment-workflow.js';

const [workspace, id] = process.argv.slice(2);
const database = new Checkpoints(join(workspace, 'checkpoints.sqlite'));
try {
  await runExperimentWorkflow(database, workspace, id, async (jobId, _checkout, _directory, _spec, _image, pin) => {
    const image = await nodeImage();
    pin?.(image);
    const docker = new ExperimentDocker(jobId, image);
    await docker.volume('first'); // An actual labelled resource remains after the worker is killed.
    return new Promise(() => {
      const deadline = setTimeout(() => process.exit(1), 40_000);
      deadline.unref();
      process.once('disconnect', () => process.exit(1));
      process.send?.('execution-started');
    });
  });
} finally {
  database.close();
}
