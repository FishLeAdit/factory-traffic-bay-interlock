import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = Database.Database;

/**
 * Forward-only migrations. Index i takes the schema from user_version i to i+1.
 * Never edit a migration that has shipped; append a new one.
 *
 * Source of truth for a junction is split so each fact lives in exactly one place:
 *   junctions.state_json   core state (mode, stage, desired/actual, pending command, manual...)
 *   junctions.config_json  immutable config
 *   queue_vehicles         the per-direction queues (PK makes a vehicle queued at most once)
 *   vehicle_seq            per-vehicle last sequence_no + tombstones (out-of-order protection)
 */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE junctions (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    config_json TEXT NOT NULL,
    state_json  TEXT NOT NULL,
    version     INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE queue_vehicles (
    junction_id     TEXT NOT NULL REFERENCES junctions(id) ON DELETE CASCADE,
    vehicle_id      TEXT NOT NULL,
    direction       TEXT NOT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST')),
    vehicle_type    TEXT NOT NULL CHECK (vehicle_type IN ('EMERGENCY','TRUCK','FORKLIFT','EMPLOYEE_VEHICLE')),
    sequence_no     INTEGER NOT NULL,
    arrived_at      INTEGER NOT NULL,
    arrival_order   INTEGER NOT NULL,
    event_timestamp TEXT NOT NULL,
    PRIMARY KEY (junction_id, vehicle_id)
  ) STRICT;

  CREATE TABLE vehicle_seq (
    junction_id TEXT NOT NULL REFERENCES junctions(id) ON DELETE CASCADE,
    vehicle_id  TEXT NOT NULL,
    last_seq    INTEGER NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('PRESENT','CLEARED')),
    direction   TEXT NOT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST')),
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (junction_id, vehicle_id)
  ) STRICT;

  -- event_id is globally unique: a replay is a duplicate whichever junction it names.
  CREATE TABLE processed_events (
    event_id     TEXT PRIMARY KEY,
    junction_id  TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    outcome_json TEXT NOT NULL,
    processed_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE processed_commands (
    junction_id  TEXT NOT NULL,
    command_id   TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    outcome_json TEXT NOT NULL,
    processed_at INTEGER NOT NULL,
    PRIMARY KEY (junction_id, command_id)
  ) STRICT;

  -- seq is per junction, assigned inside the same transaction as the state change, so it is
  -- gap-free and gives the exact serial order the actor processed inputs in.
  CREATE TABLE audit_log (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    junction_id  TEXT NOT NULL REFERENCES junctions(id),
    seq          INTEGER NOT NULL,
    ts           INTEGER NOT NULL,
    event_type   TEXT NOT NULL,
    direction    TEXT,
    mode         TEXT NOT NULL,
    message      TEXT NOT NULL,
    payload_json TEXT,
    UNIQUE (junction_id, seq)
  ) STRICT;
  CREATE INDEX audit_log_by_type ON audit_log (junction_id, event_type, seq);
  CREATE INDEX audit_log_by_ts   ON audit_log (junction_id, ts);

  CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Opens (creating if needed) the database and brings the schema up to date. */
export function openDatabase(path: string): Db {
  const inMemory = path === ':memory:';
  if (!inMemory) mkdirSync(dirname(path), { recursive: true });

  const db = new Database(path);
  if (!inMemory) db.pragma('journal_mode = WAL');
  // FULL: a committed transaction survives power loss, not just a process crash.
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    const sql = MIGRATIONS[v]!;
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
