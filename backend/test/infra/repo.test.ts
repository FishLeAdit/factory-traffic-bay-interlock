import { describe, expect, it } from 'vitest';
import { buildConfig, createJunctionState, reduce, type JunctionState } from '../../src/domain/index.js';
import { migrate, openDatabase, SCHEMA_VERSION } from '../../src/infra/db.js';
import { JunctionRepo, VersionConflictError } from '../../src/infra/repo.js';
import { T0, telemetry } from '../app/helpers.js';

function freshRepo() {
  const db = openDatabase(':memory:');
  const repo = new JunctionRepo(db);
  const built = buildConfig();
  if (!built.ok) throw new Error('bad config');
  const state = createJunctionState('j1', built.config, T0);
  repo.insertJunction('j1', 'J1', state, T0);
  return { db, repo, state };
}

describe('database + repository', () => {
  it('migrations are idempotent and record the schema version', () => {
    const { db } = freshRepo();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('audit_log is append-only: UPDATE and DELETE are aborted by triggers', () => {
    const { db, repo } = freshRepo();
    repo.appendAudit('j1', [{ ts: T0, event_type: 'JUNCTION_INITIALISED', direction: null, mode: 'AUTOMATIC', message: 'x' }]);
    expect(() => db.prepare("UPDATE audit_log SET message = 'tampered'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/);
    expect(repo.queryAudit('j1')[0]!.message).toBe('x');
  });

  it('round-trips state, including queues and tombstones, through the normalised tables', () => {
    const { repo, state } = freshRepo();
    let s: JunctionState = state;
    for (const input of [
      telemetry('t1', 'NORTH', 'VEHICLE_ARRIVED', 1, 'TRUCK'),
      telemetry('f1', 'EAST', 'VEHICLE_ARRIVED', 1, 'FORKLIFT'),
      telemetry('t1', 'NORTH', 'VEHICLE_CLEARED', 2),
      telemetry('ghost', 'WEST', 'VEHICLE_CLEARED', 5),
    ]) {
      s = reduce(s, input, T0 + 10).state;
    }
    const v = repo.saveState(s, 0);
    expect(v).toBe(1);
    const loaded = repo.getJunction('j1')!;
    expect(loaded.version).toBe(1);
    expect(loaded.state).toEqual(s);
    expect(loaded.state.vehicle_seq.ghost).toMatchObject({ status: 'CLEARED', last_seq: 5 });
  });

  it('optimistic version check: a save from a stale version throws and writes nothing', () => {
    const { repo, state } = freshRepo();
    repo.saveState({ ...state, mode: 'MANUAL' }, 0);
    expect(() => repo.saveState({ ...state, mode: 'DEGRADED' }, 0)).toThrow(VersionConflictError);
    const loaded = repo.getJunction('j1')!;
    expect(loaded.version).toBe(1);
    expect(loaded.state.mode).toBe('MANUAL');
  });

  it('audit seq is per junction and gap-free; filters and keyset pagination work', () => {
    const { repo } = freshRepo();
    const entry = (event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED', ts: number) =>
      ({ ts, event_type, direction: 'NORTH', mode: 'AUTOMATIC', message: event_type }) as const;
    repo.appendAudit('j1', [entry('VEHICLE_ARRIVED', 1), entry('VEHICLE_CLEARED', 2)]);
    repo.appendAudit('j1', [entry('VEHICLE_ARRIVED', 3)]);
    expect(repo.queryAudit('j1', { order: 'asc' }).map((a) => a.seq)).toEqual([1, 2, 3]);
    expect(repo.queryAudit('j1', { event_type: 'VEHICLE_ARRIVED' }).map((a) => a.seq)).toEqual([3, 1]);
    expect(repo.queryAudit('j1', { from: 2, to: 3, order: 'asc' }).map((a) => a.seq)).toEqual([2, 3]);
    expect(repo.queryAudit('j1', { cursor: 3, limit: 1 }).map((a) => a.seq)).toEqual([2]);
    expect(repo.queryAudit('j1', { direction: 'EAST' })).toEqual([]);
  });

  it('a vehicle cannot be queued twice at the DB level (PK on junction_id, vehicle_id)', () => {
    const { db, repo, state } = freshRepo();
    const s = reduce(state, telemetry('dup', 'NORTH'), T0).state;
    repo.saveState(s, 0);
    expect(() =>
      db
        .prepare(
          "INSERT INTO queue_vehicles VALUES ('j1','dup','EAST','TRUCK',9,0,99,'x')",
        )
        .run(),
    ).toThrow(/UNIQUE|PRIMARY/);
  });
});
