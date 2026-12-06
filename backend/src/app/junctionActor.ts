import { createHash } from 'node:crypto';
import {
  reduce,
  type AuditEntry,
  type ControllerCommand,
  type Input,
  type JunctionState,
  type Outcome,
  type TelemetryEvent,
} from '../domain/index.js';
import type { SignalController } from '../infra/controller/SignalController.js';
import { VersionConflictError, type JunctionRecord, type JunctionRepo, type ProcessedRecord, type StoredAudit } from '../infra/repo.js';

export type Clock = () => number;

export interface JunctionSnapshot {
  junction_id: string;
  name: string;
  version: number;
  /** Treat as read-only: the reducer never mutates a state object, and neither may callers. */
  state: JunctionState;
}

export interface ActorResult {
  outcome: Outcome;
  /** True when the input was a replay (same event_id / command_id) and was not re-applied. */
  duplicate: boolean;
  /** For duplicates: the outcome recorded the first time the input was processed. */
  original?: Outcome;
  snapshot: JunctionSnapshot;
}

export interface EnqueueOptions {
  /** Idempotency key for OPERATOR_COMMAND inputs. */
  command_id?: string | undefined;
}

/** Called after every committed change, with the audit rows that commit wrote. */
export type ActorListener = (snapshot: JunctionSnapshot, audits: readonly StoredAudit[]) => void;

export interface ActorDeps {
  repo: JunctionRepo;
  controller: SignalController;
  clock: Clock;
  logger?: Pick<Console, 'error' | 'warn'>;
}

/** Thrown inside the transaction when the dedup insert loses a race; rolls everything back. */
class DuplicateRace extends Error {}

/**
 * One actor per junction. Every mutation (telemetry, operator command, controller feedback,
 * tick, recovery) goes through `enqueue()`, a promise-chained FIFO mailbox: inputs run one at a
 * time, each to completion, in arrival order. That makes events milliseconds apart safe without
 * locks: there is no interleaving to race on.
 *
 * Per input (`process`):
 *   1. idempotency check (event_id / command_id) -> replay returns the original result
 *   2. reduce(state, input, now)                   pure, no I/O
 *   3. ONE SQLite transaction: dedup row + state (optimistic version check) + audit rows
 *   4. only after commit: send controller commands  (write-ahead: a crash after the send
 *      can never leave the DB unaware of what the lamps were told)
 *   5. publish the new snapshot to listeners (SSE)
 * If step 3 throws, in-memory state is left untouched and nothing is sent.
 */
export class JunctionActor {
  readonly id: string;
  readonly name: string;
  private current: JunctionState;
  private currentVersion: number;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<ActorListener>();
  private readonly log: Pick<Console, 'error' | 'warn'>;

  constructor(
    record: JunctionRecord,
    private readonly deps: ActorDeps,
  ) {
    this.id = record.id;
    this.name = record.name;
    this.current = record.state;
    this.currentVersion = record.version;
    this.log = deps.logger ?? console;
  }

  get state(): JunctionState {
    return this.current;
  }

  get version(): number {
    return this.currentVersion;
  }

  snapshot(): JunctionSnapshot {
    return { junction_id: this.id, name: this.name, version: this.currentVersion, state: this.current };
  }

