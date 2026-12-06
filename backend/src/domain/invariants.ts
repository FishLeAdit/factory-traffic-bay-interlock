import { isAllRed } from './signals.js';
import { DIRECTIONS, type ActualSignalMap, type JunctionConfig, type JunctionState, type SignalMap } from './types.js';

/**
 * Invariant 1 — No conflicting greens.
 * Phases conflict pairwise, so at most one phase may show anything other than RED
 * (a YELLOW on one axis next to a GREEN on the other is just as dangerous).
 * Directions not served by any phase must stay RED.
 * UNKNOWN is not counted as active (it is "not confirmed", handled by fail-safe logic).
 */
export function checkSafeSignals(signals: ActualSignalMap, config: JunctionConfig): string[] {
  const violations: string[] = [];
  const isActive = (s: string) => s === 'GREEN' || s === 'YELLOW';

  const activePhases = config.phases.filter((p) => p.directions.some((d) => isActive(signals[d])));
  const greenPhases = config.phases.filter((p) => p.directions.some((d) => signals[d] === 'GREEN'));
  if (greenPhases.length > 1) {
    violations.push(`CONFLICTING_GREENS: ${greenPhases.map((p) => p.id).join(' + ')}`);
  } else if (activePhases.length > 1) {
    violations.push(`CONFLICTING_PHASES_ACTIVE: ${activePhases.map((p) => p.id).join(' + ')}`);
  }

  const served = new Set(config.phases.flatMap((p) => p.directions));
  for (const d of DIRECTIONS) {
    if (!served.has(d) && isActive(signals[d])) violations.push(`UNSERVED_DIRECTION_ACTIVE: ${d}`);
  }
  return violations;
}

export function assertSafeSignals(signals: ActualSignalMap, config: JunctionConfig): void {
  const v = checkSafeSignals(signals, config);
  if (v.length) throw new Error(`Safety invariant violated: ${v.join('; ')}`);
}

/**
 * Invariant 2 — Mandatory clearance sequence for every NORMAL command:
 *   GREEN -> YELLOW (>= yellow_ms, confirmed) -> ALL_RED (>= all_red_ms, confirmed) -> GREEN.
 * Checked against the current desired signals and the confirmed stage timer.
 * FAIL_SAFE / RECOVERY commands (always ALL_RED) are exempt: dropping to all-red can never
 * create a conflict, and that is what a hardware conflict monitor does.
 */
export function checkLegalTransition(state: JunctionState, next: SignalMap, now: number): string[] {
  const violations: string[] = [];
  const prev = state.desired_signals;
  const { yellow_ms, all_red_ms } = state.config.timings;

  if (state.pending_command) violations.push('COMMAND_WHILE_AWAITING_ACK');

  for (const d of DIRECTIONS) {
    const from = prev[d];
    const to = next[d];
    if (from === to) continue;
    if (from === 'GREEN' && to !== 'YELLOW') violations.push(`${d}: GREEN -> ${to} skips YELLOW`);
    if (from === 'YELLOW' && to !== 'RED') violations.push(`${d}: YELLOW -> ${to} is not allowed`);
    if (from === 'RED' && to === 'YELLOW') violations.push(`${d}: RED -> YELLOW is not allowed`);
  }

  const elapsed = state.stage_started_at === null ? -1 : now - state.stage_started_at;
  const nextHasGreen = DIRECTIONS.some((d) => next[d] === 'GREEN' && prev[d] !== 'GREEN');
  if (nextHasGreen) {
    if (!isAllRed(prev) || state.stage !== 'ALL_RED') {
      violations.push('GREEN_WITHOUT_ALL_RED_CLEARANCE');
    } else if (elapsed < all_red_ms) {
      violations.push(`ALL_RED_TOO_SHORT: ${elapsed}ms < ${all_red_ms}ms`);
    }
  }

  const endsYellow = DIRECTIONS.some((d) => prev[d] === 'YELLOW' && next[d] === 'RED');
  if (endsYellow && (state.stage !== 'YELLOW' || elapsed < yellow_ms)) {
    violations.push(`YELLOW_TOO_SHORT: ${elapsed}ms < ${yellow_ms}ms`);
  }
  return violations;
}
