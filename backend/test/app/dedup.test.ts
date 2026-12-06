import { describe, expect, it } from 'vitest';
import { bootEngine, count, settle, telemetry } from './helpers.js';

describe('idempotency: event_id and command_id', () => {
  it('same event_id with a DIFFERENT payload is still a duplicate; the first version wins', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);

    const first = await a.enqueue(telemetry('t1', 'NORTH', 'VEHICLE_ARRIVED', 1, 'TRUCK', 'evt-same'));
    const versionAfterFirst = a.version;
    const replay = await a.enqueue(telemetry('t2', 'EAST', 'VEHICLE_ARRIVED', 7, 'EMERGENCY', 'evt-same'));

    expect(first.duplicate).toBe(false);
    expect(replay).toMatchObject({ duplicate: true, outcome: { status: 'IGNORED', code: 'DUPLICATE_EVENT' } });
    expect(replay.original).toEqual(first.outcome);
    expect(a.version).toBe(versionAfterFirst); // no state change
    expect(a.state.mode).toBe('AUTOMATIC'); // the "emergency" in the replay was never applied
    expect(a.state.queues.EAST).toHaveLength(0);
    expect(count(e.db, 'SELECT COUNT(*) AS n FROM processed_events')).toBe(1);

    const [dup] = e.repo.queryAudit('junction-a', { event_type: 'TELEMETRY_DUPLICATE_IGNORED' });
    expect(dup?.data).toMatchObject({ event_id: 'evt-same', payload_matches: false });
  });

  it('the same event fired concurrently is applied exactly once', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);
    const ev = telemetry('f1', 'EAST', 'VEHICLE_ARRIVED', 1, 'FORKLIFT', 'evt-burst');
    const results = await Promise.all(Array.from({ length: 10 }, () => a.enqueue(ev)));
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(a.state.queues.EAST).toHaveLength(1);
  });

  it('event_id is global: replaying it against another junction is still a duplicate', async () => {
    const e = await bootEngine();
    await e.registry.create({ id: 'junction-b', name: 'B' });
    await e.registry.require('junction-a').enqueue(telemetry('f1', 'EAST', 'VEHICLE_ARRIVED', 1, 'FORKLIFT', 'evt-x'));
    const r = await e.registry.require('junction-b').enqueue(telemetry('f1', 'EAST', 'VEHICLE_ARRIVED', 1, 'FORKLIFT', 'evt-x'));
    expect(r.duplicate).toBe(true);
    expect(e.registry.require('junction-b').state.queues.EAST).toHaveLength(0);
  });

  it('out-of-order through the real stack: CLEARED before ARRIVED never makes a queue negative', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    const clear = await a.enqueue(telemetry('late', 'WEST', 'VEHICLE_CLEARED', 2));
    const arrive = await a.enqueue(telemetry('late', 'WEST', 'VEHICLE_ARRIVED', 1));
    expect(clear.outcome.code).toBe('CLEAR_WITHOUT_ARRIVAL');
    expect(arrive.outcome.code).toBe('OUT_OF_ORDER');
    expect(a.state.queues.WEST).toHaveLength(0);
    expect(e.repo.getJunction('junction-a')!.state.vehicle_seq.late).toMatchObject({ status: 'CLEARED', last_seq: 2 });
  });

  it('operator command_id: a repeat returns the original result and does not re-apply', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    await settle(e, a);
    const cmd = { type: 'OPERATOR_COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'op1' } } as const;

    const first = await a.enqueue(cmd, { command_id: 'cmd-1' });
    const expiresAt = a.state.manual?.expires_at;
    e.clock.now += 5_000;
    const again = await a.enqueue(cmd, { command_id: 'cmd-1' });

    expect(first.outcome.code).toBe('MANUAL_GREEN_ACCEPTED');
    expect(again).toMatchObject({ duplicate: true, outcome: first.outcome });
    expect(a.state.manual?.expires_at).toBe(expiresAt); // not re-applied with a later expiry
    const types = e.repo.queryAudit('junction-a').map((r) => r.event_type);
    expect(types.filter((t) => t === 'MANUAL_OVERRIDE_STARTED' || t === 'MANUAL_OVERRIDE_REPLACED')).toHaveLength(1);
    expect(types).toContain('COMMAND_DUPLICATE_IGNORED');
  });

  it('a rejected command replays its rejection even if it would succeed now', async () => {
    const e = await bootEngine();
    const a = e.registry.require('junction-a');
    // Not settled yet: junction is mid-recovery, so the request is TRANSITION_IN_PROGRESS.
    const cmd = { type: 'OPERATOR_COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', phase: 'EW', operator_id: 'op1' } } as const;
    const first = await a.enqueue(cmd, { command_id: 'cmd-early' });
    await settle(e, a);
    const again = await a.enqueue(cmd, { command_id: 'cmd-early' });
    expect(first.outcome.code).toBe('TRANSITION_IN_PROGRESS');
    expect(again.outcome.code).toBe('TRANSITION_IN_PROGRESS');
    expect(a.state.mode).toBe('AUTOMATIC');
  });
});
