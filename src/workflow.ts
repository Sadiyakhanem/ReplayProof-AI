import * as fs from 'node:fs';
import * as path from 'node:path';
import { ExecutionLogger } from './logger.js';

export interface WorkflowStep {
  id: string;
  name: string;
  action: () => Promise<void>;
}

export class OmegaWorkflowEngine {
  private checkpointDir: string;
  private logger: ExecutionLogger;
  private workflowId: string;

  constructor(workflowId: string, checkpointDir: string = './checkpoints', logger?: ExecutionLogger) {
    this.workflowId = workflowId;
    this.checkpointDir = checkpointDir;
    this.logger = logger || new ExecutionLogger();
    if (!fs.existsSync(this.checkpointDir)) {
      fs.mkdirSync(this.checkpointDir, { recursive: true });
    }
  }

  private getCheckpointFilePath(): string {
    return path.join(this.checkpointDir, `${this.workflowId}-state.json`);
  }

  public saveCheckpoint(completedStepIds: string[]): void {
    const state = {
      workflowId: this.workflowId,
      completedStepIds,
      updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(this.getCheckpointFilePath(), JSON.stringify(state, null, 2), 'utf-8');
    this.logger.log('CHECKPOINT', `Workflow checkpoint saved: completed steps [${completedStepIds.join(', ')}]`, { completedStepIds });
  }

  public loadCheckpoint(): string[] {
    const filePath = this.getCheckpointFilePath();
    if (fs.existsSync(filePath)) {
      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        const state = JSON.parse(content);
        this.logger.log('INFO', `Loaded existing checkpoint for workflow '${this.workflowId}'`, state);
        return state.completedStepIds || [];
      } catch (err: any) {
        this.logger.log('ERROR', `Failed to parse checkpoint file: ${err.message}`);
      }
    }
    return [];
  }

  public async execute(steps: WorkflowStep[]): Promise<string[]> {
    this.logger.log('INFO', `Starting Omega workflow '${this.workflowId}' with ${steps.length} steps.`);
    const completedSteps = new Set<string>(this.loadCheckpoint());

    for (const step of steps) {
      if (completedSteps.has(step.id)) {
        this.logger.log('INFO', `Skipping completed step '${step.name}' (${step.id}) due to Omega checkpoint resume.`);
        continue;
      }

      this.logger.log('INFO', `Executing step '${step.name}' (${step.id})...`);
      try {
        await step.action();
        completedSteps.add(step.id);
        this.saveCheckpoint(Array.from(completedSteps));
        this.logger.log('INFO', `Successfully completed step '${step.name}' (${step.id}).`);
      } catch (error: any) {
        this.logger.log('ERROR', `Step '${step.name}' (${step.id}) failed: ${error.message}`, { error: error.stack });
        throw error;
      }
    }

    this.logger.log('INFO', `Workflow '${this.workflowId}' completed successfully.`);
    return Array.from(completedSteps);
  }
}
