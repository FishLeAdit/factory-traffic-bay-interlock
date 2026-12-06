import { describe, expect, it } from 'vitest';
import { Sim } from './harness.js';

describe('Emergency preemption', () => {
  it('preempts the other phase immediately (ignoring min_green) but keeps the full clearance', () => {
    const sim = new Sim().settle(); // NS just went GREEN: min_green has NOT elapsed
    const start = sim.now;
    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.stage).toBe('YELLOW'); // same reduce call, no waiting for min_green

    sim.tickUntil((s) => s.stage === 'GREEN' && s.active_phase === 'EW');
    expect(sim.now - start).toBeGreaterThanOrEqual(7_000); // 5 s yellow + 2 s all-red
    expect(sim.commandLog().slice(-3)).toEqual(['NS YELLOW', 'ALL_RED', 'EW GREEN']);
    expect(sim.auditTypes()).toContain('EMERGENCY_PREEMPTION_STARTED');
  });

  it('holds the green when the emergency is already on the green phase', () => {
    const sim = new Sim().settle();
    sim.arrive('f1', 'EAST', 'TRUCK');
    sim.arrive('amb1', 'NORTH', 'EMERGENCY');
    sim.tick(90_000); // way past max_green with demand on EW
    expect(sim.state.active_phase).toBe('NS');
    expect(sim.state.stage).toBe('GREEN');
  });

  it('returns to AUTOMATIC when the last emergency clears', () => {
    const sim = new Sim().settle();
    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    sim.clear('amb1', 'EAST');
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.auditTypes()).toContain('EMERGENCY_ENDED');
  });

  it('retargets mid-clearance without skipping YELLOW/ALL_RED', () => {
    const sim = new Sim().settle();
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW'); // NS -> EW clearance in progress
    sim.arrive('amb1', 'SOUTH', 'EMERGENCY'); // now we need NS again
    expect(sim.state.next_phase).toBe('NS');

    sim.tickUntil((s) => s.stage === 'GREEN');
    expect(sim.state.active_phase).toBe('NS');
    expect(sim.commandLog().slice(-3)).toEqual(['NS YELLOW', 'ALL_RED', 'NS GREEN']);
    expect(sim.auditTypes()).toContain('EMERGENCY_RETARGETED');
  });

  it('serves conflicting emergencies FIFO', () => {
    const sim = new Sim().settle();
    sim.arrive('amb-east', 'EAST', 'EMERGENCY');
    sim.arrive('amb-north', 'NORTH', 'EMERGENCY'); // arrives second, must wait
    expect(sim.auditTypes()).toContain('EMERGENCY_QUEUED');

    sim.tickUntil((s) => s.stage === 'GREEN' && s.active_phase === 'EW');
    sim.tick(30_000);
    expect(sim.state.active_phase).toBe('EW'); // still serving the first one

    sim.clear('amb-east', 'EAST');
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.tickUntil((s) => s.stage === 'GREEN' && s.active_phase === 'NS');
    sim.clear('amb-north', 'NORTH');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('cancels an active manual override (no resume afterwards)', () => {
    const sim = new Sim().settle();
    sim.tick(10_000);
    expect(sim.manual('EW', 'alice').status).toBe('APPLIED');
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');

    sim.arrive('amb1', 'NORTH', 'EMERGENCY');
    expect(sim.state.manual).toBeNull();
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.auditTypes()).toContain('MANUAL_CANCELLED_BY_EMERGENCY');

    sim.tickUntil((s) => s.active_phase === 'NS' && s.stage === 'GREEN');
    sim.clear('amb1', 'NORTH');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('does not preempt while the controller is faulted', () => {
    const sim = new Sim().settle();
    sim.autoAck = false;
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    sim.nack();
    expect(sim.state.mode).toBe('DEGRADED');
    const commandsBefore = sim.commands.length;

    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.auditTypes()).toContain('EMERGENCY_DURING_FAULT');
    sim.ack(); // the fail-safe ALL_RED gets confirmed
    sim.tick(20_000);
    expect(sim.commands.slice(commandsBefore).every((c) => c.signals.EAST === 'RED')).toBe(true);
  });

  it('resumes the emergency once an operator clears the fault', () => {
    const sim = new Sim().settle();
    sim.autoAck = false;
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    sim.nack();
    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    sim.ack();
    sim.autoAck = true;
    expect(sim.returnToAuto().status).toBe('APPLIED');
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.tickUntil((s) => s.stage === 'GREEN' && s.active_phase === 'EW');
  });
});