  /** FIFO mailbox. Resolves with this input's result once it has been committed. */
  enqueue(input: Input, opts: EnqueueOptions = {}): Promise<ActorResult> {
    const run = this.tail.then(() => this.process(input, opts));
    // Keep the chain alive if this input fails; the failure is still reported to its caller.
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Resolves once everything enqueued so far has been processed. */
  async idle(): Promise<void> {
    await this.tail;
  }

  subscribe(listener: ActorListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Re-sends the current snapshot to listeners without changing anything (e.g. after the
   * controller simulator's mode changed, which is not junction state). Runs through the mailbox
   * so it is ordered after anything already queued.
   */
  republish(): Promise<void> {
    const run = this.tail.then(() => this.publish([]));
    this.tail = run.catch(() => undefined);
    return run;
  }

  // ---------------------------------------------------------------------------

  private process(input: Input, opts: EnqueueOptions): ActorResult {
    const { repo } = this.deps;
    const now = this.deps.clock();

    const event = input.type === 'TELEMETRY' ? input.event : null;
    const command_id = input.type === 'OPERATOR_COMMAND' ? opts.command_id : undefined;
    const requestHash = event ? hashOf(eventPayload(event)) : input.type === 'OPERATOR_COMMAND' ? hashOf(input.command) : '';

    if (event) {
      const prior = repo.findProcessedEvent(event.event_id);
      if (prior) return this.replayEvent(event, prior, requestHash, now);
    }
    if (command_id !== undefined) {
      const prior = repo.findProcessedCommand(this.id, command_id);
      if (prior) return this.replayCommand(command_id, prior, requestHash, now);
    }

    const result = reduce(this.current, input, now);
    const audits: AuditEntry[] = [];
    const commands: ControllerCommand[] = [];
    for (const e of result.effects) {
      if (e.type === 'AUDIT') audits.push(e.entry);
      else commands.push(e.command);
    }

    const needsDedupRow = event !== null || command_id !== undefined;
    if (!result.changed && audits.length === 0 && commands.length === 0 && !needsDedupRow) {
      return { outcome: result.outcome, duplicate: false, snapshot: this.snapshot() };
    }

    let committed: { version: number; stored: StoredAudit[] };
    try {
      committed = repo.transaction(() => {
        const record: ProcessedRecord = { junction_id: this.id, request_hash: requestHash, outcome: result.outcome, processed_at: now };
        if (event && !repo.insertProcessedEvent(event.event_id, record)) throw new DuplicateRace();
        if (command_id !== undefined && !repo.insertProcessedCommand(command_id, record)) throw new DuplicateRace();
        const version = result.changed ? repo.saveState(result.state, this.currentVersion) : this.currentVersion;
        const stored = repo.appendAudit(this.id, audits);
        return { version, stored };
      });
    } catch (err) {
      if (err instanceof DuplicateRace) {
        // Another junction's actor recorded the same event_id first (event_id is global).
        if (event) {
          const prior = repo.findProcessedEvent(event.event_id);
          if (prior) return this.replayEvent(event, prior, requestHash, now);
        }
        if (command_id !== undefined) {
          const prior = repo.findProcessedCommand(this.id, command_id);
          if (prior) return this.replayCommand(command_id, prior, requestHash, now);
        }
      }
      if (err instanceof VersionConflictError) this.reloadFromDb();
      throw err;
    }

    // Committed. Only now does the outside world hear about it.
    this.current = result.state;
    this.currentVersion = committed.version;
    for (const command of commands) this.sendToController(command);
    this.publish(committed.stored);
    return { outcome: result.outcome, duplicate: false, snapshot: this.snapshot() };
  }

  private replayEvent(event: TelemetryEvent, prior: ProcessedRecord, requestHash: string, now: number): ActorResult {
    const payload_matches = prior.request_hash === requestHash;
    this.appendOnly({
      ts: now,
      event_type: 'TELEMETRY_DUPLICATE_IGNORED',
      direction: event.direction,
      mode: this.current.mode,
      message: `Event ${event.event_id} already processed${payload_matches ? '' : ' (payload differs; first version kept)'}; ignored`,
      data: {
        event_id: event.event_id,
        vehicle_id: event.vehicle_id,
        payload_matches,
        original_junction_id: prior.junction_id,
        original_outcome: prior.outcome,
      },
    });
    return {
      outcome: { status: 'IGNORED', code: 'DUPLICATE_EVENT', message: `event ${event.event_id} was already processed` },
      duplicate: true,
      original: prior.outcome,
      snapshot: this.snapshot(),
    };
  }

  private replayCommand(command_id: string, prior: ProcessedRecord, requestHash: string, now: number): ActorResult {
    const payload_matches = prior.request_hash === requestHash;
    this.appendOnly({
      ts: now,
      event_type: 'COMMAND_DUPLICATE_IGNORED',
      direction: null,
      mode: this.current.mode,
      message: `Command ${command_id} already processed${payload_matches ? '' : ' (payload differs)'}; original result returned`,
      data: { command_id, payload_matches, original_outcome: prior.outcome },
    });
    return { outcome: prior.outcome, duplicate: true, original: prior.outcome, snapshot: this.snapshot() };
  }

  private appendOnly(entry: AuditEntry): void {
    const stored = this.deps.repo.transaction(() => this.deps.repo.appendAudit(this.id, [entry]));
    this.publish(stored);
  }

  private sendToController(command: ControllerCommand): void {
    try {
      this.deps.controller.send(this.id, command);
    } catch (err) {
      // The command is persisted as pending; if it never arrives the ack timeout drives DEGRADED.
      this.log.error(`[${this.id}] controller send failed for ${command.command_id}:`, err);
    }
  }

  private publish(audits: readonly StoredAudit[]): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap, audits);
      } catch (err) {
        this.log.error(`[${this.id}] listener failed:`, err);
      }
    }
  }

  private reloadFromDb(): void {
    const record = this.deps.repo.getJunction(this.id);
    if (!record) return;
    this.log.warn(`[${this.id}] version conflict: reloading from DB (v${this.currentVersion} -> v${record.version})`);
    this.current = record.state;
    this.currentVersion = record.version;
  }
}

/** The fields that define an event's content (event_id is the key, not the content). */
function eventPayload(e: TelemetryEvent): Record<string, unknown> {
  return {
    event_type: e.event_type,
    vehicle_id: e.vehicle_id,
    vehicle_type: e.vehicle_type,
    direction: e.direction,
    sequence_no: e.sequence_no,
    timestamp: e.timestamp,
  };
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
