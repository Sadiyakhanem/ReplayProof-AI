import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { InvestigationReport } from './discovery.js';
import { ExperimentStore, experimentSchema } from './experiment-store.js';
import { RepairStore, repairSchema } from './repair-store.js';

export const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const steps = ['ingest', 'sandbox', 'discover'] as const;
export type Step = typeof steps[number];
export type RunStatus = 'pending' | 'running' | 'failed' | 'succeeded';
export interface RunRow {
  id: string; url: string; ref: string; commit_hash: string | null; status: RunStatus;
  created_at: string; updated_at: string; finished_at: string | null; last_error: string | null;
}

const applicationId = 0x52504c59;
const version = 3;
const now = () => new Date().toISOString();
const schema = `
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, url TEXT NOT NULL, ref TEXT NOT NULL, commit_hash TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending','running','failed','succeeded')),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT, last_error TEXT,
    report TEXT CHECK (report IS NULL OR json_valid(report))
  ) STRICT;
  CREATE TABLE steps (
    run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','running','failed','succeeded')),
    started_at TEXT, finished_at TEXT, PRIMARY KEY (run_id, name)
  ) STRICT;
  CREATE TABLE attempts (
    id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, step TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running','interrupted','failed','succeeded')),
    started_at TEXT NOT NULL, finished_at TEXT, failure TEXT,
    FOREIGN KEY (run_id, step) REFERENCES steps(run_id, name)
  ) STRICT;
  CREATE INDEX attempts_by_run ON attempts(run_id, id);
  CREATE TABLE omega_checkpoints (
    run_id TEXT NOT NULL REFERENCES runs(id), omega_run_id TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL, phase TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(run_id, omega_run_id, checkpoint_id)
  ) STRICT;
`;

export class Checkpoints {
  private readonly db: DatabaseSync;
  readonly experiments: ExperimentStore;
  readonly repairs: RepairStore;

