import type {
  AuditEntry,
  AuditEventType,
  Direction,
  JunctionConfig,
  JunctionState,
  Mode,
  Outcome,
  QueuedVehicle,
  VehicleSeqEntry,
  VehicleType,
} from '../domain/index.js';
import type { Db } from './db.js';

/** Junction state minus the parts stored in their own tables. */
type CoreState = Omit<JunctionState, 'config' | 'queues' | 'vehicle_seq'>;

export interface JunctionRecord {
  id: string;
  name: string;
  /** Optimistic-concurrency version: bumped on every state save. */
  version: number;
  created_at: number;
  state: JunctionState;
}

export interface StoredAudit {
  id: number;
  junction_id: string;
  /** Per-junction, gap-free, in processing order. */
  seq: number;
  ts: number;
  event_type: AuditEventType;
  direction: Direction | null;
  mode: Mode;
  message: string;
  data: Record<string, unknown> | null;
}

export interface AuditFilter {
  event_type?: string | undefined;
  direction?: Direction | undefined;
  mode?: Mode | undefined;
  /** Inclusive epoch-ms bounds on ts. */
  from?: number | undefined;
  to?: number | undefined;
  /** Keyset pagination on seq: rows strictly after (asc) / before (desc) this seq. */
  cursor?: number | undefined;
  limit?: number | undefined;
  order?: 'asc' | 'desc' | undefined;
}

export interface ProcessedRecord {
  junction_id: string;
  request_hash: string;
  outcome: Outcome;
  processed_at: number;
}

export const AUDIT_DEFAULT_LIMIT = 100;
export const AUDIT_MAX_LIMIT = 1000;

/** A save found a different version than the caller loaded: someone else wrote in between. */
export class VersionConflictError extends Error {
  constructor(
    readonly junctionId: string,
    readonly expectedVersion: number,
  ) {
    super(`junction ${junctionId}: expected version ${expectedVersion}, found a newer one (lost update prevented)`);
    this.name = 'VersionConflictError';
  }
}

interface JunctionRow {
  id: string;
  name: string;
  config_json: string;
  state_json: string;
  version: number;
  created_at: number;
  updated_at: number;
}
interface QueueRow {
  vehicle_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  sequence_no: number;
  arrived_at: number;
  arrival_order: number;
  event_timestamp: string;
}
interface SeqRow {
  vehicle_id: string;
  last_seq: number;
  status: VehicleSeqEntry['status'];
  direction: Direction;
  updated_at: number;
}
interface AuditRow {
  id: number;
  junction_id: string;
  seq: number;
  ts: number;
  event_type: AuditEventType;
  direction: Direction | null;
  mode: Mode;
  message: string;
  payload_json: string | null;
}
interface ProcessedRow {
  junction_id: string;
  request_hash: string;
  outcome_json: string;
  processed_at: number;
}

/**
 * All SQL lives here. Mutating methods are individually transactional; callers that need
 * several writes to be atomic (the actor) wrap them in `transaction()` — better-sqlite3 turns
 * the inner ones into savepoints.
 *
 * JSON read back from the DB is trusted (only this process writes it), so it is cast, not re-validated.
 */
export class JunctionRepo {
  private readonly q;

