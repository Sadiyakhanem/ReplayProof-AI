import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { batchSize, boundaryProbes, caseKey, defaultStrategy, domainProbe, domains, nearbyProbes, priorCompleted, requirements, type Requirement, type Strategy } from './m8-domains.js';
import type { Probe } from './omega-live-probe.js';
import type { Case, BatchObservation } from './m8-native.js';

export const stateFile = 'adaptive.sqlite';
const identity = 0x4d384144;
const version = 1;
const schema = `
  CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT;
  CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, stage TEXT NOT NULL, event TEXT NOT NULL,
    lane TEXT, ms INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL CHECK(json_valid(detail))) STRICT;
  CREATE TABLE lanes (name TEXT PRIMARY KEY, cursor INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, inconclusive INTEGER NOT NULL DEFAULT 0) STRICT;
  CREATE TABLE batches (id INTEGER PRIMARY KEY, lane TEXT NOT NULL, cases TEXT NOT NULL CHECK(json_valid(cases)),
    purpose TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', digest TEXT) STRICT;
  CREATE TABLE seen (key TEXT PRIMARY KEY, batch INTEGER NOT NULL) STRICT;
  CREATE TABLE findings (lane TEXT PRIMARY KEY, first TEXT NOT NULL CHECK(json_valid(first)), second TEXT CHECK(json_valid(second)),
    status TEXT NOT NULL, repair TEXT CHECK(json_valid(repair))) STRICT;
  CREATE TABLE models (id INTEGER PRIMARY KEY, profile TEXT NOT NULL, status TEXT NOT NULL, usage TEXT CHECK(json_valid(usage))) STRICT;
`;
export type Batch = { id: number; lane: Requirement; cases: Case[]; purpose: 'explore' | 'follow-up' };
export type Finding = { lane: Requirement; first: Probe; second?: Probe; status: string; repair?: { status: string; gate: string | null } };
export type LaneRow = { name: Requirement; cursor: number; batches: number; passed: number; failed: number; inconclusive: number };
export const json = <T>(value: unknown): T => JSON.parse(String(value)) as T;

