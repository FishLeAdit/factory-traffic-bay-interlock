import type { Outcome } from '../domain/index.js';

/** REJECTED codes that mean "your request is invalid" rather than "not possible right now". */
const BAD_REQUEST_CODES = new Set(['UNKNOWN_PHASE', 'INVALID_DURATION', 'DIRECTION_NOT_SERVED']);

/**
 * Domain outcome -> HTTP status.
 *   APPLIED   202  accepted; signals change asynchronously (watch the stream / history)
 *   IGNORED   200  valid but no effect (duplicate, out-of-order, already AUTOMATIC, ...)
 *   REJECTED  400  invalid for this junction (unknown phase, bad duration, unserved direction)
 *             409  conflicts with the junction's current state (TRANSITION_IN_PROGRESS,
 *                  EMERGENCY_ACTIVE, JUNCTION_FAULT, SIGNALS_NOT_CONFIRMED_SAFE)
 */
export function httpStatusFor(outcome: Outcome): number {
  switch (outcome.status) {
    case 'APPLIED':
      return 202;
    case 'IGNORED':
      return 200;
    case 'REJECTED':
      return BAD_REQUEST_CODES.has(outcome.code) ? 400 : 409;
  }
}

/** Lower-case status word used in success bodies. */
export function statusWord(outcome: Outcome, duplicate: boolean): 'accepted' | 'duplicate' | 'ignored' | 'rejected' {
  if (duplicate && outcome.code === 'DUPLICATE_EVENT') return 'duplicate';
  return outcome.status === 'APPLIED' ? 'accepted' : outcome.status === 'IGNORED' ? 'ignored' : 'rejected';
}
