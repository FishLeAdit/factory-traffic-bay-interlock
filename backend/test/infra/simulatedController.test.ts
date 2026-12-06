import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControllerCommand } from '../../src/domain/index.js';
import type { ControllerFeedback } from '../../src/infra/controller/SignalController.js';
import { SimulatedController } from '../../src/infra/controller/SimulatedController.js';

const cmd = (id: string): ControllerCommand => ({
  command_id: id,
  kind: 'NORMAL',
  signals: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
  sent_at: 0,
  ack_deadline: 3000,
});

describe('SimulatedController', () => {
  let sim: SimulatedController;
  let got: { j: string; fb: ControllerFeedback }[];

  beforeEach(() => {
    vi.useFakeTimers();
    sim = new SimulatedController();
    got = [];
    sim.onFeedback((j, fb) => got.push({ j, fb }));
  });
  afterEach(() => {
    sim.dispose();
    vi.useRealTimers();
  });

  it('AUTO_ACK acks after 300 ms with the command_id captured at send time', () => {
    sim.send('j1', cmd('c1'));
    vi.advanceTimersByTime(299);
    expect(got).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(got).toEqual([{ j: 'j1', fb: { result: 'ACK', command_id: 'c1' } }]);
  });

  it('DIVERGE: a command that lights anything is reported as all RED', () => {
    sim.setMode('j1', 'MANUAL');
    sim.send('j1', { ...cmd('c1'), signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } });
    sim.respond('j1', { result: 'DIVERGE' });
    expect(got).toEqual([
      { j: 'j1', fb: { result: 'ACK', command_id: 'c1', reported_signals: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' } } },
    ]);
  });

  it('DIVERGE: an ALL_RED command is reported as the previous state; two ALL_REDs in a row cannot diverge', () => {
    sim.setMode('j1', 'MANUAL');
    const yellow = { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' } as const;
    sim.send('j1', { ...cmd('c1'), signals: { ...yellow } });
    sim.send('j1', cmd('c2'));
    sim.respond('j1', { result: 'DIVERGE' });
    expect(got[0]?.fb).toEqual({ result: 'ACK', command_id: 'c2', reported_signals: yellow });

    sim.send('j1', cmd('c3'));
    expect(() => sim.respond('j1', { result: 'DIVERGE' })).toThrow(/ALL_RED/);
  });

  it('UNSAFE reports conflicting greens', () => {
    sim.setMode('j1', 'MANUAL');
    sim.send('j1', cmd('c1'));
    sim.respond('j1', { result: 'UNSAFE' });
    expect(got[0]?.fb).toMatchObject({ result: 'ACK', command_id: 'c1', reported_signals: { NORTH: 'GREEN', EAST: 'GREEN' } });
  });

  it('MANUAL never acks by itself; respond() answers the last command', () => {
    sim.setMode('j1', 'MANUAL');
    sim.send('j1', cmd('c1'));
    sim.send('j1', cmd('c2'));
    vi.advanceTimersByTime(10_000);
    expect(got).toHaveLength(0);
    sim.respond('j1', { result: 'NACK' });
    expect(got).toEqual([{ j: 'j1', fb: { result: 'NACK', command_id: 'c2' } }]);
  });

  it('DELAYED_ACK fires after delay_ms for the command pending at the time', () => {
    sim.setMode('j1', 'MANUAL');
    sim.send('j1', cmd('c1'));
    expect(sim.respond('j1', { result: 'DELAYED_ACK', delay_ms: 5000 })).toEqual({ command_id: 'c1', delay_ms: 5000 });
    sim.send('j1', cmd('c2'));
    vi.advanceTimersByTime(5000);
    expect(got).toEqual([{ j: 'j1', fb: { result: 'ACK', command_id: 'c1' } }]); // stale by then: domain ignores it
  });

  it('going OFFLINE reports once and drops acks already in flight', () => {
    sim.send('j1', cmd('c1'));
    sim.setMode('j1', 'OFFLINE');
    sim.setMode('j1', 'OFFLINE');
    vi.advanceTimersByTime(1000);
    expect(got.map((g) => g.fb.result)).toEqual(['OFFLINE']);
    sim.send('j1', cmd('c2'));
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(1);
  });

  it('modes are per junction', () => {
    sim.setMode('j1', 'MANUAL');
    sim.send('j1', cmd('a'));
    sim.send('j2', cmd('b'));
    vi.advanceTimersByTime(300);
    expect(got).toEqual([{ j: 'j2', fb: { result: 'ACK', command_id: 'b' } }]);
  });

  it('dispose cancels pending timers', () => {
    sim.send('j1', cmd('c1'));
    sim.dispose();
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(0);
  });
});
