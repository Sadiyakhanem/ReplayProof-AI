import type { DatabaseSync } from 'node:sqlite';
import type { Quality } from './sonar.js';

export const repairSchema = `CREATE TABLE repair_jobs (
  id TEXT PRIMARY KEY REFERENCES experiment_jobs(id), data TEXT NOT NULL CHECK(json_valid(data)), updated_at TEXT NOT NULL
) STRICT;`;

export interface RepairAttempt {
  prompt: string;
  source?: string;
  diff?: string;
  generationMs?: number;
  verificationMs?: number;
  verification?: { accepted: boolean; reason: string };
  error?: string;
  quality?: Quality;
}
export interface RepairState {
  profile: string;
  status: 'running' | 'blocked' | 'verified' | 'rejected';
  stage: string | null;
  decision?: 'accepted' | 'rejected' | 'pending';
  attempts: RepairAttempt[];
  events: { stage: string; outcome: string; time: string }[];
  omega: { id: string; phase: string; time: string }[];
}

export class RepairStore {
  constructor(private readonly db: DatabaseSync) {}
  get(id: string): RepairState | null {
    const row = this.db.prepare('SELECT data FROM repair_jobs WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) as RepairState : null;
  }
  save(id: string, data: RepairState): void {
    this.db.prepare(`INSERT INTO repair_jobs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at`)
      .run(id, JSON.stringify(data), new Date().toISOString());
  }
}