export function openAdaptive(directory: string, readOnly = false) {
  const file = join(directory, stateFile);
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.size === 0)) throw new Error('Invalid adaptive checkpoint file');
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!existing && !readOnly) {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; ${schema}
        PRAGMA application_id=${identity}; PRAGMA user_version=${version}`);
      const insert = db.prepare('INSERT INTO lanes(name) VALUES(?)');
      for (const lane of requirements) insert.run(lane);
      db.exec('COMMIT');
    }
    if (db.prepare('PRAGMA application_id').get()?.application_id !== identity || db.prepare('PRAGMA user_version').get()?.user_version !== version) {
      throw new Error('Unrecognized adaptive checkpoint');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

export function transaction<T>(db: DatabaseSync, action: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function state<T>(db: DatabaseSync, name: string): T | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE name=?').get(name);
  return row ? json<T>(row.value) : undefined;
}
export function setState(db: DatabaseSync, name: string, value: unknown) {
  db.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value));
}
export function event(db: DatabaseSync, stage: string, name: string, lane: Requirement | null = null, ms = 0, detail: object = {}) {
  db.prepare('INSERT INTO events(at,stage,event,lane,ms,detail) VALUES(?,?,?,?,?,?)').run(Date.now(), stage, name, lane, Math.max(0, Math.round(ms)), JSON.stringify(detail));
}
export function laneRows(db: DatabaseSync) { return db.prepare('SELECT * FROM lanes ORDER BY rowid').all() as unknown as LaneRow[]; }
export function findingRows(db: DatabaseSync): Finding[] {
  return db.prepare('SELECT * FROM findings ORDER BY rowid').all().map(row => ({ lane: row.lane as Requirement,
    first: json(row.first), second: row.second === null ? undefined : json(row.second), status: String(row.status), repair: row.repair === null ? undefined : json(row.repair) }));
}
const readBatch = (row: Record<string, unknown>): Batch => ({ id: Number(row.id), lane: row.lane as Requirement, cases: json(row.cases), purpose: row.purpose as Batch['purpose'] });

export function nextBatch(db: DatabaseSync): Batch | undefined {
  const pending = db.prepare("SELECT * FROM batches WHERE state='pending' ORDER BY id LIMIT 1").get();
  if (pending) return readBatch(pending);
  const strategy = state<Strategy>(db, 'strategy') ?? defaultStrategy;
  const measuring = state<string>(db, 'mode') === 'measurement';
  return transaction(db, () => {
    const seen = db.prepare('SELECT 1 FROM seen WHERE key=?');
    const remember = (lane: Requirement, probes: Iterable<Probe>, purpose: Batch['purpose']) => {
      const cases: Case[] = [];
      const unique = new Set<string>();
      for (const probe of probes) {
        const key = caseKey(lane, probe);
        if (unique.has(key) || priorCompleted.has(key) || seen.get(key)) continue;
        cases.push({ key, probe }); unique.add(key);
        if (cases.length === batchSize) break;
      }
      if (!cases.length) return;
      const id = Number(db.prepare('INSERT INTO batches(lane,cases,purpose) VALUES(?,?,?)').run(lane, JSON.stringify(cases), purpose).lastInsertRowid);
      const insert = db.prepare('INSERT INTO seen VALUES (?,?)');
      for (const { key } of cases) insert.run(key, id);
      event(db, 'adaptive-follow-up', 'handoff', lane, 0, { batch: id, cases: cases.length, purpose });
      return { id, lane, cases, purpose };
    };
    const suspect = findingRows(db).find(row => row.status === 'suspect');
    if (suspect) {
      const batch = remember(suspect.lane, nearbyProbes(suspect.lane, suspect.first), 'follow-up');
      db.prepare("UPDATE findings SET status=? WHERE lane=?").run(batch ? 'following-up' : 'unconfirmed', suspect.lane);
      if (batch) return batch;
    }
    if (!measuring) for (const boundary of strategy.boundaries ?? []) {
      const key = `boundary:${boundary.lane}:${boundary.pivot}`;
      if (state(db, key)) continue;
      setState(db, key, true);
      const batch = remember(boundary.lane, boundaryProbes(boundary), 'explore');
      if (batch) return batch;
    }
    const priority = (lane: Requirement) => {
      const rank = strategy.focus.indexOf(lane);
      return rank < 0 ? requirements.length : rank;
    };
    const weight = (row: LaneRow) => row.batches - (strategy.order === 'focus-first' && strategy.focus.includes(row.name) ? 2 : 0);
    const rows = laneRows(db).sort((a, b) => weight(a) - weight(b) || priority(a.name) - priority(b.name));
    for (const row of rows) {
      const lane = row.name;
      let cursor = row.cursor;
      function* combinations() {
        while (cursor < domains[lane]) {
          const position = cursor++;
          if ((position % 32 === 0) !== measuring) continue; // A held-out slice is never replayed by a new live run.
          const probe = domainProbe(lane, position);
          if (probe) yield probe;
        }
      }
      if (cursor === domains[lane]) continue;
      const batch = remember(lane, combinations(), 'explore');
      db.prepare('UPDATE lanes SET cursor=? WHERE name=?').run(cursor, lane);
      if (batch) return batch;
    }
  });
}

export function settle(db: DatabaseSync, batch: Batch, result: BatchObservation | undefined, ms: number) {
  transaction(db, () => {
    if (db.prepare("UPDATE batches SET state=?,digest=? WHERE id=? AND state='pending'").run(result ? 'complete' : 'inconclusive', result?.digest ?? null, batch.id).changes !== 1) return;
    const failed = new Set(result?.failed ?? []);
    const count = batch.cases.length;
    db.prepare('UPDATE lanes SET batches=batches+1,passed=passed+?,failed=failed+?,inconclusive=inconclusive+? WHERE name=?')
      .run(result ? count - failed.size : 0, failed.size, result ? 0 : count, batch.lane);
    event(db, 'result-analysis', result ? 'checkpoint' : 'inconclusive', batch.lane, ms,
      { batch: batch.id, passed: result ? count - failed.size : 0, failed: failed.size, inconclusive: result ? 0 : count, digest: result?.digest ?? null });
    for (const item of result?.checkpoints ?? []) event(db, 'batched-execution', 'native-checkpoint', batch.lane, 0, { batch: batch.id, ...item });
    const failures = batch.cases.filter(item => failed.has(item.key));
    if (batch.purpose === 'follow-up') {
      db.prepare('UPDATE findings SET status=?,second=? WHERE lane=?').run(failures.length ? 'regression-pending' : 'unconfirmed', failures.length ? JSON.stringify(failures[0].probe) : null, batch.lane);
    } else if (failures.length && !db.prepare('SELECT 1 FROM findings WHERE lane=?').get(batch.lane)) {
      db.prepare('INSERT INTO findings VALUES (?,?,?, ?,NULL)').run(batch.lane, JSON.stringify(failures[0].probe), failures[1] ? JSON.stringify(failures[1].probe) : null, failures[1] ? 'regression-pending' : 'suspect');
    } else if (failures.length) {
      db.prepare("UPDATE findings SET second=?,status='regression-pending' WHERE lane=? AND status='unconfirmed'").run(JSON.stringify(failures[0].probe), batch.lane);
    }
  });
}
