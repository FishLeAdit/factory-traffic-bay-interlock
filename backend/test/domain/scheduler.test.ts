import { describe, expect, it } from 'vitest';
import { decideSwitch, scorePhase } from '../../src/domain/scheduler.js';
import type { Direction, JunctionState, VehicleType } from '../../src/domain/types.js';
import { Sim } from './harness.js';

function withQueue(base: JunctionState, items: [Direction, VehicleType, number][]): JunctionState {
  const s = structuredClone(base);
  items.forEach(([direction, vehicle_type, arrived_at], i) => {
    s.queues[direction].push({
      vehicle_id: `v${i}`,
      vehicle_type,
      direction,
      sequence_no: 1,
      arrived_at,
      arrival_order: i + 1,
      event_timestamp: '',
    });
  });
  return s;
}

describe('Scoring formula', () => {
  const base = new Sim().settle().state;
  const now = 100_000;

  it('score = queue + Σpriority + 0.2 * max_wait_s', () => {
    // 2 trucks + 1 forklift on NS, oldest waiting 10 s
    const s = withQueue(base, [
      ['NORTH', 'TRUCK', now - 10_000],
      ['SOUTH', 'TRUCK', now - 5_000],
      ['NORTH', 'FORKLIFT', now - 1_000],
    ]);
    const score = scorePhase(s, 'NS', now);
    expect(score).toMatchObject({ queue: 3, priority_sum: 8, max_wait_s: 10, starving: false });
    expect(score.score).toBe(3 + 8 + 2);
  });

  it('adds the starvation bonus after 60 s', () => {
    const s = withQueue(base, [['EAST', 'EMPLOYEE_VEHICLE', now - 61_000]]);
    const score = scorePhase(s, 'EW', now);
    expect(score.starving).toBe(true);
    expect(score.score).toBeCloseTo(1 + 1 + 0.2 * 61 + 1000);
  });

  it('emergency vehicles add queue size but no priority weight (preemption handles them)', () => {
    const s = withQueue(base, [['EAST', 'EMERGENCY', now]]);
    expect(scorePhase(s, 'EW', now)).toMatchObject({ queue: 1, priority_sum: 0 });
  });
});

describe('Switch decision', () => {
  const base = new Sim().settle().state;
  const now = 100_000;

  it('never switches before min_green', () => {
    const s = withQueue(base, [['EAST', 'TRUCK', now - 30_000]]);
    expect(decideSwitch(s, 'NS', 9_999, now)).toMatchObject({ switch: false, reason: 'MIN_GREEN' });
  });

  it('rests on the current green when nobody waits elsewhere', () => {
    const s = withQueue(base, [['NORTH', 'TRUCK', now]]);
    expect(decideSwitch(s, 'NS', 90_000, now)).toMatchObject({ switch: false, reason: 'NO_DEMAND_ELSEWHERE' });
  });

  it('switches when the current phase is empty', () => {
    const s = withQueue(base, [['EAST', 'EMPLOYEE_VEHICLE', now]]);
    expect(decideSwitch(s, 'NS', 10_000, now)).toMatchObject({ switch: true, to: 'EW', reason: 'CURRENT_PHASE_EMPTY' });
  });

  it('holds while the current phase out-scores the challenger', () => {
    const s = withQueue(base, [
      ['NORTH', 'TRUCK', now - 2_000],
      ['NORTH', 'TRUCK', now - 2_000],
      ['EAST', 'EMPLOYEE_VEHICLE', now - 2_000],
    ]);
    expect(decideSwitch(s, 'NS', 15_000, now)).toMatchObject({ switch: false, reason: 'CURRENT_PHASE_SCORE_HOLDS' });
  });

  it('switches when the challenger beats current by the hysteresis ratio', () => {
    const s = withQueue(base, [
      ['NORTH', 'EMPLOYEE_VEHICLE', now - 1_000],
      ['EAST', 'TRUCK', now - 1_000],
      ['WEST', 'TRUCK', now - 1_000],
    ]);
    expect(decideSwitch(s, 'NS', 15_000, now)).toMatchObject({ switch: true, to: 'EW', reason: 'HIGHER_SCORE' });
  });

  it('starvation protection beats a heavier phase', () => {
    const s = withQueue(base, [
      ...Array.from({ length: 8 }, () => ['NORTH', 'TRUCK', now - 5_000] as [Direction, VehicleType, number]),
      ['EAST', 'EMPLOYEE_VEHICLE', now - 61_000],
    ]);
    expect(decideSwitch(s, 'NS', 15_000, now)).toMatchObject({ switch: true, to: 'EW', reason: 'HIGHER_SCORE' });
  });

  it('forces a switch at max_green even if current still out-scores', () => {
    const s = withQueue(base, [
      ['NORTH', 'TRUCK', now - 1_000],
      ['NORTH', 'TRUCK', now - 1_000],
      ['EAST', 'EMPLOYEE_VEHICLE', now - 1_000],
    ]);
    expect(decideSwitch(s, 'NS', 60_000, now)).toMatchObject({ switch: true, to: 'EW', reason: 'MAX_GREEN_EXCEEDED' });
  });

  it('breaks ties deterministically by phase order', () => {
    const sim = new Sim().settle(); // empty junction rests on NS, the first configured phase
    expect(sim.state.active_phase).toBe('NS');
  });
});

describe('Scheduling end-to-end', () => {
  it('logs the scores behind every automatic switch', () => {
    const sim = new Sim().settle();
    sim.arrive('t1', 'EAST', 'TRUCK');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    const decision = sim.audits.find((a) => a.event_type === 'PHASE_SWITCH_DECIDED');
    expect(decision?.data).toMatchObject({ from: 'NS', to: 'EW', reason: 'CURRENT_PHASE_EMPTY' });
    expect(decision?.data?.['scores']).toBeDefined();
  });
});
