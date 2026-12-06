import { describe, expect, it } from 'vitest';
import { Sim } from './harness.js';

describe('Manual override', () => {
  it('switches to the requested phase through the clearance sequence and holds it', () => {
    const sim = new Sim().settle();
    expect(sim.manual('EW', 'alice')).toMatchObject({ status: 'APPLIED', code: 'MANUAL_GREEN_ACCEPTED' });
    expect(sim.state.mode).toBe('MANUAL');

    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    expect(sim.commandLog().slice(-3)).toEqual(['NS YELLOW', 'ALL_RED', 'EW GREEN']);

    sim.arrive('t1', 'NORTH', 'TRUCK');
    sim.arrive('t2', 'SOUTH', 'TRUCK');
    sim.tick(90_000); // past max_green with heavy NS demand: manual still holds
    expect(sim.state.active_phase).toBe('EW');
  });

  it('rejects a conflicting request while a transition is in progress (409 semantics)', () => {
    const sim = new Sim().settle();
    sim.manual('EW', 'alice');
    expect(sim.state.stage).toBe('YELLOW');
    expect(sim.manual('NS', 'bob')).toMatchObject({ status: 'REJECTED', code: 'TRANSITION_IN_PROGRESS' });
    expect(sim.state.manual?.operator_id).toBe('alice');
  });

  it('once stable, a newer request replaces the old one (last writer wins, audited)', () => {
    const sim = new Sim().settle();
    sim.manual('EW', 'alice');
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    expect(sim.manual('NS', 'bob').status).toBe('APPLIED');
    expect(sim.state.manual?.operator_id).toBe('bob');
    const replaced = sim.audits.find((a) => a.event_type === 'MANUAL_OVERRIDE_REPLACED');
    expect(replaced?.message).toMatch(/bob replaced alice/);
    sim.tickUntil((s) => s.active_phase === 'NS' && s.stage === 'GREEN');
  });

  it('expires and returns to AUTOMATIC', () => {
    const sim = new Sim().settle();
    sim.manual('EW', 'alice', 30);
    sim.tick(29_000);
    expect(sim.state.mode).toBe('MANUAL');
    sim.tick(1_250);
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.state.manual).toBeNull();
    expect(sim.auditTypes()).toContain('MANUAL_EXPIRED');
  });

  it('validates phase and duration', () => {
    const sim = new Sim().settle();
    expect(sim.manual('XX').code).toBe('UNKNOWN_PHASE');
    expect(sim.manual('EW', 'alice', 301).code).toBe('INVALID_DURATION');
    expect(sim.manual('EW', 'alice', 0).code).toBe('INVALID_DURATION');
    expect(sim.auditTypes().filter((t) => t === 'COMMAND_REJECTED')).toHaveLength(3);
  });

  it('is rejected during EMERGENCY and during faults', () => {
    const sim = new Sim().settle();
    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    expect(sim.manual('NS').code).toBe('EMERGENCY_ACTIVE');

    const faulted = new Sim().settle();
    faulted.offline();
    expect(faulted.manual('EW').code).toBe('JUNCTION_FAULT');
  });

  it('RETURN_TO_AUTOMATIC ends the override; it is a no-op when already automatic', () => {
    const sim = new Sim().settle();
    expect(sim.returnToAuto()).toMatchObject({ status: 'IGNORED', code: 'ALREADY_AUTOMATIC' });
    sim.manual('EW', 'alice');
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    expect(sim.returnToAuto('alice').status).toBe('APPLIED');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('cannot override an emergency with RETURN_TO_AUTOMATIC', () => {
    const sim = new Sim().settle();
    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    expect(sim.returnToAuto().code).toBe('EMERGENCY_ACTIVE');
  });
});
