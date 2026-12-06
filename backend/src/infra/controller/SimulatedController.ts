import type { ControllerCommand, SignalMap } from '../../domain/index.js';
import type { ControllerFeedback, FeedbackHandler, SignalController } from './SignalController.js';

export const SIM_CONTROLLER_MODES = ['AUTO_ACK', 'MANUAL', 'OFFLINE'] as const;
export type SimControllerMode = (typeof SIM_CONTROLLER_MODES)[number];

/**
 * Replies an operator can make the simulated controller send:
 *   ACK / NACK / OFFLINE / DELAYED_ACK  as named
 *   DIVERGE  ACK, but the lamps report a different (safe) state than commanded -> DEGRADED
 *   UNSAFE   ACK, but the lamps report conflicting greens (a broken controller) -> FAIL_SAFE
 */
export const SIM_RESPONSES = ['ACK', 'NACK', 'OFFLINE', 'DELAYED_ACK', 'DIVERGE', 'UNSAFE'] as const;
export type SimResponse = (typeof SIM_RESPONSES)[number];

export const DEFAULT_AUTO_ACK_DELAY_MS = 300;
export const DEFAULT_DELAYED_ACK_MS = 5000;

export class ControllerSimError extends Error {
  constructor(
    readonly code: 'CONTROLLER_OFFLINE' | 'CANNOT_DIVERGE',
    message: string,
  ) {
    super(message);
    this.name = 'ControllerSimError';
  }
}

export interface SimControllerStatus {
  mode: SimControllerMode;
  last_command: ControllerCommand | null;
}

/**
 * Stand-in for a per-junction PLC, with fault injection for demos and tests.
 *
 *   AUTO_ACK  acks every command after autoAckDelayMs (default 300 ms)
 *   MANUAL    never acks by itself; an operator answers via respond() (ACK / NACK / DELAYED_ACK)
 *   OFFLINE   never answers; entering OFFLINE reports OFFLINE once (lost heartbeat)
 *
 * Every reply carries the command_id captured when it was scheduled, so a reply that arrives
 * after a newer command has been sent is ignored by the domain as STALE_ACK.
 * Uses timers, which is fine here: this is infrastructure, not domain.
 */
export class SimulatedController implements SignalController {
  private handler: FeedbackHandler | null = null;
  private readonly modes = new Map<string, SimControllerMode>();
  private readonly lastSent = new Map<string, ControllerCommand>();
  /** The command before lastSent: what the lamps were showing, for DIVERGE on an ALL_RED command. */
  private readonly previousSent = new Map<string, ControllerCommand>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  readonly autoAckDelayMs: number;

  constructor(opts: { autoAckDelayMs?: number } = {}) {
    this.autoAckDelayMs = opts.autoAckDelayMs ?? DEFAULT_AUTO_ACK_DELAY_MS;
  }

  onFeedback(handler: FeedbackHandler): void {
    this.handler = handler;
  }

  send(junctionId: string, command: ControllerCommand): void {
    const before = this.lastSent.get(junctionId);
    if (before) this.previousSent.set(junctionId, before);
    this.lastSent.set(junctionId, command);
    if (this.mode(junctionId) === 'AUTO_ACK') {
      this.schedule(junctionId, { result: 'ACK', command_id: command.command_id }, this.autoAckDelayMs, () => this.mode(junctionId) === 'AUTO_ACK');
    }
  }

  mode(junctionId: string): SimControllerMode {
    return this.modes.get(junctionId) ?? 'AUTO_ACK';
  }

  status(junctionId: string): SimControllerStatus {
    return { mode: this.mode(junctionId), last_command: this.lastSent.get(junctionId) ?? null };
  }

  setMode(junctionId: string, mode: SimControllerMode): void {
    const previous = this.mode(junctionId);
    this.modes.set(junctionId, mode);
    if (mode === 'OFFLINE' && previous !== 'OFFLINE') {
      this.emit(junctionId, { result: 'OFFLINE', reason: 'Simulated controller went OFFLINE' });
    }
  }

  /**
   * Operator-driven reply (the controller simulation panel). Without a command_id it answers the
   * last command sent to that junction. An OFFLINE controller cannot answer.
   */
  respond(
    junctionId: string,
    req: { result: SimResponse; command_id?: string | undefined; delay_ms?: number | undefined },
  ): { command_id: string | null; delay_ms: number } {
    if (req.result === 'OFFLINE') {
      this.modes.set(junctionId, 'OFFLINE');
      this.emit(junctionId, { result: 'OFFLINE', reason: 'Controller reported OFFLINE' });
      return { command_id: null, delay_ms: 0 };
    }
    if (this.mode(junctionId) === 'OFFLINE') {
      throw new ControllerSimError('CONTROLLER_OFFLINE', 'controller is OFFLINE; set its mode to AUTO_ACK or MANUAL first');
    }
    const command_id = req.command_id ?? this.lastSent.get(junctionId)?.command_id;
    const delay_ms = req.result === 'DELAYED_ACK' ? (req.delay_ms ?? DEFAULT_DELAYED_ACK_MS) : (req.delay_ms ?? 0);
    const result = req.result === 'NACK' ? 'NACK' : 'ACK';
    const reported_signals = req.result === 'DIVERGE' || req.result === 'UNSAFE' ? this.faultySignals(junctionId, req.result) : undefined;
    this.schedule(
      junctionId,
      { result, command_id, ...(reported_signals ? { reported_signals } : {}) },
      delay_ms,
      () => this.mode(junctionId) !== 'OFFLINE',
    );
    return { command_id: command_id ?? null, delay_ms };
  }

  /**
   * What a misbehaving controller reports.
   *   UNSAFE:  every approach GREEN (conflicting greens).
   *   DIVERGE: a safe state that differs from the command. A command that shows any colour is
   *            reported as all RED (lamps failed to light); an ALL_RED command is reported as the
   *            previous command's signals (lamps stuck on the old state).
   */
  private faultySignals(junctionId: string, kind: 'DIVERGE' | 'UNSAFE'): SignalMap {
    if (kind === 'UNSAFE') return { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' };
    const commanded = this.lastSent.get(junctionId)?.signals;
    const allRed: SignalMap = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' };
    if (commanded && Object.values(commanded).some((s) => s !== 'RED')) return allRed;
    const previous = this.previousSent.get(junctionId)?.signals;
    if (previous && Object.values(previous).some((s) => s !== 'RED')) return { ...previous };
    throw new ControllerSimError('CANNOT_DIVERGE', 'no differing state to report: the last two commands were both ALL_RED');
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.handler = null;
  }

  private schedule(junctionId: string, feedback: ControllerFeedback, delayMs: number, stillValid: () => boolean): void {
    if (delayMs <= 0) {
      this.emit(junctionId, feedback);
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (stillValid()) this.emit(junctionId, feedback);
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private emit(junctionId: string, feedback: ControllerFeedback): void {
    this.handler?.(junctionId, feedback);
  }
}
