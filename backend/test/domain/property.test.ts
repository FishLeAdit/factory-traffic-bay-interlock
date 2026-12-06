import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/domain/config.js';
import { checkSafeSignals } from '../../src/domain/invariants.js';
import { isAllRed } from '../../src/domain/signals.js';
import { DIRECTIONS, type ControllerCommand, type VehicleType } from '../../src/domain/types.js';
import { Sim } from './harness.js';

/** Small seeded PRNG so failures are reproducible. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES: VehicleType[] = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];
const SEEDS = 20;
const STEPS = 1000;

describe('Safety properties under random input streams', () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: never unsafe, never skips clearance`, () => {
      const rnd = mulberry32(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const sim = new Sim({ autoAck: false });
      const vehicleSeq = new Map<string, number>();

      for (let step = 0; step < STEPS; step++) {
        const r = rnd();
        const id = `v${Math.floor(rnd() * 15)}`;
        // Mostly-increasing per-vehicle sequence numbers with occasional stale ones.
        const last = vehicleSeq.get(id) ?? 0;
        const seq = rnd() < 0.1 ? Math.max(0, last - 1) : last + 1;
        vehicleSeq.set(id, Math.max(last, seq));

        if (r < 0.3) {
          sim.now += 50 + Math.floor(rnd() * 3000);
          sim.send({ type: 'TICK' });
        } else if (r < 0.45) {
          const type = rnd() < 0.08 ? 'EMERGENCY' : pick(TYPES.slice(0, 3));
          sim.arrive(id, pick(DIRECTIONS), type, seq);
        } else if (r < 0.58) {
          sim.clear(id, pick(DIRECTIONS), seq);
        } else if (r < 0.8) {
          sim.ack();
        } else if (r < 0.82) {
          sim.nack();
        } else if (r < 0.825) {
          sim.offline();
        } else if (r < 0.9) {
          sim.manual(pick(['NS', 'EW']), pick(['alice', 'bob']), 10 + Math.floor(rnd() * 100));
        } else {
          sim.returnToAuto(pick(['alice', 'bob']));
        }

        const s = sim.state;
        expect(checkSafeSignals(s.desired_signals, s.config), `desired @ step ${step}`).toEqual([]);
        expect(checkSafeSignals(s.actual_signals, s.config), `actual @ step ${step}`).toEqual([]);
        const queued = DIRECTIONS.reduce((n, d) => n + s.queues[d].length, 0);
        const present = Object.values(s.vehicle_seq).filter((v) => v.status === 'PRESENT').length;
        expect(queued).toBe(present);
      }

      // Coverage guard: the random walk must actually exercise phase changes and faults.
      const greens = sim.commands.filter((c) => c.kind === 'NORMAL' && DIRECTIONS.some((d) => c.signals[d] === 'GREEN'));
      expect(greens.length, 'too few GREEN phases reached').toBeGreaterThan(5);
      expect(sim.auditTypes()).toContain('ENTERED_DEGRADED');

      // The engine logic itself must never even ATTEMPT an illegal command.
      expect(sim.auditTypes()).not.toContain('INVARIANT_VIOLATION_BLOCKED');
      checkCommandStream(sim.commands, sim.ackedAt);
    });
  }
});

/**
 * Checks the full controller command stream:
 *  - every command is safe;
 *  - FAIL_SAFE / RECOVERY commands are ALL_RED;
 *  - a GREEN is only ever introduced right after a confirmed ALL_RED held >= 2 s;
 *  - a NORMAL YELLOW -> ALL_RED step only happens after a confirmed YELLOW held >= 5 s;
 *  - a NORMAL YELLOW always follows a GREEN of the same phase.
 */
function checkCommandStream(commands: ControllerCommand[], ackedAt: Map<string, number>) {
  for (let i = 0; i < commands.length; i++) {
    const c = commands[i]!;
    const p = commands[i - 1];
    const ctx = `command #${i} ${c.command_id}`;
    expect(checkSafeSignals(c.signals, DEFAULT_CONFIG), ctx).toEqual([]);
    if (c.kind !== 'NORMAL') {
      expect(isAllRed(c.signals), ctx).toBe(true);
      continue;
    }
    if (!p) continue;

    const introducesGreen = DIRECTIONS.some((d) => c.signals[d] === 'GREEN' && p.signals[d] !== 'GREEN');
    if (introducesGreen) {
      expect(isAllRed(p.signals), `${ctx}: green not preceded by ALL_RED`).toBe(true);
      const ack = ackedAt.get(p.command_id);
      expect(ack, `${ctx}: previous ALL_RED was never confirmed`).toBeDefined();
      expect(c.sent_at - ack!, `${ctx}: ALL_RED held too short`).toBeGreaterThanOrEqual(2000);
    }

    const endsYellow = DIRECTIONS.some((d) => p.signals[d] === 'YELLOW' && c.signals[d] === 'RED');
    if (endsYellow) {
      const ack = ackedAt.get(p.command_id);
      expect(ack, `${ctx}: YELLOW was never confirmed`).toBeDefined();
      expect(c.sent_at - ack!, `${ctx}: YELLOW held too short`).toBeGreaterThanOrEqual(5000);
    }

    if (DIRECTIONS.some((d) => c.signals[d] === 'YELLOW')) {
      expect(
        DIRECTIONS.every((d) => (c.signals[d] === 'YELLOW') === (p.signals[d] === 'GREEN')),
        `${ctx}: YELLOW must follow GREEN of the same phase`,
      ).toBe(true);
    }

    const greenToRed = DIRECTIONS.some((d) => p.signals[d] === 'GREEN' && c.signals[d] === 'RED');
    expect(greenToRed, `${ctx}: NORMAL GREEN -> RED skips YELLOW`).toBe(false);
  }
}
