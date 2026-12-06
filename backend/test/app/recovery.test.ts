import { afterEach, describe, expect, it } from 'vitest';
import { isAllRed } from '../../src/domain/signals.js';
import type { Db } from '../../src/infra/db.js';
import { bootEngine, settle, tempDbPath, tickUntil, ackPending, telemetry, type Engine } from './helpers.js';

/**
 * These use a real DB file. "Crash" = the first engine is simply abandoned with its connection
 * still open (no stop(), no close(), no flush), and a second engine boots from the same file,
 * exactly as a restarted process would.
 */
describe('crash recovery through the real database', () => {
  const cleanups: (() => void)[] = [];
  const openDbs: Db[] = [];
  afterEach(() => {
    for (const db of openDbs.splice(0)) if (db.open) db.close();
    for (const c of cleanups.splice(0)) c();
  });

  async function engineOn(path: string, now: number): Promise<Engine> {
    const e = await bootEngine(path, now);
    openDbs.push(e.db);
    return e;
  }

  it('killed mid-YELLOW: restarts through ALL_RED with queues and audit history intact', async () => {
    const tmp = tempDbPath('yellow');
    cleanups.push(tmp.cleanup);

    // --- process 1 -------------------------------------------------------
    const e1 = await engineOn(tmp.path, 1_000_000);
    const a1 = e1.registry.require('junction-a');
    await settle(e1, a1);
    expect(a1.state.active_phase).toBe('NS');
    await a1.enqueue(telemetry('t-east', 'EAST', 'VEHICLE_ARRIVED', 1, 'TRUCK'));
    await a1.enqueue(telemetry('t-north', 'NORTH', 'VEHICLE_ARRIVED', 1, 'TRUCK'));
    await tickUntil(e1, a1, (s) => s.stage === 'YELLOW' && s.pending_command === null);
    const auditBefore = e1.repo.queryAudit('junction-a', { order: 'asc', limit: 1000 });
    // crash: e1 is abandoned here.

    // --- process 2 -------------------------------------------------------
    const e2 = await engineOn(tmp.path, e1.clock.now + 4_000);
    const a2 = e2.registry.require('junction-a');

    expect(a2.state.stage).toBe('ALL_RED');
    expect(a2.state.mode).toBe('AUTOMATIC');
    expect(a2.state.actual_signals).toEqual({ NORTH: 'UNKNOWN', SOUTH: 'UNKNOWN', EAST: 'UNKNOWN', WEST: 'UNKNOWN' });
    expect(a2.state.pending_command?.kind).toBe('RECOVERY');
    expect(e2.controller.sent).toHaveLength(1);
    expect(isAllRed(e2.controller.sent[0]!.command.signals)).toBe(true);
    expect(a2.state.queues.EAST.map((v) => v.vehicle_id)).toEqual(['t-east']);
    expect(a2.state.queues.NORTH.map((v) => v.vehicle_id)).toEqual(['t-north']);

    const auditAfter = e2.repo.queryAudit('junction-a', { order: 'asc', limit: 1000 });
    expect(auditAfter.slice(0, auditBefore.length)).toEqual(auditBefore); // history intact
    const recovered = auditAfter[auditBefore.length]!;
    expect(recovered).toMatchObject({ event_type: 'RECOVERED_AFTER_RESTART', seq: auditBefore.length + 1 });
    expect(recovered.data).toMatchObject({ before: { stage: 'YELLOW', active_phase: 'NS' } });

    // Nothing moves until the controller confirms ALL_RED; then all_red_ms runs from that ACK.
    const bootAt = e2.clock.now;
    await tickUntil(e2, a2, () => e2.clock.now - bootAt >= 2_500, { autoAck: false }); // < ack timeout
    expect(a2.state.stage).toBe('ALL_RED');
    expect(a2.state.stage_started_at).toBeNull();
    expect(a2.state.pending_command?.kind).toBe('RECOVERY');
    await ackPending(a2);
    const ackedAt = e2.clock.now;
    await tickUntil(e2, a2, (s) => s.stage === 'GREEN' && s.pending_command === null);
    expect(a2.state.active_phase).toBe('EW'); // continues where the clearance was heading
    expect(a2.state.stage_started_at! - ackedAt).toBeGreaterThanOrEqual(2_000);
  });

  it('killed with a command in flight: the old command_id is dead after restart', async () => {
    const tmp = tempDbPath('pending');
    cleanups.push(tmp.cleanup);
    const e1 = await engineOn(tmp.path, 1_000_000);
    const a1 = e1.registry.require('junction-a');
    await settle(e1, a1);
    await a1.enqueue(telemetry('f1', 'EAST'));
    await tickUntil(e1, a1, (s) => s.stage === 'YELLOW', { autoAck: false });
    const oldId = a1.state.pending_command!.command_id;

    const e2 = await engineOn(tmp.path, e1.clock.now + 1_000);
    const a2 = e2.registry.require('junction-a');
    expect(a2.state.pending_command?.command_id).not.toBe(oldId);
    const late = await a2.enqueue({ type: 'CONTROLLER_RESULT', result: 'ACK', command_id: oldId });
    expect(late.outcome.code).toBe('STALE_OR_UNKNOWN_COMMAND');
    expect(a2.state.actual_signals.NORTH).toBe('UNKNOWN');
  });

  it('a junction in FAIL_SAFE stays in fault mode across a restart (no automatic recovery)', async () => {
    const tmp = tempDbPath('failsafe');
    cleanups.push(tmp.cleanup);
    const e1 = await engineOn(tmp.path, 1_000_000);
    const a1 = e1.registry.require('junction-a');
    await settle(e1, a1);
    await a1.enqueue({ type: 'CONTROLLER_RESULT', result: 'OFFLINE' });
    expect(a1.state.mode).toBe('FAIL_SAFE');

    const e2 = await engineOn(tmp.path, e1.clock.now + 1_000);
    const a2 = e2.registry.require('junction-a');
    expect(a2.state.mode).toBe('FAIL_SAFE');
    await ackPending(a2);
    expect(a2.state.mode).toBe('FAIL_SAFE'); // still needs an operator RETURN_TO_AUTOMATIC
  });

  it('seeds junction-a only on an empty database; reboot does not duplicate it', async () => {
    const tmp = tempDbPath('seed');
    cleanups.push(tmp.cleanup);
    const e1 = await engineOn(tmp.path, 1_000_000);
    await e1.registry.create({ id: 'junction-b', name: 'B' });
    const e2 = await engineOn(tmp.path, 2_000_000);
    expect(e2.registry.list().map((a) => a.id)).toEqual(['junction-a', 'junction-b']);
    const types = e2.repo.queryAudit('junction-a', { order: 'asc' }).map((r) => r.event_type);
    expect(types.filter((t) => t === 'JUNCTION_INITIALISED')).toHaveLength(1);
    expect(types.filter((t) => t === 'RECOVERED_AFTER_RESTART')).toHaveLength(1);
  });
});
