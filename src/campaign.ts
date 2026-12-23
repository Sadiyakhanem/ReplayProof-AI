import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { withRunLock } from './checkpoints.js';
import { repositoryRef, repositoryUrl } from './ingest.js';

export type CampaignTarget = { url: string; ref: string };
export type CampaignResult = { outcome: 'complete' | 'blocked' | 'rejected' | 'retry'; reason: string; retryAt?: number; followUps?: readonly string[] };

type CampaignOptions = {
  directory: string;
  targets: CampaignTarget[];
  // Fixed task names authorized for each initial target. Workers can request only these names.
  allowedFollowUps?: readonly string[];
  run: (target: CampaignTarget, id: string, task: string) => Promise<CampaignResult>;
  durationMs: number;
  heartbeatMs?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
};

type TargetState = 'pending' | 'running' | 'retry' | 'complete' | 'blocked';
type TargetRow = { id: string; identity: string; state: TargetState; retries: number; retry_at: number | null; parent_identity: string | null; task: string };
type Activity = 'started' | 'resumed' | 'interrupted' | 'dispatched' | 'complete' | 'blocked' | 'rejected' | 'retry' | 'waiting' | 'exhausted' | 'handoff' | 'dispatch-closed' | 'deadline';
type Reason = 'completed' | 'reported-rejected' | 'reported-blocked' | 'run-error' | 'invalid-result' | 'invalid-retry-time' | 'retry-limit' | 'scheduled-retry';

const maxDurationMs = 6 * 60 * 60 * 1_000;
const maxRetries = 2;
export const maxTargets = 32;
const maxFollowUps = 8;
const initialTask = 'initial';
const applicationId = 0x52504335;
const schema = `
  CREATE TABLE campaign (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1), start_at INTEGER NOT NULL,
    deadline_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL, ended_at INTEGER, follow_up_scope TEXT NOT NULL
  ) STRICT;
  CREATE TABLE targets (
    position INTEGER PRIMARY KEY, identity TEXT NOT NULL UNIQUE, id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending','running','retry','complete','blocked')),
    retries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, reason TEXT,
    parent_identity TEXT REFERENCES targets(identity), task TEXT NOT NULL DEFAULT 'initial',
    CHECK ((state='retry') = (retry_at IS NOT NULL))
  ) STRICT;
  CREATE TABLE activity (
    sequence INTEGER PRIMARY KEY, at INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('idle','active')), event TEXT NOT NULL,
    target_id TEXT REFERENCES targets(id), reason TEXT, next_at INTEGER
  ) STRICT;
`;

function positiveMilliseconds(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= maxDurationMs;
}