  constructor(readonly db: Db) {
    this.q = {
      allJunctions: db.prepare<[], JunctionRow>('SELECT * FROM junctions ORDER BY created_at, id'),
      junction: db.prepare<[string], JunctionRow>('SELECT * FROM junctions WHERE id = ?'),
      insertJunction: db.prepare<{
        id: string;
        name: string;
        config_json: string;
        state_json: string;
        created_at: number;
      }>(
        `INSERT INTO junctions (id, name, config_json, state_json, version, created_at, updated_at)
         VALUES (@id, @name, @config_json, @state_json, 0, @created_at, @created_at)`,
      ),
      updateState: db.prepare<{ id: string; state_json: string; updated_at: number; expected: number }>(
        `UPDATE junctions SET state_json = @state_json, updated_at = @updated_at, version = version + 1
         WHERE id = @id AND version = @expected`,
      ),
      queueRows: db.prepare<[string], QueueRow>(
        'SELECT * FROM queue_vehicles WHERE junction_id = ? ORDER BY arrival_order',
      ),
      deleteQueue: db.prepare<[string]>('DELETE FROM queue_vehicles WHERE junction_id = ?'),
      insertQueue: db.prepare<QueueRow & { junction_id: string }>(
        `INSERT INTO queue_vehicles (junction_id, vehicle_id, direction, vehicle_type, sequence_no, arrived_at, arrival_order, event_timestamp)
         VALUES (@junction_id, @vehicle_id, @direction, @vehicle_type, @sequence_no, @arrived_at, @arrival_order, @event_timestamp)`,
      ),
      seqRows: db.prepare<[string], SeqRow>('SELECT * FROM vehicle_seq WHERE junction_id = ? ORDER BY vehicle_id'),
      deleteSeq: db.prepare<[string]>('DELETE FROM vehicle_seq WHERE junction_id = ?'),
      insertSeq: db.prepare<SeqRow & { junction_id: string }>(
        `INSERT INTO vehicle_seq (junction_id, vehicle_id, last_seq, status, direction, updated_at)
         VALUES (@junction_id, @vehicle_id, @last_seq, @status, @direction, @updated_at)`,
      ),
      maxAuditSeq: db.prepare<[string], { seq: number }>(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM audit_log WHERE junction_id = ?',
      ),
      insertAudit: db.prepare<{
        junction_id: string;
        seq: number;
        ts: number;
        event_type: string;
        direction: string | null;
        mode: string;
        message: string;
        payload_json: string | null;
      }>(
        `INSERT INTO audit_log (junction_id, seq, ts, event_type, direction, mode, message, payload_json)
         VALUES (@junction_id, @seq, @ts, @event_type, @direction, @mode, @message, @payload_json)`,
      ),
      processedEvent: db.prepare<[string], ProcessedRow>('SELECT * FROM processed_events WHERE event_id = ?'),
      insertProcessedEvent: db.prepare<{
        id: string;
        junction_id: string;
        request_hash: string;
        outcome_json: string;
        processed_at: number;
      }>(
        `INSERT OR IGNORE INTO processed_events (event_id, junction_id, request_hash, outcome_json, processed_at)
         VALUES (@id, @junction_id, @request_hash, @outcome_json, @processed_at)`,
      ),
      processedCommand: db.prepare<[string, string], ProcessedRow>(
        'SELECT * FROM processed_commands WHERE junction_id = ? AND command_id = ?',
      ),
      insertProcessedCommand: db.prepare<{
        id: string;
        junction_id: string;
        request_hash: string;
        outcome_json: string;
        processed_at: number;
      }>(
        `INSERT OR IGNORE INTO processed_commands (junction_id, command_id, request_hash, outcome_json, processed_at)
         VALUES (@junction_id, @id, @request_hash, @outcome_json, @processed_at)`,
      ),
    };
  }

  /** Runs fn in one SQLite transaction (all or nothing). Nested calls become savepoints. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ---------------------------------------------------------------------------
  // Junctions
  // ---------------------------------------------------------------------------

  listJunctions(): JunctionRecord[] {
    return this.q.allJunctions.all().map((row) => this.hydrate(row));
  }

  getJunction(id: string): JunctionRecord | undefined {
    const row = this.q.junction.get(id);
    return row ? this.hydrate(row) : undefined;
  }

  /** Inserts a new junction at version 0. Throws (PK violation) if the id exists. */
  insertJunction(id: string, name: string, state: JunctionState, now: number): void {
    this.transaction(() => {
      this.q.insertJunction.run({
        id,
        name,
        config_json: JSON.stringify(state.config),
        state_json: JSON.stringify(coreOf(state)),
        created_at: now,
      });
      this.writeCollections(id, state);
    });
  }

  /**
   * Saves state only if the stored version is still `expectedVersion` (optimistic check).
   * Returns the new version. Throws VersionConflictError on a lost update.
   * Config is immutable after creation, so it is not rewritten.
   */
  saveState(state: JunctionState, expectedVersion: number): number {
    return this.transaction(() => {
      const r = this.q.updateState.run({
        id: state.junction_id,
        state_json: JSON.stringify(coreOf(state)),
        updated_at: state.updated_at,
        expected: expectedVersion,
      });
      if (r.changes !== 1) throw new VersionConflictError(state.junction_id, expectedVersion);
      this.writeCollections(state.junction_id, state);
      return expectedVersion + 1;
    });
  }

  private writeCollections(junction_id: string, state: JunctionState): void {
    // Replace-all is simple and, with queues of tens of vehicles, cheap inside one transaction.
    this.q.deleteQueue.run(junction_id);
    for (const queue of Object.values(state.queues)) {
      for (const v of queue) {
        this.q.insertQueue.run({
          junction_id,
          vehicle_id: v.vehicle_id,
          direction: v.direction,
          vehicle_type: v.vehicle_type,
          sequence_no: v.sequence_no,
          arrived_at: v.arrived_at,
          arrival_order: v.arrival_order,
          event_timestamp: v.event_timestamp,
        });
      }
    }
    this.q.deleteSeq.run(junction_id);
    for (const [vehicle_id, e] of Object.entries(state.vehicle_seq)) {
      this.q.insertSeq.run({
        junction_id,
        vehicle_id,
        last_seq: e.last_seq,
        status: e.status,
        direction: e.direction,
        updated_at: e.updated_at,
      });
    }
  }

