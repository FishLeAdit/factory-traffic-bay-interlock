import { describe, expect, it } from 'vitest';
import { buildConfig } from '../../src/domain/config.js';
import { DIRECTIONS } from '../../src/domain/types.js';
import { Sim } from './harness.js';

describe('Telemetry ingestion', () => {
  it('queues arrivals and removes cleared vehicles', () => {
    const sim = new Sim().settle();
    sim.arrive('t1', 'NORTH', 'TRUCK');
    sim.arrive('f1', 'NORTH', 'FORKLIFT');
    sim.arrive('e1', 'EAST', 'EMPLOYEE_VEHICLE');
    expect(sim.queueSize('NORTH')).toBe(2);
    expect(sim.queueSize('EAST')).toBe(1);

    expect(sim.clear('t1').outcome.code).toBe('CLEARED');
    expect(sim.queueSize('NORTH')).toBe(1);
  });

  it('a clearance on a confirmed RED approach is applied but audited as VEHICLE_CLEARED_ON_RED', () => {
    const sim = new Sim().settle(); // NS green, EW red (confirmed)
    expect(sim.state.actual_signals.EAST).toBe('RED');
    sim.arrive('r1', 'EAST', 'TRUCK');
    expect(sim.clear('r1', 'EAST').outcome.code).toBe('CLEARED');
    expect(sim.queueSize('EAST')).toBe(0);
    const entry = sim.audits.at(-1);
    expect(entry).toMatchObject({ event_type: 'VEHICLE_CLEARED_ON_RED', direction: 'EAST', data: { signal: 'RED' } });
  });

  it('a clearance on a confirmed GREEN approach is a normal VEHICLE_CLEARED that records the signal', () => {
    const sim = new Sim().settle();
    expect(sim.state.actual_signals.NORTH).toBe('GREEN');
    sim.arrive('g1', 'NORTH', 'TRUCK');
    sim.clear('g1', 'NORTH');
    expect(sim.audits.at(-1)).toMatchObject({ event_type: 'VEHICLE_CLEARED', data: { signal: 'GREEN' } });
  });

  it('replaying the same event is a no-op', () => {
    const sim = new Sim().settle();
    const event = {
      event_id: 'dup-1',
      event_type: 'VEHICLE_ARRIVED' as const,
      vehicle_id: 'v1',
      vehicle_type: 'TRUCK' as const,
      direction: 'NORTH' as const,
      sequence_no: 1,
      timestamp: new Date().toISOString(),
    };
    expect(sim.send({ type: 'TELEMETRY', event }).outcome.status).toBe('APPLIED');
    const r = sim.send({ type: 'TELEMETRY', event });
    expect(r.outcome).toMatchObject({ status: 'IGNORED', code: 'OUT_OF_ORDER' });
    expect(sim.queueSize('NORTH')).toBe(1);
  });

  it('ignores out-of-order events (older sequence_no for the same vehicle)', () => {
    const sim = new Sim().settle();
    sim.arrive('v1', 'NORTH', 'TRUCK', 5);
    sim.clear('v1', 'NORTH', 6);
    // A delayed ARRIVED (seq 5 again / seq 4) must not resurrect the vehicle.
    expect(sim.arrive('v1', 'NORTH', 'TRUCK', 4).outcome.code).toBe('OUT_OF_ORDER');
    expect(sim.queueSize('NORTH')).toBe(0);
    expect(sim.auditTypes()).toContain('TELEMETRY_OUT_OF_ORDER_IGNORED');
  });

  it('CLEARED before ARRIVED never drives the queue negative, and the late ARRIVED is ignored', () => {
    const sim = new Sim().settle();
    expect(sim.clear('v9', 'EAST', 2).outcome.code).toBe('CLEAR_WITHOUT_ARRIVAL');
    expect(sim.queueSize('EAST')).toBe(0);
    expect(sim.arrive('v9', 'EAST', 'FORKLIFT', 1).outcome.code).toBe('OUT_OF_ORDER');
    expect(sim.queueSize('EAST')).toBe(0);
  });

  it('a vehicle can come back later with a newer sequence_no', () => {
    const sim = new Sim().settle();
    sim.arrive('v1', 'NORTH', 'TRUCK', 1);
    sim.clear('v1', 'NORTH', 2);
    expect(sim.arrive('v1', 'WEST', 'TRUCK', 3).outcome.code).toBe('QUEUED');
    expect(sim.queueSize('WEST')).toBe(1);
  });

  it('ignores a second ARRIVED for a vehicle already queued', () => {
    const sim = new Sim().settle();
    sim.arrive('v1', 'NORTH', 'TRUCK', 1);
    expect(sim.arrive('v1', 'NORTH', 'TRUCK', 2).outcome.code).toBe('ALREADY_QUEUED');
    expect(sim.queueSize('NORTH')).toBe(1);
  });

  it('rejects directions that no phase serves (e.g. a T-junction config)', () => {
    const phases = [
      { id: 'N', directions: ['NORTH' as const] },
      { id: 'E', directions: ['EAST' as const] },
    ];
    expect(buildConfig({ phases }).ok).toBe(true);
    const sim = new Sim({ config: { phases } }).settle();
    expect(sim.arrive('v1', 'SOUTH').outcome).toMatchObject({ status: 'REJECTED', code: 'DIRECTION_NOT_SERVED' });
  });

  it('queues never go negative and match PRESENT vehicles under shuffled event streams', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const sim = new Sim().settle();
    for (let i = 0; i < 2000; i++) {
      const id = `v${Math.floor(rand() * 20)}`;
      const seq = Math.floor(rand() * 50);
      const dir = DIRECTIONS[Math.floor(rand() * 4)]!;
      if (rand() < 0.5) sim.arrive(id, dir, 'FORKLIFT', seq);
      else sim.clear(id, dir, seq);

      const total = DIRECTIONS.reduce((n, d) => n + sim.queueSize(d), 0);
      const present = Object.values(sim.state.vehicle_seq).filter((v) => v.status === 'PRESENT').length;
      expect(total).toBe(present);
      for (const d of DIRECTIONS) expect(sim.queueSize(d)).toBeGreaterThanOrEqual(0);
    }
  });

  it('prunes old tombstones', () => {
    const sim = new Sim().settle();
    sim.clear('ghost', 'NORTH', 1);
    expect(sim.state.vehicle_seq['ghost']).toBeDefined();
    sim.tick(11 * 60_000, 5_000);
    expect(sim.state.vehicle_seq['ghost']).toBeUndefined();
  });
});