function orderedTargets(targets: CampaignTarget[]): Map<string, CampaignTarget> {
  const ordered = new Map<string, CampaignTarget>();
  for (const { url, ref } of targets) {
    // Keep raw target data out of the ledger even when credentials are accidentally
    // present in an otherwise syntactically valid path or ref.
    const identity = createHash('sha256').update(JSON.stringify([repositoryUrl(url), repositoryRef(ref)])).digest('hex');
    if (!ordered.has(identity)) ordered.set(identity, { url, ref });
  }
  return ordered;
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function classify(result: CampaignResult | undefined, retries: number, now: number): {
  state: 'complete' | 'blocked' | 'retry'; reason: Reason; retryAt: number | null;
} {
  // `reason` is caller-supplied text: do not read, print, or persist it.
  if (result?.outcome === 'complete') return { state: 'complete', reason: 'completed', retryAt: null };
  if (result?.outcome === 'rejected') return { state: 'blocked', reason: 'reported-rejected', retryAt: null };
  if (result?.outcome === 'blocked') return { state: 'blocked', reason: 'reported-blocked', retryAt: null };
  if (result?.outcome !== 'retry') return { state: 'blocked', reason: 'invalid-result', retryAt: null };
  const retryAt = result.retryAt;
  if (typeof retryAt !== 'number' || !Number.isSafeInteger(retryAt) || retryAt <= now) {
    return { state: 'blocked', reason: 'invalid-retry-time', retryAt: null };
  }
  if (retries >= maxRetries) return { state: 'blocked', reason: 'retry-limit', retryAt: null };
  return { state: 'retry', reason: 'scheduled-retry', retryAt };
}

export async function coordinateCampaign(options: CampaignOptions): Promise<void> {
  const { directory, durationMs, heartbeatMs = 60_000, run, now = Date.now, wait = sleep } = options;
  if (!positiveMilliseconds(durationMs)) throw new Error('Campaign duration must be between 1 ms and 6 hours');
  if (!positiveMilliseconds(heartbeatMs)) throw new Error('Campaign heartbeat must be between 1 ms and 6 hours');
  const targets = orderedTargets(options.targets);
  if (!targets.size || targets.size > maxTargets) throw new Error('Campaign requires 1–32 unique targets');
  const allowed = [...new Set(options.allowedFollowUps ?? [])].sort();
  if (allowed.length > maxFollowUps || allowed.some(name => !/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === initialTask)) {
    throw new Error('Invalid campaign follow-up scope');
  }
  const scope = JSON.stringify(allowed);

  let lastTimestamp = 0;
  const clock = (floor = 0) => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - maxDurationMs) {
      throw new Error('Invalid campaign clock');
    }
    return lastTimestamp = Math.max(lastTimestamp, value, floor);
  };

  mkdirSync(directory, { recursive: true });
  await withRunLock(join(directory, 'campaign.lock.sqlite'), async () => {
    const db = new DatabaseSync(join(directory, 'campaign.sqlite'));
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      const identify = () => db.prepare('PRAGMA application_id').get()?.application_id;
      if (identify() === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        transaction(db, () => {
          db.exec(schema);
          db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=2`);
          const started = clock();
          db.prepare('INSERT INTO campaign(singleton,start_at,deadline_at,duration_ms,follow_up_scope) VALUES(1,?,?,?,?)')
            .run(started, started + durationMs, durationMs, scope);
          const insert = db.prepare("INSERT INTO targets(position,identity,id,state) VALUES(?,?,?,'pending')");
          let position = 0;
          for (const identity of targets.keys()) insert.run(position++, identity, randomUUID());
          db.prepare("INSERT INTO activity(at,phase,event) VALUES(?,'idle','started')").run(started);
        });
      }
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (identify() !== applicationId || (version !== 1 && version !== 2)) {
        throw new Error('Unrecognized campaign ledger format or version');
      }
      if (version === 1) transaction(db, () => db.exec(`
        ALTER TABLE campaign ADD COLUMN follow_up_scope TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE targets ADD COLUMN parent_identity TEXT REFERENCES targets(identity);
        ALTER TABLE targets ADD COLUMN task TEXT NOT NULL DEFAULT 'initial';
        PRAGMA user_version=2;
      `));
      await schedule(db, targets, allowed, scope, durationMs, heartbeatMs, clock, wait, run);
      const temporary = join(directory, `campaign-report-${randomUUID()}.tmp`);
      writeFileSync(temporary, `${JSON.stringify(campaignStatus(directory), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, join(directory, 'campaign-report.json'));
    } finally {
      db.close();
    }
  });
}

export function campaignStatus(directory: string) {
  const db = new DatabaseSync(join(directory, 'campaign.sqlite'), { readOnly: true });
  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId || (version !== 1 && version !== 2)) {
      throw new Error('Unrecognized campaign ledger format or version');
    }
    return transactionRead(db, () => {
      const campaign = db.prepare('SELECT start_at, deadline_at, ended_at, duration_ms FROM campaign WHERE singleton=1').get();
      if (!campaign) throw new Error('Campaign metadata missing');
      const tasks = version === 2 ? 't.task, p.id AS parent_id' : "'initial' AS task, NULL AS parent_id";
      const parent = version === 2 ? 'LEFT JOIN targets p ON p.identity=t.parent_identity' : '';
      const targets = db.prepare(`SELECT t.id,t.state,t.retries,t.retry_at,t.reason,${tasks} FROM targets t ${parent} ORDER BY t.position`).all().map(target => ({
        id: String(target.id), task: target.task, parentId: target.parent_id,
        state: target.reason === 'reported-rejected' ? 'rejected' : String(target.state),
        retries: Number(target.retries), retryAt: target.retry_at, reason: target.reason,
      }));
      const activity = db.prepare('SELECT at,phase,event,target_id,reason,next_at FROM activity ORDER BY sequence').all();
      const counts = { pending: 0, running: 0, retry: 0, complete: 0, blocked: 0, rejected: 0 };
      for (const { state } of targets) if (Object.hasOwn(counts, state)) counts[state as keyof typeof counts]++;
      let activeMs = 0;
      let idleMs = 0;
      for (let i = 1; i < activity.length; i++) {
        const before = activity[i - 1];
        const after = activity[i];
        const elapsed = Number(after.at) - Number(before.at);
        if (before.event === 'dispatched' && before.target_id === after.target_id &&
            ['complete', 'blocked', 'rejected', 'retry'].some(event => event === after.event)) activeMs += elapsed;
        if (after.event !== 'resumed' && ['waiting', 'settled', 'dispatch-closed'].some(event => event === before.event)) {
          idleMs += Math.min(elapsed, Math.max(0, Number(before.next_at) - Number(before.at)));
        }
      }
      const last = activity.at(-1);
      const elapsedMs = Number(campaign.ended_at ?? last?.at ?? campaign.start_at) - Number(campaign.start_at);
      const termination = campaign.ended_at === null ? null : last?.event ?? 'deadline';
      return { campaign, targets, activity, counts, termination,
        timing: { elapsedMs, activeMs, idleMs, unobservedMs: elapsedMs - activeMs - idleMs } };
    });
  } finally { db.close(); }
}

function transactionRead<T>(db: DatabaseSync, read: () => T): T {
  db.exec('BEGIN');
  try { return read(); }
  finally { db.exec('ROLLBACK'); }
}

