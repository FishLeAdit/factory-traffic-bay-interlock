import type { ControllerCommand, SignalMap } from '../../domain/index.js';

/** What a signal controller (PLC) reports back about a command. */
export interface ControllerFeedback {
  result: 'ACK' | 'NACK' | 'OFFLINE';
  /** The command this feedback is about. Captured at send time, so a late reply is detectably stale. */
  command_id?: string | undefined;
  /** What the lamps actually show, if the controller reports it. Defaults to the commanded signals. */
  reported_signals?: SignalMap | undefined;
  reason?: string | undefined;
}

export type FeedbackHandler = (junctionId: string, feedback: ControllerFeedback) => void;

/**
 * Port to the physical signal controller. The app layer only ever calls `send()` AFTER the
 * command has been committed to the DB (write-ahead). Replies come back asynchronously through
 * the feedback handler, which routes them into the junction's actor mailbox — they never touch
 * state directly.
 */
export interface SignalController {
  /** Fire-and-forget. Must not throw for transport problems; a missing ACK is handled by the ack timeout. */
  send(junctionId: string, command: ControllerCommand): void;
  onFeedback(handler: FeedbackHandler): void;
  /** Cancel timers / close connections. */
  dispose(): void;
}
