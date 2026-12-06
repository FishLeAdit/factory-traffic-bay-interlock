import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reduce } from '../../src/domain/reducer.js';
import { Sim } from './harness.js';

describe('Stage machine', () => {
  it('boots to ALL_RED, waits for confirmation + 2s, then rests GREEN on the first phase', () => {
    const sim = new Sim({ autoAck: false });
    expect(sim.commandLog()).toEqual(['ALL_RED']);
    expect(sim.lastCommand().kind).toBe('RECOVERY');
    expect(sim.state.actual_signals.NORTH).toBe('UNKNOWN');

    sim.tick(1000); // no ACK yet -> nothing moves
    expect(sim.commands).toHaveLength(1);

    sim.ack();
    expect(sim.state.actual_signals.NORTH).toBe('RED');
    sim.tick(1750);
    expect(sim.commands).toHaveLength(1);
    sim.tick(250); // 2000 ms after ACK
    expect(sim.commandLog()).toEqual(['ALL_RED', 'NS GREEN']);
    expect(sim.state.actual_signals.NORTH).toBe('RED'); // desired GREEN, actual not yet confirmed
    sim.ack();
    expect(sim.state.actual_signals.NORTH).toBe('GREEN');
  });

  it('switches phases only via GREEN -> YELLOW -> ALL_RED -> GREEN', () => {
    const sim = new Sim().settle();
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.active_phase === 'EW' && s.stage === 'GREEN');
    expect(sim.commandLog()).toEqual(['ALL_RED', 'NS GREEN', 'NS YELLOW', 'ALL_RED', 'EW GREEN']);
  });

  it('respects min_green before switching', () => {
    const sim = new Sim().settle();
    const greenAt = sim.now;
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    expect(sim.now - greenAt).toBeGreaterThanOrEqual(10_000);
  });

  it('counts YELLOW and ALL_RED from the controller ACK, not from when the command was sent', () => {
    const sim = new Sim().settle();
    sim.autoAck = false;
    sim.arrive('f1', 'EAST');
    sim.tickUntil((s) => s.stage === 'YELLOW');
    const sentAt = sim.now;
    sim.tick(1000);
    sim.ack(); // ACK arrives 1 s late
    const ackAt = sim.now;

    sim.now = sentAt + 5000;
    sim.send({ type: 'TICK' });
    expect(sim.state.stage).toBe('YELLOW'); // 5 s after send, only 4 s after ACK

    sim.now = ackAt + 5000;
    sim.send({ type: 'TICK' });
    expect(sim.state.stage).toBe('ALL_RED');
  });

  it('does not mutate the input state and reports idle ticks as unchanged', () => {
    const sim = new Sim().settle();
    const before = JSON.stringify(sim.state);
    const r = reduce(sim.state, { type: 'TICK' }, sim.now + 1);
    expect(JSON.stringify(sim.state)).toBe(before);
    expect(r.changed).toBe(false);
    expect(r.effects).toEqual([]);
  });

  it('is deterministic: same inputs, same outputs', () => {
    const run = () => {
      const sim = new Sim().settle();
      sim.arrive('t1', 'NORTH', 'TRUCK');
      sim.arrive('f1', 'EAST', 'FORKLIFT');
      sim.tick(30_000);
      return JSON.stringify([sim.state, sim.commands, sim.audits]);
    };
    expect(run()).toBe(run());
  });
});

describe('Architecture', () => {
  it('domain code has no framework, DB, I/O or wall-clock dependencies', () => {
    const dir = join(import.meta.dirname, '../../src/domain');
    for (const file of readdirSync(dir)) {
      const src = readFileSync(join(dir, file), 'utf8');
      expect(src, file).not.toMatch(/from ['"](express|better-sqlite3|node:[a-z]+|fs|http)['"]/);
      expect(src, file).not.toMatch(/Date\.now\(|setTimeout\(|setInterval\(|Math\.random\(/);
    }
  });
});
