import { buildConfig, type ConfigOverrides } from '../../src/domain/config.js';
import { createJunctionState, reduce } from '../../src/domain/reducer.js';
import type {
  AuditEntry,
  AuditEventType,
  ControllerCommand,
  Direction,
  Input,
  JunctionState,
  Outcome,
  ReduceResult,
  SignalMap,
  VehicleType,
} from '../../src/domain/types.js';

export const T0 = 1_000_000;

/**
 * Test driver around the pure reducer. Keeps a virtual clock, records every controller
 * command / audit entry, and (by default) ACKs commands immediately like a healthy PLC.
 */
export class Sim {
  state: JunctionState;
  now: number;
  autoAck: boolean;
  readonly commands: ControllerCommand[] = [];
  readonly audits: AuditEntry[] = [];
  /** command_id -> time the ACK was applied. */
  readonly ackedAt = new Map<string, number>();
  private eventSeq = 0;
  private vehicleSeq = new Map<string, number>();

  constructor(opts: { config?: ConfigOverrides; autoAck?: boolean; now?: number; junctionId?: string } = {}) {
    const built = buildConfig(opts.config);
    if (!built.ok) throw new Error(built.errors.join(', '));
    this.now = opts.now ?? T0;
    this.autoAck = opts.autoAck ?? true;
    this.state = createJunctionState(opts.junctionId ?? 'J1', built.config, this.now);
    this.send({ type: 'RECOVER', reason: 'CREATED' });
  }

  send(input: Input): ReduceResult {
    const r = this.apply(input);
    if (this.autoAck) {
      let guard = 0;
      while (this.state.pending_command && guard++ < 10) this.apply({ type: 'CONTROLLER_RESULT', result: 'ACK' });
    }
    return r;
  }

  private apply(input: Input): ReduceResult {
    const pendingBefore = this.state.pending_command?.command_id;
    const r = reduce(this.state, input, this.now);
    this.state = r.state;
    if (input.type === 'CONTROLLER_RESULT' && input.result === 'ACK' && r.outcome.code === 'ACKNOWLEDGED' && pendingBefore) {
      this.ackedAt.set(pendingBefore, this.now);
    }
    for (const e of r.effects) {
      if (e.type === 'SEND_CONTROLLER_COMMAND') this.commands.push(e.command);
      else this.audits.push(e.entry);
    }
    return r;
  }

  /** Advance the virtual clock in TICK steps (default 250 ms, same as the runtime). */
  tick(ms: number, step = 250): void {
    const end = this.now + ms;
    while (this.now < end) {
      this.now = Math.min(this.now + step, end);
      this.send({ type: 'TICK' });
    }
  }

  /** Tick until predicate holds; returns elapsed ms. Throws if it never does. */
  tickUntil(pred: (s: JunctionState) => boolean, maxMs = 120_000, step = 250): number {
    const start = this.now;
    while (!pred(this.state)) {
      if (this.now - start > maxMs) throw new Error(`condition not reached within ${maxMs}ms`);
      this.now += step;
      this.send({ type: 'TICK' });
    }
    return this.now - start;
  }

  /** From a fresh junction: ALL_RED confirmed + 2 s -> first GREEN. */
  settle(): this {
    this.tickUntil((s) => s.stage === 'GREEN' && s.pending_command === null);
    return this;
  }

  event(
    event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED',
    vehicle_id: string,
    direction: Direction,
    vehicle_type: VehicleType = 'FORKLIFT',
    sequence_no?: number,
  ): ReduceResult {
    const seq = sequence_no ?? (this.vehicleSeq.get(vehicle_id) ?? 0) + 1;
    this.vehicleSeq.set(vehicle_id, Math.max(seq, this.vehicleSeq.get(vehicle_id) ?? 0));
    return this.send({
      type: 'TELEMETRY',
      event: {
        event_id: `e${++this.eventSeq}`,
        event_type,
        vehicle_id,
        vehicle_type,
        direction,
        sequence_no: seq,
        timestamp: new Date(this.now).toISOString(),
      },
    });
  }

  arrive(vehicle_id: string, direction: Direction, type: VehicleType = 'FORKLIFT', seq?: number): ReduceResult {
    return this.event('VEHICLE_ARRIVED', vehicle_id, direction, type, seq);
  }

  clear(vehicle_id: string, direction: Direction = 'NORTH', seq?: number): ReduceResult {
    return this.event('VEHICLE_CLEARED', vehicle_id, direction, 'FORKLIFT', seq);
  }

  manual(phase: string, operator_id = 'op1', duration_s?: number): Outcome {
    return this.send({
      type: 'OPERATOR_COMMAND',
      command: { type: 'MANUAL_GREEN_REQUEST', phase, operator_id, ...(duration_s !== undefined ? { duration_s } : {}) },
    }).outcome;
  }

  returnToAuto(operator_id = 'op1'): Outcome {
    return this.send({ type: 'OPERATOR_COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operator_id } }).outcome;
  }

  ack(command_id?: string, reported_signals?: SignalMap): Outcome {
    return this.send({
      type: 'CONTROLLER_RESULT',
      result: 'ACK',
      ...(command_id ? { command_id } : {}),
      ...(reported_signals ? { reported_signals } : {}),
    }).outcome;
  }

  nack(): Outcome {
    return this.send({ type: 'CONTROLLER_RESULT', result: 'NACK' }).outcome;
  }

  offline(): Outcome {
    return this.send({ type: 'CONTROLLER_RESULT', result: 'OFFLINE' }).outcome;
  }

  queueSize(d: Direction): number {
    return this.state.queues[d].length;
  }

  auditTypes(): AuditEventType[] {
    return this.audits.map((a) => a.event_type);
  }

  lastCommand(): ControllerCommand {
    const c = this.commands.at(-1);
    if (!c) throw new Error('no commands');
    return c;
  }

  /** Commands as short strings, e.g. "NS GREEN", "ALL_RED", "EW YELLOW". */
  commandLog(): string[] {
    return this.commands.map(describe);
  }
}

export function describe(c: ControllerCommand): string {
  const s = c.signals;
  if (s.NORTH === 'RED' && s.SOUTH === 'RED' && s.EAST === 'RED' && s.WEST === 'RED') return 'ALL_RED';
  if (s.NORTH !== 'RED') return `NS ${s.NORTH}`;
  return `EW ${s.EAST}`;
}
