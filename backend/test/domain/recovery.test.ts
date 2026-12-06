import { describe, expect, it } from 'vitest';
import { reduce } from '../../src/domain/reducer.js';
import { uniformSignals } from '../../src/domain/signals.js';
import type { JunctionState } from '../../src/domain/types.js';
import { Sim } from './harness.js';

/** Simulates a process crash: only what was persisted (JSON) survives. */
function crashAndReload(sim: Sim, downtimeMs = 5_000): Sim {
  const persisted = JSON.parse(JSON.stringify(sim.state)) as JunctionState;
  sim.state = persisted;
  sim.now += downtimeMs;
  sim.send({ type: 'RECOVER', reason: 'BOOT' });
  return sim;
}

describe('Crash recovery', () => {
  it('killed mid-YELLOW: comes back through ALL_RED, never straight to GREEN', () => {
    const sim = new Sim().settle();
    sim.arrive('t1', 'EAST', 'TRUCK');
    sim.arrive('t2', 'NORTH', 'TRUCK');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    sim.autoAck = false;

    crashAndReload(sim);
    expect(sim.lastCommand()).toMatchObject({ kind: 'RECOVERY', signals: uniformSignals('RED') });
    expect(sim.state.actual_signals.NORTH).toBe('UNKNOWN');
    expect(sim.state.stage).toBe('ALL_RED');
    expect(sim.queueSize('EAST')).toBe(1); // queues survive
    expect(sim.queueSize('NORTH')).toBe(1);
    expect(sim.auditTypes()).toContain('RECOVERED_AFTER_RESTART');

    sim.tick(2_500); // nothing happens until the controller confirms (within ack timeout)
    expect(sim.lastCommand().kind).toBe('RECOVERY');
    expect(sim.state.stage_started_at).toBeNull();

    sim.ack();
    sim.autoAck = true;
    const t = sim.tickUntil((s) => s.stage === 'GREEN');
    expect(t).toBeGreaterThanOrEqual(2_000);
    expect(sim.state.active_phase).toBe('EW'); // resumes where the clearance was heading
  });

  it('controller silent after restart -> recovery ALL_RED times out -> DEGRADED', () => {
    const sim = new Sim().settle();
    sim.autoAck = false;
    crashAndReload(sim);
    sim.tick(3_000);
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.lastCommand().kind).toBe('FAIL_SAFE');
  });

  it('killed with a command pending: the old command id is dead after restart', () => {
    const sim = new Sim().settle();
    sim.autoAck = false;
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    const oldId = sim.state.pending_command!.command_id;

    crashAndReload(sim);
    expect(sim.ack(oldId).code).toBe('STALE_OR_UNKNOWN_COMMAND');
    expect(sim.state.pending_command?.command_id).not.toBe(oldId);
  });

  it('manual override survives a restart and still expires on schedule', () => {
    const sim = new Sim().settle();
    sim.manual('EW', 'alice', 60);
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    const expiresAt = sim.state.manual!.expires_at;

    crashAndReload(sim);
    expect(sim.state.mode).toBe('MANUAL');
    sim.tickUntil((s) => s.stage === 'GREEN');
    expect(sim.state.active_phase).toBe('EW');

    sim.now = expiresAt;
    sim.send({ type: 'TICK' });
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('emergency still queued at restart -> resumes EMERGENCY', () => {
    const sim = new Sim().settle();
    sim.arrive('amb1', 'EAST', 'EMERGENCY');
    crashAndReload(sim);
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.tickUntil((s) => s.stage === 'GREEN');
    expect(sim.state.active_phase).toBe('EW');
  });

  it('a faulted junction stays faulted across restarts', () => {
    const sim = new Sim().settle();
    sim.offline();
    crashAndReload(sim);
    expect(sim.state.mode).toBe('FAIL_SAFE');
  });

  it('recovery is itself pure (input state untouched)', () => {
    const sim = new Sim().settle();
    const snapshot = JSON.stringify(sim.state);
    reduce(sim.state, { type: 'RECOVER', reason: 'BOOT' }, sim.now);
    expect(JSON.stringify(sim.state)).toBe(snapshot);
  });
});
