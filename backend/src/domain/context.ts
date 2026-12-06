import type { AuditEventType, Direction, Effect, JunctionState, Outcome, OutcomeStatus } from './types.js';

/**
 * Working context for a single reduce() call.
 * `s` is a private deep copy of the input state, so mutating it keeps reduce() pure
 * from the caller's point of view (the caller's state object is never touched).
 */
export class ReduceContext {
  readonly effects: Effect[] = [];

  constructor(
    readonly s: JunctionState,
    readonly now: number,
  ) {}

  audit(
    event_type: AuditEventType,
    message: string,
    opts: { direction?: Direction | null; data?: Record<string, unknown> } = {},
  ): void {
    this.effects.push({
      type: 'AUDIT',
      entry: {
        ts: this.now,
        event_type,
        direction: opts.direction ?? null,
        mode: this.s.mode,
        message,
        ...(opts.data ? { data: opts.data } : {}),
      },
    });
  }
}

export function outcome(status: OutcomeStatus, code: string, message: string): Outcome {
  return { status, code, message };
}