  private hydrate(row: JunctionRow): JunctionRecord {
    const core = JSON.parse(row.state_json) as CoreState;
    const config = JSON.parse(row.config_json) as JunctionConfig;
    const queues: Record<Direction, QueuedVehicle[]> = { NORTH: [], SOUTH: [], EAST: [], WEST: [] };
    for (const q of this.q.queueRows.all(row.id)) {
      queues[q.direction].push({
        vehicle_id: q.vehicle_id,
        vehicle_type: q.vehicle_type,
        direction: q.direction,
        sequence_no: q.sequence_no,
        arrived_at: q.arrived_at,
        arrival_order: q.arrival_order,
        event_timestamp: q.event_timestamp,
      });
    }
    const vehicle_seq: Record<string, VehicleSeqEntry> = {};
    for (const s of this.q.seqRows.all(row.id)) {
      vehicle_seq[s.vehicle_id] = {
        last_seq: s.last_seq,
        status: s.status,
        direction: s.direction,
        updated_at: s.updated_at,
      };
    }
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      created_at: row.created_at,
      state: { ...core, config, queues, vehicle_seq },
    };
  }

  // ---------------------------------------------------------------------------
  // Audit log (append-only; UPDATE/DELETE are blocked by triggers)
  // ---------------------------------------------------------------------------

  appendAudit(junction_id: string, entries: readonly AuditEntry[]): StoredAudit[] {
    if (entries.length === 0) return [];
    return this.transaction(() => {
      let seq = this.q.maxAuditSeq.get(junction_id)?.seq ?? 0;
      return entries.map((e) => {
        seq += 1;
        const payload_json = e.data ? JSON.stringify(e.data) : null;
        const r = this.q.insertAudit.run({
          junction_id,
          seq,
          ts: e.ts,
          event_type: e.event_type,
          direction: e.direction,
          mode: e.mode,
          message: e.message,
          payload_json,
        });
        return {
          id: Number(r.lastInsertRowid),
          junction_id,
          seq,
          ts: e.ts,
          event_type: e.event_type,
          direction: e.direction,
          mode: e.mode,
          message: e.message,
          data: e.data ?? null,
        };
      });
    });
  }

  queryAudit(junction_id: string, f: AuditFilter = {}): StoredAudit[] {
    const where = ['junction_id = @junction_id'];
    const params: Record<string, string | number> = { junction_id };
    if (f.event_type) {
      where.push('event_type = @event_type');
      params.event_type = f.event_type;
    }
    if (f.direction) {
      where.push('direction = @direction');
      params.direction = f.direction;
    }
    if (f.mode) {
      where.push('mode = @mode');
      params.mode = f.mode;
    }
    if (f.from !== undefined) {
      where.push('ts >= @from');
      params.from = f.from;
    }
    if (f.to !== undefined) {
      where.push('ts <= @to');
      params.to = f.to;
    }
    const asc = f.order === 'asc';
    if (f.cursor !== undefined) {
      where.push(asc ? 'seq > @cursor' : 'seq < @cursor');
      params.cursor = f.cursor;
    }
    const limit = Math.min(Math.max(Math.trunc(f.limit ?? AUDIT_DEFAULT_LIMIT), 1), AUDIT_MAX_LIMIT);
    const sql = `SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY seq ${asc ? 'ASC' : 'DESC'} LIMIT ${limit}`;
    return this.db
      .prepare<Record<string, string | number>, AuditRow>(sql)
      .all(params)
      .map((r) => ({
        id: r.id,
        junction_id: r.junction_id,
        seq: r.seq,
        ts: r.ts,
        event_type: r.event_type,
        direction: r.direction,
        mode: r.mode,
        message: r.message,
        data: r.payload_json ? (JSON.parse(r.payload_json) as Record<string, unknown>) : null,
      }));
  }

  lastAuditSeq(junction_id: string): number {
    return this.q.maxAuditSeq.get(junction_id)?.seq ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Idempotency records
  // ---------------------------------------------------------------------------

  findProcessedEvent(event_id: string): ProcessedRecord | undefined {
    const row = this.q.processedEvent.get(event_id);
    return row ? toProcessed(row) : undefined;
  }

  /** Returns false if the event_id was already recorded (nothing written). */
  insertProcessedEvent(event_id: string, rec: ProcessedRecord): boolean {
    return this.q.insertProcessedEvent.run({ id: event_id, ...fromProcessed(rec) }).changes === 1;
  }

  findProcessedCommand(junction_id: string, command_id: string): ProcessedRecord | undefined {
    const row = this.q.processedCommand.get(junction_id, command_id);
    return row ? toProcessed(row) : undefined;
  }

  /** Returns false if the (junction, command_id) was already recorded (nothing written). */
  insertProcessedCommand(command_id: string, rec: ProcessedRecord): boolean {
    return this.q.insertProcessedCommand.run({ id: command_id, ...fromProcessed(rec) }).changes === 1;
  }
}

function coreOf(state: JunctionState): CoreState {
  const { config: _config, queues: _queues, vehicle_seq: _seq, ...core } = state;
  return core;
}

function toProcessed(row: ProcessedRow): ProcessedRecord {
  return {
    junction_id: row.junction_id,
    request_hash: row.request_hash,
    outcome: JSON.parse(row.outcome_json) as Outcome,
    processed_at: row.processed_at,
  };
}

function fromProcessed(rec: ProcessedRecord) {
  return {
    junction_id: rec.junction_id,
    request_hash: rec.request_hash,
    outcome_json: JSON.stringify(rec.outcome),
    processed_at: rec.processed_at,
  };
}
