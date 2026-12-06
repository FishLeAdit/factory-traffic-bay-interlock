import { describe, expect, it } from 'vitest';
import { isAllRed, uniformSignals } from '../../src/domain/signals.js';
import { Sim } from './harness.js';

/** NS GREEN confirmed, then a switch to EW is commanded (YELLOW pending, no auto-ACK). */
function yellowPending(): Sim {
  const sim = new Sim().settle();
  sim.autoAck = false;
  sim.arrive('f1', 'EAST');
  sim.tickUntil((s) => s.stage === 'YELLOW');
  expect(sim.state.pending_command).not.toBeNull();
  return sim;
}

describe('Desired vs actual state', () => {
  it('actual only changes when the controller ACKs', () => {
    const sim = yellowPending();
    expect(sim.state.desired_signals.NORTH).toBe('YELLOW');
    expect(sim.state.actual_signals.NORTH).toBe('GREEN');
    sim.ack();
    expect(sim.state.actual_signals.NORTH).toBe('YELLOW');
    expect(sim.state.controller_status).toBe('ONLINE');
  });

  it('NACK -> DEGRADED, fail-safe ALL_RED commanded, scheduling halted', () => {
    const sim = yellowPending();
    sim.nack();
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.fault_reason).toBe('CONTROLLER_NACK');
    expect(sim.lastCommand()).toMatchObject({ kind: 'FAIL_SAFE', signals: uniformSignals('RED') });
    expect(sim.state.actual_signals.NORTH).toBe('GREEN'); // last confirmed, until ALL_RED is ACKed

    sim.ack();
    expect(isAllRed(sim.state.actual_signals)).toBe(true);
    const n = sim.commands.length;
    sim.arrive('t1', 'EAST', 'TRUCK');
    sim.tick(60_000);
    expect(sim.commands.length).toBe(n); // no automatic recovery
    expect(sim.state.mode).toBe('DEGRADED');
  });

  it('ACK timeout -> DEGRADED', () => {
    const sim = yellowPending();
    sim.tick(2_750);
    expect(sim.state.mode).toBe('AUTOMATIC');
    sim.tick(250);
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.auditTypes()).toContain('CONTROLLER_TIMEOUT');
  });

  it('fail-safe command also unconfirmed -> FAIL_SAFE, ALL_RED retried until confirmed', () => {
    const sim = yellowPending();
    sim.tick(3_000); // YELLOW times out -> DEGRADED
    sim.tick(3_000); // fail-safe ALL_RED times out -> FAIL_SAFE
    expect(sim.state.mode).toBe('FAIL_SAFE');
    expect(sim.state.actual_signals.NORTH).toBe('UNKNOWN');

    const n = sim.commands.length;
    sim.tick(9_000);
    expect(sim.commands.length).toBe(n + 3); // retry every ack_timeout
    expect(sim.commands.slice(n).every((c) => c.kind === 'FAIL_SAFE')).toBe(true);
  });

  it('OFFLINE -> FAIL_SAFE with actual UNKNOWN; recovery needs confirmation + operator', () => {
    const sim = new Sim().settle();
    sim.autoAck = false;
    sim.offline();
    expect(sim.state.mode).toBe('FAIL_SAFE');
    expect(sim.state.controller_status).toBe('OFFLINE');
    expect(sim.state.actual_signals.EAST).toBe('UNKNOWN');
    expect(sim.returnToAuto().code).toBe('SIGNALS_NOT_CONFIRMED_SAFE');

    sim.tick(4_000); // still offline, retries
    sim.ack(); // controller back: confirms the retried ALL_RED
    expect(sim.state.controller_status).toBe('ONLINE');
    expect(isAllRed(sim.state.actual_signals)).toBe(true);
    expect(sim.state.mode).toBe('FAIL_SAFE'); // still needs an operator

    sim.autoAck = true;
    expect(sim.returnToAuto('alice').status).toBe('APPLIED');
    expect(sim.state.mode).toBe('AUTOMATIC');
    sim.tickUntil((s) => s.stage === 'GREEN');
  });

  it('ignores stale ACKs (unknown id, late ACK after timeout, nothing pending)', () => {
    const sim = yellowPending();
    const yellowId = sim.state.pending_command!.command_id;
    expect(sim.ack('J1-c999').code).toBe('STALE_OR_UNKNOWN_COMMAND');
    sim.tick(3_000); // timeout -> DEGRADED, new fail-safe command pending
    expect(sim.ack(yellowId).code).toBe('STALE_OR_UNKNOWN_COMMAND'); // late ACK of the old command
    sim.ack();
    expect(sim.ack().code).toBe('STALE_OR_UNKNOWN_COMMAND'); // nothing pending
    expect(sim.auditTypes()).toContain('STALE_ACK_IGNORED');
  });

  it('ACK reporting different signals than commanded -> DEGRADED', () => {
    const sim = yellowPending();
    sim.ack(undefined, { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' }); // stuck on GREEN
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.fault_reason).toBe('STATE_DIVERGENCE');
    expect(sim.state.actual_signals.NORTH).toBe('GREEN');
  });

  it('ACK reporting an unsafe state -> FAIL_SAFE', () => {
    const sim = yellowPending();
    sim.ack(undefined, { NORTH: 'GREEN', SOUTH: 'RED', EAST: 'GREEN', WEST: 'RED' });
    expect(sim.state.mode).toBe('FAIL_SAFE');
    expect(sim.state.fault_reason).toBe('UNSAFE_ACTUAL_REPORTED');
  });

  it('a fault cancels an active manual override', () => {
    const sim = new Sim().settle();
    sim.manual('EW', 'alice');
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    sim.offline();
    expect(sim.state.manual).toBeNull();
    expect(sim.auditTypes()).toContain('MANUAL_CANCELLED_BY_FAULT');
  });
});
