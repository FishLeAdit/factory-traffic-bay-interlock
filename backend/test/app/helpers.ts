import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineRegistry } from '../../src/app/engineRegistry.js';
import type { JunctionActor } from '../../src/app/junctionActor.js';
import type { ControllerCommand, Direction, Input, JunctionState, VehicleType } from '../../src/domain/index.js';
import type { ControllerFeedback, FeedbackHandler, SignalController } from '../../src/infra/controller/SignalController.js';
import { openDatabase, type Db } from '../../src/infra/db.js';
import { JunctionRepo } from '../../src/infra/repo.js';

export const T0 = 1_700_000_000_000;

export const silentLogger = { error: () => {}, warn: () => {}, info: () => {} };

/** Records every command; feedback is injected by the test. */
export class FakeController implements SignalController {
  readonly sent: { junctionId: string; command: ControllerCommand }[] = [];
  onSend: ((junctionId: string, command: ControllerCommand) => void) | null = null;
  private handler: FeedbackHandler | null = null;

  send(junctionId: string, command: ControllerCommand): void {
    this.sent.push({ junctionId, command });
    this.onSend?.(junctionId, command);
  }
  onFeedback(handler: FeedbackHandler): void {
    this.handler = handler;
  }
  feedback(junctionId: string, fb: ControllerFeedback): void {
    this.handler?.(junctionId, fb);
  }
  dispose(): void {}
}

export interface Engine {
  db: Db;
  repo: JunctionRepo;
  controller: FakeController;
  registry: EngineRegistry;
  clock: { now: number };
}

export function makeEngine(dbPath = ':memory:', now = T0): Engine {
  const db = openDatabase(dbPath);
  const repo = new JunctionRepo(db);
  const controller = new FakeController();
  const clock = { now };
  const registry = new EngineRegistry({ repo, controller, clock: () => clock.now, logger: silentLogger });
  return { db, repo, controller, registry, clock };
}

export async function bootEngine(dbPath?: string, now?: number): Promise<Engine> {
  const e = makeEngine(dbPath, now);
  await e.registry.boot();
  return e;
}

/** ACKs whatever is pending, like a healthy PLC replying instantly. */
export async function ackPending(actor: JunctionActor): Promise<void> {
  for (let i = 0; i < 10 && actor.state.pending_command; i++) {
    await actor.enqueue({ type: 'CONTROLLER_RESULT', result: 'ACK', command_id: actor.state.pending_command.command_id });
  }
}

/** Advances the fake clock in 250 ms TICKs (auto-ACKing unless told not to) until pred holds. */
export async function tickUntil(
  e: Engine,
  actor: JunctionActor,
  pred: (s: JunctionState) => boolean,
  opts: { maxMs?: number; autoAck?: boolean } = {},
): Promise<number> {
  const start = e.clock.now;
  const maxMs = opts.maxMs ?? 120_000;
  if (opts.autoAck !== false) await ackPending(actor);
  while (!pred(actor.state)) {
    if (e.clock.now - start > maxMs) throw new Error(`condition not reached within ${maxMs}ms`);
    e.clock.now += 250;
    await actor.enqueue({ type: 'TICK' });
    if (opts.autoAck !== false) await ackPending(actor);
  }
  return e.clock.now - start;
}

/** Fresh junction -> stable GREEN with nothing pending. */
export async function settle(e: Engine, actor: JunctionActor): Promise<void> {
  await tickUntil(e, actor, (s) => s.stage === 'GREEN' && s.pending_command === null);
}

let eventCounter = 0;
export function telemetry(
  vehicle_id: string,
  direction: Direction,
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED' = 'VEHICLE_ARRIVED',
  sequence_no = event_type === 'VEHICLE_ARRIVED' ? 1 : 2,
  vehicle_type: VehicleType = 'FORKLIFT',
  event_id = `evt-${++eventCounter}`,
): Extract<Input, { type: 'TELEMETRY' }> {
  return {
    type: 'TELEMETRY',
    event: {
      event_id,
      event_type,
      vehicle_id,
      vehicle_type,
      direction,
      sequence_no,
      timestamp: new Date(T0).toISOString(),
    },
  };
}

export function count(db: Db, sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { n: number }).n;
}

/** Unique temp DB path; returns a cleanup that removes the DB and its WAL/SHM files. */
export function tempDbPath(label: string): { path: string; cleanup: () => void } {
  const path = join(tmpdir(), `interlock-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  return {
    path,
    cleanup: () => {
      for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
    },
  };
}
