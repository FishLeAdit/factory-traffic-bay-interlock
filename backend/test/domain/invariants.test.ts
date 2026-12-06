import { describe, expect, it } from 'vitest';
import { buildConfig, DEFAULT_CONFIG } from '../../src/domain/config.js';
import { checkLegalTransition, checkSafeSignals } from '../../src/domain/invariants.js';
import { reduce } from '../../src/domain/reducer.js';
import { signalsFor, uniformSignals } from '../../src/domain/signals.js';
import type { SignalMap } from '../../src/domain/types.js';
import { Sim } from './harness.js';

const cfg = DEFAULT_CONFIG;
const sig = (n: SignalMap['NORTH'], s: SignalMap['SOUTH'], e: SignalMap['EAST'], w: SignalMap['WEST']): SignalMap => ({
  NORTH: n,
  SOUTH: s,
  EAST: e,
  WEST: w,
});

describe('Invariant 1: no conflicting greens', () => {
  it('accepts a single active phase and all-red', () => {
    expect(checkSafeSignals(sig('GREEN', 'GREEN', 'RED', 'RED'), cfg)).toEqual([]);
    expect(checkSafeSignals(sig('RED', 'RED', 'YELLOW', 'YELLOW'), cfg)).toEqual([]);
    expect(checkSafeSignals(uniformSignals('RED'), cfg)).toEqual([]);
  });

  it('rejects NS GREEN together with EW GREEN', () => {
    expect(checkSafeSignals(sig('GREEN', 'RED', 'GREEN', 'RED'), cfg)[0]).toMatch(/CONFLICTING_GREENS/);
  });

  it('rejects GREEN on one axis with YELLOW on the other', () => {
    expect(checkSafeSignals(sig('GREEN', 'GREEN', 'YELLOW', 'RED'), cfg)[0]).toMatch(/CONFLICTING_PHASES_ACTIVE/);
  });

  it('treats UNKNOWN (unconfirmed) as not active', () => {
    expect(
      checkSafeSignals({ NORTH: 'UNKNOWN', SOUTH: 'UNKNOWN', EAST: 'UNKNOWN', WEST: 'UNKNOWN' }, cfg),
    ).toEqual([]);
  });
});

describe('Invariant 2: clearance sequence', () => {
  const greenNS = () => new Sim().settle();

  it('forbids GREEN -> GREEN handoff', () => {
    const sim = greenNS();
    sim.tick(20_000);
    const v = checkLegalTransition(sim.state, signalsFor(cfg, 'GREEN', 'EW'), sim.now);
    expect(v.join()).toMatch(/GREEN -> RED skips YELLOW/);
    expect(v.join()).toMatch(/GREEN_WITHOUT_ALL_RED_CLEARANCE/);
  });

  it('forbids YELLOW -> GREEN', () => {
    const sim = greenNS();
    sim.arrive('e1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW' && !s.pending_command);
    const v = checkLegalTransition(sim.state, signalsFor(cfg, 'GREEN', 'NS'), sim.now);
    expect(v.join()).toMatch(/YELLOW -> GREEN is not allowed/);
  });

  it('forbids cutting YELLOW or ALL_RED short', () => {
    const sim = greenNS();
    sim.arrive('e1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW' && !s.pending_command);
    expect(checkLegalTransition(sim.state, uniformSignals('RED'), sim.now).join()).toMatch(/YELLOW_TOO_SHORT/);
    sim.tickUntil((s) => s.stage === 'ALL_RED' && !s.pending_command);
    expect(checkLegalTransition(sim.state, signalsFor(cfg, 'GREEN', 'EW'), sim.now).join()).toMatch(/ALL_RED_TOO_SHORT/);
  });

  it('forbids issuing a new command while one is unacknowledged', () => {
    const sim = new Sim({ autoAck: false });
    expect(checkLegalTransition(sim.state, uniformSignals('RED'), sim.now)).toContain('COMMAND_WHILE_AWAITING_ACK');
  });
});

describe('Defense in depth: the reducer never sends an unsafe command', () => {
  it('blocks the command and goes FAIL_SAFE if state is ever corrupted', () => {
    const sim = new Sim().settle();
    // Corrupt persisted state: claims ALL_RED stage but desired still shows NS GREEN.
    const corrupted = { ...sim.state, stage: 'ALL_RED' as const, active_phase: null, next_phase: 'EW', stage_started_at: sim.now - 10_000 };
    const r = reduce(corrupted, { type: 'TICK' }, sim.now);

    const sent = r.effects.flatMap((e) => (e.type === 'SEND_CONTROLLER_COMMAND' ? [e.command] : []));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.kind).toBe('FAIL_SAFE');
    expect(sent[0]!.signals).toEqual(uniformSignals('RED'));
    expect(r.state.mode).toBe('FAIL_SAFE');
    expect(r.effects.some((e) => e.type === 'AUDIT' && e.entry.event_type === 'INVARIANT_VIOLATION_BLOCKED')).toBe(true);
  });
});

describe('Config validation', () => {
  it('rejects yellow < 5s, all-red < 2s and overlapping phases', () => {
    const r = buildConfig({
      timings: { yellow_ms: 4000, all_red_ms: 1000 },
      phases: [
        { id: 'A', directions: ['NORTH', 'EAST'] },
        { id: 'B', directions: ['EAST', 'WEST'] },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join()).toMatch(/yellow_ms must be >= 5000/);
      expect(r.errors.join()).toMatch(/all_red_ms must be >= 2000/);
      expect(r.errors.join()).toMatch(/EAST is in both/);
    }
  });

  it('allows longer clearance timings', () => {
    expect(buildConfig({ timings: { yellow_ms: 6000, all_red_ms: 3000 } }).ok).toBe(true);
  });
});
