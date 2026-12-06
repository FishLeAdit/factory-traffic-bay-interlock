import type { JunctionState, PhaseId, QueuedVehicle } from './types.js';

/**
 * Phase scoring (documented in README):
 *
 *   score(phase) = queue_weight      * queue_count
 *                + Σ priority(vehicle)                 TRUCK=3, FORKLIFT=2, EMPLOYEE_VEHICLE=1
 *                + wait_weight_per_s * max_wait_s
 *                + (max_wait_s > starvation_s ? starvation_bonus : 0)
 *
 * EMERGENCY vehicles count toward queue size but carry no priority weight here:
 * they are handled by preemption, not by scoring.
 */
export interface PhaseScore {
  phase: PhaseId;
  queue: number;
  priority_sum: number;
  max_wait_s: number;
  starving: boolean;
  score: number;
}

export function vehiclesInPhase(state: JunctionState, phase: PhaseId): QueuedVehicle[] {
  const ph = state.config.phases.find((p) => p.id === phase);
  if (!ph) return [];
  return ph.directions.flatMap((d) => state.queues[d]);
}

export function scorePhase(state: JunctionState, phase: PhaseId, now: number): PhaseScore {
  const w = state.config.scheduler;
  const vehicles = vehiclesInPhase(state, phase);
  const queue = vehicles.length;
  const priority_sum = vehicles.reduce(
    (sum, v) => sum + (v.vehicle_type === 'EMERGENCY' ? 0 : w.priority[v.vehicle_type]),
    0,
  );
  const max_wait_s = vehicles.reduce((m, v) => Math.max(m, (now - v.arrived_at) / 1000), 0);
  const starving = max_wait_s > w.starvation_s;
  const score =
    w.queue_weight * queue +
    priority_sum +
    w.wait_weight_per_s * max_wait_s +
    (starving ? w.starvation_bonus : 0);
  return { phase, queue, priority_sum, max_wait_s: round2(max_wait_s), starving, score: round2(score) };
}

export function scoreAll(state: JunctionState, now: number): PhaseScore[] {
  return state.config.phases.map((p) => scorePhase(state, p.id, now));
}

/** Highest score wins; ties broken by configured phase order, so the result is deterministic. */
export function bestPhase(scores: PhaseScore[], exclude?: PhaseId): PhaseScore | undefined {
  let best: PhaseScore | undefined;
  for (const s of scores) {
    if (s.phase === exclude) continue;
    if (!best || s.score > best.score) best = s;
  }
  return best;
}

export interface SwitchDecision {
  switch: boolean;
  to: PhaseId | null;
  reason: string;
  scores: PhaseScore[];
}

/**
 * AUTOMATIC mode decision while `current` is GREEN for `green_elapsed_ms`.
 * Rules, in order:
 *   1. Never before min_green.
 *   2. No demand elsewhere -> stay (rest on current green).
 *   3. Current phase empty -> switch.
 *   4. max_green exceeded -> switch.
 *   5. Challenger score > current score * switch_ratio -> switch.
 */
export function decideSwitch(
  state: JunctionState,
  current: PhaseId,
  green_elapsed_ms: number,
  now: number,
): SwitchDecision {
  const { min_green_ms, max_green_ms } = state.config.timings;
  const scores = scoreAll(state, now);
  const cur = scores.find((s) => s.phase === current);
  const challenger = bestPhase(
    scores.filter((s) => s.queue > 0),
    current,
  );
  const stay = (reason: string): SwitchDecision => ({ switch: false, to: null, reason, scores });
  const go = (reason: string): SwitchDecision => ({ switch: true, to: challenger!.phase, reason, scores });

  if (green_elapsed_ms < min_green_ms) return stay('MIN_GREEN');
  if (!challenger || !cur) return stay('NO_DEMAND_ELSEWHERE');
  if (cur.queue === 0) return go('CURRENT_PHASE_EMPTY');
  if (green_elapsed_ms >= max_green_ms) return go('MAX_GREEN_EXCEEDED');
  if (challenger.score > cur.score * state.config.scheduler.switch_ratio) return go('HIGHER_SCORE');
  return stay('CURRENT_PHASE_SCORE_HOLDS');
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