  constructor(file: string) {
    let existing = false;
    try {
      const stat = lstatSync(file);
      existing = true;
      if (!stat.isFile() || stat.size === 0) throw new Error('Existing checkpoint is empty or not a regular file; refusing to replace it');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      const identify = () => Number(this.db.prepare('PRAGMA application_id').get()?.application_id);
      if (!existing) {
        this.transaction(() => {
          if (identify() !== 0) return;
          this.db.exec(schema + experimentSchema + repairSchema);
          this.db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${version}`);
        });
      }
      const dbVersion = () => Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (identify() !== applicationId || ![1, 2, version].includes(dbVersion())) {
        throw new Error('Unrecognized ReplayProof checkpoint format or version');
      }
      const check = this.db.prepare('PRAGMA quick_check').all();
      if (check.length !== 1 || check[0].quick_check !== 'ok') throw new Error('SQLite integrity check failed');
      if (dbVersion() < version) this.transaction(() => {
        const from = dbVersion();
        if (from === 1) this.db.exec(experimentSchema);
        if (from < 3) this.db.exec(repairSchema);
        this.db.exec(`PRAGMA user_version=${version}`);
      });
      this.db.exec('PRAGMA journal_mode=WAL');
      this.experiments = new ExperimentStore(this.db);
      this.repairs = new RepairStore(this.db);
    } catch (cause) {
      this.db.close();
      throw new Error(`Cannot open checkpoint database ${file}; refusing to reset it. ${String(cause)}`, { cause });
    }
  }

  close(): void { this.db.close(); }

  private transaction<T>(action: () => T, snapshot = false): T {
    this.db.exec(snapshot ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  create(id: string, url: string, ref: string): void {
    this.transaction(() => {
      const timestamp = now();
      this.db.prepare("INSERT INTO runs(id,url,ref,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)").run(id, url, ref, timestamp, timestamp);
      const add = this.db.prepare("INSERT INTO steps(run_id,name,status) VALUES(?,?,'pending')");
      for (const step of steps) add.run(id, step);
    });
  }

  run(id: string): RunRow {
    const row = this.db.prepare('SELECT id,url,ref,commit_hash,status,created_at,updated_at,finished_at,last_error FROM runs WHERE id=?').get(id);
    if (!row) throw new Error(`Run not found: ${id}`);
    return row as unknown as RunRow;
  }

  begin(id: string): void {
    this.transaction(() => {
      const timestamp = now();
      this.db.prepare("UPDATE attempts SET status='interrupted',finished_at=?,failure='Process exited before completing the step' WHERE run_id=? AND status='running'").run(timestamp, id);
      this.db.prepare("UPDATE steps SET status='pending' WHERE run_id=? AND status='running'").run(id);
      this.db.prepare("UPDATE runs SET status='running',updated_at=?,finished_at=NULL,last_error=NULL WHERE id=?").run(timestamp, id);
    });
  }

  startStep(id: string, step: Step): number | null {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT status FROM steps WHERE run_id=? AND name=?').get(id, step);
      if (!row || row.status === 'running') throw new Error(`Invalid checkpoint state for step ${step}`);
      if (row.status === 'succeeded') return null;
      const timestamp = now();
      this.db.prepare("UPDATE steps SET status='running',started_at=?,finished_at=NULL WHERE run_id=? AND name=?").run(timestamp, id, step);
      this.db.prepare('UPDATE runs SET updated_at=? WHERE id=?').run(timestamp, id);
      return Number(this.db.prepare("INSERT INTO attempts(run_id,step,status,started_at) VALUES(?,?,'running',?)").run(id, step, timestamp).lastInsertRowid);
    });
  }

  pin(id: string, commit: string): void {
    const result = this.db.prepare('UPDATE runs SET commit_hash=?,updated_at=? WHERE id=? AND (commit_hash IS NULL OR commit_hash=?)').run(commit, now(), id, commit);
    if (!result.changes) throw new Error('Cannot change a pinned commit');
  }

  finishStep(id: string, step: Step, attempt: number, outcome: { report?: InvestigationReport; failure?: string }): void {
    this.transaction(() => {
      const timestamp = now();
      const status = outcome.failure === undefined ? 'succeeded' : 'failed';
      const updated = this.db.prepare("UPDATE attempts SET status=?,finished_at=?,failure=? WHERE id=? AND run_id=? AND step=? AND status='running'")
        .run(status, timestamp, outcome.failure ?? null, attempt, id, step);
      if (!updated.changes) throw new Error(`No active attempt for step ${step}`);
      this.db.prepare('UPDATE steps SET status=?,finished_at=? WHERE run_id=? AND name=?').run(status, timestamp, id, step);
      if (outcome.report) {
        this.db.prepare('UPDATE runs SET report=?,updated_at=? WHERE id=?').run(JSON.stringify(outcome.report), timestamp, id);
      } else {
        this.db.prepare('UPDATE runs SET updated_at=? WHERE id=?').run(timestamp, id);
      }
    });
  }

  noteOmega(id: string, omegaRunId: string, checkpoint: { id: string; phase: string; createdAt: string }): void {
    this.db.prepare('INSERT INTO omega_checkpoints(run_id,omega_run_id,checkpoint_id,phase,created_at) VALUES(?,?,?,?,?)')
      .run(id, omegaRunId, checkpoint.id, checkpoint.phase, checkpoint.createdAt);
  }

  finish(id: string, failure?: string): void {
    const timestamp = now();
    if (failure === undefined) {
      const updated = this.db.prepare(`UPDATE runs SET status='succeeded', updated_at=?, finished_at=?
        WHERE id=? AND status='running' AND commit_hash IS NOT NULL AND report IS NOT NULL
        AND (SELECT count(*) FROM steps WHERE run_id=? AND status='succeeded')=?`)
        .run(timestamp, timestamp, id, id, steps.length);
      if (!updated.changes) throw new Error('Cannot complete a run with missing checkpoint data');
    } else {
      this.db.prepare("UPDATE runs SET status='failed',updated_at=?,finished_at=?,last_error=? WHERE id=?")
        .run(timestamp, timestamp, failure, id);
    }
  }

  snapshot(id: string) {
    return this.transaction(() => {
      const run = this.run(id);
      const data = this.db.prepare('SELECT report FROM runs WHERE id=?').get(id)?.report;
      const report = typeof data === 'string' ? JSON.parse(data) as InvestigationReport : null;
      if (typeof data === 'string' && (!report || report.schemaVersion !== 1 || !Array.isArray(report.candidates) || !Array.isArray(report.confirmedBugs))) {
        throw new Error('Unsupported or corrupted investigation report');
      }
      return {
        run,
        steps: this.db.prepare('SELECT name,status,started_at,finished_at FROM steps WHERE run_id=? ORDER BY rowid').all(id),
        attempts: this.db.prepare('SELECT step,status,started_at,finished_at,failure FROM attempts WHERE run_id=? ORDER BY id').all(id),
        omegaCheckpoints: this.db.prepare('SELECT omega_run_id,checkpoint_id,phase,created_at FROM omega_checkpoints WHERE run_id=? ORDER BY rowid').all(id),
        report,
      };
    }, true);
  }
}

// A distinct SQLite file per run supplies a cross-process lock without holding the checkpoint
// database's writer lock across subprocess awaits. The OS releases it when a process dies.
export async function withRunLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  const lock = new DatabaseSync(file);
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (cause) {
      throw new Error(`Could not lock run; it may already be active. ${String(cause)}`, { cause });
    }
    try {
      return await action();
    } finally {
      lock.exec('ROLLBACK');
    }
  } finally {
    lock.close();
  }
}