async function schedule(
  db: DatabaseSync, targets: Map<string, CampaignTarget>, allowed: string[], scope: string, durationMs: number, heartbeatMs: number,
  clock: (floor?: number) => number, wait: NonNullable<CampaignOptions['wait']>, run: CampaignOptions['run'],
): Promise<void> {
  const campaign = db.prepare('SELECT * FROM campaign WHERE singleton=1').get();
  const rows = db.prepare('SELECT * FROM targets ORDER BY position').all() as unknown as TargetRow[];
  const identities = [...targets.keys()];
  const initial = rows.filter(row => row.parent_identity === null);
  if (campaign?.duration_ms !== durationMs || campaign.follow_up_scope !== scope ||
      initial.length !== identities.length || initial.some((row, i) => row.identity !== identities[i])) {
    throw new Error('Campaign duration or ordered target list differs from the persisted configuration');
  }
  if (campaign.ended_at !== null) return;
  const deadline = Number(campaign.deadline_at);
  // Reserve up to one second (1% for short windows) for scheduling margin.
  // A stage that already began owns its bounds and is never cancelled here.
  const dispatchUntil = deadline - Math.min(1_000, Math.floor(durationMs / 100));
  const log = db.prepare('INSERT INTO activity(at,phase,event,target_id,reason,next_at) VALUES(?,?,?,?,?,?)');
  const record = (at: number, phase: 'idle' | 'active', event: Activity, targetId: string | null = null,
    reason: Reason | null = null, nextAt: number | null = null) => log.run(at, phase, event, targetId, reason, nextAt);

  const last = db.prepare('SELECT at,event FROM activity ORDER BY sequence DESC LIMIT 1').get();
  if (!last) throw new Error('Campaign ledger is missing activity');
  clock(Number(last.at));
  if (last.event !== 'started') transaction(db, () => {
    const at = clock();
    record(at, 'idle', 'resumed');
    for (const row of rows) if (row.state === 'running') {
      db.prepare("UPDATE targets SET state='pending' WHERE id=?").run(row.id);
      record(at, 'active', 'interrupted', row.id);
    }
  });

  const next = db.prepare(`SELECT * FROM targets WHERE state='pending' OR (state='retry' AND retry_at<=?)
    ORDER BY CASE WHEN state='pending' THEN 0 ELSE 1 END, retry_at, position LIMIT 1`);
  const nextRetry = db.prepare("SELECT min(retry_at) AS at FROM targets WHERE state='retry'");
  const hasPending = db.prepare("SELECT 1 FROM targets WHERE state IN ('pending','retry') LIMIT 1");
  const dispatch = db.prepare("UPDATE targets SET state='running', retry_at=NULL, reason=NULL WHERE id=?");
  const settle = db.prepare('UPDATE targets SET state=?, retries=?, retry_at=?, reason=? WHERE id=?');
  const enqueue = db.prepare("INSERT INTO targets(identity,id,state,parent_identity,task) VALUES(?,?,'pending',?,?) ON CONFLICT(identity) DO NOTHING");
  const finish = (at: number, event: 'deadline' | 'exhausted' | 'dispatch-closed') => transaction(db, () => {
    db.prepare('UPDATE campaign SET ended_at=? WHERE singleton=1').run(at);
    record(at, 'idle', event);
  });
  while (true) {
    const at = clock();
    if (at >= deadline) return finish(at, 'deadline');
    if (!hasPending.get()) return finish(at, 'exhausted');
    if (at >= dispatchUntil) return finish(at, 'dispatch-closed');
    const row = next.get(at) as unknown as TargetRow | undefined;
    if (row) {
      transaction(db, () => {
        dispatch.run(row.id);
        record(at, 'active', 'dispatched', row.id);
      });
      let result: CampaignResult | undefined;
      let threw = false;
      try {
        const target = targets.get(row.parent_identity ?? row.identity);
        if (!target) throw new Error('Task outside campaign scope');
        result = await run({ ...target }, row.id, row.task);
      } catch {
        threw = true;
      }
      const finished = clock();
      const verdict = threw ? { state: 'blocked', reason: 'run-error', retryAt: null } as const : classify(result, row.retries, finished);
      transaction(db, () => {
        settle.run(verdict.state, row.retries + Number(verdict.state === 'retry'), verdict.retryAt, verdict.reason, row.id);
        record(finished, 'active', verdict.reason === 'reported-rejected' ? 'rejected' : verdict.state, row.id, verdict.reason, verdict.retryAt);
        if (verdict.state === 'complete' && Array.isArray(result?.followUps) && result.followUps.length <= maxFollowUps) {
          const root = row.parent_identity ?? row.identity;
          for (const task of allowed) if (result.followUps.includes(task)) {
            const identity = `${root}:${task}`;
            const id = randomUUID();
            if (enqueue.run(identity, id, root, task).changes) record(finished, 'active', 'handoff', id);
          }
        }
      });
      continue;
    }

    const retryAt = nextRetry.get()?.at;
    if (typeof retryAt !== 'number' || retryAt >= dispatchUntil) return finish(at, 'dispatch-closed');
    const wakeAt = Math.min(at + heartbeatMs, retryAt);
    record(at, 'idle', 'waiting', null, null, wakeAt);
    await wait(wakeAt - at);
    if (clock() <= at) throw new Error('Campaign wait did not advance the clock');
  }
}
