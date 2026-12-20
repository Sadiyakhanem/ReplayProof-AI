import type { DatabaseSync } from 'node:sqlite';
import type { ExperimentExecution, ExperimentPlan, classify } from './experiments.js';

export const experimentSchema = `
  CREATE TABLE experiment_jobs (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), replay_of TEXT REFERENCES experiment_jobs(id),
    status TEXT NOT NULL CHECK (status IN ('pending','running','failed','succeeded')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_error TEXT, pinned_image TEXT,
    plan TEXT CHECK (plan IS NULL OR json_valid(plan)),
    execute TEXT CHECK (execute IS NULL OR json_valid(execute)),
    validate TEXT CHECK (validate IS NULL OR json_valid(validate))
  ) STRICT;
  CREATE TABLE experiment_attempts (
    id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES experiment_jobs(id),
    stage TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('running','interrupted','failed','succeeded')),
    started_at TEXT NOT NULL, finished_at TEXT, failure TEXT
  ) STRICT;
  CREATE INDEX experiment_attempts_job ON experiment_attempts(job_id,id);
  CREATE TABLE experiment_omega (
    job_id TEXT NOT NULL REFERENCES experiment_jobs(id), omega_run_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL,
    phase TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id,omega_run_id,checkpoint_id)
  ) STRICT;
`;

export const experimentStages = ['plan', 'execute', 'validate'] as const;
export type ExperimentStage = typeof experimentStages[number];
interface StageValues {
  plan: ExperimentPlan;
  execute: { evidence: ExperimentExecution | null };
  validate: ReturnType<typeof classify>;
}
export interface ExperimentJob {
  id: string; run_id: string; replay_of: string | null; status: string;
  created_at: string; updated_at: string; last_error: string | null; pinned_image: string | null;
  plan: StageValues['plan'] | null; execute: StageValues['execute'] | null; validate: StageValues['validate'] | null;
}

const now = () => new Date().toISOString();

export class ExperimentStore {
  constructor(private readonly db: DatabaseSync) {}

  private tx<T>(action: () => T, read = false): T {
    this.db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  create(id: string, runId: string, replayOf: string | null): void {
    const time = now();
    this.db.prepare(`INSERT INTO experiment_jobs(id,run_id,replay_of,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)
      ON CONFLICT(id) DO NOTHING`).run(id, runId, replayOf, time, time);
  }

  get(id: string): ExperimentJob {
    const row = this.db.prepare('SELECT * FROM experiment_jobs WHERE id=?').get(id);
    if (!row) throw new Error(`Experiment job not found: ${id}`);
    return { ...row, ...Object.fromEntries(experimentStages.map(stage => [stage, row[stage] === null ? null : JSON.parse(String(row[stage]))])) } as unknown as ExperimentJob;
  }

  begin(id: string): void {
    this.tx(() => {
      const time = now();
      this.db.prepare(`UPDATE experiment_attempts SET status='interrupted',finished_at=?,failure='Process exited before the stage committed'
        WHERE job_id=? AND status='running'`).run(time, id);
      this.db.prepare("UPDATE experiment_jobs SET status='running',updated_at=?,last_error=NULL WHERE id=?").run(time, id);
    });
  }

  start(id: string, stage: ExperimentStage): number | null {
    const value = this.db.prepare(`SELECT ${stage} AS value FROM experiment_jobs WHERE id=?`).get(id);
    if (!value) throw new Error('Unknown experiment job');
    if (value.value !== null) return null;
    return Number(this.db.prepare("INSERT INTO experiment_attempts(job_id,stage,status,started_at) VALUES(?,?,'running',?)")
      .run(id, stage, now()).lastInsertRowid);
  }

  finishStage<S extends ExperimentStage>(id: string, stage: S, attempt: number, result: { value: StageValues[S] } | { error: string }): void {
    this.tx(() => {
      const time = now();
      const failure = 'error' in result ? result.error : null;
      const update = this.db.prepare("UPDATE experiment_attempts SET status=?,finished_at=?,failure=? WHERE id=? AND job_id=? AND stage=? AND status='running'")
        .run(failure === null ? 'succeeded' : 'failed', time, failure, attempt, id, stage);
      if (!update.changes) throw new Error('No active experiment attempt');
      if ('value' in result) this.db.prepare(`UPDATE experiment_jobs SET ${stage}=?,updated_at=? WHERE id=?`).run(JSON.stringify(result.value), time, id);
    });
  }

  pinImage(id: string, image: string): void {
    const update = this.db.prepare('UPDATE experiment_jobs SET pinned_image=?,updated_at=? WHERE id=? AND (pinned_image IS NULL OR pinned_image=?)')
      .run(image, now(), id, image);
    if (!update.changes) throw new Error('Experiment image cannot change after it is pinned');
  }

  noteOmega(id: string, omegaRunId: string, checkpoint: { id: string; phase: string; createdAt: string }): void {
    this.db.prepare('INSERT INTO experiment_omega VALUES (?,?,?,?,?)').run(id, omegaRunId, checkpoint.id, checkpoint.phase, checkpoint.createdAt);
  }

  end(id: string, failure?: string): void {
    this.db.prepare('UPDATE experiment_jobs SET status=?,updated_at=?,last_error=? WHERE id=?').run(failure === undefined ? 'succeeded' : 'failed', now(), failure ?? null, id);
  }

  snapshot(id: string) {
    return this.tx(() => ({
      job: this.get(id),
      attempts: this.db.prepare('SELECT stage,status,started_at,finished_at,failure FROM experiment_attempts WHERE job_id=? ORDER BY id').all(id),
      omegaCheckpoints: this.db.prepare('SELECT omega_run_id,checkpoint_id,phase,created_at FROM experiment_omega WHERE job_id=? ORDER BY rowid').all(id),
    }), true);
  }
}
