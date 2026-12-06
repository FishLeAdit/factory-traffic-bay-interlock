import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineRegistry } from '../../src/app/engineRegistry.js';
import { ControllerSimError, SimulatedController } from '../../src/infra/controller/SimulatedController.js';
import { openDatabase } from '../../src/infra/db.js';
import { JunctionRepo } from '../../src/infra/repo.js';
import { describe as describeCmd } from '../domain/harness.js';
import { silentLogger, telemetry, T0 } from './helpers.js';

/**
 * Full wiring with the real SimulatedController, real 250 ms tick loop and fake timers:
 * commands go out after commit, acks come back through the mailbox after 300 ms.
 */
describe('engine + SimulatedController (fake timers)', () => {
  let registry: EngineRegistry;
  let controller: SimulatedController;
  let repo: JunctionRepo;

  beforeEach(async () => {
    vi.useFakeTimers({ now: T0 });
    repo = new JunctionRepo(openDatabase(':memory:'));
    controller = new SimulatedController();
    registry = new EngineRegistry({ repo, controller, logger: silentLogger });
    await registry.boot();
    registry.start();
  });

  afterEach(async () => {
    await registry.stop();
    repo.db.close();
    vi.useRealTimers();
  });

  const junction = () => registry.require('junction-a');
  const commandLog = () =>
    repo
      .queryAudit('junction-a', { event_type: 'SIGNAL_COMMAND_SENT', order: 'asc', limit: 1000 })
      .map((r) => r.data?.signals)
      .map((signals) => describeCmd({ signals } as Parameters<typeof describeCmd>[0]));

  it('boots to GREEN, then serves a waiting approach via YELLOW 5 s -> ALL_RED 2 s -> GREEN', async () => {
    await vi.advanceTimersByTimeAsync(3_000);
    expect(junction().state).toMatchObject({ stage: 'GREEN', active_phase: 'NS', mode: 'AUTOMATIC', controller_status: 'ONLINE' });

    await junction().enqueue(telemetry('f1', 'EAST'));
    await vi.advanceTimersByTimeAsync(10_000); // min_green, then switch
    expect(junction().state.stage).toBe('YELLOW');
    await vi.advanceTimersByTimeAsync(8_500);
    expect(junction().state).toMatchObject({ stage: 'GREEN', active_phase: 'EW' });
    expect(commandLog()).toEqual(['ALL_RED', 'NS GREEN', 'NS YELLOW', 'ALL_RED', 'EW GREEN']);
  });

  it('controller MANUAL + NACK -> DEGRADED all-red; ACK of the fail-safe command allows RETURN_TO_AUTOMATIC', async () => {
    await vi.advanceTimersByTimeAsync(3_000);
    controller.setMode('junction-a', 'MANUAL');
    await junction().enqueue(telemetry('f1', 'EAST'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(junction().state.pending_command).not.toBeNull(); // YELLOW sent, no ack

    controller.respond('junction-a', { result: 'NACK' });
    await vi.advanceTimersByTimeAsync(0);
    expect(junction().state).toMatchObject({ mode: 'DEGRADED', stage: 'ALL_RED' });

    const early = await junction().enqueue({ type: 'OPERATOR_COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operator_id: 'op' } });
    expect(early.outcome.code).toBe('SIGNALS_NOT_CONFIRMED_SAFE');

    controller.respond('junction-a', { result: 'ACK' });
    await vi.advanceTimersByTimeAsync(0);
    const ok = await junction().enqueue({ type: 'OPERATOR_COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', operator_id: 'op' } });
    expect(ok.outcome.code).toBe('RETURNED_TO_AUTOMATIC');
  });

  it('DELAYED_ACK beyond the 3 s ack timeout -> DEGRADED, and the late ACK is audited as stale', async () => {
    await vi.advanceTimersByTimeAsync(3_000);
    controller.setMode('junction-a', 'MANUAL');
    await junction().enqueue(telemetry('f1', 'EAST'));
    await vi.advanceTimersByTimeAsync(10_000);
    controller.respond('junction-a', { result: 'DELAYED_ACK', delay_ms: 5_000 });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(junction().state.mode).toBe('DEGRADED');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(repo.queryAudit('junction-a', { event_type: 'STALE_ACK_IGNORED' })).toHaveLength(1);
  });

  it('controller OFFLINE -> FAIL_SAFE; an offline controller cannot ack; AUTO_ACK again confirms ALL_RED', async () => {
    await vi.advanceTimersByTimeAsync(3_000);
    controller.setMode('junction-a', 'OFFLINE');
    await vi.advanceTimersByTimeAsync(0);
    expect(junction().state).toMatchObject({ mode: 'FAIL_SAFE', controller_status: 'OFFLINE' });
    expect(junction().state.actual_signals.NORTH).toBe('UNKNOWN');
    expect(() => controller.respond('junction-a', { result: 'ACK' })).toThrow(ControllerSimError);

    controller.setMode('junction-a', 'AUTO_ACK');
    await vi.advanceTimersByTimeAsync(7_000); // FAIL_SAFE re-sends ALL_RED every ack timeout
    expect(junction().state.actual_signals).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    expect(junction().state.mode).toBe('FAIL_SAFE'); // operator must still return it
  });

  it('a second junction runs independently on the same tick loop', async () => {
    await registry.create({ id: 'junction-b', name: 'Junction B' });
    controller.setMode('junction-b', 'OFFLINE');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(registry.require('junction-b').state.mode).toBe('FAIL_SAFE');
    expect(junction().state).toMatchObject({ mode: 'AUTOMATIC', stage: 'GREEN' });
  });
});
