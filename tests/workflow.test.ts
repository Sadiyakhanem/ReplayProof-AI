import test from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OmegaWorkflowEngine, WorkflowStep } from '../src/workflow.js';
import { ExecutionLogger } from '../src/logger.js';

test('OmegaWorkflowEngine executes steps and supports crash-recovery resume', async () => {
  const testWorkflowId = `test-workflow-${Date.now()}`;
  const testCheckpointDir = './test-checkpoints';
  const testLogDir = './test-logs';

  // Cleanup prior test artifacts if any
  if (fs.existsSync(testCheckpointDir)) {
    fs.rmSync(testCheckpointDir, { recursive: true, force: true });
  }

  const logger = new ExecutionLogger(testLogDir);
  const executionTrace: string[] = [];

  const steps: WorkflowStep[] = [
    {
      id: 's1',
      name: 'Step One',
      action: async () => {
        executionTrace.push('s1');
      }
    },
    {
      id: 's2',
      name: 'Step Two (simulated crash)',
      action: async () => {
        executionTrace.push('s2');
        throw new Error('Simulated crash during Step Two');
      }
    },
    {
      id: 's3',
      name: 'Step Three',
      action: async () => {
        executionTrace.push('s3');
      }
    }
  ];

  const engine1 = new OmegaWorkflowEngine(testWorkflowId, testCheckpointDir, logger);

  // First run: should execute s1, then fail at s2
  await assert.rejects(async () => {
    await engine1.execute(steps);
  }, /Simulated crash during Step Two/);

  assert.deepStrictEqual(executionTrace, ['s1', 's2'], 'Should execute s1 and s2 before crash');

  // Verify checkpoint saved s1 as completed
  const stateFilePath = path.join(testCheckpointDir, `${testWorkflowId}-state.json`);
  assert.strictEqual(fs.existsSync(stateFilePath), true, 'Checkpoint file should exist');
  const stateContent = JSON.parse(fs.readFileSync(stateFilePath, 'utf-8'));
  assert.deepStrictEqual(stateContent.completedStepIds, ['s1'], 'Checkpoint should record s1 as completed');

  // Modify step 2 so it succeeds on retry
  const resumedSteps: WorkflowStep[] = [
    {
      id: 's1',
      name: 'Step One',
      action: async () => {
        executionTrace.push('s1-replayed');
      }
    },
    {
      id: 's2',
      name: 'Step Two (recovered)',
      action: async () => {
        executionTrace.push('s2-recovered');
      }
    },
    {
      id: 's3',
      name: 'Step Three',
      action: async () => {
        executionTrace.push('s3-success');
      }
    }
  ];

  // Reset trace to verify s1 is NOT re-executed
  executionTrace.length = 0;

  const engine2 = new OmegaWorkflowEngine(testWorkflowId, testCheckpointDir, logger);
  const completed = await engine2.execute(resumedSteps);

  assert.deepStrictEqual(completed, ['s1', 's2', 's3'], 'All steps should complete');
  assert.deepStrictEqual(
    executionTrace,
    ['s2-recovered', 's3-success'],
    's1 action must not be re-executed because it was checkpointed'
  );

  // Cleanup test artifacts
  if (fs.existsSync(testCheckpointDir)) {
    fs.rmSync(testCheckpointDir, { recursive: true, force: true });
  }
  if (fs.existsSync(testLogDir)) {
    fs.rmSync(testLogDir, { recursive: true, force: true });
  }
});
